import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChallenger } from '../challenger.mjs';
import { createArena, createScenario } from '../arena.mjs';

test('challenger prioritizes a winning capture for either seat', () => {
  for (const player of [0,1]) {
    const generals = player ? [1,2] : [2,1];
    const game = createScenario({ width: 4, height: 1, generals, armies: [0,3,5,0] });
    const move = createChallenger()(game.view(player));
    assert.equal(move.from, 2);
    assert.equal(move.to, 1);
    assert.equal(move.half, false);
    game.step(player ? [null, move] : [move, null]);
    assert.equal(game.winner, player);
  }
});

test('challenger brings help to an exposed general', () => {
  const game = createScenario({ width: 5, height: 1, turn: 100, generals: [1,4],
    terrain: [0,0,1,1,1], armies: [15,2,12,1,4] });
  const move = createChallenger()(game.view(0));
  assert.equal(move.from, 0);
  assert.equal(move.to, 1);
});

test('challenger chooses legal moves on independent fog-limited views', () => {
  const game = createArena({ seed: 17, width: 13, height: 11 });
  const players = [createChallenger(), createChallenger()];
  let moves = 0;
  while (game.turn < 160 && game.winner === null) {
    game.step(players.map((bot, i) => {
      const view = game.view(i);
      const move = bot(view);
      if (!move) return null;
      const { from, to } = move, { width, terrain, armies } = view;
      assert.equal(terrain[from], i);
      assert.ok(armies[from] > 1);
      assert.equal(Math.abs(from % width - to % width) + Math.abs(Math.floor(from/width) - Math.floor(to/width)), 1);
      assert.ok(terrain[to] >= -1);
      moves++;
      return move;
    }));
  }
  assert.ok(moves > 10);
});
