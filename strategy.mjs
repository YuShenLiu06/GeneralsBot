// One instance per duel. The only observations are the bot's own API frames.
const LAND = -1, WALL = -2, FOG = -3, ROCK = -4, INF = 30000;

function grid(w, n) {
  return Array.from({length: n}, (_, i) => {
    const row = [];
    if (i >= w) row.push(i-w);
    if (i % w) row.push(i-1);
    if (i % w < w-1) row.push(i+1);
    if (i+w < n) row.push(i+w);
    return row;
  });
}

function memory({width, terrain}) {
  const n = terrain.length;
  return {
    edges: grid(width, n), king: -1,
    owner: new Int8Array(n).fill(FOG), strength: new Int32Array(n),
    seen: new Int32Array(n).fill(-1), city: new Uint8Array(n),
    marsh: new Uint8Array(n), last: null,
  };
}

// Breadth first order is also the topological order of the shortest-path DAG.
function flood(edges, blocked, seeds) {
  const dist = new Int16Array(edges.length).fill(INF);
  const order = seeds.slice();
  for (const p of order) dist[p] = 0;
  for (let i = 0; i < order.length; i++) {
    const p = order[i];
    for (const q of edges[p]) {
      if (dist[q] !== INF || blocked[q]) continue;
      dist[q] = dist[p] + 1;
      order.push(q);
    }
  }
  return {dist, order};
}

function observe(v, m) {
  const {armies: a, terrain: t, turn, playerIndex: me} = v;
  const {owner, seen, strength, city, marsh, edges} = m;
  const enemy = 1-me, home = v.generals[me], n = t.length;
  if (v.generals[enemy] >= 0) m.king = v.generals[enemy];
  for (const p of v.cities) city[p] = 1;
  for (const p of v.swamps ?? []) marsh[p] = 1;
  const blocked = new Uint8Array(n), danger = new Int32Array(n);
  const stacks = [], threats = [], foes = [], frontier = [], towns = [];
  for (let p = 0; p < n; p++) {
    if (t[p] >= WALL) {
      owner[p] = t[p];
      strength[p] = a[p];
      seen[p] = turn;
    } else if (owner[p] === me) {
      // A formerly owned tile in fog can no longer be ours.
      owner[p] = marsh[p] ? LAND : enemy;
      strength[p] = 1;
    }
    if (t[p] === WALL || (t[p] === ROCK && !city[p]) || (city[p] && owner[p] === LAND)) {
      blocked[p] = 1;
    }
    if (t[p] === me && a[p] > 1) stacks.push(p);
    if (owner[p] === enemy) {
      foes.push(p);
      if (t[p] === enemy && a[p] > 2) {
        threats.push(p);
        for (const q of edges[p]) danger[q] = Math.max(danger[q], a[p]-1);
      }
    }
    if (city[p] && owner[p] !== me && owner[p] !== WALL) towns.push(p);
    if (!blocked[p] && t[p] !== me && t[p] >= LAND && a[p] <= 2) frontier.push(p);
  }
  const scores = v.scores, us = scores.find(s => s.i === me), them = scores.find(s => s.i === enemy);
  return {...m, me, enemy, home, n, a, t, turn, edges, stacks, threats, blocked,
    danger, foes, frontier, towns, us, them, width: v.width};
}

function play(from, to, reason, half = false) { return {from, to, half, reason}; }

// Minimum army required at p for a shortest route to a specific target.
// Count the unit left behind on each move, pick up friendly garrisons and
// subtract defenders. growing is a conservative allowance at the destination.
function route(s, target, growing = false, defend = false) {
  const {edges, blocked, a, me, t, n, strength, owner, turn, seen} = s;
  const {dist, order} = flood(edges, blocked, [target]);
  const next = new Int32Array(n).fill(-1);
  const need = new Float64Array(n).fill(Infinity);
  need[target] = (defend ? 0 : strength[target] + 1);
  if (growing && t[target] < WALL) need[target] += Math.min(16, (turn-seen[target])/2);
  for (let k = 1; k < order.length; k++) {
    const p = order[k];
    for (const q of edges[p]) {
      if (dist[q] !== dist[p]-1) continue;
      const friendly = t[q] === me;
      const cost = q === target ? 0 : friendly ? -a[q] : owner[q] >= 0
        ? (t[q] < WALL ? 2 : a[q]) : 0;
      const required = 1 + Math.max(1, need[q] + cost);
      if (required < need[p]) {
        need[p] = required;
        next[p] = q;
      }
    }
  }
  return {dist, next, need};
}

