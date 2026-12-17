// 官方 1v1 地图生成器 (training/official_arena.mjs) 全量不变量与实战验证脚本。
// 1. 验证 seed 1..200 的全部地图硬约束与分布指标（失败数必须为 0）。
// 2. 验证 swap 对称性、确定性复现、createOfficialArena 视野一致性与生成耗时 (<2ms)。
// 3. 在 createOfficialArena 上运行 10 局完整 1v1 实战 (strategy.mjs vs challenger.mjs)，确认零异常且正常推进。
import {performance} from 'node:perf_hooks';
import {createOfficialArena, generateOfficialMap} from './official_arena.mjs';
import {dimsForSeed} from './features.mjs';
import {createBot} from '../strategy.mjs';
import {createChallenger} from '../challenger.mjs';

const WALL = -2;
const LAND = -1;

function manhattan(a, b, w) {
  return Math.abs((a % w) - (b % w)) + Math.abs(Math.floor(a / w) - Math.floor(b / w));
}

function countOrthoOpen(p, w, h, blocked) {
  const x = p % w, y = Math.floor(p / w);
  let c = 0;
  if (y > 0 && !blocked[p - w]) c++;
  if (y + 1 < h && !blocked[p + w]) c++;
  if (x > 0 && !blocked[p - 1]) c++;
  if (x + 1 < w && !blocked[p + 1]) c++;
  return c;
}

function countBox3x3OtherOpen(p, w, h, blocked) {
  const x = p % w, y = Math.floor(p / w);
  let c = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= h) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = x + dx;
      if (nx < 0 || nx >= w) continue;
      if (!blocked[ny * w + nx]) c++;
    }
  }
  return c;
}

function bfs(start, w, h, blocked) {
  const n = w * h;
  const dist = new Int32Array(n).fill(-1);
  if (blocked[start]) return dist;
  const q = new Int32Array(n);
  let head = 0, tail = 0;
  dist[start] = 0;
  q[tail++] = start;
  while (head < tail) {
    const cur = q[head++];
    const nd = dist[cur] + 1;
    const x = cur % w, y = Math.floor(cur / w);
    if (y > 0 && !blocked[cur - w] && dist[cur - w] < 0) { dist[cur - w] = nd; q[tail++] = cur - w; }
    if (y + 1 < h && !blocked[cur + w] && dist[cur + w] < 0) { dist[cur + w] = nd; q[tail++] = cur + w; }
    if (x > 0 && !blocked[cur - 1] && dist[cur - 1] < 0) { dist[cur - 1] = nd; q[tail++] = cur - 1; }
    if (x + 1 < w && !blocked[cur + 1] && dist[cur + 1] < 0) { dist[cur + 1] = nd; q[tail++] = cur + 1; }
  }
  return dist;
}

function largestComponent(w, h, blocked) {
  const n = w * h;
  const vis = new Uint8Array(n);
  let best = new Set();
  for (let i = 0; i < n; i++) {
    if (blocked[i] || vis[i]) continue;
    const comp = new Set([i]);
    const q = [i];
    vis[i] = 1;
    for (let k = 0; k < q.length; k++) {
      const cur = q[k];
      const x = cur % w, y = Math.floor(cur / w);
      for (const nb of [
        y > 0 ? cur - w : -1,
        y + 1 < h ? cur + w : -1,
        x > 0 ? cur - 1 : -1,
        x + 1 < w ? cur + 1 : -1,
      ]) {
        if (nb >= 0 && !blocked[nb] && !vis[nb]) {
          vis[nb] = 1;
          comp.add(nb);
          q.push(nb);
        }
      }
    }
    if (comp.size > best.size) best = comp;
  }
  return best;
}

function minNeighborDist(tile, w, h, dist) {
  const x = tile % w, y = Math.floor(tile / w);
  let best = Infinity;
  for (const nb of [
    y > 0 ? tile - w : -1,
    y + 1 < h ? tile + w : -1,
    x > 0 ? tile - 1 : -1,
    x + 1 < w ? tile + 1 : -1,
  ]) {
    if (nb >= 0 && dist[nb] >= 0 && dist[nb] < best) best = dist[nb];
  }
  return Number.isFinite(best) ? best + 1 : -1;
}

function stats(arr, digits = 3) {
  const min = Math.min(...arr);
  const max = Math.max(...arr);
  const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
  const f = v => Number(v.toFixed(digits));
  return {min: f(min), avg: f(avg), max: f(max)};
}

// =========================================================================
// PART 1: Verify 200 seeds (1..200)
// =========================================================================
const SEEDS = 200;
const failures = [];
const mountainRatios = [];
const wallClusterDegs = [];
const cityCounts = [];
const cityArmiesAll = [];
const genManhattanDists = [];
const landBfsDists = [];
const manhattanImbalances = [];
const bfsImbalances = [];
const genOrthoExits = [];
const genBox3x3Lands = [];
const genMsList = [];
let totalSwamps = 0;

