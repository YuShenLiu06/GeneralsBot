// V2 统一特征工程与 8 方向（含对半分兵）+ WAIT 动作编码，供 collect.mjs 和 eval_match.mjs 共用。
// 严格仅基于机器人自身每步可见的 view 与自身上一步动作，绝不读取迷雾后的真值状态。

export const IN_CHANNELS = 18;
export const NUM_DIRS = 8; // 0..3: 全军 (上/下/左/右), 4..7: 对半分兵 (上/下/左/右)

const TRAIL_DECAY = [1.0, 0.8, 0.6, 0.4, 0.25, 0.1];
const DIR_SYMBOLS = ['↑', '↓', '←', '→'];

function round4(x) {
  return Math.round(x * 10000) / 10000 || 0;
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// 按种子确定性生成 18..23 之间的 1v1 地图宽高（更贴近官方 1v1 尺寸）。
export function dimsForSeed(seed) {
  let s = ((seed >>> 0) ^ 0x9e3779b9) >>> 0;
  const next = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    width: 18 + Math.floor(next() * 6),
    height: 18 + Math.floor(next() * 6),
  };
}

// 方向编码: 0=上, 1=下, 2=左, 3=右
export function encodeDirection(from, to, w) {
  if (to === from - w) return 0;
  if (to === from + w) return 1;
  if (to === from - 1) return 2;
  if (to === from + 1) return 3;
  return -1;
}

// 将动作对象编码为 [0, 8*H*W] 整数：
//   0..3: 全军出击 (half=false)
//   4..7: 对半分兵 (half=true，且仅当源格 armies >= 3；2 兵分半等价于全军，归并到 0..3)
//   8*H*W: WAIT
export function encodeAction(move, view) {
  const {width: w, height: h, armies} = view;
  const n = w * h;
  if (!move) return {action: NUM_DIRS * n, isHalf: false};
  const dir = encodeDirection(move.from, move.to, w);
  if (dir < 0) return {action: -1, isHalf: false};
  const isHalf = Boolean(move.half) && armies[move.from] >= 3;
  const ch = isHalf ? dir + 4 : dir;
  return {action: ch * n + move.from, isHalf};
}

// 合法动作掩码 (8 * H * W + 1)：
//   0..3: 源格为我方且 armies >= 2 且目标非山脉；若是可见中立城池，硬禁止「打不下来白喂兵」(force <= cityArmies)
//   4..7: 源格为我方且 armies >= 3 且目标非山脉；若是可见中立城池，硬禁止半兵打不下来
//   8*H*W: WAIT 永远合法
export function buildActionMask(v) {
  const {width: w, height: h, playerIndex: me, terrain, armies, cities} = v;
  const n = w * h;
  const citySet = new Set(cities ?? []);
  const mask = new Array(NUM_DIRS * n + 1).fill(0);
  mask[NUM_DIRS * n] = 1;
  for (let i = 0; i < n; i++) {
    if (terrain[i] !== me || armies[i] < 2) continue;
    const fullForce = armies[i] - 1;
    const canHalf = armies[i] >= 3;
    const halfForce = Math.floor(armies[i] / 2);
    const x = i % w;
    const y = Math.floor(i / w);
    const dirs = [
      y > 0 ? i - w : -1,
      y < h - 1 ? i + w : -1,
      x > 0 ? i - 1 : -1,
      x < w - 1 ? i + 1 : -1,
    ];
    for (let d = 0; d < 4; d++) {
      const to = dirs[d];
      if (to >= 0 && terrain[to] >= -1) {
        const isNeutralCity = terrain[to] === -1 && citySet.has(to);
        if (!isNeutralCity || fullForce > armies[to]) {
          mask[d * n + i] = 1;
        }
        if (canHalf && (!isNeutralCity || halfForce > armies[to])) {
          mask[(d + 4) * n + i] = 1;
        }
      }
    }
  }
  return mask;
}

