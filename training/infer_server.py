#!/usr/bin/env python3
"""常驻轻量推理进程（V2）：从 stdin 接收 16 通道局面 JSON，输出 8 方向+WAIT 动作及 Top-3 概率。"""
import argparse
import json
import sys
from pathlib import Path

import torch
import torch.nn.functional as F

from train_bc import PolicyNet


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", type=Path, default=Path("training/model_bc_v2.pt"))
    ap.add_argument("--in-channels", type=int, default=0)
    ap.add_argument("--hidden", type=int, default=0)
    ap.add_argument("--blocks", type=int, default=0)
    args = ap.parse_args()

    state = torch.load(args.model, map_location="cpu", weights_only=True)
    in_ch = args.in_channels or int(state["stem.weight"].shape[1])
    hidden = args.hidden or int(state["stem.weight"].shape[0])
    blocks = args.blocks or sum(1 for k in state if k.startswith("blocks.") and k.endswith(".c1.weight"))

    model = PolicyNet(in_channels=in_ch, hidden=hidden, blocks=blocks)
    model.load_state_dict(state, strict=False)
    model.eval()

    sys.stdout.write(json.dumps({"ready": True, "in_channels": in_ch, "hidden": hidden, "blocks": blocks, "action_dirs": 8}) + "\n")
    sys.stdout.flush()

    with torch.no_grad():
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req = json.loads(line)
            h, w = int(req["h"]), int(req["w"])
            planes = req["planes"][:in_ch]
            x = torch.tensor(planes, dtype=torch.float32).view(1, in_ch, h, w)
            mask = torch.tensor(req["mask"], dtype=torch.bool)
            raw_logits, v_pred = model.forward_with_value(x)
            logits = raw_logits.squeeze(0).masked_fill(~mask, -1e9)
            probs = F.softmax(logits, dim=-1)
            ent = float(-(probs * probs.clamp_min(1e-9).log()).sum().item())
            k = min(3, int(mask.sum().item()))
            vals, idxs = torch.topk(probs, k=k)
            top3 = [
                {"action": int(idxs[i].item()), "prob": round(float(vals[i].item()), 4)}
                for i in range(k)
            ]
            chosen = top3[0]["action"]
            sys.stdout.write(json.dumps({
                "action": chosen,
                "prob": top3[0]["prob"],
                "value": round(float(v_pred.item()), 4),
                "entropy": round(ent, 3),
                "top3": top3,
            }) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
