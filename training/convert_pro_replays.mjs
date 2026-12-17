// 将 Hugging Face 真实 70★+ 人类 1v1 录像转换为 18 通道 V4 训练集（含动作标签 + 势能差 ΔΦ 加权 + 价值头监督目标）
// 用法: node training/convert_pro_replays.mjs --in training/data/pro_replays_500.jsonl --out training/data/pro_v4_samples.jsonl
import {readFileSync, createWriteStream, mkdirSync} from 'node:fs';
import {once} from 'node:events';
import {dirname} from 'node:path';
import {parseArgs} from 'node:util';

import {createScenario} from '../arena.mjs';
import {
  createTracker,
  buildActionMask,
  encodeAction,
} from './features.mjs';

const {values} = parseArgs({
  options: {
    in: {type: 'string', default: 'training/data/pro_replays_500.jsonl'},
    out: {type: 'string', default: 'training/data/pro_v4_samples.jsonl'},
    minStar: {type: 'string', default: '65'},
    maxGames: {type: 'string', default: '450'},
  },
});

const minStar = Number(values.minStar) || 65;
const maxGames = Number(values.maxGames) || 450;
const lines = readFileSync(values.in, 'utf8').trim().split('\n');

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// 势能函数 Φ(s) ∈ [-1, 1]：综合兵差 + 地差 + 城池差
function calcPhi(view, me) {
  const us = view.scores.find(s => s.i === me) ?? {total: 0, tiles: 0};
  const them = view.scores.find(s => s.i !== me) ?? {total: 0, tiles: 0};
  let myCities = 0, enCities = 0;
  for (const c of view.cities) {
    if (view.terrain[c] === me) myCities++;
    else if (view.terrain[c] >= 0) enCities++;
  }
  const armyTerm = Math.tanh((us.total - them.total) / 50);
  const tileTerm = Math.tanh((us.tiles - them.tiles) / 25);
  const cityTerm = Math.tanh((myCities - enCities) / 2);
  return 0.42 * armyTerm + 0.36 * tileTerm + 0.22 * cityTerm;
}

mkdirSync(dirname(values.out), {recursive: true});
const stream = createWriteStream(values.out, {encoding: 'utf8'});

let gamesUsed = 0;
let gamesSkipped = 0;
let policySamples = 0;
let valueOnlySamples = 0;
let halfSamples = 0;
let cityCaptures = 0;
let exactKills = 0;
const t0 = Date.now();