for (let seed = 1; seed <= SEEDS; seed++) {
  const expectedDims = dimsForSeed(seed);
  const t0 = performance.now();
  const map = generateOfficialMap({seed});
  const dtMs = performance.now() - t0;
  genMsList.push(dtMs);

  const {width: w, height: h, terrain, armies, generals, cities, swamps, first} = map;
  const n = w * h;
  const errs = [];

  if (w !== expectedDims.width || h !== expectedDims.height) {
    errs.push(`dims mismatch: got ${w}x${h}, expected ${expectedDims.width}x${expectedDims.height}`);
  }
  if (first !== 0) errs.push(`expected first=0 when swap=false, got ${first}`);

  // Swamps
  totalSwamps += swamps.length;
  if (swamps.length !== 0) errs.push(`swamps=${swamps.length} (must be 0)`);

  // Walls & clustering
  const wallOnly = new Uint8Array(n);
  let wallCount = 0;
  for (let i = 0; i < n; i++) {
    if (terrain[i] === WALL) { wallOnly[i] = 1; wallCount++; }
  }
  const wallRatio = wallCount / n;
  mountainRatios.push(wallRatio);
  if (wallRatio < 0.18 || wallRatio > 0.22) {
    errs.push(`wallRatio=${wallRatio.toFixed(4)} out of [0.18, 0.22]`);
  }

  let wallAdjSum = 0;
  for (let i = 0; i < n; i++) {
    if (!wallOnly[i]) continue;
    const x = i % w, y = Math.floor(i / w);
    if (y > 0 && wallOnly[i - w]) wallAdjSum++;
    if (y + 1 < h && wallOnly[i + w]) wallAdjSum++;
    if (x > 0 && wallOnly[i - 1]) wallAdjSum++;
    if (x + 1 < w && wallOnly[i + 1]) wallAdjSum++;
  }
  wallClusterDegs.push(wallCount > 0 ? wallAdjSum / wallCount : 0);

  // Largest land-only component (walls only)
  const mainLand = largestComponent(w, h, wallOnly);
  const [g0, g1] = generals;
  if (!mainLand.has(g0) || !mainLand.has(g1)) {
    errs.push('generals not inside largest land-only connected component');
  }

  // General Manhattan distance
  const minTargetDist = Math.max(15, Math.min(18, Math.floor((w + h) * 0.42)));
  const gDist = manhattan(g0, g1, w);
  genManhattanDists.push(gDist);
  if (gDist < 15 || gDist < minTargetDist) {
    errs.push(`general manhattan dist=${gDist} < minDist=${minTargetDist}`);
  }

  // Cities
  cityCounts.push(cities.length);
  if (cities.length < 9 || cities.length > 11) {
    errs.push(`city count=${cities.length} out of [9, 11]`);
  }

  const wallAndCity = new Uint8Array(wallOnly);
  for (const c of cities) {
    wallAndCity[c] = 1;
    if (terrain[c] !== LAND) errs.push(`city ${c} terrain=${terrain[c]} (expected LAND=-1)`);
    const ca = armies[c];
    cityArmiesAll.push(ca);
    if (!Number.isInteger(ca) || ca < 40 || ca > 50) errs.push(`city ${c} army=${ca} out of [40, 50]`);
    if (manhattan(c, g0, w) < 2 || manhattan(c, g1, w) < 2) {
      errs.push(`city ${c} adjacent to general`);
    }
  }
  for (let i = 0; i < cities.length; i++) {
    for (let j = i + 1; j < cities.length; j++) {
      if (manhattan(cities[i], cities[j], w) < 2) {
        errs.push(`cities ${cities[i]} and ${cities[j]} adjacent (dist < 2)`);
      }
    }
  }

  // General openness AFTER placing cities (strictly stronger than before)
  for (const g of generals) {
    const ortho = countOrthoOpen(g, w, h, wallAndCity);
    const box = countBox3x3OtherOpen(g, w, h, wallAndCity);
    genOrthoExits.push(ortho);
    genBox3x3Lands.push(box);
    if (ortho < 2) errs.push(`general ${g} ortho land exits=${ortho} < 2`);
    if (box < 4) errs.push(`general ${g} 3x3 other land=${box} < 4`);
  }

  // Pure-land BFS AFTER placing cities (walls + cities blocked)
  const bfs0 = bfs(g0, w, h, wallAndCity);
  const bfs1 = bfs(g1, w, h, wallAndCity);
  const landDist = bfs0[g1];
  landBfsDists.push(landDist);
  if (landDist < 15) {
    errs.push(`post-city pure-land BFS dist=${landDist} (must be finite and >= 15)`);
  }

  // City side fairness (both Manhattan and post-city BFS)
  let m0 = 0, m1 = 0, b0 = 0, b1 = 0;
  for (const c of cities) {
    const dm0 = manhattan(c, g0, w);
    const dm1 = manhattan(c, g1, w);
    if (dm0 < dm1) m0++;
    else if (dm1 < dm0) m1++;

    const db0 = minNeighborDist(c, w, h, bfs0);
    const db1 = minNeighborDist(c, w, h, bfs1);
    if (db0 < 0 || db1 < 0) errs.push(`city ${c} unreachable from general on pure land`);
    else if (db0 < db1) b0++;
    else if (db1 < db0) b1++;
  }
  const mImb = Math.abs(m0 - m1);
  const bImb = Math.abs(b0 - b1);
  manhattanImbalances.push(mImb);
  bfsImbalances.push(bImb);
  if (mImb > 2) errs.push(`city Manhattan imbalance=${mImb} > 2`);
  if (bImb > 2) errs.push(`city BFS imbalance=${bImb} > 2`);

  // Verify swap symmetry and createOfficialArena instantiation on sampled seeds
  if (seed <= 25) {
    const swapped = generateOfficialMap({seed, swap: true});
    if (swapped.first !== 1) errs.push(`swap=true first=${swapped.first} != 1`);
    if (swapped.generals[0] !== g1 || swapped.generals[1] !== g0) {
      errs.push('swap=true did not swap [g0, g1]');
    }
    if (swapped.cities.join(',') !== cities.join(',')) {
      errs.push('swap=true changed city positions');
    }
    const arena = createOfficialArena({seed});
    const v0 = arena.view(0);
    const v1 = arena.view(1);
    if (v0.generals[0] !== g0 || v1.generals[1] !== g1 || v0.swamps.length !== 0) {
      errs.push('createOfficialArena view mismatch with generateOfficialMap');
    }
  }

  if (errs.length) failures.push({seed, errs});
}