function offensive(s, target, growing, reserved) {
  const {home, t, me, a, stacks, danger} = s;
  const {dist, next, need} = route(s, target, growing);
  let best = null;
  for (const from of stacks) {
    const to = next[from], d = dist[from];
    if (to < 0 || t[to] < LAND || (from === home && reserved && d > 1)) continue;
    const margin = a[from] - need[from] - (growing ? Math.floor(d/2) : 0);
    if (margin < 0) continue;
    const atNext = a[from]-1 + (t[to] === me ? a[to] : -a[to]);
    if (d > 1 && danger[to] >= atNext) continue;
    const score = -d + Math.min(margin, 15)*0.065;
    if (!best || score > best.score) best = {score, from, to, d, margin};
  }
  return best;
}

function security(s, homeMap) {
  const {dist, order} = homeMap;
  const {home, a, t, n, edges, enemy, me, stacks} = s;
  let reserve = 0, attacker = -1, risk = -Infinity;
  // Forecast the strongest hostile path, including their reinforcements
  // and our screening units. Prefer defending against the earliest breach.
  const effect = new Int32Array(n);
  for (const p of order) {
    if (p === home) continue;
    if (dist[p] > 11) break;
    let gain = -INF;
    for (const q of edges[p]) if (dist[q] === dist[p]-1) {
      gain = Math.max(gain, effect[q] - 1);
    }
    effect[p] = gain + (t[p] === enemy ? a[p] : t[p] === me ? -a[p] : 0);
    if (t[p] !== enemy || a[p] <= 2) continue;
    const force = effect[p] - Math.floor((dist[p]-1)/2);
    reserve = Math.max(reserve, force);
    if (force <= a[home]) continue;
    const value = Math.min(24,force-a[home]) - 5*dist[p];
    if (value > risk) { risk = value; attacker = p; }
  }
  if (attacker < 0) return {reserve};
  const d = dist[attacker];
  const hit = offensive(s, attacker, false, true);
  if (hit && (hit.d === 1 || hit.d*2 < d)) {
    return {reserve, d, move: play(hit.from, hit.to, '截断突袭')};
  }
  const retreat = route(s, home, false, true);
  let best = -Infinity, move = null;
  for (const from of stacks) {
    if (from === home || dist[from] > d+1) continue;
    const to = retreat.next[from];
    if (to < 0 || t[to] < LAND) continue;
    const cut = to === attacker, block = dist[to] + 1 === d && edges[attacker].includes(to);
    if (t[to] !== me && !cut && a[from]-1 <= a[to]) continue;
    const value = (a[from]-1) / dist[from] + 3*block + 8*cut + 4*(to === home);
    if (value > best) {
      move = play(from, to, cut ? '消耗突袭主力' : '回援主将');
      best = value;
    }
  }
  return {reserve, d, move};
}