export function decodeAction(action, w, h) {
  const n = w * h;
  if (action === NUM_DIRS * n) return null;
  const ch = Math.floor(action / n);
  const from = action % n;
  const half = ch >= 4;
  const d = ch % 4;
  const deltas = [-w, w, -1, 1];
  return {from, to: from + deltas[d], half};
}

export function actionText(action, w, h) {
  const n = w * h;
  if (action === NUM_DIRS * n) return 'WAIT';
  const ch = Math.floor(action / n);
  const from = action % n;
  const half = ch >= 4;
  const d = ch % 4;
  return `(${(from % w) + 1},${Math.floor(from / w) + 1})${DIR_SYMBOLS[d]}${half ? '½' : ''}`;
}

// 单局局部视野追踪器：仅依赖当前可见 view 与机器人自身的历史动作。
export function createTracker() {
  let n = 0;
  let seen = null;
  let memCity = null;
  let memEnemy = null;
  let lastVisOwner = null;
  let foundEnemyGen = false;
  let prevEnemyTotal = null;
  let lastTurn = -1;
  let lastEnemyDrop = 0;
  // T50 (官方显示 25 轮第一次全图增兵) 锁存的对手/我方格数差快照
  let t50Locked = false;
  let t50TileDiffRaw = 0;
  let t50PaceVal = 0;
  // 第 1 步仅凭公开山体轮廓 (-2/-4) 预计算的静态开阔度 & 天然隘口图
  let staticReady = false;
  let openNorm = null;
  let chokePrior = null;
  // 最近 6 步我方动作（最新在索引 0），用于生成 recentTrail
  const recentMoves = [];

  function initIfNeeded(size) {
    if (seen && n === size) return;
    n = size;
    seen = new Uint8Array(n);
    memCity = new Uint8Array(n);
    memEnemy = new Uint8Array(n);
    lastVisOwner = new Int8Array(n).fill(-3);
    staticReady = false;
    openNorm = new Float32Array(n);
    chokePrior = new Float32Array(n);
  }

  // 100% 合法：仅读取第 1 步已公开的山脉/建筑轮廓 (-2/-4) 与我方出生点，算出开阔度 & 天然隘口图
  function computeStaticGeometry(w, h, terrain, myGen) {
    const size = w * h;
    const isWall = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      if (terrain[i] === -2 || terrain[i] === -4) isWall[i] = 1;
    }

    // 1. 每格 3 步 BFS 局部开阔度 (0=狭小山区口袋, 1=开阔平原)
    const openRaw = new Float32Array(size);
    const stamp = new Int32Array(size);
    const qPos = new Int32Array(size);
    const qDist = new Int8Array(size);
    let tok = 0;
    for (let i = 0; i < size; i++) {
      if (isWall[i]) continue;
      tok++;
      let head = 0, tail = 0;
      qPos[tail] = i;
      qDist[tail++] = 0;
      stamp[i] = tok;
      while (head < tail) {
        const p = qPos[head];
        const d = qDist[head++];
        if (d >= 3) continue;
        const x = p % w, y = (p - x) / w;
        if (x > 0 && !isWall[p - 1] && stamp[p - 1] !== tok) { stamp[p - 1] = tok; qPos[tail] = p - 1; qDist[tail++] = d + 1; }
        if (x + 1 < w && !isWall[p + 1] && stamp[p + 1] !== tok) { stamp[p + 1] = tok; qPos[tail] = p + 1; qDist[tail++] = d + 1; }
        if (y > 0 && !isWall[p - w] && stamp[p - w] !== tok) { stamp[p - w] = tok; qPos[tail] = p - w; qDist[tail++] = d + 1; }
        if (y + 1 < h && !isWall[p + w] && stamp[p + w] !== tok) { stamp[p + w] = tok; qPos[tail] = p + w; qDist[tail++] = d + 1; }
      }
      openRaw[i] = tail;
      openNorm[i] = clamp((tail - 7) / 14, 0, 1);
    }

    // 2. 天然隘口瓶颈通道 (Ch16): 从我王出发到所有远端格 (dist>=12) 的最短路流量 × 山墙/边界夹角
    chokePrior.fill(0);
    if (myGen >= 0 && myGen < size) {
      const dist = new Int16Array(size).fill(-1);
      const order = [];
      const parentCount = new Uint8Array(size);
      const parents = new Int32Array(size * 4);
      dist[myGen] = 0;
      order.push(myGen);
      for (let idx = 0; idx < order.length; idx++) {
        const p = order[idx];
        const dp = dist[p];
        const x = p % w, y = (p - x) / w;
        const nbs = [];
        if (x > 0) nbs.push(p - 1);
        if (x + 1 < w) nbs.push(p + 1);
        if (y > 0) nbs.push(p - w);
        if (y + 1 < h) nbs.push(p + w);
        for (const nb of nbs) {
          if (isWall[nb]) continue;
          if (dist[nb] < 0) {
            dist[nb] = dp + 1;
            order.push(nb);
            parents[nb * 4 + parentCount[nb]++] = p;
          } else if (dist[nb] === dp + 1 && parentCount[nb] < 4) {
            parents[nb * 4 + parentCount[nb]++] = p;
          }
        }
      }

      // 逆拓扑顺序累计最短路流量（Brandes-style O(N)，毫秒内完成！）
      const traffic = new Float32Array(size);
      for (let idx = order.length - 1; idx >= 0; idx--) {
        const p = order[idx];
        if (dist[p] >= 12) traffic[p] += 1;
        const pc = parentCount[p];
        if (pc > 0 && traffic[p] > 0) {
          const share = traffic[p] / pc;
          for (let k = 0; k < pc; k++) {
            traffic[parents[p * 4 + k]] += share;
          }
        }
      }

      let maxChoke = 1e-6;
      for (let i = 0; i < size; i++) {
        if (isWall[i] || i === myGen || dist[i] < 2 || dist[i] > 14) continue;
        const x = i % w, y = (i - x) / w;
        let pinch = (x === 0 || x === w - 1 || y === 0 || y === h - 1) ? 1.5 : 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            if (isWall[ny * w + nx]) pinch += 1;
          }
        }
        // 只高亮真正被山体/边界夹窄的流量走廊
        const score = Math.log1p(traffic[i]) * (0.25 + pinch * 0.55);
        chokePrior[i] = score;
        if (score > maxChoke) maxChoke = score;
      }
      for (let i = 0; i < size; i++) {
        chokePrior[i] = round4(chokePrior[i] / maxChoke);
      }
    }
    staticReady = true;
  }

  function recordMove(move) {
    recentMoves.unshift(move ? {from: move.from, to: move.to} : null);
    if (recentMoves.length > TRAIL_DECAY.length) recentMoves.pop();
  }

  // 将当前可见视野 + 追踪记忆编码为 18 个特征平面 (18 x H x W)：
  //  0: own               (我方领地 0/1)
  //  1: enemy             (当前可见敌方 0/1)
  //  2: wall              (山脉/未知建筑 0/1)
  //  3: fog               (当前迷雾 0/1)
  //  4: city              (可见城池 0/1)
  //  5: swamp             (沼泽 0/1)
  //  6: gen               (我方主将 +1，可见敌将 -1)
  //  7: armyLog           (可见兵力 ±log1p(armies)/5)
  //  8: turnNorm          (min(1, turn/500) 全图常量)
  //  9: cyclePhase        ((turn % 50) / 50 全图常量)
  // 10: recentTrail       (最近 6 步我方移出/移入格按 1.0..0.1 衰减)
  // 11: memEnemyOrCity    (迷雾敌方 +0.6，记忆城池 +1.0)
  // 12: bayesianSpawn     (升级版贝叶斯老王雷达：距离×T50增速匹配山体开阔度×接触方向；找到敌将后清零)
  // 13: armyDiff          (tanh((us.total - them.total) / 50) 全图常量)
  // 14: tileDiff          (tanh((us.tiles - them.tiles) / 25) 全图常量)
  // 15: enemyArmyDrop     (clamp((prevEnemyTotal - them.total) / 40, 0, 1) 全图常量)
  // 16: chokepointPrior   (第 1 步公开山体算出的天然隘口瓶颈热力 0~1)
  // 17: t50PaceSnapshot   (T50=官方25轮锁存的 tanh((them.tiles - us.tiles)/6) 快照，直到找到敌将)
  function encodePlanes(v) {
    const {width: w, height: h, playerIndex: me, terrain, armies, generals, cities, swamps, turn, scores} = v;
    const size = w * h;
    initIfNeeded(size);

    const citySet = new Set(cities ?? []);
    const swampSet = new Set(swamps ?? []);
    const myGen = generals[me] ?? -1;
    if (!staticReady) computeStaticGeometry(w, h, terrain, myGen);

    const enemyGen = generals.find((g, idx) => idx !== me && g >= 0) ?? -1;
    if (enemyGen >= 0) foundEnemyGen = true;

    const us = scores?.find(s => s.i === me) ?? {total: 0, tiles: 0};
    const them = scores?.find(s => s.i !== me) ?? {total: 0, tiles: 0};

    if (!t50Locked && turn >= 50) {
      t50Locked = true;
      t50TileDiffRaw = them.tiles - us.tiles;
      t50PaceVal = round4(Math.tanh(t50TileDiffRaw / 6));
    }

    if (turn !== lastTurn) {
      if (prevEnemyTotal !== null) {
        lastEnemyDrop = round4(clamp((prevEnemyTotal - them.total) / 40, 0, 1));
      } else {
        lastEnemyDrop = 0;
      }
      prevEnemyTotal = them.total;
      lastTurn = turn;
    }

    const own = new Array(size).fill(0);
    const enemy = new Array(size).fill(0);
    const wall = new Array(size).fill(0);
    const fog = new Array(size).fill(0);
    const city = new Array(size).fill(0);
    const swamp = new Array(size).fill(0);
    const gen = new Array(size).fill(0);
    const armyLog = new Array(size).fill(0);
    const turnNorm = new Array(size).fill(round4(Math.min(1, turn / 500)));
    const cyclePhase = new Array(size).fill(round4((turn % 50) / 50));
    const recentTrail = new Array(size).fill(0);
    const memEnemyOrCity = new Array(size).fill(0);
    const diagPrior = new Array(size).fill(0);
    const armyDiff = new Array(size).fill(round4(Math.tanh((us.total - them.total) / 50)));
    const tileDiff = new Array(size).fill(round4(Math.tanh((us.tiles - them.tiles) / 25)));
    const enemyArmyDrop = new Array(size).fill(lastEnemyDrop);
    const chokepointPlane = Array.from(chokePrior);
    const t50PacePlane = new Array(size).fill(foundEnemyGen ? 0 : t50PaceVal);

    for (let age = 0; age < recentMoves.length; age++) {
      const mv = recentMoves[age];
      if (!mv) continue;
      const decay = TRAIL_DECAY[age];
      if (mv.from >= 0 && mv.from < size && decay > recentTrail[mv.from]) recentTrail[mv.from] = decay;
      if (mv.to >= 0 && mv.to < size && decay > recentTrail[mv.to]) recentTrail[mv.to] = decay;
    }

    const hx = myGen >= 0 ? myGen % w : 0;
    const hy = myGen >= 0 ? Math.floor(myGen / w) : 0;
    const maxDist = myGen >= 0
      ? Math.max(1, Math.max(hx, w - 1 - hx) + Math.max(hy, h - 1 - hy))
      : 1;

    // 累计已知敌军重心，用于升级版贝叶斯老王雷达的接触方向收缩
    let foeSumX = 0, foeSumY = 0, foeCount = 0;
    for (let i = 0; i < size; i++) {
      const t = terrain[i];
      const inFog = t < -2; // -3 (FOG) 或 -4 (UNKNOWN_STRUCTURE)

      if (!inFog) {
        seen[i] = 1;
        if (citySet.has(i)) memCity[i] = 1;
        if (t >= 0 && t !== me) memEnemy[i] = 1;
        else memEnemy[i] = 0;
        lastVisOwner[i] = t;
      } else if (lastVisOwner[i] === me && !swampSet.has(i)) {
        // 曾经属于我方、非沼泽、如今进入迷雾：必然被敌方占领
        memEnemy[i] = 1;
        lastVisOwner[i] = -3;
      }

      if (memEnemy[i]) {
        foeSumX += i % w;
        foeSumY += Math.floor(i / w);
        foeCount++;
      }

      if (t === me) own[i] = 1;
      else if (t >= 0) enemy[i] = 1;
      else if (t === -2 || t === -4) wall[i] = 1;
      else if (t === -3) fog[i] = 1;

      if (citySet.has(i)) city[i] = 1;
      if (swampSet.has(i)) swamp[i] = 1;
      if (i === myGen) gen[i] = 1;
      else if (i === enemyGen) gen[i] = -1;

      if (armies[i] > 0) {
        const sign = t === me ? 1 : -1;
        armyLog[i] = round4(sign * Math.log1p(armies[i]) / 5);
      }

      if (memCity[i]) {
        memEnemyOrCity[i] = 1;
      } else if (inFog && memEnemy[i]) {
        memEnemyOrCity[i] = 0.6;
      }
    }

    // 升级版 Ch12: 贝叶斯老王定位雷达 (距离先验 × T50 增速匹配山体开阔度 × 首次接触重心方向)
    if (!foundEnemyGen && myGen >= 0) {
      const foeCx = foeCount > 0 ? foeSumX / foeCount : -1;
      const foeCy = foeCount > 0 ? foeSumY / foeCount : -1;
      const slowStrength = t50Locked ? clamp(-t50TileDiffRaw / 5, 0, 1) : 0;
      const fastStrength = t50Locked ? clamp(t50TileDiffRaw / 5, 0, 1) : 0;
      let maxPrior = 1e-6;
      for (let i = 0; i < size; i++) {
        if (seen[i] || terrain[i] !== -3) continue;
        const x = i % w, y = Math.floor(i / w);
        const d = Math.abs(x - hx) + Math.abs(y - hy);
        if (d < 12) continue;
        let sc = d / maxDist;
        const op = openNorm[i]; // 0=狭小山区, 1=开阔平原
        if (slowStrength > 0.15) {
          const tightBoost = 1.75 - 1.35 * op;
          sc *= 1 + slowStrength * (tightBoost - 1);
        } else if (fastStrength > 0.15) {
          const openBoost = 0.4 + 1.35 * op;
          sc *= 1 + fastStrength * (openBoost - 1);
        }
        if (foeCount > 0) {
          const dFoe = Math.abs(x - foeCx) + Math.abs(y - foeCy);
          sc *= Math.exp(-dFoe * 0.12);
        }
        diagPrior[i] = sc;
        if (sc > maxPrior) maxPrior = sc;
      }
      for (let i = 0; i < size; i++) {
        if (diagPrior[i] > 0) diagPrior[i] = round4(diagPrior[i] / maxPrior);
      }
    }

    return [
      own,
      enemy,
      wall,
      fog,
      city,
      swamp,
      gen,
      armyLog,
      turnNorm,
      cyclePhase,
      recentTrail,
      memEnemyOrCity,
      diagPrior,
      armyDiff,
      tileDiff,
      enemyArmyDrop,
      chokepointPlane,
      t50PacePlane,
    ];
  }

  return {encodePlanes, recordMove};
}