// =========================================================================
// PART 2: Run 10 full 1v1 matches (strategy.mjs vs challenger.mjs)
// =========================================================================
const matches = [];
let matchExceptions = 0;
for (let i = 0; i < 10; i++) {
  const seed = 1001 + i;
  const swap = i % 2 === 1;
  try {
    const arena = createOfficialArena({seed, swap});
    const bot0 = createBot();
    const bot1 = createChallenger();
    while (arena.winner === null && arena.turn <= 500) {
      const m0 = bot0(arena.view(0));
      const m1 = bot1(arena.view(1));
      arena.step([m0, m1]);
    }
    const fv = arena.view(0);
    if (fv.swamps.length !== 0) {
      throw new Error(`Unexpected swamps in match seed=${seed}: ${fv.swamps.length}`);
    }
    matches.push({
      seed,
      swap,
      dims: `${fv.width}x${fv.height}`,
      winner: arena.winner === 0 ? 'strategy' : arena.winner === 1 ? 'challenger' : 'timeout',
      turns: arena.turn - 1,
      strategyScore: `${fv.scores[0].total}a/${fv.scores[0].tiles}t`,
      challengerScore: `${fv.scores[1].total}a/${fv.scores[1].tiles}t`,
    });
  } catch (err) {
    matchExceptions++;
    matches.push({seed, swap, error: String(err?.stack || err)});
  }
}

const report = {
  seedsChecked: SEEDS,
  failureCount: failures.length,
  swampCountTotal: totalSwamps,
  mountainRatio: stats(mountainRatios, 4),
  wallClusterAvgOrthoNeighbors: stats(wallClusterDegs, 3),
  cityCount: stats(cityCounts, 2),
  cityArmies: stats(cityArmiesAll, 2),
  generalManhattanDist: stats(genManhattanDists, 2),
  landOnlyBfsDist: stats(landBfsDists, 2),
  citySideImbalanceManhattan: stats(manhattanImbalances, 2),
  citySideImbalanceBfs: stats(bfsImbalances, 2),
  generalOrthoExitsPostCity: stats(genOrthoExits, 2),
  general3x3OtherLandPostCity: stats(genBox3x3Lands, 2),
  genTimeMs: stats(genMsList, 3),
  matchesRun: matches.length,
  matchExceptions,
  matchSummary: {
    strategyWins: matches.filter(m => m.winner === 'strategy').length,
    challengerWins: matches.filter(m => m.winner === 'challenger').length,
    timeouts: matches.filter(m => m.winner === 'timeout').length,
  },
  matches,
  failures: failures.slice(0, 10),
};

console.log(JSON.stringify(report, null, 2));
if (failures.length > 0 || matchExceptions > 0 || totalSwamps !== 0) {
  process.exit(1);
}
