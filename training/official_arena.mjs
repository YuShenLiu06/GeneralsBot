// 官方风格 Generals.io 1v1 地图与主将出生点生成器（完全复用 ../arena.mjs 的 createScenario 物理内核）。
// 规则对齐官方 1v1 标准（无沼泽、约 20% 集群山脉、双王主连通域且 >=15 曼哈顿距与开阔出生口、9~11 座 40~50 兵平衡不堵路中立城）。
import {createScenario} from '../arena.mjs';
import {dimsForSeed} from './features.mjs';

const LAND = -1;
const WALL = -2;
const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];
const MAX_ATTEMPTS = 64;

function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let n = Math.imul(state ^ (state >>> 15), 1 | state);
    n ^= n + Math.imul(n ^ (n >>> 7), 61 | n);
    return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
  };
}

function manhattan(a, b, width) {
  return Math.abs((a % width) - (b % width)) + Math.abs(Math.floor(a / width) - Math.floor(b / width));
}

function countOrthoOpen(p, width, height, blocked) {
  const x = p % width;
  const y = Math.floor(p / width);
  let count = 0;
  if (y > 0 && !blocked[p - width]) count++;
  if (y + 1 < height && !blocked[p + width]) count++;
  if (x > 0 && !blocked[p - 1]) count++;
  if (x + 1 < width && !blocked[p + 1]) count++;
  return count;
}

function countOrthoBlocked(p, width, height, blocked) {
  const x = p % width;
  const y = Math.floor(p / width);
  let count = 0;
  if (y > 0 && blocked[p - width]) count++;
  if (y + 1 < height && blocked[p + width]) count++;
  if (x > 0 && blocked[p - 1]) count++;
  if (x + 1 < width && blocked[p + 1]) count++;
  return count;
}

// 统计 p 周围 3×3 邻域（不含 p 自身，最多 8 格）中可通行平地数量；>=4 即同时保证含自身 >=5 且不含自身 >=4。
function countBox3x3OtherOpen(p, width, height, blocked) {
  const x = p % width;
  const y = Math.floor(p / width);
  let count = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= height) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = x + dx;
      if (nx < 0 || nx >= width) continue;
      if (!blocked[ny * width + nx]) count++;
    }
  }
  return count;
}

