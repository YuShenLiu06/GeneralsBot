import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../strategy.mjs';

function fixture(fields = {}) {
  return {
    width: 5, height: 1, turn: 160, playerIndex: 2,
    teams: [0, 1, 0, 1],
    generals: [1, 3, 2, -1],
    terrain: [-1, 0, 2, 1, -1],
    armies: [0, 1, 20, 7, 0],
    cities: [],
    scores: [1, 0, 3, 2].map(i => ({i, total: 100, tiles: 10, dead: false})),
    ...fields,
  };
}

test('team duel takes the enemy general and ignores an easier allied general', () => {
  const move = createBot()(fixture());
  assert.equal(move.from, 2);
  assert.equal(move.to, 3);
});

test('an allied city is neither a target nor a route to an enemy', () => {
  const view = fixture({
    terrain: [-2, -2, 2, 0, 1], armies: [0, 0, 60, 1, 2],
    generals: [-1, 4, 2, -1], cities: [3],
  });
  assert.equal(createBot()(view), null);
});

test('a large friendly stack cannot trigger retreat or suppress expansion', () => {
  const view = fixture({
    generals: [1, -1, 2, -1], terrain: [-2, 0, 2, -1, -1], armies: [0, 200, 8, 0, 0],
  });
  assert.equal(createBot()(view).to, 3);
});

test('without teams the weaker neighbor is still a valid FFA target', () => {
  assert.equal(createBot()(fixture({teams: undefined})).to, 1);
});

test('no move against the last surviving teammate', () => {
  const view = fixture();
  for (const s of view.scores) s.dead = view.teams[s.i] === 1;
  assert.equal(createBot()(view), null);
});

test('ordinary duels support either seat with or without team numbers', () => {
  for (const teams of [undefined, [4, 5]]) for (const i of [0, 1]) {
    const view = fixture({
      teams, width: 2, playerIndex: i, terrain: [0, 1], generals: [0, 1],
      armies: i ? [1, 3] : [3, 1], scores: [{i: 0, total: 3}, {i: 1, total: 3}],
    });
    const move = createBot()(view);
    assert.equal(move.from, i);
    assert.equal(move.to, 1 - i);
  }
});
