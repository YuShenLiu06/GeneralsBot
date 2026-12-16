// Sparring policy: reverse shortest-path tactics plus a discounted beam search.
// Only the fog-limited view passed to each decision is available to the policy.
const INF = 1e6;

function grid(width, n) {
  const edges = [], vision = [];
  for (let i = 0; i < n; i++) {
    const adj = [], sight = [];
    for (let dx = -1; dx <= 1; dx++) {
      if (i % width + dx < 0 || i % width + dx >= width) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const j = i + dx + dy * width;
        if (j < 0 || j >= n) continue;
        sight.push(j);
        if (Math.abs(dx) + Math.abs(dy) === 1) adj.push(j);
      }
    }
    edges.push(adj);
    vision.push(sight);
  }
  return { edges, vision };
}

// Among shortest paths, prefer those which gather more reinforcements.
// gain[i] excludes the starting garrison but includes the last battle.
// need[i] prevents counting reinforcements behind an impassable defender.
function routes(board, sources, player, limit = INF) {
  const { edges, owner, troops, closed, swamp } = board, n = edges.length;
  const dist = new Int32Array(n).fill(INF), next = new Int32Array(n).fill(-1);
  const gain = new Float64Array(n).fill(-INF), need = new Float64Array(n);
  const q = [...sources];
  for (const i of q) {
    dist[i] = gain[i] = 0;
    need[i] = 1;
  }
  for (let k = 0; k < q.length; k++) {
    const i = q[k];
    if (dist[i] >= limit) continue;
    const delta = (owner[i] === player ? troops[i] : -troops[i]) - swamp[i] * 0.5;
    const g = gain[i] - 1 + delta;
    const min = Math.max(2, need[i] + 1 - delta);
    for (const j of edges[i]) {
      if (closed[j] || dist[j] <= dist[i]) continue;
      if (dist[j] === INF) {
        dist[j] = dist[i] + 1;
        q.push(j);
      }
      if (g > gain[j] || (g === gain[j] && min < need[j])) {
        gain[j] = g;
        need[j] = min;
        next[j] = i;
      }
    }
  }
  return { dist, next, gain, need };
}

// For scouting only distances are needed; avoid scoring every possible route.
function distanceField({ edges, closed }, sources) {
  const dist = new Int32Array(edges.length).fill(INF);
  const q = sources.slice();
  for (const i of q) dist[i] = 0;
  for (let head = 0; head < q.length; head++) {
    const i = q[head];
    for (const j of edges[i]) {
      if (closed[j] || dist[j] !== INF) continue;
      dist[j] = dist[i] + 1;
      q.push(j);
    }
  }
  return dist;
}

function tactical(board) {
  const { me, foe, home, base, edges, troops, stacks, invaders, cities, owner, hidden, turn } = board;
  const defense = routes(board, [home], foe);
  let urgent = INF, danger = -1, worst = -INF, reserve = 0;
  for (const i of invaders) {
    const d = defense.dist[i];
    if (d <= 5) reserve = Math.max(reserve, 2, troops[i] - d + 3);
    if (d > 10 || troops[i] < 2) continue;
    const surplus = troops[i] + defense.gain[i] - Math.floor(d / 2);
    if (d <= 7) reserve = Math.max(reserve, troops[home] + surplus + 1);
    if (surplus >= -Math.min(7, Math.floor(troops[i] / 4)) && surplus - d * 4 > worst) {
      danger = i;
      worst = surplus - d * 4;
      urgent = d;
    }
  }
  for (let i = 0; i < owner.length; i++) {
    if (owner[i] !== foe || defense.dist[i] > 6 || turn - board.observed[i] > 8) continue;
    reserve = Math.max(reserve, board.strength[i] - defense.dist[i] + 4);
  }
  board.reserve = Math.ceil(Math.max(0, reserve));
  board.homeDistance = defense.dist;

  function assault(target, maxSteps) {
    const route = routes(board, [target], me, maxSteps);
    let best = -INF, chosen;
    for (const from of stacks) {
      const d = route.dist[from], to = route.next[from];
      if (to < 0 || d > maxSteps || troops[from] < route.need[from]) continue;
      // A general or captured city grows every other move.
      const left = troops[from] + route.gain[from] - (owner[target] === foe ? Math.floor(d / 2) : 0);
      if (left < 1) continue;
      if (target !== base && from === home && reserve > 1 && left <= reserve + 2) continue;
      if (target === base && from === home && reserve > 1 && d > 1) continue;
      const score = Math.min(left, 12) - d * 4 + (d === 1 ? 50 : 0);
      if (score > best) {
        chosen = { from, to, eta: d, left };
        best = score;
      }
    }
    return chosen;
  }

  if (base >= 0) {
    const run = assault(base, Math.min(urgent, 25));
    if (run) return { ...run, reason: '直取敌将' };
  }
  if (danger >= 0) {
    let best = -INF, response;
    const reinforce = routes(board, [home], me, Math.max(1, urgent - 1));
    for (const from of stacks) {
      if (from !== home && edges[from].includes(danger) && troops[from] > troops[danger] + 1) {
        return { from, to: danger, reason: '截杀来敌' };
      }
      const eta = reinforce.dist[from], to = reinforce.next[from];
      if (from === home || to < 0 || troops[from] < reinforce.need[from]) continue;
      const value = troops[from] + reinforce.gain[from] - eta * 3 + (board.last?.to === from && board.last.reason === '回援主将' ? 25 : 0);
      if (value > best) {
        response = { from, to, reason: '回援主将' };
        best = value;
      }
    }
    if (response) return response;
  }

  for (const i of invaders) {
    if (troops[i] <= 8) continue;
    for (const from of edges[i]) {
      if (owner[from] === me && troops[from] > troops[i] + 1 && (from !== home || troops[from] > troops[i] * 2 + 2)) {
        return { from, to: i, half: from === home, reason: '消灭重兵' };
      }
    }
  }
  const targets = [];
  for (const i of cities) {
    if (owner[i] === foe || (owner[i] === -1 && turn >= 70 && !hidden[i])) targets.push(i);
  }
  targets.sort((a,b) => (owner[b] === foe) - (owner[a] === foe) || troops[a] - troops[b]);
  for (const target of targets.slice(0, 5)) {
    const city = assault(target, owner[target] === foe ? 9 : 6);
    if (!city) continue;
    const half = city.from === home;
    if (half && (city.left <= troops[home] / 2 + 1 || troops[home] / 2 < reserve)) continue;
    return { ...city, half, reason: owner[target] === foe ? '夺取敌城' : '占城增产' };
  }
}

