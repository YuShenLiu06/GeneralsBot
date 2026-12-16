import test from 'node:test'
import assert from 'node:assert/strict'
import { makeSession, patch } from '../protocol.mjs'

test('patch supports replacement, trailing copies, extension and truncation', () => {
  const old = Object.freeze([8, 9, 10, 11, 12])
  assert.deepEqual(patch(old, [1, 2, -3, -4, 1, 1, 0]), [8, -3, -4, 11, 0])
  assert.deepEqual(patch(old, [0, 1, 7, 4]), [7, 9, 10, 11, 12])
  assert.deepEqual(patch(old, [5, 1, 33]), [...old, 33])
  assert.deepEqual(patch(old, [1]), [8])
  assert.deepEqual(patch(old, []), [])
  assert.deepEqual(patch([], [0, 2, 3, 1, 0, 1, 4]), [3, 1, 4])
})

test('bad runs cannot copy beyond the old frame or read a truncated diff', () => {
  for (const diff of [null, [-1], [1.5], [3], [0, 2, 1], [1, 1, 3, 1],
    [0, -1], [0, 1, null], [0, 1, Infinity], ['1'], [Number.MAX_SAFE_INTEGER]]) {
    assert.throws(() => patch([1, 2], diff), /数据格式异常/)
  }
})

const start = { playerIndex: 1, usernames: ['a', 'b'], replay_id: 'a/b ?' }
const replayUrl = 'https://bot.generals.io/replays/a%2Fb%20%3F'
const update = {
  turn: 1,
  map_diff: [0, 14, 3, 2, 4, 0, 1, 0, 20, 0, 1, -1, 1, -2, -1, -4],
  cities_diff: [0, 1, 4],
  generals: [-1, 0],
  scores: [{ i: 1, total: 5, tiles: 2 }, { i: 0, total: 6, tiles: 3 }],
}

function harness(decide = () => null, mode) {
  const sent = []
  const reports = []
  const receive = makeSession({
    mode,
    makeBot: () => decide,
    send: (...args) => sent.push(args),
    report: item => reports.push(item),
  })
  return { receive, sent, reports }
}

test('FFA keeps fighting after a capture, normalizes missing scores, masks names, stops on own loss', () => {
  const { receive, sent, reports } = harness(() => ({ from: 0, to: 1 }), 'ffa')
  receive('game_start', { playerIndex: 2, replay_id: 'ffa', usernames: Array(4).fill('hidden-name') })
  const first = {
    turn: 35, map_diff: [0, 10, 4, 1, 10, 1, 0, 7, 2, 0, -3, 3],
    cities_diff: [], generals: [1, -1, 0, 3],
    scores: [{ i: 3, total: 23, tiles: 8 }, { i: 1, dead: true }, null, { i: 0, tiles: 6 }],
  }
  receive('game_update', first)
  assert.deepEqual(reports.at(-1).view.scores, [
    { i: 0, total: 1, tiles: 6, dead: false },
    { i: 1, total: 0, tiles: 0, dead: true },
    { i: 2, total: 10, tiles: 1, dead: false },
    { i: 3, total: 23, tiles: 8, dead: false },
  ])
  // Old general 0 has changed hands. The server did not send a scoreboard.
  receive('game_update', { ...first, turn: 36, map_diff: [7, 1, 2, 2], scores: undefined })
  assert.deepEqual(reports.at(-1).view.generals, [-1, -1, 0, 3])
  assert.equal(reports.at(-1).view.scores[2].tiles, 2)
  assert.equal(reports.at(-1).view.scores[3].total, 23)
  assert.equal(reports.at(-1).view.scores[1].dead, true)
  receive('game_update', { ...first, turn: 37, map_diff: [10], scores: [{ i: 2, dead: true }] })
  assert.equal(reports.at(-1).move, null)
  receive('game_lost')
  assert.deepEqual(sent, [['attack', 0, 1, false], ['attack', 0, 1, false], ['leave_game']])
  assert.doesNotMatch(JSON.stringify(reports), /hidden-name/)
})

test('FFA enforces roster size, unique score indices and stable player slots', () => {
  const { receive, reports } = harness(undefined, 'ffa')
  for (const n of [1, 17]) {
    assert.throws(() => receive('game_start', { ...start, usernames: Array(n).fill('x') }))
  }
  receive('game_start', { playerIndex: 15, replay_id: 'boundary' })
  const frame = { ...update, generals: Array(16).fill(-1), scores: [] }
  assert.throws(() => receive('game_update', { ...frame, scores: [{ i: 16 }] }))
  assert.throws(() => receive('game_update', { ...frame, scores: [{ i: 2 }, { i: 2 }] }))
  receive('game_update', frame)
  assert.equal(reports.at(-1).view.scores.length, 16)
  assert.throws(() => receive('game_update', { ...update, turn: 2 }))
  const two = harness(undefined, 'ffa')
  two.receive('game_start', start)
  two.receive('game_update', update)
  assert.equal(two.reports.at(-1).view.scores.length, 2)
})