// Rank candidate columns by discounted land gain, contact and survival.
// Paths cannot reuse a garrison. Only the first move is sent, then we replan.
function expand(s, reserve, homeDist) {
  const {n, edges, blocked, me, enemy, a, t, owner, home, turn, city, marsh,
    danger, last, width, seen, king, foes, frontier, stacks} = s;
  const border = flood(edges, blocked, frontier).dist;
  const contact = flood(edges, blocked, king >= 0 ? [king] : foes).dist;
  const opening = turn < 50, harvest = turn % 50 >= 39;
  const value = new Float32Array(n);
  for (let p = 0; p < n; p++) {
    if (blocked[p]) continue;
    const mine = t[p] === me, theirs = owner[p] === enemy;
    const unknown = t[p] < WALL;
    let score = mine ? 0 : theirs ? (city[p] ? 9 : 2.55) : 1;
    if (mine && !opening) score += Math.min(0.64, (a[p]-1)*0.19);
    if (unknown) score *= 0.8;
    if (marsh[p]) score -= 1.2;
    if (!mine) {
      for (const q of edges[p]) if (seen[q] < 0 && !blocked[q]) score += 0.065;
      if (theirs && homeDist[p] < 8) score += 0.48;
    }
    value[p] = score;
  }
  const focus = n-1-home;
  const taxi = p => Math.abs(p%width-focus%width) +
    Math.abs(Math.floor(p/width)-Math.floor(focus/width));
  let beam = [], best = -Infinity, choice = null;
  const depth = opening ? Math.min(11, 50-turn) : 9;
  for (const p of stacks) {
    if (p === home && ((reserve > 1 && a[p] < 2*reserve-1) || (opening && !foes.length &&
        stacks.length > 1 && a[p] <= 3 && turn < 46))) continue;
    beam.push({at:p, from:p, to:-1, units:a[p], score:0, prev:null});
  }
  // Keep one promising column per endpoint at each depth.
  const candidates = Array(n);
  for (let step = 1; step <= depth && beam.length; step++) {
    const weight = 0.85 ** (step-1);
    const active = [];
    for (const state of beam) {
      const {at, from, units} = state;
      if (units <= 1) continue;
      edge: for (const q of edges[at]) {
        if (blocked[q] || (step === 1 && t[q] < LAND)) continue;
        for (let prior = state.prev; prior; prior = prior.prev) if (prior.at === q) continue edge;
        const friendly = t[q] === me, hostile = owner[q] === enemy;
        const cost = t[q] < WALL ? (hostile ? 1 : 0) : a[q];
        const halfMove = step === 1 && from === home && reserve > 1;
        const left = (halfMove ? Math.floor(units/2) : units - 1) + (friendly ? cost : -cost);
        if (left <= 0) continue;
        let gain = value[q];
        if (border[q] < border[at]) gain += 0.29;
        if (contact[q] < contact[at]) gain += king >= 0 ? 0.64 : 0.3;
        if (contact[q] > contact[at]) gain -= 0.16;
        if (!foes.length && taxi(q) < taxi(at)) gain += 0.15;
        if (friendly && step === 1 && harvest) gain -= 0.52;
        if (step === 1 && last?.from === q && last.to === from) gain -= 2.2;
        if (q === home && !reserve) gain -= 0.28;
        if (danger[q] >= left && left > 2) gain -= Math.min(1.7, left*0.16);
        if (hostile && !city[q]) gain -= Math.min(1.2, cost*0.14);
        const score = state.score + weight*gain;
        const rank = score + Math.min(left, depth-step)*weight*0.20;
        if (candidates[q]?.rank >= rank) continue;
        if (!candidates[q]) active.push(q);
        const to = step === 1 ? q : state.to;
        candidates[q] = {at:q, from, to, units:left, score, rank, prev:state};
        if (score > best) {
          best = score;
          const half = from === home && reserve > 1 && a[from] - Math.floor(a[from]/2) >= reserve
            && (t[to] === me || Math.floor(a[from]/2) > a[to]);
          const reason = t[to] === me ? '集结兵力' : t[to] === enemy ? '切断敌地' : '扩张探路';
          choice = play(from, to, reason, half);
        }
      }
    }
    beam = active.map(p => candidates[p]).filter(c => c.units > 1);
    for (const p of active) candidates[p] = null;
    if (beam.length > 20) beam = beam.sort((x,y) => y.rank-x.rank).slice(0,20);
  }
  return choice;
}


