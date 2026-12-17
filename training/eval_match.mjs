// V2 实测评估脚本：让训练好的新模型 (model_bc_v2.pt, 16 通道 + 8 方向含 half)
// 与老教练 (strategy.mjs) 在未见过的新地图种子 (18..23 尺寸对齐) 上打 1v1，
// 统计战绩、原地乒乓指标、half 动作使用次数，并保存代表性录像到 training/replay_v2.json。
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';
import {createArena} from '../arena.mjs';
import {createOfficialArena} from './official_arena.mjs';
import {createBot} from '../strategy.mjs';
import {
  createTracker,
  buildActionMask,
  decodeAction,
  actionText,
  dimsForSeed,
} from './features.mjs';

const {values} = parseArgs({
  options: {
    model: {type: 'string', default: 'training/model_bc_v2.pt'},
    start: {type: 'string', default: '501'},
    games: {type: 'string', default: '6'},
    cap: {type: 'string', default: '350'},
    arena: {type: 'string', default: 'official'},
    replayOut: {type: 'string', default: 'training/replay_v2.json'},
    summaryOut: {type: 'string', default: ''},
    allMovesOut: {type: 'string', default: ''},
  },
});

const startSeed = Number(values.start) || 501;
const games = Number(values.games) || 6;
const cap = Number(values.cap) || 350;
const arenaMode = values.arena;
if (arenaMode !== 'official' && arenaMode !== 'legacy') {
  throw new Error(`Invalid --arena "${arenaMode}", expected "official" or "legacy"`);
}
const makeArena = arenaMode === 'official' ? createOfficialArena : createArena;

function mergeViews(v0, v1) {
  const n = v0.width * v0.height;
  const terrain = new Array(n);
  const armies = new Array(n).fill(0);
  const cities = Array.from(new Set([...v0.cities, ...v1.cities]));
  for (let i = 0; i < n; i++) {
    if (v0.terrain[i] >= -2) {
      terrain[i] = v0.terrain[i];
      armies[i] = v0.armies[i];
    } else if (v1.terrain[i] >= -2) {
      terrain[i] = v1.terrain[i];
      armies[i] = v1.armies[i];
    } else {
      terrain[i] = v0.terrain[i];
    }
  }
  return {
    terrain,
    armies,
    cities,
    generals: [
      v0.generals[0] >= 0 ? v0.generals[0] : v1.generals[0],
      v1.generals[1] >= 0 ? v1.generals[1] : v0.generals[1],
    ],
  };
}

