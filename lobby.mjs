// Outbound events: https://dev.generals.io/api#join_private and #set_custom_team.
// Incoming roster fields follow the public v31.4.6 web client, not a guaranteed
// Bot API acknowledgement. Never forward a raw packet or a server error string.
const errors = new Map([
  ['error_user_id', '服务器提示账号已在使用，请检查北辰是否另有连接。'],
  ['error_join_queue', '服务器拒绝加入房间，具体原因未确认。'],
  ['error_queue_full', '服务器提示房间已满。'],
  ['error_kicked', '服务器提示已被移出房间。'],
  ['error_banned', '服务器提示账号受到限制，请按官方提示处理。'],
  ['gio_error', '服务器报告客户端或账号错误，请在官方页面核查。'],
  ['queue_left', '服务器通知已离开房间。'],
  ['removed_from_queue', '服务器通知已移出队列。'],
  ['server_down', '服务器即将停服，请查看官方公告。'],
]);
const info = new Map([
  ['queue_waiting','服务器通知正在等待，尚不能据此确认入房。'],
  ['queue_waiting_over','等待状态结束，继续核对名单。'],
  ['queue_chat_history','收到聊天历史事件，尚未核实房间名单。'],
  ['warn_popup','服务器发出了提示，请在官方页面核查。'],
  ['server_restart','服务器发布了重启通知。'],
]);
// v31.4.6 separates spectators from players when the game starts.
// Lobby indices include spectators. Never use them as game player indices.
const TEAM_SPECTATOR = 17;
const INDEX_SPECTATOR = -100;

export function createLobby({room, team, report, send, requestReady, finish}) {
  let closed = false, joined = false, participant = false, requestedTeam = false;
  let ready = false, acknowledged = false, prompted = false;
  let last = '', timer, lastEvidence = '未收到 queue_update';
  let index, teams;
  function status(message) {
    if (message === last || closed) return;
    last = message;
    report({type:'lobby', message});
  }
  function deadline() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (closed) return;
      send('cancel');
      finish('20 秒内未确认入房。' + lastEvidence + '。已请求取消，没有自动重试。');
    }, 20000);
  }
  function roster(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    if ([data.id, data.queue_id].some(id => id != null && id !== room)) {
      return finish('queue_update 返回的房间不符，已停止。');
    }
    // Match the web client's partial updates. Only our index and the team
    // numbers are useful here. numPlayers and the roster can include spectators.
    if ('lobbyIndex' in data) {
      index = Number.isSafeInteger(data.lobbyIndex) ? data.lobbyIndex : undefined;
    } else if (Array.isArray(data.usernames)) {
      const mine = data.usernames.indexOf('[Bot] BEICHEN');
      if (mine >= 0) index = mine;
    }
    if ('teams' in data) {
      teams = Array.isArray(data.teams) ? data.teams.map(n => Number.isInteger(n) && n > 0 && n <= TEAM_SPECTATOR ? n : null) : undefined;
    }
    if (!joined) {
      const hasRoom = data.id === room || data.queue_id === room;
      if (!(index >= 0 || index === INDEX_SPECTATOR || hasRoom)) {
        lastEvidence = '收到 queue_update，正在等待入房信息';
        status(lastEvidence + '。');
        return;
      }
      joined = true;
      clearTimeout(timer);
    }
    const mine = teams?.[index];
    const watching = mine === TEAM_SPECTATOR || index === INDEX_SPECTATOR;
    if (watching) {
      participant = ready = acknowledged = false;
      status('北辰当前是观众，保持连接，不投准备票。');
      return;
    }
    participant = true;
    // A preference is a one-shot request, never a prerequisite to voting.
    if (!requestedTeam && team !== undefined && mine != null && !ready) {
      requestedTeam = true;
      if (mine !== team) {
        send('set_custom_team',room,team);
        status('已请求 Team '+team+'，实际分队以官方房间为准。');
      }
    }
    const vote = typeof data.isForcing === 'boolean' ? data.isForcing :
      Array.isArray(data.numForce) && index >= 0 ? data.numForce.includes(index) : undefined;
    if (vote === true) {
      ready = acknowledged = true;
      status('服务器已确认北辰准备，等待房间开局。');
      return;
    }
    if (acknowledged && vote === false) {
      acknowledged = ready = false;
      status('服务器已重置准备，未自动重投。');
    }
    if (ready) return;
    const count = teams && !teams.includes(null)
      ? ' · '+teams.filter(n=>n!==TEAM_SPECTATOR).length+' 人参赛 · '+teams.filter(n=>n===TEAM_SPECTATOR).length+' 人观战' : '';
    status('queue_update 已确认入房'+(mine ? ' · 北辰 Team '+mine : '')+count+'。');
    if (!prompted) {
      prompted = true;
      if (team === undefined) confirm();
      else requestReady(confirm);
    }
  }
  function confirm() {
    if (closed || !participant || ready) return;
    ready = true;
    send('set_force_start',room,true);
    status('已发出准备请求，请核对 Chrome 中北辰的准备标记。');
  }
  return {
    start() {
      status('已发送 join_private，等待服务器确认入房。');
      deadline();
    },
    handle(name,data) {
      if (closed) return false;
      if (errors.has(name)) finish(name+' · '+errors.get(name));
      else if (name === 'queue_update') roster(data);
      else if (name === 'pre_game_start') {
        clearTimeout(timer);
        status('服务器已通知即将开局，等待 game_start。');
        closed = true;
      } else if (info.has(name)) {
        if (!joined) {
          if (lastEvidence === '未收到 queue_update') lastEvidence = '收到 '+name+'，未收到 queue_update';
          status(name+' · '+info.get(name));
        }
      } else return false;
      return true;
    },
    close() { closed = true; clearTimeout(timer); },
  };
}