// Send a coherent column through the enemy's frontier instead of exhausting
// every spare unit retaking the same border. An unseen general has to be on
// previously unobserved open terrain. The spawn distance is a prior only.
function invade(s, reserve, homeDist) {
  const {edges, n, blocked, a, home, me, enemy, t, stacks, foes, king,
    owner, width, seen, turn, last, danger, marsh, city} = s;
  if (turn < 75 && king < 0) return;
  const continuing = last?.reason === '深入搜将' || last?.reason === '进逼敌将';
  const ready = stacks.filter(p => {
    if (p === home && a[p] < 2*reserve+2) return false;
    const minimum = continuing && p === last.to ? 4 : king >= 0 ? 12 :
      (p === home ? 24 : 16);
    return a[p] >= minimum;
  });
  if (!ready.length) return;
  let target = king;
  if (target < 0) {
    // Estimate the side on which enemy land originates from contact history.
    let x = 0, y = 0, weight = 0;
    for (const p of foes) {
      const w = Math.min(homeDist[p], 32) ** 2 * (city[p] ? 3 : 1);
      x += (p % width)*w; y += Math.floor(p/width)*w; weight += w;
    }
    x = weight ? x/weight : (n-1-home)%width;
    y = weight ? y/weight : Math.floor((n-1-home)/width);
    const front = flood(edges, blocked, foes).dist;
    const close = flood(edges, blocked, ready).dist;
    let best = -Infinity;
    for (let p = 0; p < n; p++) {
      if (seen[p] !== -1 || blocked[p] || marsh[p] || homeDist[p] === INF) continue;
      const dx = p%width, dy = Math.floor(p/width);
      const spawn = Math.abs(dx-home%width)+Math.abs(dy-Math.floor(home/width));
      let score = Math.min(spawn, 15)*2.4 + Math.min(spawn, 26)*0.22
        - Math.abs(x-dx) - Math.abs(y-dy) - 0.7*close[p];
      if (weight) score -= Math.abs(front[p]-3)*1.5;
      if (last?.target === p) score += 7;
      if (score > best) { best = score; target = p; }
    }
  }
  if (target < 0) return;
  const {dist, order} = flood(edges, blocked, [target]);
  const supply = new Float64Array(n).fill(-Infinity), next = new Int32Array(n).fill(-1);
  supply[target] = 0;
  for (let k = 1; k < order.length; k++) {
    const p = order[k];
    for (const q of edges[p]) if (dist[q] === dist[p]-1) {
      const cost = t[q] === me ? -Math.min(a[q], 30) :
        t[q] === enemy ? a[q] : owner[q] === enemy ? 2 : 0;
      const value = supply[q] - cost - 1 - marsh[q] + (owner[q] === enemy ? 1.4 : 0);
      if (value > supply[p]) { supply[p] = value; next[p] = q; }
    }
  }
  let best = -Infinity, move;
  for (const p of ready) {
    const q = next[p], go = continuing && p === last.to;
    if (q < 0 || t[q] < LAND || (p === last?.to && q === last.from)) continue;
    const half = p === home && (reserve > 1 || a[p] >= 60);
    const force = half ? Math.floor(a[p]/2) : a[p]-1;
    const left = force + (t[q] === me ? a[q] : -a[q]);
    if (left <= 0 || (danger[q] > left && t[q] !== enemy)) continue;
    if (!go && force+supply[p] < -6 && king < 0) continue;
    const score = Math.min(force,85)*0.75 - dist[p]*1.65 + (go ? 45 : 0)
      + Math.min(16, supply[p])*0.34;
    if (score > best) {
      best = score;
      move = {...play(p, q, king >= 0 ? '进逼敌将' : '深入搜将', half), target};
    }
  }
  return move;
}

// A 10/5/4/3/2 expansion fits 30 actions if the last four marches
// first cross 3/2/1/0 owned tiles. Search open space in the observation,
// abandoning the sequence as soon as enemy contact changes the position.
function openingPlan(s) {
  const {home, n, width, edges, blocked, marsh} = s;
  const used = new Uint8Array(n);
  used[home] = 1;
  const plan = [];
  let budget = 2500, longest = [];
  const taxi = i => Math.abs(i%width - home%width) +
    Math.abs(Math.floor(i/width)-Math.floor(home/width));
  function walk(p, phase, bridge, gain, prev) {
    if (--budget < 0) return false;
    if (plan.length > longest.length) longest = plan.slice();
    if (!gain) {
      if (phase === 4) return true;
      return walk(home, phase+1, 3-phase, 5-phase, -1);
    }
    const options = [];
    for (const q of edges[p]) {
      if (q === prev || blocked[q] || marsh[q] || (!!used[q] !== (bridge > 0))) continue;
      let score = 0;
      for (const j of edges[q]) if (!blocked[j] && !used[j]) score++;
      const center = Math.abs(q%width-width/2) + Math.abs(Math.floor(q/width)-n/width/2);
      options.push({q, score:score + taxi(q)*0.8 - center*0.45});
    }
    options.sort((a,b) => b.score - a.score);
    for (const {q} of options) {
      plan.push(play(p, q, bridge ? '开局调兵' : '开局拓地'));
      used[q] = 1;
      if (walk(q, phase, Math.max(0,bridge-1), gain-Number(!bridge), p)) return true;
      plan.pop();
      if (!bridge) used[q] = 0;
    }
    return false;
  }
  walk(home,0,0,10,-1);
  return longest;
}

