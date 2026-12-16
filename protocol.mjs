// Official Bot API: https://dev.generals.io/api#game_update
const index = (n, size) => Number.isSafeInteger(n) && n >= 0 && n < size
const count = n => Number.isSafeInteger(n) && n >= 0

function check(ok) {
  // A server packet can contain private fields. Never put the payload in errors.
  if (!ok) throw new Error('机器人服数据格式异常')
}

// Alternating copy / replace runs. A replacement consumes positions in both
// arrays, so the source offset of the next copy is the *output* length.
export function patch(old, diff) {
  check(Array.isArray(old) && Array.isArray(diff))
  const out = []
  let cursor = 0
  while (cursor < diff.length) {
    const keep = diff[cursor++]
    check(count(keep) && (!keep || out.length + keep <= old.length))
    for (let i = 0; i < keep; i++) out.push(old[out.length])
    if (cursor === diff.length) break
    const replace = diff[cursor++]
    check(count(replace) && cursor + replace <= diff.length)
    for (let i = 0; i < replace; i++) out.push(diff[cursor++])
  }
  check(out.every(Number.isSafeInteger))
  return out
}

function readScores(raw, previous, generals, terrain, armies, flexible, playerIndex) {
  const players = generals.length
  const entries = flexible ? raw ?? [] : raw
  check(Array.isArray(entries) && (flexible ? entries.length <= players : entries.length === players))
  const byIndex = []
  for (const s of entries) {
    if (flexible && s == null) continue
    check(index(s?.i, players) && !byIndex[s.i])
    // Silent War can conceal scores. Use only visible evidence in that case.
    if (s.total === -1 && s.tiles === -1) byIndex[s.i] = {dead:s.dead}
    else {
      check(count(s.total) || (flexible && s.total == null))
      check(count(s.tiles) || (flexible && s.tiles == null))
      byIndex[s.i] = s
    }
  }
  // The scoreboard is in rank order. Multiplayer updates may omit an eliminated
  // player or a score field. Our own totals are fully visible. For opponents
  // retain the last estimate, bounded below by what is on screen now.
  return generals.map((pos, i) => {
    const s = byIndex[i], prior = previous?.[i]
    const captured = pos >= 0 && terrain[pos] >= 0 && terrain[pos] !== i
    const dead = !!s?.dead || (flexible && (!!prior?.dead || captured))
    let total = s?.total ?? (dead ? 0 : undefined)
    let tiles = s?.tiles ?? (dead ? 0 : undefined)
    if (total == null || tiles == null) {
      let visibleTotal = 0, visibleTiles = 0
      for (let p = 0; p < terrain.length; p++) if (terrain[p] === i) {
        visibleTotal += armies[p]
        visibleTiles++
      }
      total ??= i === playerIndex ? visibleTotal : Math.max(visibleTotal, prior?.total ?? 0)
      tiles ??= i === playerIndex ? visibleTiles : Math.max(visibleTiles, prior?.tiles ?? 0)
    }
    return { i, total, tiles, dead }
  })
}

function readTeams(raw, players = raw?.length) {
  if (Array.isArray(raw) && raw.length === players && players >= 1 && players <= 16 &&
      raw.every(Number.isSafeInteger)) return raw.slice()
}

function decode(data, previous, playerIndex, players, mode) {
  const { generals, turn } = data
  const minPlayers = mode === 'room' ? 1 : 2
  check(Array.isArray(generals) && generals.length >= minPlayers && generals.length <= 16)
  players ??= generals.length
  check(generals.length === players && index(playerIndex, players))
  const map = patch(previous.map, data.map_diff)
  const [width, height] = map
  const size = width * height
  // v31: [width, height, armies[N], terrain[N], tunnelLimits[N]].
  // Keep the entire wire map for subsequent deltas, including hidden limits.
  check(width > 0 && height > 0 &&
    (map.length === 2 + 2 * size || map.length === 2 + 3 * size))
  if (previous.map.length) check(width === previous.map[0] && height === previous.map[1])

  const armies = map.slice(2, 2 + size)
  const terrain = map.slice(2 + size, 2 + 2 * size)
  check(armies.every(count) && terrain.every(t => t >= -6 && t < players))
  // Treat lookout/observatory as obstacles in the ordinary map planner.
  for (let i = 0; i < size; i++) if (terrain[i] < -4) terrain[i] = -2
  const cities = data.cities_diff === undefined ? previous.cities : patch(previous.cities, data.cities_diff)
  const swamps = data.swamps ?? (data.swamps_diff === undefined
    ? previous.swamps : patch(previous.swamps, data.swamps_diff))
  for (const cells of [cities, swamps]) {
    check(Array.isArray(cells) && cells.every(i => index(i, size)))
  }
  check(generals.every(i => i === -1 || index(i, size)))
  const scores = readScores(data.scores, previous.view?.scores, generals, terrain, armies,
    mode === 'ffa' || mode === 'room', playerIndex)
  const teams = readTeams(data.teams, players) ?? readTeams(previous.teams, players)

  const view = {
    width, height, turn, playerIndex, armies, terrain, scores,
    cities: cities.slice(), swamps: swamps.slice(),
    generals: generals.map((p, i) => scores[i].dead ? -1 : p),
  }
  if (teams) view.teams = teams.slice()
  if (map.length === 2 + 3 * size) view.tunnelLimits = map.slice(2 + 2 * size)
  return { map, cities, swamps, teams, turn, view }
}

