// 北辰 1v1 样本回放工作台本地服务（零第三方依赖，Node 24 原生）
// 启动: node training/replay_server.mjs [PORT=4173]
import http from 'node:http';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

import {createArena} from '../arena.mjs';
import {createOfficialArena} from './official_arena.mjs';
import {createBot} from '../strategy.mjs';
import {createChallenger} from '../challenger.mjs';
import {baselines} from '../baselines.mjs';
import {
  createTracker,
  buildActionMask,
  decodeAction,
  actionText,
  dimsForSeed,
} from './features.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const PORT = Number(process.env.PORT || process.argv[2]) || 4173;
const HOST = '127.0.0.1';
const STUDIO_VERSION = '4.0';

function normalizeArena(raw, fallback = 'legacy') {
  if (raw === 'official' || raw === 'legacy') return raw;
  return fallback;
}

function makeArena(arenaKind, opts) {
  return arenaKind === 'official' ? createOfficialArena(opts) : createArena(opts);
}

const V4_100_PATH = join(HERE, 'eval_official_v4_100_1000t_moves.json');
const V4_MOVES_PATH = existsSync(V4_100_PATH) ? V4_100_PATH : join(HERE, 'eval_official_v4_pro_50_moves.json');
const V3_MOVES_PATH = join(HERE, 'eval_official_v3_50_moves.json');
const ALL_MOVES_PATH = existsSync(V4_MOVES_PATH)
  ? V4_MOVES_PATH
  : (existsSync(V3_MOVES_PATH) ? V3_MOVES_PATH : join(HERE, 'eval_50_all_moves.json'));
const LIVE_MODEL_PATH = existsSync(join(HERE, 'model_bc_v4_pro.pt'))
  ? join(HERE, 'model_bc_v4_pro.pt')
  : (existsSync(join(HERE, 'model_bc_v3.pt'))
    ? join(HERE, 'model_bc_v3.pt')
    : join(HERE, 'model_bc_v2.pt'));
const TEACHER_INDEX_PATH = join(HERE, 'teacher_256_index.json');
const STUDIO_HTML_PATH = join(HERE, 'replay_studio.html');

const OPPONENTS = [
  ['challenger', createChallenger],
  ['expand', baselines.expand],
  ['rush', baselines.rush],
];

function bucketWeight(reason = '', isHalf = false) {
  if (reason === 'WAIT') return 0.4;
  let w = 1.0;
  if (/直取敌将|截断突袭|回援主将|消耗突袭/.test(reason)) w = 3.0;
  else if (/夺取城池|夺敌城池|迎击敌军|进逼敌将/.test(reason)) w = 2.0;
  if (isHalf) w = Math.max(w, 2.0);
  return w;
}

// 懒加载 50 局 V2 全量对战录像缓存
let v2Cache = null;
let v2Mtime = 0;
function loadV2All() {
  if (!existsSync(ALL_MOVES_PATH)) return null;
  const raw = readFileSync(ALL_MOVES_PATH, 'utf8');
  if (!v2Cache || raw.length !== v2Mtime) {
    v2Cache = JSON.parse(raw);
    v2Mtime = raw.length;
  }
  return v2Cache;
}