function choose(s) {
  const {king, home, t, a, turn, me, foes, towns, edges, blocked, us, them} = s;
  if (!s.stacks.length) return null;
  // Wait for a long first run, leaving short branches next to the general.
  if (turn < 20 && a[home] < 11 && foes.length === 0) return null;
  const homeMap = flood(edges, blocked, [home]);
  const {reserve, d, move} = security(s, homeMap);
  const finish = king >= 0 && offensive(s, king, true, reserve > 1);
  if (finish && (!d || finish.d < d || finish.d === 1)) {
    return play(finish.from, finish.to, '直取敌将');
  }
  if (move) return move;
  for (const p of s.threats) {
    if (a[p] < 5 || homeMap.dist[p] > 9) continue;
    for (const q of edges[p]) if (t[q] === me && a[q] > a[p]+1 && (q !== home || (!d && reserve <= a[p]))) {
      return play(q, p, '迎击敌军');
    }
  }
  // Avoid an early 40+ army deficit. Enemy production is a much better trade.
  if (towns.length && !d) {
    let pick = null;
    for (const town of towns) {
      const neutral = s.owner[town] === LAND;
      if (neutral && (turn < 145 || us.total < s.strength[town] + 55 ||
          us.total < them.total-15)) continue;
      const hit = offensive(s, town, !neutral, reserve > 1);
      if (!hit || hit.d > (neutral ? 7 : 11)) continue;
      const cost = hit.d + (neutral ? 5 : 0) + s.strength[town]*0.025;
      if (!pick || cost < pick.cost) pick = {...hit, cost, neutral};
    }
    if (pick) return play(pick.from, pick.to, pick.neutral ? '夺取城池' : '夺敌城池');
  }
  return (!d && invade(s, reserve, homeMap.dist)) || expand(s, reserve, homeMap.dist);
}

// Remember each sighted general separately. Project all hostile borders onto
// the solver's opponent side. Allied territory is off limits, even for routing.
function freeForAll(v, known) {
  const {playerIndex:me, generals, scores, terrain, armies, width, teams} = v;
  const ally = i => i >= 0 && i !== me && Number.isInteger(teams?.[me]) && teams[me] >= 0 && teams[i] === teams[me];
  const home = generals[me], us = scores.find(s=>s.i===me);
  let best = Infinity, king = -1, rival;
  for (const s of scores) {
    const i = s.i;
    if (i===me) continue;
    if (s.dead || ally(i)) { known.delete(i); continue; }
    if (!rival || (king<0 && s.total > rival.total)) rival=s;
    if (generals[i]>=0) known.set(i,generals[i]);
    const p=known.get(i);
    if (p===undefined) continue;
    if (terrain[p]>=-2 && terrain[p]!==i) { known.delete(i); continue; }
    let distance = Infinity;
    for (let j=0;j<terrain.length;j++) if (terrain[j]===me && armies[j]>1) {
      const d=Math.abs(j%width-p%width)+Math.abs(Math.floor(j/width)-Math.floor(p/width));
      distance=Math.min(distance,d===1 && armies[j]>armies[p]+1 ? -1000 : d);
    }
    const cost = distance + (generals[i]<0 ? 5 : Math.min(10,armies[p]/5));
    if(cost<best) { best=cost;king=p;rival=s; }
  }
  if (!rival || home<0 || !us || us.dead) return null;
  return {...v, playerIndex:0, terrain:terrain.map(t=>t<0?t:ally(t)?WALL:Number(t!==me)),
    generals:[home,king], scores:[{...us,i:0},{...rival,i:1}]};
}

export function createBot() {
  let state;
  const known = new Map();
  return view => {
    const ffa = view.generals.length!==2 || (Number.isInteger(view.teams?.[0]) && view.teams[0] >= 0 && view.teams[0] === view.teams[1]);
    if (ffa) {
      view=freeForAll(view,known);
      if (!view) return null;
    }
    state ??= memory(view);
    if (ffa) state.king=view.generals[1];
    const s = observe(view, state);
    if (s.turn <= 21 && s.a[s.home] === 11 && !s.foes.length && !state.plan) {
      state.plan = openingPlan(s);
    }
    const next = state.plan?.shift();
    if (next && (s.foes.length || s.t[next.from] !== s.me || s.a[next.from] < 2 ||
        s.t[next.to] < LAND || s.blocked[next.to])) state.plan = null;
    const move = (state.plan && next) || choose(s);
    state.last = move;
    return move;
  };
}
