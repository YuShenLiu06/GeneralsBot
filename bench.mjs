import {createBot} from './strategy.mjs';
import {createChallenger} from './challenger.mjs';
import {baselines} from './baselines.mjs';
import {createArena} from './arena.mjs';

const opponents = {...baselines, challenger: createChallenger};
const count = Number(process.argv[2] ?? 10);
const start = Number(process.argv[3] ?? 1);
const only = process.argv[4];
if (![count, start].every(Number.isSafeInteger) || count < 1 || start < 0 ||
    (only && !Object.hasOwn(opponents, only))) throw Error('node bench.mjs [种子数] [起始种子] [expand|rush|challenger]');
const cap = 700;
for (const [name, createOpponent] of Object.entries(opponents)) {
  if (only && only !== name) continue;
  let wins = 0, losses = 0, opening = 0, total = 0, timeouts = 0;
  const ms = [], cases = [];
  for (let seed = start; seed < start+count; seed++) for (const swap of [false,true]) {
    const game = createArena({seed, swap}), bot = createBot(), other = createOpponent();
    while (game.winner === null && game.turn <= cap) {
      const v = game.view(0);
      if (game.turn === 50) opening += v.scores[0].tiles;
      const t = performance.now(), move = bot(v);
      ms.push(performance.now()-t);
      if (move) {
        const {from,to} = move;
        const w = v.width;
        if (v.terrain[from] !== 0 || v.armies[from] <= 1 || !(v.terrain[to] >= -1) ||
            Math.abs(from%w-to%w) + Math.abs(Math.floor(from/w)-Math.floor(to/w)) !== 1)
          throw new Error('Invalid move at '+JSON.stringify({seed, swap, turn:game.turn, move}));
      }
      game.step([move, other(game.view(1))]);
    }
    if (game.winner === 0) wins++;
    else if (game.winner === 1) losses++;
    else timeouts++;
    total++;
    cases.push([seed, +swap, game.winner, game.turn-1]);
  }
  ms.sort((a,b)=>a-b);
  console.log(JSON.stringify({name,start,count,cap,wins,losses,timeouts,
    winRate:+(100*wins/total).toFixed(2),openingTiles:+(opening/total).toFixed(2),
    decisions:ms.length, p99ms:+ms[Math.floor(.99*ms.length)].toFixed(3),
    maxMs:+ms.at(-1).toFixed(3), cases}));
}
