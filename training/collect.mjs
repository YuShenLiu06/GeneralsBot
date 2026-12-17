// V2 采集脚本：采集老教练 (strategy.mjs) 的 1v1 对局样本，用于 16 通道 + 8 方向（含 half）模仿学习。
// 用法: node training/collect.mjs --games 256 --seed 1 --arena official --out training/data/bc_v2_256.jsonl
import {once} from 'node:events';
import {mkdirSync, createWriteStream} from 'node:fs';
import {dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {createArena} from '../arena.mjs';
import {createOfficialArena} from './official_arena.mjs';
import {createBot} from '../strategy.mjs';
import {createChallenger} from '../challenger.mjs';
import {baselines} from '../baselines.mjs';
import {
  createTracker,
  buildActionMask,
  encodeAction,
  dimsForSeed,
} from './features.mjs';

const {values} = parseArgs({
  options: {
    games: {type: 'string', default: '256'},
    seed: {type: 'string', default: '1'},
    cap: {type: 'string', default: '500'},
    arena: {type: 'string', default: 'official'},
    out: {type: 'string', default: 'training/data/bc_v2_256.jsonl'},
  },
});

const games = Math.max(1, Number(values.games) || 256);
const startSeed = Math.max(1, Number(values.seed) || 1);
const cap = Math.max(50, Number(values.cap) || 500);
const arenaMode = values.arena;
if (arenaMode !== 'official' && arenaMode !== 'legacy') {
  throw new Error(`Invalid --arena "${arenaMode}", expected "official" or "legacy"`);
}
const makeArena = arenaMode === 'official' ? createOfficialArena : createArena;
const outPath = values.out;

const OPPONENTS = [
  ['challenger', createChallenger],
  ['expand', baselines.expand],
  ['rush', baselines.rush],
];

// 样本分桶权重：
// - WAIT 轻降权 (0.4) 防止坍缩
// - 稀缺关键战术（斩杀、守家、夺城）加权
// - 对半分兵 (half=true) 样本至少给予 2.0 权重防止稀缺被忽略
function bucketWeight(reason = '', isHalf = false) {
  if (reason === 'WAIT') return 0.4;
  let w = 1.0;
  if (/直取敌将|截断突袭|回援主将|消耗突袭/.test(reason)) w = 3.0;
  else if (/夺取城池|夺敌城池|迎击敌军|进逼敌将/.test(reason)) w = 2.0;
  if (isHalf) w = Math.max(w, 2.0);
  return w;
}

mkdirSync(dirname(outPath), {recursive: true});
const stream = createWriteStream(outPath, {encoding: 'utf8'});

let totalSamples = 0;
let waitSamples = 0;
let halfSamples = 0;
let skippedInvalid = 0;
let wins = 0;
let minW = Infinity, maxW = 0, minH = Infinity, maxH = 0;
const reasonCounts = Object.create(null);
const halfReasonCounts = Object.create(null);

const t0 = Date.now();

for (let g = 0; g < games; g++) {
  const seed = startSeed + g;
  const swap = g % 2 === 1;
  const {width, height} = dimsForSeed(seed);
  minW = Math.min(minW, width);
  maxW = Math.max(maxW, width);
  minH = Math.min(minH, height);
  maxH = Math.max(maxH, height);

  const [oppName, createOpp] = OPPONENTS[g % OPPONENTS.length];
  const arena = makeArena({seed, swap, width, height});
  const teacher = createBot();
  const rival = createOpp();
  const tracker = createTracker();

  while (arena.winner === null && arena.turn <= cap) {
    const view0 = arena.view(0);
    // 先仅基于当前可见视野与历史自身动作编码特征，绝不偷看迷雾或未来动作
    const planes = tracker.encodePlanes(view0);
    const mask = buildActionMask(view0);

    const move0 = teacher(view0);
    const move1 = rival(arena.view(1));

    const {action, isHalf} = encodeAction(move0, view0);
    const reason = move0 ? (move0.reason ?? 'unknown') : 'WAIT';

    if (action >= 0 && mask[action] === 1) {
      if (!move0) waitSamples++;
      if (isHalf) {
        halfSamples++;
        halfReasonCounts[reason] = (halfReasonCounts[reason] ?? 0) + 1;
      }
      reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
      const sample = {
        seed,
        turn: view0.turn,
        w: view0.width,
        h: view0.height,
        opp: oppName,
        action,
        half: isHalf,
        weight: bucketWeight(reason, isHalf),
        reason,
        planes,
        mask,
      };
      const ok = stream.write(JSON.stringify(sample) + '\n');
      if (!ok) await once(stream, 'drain');
      totalSamples++;
    } else {
      skippedInvalid++;
    }

    tracker.recordMove(move0);
    arena.step([move0, move1]);
  }
  if (arena.winner === 0) wins++;
}

stream.end();
await once(stream, 'finish');

console.log(JSON.stringify({
  outPath,
  arena: arenaMode,
  games,
  teacherWins: wins,
  dimsRange: {minW, maxW, minH, maxH},
  totalSamples,
  waitSamples,
  halfSamples,
  skippedInvalid,
  elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
  reasonCounts,
  halfReasonCounts,
}, null, 2));