// Aim for unrevealed tiles at the far edge of enemy territory. A raid may
// spend a few steps in friendly territory to form a decisive army column.
function raid(board) {
  const { me, foe, base, home, troops, owner, hidden, closed, stacks, reserve, homeDistance, turn, last } = board;
  if (turn < 95 && base < 0) return;
  if (!stacks.some(i => troops[i] >= 15 || (last?.to === i && troops[i] >= 4))) return;
  const enemy = [];
  for (let i = 0; i < owner.length; i++) if (owner[i] === foe) enemy.push(i);
  let target = base;
  if (target < 0) {
    const proximity = distanceField(board, enemy);
    let best = -INF;
    for (let j = 0; j < owner.length; j++) {
      if (!hidden[j] || closed[j] || homeDistance[j] === INF) continue;
      const d = homeDistance[j];
      const value = enemy.length
        ? Math.min(35, d) * 0.8 - Math.max(3, proximity[j]) * 3
        : -Math.abs(d - 23);
      if (value > best) { best = value; target = j; }
    }
  }
  if (target < 0) return;
  const route = routes(board, [target], me);
  let best = -INF, result;
  for (const from of stacks) {
    const to = route.next[from], d = route.dist[from];
    if (to < 0 || (from === home && (troops[home] < 68 || troops[home] / 2 < reserve))) continue;
    const half = from === home;
    const power = half ? Math.floor(troops[from]/2) + 1 : troops[from];
    if (owner[to] !== me && power <= troops[to] + 1) continue;
    const continuing = last?.to === from && last.reason === '长驱搜将';
    const threshold = continuing ? 4 : 15;
    if (power < threshold || (power + route.gain[from] < -12 && !continuing)) continue;
    const value = power - d * 1.5 + (continuing ? 35 : 0);
    if (value > best) {
      result = { from, to, half, reason: '长驱搜将' };
      best = value;
    }
  }
  return result;
}

// No revisits in a sequence: troops on a merged tile cannot be counted twice.
function visited(path, tile) {
  while (path) {
    if (path.tile === tile) return true;
    path = path.prev;
  }
  return false;
}

