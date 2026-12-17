#!/usr/bin/env python3
"""
北辰 V2 1v1 监督学习（Behavioral Cloning）训练脚本：
  - 16 通道局部视野与记忆特征输入 (16 x H x W)
  - 4 个 SE-ResBlock（标准 Squeeze-and-Excitation + 3x3 残差卷积 + BatchNorm2d）
  - 8 方向动作头（0..3 全军出击, 4..7 对半分兵）+ WAIT 标量头 (8*H*W + 1)
  - 8 方向向量化水平翻转增强（2<->3 且 6<->7，WAIT 保持不变）
  - 流式分块预打包为紧凑 Tensor 批次，控制内存峰值并加速多轮训练
"""
import argparse
import json
import random
import time
from collections import defaultdict
from pathlib import Path

import torch
import torch.nn as nn
import torch.nn.functional as F

FLIP_DIR_PERM = torch.tensor([0, 1, 3, 2, 4, 5, 7, 6], dtype=torch.long)


class SEBlock(nn.Module):
    """标准 Squeeze-and-Excitation 通道注意力模块。"""

    def __init__(self, ch: int, reduction: int = 4):
        super().__init__()
        mid = max(4, ch // reduction)
        self.pool = nn.AdaptiveAvgPool2d(1)
        self.fc1 = nn.Linear(ch, mid)
        self.fc2 = nn.Linear(mid, ch)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        b, c, _, _ = x.shape
        w = self.pool(x).view(b, c)
        w = torch.sigmoid(self.fc2(F.relu(self.fc1(w)))).view(b, c, 1, 1)
        return x * w


class ResBlock(nn.Module):
    def __init__(self, ch: int):
        super().__init__()
        self.c1 = nn.Conv2d(ch, ch, kernel_size=3, padding=1, bias=False)
        self.b1 = nn.BatchNorm2d(ch)
        self.c2 = nn.Conv2d(ch, ch, kernel_size=3, padding=1, bias=False)
        self.b2 = nn.BatchNorm2d(ch)
        self.se = SEBlock(ch)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = F.relu(self.b1(self.c1(x)))
        h = self.se(self.b2(self.c2(h)))
        return F.relu(x + h)


class PolicyNet(nn.Module):
    """输入 (B, C, H, W) -> 输出动作 logits (B, 8*H*W + 1) 与裁判价值头 V(s) ∈ [-1, 1]。"""

    def __init__(self, in_channels: int = 18, hidden: int = 48, blocks: int = 4):
        super().__init__()
        self.in_channels = in_channels
        self.stem = nn.Conv2d(in_channels, hidden, kernel_size=3, padding=1, bias=False)
        self.stem_bn = nn.BatchNorm2d(hidden)
        self.blocks = nn.ModuleList([ResBlock(hidden) for _ in range(blocks)])
        self.head = nn.Conv2d(hidden, 8, kernel_size=1)
        self.wait_head = nn.Linear(hidden, 1)
        # 裁判价值头 (Value Head): 与演员头共享 99.5% 身体权重，仅增 ~800 参数预测当前局面真胜率
        self.value_fc1 = nn.Linear(hidden, 16)
        self.value_fc2 = nn.Linear(16, 1)

    def forward_with_value(self, x: torch.Tensor):
        h = F.relu(self.stem_bn(self.stem(x)))
        for blk in self.blocks:
            h = blk(h)
        pooled = h.mean(dim=(2, 3))
        move_logits = self.head(h).flatten(1)
        wait_logit = self.wait_head(pooled)
        logits = torch.cat([move_logits, wait_logit], dim=1)
        val = torch.tanh(self.value_fc2(F.relu(self.value_fc1(pooled)))).squeeze(-1)
        return logits, val

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        logits, _ = self.forward_with_value(x)
        return logits


def _pack_chunk(chunk: list, in_channels: int, h: int, w: int):
    x = torch.tensor([r["planes"] for r in chunk], dtype=torch.float16).view(-1, in_channels, h, w)
    m = torch.tensor([r["mask"] for r in chunk], dtype=torch.bool)
    a = torch.tensor([int(r["action"]) for r in chunk], dtype=torch.long)
    wt = torch.tensor([float(r.get("weight", 1.0)) for r in chunk], dtype=torch.float32)
    vt = torch.tensor([float(r.get("v_target", 0.0)) for r in chunk], dtype=torch.float32)
    vw = torch.tensor([float(r.get("v_weight", 0.0)) for r in chunk], dtype=torch.float32)
    return (x, m, a, wt, vt, vw)


def prepack_batches(paths: list[Path], batch_size: int, in_channels: int = 16):
    """流式读取一个或多个 JSONL，边读边压缩为紧凑 Tensor 块，避免 Python dict 列表占用过高内存。"""
    t0 = time.time()
    raw_buf = defaultdict(list)
    packed_by_seed_hw = defaultdict(list)
    seed_keys = set()
    total = 0

    for fi, path in enumerate(paths):
        with path.open("r", encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                r = json.loads(line)
                seed_key = (fi, int(r["seed"]))
                h, w = int(r["h"]), int(r["w"])
                seed_keys.add(seed_key)
                key = (seed_key, h, w)
                buf = raw_buf[key]
                buf.append(r)
                total += 1
                if len(buf) >= 64:
                    packed_by_seed_hw[key].append(_pack_chunk(buf, in_channels, h, w))
                    buf.clear()

    for key, buf in raw_buf.items():
        if buf:
            _, h, w = key
            packed_by_seed_hw[key].append(_pack_chunk(buf, in_channels, h, w))
            buf.clear()
    raw_buf.clear()

    sorted_seeds = sorted(seed_keys)
    # 按每个文件各自切分 85% 训练 / 15% 验证，避免多数据源混合时验证集偏科
    by_file = defaultdict(list)
    for sk in sorted_seeds:
        by_file[sk[0]].append(sk)
    val_seeds = set()
    for sks in by_file.values():
        val_seeds.update(sks[max(1, int(len(sks) * 0.85)) :])

    train_groups = defaultdict(list)
    val_groups = defaultdict(list)
    for (seed_key, h, w), chunks in packed_by_seed_hw.items():
        dst = val_groups if seed_key in val_seeds else train_groups
        dst[(h, w)].extend(chunks)
    packed_by_seed_hw.clear()

    def build_batches(groups, shuffle_within: bool):
        batches = []
        count = 0
        for (h, w), chunks in list(groups.items()):
            xs = torch.cat([c[0] for c in chunks], dim=0)
            ms = torch.cat([c[1] for c in chunks], dim=0)
            as_ = torch.cat([c[2] for c in chunks], dim=0)
            wts = torch.cat([c[3] for c in chunks], dim=0)
            vts = torch.cat([c[4] for c in chunks], dim=0)
            vws = torch.cat([c[5] for c in chunks], dim=0)
            chunks.clear()
            n_items = xs.size(0)
            if shuffle_within and n_items > 1:
                perm = torch.randperm(n_items)
                xs, ms, as_, wts, vts, vws = xs[perm], ms[perm], as_[perm], wts[perm], vts[perm], vws[perm]
            for i in range(0, n_items, batch_size):
                batches.append((
                    h,
                    w,
                    xs[i : i + batch_size].contiguous(),
                    ms[i : i + batch_size].contiguous(),
                    as_[i : i + batch_size].contiguous(),
                    wts[i : i + batch_size].contiguous(),
                    vts[i : i + batch_size].contiguous(),
                    vws[i : i + batch_size].contiguous(),
                ))
            count += n_items
            del groups[(h, w)]
        return batches, count

    train_batches, n_train = build_batches(train_groups, shuffle_within=True)
    val_batches, n_val = build_batches(val_groups, shuffle_within=False)
    print(
        f"Prepacked {total} samples (train={n_train}, val={n_val}, "
        f"seeds={len(sorted_seeds)}, val_seeds={len(val_seeds)}) "
        f"into {len(train_batches)} train batches in {time.time()-t0:.1f}s",
        flush=True,
    )
    return train_batches, val_batches, n_train, n_val


def flip_batch(h: int, w: int, x: torch.Tensor, m: torch.Tensor, a: torch.Tensor):
    """向量化水平翻转整批样本（支持 8 方向：2<->3 且 6<->7，WAIT 保持不变）。"""
    n = h * w
    x_f = x.flip(-1)
    m8 = m[:, : 8 * n].view(-1, 8, h, w).flip(-1)[:, FLIP_DIR_PERM]
    m_f = torch.cat([m8.flatten(1), m[:, 8 * n :]], dim=1)

    a_f = a.clone()
    is_move = a < 8 * n
    if is_move.any():
        mv = a[is_move]
        d = mv // n
        pos = mv % n
        y = pos // w
        cx = pos % w
        d_new = FLIP_DIR_PERM[d]
        a_f[is_move] = d_new * n + y * w + (w - 1 - cx)
    return x_f, m_f, a_f


def export_weight_snapshot(model: nn.Module, epoch: int, metrics: dict, history: list, out_path: Path):
    layers = {}
    for name, param in model.named_parameters():
        if "weight" not in name or param.ndim < 2:
            continue
        vals = param.detach().cpu().float().flatten()
        hist = torch.histc(vals, bins=24, min=-0.6, max=0.6).tolist()
        layers[name] = {
            "mean": round(float(vals.mean()), 5),
            "std": round(float(vals.std()), 5),
            "near_zero_ratio": round(float((vals.abs() < 1e-3).float().mean()), 4),
            "hist_bins_neg06_to_06": [int(v) for v in hist],
        }
    kernels = model.stem.weight.detach().cpu().float()[:4].mean(dim=1).tolist()
    snapshot = {
        "version": "v2",
        "in_channels": model.in_channels,
        "action_dirs": 8,
        "epoch": epoch,
        "metrics": metrics,
        "history": history,
        "layers": layers,
        "stem_kernels_3x3": [[[round(v, 4) for v in row] for row in k] for k in kernels],
    }
    out_path.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, nargs="+", default=[Path("training/data/bc_v2_256.jsonl")])
    ap.add_argument("--resume", type=Path, default=None)
    ap.add_argument("--epochs", type=int, default=6)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--in-channels", type=int, default=18)
    ap.add_argument("--hidden", type=int, default=48)
    ap.add_argument("--blocks", type=int, default=4)
    ap.add_argument("--lr", type=float, default=2.5e-3)
    ap.add_argument("--weight-decay", type=float, default=1e-4)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--value-coef", type=float, default=0.5)
    ap.add_argument("--out-model", type=Path, default=Path("training/model_bc_v2.pt"))
    ap.add_argument("--out-viz", type=Path, default=Path("training/weights_snapshot_v2.json"))
    args = ap.parse_args()

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    if args.threads > 0:
        torch.set_num_threads(args.threads)

    train_batches, val_batches, n_train, n_val = prepack_batches(
        args.data, args.batch_size, in_channels=args.in_channels
    )
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    model = PolicyNet(in_channels=args.in_channels, hidden=args.hidden, blocks=args.blocks).to(device)
    if args.resume is not None:
        state = torch.load(args.resume, map_location=device, weights_only=True)
        old_c = int(state["stem.weight"].shape[1])
        if old_c < args.in_channels:
            # 通道无损扩容热启动：保留原有 16 通道权重，新通道初始化为 0（0 步破坏、无缝迁移）
            expanded = torch.zeros_like(model.stem.weight.detach().cpu())
            expanded[:, :old_c, :, :] = state["stem.weight"].cpu()
            state["stem.weight"] = expanded.to(device)
            print(f"Resumed weights from {args.resume} with channel expansion {old_c} -> {args.in_channels}", flush=True)
        else:
            print(f"Resumed weights from {args.resume}", flush=True)
        missing, unexpected = model.load_state_dict(state, strict=False)
        if missing:
            print(f"Initialized new head weights: {missing}", flush=True)
    n_params = sum(p.numel() for p in model.parameters())
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs)
    print(
        f"Device={device} | Threads={torch.get_num_threads()} | InCh={args.in_channels} | "
        f"Hidden={args.hidden} | Blocks={args.blocks} (SE-ResNet) | Params={n_params:,} | Batch={args.batch_size}",
        flush=True,
    )

    best_val_acc = -1.0
    history = []
    for epoch in range(1, args.epochs + 1):
        ep_t0 = time.time()
        model.train()
        random.shuffle(train_batches)
        loss_sum, acc_sum, ent_sum, seen_train, seen_pol = 0.0, 0.0, 0.0, 0, 0

        for bi, (h, w, x_fp16, m, a, wt, vt, vw) in enumerate(train_batches, 1):
            x = x_fp16.float()
            if random.random() < 0.5:
                x, m, a = flip_batch(h, w, x, m, a)
            x, m, a, wt, vt, vw = (
                x.to(device), m.to(device), a.to(device),
                wt.to(device), vt.to(device), vw.to(device),
            )

            raw_logits, v_pred = model.forward_with_value(x)
            logits = raw_logits.masked_fill(~m, -1e9)
            pol_loss = (F.cross_entropy(logits, a, reduction="none") * wt).mean()
            val_mse = ((v_pred - vt) ** 2 * vw).mean()
            loss = pol_loss + args.value_coef * val_mse

            opt.zero_grad(set_to_none=True)
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()

            with torch.no_grad():
                probs = F.softmax(logits, dim=-1)
                ent = -(probs * probs.clamp_min(1e-9).log()).sum(dim=-1).sum().item()
                bs = a.size(0)
                seen_train += bs
                loss_sum += loss.item() * bs
                pol_mask = wt > 0
                if pol_mask.any():
                    seen_pol += int(pol_mask.sum().item())
                    acc_sum += (logits[pol_mask].argmax(dim=-1) == a[pol_mask]).float().sum().item()
                ent_sum += ent

            if bi % 300 == 0 or bi == len(train_batches):
                print(
                    f"  Epoch {epoch} [{bi}/{len(train_batches)}] {time.time()-ep_t0:.1f}s | acc={acc_sum/max(1,seen_pol):.4f}",
                    flush=True,
                )

        sched.step()
        model.eval()
        val_loss, val_acc, val_mse_sum, val_pol_n, val_v_n = 0.0, 0.0, 0.0, 0, 0
        val_half_total, val_half_hit = 0, 0
        with torch.no_grad():
            for h, w, x_fp16, m, a, wt, vt, vw in val_batches:
                n = h * w
                x = x_fp16.float().to(device)
                m, a = m.to(device), a.to(device)
                wt, vt, vw = wt.to(device), vt.to(device), vw.to(device)
                raw_logits, v_pred = model.forward_with_value(x)
                logits = raw_logits.masked_fill(~m, -1e9)
                preds = logits.argmax(dim=-1)
                pm = wt > 0
                if pm.any():
                    val_loss += F.cross_entropy(logits[pm], a[pm], reduction="sum").item()
                    val_acc += (preds[pm] == a[pm]).float().sum().item()
                    val_pol_n += int(pm.sum().item())
                    is_half = (a[pm] >= 4 * n) & (a[pm] < 8 * n)
                    if is_half.any():
                        val_half_total += int(is_half.sum().item())
                        val_half_hit += int((preds[pm][is_half] == a[pm][is_half]).sum().item())
                vm = vw > 0
                if vm.any():
                    val_mse_sum += ((v_pred[vm] - vt[vm]) ** 2).sum().item()
                    val_v_n += int(vm.sum().item())

        metrics = {
            "epoch": epoch,
            "train_loss": round(loss_sum / max(1, seen_train), 4),
            "train_acc": round(acc_sum / max(1, seen_pol), 4),
            "policy_entropy": round(ent_sum / max(1, seen_train), 4),
            "val_loss": round(val_loss / max(1, val_pol_n), 4),
            "val_acc": round(val_acc / max(1, val_pol_n), 4),
            "val_v_mse": round(val_mse_sum / val_v_n, 4) if val_v_n else None,
            "val_half_acc": round(val_half_hit / val_half_total, 4) if val_half_total else None,
            "val_half_n": val_half_total,
            "sec": round(time.time() - ep_t0, 1),
        }
        history.append(metrics)
        print(f"Epoch {epoch:02d}/{args.epochs} | {metrics}", flush=True)
        if metrics["val_acc"] > best_val_acc:
            best_val_acc = metrics["val_acc"]
            torch.save(model.state_dict(), args.out_model)
        export_weight_snapshot(model, epoch, metrics, history, args.out_viz)


if __name__ == "__main__":
    main()