function largestOpenComponent(width, height, blocked) {
  const n = width * height;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let best = [];

  for (let start = 0; start < n; start++) {
    if (blocked[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    visited[start] = 1;
    queue[tail++] = start;
    while (head < tail) {
      const cur = queue[head++];
      const x = cur % width;
      const y = Math.floor(cur / width);
      if (y > 0) {
        const nb = cur - width;
        if (!blocked[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb; }
      }
      if (y + 1 < height) {
        const nb = cur + width;
        if (!blocked[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb; }
      }
      if (x > 0) {
        const nb = cur - 1;
        if (!blocked[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb; }
      }
      if (x + 1 < width) {
        const nb = cur + 1;
        if (!blocked[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb; }
      }
    }
    if (tail > best.length) {
      best = Array.from(queue.subarray(0, tail));
    }
  }

  const inComp = new Uint8Array(n);
  for (let i = 0; i < best.length; i++) inComp[best[i]] = 1;
  return {comp: best, inComp};
}

function bfsDistances(start, width, height, blocked) {
  const n = width * height;
  const dist = new Int32Array(n);
  dist.fill(-1);
  if (blocked[start]) return {dist, count: 0};

  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  dist[start] = 0;
  queue[tail++] = start;

  while (head < tail) {
    const cur = queue[head++];
    const nextD = dist[cur] + 1;
    const x = cur % width;
    const y = Math.floor(cur / width);
    if (y > 0) {
      const nb = cur - width;
      if (!blocked[nb] && dist[nb] < 0) { dist[nb] = nextD; queue[tail++] = nb; }
    }
    if (y + 1 < height) {
      const nb = cur + width;
      if (!blocked[nb] && dist[nb] < 0) { dist[nb] = nextD; queue[tail++] = nb; }
    }
    if (x > 0) {
      const nb = cur - 1;
      if (!blocked[nb] && dist[nb] < 0) { dist[nb] = nextD; queue[tail++] = nb; }
    }
    if (x + 1 < width) {
      const nb = cur + 1;
      if (!blocked[nb] && dist[nb] < 0) { dist[nb] = nextD; queue[tail++] = nb; }
    }
  }
  return {dist, count: tail};
}

function minNeighborDist(tile, width, height, dist) {
  const x = tile % width;
  const y = Math.floor(tile / width);
  let best = Infinity;
  if (y > 0 && dist[tile - width] >= 0 && dist[tile - width] < best) best = dist[tile - width];
  if (y + 1 < height && dist[tile + width] >= 0 && dist[tile + width] < best) best = dist[tile + width];
  if (x > 0 && dist[tile - 1] >= 0 && dist[tile - 1] < best) best = dist[tile - 1];
  if (x + 1 < width && dist[tile + 1] >= 0 && dist[tile + 1] < best) best = dist[tile + 1];
  return Number.isFinite(best) ? best + 1 : -1;
}

function shuffleInPlace(arr, rand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

// 生成自然集群山脉（~18%-22% 墙密度，呈山脊与小山群而非纯独立散点噪声）。
function generateClusteredWalls(width, height, rand) {
  const n = width * height;
  const minWalls = Math.ceil(n * 0.18);
  const maxWalls = Math.floor(n * 0.22);
  const targetRatio = 0.185 + rand() * 0.03; // [0.185, 0.215]，均值 0.200
  const targetWalls = Math.max(minWalls, Math.min(maxWalls, Math.round(n * targetRatio)));

  const wall = new Uint8Array(n);
  let wallCount = 0;
  let guard = 0;

  while (wallCount < targetWalls && guard++ < n * 6) {
    const start = Math.floor(rand() * n);
    if (wall[start]) continue;
    // 尽量从空旷处起笔新山脉，避免多条山脉粘成超大实心块
    if (guard < n * 3 && countOrthoBlocked(start, width, height, wall) >= 2) continue;

    // 约 82% 为 3~6 格山脊/山群，约 18% 为 1~2 格孤峰/碎岩，保持自然感
    const segLen = rand() < 0.18 ? 1 + Math.floor(rand() * 2) : 3 + Math.floor(rand() * 4);
    let cur = start;
    let dir = Math.floor(rand() * 4);
    wall[cur] = 1;
    wallCount++;

    for (let s = 1; s < segLen && wallCount < targetWalls; s++) {
      const cx = cur % width;
      const cy = Math.floor(cur / width);
      let next = -1;
      let bestScore = -Infinity;

      // 从当前山脊端点挑选自然延伸格：偏爱顺向/侧向延伸、避免堆成笨重实心块
      for (let t = 0; t < 4; t++) {
        let nx;
        let ny;
        let nextDir = dir;
        const r = rand();
        if (r < 0.54) {
          nextDir = rand() < 0.72 ? dir : (dir + (rand() < 0.5 ? 1 : 3)) & 3;
          nx = cx + DX[nextDir];
          ny = cy + DY[nextDir];
        } else if (r < 0.86) {
          nextDir = Math.floor(rand() * 4);
          nx = cx + DX[nextDir];
          ny = cy + DY[nextDir];
        } else {
          // 少量斜向山脉延伸（Generals.io 中斜向山脉可形成战术卡口）
          nx = cx + (rand() < 0.5 ? -1 : 1);
          ny = cy + (rand() < 0.5 ? -1 : 1);
        }
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const cand = ny * width + nx;
        if (wall[cand]) continue;
        const adjWalls = countOrthoBlocked(cand, width, height, wall);
        const sc = (adjWalls === 1 ? 2.4 : adjWalls === 0 ? 1.4 : adjWalls === 2 ? 0.2 : -2.5) + rand();
        if (sc > bestScore) {
          bestScore = sc;
          next = cand;
          dir = nextDir;
        }
      }

      if (next < 0) break;
      wall[next] = 1;
      wallCount++;
      cur = next;
    }
  }

  // 温和光滑：填平被 4 面山脉完全锁死的 1 格死坑，并在超出上限时削去孤立单山
  for (let p = 0; p < n; p++) {
    if (!wall[p] && countOrthoOpen(p, width, height, wall) === 0) {
      if (wallCount < maxWalls) {
        wall[p] = 1;
        wallCount++;
      } else {
        // 顺手凿开其中一面山，避免出现死坑且不超密度上限
        const x = p % width;
        const y = Math.floor(p / width);
        if (y > 0 && wall[p - width]) { wall[p - width] = 0; wallCount--; }
        else if (y + 1 < height && wall[p + width]) { wall[p + width] = 0; wallCount--; }
        else if (x > 0 && wall[p - 1]) { wall[p - 1] = 0; wallCount--; }
        else if (x + 1 < width && wall[p + 1]) { wall[p + 1] = 0; wallCount--; }
      }
    }
  }

  if (wallCount < minWalls || wallCount > maxWalls) return null;
  return {wall, wallCount};
}

function selectGeneralPair(candidates, width, height, wall, minDist, rand) {
  if (candidates.length < 2) return null;

  const orthoCache = new Uint8Array(width * height);
  const boxCache = new Uint8Array(width * height);
  for (const p of candidates) {
    orthoCache[p] = countOrthoOpen(p, width, height, wall);
    boxCache[p] = countBox3x3OtherOpen(p, width, height, wall);
  }

  const sweetCap = minDist + 8;
  const scorePair = (x, y) => {
    const dx = Math.abs((x % width) - (y % width));
    const dy = Math.abs(Math.floor(x / width) - Math.floor(y / width));
    const d = dx + dy;
    const openScore = 1.2 * (orthoCache[x] + orthoCache[y]) + 0.4 * (boxCache[x] + boxCache[y]);
    const diagScore = 0.30 * Math.min(dx, dy);
    const distScore = 0.25 * Math.min(d, sweetCap);
    return openScore + diagScore + distScore + rand() * 3.6;
  };

  let bestA = -1;
  let bestB = -1;
  let bestScore = -Infinity;

  // 采样 64 对随机候选，优先挑选对角/相对开阔口袋（保持多样性的同时绝不凑合弱对）
  for (let k = 0; k < 64; k++) {
    const x = candidates[Math.floor(rand() * candidates.length)];
    const y = candidates[Math.floor(rand() * candidates.length)];
    if (x === y) continue;
    const d = manhattan(x, y, width);
    if (d < minDist) continue;
    const sc = scorePair(x, y);
    if (sc > bestScore) {
      bestScore = sc;
      bestA = x;
      bestB = y;
    }
  }

  // 若随机采样未命中，做确定性扫描兜底
  if (bestA < 0) {
    const shuffled = shuffleInPlace(candidates.slice(), rand);
    for (let i = 0; i < shuffled.length; i++) {
      const x = shuffled[i];
      for (let j = i + 1; j < shuffled.length; j++) {
        const y = shuffled[j];
        if (manhattan(x, y, width) < minDist) continue;
        const sc = scorePair(x, y);
        if (sc > bestScore) {
          bestScore = sc;
          bestA = x;
          bestB = y;
        }
      }
      if (bestA >= 0 && i >= 24) break;
    }
  }

  return bestA >= 0 ? [bestA, bestB] : null;
}

function tryGenerateAttempt({rand, width, height, players, swap}) {
  const n = width * height;
  const wallsRes = generateClusteredWalls(width, height, rand);
  if (!wallsRes) return null;
  const {wall, wallCount} = wallsRes;

  const {comp} = largestOpenComponent(width, height, wall);
  const totalLand = n - wallCount;
  // 主连通域需覆盖绝大多数平地，避免被山脉腰斩成两半
  if (comp.length < Math.max(players + 14, Math.floor(totalLand * 0.88))) return null;

  // 筛选合法主将候选：主连通域内、至少 2 个正交平地出口、3x3 周围至少 4 格平地（含自身至少 5 格）
  const spawnCandidates = [];
  for (const p of comp) {
    if (countOrthoOpen(p, width, height, wall) >= 2 && countBox3x3OtherOpen(p, width, height, wall) >= 4) {
      spawnCandidates.push(p);
    }
  }
  if (spawnCandidates.length < players) return null;

  const targetMinDist = Math.max(15, Math.min(18, Math.floor((width + height) * 0.42)));
  const maxPossibleDist = width + height - 2;
  const minDist = maxPossibleDist >= 15 ? targetMinDist : Math.max(2, Math.floor(maxPossibleDist * 0.7));

  const pair = selectGeneralPair(spawnCandidates, width, height, wall, minDist, rand);
  if (!pair) return null;
  const [a, b] = pair;

  const baseGenerals = [a, b];
  while (baseGenerals.length < players) {
    let best = -1;
    let spawn = -1;
    for (const p of spawnCandidates) {
      if (baseGenerals.includes(p)) continue;
      const d = Math.min(...baseGenerals.map(g => manhattan(p, g, width)));
      if (d > best) { best = d; spawn = p; }
    }
    if (spawn < 0) return null;
    baseGenerals.push(spawn);
  }

  const preBfsA = bfsDistances(a, width, height, wall).dist;
  const preBfsB = bfsDistances(b, width, height, wall).dist;
  if (preBfsA[b] < minDist) return null;

  // 放置 9~11 座中立城池（40~50 兵）：远离双王、城间保持间距、空间均衡、且纯平地 BFS 不堵路
  const targetCities = 9 + Math.floor(rand() * 3);
  const cityPool = [];
  for (const p of comp) {
    let tooCloseToGen = false;
    for (const g of baseGenerals) {
      if (manhattan(p, g, width) < 2) {
        tooCloseToGen = true;
        break;
      }
    }
    if (!tooCloseToGen) cityPool.push(p);
  }
  if (cityPool.length < targetCities) return null;
  shuffleInPlace(cityPool, rand);

  const blocked = new Uint8Array(wall);
  const cities = [];
  const used = new Uint8Array(n);
  let mDiff = 0; // closerToA - closerToB (Manhattan)
  let bDiff = 0; // closerToA - closerToB (pre-city BFS)
  const minReachable = Math.floor(comp.length * 0.78);

  function canPlaceCity(p, minSpacing) {
    if (blocked[p] || used[p]) return false;
    for (let i = 0; i < cities.length; i++) {
      if (manhattan(p, cities[i], width) < minSpacing) return false;
    }

    blocked[p] = 1;
    // 确保所有主将仍保留 >=2 正交平地出口与 >=4 个 3x3 邻域纯平地
    for (const g of baseGenerals) {
      if (countOrthoOpen(g, width, height, blocked) < 2 || countBox3x3OtherOpen(g, width, height, blocked) < 4) {
        blocked[p] = 0;
        return false;
      }
    }

    const {dist: dA, count} = bfsDistances(a, width, height, blocked);
    if (dA[b] < minDist || count < minReachable) {
      blocked[p] = 0;
      return false;
    }
    for (let i = 2; i < baseGenerals.length; i++) {
      if (dA[baseGenerals[i]] < 0) {
        blocked[p] = 0;
        return false;
      }
    }
    // 新城与已放城池均需紧邻纯平地主连通域（不产生被城堵死的孤城）
    if (minNeighborDist(p, width, height, dA) < 0) {
      blocked[p] = 0;
      return false;
    }
    for (let i = 0; i < cities.length; i++) {
      if (minNeighborDist(cities[i], width, height, dA) < 0) {
        blocked[p] = 0;
        return false;
      }
    }
    return true;
  }

  const phases = [
    {spacing: 3, maxImbalance: 1},
    {spacing: 2, maxImbalance: 1},
    {spacing: 2, maxImbalance: 2},
  ];

  for (let step = 0; step < targetCities; step++) {
    let picked = -1;
    let pickedMs = 0;
    let pickedBs = 0;

    for (const {spacing, maxImbalance} of phases) {
      for (let i = 0; i < cityPool.length; i++) {
        const p = cityPool[i];
        if (used[p]) continue;
        const ms = Math.sign(manhattan(p, b, width) - manhattan(p, a, width));
        const bs = Math.sign(preBfsB[p] - preBfsA[p]);
        const nextM = mDiff + ms;
        const nextB = bDiff + bs;
        if (Math.abs(nextM) > maxImbalance || Math.abs(nextB) > maxImbalance) continue;
        if (canPlaceCity(p, spacing)) {
          picked = p;
          pickedMs = ms;
          pickedBs = bs;
          break;
        }
      }
      if (picked >= 0) break;
    }

    if (picked < 0) return null;
    used[picked] = 1;
    cities.push(picked);
    mDiff += pickedMs;
    bDiff += pickedBs;
  }

  // 终检：纯平地（山脉与中立城均视作阻挡）下双王连通性、距离 >= minDist、与双侧城市空间公平性
  const postBfsA = bfsDistances(a, width, height, blocked).dist;
  const postBfsB = bfsDistances(b, width, height, blocked).dist;
  if (postBfsA[b] < minDist) return null;

  let mCloserA = 0, mCloserB = 0;
  let preCloserA = 0, preCloserB = 0;
  let postCloserA = 0, postCloserB = 0;

  for (const c of cities) {
    const mdA = manhattan(c, a, width);
    const mdB = manhattan(c, b, width);
    if (mdA < mdB) mCloserA++;
    else if (mdB < mdA) mCloserB++;

    if (preBfsA[c] < preBfsB[c]) preCloserA++;
    else if (preBfsB[c] < preBfsA[c]) preCloserB++;

    const pdA = minNeighborDist(c, width, height, postBfsA);
    const pdB = minNeighborDist(c, width, height, postBfsB);
    if (pdA < 0 || pdB < 0) return null;
    if (pdA < pdB) postCloserA++;
    else if (pdB < pdA) postCloserB++;
  }

  if (Math.abs(mCloserA - mCloserB) > 2) return null;
  if (Math.abs(preCloserA - preCloserB) > 2) return null;
  if (Math.abs(postCloserA - postCloserB) > 2) return null;

  const terrain = Array(n).fill(LAND);
  const armies = Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (wall[i]) terrain[i] = WALL;
  }
  for (const c of cities) {
    armies[c] = 40 + Math.floor(rand() * 11); // 40..50
  }

  const generals = swap ? [b, a, ...baseGenerals.slice(2)] : baseGenerals;
  for (const [i, g] of generals.entries()) {
    terrain[g] = i;
    armies[g] = 1;
  }

  return {
    width,
    height,
    terrain,
    armies,
    generals,
    cities,
    swamps: [],
    first: Number(Boolean(swap)),
  };
}

export function generateOfficialMap({seed = 1, swap = false, width, height, players = 2} = {}) {
  if (width === undefined || height === undefined) {
    const dims = dimsForSeed(seed);
    width ??= dims.width;
    height ??= dims.height;
  }
  if (![width, height].every(v => Number.isInteger(v) && v >= 1 && v <= 100) || width * height < 2) {
    throw new RangeError('Invalid duel dimensions');
  }
  const n = width * height;
  if (!Number.isInteger(players) || players < 2 || players > Math.min(8, n)) {
    throw new RangeError('Expected 2 to 8 players with room for each spawn');
  }

  const baseSeed = ((seed >>> 0) ^ 0x4F464631) >>> 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const attemptSeed = (baseSeed + Math.imul(attempt, 0x9E3779B1)) >>> 0;
    const rand = randomSource(attemptSeed);
    const map = tryGenerateAttempt({rand, width, height, players, swap});
    if (map) return map;
  }

  throw new Error(`Failed to generate official map for seed=${seed} (${width}x${height}) after ${MAX_ATTEMPTS} attempts`);
}

export function createOfficialArena({seed = 1, swap = false, width, height, players = 2} = {}) {
  const map = generateOfficialMap({seed, swap, width, height, players});
  return createScenario(map);
}