function legalMove(move, { map }, playerIndex) {
  if (!move) return false
  const { from, to } = move
  const [width, height] = map
  const size = width * height
  if (!index(from, size) || !index(to, size)) return false
  if (map[2 + from] < 2 || map[2 + size + from] !== playerIndex) return false
  if (map[2 + size + to] < -1) return false // mountain, obstacle or unseen
  const dx = Math.abs(from % width - to % width)
  const dy = Math.abs(Math.floor(from / width) - Math.floor(to / width))
  return dx + dy === 1
}

// One socket, one game. Unknown events (including chat) are intentionally ignored.
export function makeSession({ makeBot, send, report, mode = 'duel', recoverFullFrames = false }) {
  const flexible = mode === 'ffa' || mode === 'room'
  let players = flexible ? undefined : 2
  let bot, playerIndex, replayUrl
  let previous = { map: [], cities: [], swamps: [] }
  let ended = false
  return (event, data) => {
    if (ended) return
    if (event === 'game_start') {
      check(index(data?.playerIndex, flexible ? 16 : 2))
      // A custom lobby may include spectators. The first map establishes slots.
      if (mode !== 'room' && data.usernames !== undefined) {
        if (!flexible && data.usernames?.length !== 2) throw new Error('仅支持双人单挑')
        check(Array.isArray(data.usernames) && data.usernames.length >= 2 && data.usernames.length <= 16)
        players ??= data.usernames.length
        check(players === data.usernames.length && index(data.playerIndex, players))
      }
      const id = data.replay_id
      check(typeof id === 'string' && id.length && id !== '.' && id !== '..' && id.isWellFormed())
      const url = 'https://bot.generals.io/replays/' + encodeURIComponent(id)
      if (bot) {
        check(url === replayUrl && data.playerIndex === playerIndex)
        return
      }
      if (Array.isArray(data.swamps)) previous.swamps = data.swamps.slice()
      previous.teams = readTeams(data.teams)
      playerIndex = data.playerIndex
      replayUrl = url
      bot = makeBot()
      report({ type: 'start', playerIndex, replayUrl })
    } else if (event === 'game_update') {
      check(bot && count(data?.turn))
      if (previous.turn !== undefined) {
        if (data.turn <= previous.turn) return
        // A delta is useless without its immediate predecessor.
        if (data.turn !== previous.turn + 1) {
          // Never apply an incremental patch to an out-of-date base.
          const full = diff => Array.isArray(diff) && diff[0] === 0 && diff[1] === diff.length-2
          if (!recoverFullFrames || !full(data.map_diff) || !(full(data.cities_diff) || data.cities_diff?.length === 0 ||
            (data.cities_diff?.length === 1 && data.cities_diff[0] === 0)) ||
            (data.swamps_diff && !full(data.swamps_diff))) {
            throw new Error('对局更新缺帧，无法还原地图')
          }
        }
      }
      const frame = decode(data, previous, playerIndex, players, mode)
      previous = frame
      const { view } = frame
      players ??= view.generals.length
      const team = view.teams?.[playerIndex]
      const hasOpponent = view.scores.some(s => s.i !== playerIndex && !s.dead &&
        (team === undefined || team < 0 || view.teams[s.i] !== team))
      const active = view.terrain[view.generals[playerIndex]] === playerIndex &&
        !view.scores[playerIndex].dead && hasOpponent
      let choice = null
      if (active) {
        try { choice = bot(view) }
        catch {
          // Keep the decoded base. No stale orders or exception text on the wire.
          bot = makeBot()
          report({type:'warning', message:'策略异常，本步未出兵，下一步重新计算。', turn:view.turn})
        }
      }
      const move = legalMove(choice, frame, playerIndex) ? choice : null
      if (move) send('attack', move.from, move.to, !!move.half)
      report({ type: 'frame', view, move })
    } else if (bot && (event === 'game_won' || event === 'game_lost')) {
      ended = true
      send('leave_game')
      report({ type: 'end', winner: event === 'game_won', replayUrl })
    }
  }
}
