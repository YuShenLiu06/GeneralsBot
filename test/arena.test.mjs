import test from 'node:test';
import assert from 'node:assert/strict';
import { createArena, createScenario } from '../arena.mjs';
import { baselines } from '../baselines.mjs';

test('seeded duels share geography across swaps and hide the other spawn', () => {
  const sizes = new Set();
  for (let seed = 0; seed < 64; seed++) {
    const arena = createArena({ seed });
    const view = arena.view(0), other = arena.view(1);
    const { width, height } = view;
    sizes.add(width * height);
    assert.ok(width >= 20 && width <= 30 && height >= 20 && height <= 30);
    const a = view.generals[0], b = other.generals[1];
    assert.ok(Math.abs(a % width - b % width) + Math.abs(Math.floor(a / width) - Math.floor(b / width)) >= 15);
    assert.equal(view.generals[1], -1);
    assert.deepEqual(view, createArena({ seed }).view(0));
    const swapped = createArena({ seed, swap: true }).view(1);
    assert.deepEqual(swapped.generals, [-1, a]);
    assert.deepEqual(swapped.terrain, view.terrain.map(v => v === 0 ? 1 : v));
    assert.deepEqual(swapped.swamps, view.swamps);
    assert.deepEqual(swapped.armies, view.armies);
  }
  assert.ok(sizes.size > 10);
});

test('fog includes diagonal vision, hides cities as obstacles and isolates snapshots', () => {
  const arena = createScenario({
    width: 4, height: 2, generals: [0, 7], cities: [2, 5],
    terrain: [0, -1, -1, -2, -2, -1, -1, 1], armies: [1, 0, 42, 0, 0, 46, 0, 19],
  });
  const v = arena.view(0);
  assert.deepEqual(v.terrain, [0, -1, -4, -4, -2, -1, -3, -3]);
  assert.deepEqual(v.armies, [1, 0, 0, 0, 0, 46, 0, 0]);
  assert.deepEqual(v.cities, [5]);
  assert.deepEqual(v.scores[1], { i: 1, total: 19, tiles: 1, dead: false });
  v.armies[0] = 999;
  v.generals[0] = 2;
  v.terrain[1] = 0;
  assert.equal(arena.view(0).armies[0], 1);
  assert.equal(arena.view(0).generals[0], 0);
  assert.equal(arena.view(0).terrain[1], -1);
});

test('invalid orders cannot move across rows, through mountains, or for another owner', () => {
  for (const [from, to] of [[2, 3], [2, 1], [2, 4], [3, 4], [2, -1], [2, 8]]) {
    const arena = createScenario({
      width: 3, height: 2, generals: [2, 3], turn: 2,
      terrain: [-1, -2, 0, 1, -1, -1], armies: [0, 0, 7, 7, 0, 0],
    });
    const before = arena.view(0);
    arena.step([{ from, to }, null]);
    assert.deepEqual(arena.view(0), { ...before, turn: 3 });
  }
});

test('half moves round down, ties retain ownership, city and land bonuses stack', () => {
  const arena = createScenario({
    width: 5, height: 1, generals: [0, 4], cities: [1, 2],
    armies: [7, 2, 40, 0, 1], turn: 49,
  });
  arena.step([{ from: 0, to: 1, half: true }, null]);
  assert.deepEqual(arena.view(0).armies.slice(0, 3), [6, 3, 40]);
  assert.deepEqual(arena.view(0).scores[0], { i: 0, total: 9, tiles: 2, dead: false });
  const duel = createScenario({ width: 2, height: 1, generals: [0, 1], armies: [4, 3], turn: 2 });
  assert.equal(duel.step([{ from: 0, to: 1 }, null]), null);
  assert.equal(duel.view(0).terrain[1], 1);
  assert.equal(duel.view(0).armies[1], 0);
});

test('swamp attrition ticks once per full turn, eventually reverting to neutral', () => {
  const arena = createScenario({
    width: 3, height: 1, generals: [0, 2], swamps: [1],
    terrain: [0, 0, 1], armies: [1, 1, 1],
  });
  arena.step([]);
  assert.deepEqual(arena.view(0).armies, [2, 0, 2]);
  arena.step([]);
  assert.equal(arena.view(0).terrain[1], 0);
  arena.step([]);
  assert.equal(arena.view(0).terrain[1], -1);
});

