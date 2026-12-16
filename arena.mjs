// Offline, approximate rules for measuring duel and FFA policies. No live transport.
const LAND = -1, WALL = -2, FOG = -3, UNKNOWN_STRUCTURE = -4;

function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let n = Math.imul(state ^ state >>> 15, 1 | state);
    n ^= n + Math.imul(n ^ n >>> 7, 61 | n);
    return ((n ^ n >>> 14) >>> 0) / 4294967296;
  };
}

function area(width, height) {
  if (![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 100)
      || width * height < 2) throw new RangeError('Invalid duel dimensions');
  return width * height;
}

function distance(a, b, width) {
  return Math.abs(a % width - b % width) + Math.abs(Math.floor(a / width) - Math.floor(b / width));
}

function largestRegion(width, terrain, cities) {
  const seen = new Set(cities);
  let largest = [];
  for (let p = 0; p < terrain.length; p++) {
    if (seen.has(p) || terrain[p] === WALL) continue;
    const queue = [p];
    seen.add(p);
    for (const i of queue) {
      for (const j of [i - width, i + width, i - 1, i + 1]) {
        if (terrain[j] === LAND && !seen.has(j) && distance(i, j, width) === 1) {
          queue.push(j);
          seen.add(j);
        }
      }
    }
    if (queue.length > largest.length) largest = queue;
  }
  return largest;
}

export function createArena({ seed = 1, swap = false, width, height, players = 2 } = {}) {
  const random = randomSource(seed);
  width ??= 20 + Math.floor(random() * 11);
  height ??= 20 + Math.floor(random() * 11);
  const n = area(width, height);
  if (!Number.isInteger(players) || players < 2 || players > Math.min(8, n)) {
    throw new RangeError('Expected 2 to 8 players with room for each spawn');
  }
  const terrain = Array(n).fill(LAND), armies = Array(n).fill(0);
  const cities = [], swamps = [];
  const variant = (seed >>> 0) % 3;
  const density = [0.11, 0.22, 0.16][variant];
  if (n >= 30) {
    for (let i = 0; i < n; i++) {
      if (random() < density) terrain[i] = WALL;
      else if (random() < 0.028) {
        cities.push(i);
        armies[i] = 40 + Math.floor(random() * 11);
      } else if (variant === 2 && random() < 0.038) swamps.push(i);
    }
  }
  // Keep starting positions connected even before taking any city.
  let open = largestRegion(width, terrain, cities);
  if (open.length < Math.max(players, n * 0.45)) {
    terrain.fill(LAND);
    armies.fill(0);
    cities.length = swamps.length = 0;
    open = Array.from(terrain.keys());
  }
  const pick = () => open[Math.floor(random() * open.length)];
  const minDist = Math.min(15, Math.ceil((width + height - 2) * 0.65));
  let a = open[0], b = open[1];
  for (let k = 0; k < 100; k++) {
    const x = pick(), y = pick();
    if (distance(x, y, width) > distance(a, b, width)) [a, b] = [x, y];
    if (distance(a, b, width) >= minDist) break;
  }
  if (distance(a, b, width) < minDist) {
    for (const x of open) {
      const y = open.find(p => distance(x, p, width) >= minDist);
      if (y !== undefined) { a = x; b = y; break; }
    }
  }
  const generals = swap ? [b, a] : [a, b];
  // Place additional generals as far as possible from their nearest rival.
  while (generals.length < players) {
    let best = -1, spawn;
    for (const p of open) {
      const d = Math.min(...generals.map(g => distance(p, g, width)));
      if (d > best) { best = d; spawn = p; }
    }
    generals.push(spawn);
  }
  for (const [i, p] of generals.entries()) {
    terrain[p] = i;
    armies[p] = 1;
  }
  return createScenario({
    width, height, terrain, armies, generals, cities,
    swamps: swamps.filter(p => !generals.includes(p)), first: Number(swap),
  });
}