test('custom room uses map slots, keeps teams across deltas and stops when only allies remain', () => {
  const decisions = []
  const { receive, reports, sent } = harness(view => {
    decisions.push(view.teams)
    return { from: 0, to: 1 }
  }, 'room')
  receive('game_start', { ...start, playerIndex: 2, teams: [2, 1, 2] })
  const first = {
    turn: 1, map_diff: [0, 10, 4, 1, 7, 0, 1, 1, 2, -1, 0, 1],
    generals: [2, 3, 0], cities_diff: [], scores: [{ i: 2, tiles: 1, total: 7 }],
  }
  receive('game_update', first)
  const delta = { ...first, map_diff: [10], scores: undefined }
  receive('game_update', { ...delta, turn: 2, teams: [1, 2, 2] })
  receive('game_update', { ...delta, turn: 3, scores: [{ i: 0, dead: true }] })
  assert.deepEqual(decisions, [[2, 1, 2], [1, 2, 2]])
  assert.deepEqual(reports.at(-1).view.teams, [1, 2, 2])
  assert.equal(reports.at(-1).move, null)
  assert.deepEqual(sent, [['attack', 0, 1, false], ['attack', 0, 1, false]])
  receive('game_won')
  assert.deepEqual(sent.at(-1), ['leave_game'])
})

test('custom room with one player stays connected without orders or a fabricated team', () => {
  const { receive, reports, sent } = harness(() => ({ from: 0, to: 1 }), 'room')
  receive('game_start', { ...start, playerIndex: 0, usernames: Array(20).fill('spectator') })
  const first = { turn: 0, map_diff: [0, 6, 2, 1, 4, 0, 0, -1], generals: [0] }
  receive('game_update', first)
  receive('game_update', { turn: 1, map_diff: [6], generals: [0] })
  assert.equal(reports.at(-1).view.turn, 1)
  assert.equal(reports.at(-1).view.scores.length, 1)
  assert.equal('teams' in reports.at(-1).view, false)
  assert.deepEqual(sent, [])
  assert.doesNotMatch(JSON.stringify(reports), /spectator/)
})

test('room limits actual slots to 16 and only reports integer team arrays', () => {
  const { receive, reports } = harness(undefined, 'room')
  receive('game_start', { ...start, playerIndex: 15, teams: ['invalid'] })
  for (const n of [0, 15, 17]) {
    assert.throws(() => receive('game_update', { ...update, generals: Array(n).fill(-1) }))
  }
  const frame = { ...update, generals: Array(16).fill(-1), teams: Array(16).fill('invalid') }
  receive('game_update', frame)
  assert.equal(reports.at(-1).view.scores.length, 16)
  assert.equal('teams' in reports.at(-1).view, false)
  assert.doesNotMatch(JSON.stringify(reports), /invalid/)
})

test('one duel reconstructs incremental turns and issues at most one move per turn', () => {
  const { receive, sent, reports } = harness(view => view.turn === 1
    ? { from: 0, to: 1, half: true, reason: '扩张' } : null)
  receive('game_start', start)
  receive('game_start', start)
  receive('chat_message', 'unrelated')
  receive('game_update', update)
  receive('game_update', { turn: 1 })
  receive('game_update', { turn: 0 })
  receive('game_update', {
    ...update, turn: 2, map_diff: [2, 2, 2, 2, 5, 1, 1, 4],
    cities_diff: [1], swamps_diff: [0, 1, 1],
  })
  receive('game_won')
  receive('game_lost')
  receive('game_update', update)
  receive('game_start', start)
  assert.deepEqual(sent, [['attack', 0, 1, true], ['leave_game']])
  assert.equal(reports.length, 4)
  assert.deepEqual(reports[0], { type: 'start', playerIndex: 1, replayUrl })
  assert.deepEqual(reports[1].move, { from: 0, to: 1, half: true, reason: '扩张' })
  assert.deepEqual(reports[1].view.armies, [4, 0, 1, 0, 20, 0])
  assert.deepEqual(reports[2], {
    type: 'frame', move: null,
    view: {
      width: 3, height: 2, turn: 2, playerIndex: 1,
      armies: [2, 2, 1, 0, 20, 0], terrain: [1, 1, 1, -2, -1, -4],
      cities: [4], generals: [-1, 0], swamps: [1],
      scores: update.scores.map(s => ({ ...s, dead: false })).reverse(),
    },
  })
  assert.deepEqual(reports[3], { type: 'end', winner: true, replayUrl })
})