function expand(board, last) {
  const { base, home, homeDistance, owner, troops, me, foe, stacks, edges, vision,
    hidden, swamp, closed, reserve, turn, cities } = board;
  const n = owner.length;
  const available = [], frontier = [], enemy = [];
  for (const i of stacks) if (i !== home || (reserve <= 1 && turn < 52) || (troops[i] >= 24 && troops[i] / 2 >= reserve)) available.push(i);
  if (!available.length) return null;
  const pressure = new Float32Array(n), reward = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (closed[i]) continue;
    if (owner[i] === foe) {
      enemy.push(i);
      for (const j of edges[i]) pressure[j] = Math.max(pressure[j], troops[i] - 1);
    }
    if (owner[i] === me) continue;
    frontier.push(i);
    reward[i] = owner[i] === foe ? (cities.has(i) ? 75 : 19) : 9;
    if (swamp[i]) reward[i] -= 9;
    if (base < 0) for (const j of vision[i]) if (hidden[j]) reward[i] += 0.45;
  }

  const exit = distanceField(board, frontier);
  const goal = base >= 0 ? distanceField(board, [base])
    : enemy.length ? distanceField(board, enemy) : null;
  const timeLeft = 50 - turn % 50;
  let best = -INF, action = null;
  const split = turn >= 52 || reserve > 1;
  let beam = available.map(tile => ({ tile, army: tile === home && split ? Math.floor(troops[tile]/2)+1 : troops[tile], value: 0 }));
  let discount = 1;
  for (let depth = 1; depth <= 10; depth++) {
    const candidates = [], byTile = new Array(n);
    for (const path of beam) {
      const i = path.tile;
      if (path.army <= 1) continue;
      for (const j of edges[i]) {
        if (closed[j] || visited(path, j) || (j === home && split)) continue;
        const friendly = owner[j] === me;
        const left = path.army - 1 + (friendly ? troops[j] : -troops[j]);
        if (left < 1) continue;
        let gain = reward[j];
        if (friendly) gain += Math.min(3.5, (troops[j] - 1) * 0.6) - 1.5;
        else if (depth < timeLeft && timeLeft < 7) gain *= 1.45;
        if (exit[j] < exit[i]) gain += 2;
        if (goal) gain += Math.sign(goal[i] - goal[j]) * (base >= 0 ? 3 : 1.5);
        else gain += Math.sign(homeDistance[j] - homeDistance[i]) * 1.1;
        if (pressure[j] >= left) gain -= Math.min(17, left * 1.4);
        if (j === home && reserve > 1) gain += 1;
        if (depth === 1 && last?.from === j && last.to === i) gain -= 20;
        const value = path.value + gain * discount;
        const rank = value + Math.min(20, left) * discount * 0.85;
        if (byTile[j] && byTile[j].rank >= rank) continue;
        if (!byTile[j]) candidates.push(j);
        const next = { tile: j, army: left, value, rank, prev: path,
          from: path.from ?? i, to: path.to ?? j };
        byTile[j] = next;
        if (value > best) {
          best = value;
          action = next;
        }
      }
    }
    if (!candidates.length) break;
    beam = candidates.map(j => byTile[j]).sort((a,b) => b.rank - a.rank).slice(0, 30);
    discount *= 0.78;
  }
  if (!action) return null;
  const { from, to } = action;
  return { from, to, half: from === home && split, reason: owner[to] === me ? '合兵推进' : owner[to] === foe ? '切断敌线' : '扩张探路' };
}

export function createChallenger() {
  let state, last;
  return view => {
    const { width, playerIndex: me, turn, terrain, armies, generals } = view;
    const n = terrain.length, home = generals[me], foe = 1 - me;
    if (home < 0 || terrain[home] !== me) return null;
    if (!state || state.turn >= turn || width !== state.width || state.n !== n) {
      state = { ...grid(width, n), width, n, base: -1, cities: new Set(),
        owner: new Int8Array(n).fill(-3), hidden: new Uint8Array(n).fill(1),
        observed: new Int32Array(n), strength: new Float64Array(n) };
      last = null;
    }
    state.turn = turn;
    if (generals[foe] >= 0) state.base = generals[foe];
    for (const p of view.cities) state.cities.add(p);
    const { owner, hidden, observed, strength, base, cities } = state;
    const swamp = new Uint8Array(n), closed = new Uint8Array(n), troops = new Float64Array(n);
    const stacks = [], invaders = [];
    for (const p of view.swamps ?? []) swamp[p] = 1;
    for (let i = 0; i < n; i++) {
      if (terrain[i] >= -2) {
        owner[i] = terrain[i];
        hidden[i] = 0;
        observed[i] = turn;
        strength[i] = armies[i];
        if (owner[i] === me && armies[i] > 1) stacks.push(i);
        if (owner[i] === foe) invaders.push(i);
      } else if (owner[i] === me) {
        // Losing vision of our own tile implies a capture, or swamp attrition.
        owner[i] = swamp[i] ? -1 : foe;
        strength[i] = swamp[i] ? 0 : 1;
      }
      closed[i] = terrain[i] === -2 || terrain[i] === -4 || (owner[i] === -1 && cities.has(i));
      troops[i] = strength[i];
      if (observed[i] < turn && owner[i] === foe) {
        const age = turn - observed[i];
        troops[i] = i === base || cities.has(i) ? Math.min(25, strength[i] + Math.floor(age / 2))
          : age <= 2 ? strength[i] : 1;
      }
    }
    if (!stacks.length || (turn < 24 && !invaders.length)) return null;
    const board = { ...state, last, me, foe, home, closed, swamp, troops, stacks, invaders };
    const move = tactical(board) ?? raid(board) ?? expand(board, last);
    last = move;
    if (!move) return null;
    return { from: move.from, to: move.to, half: !!move.half, reason: move.reason };
  };
}