const py = spawn('training/.venv/bin/python', ['training/infer_server.py', '--model', values.model], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const rl = createInterface({input: py.stdout});
const nextLine = () => new Promise(resolve => rl.once('line', resolve));

const ready = JSON.parse(await nextLine());
if (!ready.ready) throw new Error('Inference server failed to start');

async function infer(v, planes, mask) {
  py.stdin.write(JSON.stringify({
    h: v.height,
    w: v.width,
    planes,
    mask,
  }) + '\n');
  return JSON.parse(await nextLine());
}

const summary = [];
const allMoves = [];
const reasonDict = [];
const internReason = r => {
  if (!r) return -1;
  let idx = reasonDict.indexOf(r);
  if (idx < 0) {
    idx = reasonDict.length;
    reasonDict.push(r);
  }
  return idx;
};
let chosenReplay = null;
let bestScore = -1;

for (let g = 0; g < games; g++) {
  const seed = startSeed + g;
  const swap = g % 2 === 1;
  const {width, height} = dimsForSeed(seed);
  const arena = makeArena({seed, swap, width, height});
  const tracker = createTracker();
  const legacy = createBot();
  const frames = [];

  let nnMoves = 0;
  let nnWaits = 0;
  let nnHalfMoves = 0;
  let immediateReversals = 0;
  let revStreak = 0;
  let maxRevStreak = 0;
  let oscillationEvents = 0; // 连续 >=2 次立即往返（A->B->A->B 原地乒乓）
  let prevMove = null;

  while (arena.winner === null && arena.turn <= cap) {
    const v0 = arena.view(0); // 新 AI (V2)
    const v1 = arena.view(1); // 老教练 (strategy.mjs)
    const planes = tracker.encodePlanes(v0);
    const mask = buildActionMask(v0);
    const res0 = await infer(v0, planes, mask);
    const m0 = decodeAction(res0.action, v0.width, v0.height);
    tracker.recordMove(m0);

    if (!m0) {
      nnWaits++;
      prevMove = null;
      revStreak = 0;
    } else {
      nnMoves++;
      if (m0.half) nnHalfMoves++;
      if (prevMove && m0.from === prevMove.to && m0.to === prevMove.from) {
        immediateReversals++;
        revStreak++;
        if (revStreak > maxRevStreak) maxRevStreak = revStreak;
        if (revStreak === 2) oscillationEvents++;
      } else {
        revStreak = 0;
      }
      prevMove = m0;
    }

    const m1 = legacy(v1);

    const merged = mergeViews(v0, v1);
    frames.push({
      turn: v0.turn,
      scores: v0.scores,
      merged,
      v0: {terrain: v0.terrain, armies: v0.armies},
      nnMove: m0 ? {from: m0.from, to: m0.to, half: Boolean(m0.half)} : null,
      nnTop3: res0.top3.map(t => ({txt: actionText(t.action, v0.width, v0.height), prob: t.prob})),
      nnEnt: res0.entropy,
      oldMove: m1 ? {from: m1.from, to: m1.to, half: Boolean(m1.half), reason: m1.reason ?? ''} : null,
    });
    arena.step([m0, m1]);
  }

  // 补录终局帧
  const fv0 = arena.view(0);
  const fv1 = arena.view(1);
  frames.push({
    turn: fv0.turn,
    scores: fv0.scores,
    merged: mergeViews(fv0, fv1),
    v0: {terrain: fv0.terrain, armies: fv0.armies},
    nnMove: null,
    nnTop3: [],
    nnEnt: 0,
    oldMove: null,
  });

  const rec = {
    seed,
    swap,
    arena: arenaMode,
    width: fv0.width,
    height: fv0.height,
    swamps: fv0.swamps,
    winner: arena.winner, // 0=新AI胜, 1=老教练胜, null=超时平
    turns: arena.turn - 1,
    nnMoves,
    nnWaits,
    nnHalfMoves,
    immediateReversals,
    maxRevStreak,
    oscillationEvents,
    finalScores: fv0.scores,
  };
  summary.push(rec);

  if (values.allMovesOut) {
    const compactMoves = frames.slice(0, -1).map(fr => {
      const t0 = fr.nnTop3[0] ?? {txt: '', prob: 0};
      const t1 = fr.nnTop3[1] ?? {txt: '', prob: 0};
      const t2 = fr.nnTop3[2] ?? {txt: '', prob: 0};
      return [
        fr.nnMove ? fr.nnMove.from : -1,
        fr.nnMove ? fr.nnMove.to : -1,
        fr.nnMove?.half ? 1 : 0,
        fr.oldMove ? fr.oldMove.from : -1,
        fr.oldMove ? fr.oldMove.to : -1,
        fr.oldMove?.half ? 1 : 0,
        internReason(fr.oldMove?.reason ?? ''),
        t0.txt,
        Math.round(t0.prob * 1000) / 1000,
        t1.txt,
        Math.round(t1.prob * 1000) / 1000,
        t2.txt,
        Math.round(t2.prob * 1000) / 1000,
        Math.round((fr.nnEnt || 0) * 100) / 100,
      ];
    });
    allMoves.push({
      seed,
      swap,
      arena: arenaMode,
      width: fv0.width,
      height: fv0.height,
      swampCount: fv0.swamps.length,
      winner: arena.winner,
      turns: arena.turn - 1,
      nnMoves,
      nnWaits,
      nnHalfMoves,
      immediateReversals,
      maxRevStreak,
      oscillationEvents,
      finalScores: fv0.scores,
      moves: compactMoves,
    });
  }

  // 挑最值得看的对局：优先新AI赢 > 分出胜负且回合适中 > 双方兵力最接近
  const score = (arena.winner === 0 ? 1000 : 0)
    + (arena.winner !== null ? 200 : 0)
    + Math.min(200, frames.length)
    + Math.max(0, 100 - Math.abs(fv0.scores[0].tiles - fv0.scores[1].tiles));
  if (score > bestScore) {
    bestScore = score;
    chosenReplay = {...rec, frames};
  }
  if ((g + 1) % 5 === 0 || g + 1 === games) {
    const w0 = summary.filter(r => r.winner === 0).length;
    const w1 = summary.filter(r => r.winner === 1).length;
    const to = summary.filter(r => r.winner === null).length;
    process.stderr.write(`[eval] ${g + 1}/${games} | V2胜:${w0} 老策略胜:${w1} 超时平:${to}\n`);
  }
}

py.stdin.end();
writeFileSync(values.replayOut, JSON.stringify(chosenReplay));
const report = {
  model: values.model,
  arena: arenaMode,
  replayOut: values.replayOut,
  games,
  nnWins: summary.filter(r => r.winner === 0).length,
  legacyWins: summary.filter(r => r.winner === 1).length,
  timeouts: summary.filter(r => r.winner === null).length,
  totalNnMoves: summary.reduce((s, r) => s + r.nnMoves, 0),
  totalNnHalfMoves: summary.reduce((s, r) => s + r.nnHalfMoves, 0),
  totalImmediateReversals: summary.reduce((s, r) => s + r.immediateReversals, 0),
  maxRevStreakAcrossGames: Math.max(...summary.map(r => r.maxRevStreak)),
  totalOscillationEvents: summary.reduce((s, r) => s + r.oscillationEvents, 0),
  chosenReplaySeed: chosenReplay.seed,
  chosenWinner: chosenReplay.winner,
  chosenTurns: chosenReplay.turns,
  summary,
};
if (values.summaryOut) writeFileSync(values.summaryOut, JSON.stringify(report, null, 2));
if (values.allMovesOut) {
  writeFileSync(values.allMovesOut, JSON.stringify({
    model: values.model,
    arena: arenaMode,
    reasons: reasonDict,
    games: allMoves,
  }));
}
console.log(JSON.stringify(report, null, 2));