// Explicit fixtures are useful for evaluating one tactic without a full match.
export function createScenario({
  width, height, terrain, armies, generals, cities = [], swamps = [], turn = 1, first = 0,
}) {
  const n = area(width, height);
  const valid = p => Number.isInteger(p) && p >= 0 && p < n;
  const players = generals?.length ?? 0;
  if (players < 2 || players > 8 || new Set([...generals, ...cities, ...swamps]).size
      !== players + cities.length + swamps.length || ![...generals, ...cities, ...swamps].every(valid)) {
    throw new RangeError('Expected 2 to 8 generals and distinct in-bounds features');
  }
  generals = [...generals];
  const city = new Set(cities), swamp = new Set(swamps);
  const owners = terrain ? [...terrain] : Array(n).fill(LAND);
  const units = armies ? [...armies] : Array(n).fill(0);
  if (owners.length !== n || units.length !== n || !owners.every(o => Number.isInteger(o) && o >= WALL && o < players)
      || !units.every(v => Number.isSafeInteger(v) && v >= 0)) {
    throw new RangeError('Invalid scenario board');
  }
  for (const [player, p] of generals.entries()) {
    owners[p] = player;
    if (!armies) units[p] = 1;
  }
  let winner = null;
  const order = generals.map((_, i) => (first + i) % players);

  function view(playerIndex) {
    if (!Number.isInteger(playerIndex) || playerIndex < 0 || playerIndex >= players) {
      throw new RangeError('Invalid player index');
    }
    const scores = generals.map((g, i) => ({ i, total: 0, tiles: 0, dead: g < 0 }));
    const visible = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (owners[i] < 0) continue;
      const score = scores[owners[i]];
      score.total += units[i];
      score.tiles++;
      if (owners[i] !== playerIndex) continue;
      const x = i % width;
      for (let row = i - width; row <= i + width; row += width) {
        if (row < 0 || row >= n) continue;
        visible.fill(1, row - Number(x > 0), row + 1 + Number(x + 1 < width));
      }
    }
    const terrain = Array(n), armies = Array(n).fill(0), cities = [];
    for (let p = 0; p < n; p++) {
      if (visible[p]) {
        terrain[p] = owners[p];
        armies[p] = units[p];
        if (city.has(p)) cities.push(p);
      } else {
        terrain[p] = owners[p] === WALL || city.has(p) ? UNKNOWN_STRUCTURE : FOG;
      }
    }
    return {
      width, height, playerIndex, scores, turn, terrain, armies, cities,
      swamps: [...swamp], generals: generals.map(p => visible[p] ? p : -1),
    };
  }

  function resolve(player, move) {
    if (!move || generals[player] < 0) return;
    const { from, to, half } = move;
    if (!valid(from) || !valid(to) || distance(from, to, width) !== 1
        || owners[from] !== player || units[from] < 2 || owners[to] === WALL) return;
    const force = half ? Math.floor(units[from] / 2) : units[from] - 1;
    units[from] -= force;
    if (owners[to] === player) units[to] += force;
    else if (units[to] >= force) units[to] -= force;
    else {
      units[to] = force - units[to];
      owners[to] = player;
      const defeated = generals.indexOf(to);
      if (defeated < 0) return;
      generals[defeated] = -1;
      // A duel ends on the hit. FFA continues with the captured territory.
      if (players > 2) {
        city.add(to);
        for (let i = 0; i < n; i++) {
          if (owners[i] !== defeated) continue;
          owners[i] = player;
          units[i] = Math.ceil(units[i] / 2);
        }
      }
      if (generals.every((g, i) => g < 0 || i === player)) winner = player;
    }
  }

  function step(moves) {
    if (winner !== null) return winner;
    // Give a defending reinforcement the chance to arrive before an attack
    // on a general. Mutual lethal strikes use initiative, not a general trade.
    const late = [];
    for (const p of order) {
      const to = moves[p]?.to;
      if (to !== generals[p] && generals.includes(to)) late.push(p);
      else resolve(p, moves[p]);
    }
    for (const p of late) {
      if (winner !== null) break;
      resolve(p, moves[p]);
    }
    order.reverse();
    turn++;
    if (winner === null && turn % 2 === 0) {
      for (const p of generals) if (p >= 0) units[p]++;
      for (const p of city) if (owners[p] >= 0) units[p]++;
      for (const p of swamp) {
        if (owners[p] >= 0 && units[p] > 0) units[p]--;
        else if (owners[p] >= 0) owners[p] = LAND;
      }
      if (turn % 50 === 0) {
        for (let i = 0; i < n; i++) if (owners[i] >= 0) units[i]++;
      }
    }
    return winner;
  }

  return { view, step, get winner() { return winner; }, get turn() { return turn; } };
}