test('a strategy exception skips one move, stays private and preserves the complete delta base', t => {
  const printed = []
  for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
    t.mock.method(console, method, (...args) => printed.push(args))
  }
  const reports = [], sent = []
  let instances = 0, recovered
  const receive = makeSession({
    makeBot() {
      if (++instances === 1) return () => { throw new Error('fixture-private-error') }
      return view => {
        recovered = view
        return { from: 0, to: 1, half: false }
      }
    },
    send: (...args) => sent.push(args),
    report: item => reports.push(item),
  })
  const limits = [0, 0, 0, 0, 0, -1]
  receive('game_start', { ...start, swamps: [1] })
  receive('game_update', { ...update, map_diff: [0, 20, ...update.map_diff.slice(2), ...limits] })
  assert.deepEqual(sent, [])
  assert.deepEqual(reports.map(r => r.type), ['start', 'warning', 'frame'])
  assert.equal(reports[1].turn, 1)
  assert.equal(reports[2].move, null)

  // Only the first army changes. The entire map tail and cities require turn 1.
  receive('game_update', { ...update, turn: 2, map_diff: [2, 1, 5, 17], cities_diff: [1] })
  assert.equal(instances, 2)
  assert.equal(recovered.turn, 2)
  assert.deepEqual(recovered.armies, [5, 0, 1, 0, 20, 0])
  assert.deepEqual(recovered.terrain, [1, -1, 1, -2, -1, -4])
  assert.deepEqual(recovered.tunnelLimits, limits)
  assert.deepEqual(recovered.cities, [4])
  assert.deepEqual(recovered.swamps, [1])
  assert.deepEqual(sent, [['attack', 0, 1, false]])
  assert.deepEqual(printed, [])
  assert.doesNotMatch(JSON.stringify(reports), /fixture-private-error/)
})

test('optional names, index 0, explicit swamp list, default full move and loss', () => {
  const { receive, sent, reports } = harness(() => ({ from: 2, to: 1 }))
  receive('game_start', { playerIndex: 0, replay_id: 'match' })
  receive('game_update', {
    ...update, turn: 0, generals: [2, -1], swamps: [1], cities_diff: [],
    map_diff: [0, 8, 3, 1, 0, 1, 2, -3, 1, 0],
  })
  receive('game_lost')
  assert.deepEqual(sent, [['attack', 2, 1, false], ['leave_game']])
  assert.deepEqual(reports[1].view.swamps, [1])
  assert.equal(reports.at(-1).winner, false)
})

test('rejects malformed headers, missing patch bases and gaps without reporting unsafe data', () => {
  const { receive, sent, reports } = harness()
  assert.throws(() => receive('game_update', update))
  assert.throws(() => receive('game_start', { ...start, usernames: ['a', 'b', 'c'] }), /双人/)
  for (const changes of [{ replay_id: '..' }, { replay_id: '' }, { playerIndex: 2 }]) {
    assert.throws(() => receive('game_start', { ...start, ...changes }), /格式异常/)
  }
  receive('game_start', start)
  for (const invalid of [
    { map_diff: [0, 2, 1, 2] }, { cities_diff: [0, 1, 6] },
    { swamps: [-1] }, { generals: [-1, 7] }, { turn: -1 },
    { scores: [{ i: 0 }, { i: 1 }] }, { scores: [null, null] },
    { map_diff: [0, 4, 1, 1, -1, 0] }, { map_diff: [0, 4, 1, 1, 1, -8] },
    { map_diff: ['do not echo'] },
  ]) {
    assert.throws(() => receive('game_update', { ...update, ...invalid }),
      { message: '机器人服数据格式异常' })
  }
  receive('game_update', update)
  assert.throws(() => receive('game_update', { ...update, turn: 3 }), /缺帧/)
  assert.deepEqual(sent, [])
  assert.equal(reports.length, 2)
})

test('filters row wrapping, diagonal, weak, blocked, foreign and post-mortem moves', () => {
  for (const [from, to] of [[0, 0], [0, 3], [0, 4], [0, -1], [0, 6], [0, 0.5],
    [2, 1], [4, 1], [1, 0], ['0', 1], [3, 2], [4, 5]]) {
    const { receive, sent, reports } = harness(() => ({ from, to }))
    receive('game_start', start)
    const map_diff = [...update.map_diff]
    if (from === 3 || to === 5) {
      map_diff[4 + from] = 8
      map_diff[10 + from] = 1
    }
    receive('game_update', { ...update, map_diff })
    assert.deepEqual(sent, [])
    assert.equal(reports[1].move, null)
  }
  const { receive, sent } = harness(() => assert.fail('called a dead player'))
  receive('game_start', start)
  receive('game_update', { ...update, generals: [-1, -1] })
  assert.deepEqual(sent, [])
})