// 精确复现 collect.mjs 单局教学对局
function simulateTeacherGame(seed, cap = 500, customOpp = null, customSwap = null, arenaKind = 'legacy') {
  const resolvedArena = normalizeArena(arenaKind, 'legacy');
  const g = Math.max(0, seed - 1);
  const swap = customSwap !== null ? Boolean(customSwap) : (g % 2 === 1);
  const {width, height} = dimsForSeed(seed);
  const [oppName, createOpp] = customOpp
    ? (OPPONENTS.find(o => o[0] === customOpp)
      ?? (customOpp === 'legacy' ? ['legacy', createBot] : OPPONENTS[0]))
    : OPPONENTS[g % OPPONENTS.length];

  const arena = makeArena(resolvedArena, {seed, swap, width, height});
  const blue = createBot();
  const red = createOpp();

  const reasons = [];
  const intern = r => {
    if (!r) return -1;
    let i = reasons.indexOf(r);
    if (i < 0) {
      i = reasons.length;
      reasons.push(r);
    }
    return i;
  };

  const moves = [];
  let blueHalf = 0;
  let highWeightSteps = 0;

  while (arena.winner === null && arena.turn <= cap) {
    const v0 = arena.view(0);
    const v1 = arena.view(1);
    const m0 = blue(v0);
    const m1 = red(v1);
    const isHalf0 = Boolean(m0?.half) && v0.armies[m0.from] >= 3;
    const isHalf1 = Boolean(m1?.half) && v1.armies[m1.from] >= 3;
    const r0 = m0 ? (m0.reason ?? '出兵') : 'WAIT';
    const r1 = m1 ? (m1.reason ?? '') : 'WAIT';
    const bw = bucketWeight(r0, isHalf0);
    if (isHalf0) blueHalf++;
    if (bw >= 2.0) highWeightSteps++;

    moves.push([
      m0 ? m0.from : -1,
      m0 ? m0.to : -1,
      isHalf0 ? 1 : 0,
      m1 ? m1.from : -1,
      m1 ? m1.to : -1,
      isHalf1 ? 1 : 0,
      intern(r0),
      intern(r1),
      bw,
    ]);
    arena.step([m0, m1]);
  }

  const fv = arena.view(0);
  return {
    kind: 'teacher',
    arena: resolvedArena,
    title: `监督学习样本 · Seed #${seed} (老北辰 vs ${oppName})`,
    blueLabel: '🔵 蓝方 教师老北辰 (strategy.mjs)',
    redLabel: `🔴 红方 陪练 (${oppName})`,
    seed,
    swap,
    opp: oppName,
    width,
    height,
    swampCount: fv.swamps.length,
    winner: arena.winner,
    turns: arena.turn - 1,
    blueHalf,
    highWeightSteps,
    finalScores: fv.scores,
    reasons,
    moves,
  };
}

// 256 局监督学习样本目录（首次按需生成并落盘缓存）
let teacherIndexCache = null;
function getTeacherIndex() {
  if (teacherIndexCache) return teacherIndexCache;
  if (existsSync(TEACHER_INDEX_PATH)) {
    try {
      teacherIndexCache = JSON.parse(readFileSync(TEACHER_INDEX_PATH, 'utf8'));
      return teacherIndexCache;
    } catch {}
  }
  const list = [];
  for (let seed = 1; seed <= 256; seed++) {
    const sim = simulateTeacherGame(seed, 500);
    list.push({
      seed: sim.seed,
      swap: sim.swap,
      opp: sim.opp,
      w: sim.width,
      h: sim.height,
      swamps: sim.swampCount,
      winner: sim.winner,
      turns: sim.turns,
      bA: sim.finalScores[0].total,
      bT: sim.finalScores[0].tiles,
      rA: sim.finalScores[1].total,
      rT: sim.finalScores[1].tiles,
      half: sim.blueHalf,
      hiW: sim.highWeightSteps,
    });
  }
  teacherIndexCache = list;
  try {
    writeFileSync(TEACHER_INDEX_PATH, JSON.stringify(list));
  } catch {}
  return list;
}

// 常驻推理服务（按需懒启动，串行排队避免多请求交错）
let inferProc = null;
let inferReady = null;
let inferLineWaiters = [];
let inferQueue = Promise.resolve();

