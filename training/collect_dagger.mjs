// Step 2 DAgger 错题本采集脚本：
// 让当前 V2 模型在官方 1v1 地图上亲自实战，同时每一步让老北辰 (strategy.mjs) 在同一视野下批改打分，
// 把「V2 真实踩坑的局面 + 老师标准修正步」按失误严重度加权写入错题本 JSONL。
// 用法: node training/collect_dagger.mjs --model training/model_bc_v2.pt --games 120 --seed 5001 --out training/data/dagger_r1.jsonl
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, createWriteStream} from 'node:fs';
import {dirname} from 'node:path';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';

import {createOfficialArena} from './official_arena.mjs';
import {createBot} from '../strategy.mjs';
import {createChallenger} from '../challenger.mjs';
import {
  createTracker,
  buildActionMask,
  encodeAction,
  decodeAction,
  dimsForSeed,
} from './features.mjs';

const {values} = parseArgs({
  options: {
    model: {type: 'string', default: 'training/model_bc_v2.pt'},
    games: {type: 'string', default: '120'},
    seed: {type: 'string', default: '5001'},
    cap: {type: 'string', default: '500'},
    out: {type: 'string', default: 'training/data/dagger_r1.jsonl'},
  },
});

const games = Math.max(1, Number(values.games) || 120);
const startSeed = Math.max(1, Number(values.seed) || 5001);
const cap = Math.max(50, Number(values.cap) || 500);
const outPath = values.out;

function mistakeWeight(reason = '', isHalf = false, agreed = false) {
  if (reason === 'WAIT') return agreed ? 0.35 : 0.9;
  const critical = /直取敌将|截断突袭|回援主将|消耗突袭/.test(reason);
  const tactical = /夺取城池|夺敌城池|迎击敌军|进逼敌将/.test(reason);
  if (agreed) {
    let w = critical ? 1.5 : tactical ? 1.2 : 0.9;
    if (isHalf) w = Math.max(w, 2.0);
    return w;
  }
  let w = critical ? 3.2 : tactical ? 2.2 : 1.5;
  if (isHalf) w = Math.max(w, 2.5);
  return w;
}

mkdirSync(dirname(outPath), {recursive: true});
const stream = createWriteStream(outPath, {encoding: 'utf8'});

const py = spawn('training/.venv/bin/python', ['training/infer_server.py', '--model', values.model], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const rl = createInterface({input: py.stdout});
const nextLine = () => new Promise(resolve => rl.once('line', resolve));

const ready = JSON.parse(await nextLine());
if (!ready.ready) throw new Error('Inference server failed to start');

async function infer(v, planes, mask) {
  py.stdin.write(JSON.stringify({h: v.height, w: v.width, planes, mask}) + '\n');
  return JSON.parse(await nextLine());
}

let totalSamples = 0;
let agreeCount = 0;
let disagreeCount = 0;
let criticalBlunders = 0;
let skippedReversals = 0;
let halfSamples = 0;
let nnWins = 0;
let losses = 0;
let ties = 0;
const t0 = Date.now();

for (let g = 0; g < games; g++) {
  const seed = startSeed + g;
  const swap = g % 2 === 1;
  const {width, height} = dimsForSeed(seed);
  const vsLegacy = g % 10 < 7; // 70% vs 老北辰, 30% vs 挑战者
  const oppName = vsLegacy ? 'legacy' : 'challenger';
  const arena = createOfficialArena({seed, swap, width, height});

  const tracker = createTracker();
  const teacher = createBot(); // 同步观察 V2 的视角给出专家修正
  const rival = vsLegacy ? createBot() : createChallenger();
  let prevNnMove = null;

  while (arena.winner === null && arena.turn <= cap) {
    const v0 = arena.view(0);
    const v1 = arena.view(1);
    const planes = tracker.encodePlanes(v0);
    const mask = buildActionMask(v0);

    const res0 = await infer(v0, planes, mask);
    const nnMove = decodeAction(res0.action, v0.width, v0.height);
    const teacherMove = teacher(v0);
    const rivalMove = rival(v1);

    const {action: tAct, isHalf} = encodeAction(teacherMove, v0);
    const reason = teacherMove ? (teacherMove.reason ?? '出兵') : 'WAIT';
    const agreed = (res0.action === tAct);
    const isEmergency = /直取敌将|截断突袭|回援主将|消耗突袭/.test(reason);
    const isTeacherReversal = Boolean(
      teacherMove && prevNnMove
      && teacherMove.from === prevNnMove.to
      && teacherMove.to === prevNnMove.from
    );

    // 关键修复：跳过老师在非紧急情况下要求立刻 B->A 逆行的污染样本，彻底保护 Ch10 防乒乓权重！
    if (isTeacherReversal && !isEmergency) {
      skippedReversals++;
    } else if (tAct >= 0 && mask[tAct] === 1) {
      const w = mistakeWeight(reason, isHalf, agreed);
      if (agreed) agreeCount++;
      else {
        disagreeCount++;
        if (w >= 3.2) criticalBlunders++;
      }
      if (isHalf) halfSamples++;

      const sample = {
        seed,
        turn: v0.turn,
        w: v0.width,
        h: v0.height,
        opp: oppName,
        action: tAct,
        half: isHalf,
        weight: w,
        reason,
        agreed,
        planes,
        mask,
      };
      const ok = stream.write(JSON.stringify(sample) + '\n');
      if (!ok) await once(stream, 'drain');
      totalSamples++;
    }

    prevNnMove = nnMove;
    tracker.recordMove(nnMove);
    arena.step([nnMove, rivalMove]);
  }

  if (arena.winner === 0) nnWins++;
  else if (arena.winner === 1) losses++;
  else ties++;

  if ((g + 1) % 20 === 0 || g + 1 === games) {
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    const rate = totalSamples ? (agreeCount / totalSamples * 100).toFixed(1) : '0.0';
    process.stderr.write(
      `[dagger] ${g + 1}/${games} (${sec}s) | V2胜:${nnWins} 负:${losses} 平:${ties} | 样本:${totalSamples} 一致率:${rate}% 致命错题:${criticalBlunders} half:${halfSamples}\n`
    );
  }
}

py.stdin.end();
stream.end();
await once(stream, 'finish');

console.log(JSON.stringify({
  model: values.model,
  out: outPath,
  games,
  nnWins,
  losses,
  ties,
  totalSamples,
  agreeRate: totalSamples ? Number((agreeCount / totalSamples).toFixed(4)) : 0,
  disagreeCount,
  criticalBlunders,
  skippedReversals,
  halfSamples,
  sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
}, null, 2));