for (let gi = 0; gi < lines.length && gamesUsed < maxGames; gi++) {
  let rec;
  try {
    rec = JSON.parse(lines[gi]);
  } catch {
    gamesSkipped++;
    continue;
  }
  const W = rec.mapWidth, H = rec.mapHeight;
  const N = W * H;
  if (!W || !H || W < 14 || H < 14 || W > 26 || H > 26) { gamesSkipped++; continue; }
  if (!Array.isArray(rec.generals) || rec.generals.length !== 2) { gamesSkipped++; continue; }
  if (!Array.isArray(rec.moves) || rec.moves.length < 40) { gamesSkipped++; continue; }

  const stars = rec.stars || [0, 0];
  const terrain = Array(N).fill(-1);
  const armies = Array(N).fill(0);
  const genSet = new Set(rec.generals);
  const cityList = [];
  const citySet = new Set();

  for (const m of rec.mountains || []) {
    if (m >= 0 && m < N && !genSet.has(m)) terrain[m] = -2;
  }
  for (let i = 0; i < (rec.cities || []).length; i++) {
    const c = rec.cities[i];
    if (c >= 0 && c < N && !genSet.has(c) && terrain[c] === -1 && !citySet.has(c)) {
      citySet.add(c);
      cityList.push(c);
      armies[c] = Math.max(1, Number(rec.cityArmies?.[i]) || 45);
    }
  }
  for (let p = 0; p < 2; p++) {
    const g = rec.generals[p];
    if (g < 0 || g >= N) { gamesSkipped++; continue; }
    terrain[g] = p;
    armies[g] = 1;
  }

  let arena;
  try {
    arena = createScenario({
      width: W,
      height: H,
      terrain,
      armies,
      generals: rec.generals,
      cities: cityList,
      swamps: [],
      turn: 1,
      first: 0,
    });
  } catch {
    gamesSkipped++;
    continue;
  }

  // 按 turn 分组每步指令：[player, from, to, is50, turn]
  const byTurn = new Map();
  let maxTurn = 0;
  for (const mv of rec.moves) {
    const [pl, from, to, is50, turn] = mv;
    if (pl !== 0 && pl !== 1) continue;
    if (turn > 650) continue;
    if (turn > maxTurn) maxTurn = turn;
    let pair = byTurn.get(turn);
    if (!pair) { pair = [null, null]; byTurn.set(turn, pair); }
    // 同一玩家同回合多次队列仅留第一条有效动作
    if (!pair[pl]) pair[pl] = {from, to, half: Boolean(is50)};
  }
  if (maxTurn < 35) { gamesSkipped++; continue; }

  // 逐帧推演整局并同时记录双方视野轨迹
  const trackers = [createTracker(), createTracker()];
  const traj = [[], []];

  for (let t = 1; t <= maxTurn && arena.winner === null; t++) {
    const pair = byTurn.get(t) || [null, null];
    for (let p = 0; p < 2; p++) {
      const v = arena.view(p);
      const planes = trackers[p].encodePlanes(v);
      const mask = buildActionMask(v);
      const mv = pair[p];
      const {action, isHalf} = encodeAction(mv, v);
      const phi = calcPhi(v, p);
      // 检查是否吃下城池
      const isCityHit = Boolean(
        mv && v.cities.includes(mv.to) && v.terrain[mv.to] !== p
        && ((mv.half ? Math.floor(v.armies[mv.from] / 2) : v.armies[mv.from] - 1) > v.armies[mv.to])
      );
      traj[p].push({
        turn: t,
        planes,
        mask,
        action,
        isHalf,
        isWait: !mv,
        isCityHit,
        phi,
      });
      trackers[p].recordMove(mv);
    }
    arena.step(pair);
  }

  // 判定本局胜者（优先真实击杀，其次看终局兵地优势）
  let winner = arena.winner;
  if (winner !== null) exactKills++;
  else {
    const fv = arena.view(0);
    const s0 = fv.scores[0], s1 = fv.scores[1];
    if (s0.total > s1.total * 1.15) winner = 0;
    else if (s1.total > s0.total * 1.15) winner = 1;
    else if (stars[0] >= stars[1]) winner = 0;
    else winner = 1;
  }

  // 只拿胜方星级 >= minStar 的高质量局做策略模仿！
  if ((stars[winner] || 0) < minStar && Math.max(stars[0], stars[1]) < 70) {
    gamesSkipped++;
    continue;
  }

  gamesUsed++;
  const seedId = 10000 + gamesUsed;
  const gamma = 0.992;

  for (let p = 0; p < 2; p++) {
    const isWin = p === winner;
    const frames = traj[p];
    const T = frames.length;
    if (T < 20) continue;

    for (let i = 0; i < T; i++) {
      const fr = frames[i];
      const outcome = isWin ? 1.0 : -1.0;
      const ret = outcome * Math.pow(gamma, T - 1 - i);
      const vTarget = Number(clamp(0.65 * ret + 0.35 * fr.phi, -1, 1).toFixed(4));

      if (isWin) {
        // 过滤人类中盘手速空帧（保留 T<26 的真实开局攒兵 WAIT）
        if (fr.isWait && fr.turn >= 26) continue;
        if (fr.action < 0 || fr.mask[fr.action] !== 1) continue;

        // 未来 6 步势能净增量 ΔΦ 加权：真正赚到兵/地/塔的招权重更高！
        const futurePhi = frames[Math.min(T - 1, i + 6)].phi;
        const deltaPhi = futurePhi - fr.phi;
        let w = fr.isWait ? 0.35 : 1.0;
        if (!fr.isWait) {
          w *= clamp(1.0 + deltaPhi * 2.5, 0.65, 2.2);
          if (fr.isHalf) { w = Math.max(w, 2.6); halfSamples++; }
          if (fr.isCityHit) { w = Math.max(w, 2.8); cityCaptures++; }
          if (T - i <= 6 && arena.winner === p) w = Math.max(w, 3.0);
        }

        const sample = {
          seed: seedId,
          turn: fr.turn,
          w: W,
          h: H,
          action: fr.action,
          weight: Number(w.toFixed(3)),
          v_target: vTarget,
          v_weight: 1.0,
          planes: fr.planes,
          mask: fr.mask,
        };
        const ok = stream.write(JSON.stringify(sample) + '\n');
        if (!ok) await once(stream, 'drain');
        policySamples++;
      } else {
        // 败方每隔 4 步采样 1 帧，仅训练价值头（weight=0 不学败方动作，v_weight=1 教裁判看懂劣势盘！）
        if (i % 4 !== 0) continue;
        const safeAct = (fr.action >= 0 && fr.mask[fr.action] === 1) ? fr.action : (8 * N);
        const sample = {
          seed: seedId,
          turn: fr.turn,
          w: W,
          h: H,
          action: safeAct,
          weight: 0.0,
          v_target: vTarget,
          v_weight: 1.0,
          planes: fr.planes,
          mask: fr.mask,
        };
        const ok = stream.write(JSON.stringify(sample) + '\n');
        if (!ok) await once(stream, 'drain');
        valueOnlySamples++;
      }
    }
  }
}

stream.end();
await once(stream, 'finish');

console.log(JSON.stringify({
  out: values.out,
  gamesUsed,
  gamesSkipped,
  exactKills,
  policySamples,
  valueOnlySamples,
  halfSamples,
  cityCaptures,
  sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
}, null, 2));