function ensureInfer() {
  if (inferProc && !inferProc.killed && inferReady) return inferReady;
  inferReady = new Promise((resolve, reject) => {
    const pyBin = join(HERE, '.venv', 'bin', 'python');
    const script = join(HERE, 'infer_server.py');
    const model = LIVE_MODEL_PATH;
    const proc = spawn(pyBin, [script, '--model', model], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    inferProc = proc;
    const rl = createInterface({input: proc.stdout});
    let booted = false;
    rl.on('line', line => {
      if (!booted) {
        booted = true;
        try {
          const msg = JSON.parse(line);
          if (msg.ready) resolve(proc);
          else reject(new Error('infer_server not ready'));
        } catch (err) {
          reject(err);
        }
        return;
      }
      const next = inferLineWaiters.shift();
      if (next) next.resolve(JSON.parse(line));
    });
    proc.on('exit', () => {
      inferProc = null;
      inferReady = null;
      while (inferLineWaiters.length) {
        inferLineWaiters.shift().reject(new Error('infer_server exited'));
      }
    });
  });
  return inferReady;
}

function callInfer(payload) {
  return ensureInfer().then(proc => new Promise((resolve, reject) => {
    inferLineWaiters.push({resolve, reject});
    proc.stdin.write(JSON.stringify(payload) + '\n');
  }));
}

async function runLiveV2Match({seed, swap, mode, cap, arena: arenaKind = 'official'}) {
  const resolvedArena = normalizeArena(arenaKind, 'official');
  const {width, height} = dimsForSeed(seed);
  const arena = makeArena(resolvedArena, {seed, swap, width, height});
  const tracker0 = createTracker();
  const tracker1 = mode === 'v2_v2' ? createTracker() : null;

  let redBot = null;
  let redLabel = '🔴 红方 老北辰 (strategy.mjs)';
  if (mode === 'v2_legacy') {
    redBot = createBot();
  } else if (mode === 'v2_challenger') {
    redBot = createChallenger();
    redLabel = '🔴 红方 挑战者 (challenger.mjs)';
  } else if (mode === 'v2_expand') {
    redBot = baselines.expand();
    redLabel = '🔴 红方 扩地基线 (expand)';
  } else if (mode === 'v2_rush') {
    redBot = baselines.rush();
    redLabel = '🔴 红方 速攻基线 (rush)';
  } else if (mode === 'v2_v2') {
    redLabel = '🔴 红方 V4 镜像 (75★Pro · 18ch)';
  } else {
    redBot = createBot();
  }

  const reasons = [];
  const intern = r => {
    if (!r) return -1;
    let i = reasons.indexOf(r);
    if (i < 0) {
      i = reasons.length;
      reasons.push(r);
    }
    return i;
  };

  const moves = [];
  let nnHalfMoves = 0;

  while (arena.winner === null && arena.turn <= cap) {
    const v0 = arena.view(0);
    const v1 = arena.view(1);
    const planes0 = tracker0.encodePlanes(v0);
    const mask0 = buildActionMask(v0);
    const res0 = await callInfer({h: v0.height, w: v0.width, planes: planes0, mask: mask0});
    const m0 = decodeAction(res0.action, v0.width, v0.height);
    tracker0.recordMove(m0);
    if (m0?.half) nnHalfMoves++;

    let m1 = null;
    let r1 = '';
    if (mode === 'v2_v2') {
      const planes1 = tracker1.encodePlanes(v1);
      const mask1 = buildActionMask(v1);
      const res1 = await callInfer({h: v1.height, w: v1.width, planes: planes1, mask: mask1});
      m1 = decodeAction(res1.action, v1.width, v1.height);
      tracker1.recordMove(m1);
      r1 = res1.top3?.[0] ? `V4镜像 ${(res1.top3[0].prob * 100).toFixed(0)}%` : 'WAIT';
    } else {
      m1 = redBot(v1);
      r1 = m1 ? (m1.reason ?? '规则出兵') : 'WAIT';
    }

    const top3 = (res0.top3 || []).map(t => [actionText(t.action, v0.width, v0.height), Math.round(t.prob * 1000) / 1000]);
    const t0 = top3[0] ?? ['', 0];
    const t1 = top3[1] ?? ['', 0];
    const t2 = top3[2] ?? ['', 0];
    moves.push([
      m0 ? m0.from : -1,
      m0 ? m0.to : -1,
      m0?.half ? 1 : 0,
      m1 ? m1.from : -1,
      m1 ? m1.to : -1,
      m1?.half ? 1 : 0,
      intern(r1),
      t0[0], t0[1],
      t1[0], t1[1],
      t2[0], t2[1],
      Math.round((res0.entropy || 0) * 100) / 100,
    ]);
    arena.step([m0, m1]);
  }

  const fv = arena.view(0);
  return {
    kind: 'v2',
    arena: resolvedArena,
    title: `⚡ 现场实测 · Seed #${seed} (${mode === 'v2_v2' ? 'V4 镜像内战' : 'V4 vs ' + mode.replace('v2_', '')})`,
    blueLabel: '🔵 蓝方 V4 (75★Pro · 18ch)',
    redLabel,
    seed,
    swap,
    width,
    height,
    swampCount: fv.swamps.length,
    winner: arena.winner,
    turns: arena.turn - 1,
    nnHalfMoves,
    finalScores: fv.scores,
    reasons,
    moves,
  };
}

function diagnoseV2Game(found, defaultArena = 'legacy') {
  const {seed, swap, width, height, moves} = found;
  const arenaKind = normalizeArena(found.arena, defaultArena);
  const arena = makeArena(arenaKind, {seed, swap, width, height});
  const teacher = createBot();
  const reasons = [];
  const intern = r => {
    if (!r) return -1;
    let i = reasons.indexOf(r);
    if (i < 0) { i = reasons.length; reasons.push(r); }
    return i;
  };
  const fmt = (from, to, half) => {
    if (from < 0) return 'WAIT';
    const fx = (from % width) + 1, fy = Math.floor(from / width) + 1;
    let dir = '?';
    if (to === from - width) dir = '↑';
    else if (to === from + width) dir = '↓';
    else if (to === from - 1) dir = '←';
    else if (to === from + 1) dir = '→';
    return `(${fx},${fy})${dir}${half ? '½' : ''}`;
  };

  const perTurn = [];
  const mistakes = [];
  let agree = 0;

  for (let i = 0; i < moves.length; i++) {
    const r = moves[i];
    const v0 = arena.view(0);
    const m0 = r[0] >= 0 ? {from: r[0], to: r[1], half: Boolean(r[2])} : null;
    const m1 = r[3] >= 0 ? {from: r[3], to: r[4], half: Boolean(r[5])} : null;
    const tm = teacher(v0);
    const tFrom = tm ? tm.from : -1;
    const tTo = tm ? tm.to : -1;
    const tHalf = tm && tm.half && v0.armies[tm.from] >= 3 ? 1 : 0;
    const tReason = tm ? (tm.reason ?? '规则建议') : 'WAIT';
    const same = (r[0] === tFrom && r[1] === tTo && (r[2] ? 1 : 0) === tHalf);
    if (same) agree++;

    let sev = 0;
    if (!same) {
      if (/直取敌将|回援主将|截断突袭|消耗突袭/.test(tReason)) sev = 3;
      else if (/夺取城池|夺敌城池|迎击敌军|进逼敌将/.test(tReason)) sev = 2;
      else if (tReason !== 'WAIT' || r[0] >= 0) sev = 1;
    }

    perTurn.push([tFrom, tTo, tHalf, intern(tReason), sev, same ? 1 : 0]);
    if (sev >= 2 || (sev === 1 && r[0] < 0 && tFrom >= 0)) {
      mistakes.push({
        idx: i,
        turn: v0.turn,
        sev,
        reason: tReason,
        v2Txt: fmt(r[0], r[1], r[2]),
        teacherTxt: fmt(tFrom, tTo, tHalf),
        v2Prob: r[8] ?? 0,
      });
    }
    arena.step([m0, m1]);
  }

  mistakes.sort((a, b) => (b.sev - a.sev) || (a.idx - b.idx));
  const picked = [];
  for (const m of mistakes) {
    if (picked.some(p => Math.abs(p.idx - m.idx) <= 4 && p.reason === m.reason)) continue;
    picked.push(m);
    if (picked.length >= 12) break;
  }
  picked.sort((a, b) => a.idx - b.idx);

  return {
    seed,
    totalTurns: moves.length,
    agree,
    agreeRate: moves.length ? Math.round((agree / moves.length) * 1000) / 10 : 0,
    criticalCount: perTurn.filter(x => x[4] >= 2).length,
    reasons,
    perTurn,
    mistakes: picked,
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const ENGINE_ALLOWLIST = {
  '/engine/arena.mjs': join(ROOT, 'arena.mjs'),
  '/engine/features.mjs': join(HERE, 'features.mjs'),
  '/engine/official_arena.mjs': join(HERE, 'official_arena.mjs'),
};

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${HOST}:${PORT}`);
    const p = u.pathname;

    if (p === '/' || p === '/index.html') {
      const html = readFileSync(STUDIO_HTML_PATH, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Pragma': 'no-cache',
      });
      res.end(html);
      return;
    }

    if (p === '/api/version') {
      sendJson(res, 200, {version: STUDIO_VERSION});
      return;
    }

    if (ENGINE_ALLOWLIST[p]) {
      let src = readFileSync(ENGINE_ALLOWLIST[p], 'utf8');
      if (p === '/engine/official_arena.mjs') {
        src = src.replace(/from\s+['"]\.\.\/arena\.mjs['"]/g, "from './arena.mjs'");
      }
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      });
      res.end(src);
      return;
    }

    if (p === '/api/diagnose') {
      const seed = Math.max(1, Math.min(999999, Number(u.searchParams.get('seed')) || 1020));
      const v2 = loadV2All();
      const found = v2?.games.find(g => g.seed === seed);
      if (!found) {
        sendJson(res, 404, {error: `仅支持已录制的 V4 实战样本诊断 (Seed #${seed} 未找到)`});
        return;
      }
      sendJson(res, 200, diagnoseV2Game(found, v2?.arena || 'legacy'));
      return;
    }

    if (p === '/api/catalog') {
      const v2 = loadV2All();
      const v2Games = v2 ? v2.games.map(g => ({
        seed: g.seed,
        swap: g.swap,
        arena: g.arena || v2.arena || 'legacy',
        w: g.width,
        h: g.height,
        swamps: g.swampCount,
        winner: g.winner,
        turns: g.turns,
        bA: g.finalScores[0].total,
        bT: g.finalScores[0].tiles,
        rA: g.finalScores[1].total,
        rT: g.finalScores[1].tiles,
        rev: g.immediateReversals,
        half: g.nnHalfMoves,
        osc: g.oscillationEvents,
      })) : [];
      sendJson(res, 200, {
        readyV2: Boolean(v2),
        v2Count: v2Games.length,
        v2Games,
        teacherCount: 256,
      });
      return;
    }

    if (p === '/api/teacher-index') {
      sendJson(res, 200, {games: getTeacherIndex()});
      return;
    }

    if (p === '/api/replay') {
      const kind = u.searchParams.get('kind') || 'v2';
      const seed = Math.max(1, Math.min(999999, Number(u.searchParams.get('seed')) || 1020));

      if (kind === 'v2') {
        const v2 = loadV2All();
        const found = v2?.games.find(g => g.seed === seed);
        if (!found) {
          sendJson(res, 404, {error: `未找到 V4 样本 Seed #${seed}`});
          return;
        }
        sendJson(res, 200, {
          kind: 'v2',
          arena: found.arena || v2.arena || 'legacy',
          title: `V4 实战样本 · Seed #${found.seed}`,
          blueLabel: '🔵 蓝方 V4 (75★Pro · 18ch)',
          redLabel: '🔴 红方 老北辰 (strategy.mjs)',
          seed: found.seed,
          swap: found.swap,
          width: found.width,
          height: found.height,
          swampCount: found.swampCount,
          winner: found.winner,
          turns: found.turns,
          nnHalfMoves: found.nnHalfMoves,
          immediateReversals: found.immediateReversals,
          finalScores: found.finalScores,
          reasons: v2.reasons,
          moves: found.moves,
        });
        return;
      }

      if (kind === 'teacher') {
        const arenaKind = normalizeArena(u.searchParams.get('arena'), 'legacy');
        sendJson(res, 200, simulateTeacherGame(seed, 500, null, null, arenaKind));
        return;
      }

      sendJson(res, 400, {error: `不支持的样本库: ${kind}`});
      return;
    }

    if (p === '/api/live') {
      const seed = Math.max(1, Math.min(999999, Number(u.searchParams.get('seed')) || 2026));
      const swap = u.searchParams.get('swap') === '1';
      const mode = u.searchParams.get('mode') || 'v2_legacy';
      const arenaKind = normalizeArena(u.searchParams.get('arena'), 'official');
      const cap = Math.max(50, Math.min(1500, Number(u.searchParams.get('cap')) || 1000));

      if (mode.startsWith('legacy_')) {
        const opp = mode.replace('legacy_', '');
        const sim = simulateTeacherGame(seed, cap, opp, swap, arenaKind);
        sim.title = `⚡ 现场规则对抗 · Seed #${seed} (老北辰 vs ${opp})`;
        sendJson(res, 200, sim);
        return;
      }

      const result = await new Promise((resolve, reject) => {
        inferQueue = inferQueue.then(() => runLiveV2Match({seed, swap, mode, cap, arena: arenaKind}))
          .then(resolve, reject);
      });
      sendJson(res, 200, result);
      return;
    }

    res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, {error: String(err?.message || err)});
  }
});

server.listen(PORT, HOST, () => {
  console.log(`READY http://${HOST}:${PORT}`);
});
