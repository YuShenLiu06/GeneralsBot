// Independent controls for local benchmarks. Both receive the same fogged
// observations as the policy under test, never the simulator's internal state.
function adjacency(width, n) {
  return Array.from({ length: n }, (_, i) => {
    const neighbors = [];
    if (i >= width) neighbors.push(i - width);
    if (i + width < n) neighbors.push(i + width);
    if (i % width) neighbors.push(i - 1);
    if (i % width < width - 1) neighbors.push(i + 1);
    return neighbors;
  });
}

function distances(sources, neighbors, blocked) {
  const queue = [...sources], dist = new Int32Array(neighbors.length).fill(10000);
  for (const i of queue) dist[i] = 0;
  for (const i of queue) {
    for (const j of neighbors[i]) {
      if (blocked[j] || dist[j] !== 10000) continue;
      dist[j] = dist[i] + 1;
      queue.push(j);
    }
  }
  return dist;
}

function greedy(rush) {
  let neighbors, seen, last, enemyHome = -1;
  const cities = new Set();
  return ({ playerIndex: me, width, turn, terrain: map, armies, generals, cities: visibleCities, swamps }) => {
    const enemy = 1 - me, home = generals[me], n = map.length;
    neighbors ??= adjacency(width, n);
    seen ??= new Int8Array(n).fill(-3);
    if (generals[enemy] >= 0) enemyHome = generals[enemy];
    for (const i of visibleCities) cities.add(i);
    const marsh = new Set(swamps);
    const blocked = new Uint8Array(n), frontier = [], stacks = [], invaders = [];
    for (let i = 0; i < n; i++) {
      if (map[i] >= -2) seen[i] = map[i];
      blocked[i] = map[i] === -4 || map[i] === -2 || (map[i] === -1 && cities.has(i));
      if (map[i] === me && armies[i] > 1) stacks.push(i);
      if (map[i] === enemy) invaders.push(i);
      if (!blocked[i] && (map[i] === -1 || (map[i] === enemy && armies[i] <= 1))) frontier.push(i);
    }
    // Let the first column grow instead of marching singleton units.
    if (!stacks.length || (turn < (rush ? 26 : 22) && !invaders.length)) return null;

    const homeDist = distances([home], neighbors, blocked);
    const danger = invaders.filter(i => homeDist[i] <= 5 && armies[i] > armies[home] + homeDist[i])
      .sort((a,b) => homeDist[a] - homeDist[b] || armies[b] - armies[a])[0];
    let target = danger ?? enemyHome;
    if (target < 0) {
      // Scout toward the far side; enemy tiles give a better estimate once seen.
      let focus = n - 1 - home, far = -1;
      for (let i = 0; i < n; i++) {
        if (seen[i] === enemy && homeDist[i] < 10000 && homeDist[i] > far) {
          focus = i;
          far = homeDist[i];
        }
      }
      let best = -Infinity;
      for (let i = 0; i < n; i++) {
        if (seen[i] !== -3 || homeDist[i] === 10000) continue;
        const d = Math.abs(i % width - focus % width) + Math.abs(Math.floor(i / width) - Math.floor(focus / width));
        const score = homeDist[i] * 0.25 - d;
        if (score > best) { best = score; target = i; }
      }
      if (target < 0) target = focus;
    }
    const route = distances([target], neighbors, blocked);
    const border = distances(frontier, neighbors, blocked);
    let best = -Infinity, move = null;
    for (const from of stacks) {
      const force = armies[from] - 1;
      for (const to of neighbors[from]) {
        const friendly = map[to] === me;
        if (map[to] < -1) continue;
        if (to === enemyHome && force > armies[to]) return { from, to, half: false };
        if (danger !== undefined && from === home && to !== danger) continue;
        if (!friendly && force <= armies[to] && to !== danger) continue;
        let value = Math.min(force, 30) * (rush ? 1.4 : 0.55);
        if (friendly) value += Math.min(armies[to], 8) * 0.5;
        else {
          value += rush ? 8 : 29;
          if (map[to] === enemy) value += 13;
          if (cities.has(to)) value += 85;
          if (marsh.has(to)) value -= 7;
          value -= armies[to] * 0.5;
        }
        if (route[to] < route[from]) {
          value += rush ? 19 : 7;
          if (danger !== undefined) value += 100 - route[to] * 7;
          else if (target === enemyHome && force > route[to] + armies[target]) value += 120;
        }
        if (border[to] < border[from]) value += rush ? 2 : 9;
        if (danger !== undefined && to === home) value += 100;
        if (to === danger) value += 250;
        if (last?.from === from && last?.to === to) value -= 10;
        if (last?.from === to && last?.to === from) value -= 60;
        if (value > best) { best = value; move = { from, to, half: false }; }
      }
    }
    last = move;
    return move;
  };
}

export const baselines = {
  rush: () => greedy(true),
  expand: () => greedy(false),
};