test('priority alternates on equal attacks into a neutral square', () => {
  for (const delayed of [false, true]) {
    const arena = createScenario({ width: 3, height: 1, generals: [0, 2], armies: [4, 0, 4] });
    if (delayed) arena.step([]);
    arena.step([{ from: 0, to: 1 }, { from: 2, to: 1 }]);
    assert.equal(arena.view(0).terrain[1], Number(delayed));
  }
});

test('reinforcements arrive before a general is hit, and winning freezes the board', () => {
  const setup = { width: 3, height: 1, generals: [0, 1], terrain: [0, 1, 1], armies: [5, 1, 6], turn: 2 };
  const rush = { from: 0, to: 1 };
  const defended = createScenario(setup);
  assert.equal(defended.step([rush, { from: 2, to: 1 }]), null);
  assert.equal(defended.view(1).armies[1], 2);
  const unguarded = createScenario(setup);
  assert.equal(unguarded.step([rush, null]), 0);
  assert.equal(unguarded.view(0).scores[1].dead, true);
  const after = unguarded.view(0);
  unguarded.step([]);
  assert.deepEqual(unguarded.view(0), after);
});

test('controls claim land under fog and take an exposed general immediately', () => {
  const arena = createArena({ seed: 11 });
  const policies = [baselines.rush(), baselines.expand()];
  while (arena.turn < 50 && arena.winner === null) {
    arena.step(policies.map((choose, i) => choose(arena.view(i))));
  }
  for (const score of arena.view(0).scores) assert.ok(score.tiles > 10);
  for (const makePolicy of Object.values(baselines)) {
    const duel = createScenario({ width: 2, height: 1, generals: [0, 1], armies: [3, 1] });
    assert.equal(duel.step([makePolicy()(duel.view(0)), null]), 0);
  }
});

test('FFA seats have distinct, reproducible starts and independent fog', () => {
  for (const players of [3, 4, 8]) {
    const arena = createArena({ seed: 42, players });
    const homes = new Set();
    for (let i = 0; i < players; i++) {
      const v = arena.view(i);
      assert.equal(v.scores.length, players);
      assert.ok(v.scores.every(s => !s.dead && s.total === 1));
      assert.equal(v.terrain[v.generals[i]], i);
      assert.equal(v.generals.filter(g => g >= 0).length, 1);
      homes.add(v.generals[i]);
    }
    assert.equal(homes.size, players);
    assert.deepEqual(arena.view(0), createArena({ seed: 42, players }).view(0));
    assert.equal(arena.step(Array(players).fill(null)), null);
    assert.ok(arena.view(0).scores.every(s => s.total === 2));
  }
  assert.throws(() => createArena({ width: 2, height: 1, players: 4 }), RangeError);
});

test('FFA inherits half the troops, converts the general to a city and ends on the last capture', () => {
  const arena = createScenario({
    width: 6, height: 1, generals: [0, 1, 4, 5], turn: 2,
    terrain: [0, 1, 1, 1, 2, 3], armies: [8, 2, 5, 14, 1, 1],
  });
  // The player just eliminated cannot execute its pending strike on player 2.
  assert.equal(arena.step([{ from: 0, to: 1 }, { from: 3, to: 4 }, null, null]), null);
  const v = arena.view(0);
  assert.deepEqual(v.scores[1], { i: 1, total: 0, tiles: 0, dead: true });
  assert.deepEqual(v.armies.slice(0, 5), [1, 5, 3, 7, 1]);
  assert.deepEqual(v.terrain.slice(0, 5), [0, 0, 0, 0, 2]);
  assert.deepEqual(v.generals, [0, -1, 4, -1]);
  assert.deepEqual(v.cities, [1]);
  assert.equal(arena.step([{ from: 3, to: 4 }, null, null, null]), null);
  assert.deepEqual(arena.view(0).cities, [1, 4]);
  assert.equal(arena.view(0).armies[1], 6);
  assert.equal(arena.view(0).armies[4], 6);
  assert.equal(arena.step([{ from: 4, to: 5 }, null, null, null]), 0);
  assert.deepEqual(arena.view(0).generals, [0, -1, -1, -1]);
  assert.deepEqual(arena.view(0).scores.map(s => s.dead), [false, true, true, true]);
});
