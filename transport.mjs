// Just the text/event subset of Socket.IO used by the official bot server.
// https://dev.generals.io/api and https://socket.io/docs/v4/engine-io-protocol/
import {makeSession} from './protocol.mjs';
import {createBot} from './strategy.mjs';
import {createLobby} from './lobby.mjs';

const endpoint = 'wss://botws.generals.io/socket.io/?EIO=4&transport=websocket';
const events = new Set(['game_start','game_update','game_lost','game_won']);

export function validate(mode, room, userId, firstName, team) {
  if (!['probe', 'duel', 'room', 'ffa'].includes(mode)) throw Error('未知模式');
  if (firstName !== undefined && (mode !== 'ffa' || firstName !== '[Bot] BEICHEN')) {
    throw Error('首次命名仅可在 FFA 中显式选择指定名称');
  }
  if (mode === 'room' && !/^[A-Za-z0-9_-]{1,64}$/.test(room ?? '')) {
    throw Error('房间名请使用 1–64 个英文字母、数字、下划线或连字符');
  }
  if (team !== undefined && (mode !== 'room' || !Number.isInteger(team) || team < 1 || team > 8)) {
    throw Error('只有自定义房可以指定队伍，队号为 1 到 8。');
  }
  if (mode !== 'probe' && !userId?.trim()) {
    throw Error('未检测到已有的 BOT_USER_ID，未连接、未排队。可运行 node app.mjs 在本地挑战机器人。');
  }
}

// Probe stops after one server heartbeat. Naming is opt-in and never retried.
export function connect({mode, room, team, requestReady, userId, firstName, report, signal, Socket = WebSocket}) {
  validate(mode, room, userId, firstName, team);
  if (team !== undefined && typeof requestReady !== 'function') {
    throw Error('指定队伍后需要在终端核对分队。');
  }
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const socket = new Socket(endpoint);
    let phase = 'opening', timeout, queue, naming, interval, allowance, lobby;
    function finish(error) {
      if (phase === 'done') return;
      clearTimeout(timeout);
      clearTimeout(queue);
      clearTimeout(naming);
      lobby?.close();
      if (error && phase === 'naming') {
        error = '未收到首次命名成功确认，已停止，未排队。请联系官方支持 support@generals.io';
      }
      signal?.removeEventListener('abort', cancel);
      phase = 'done';
      socket.close();
      if (error) reject(Error(error));
      else resolve();
    }
    function watchdog(ms) {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish('机器人服连接或心跳超时'), ms);
    }
    function send(...args) {
      if (socket.readyState === 1) socket.send('42'+JSON.stringify(args));
    }
    function cancel() {
      if (phase === 'queued') send('cancel');
      if (phase === 'playing') send('leave_game');
      finish();
    }
    function join() {
      if (phase === 'done') return;
      phase = 'queued';
      if (mode === 'room') {
        lobby = createLobby({room,team,report,send,requestReady,finish});
        send('join_private', room, userId);
      } else if (mode === 'ffa') send('play', userId);
      else send('join_1v1', userId);
      queue = setTimeout(() => {
        send('cancel');
        finish('等待开局超过 10 分钟，已发出取消排队请求');
      }, 600000);
      if (lobby) lobby.start();
      else report({type:'queued', mode, roomUrl:null});
    }
    const receive = makeSession({
      makeBot: createBot, send, mode, recoverFullFrames:true,
      report(item) {
        if (item.type === 'start') {
          clearTimeout(queue);
          lobby?.close();
          phase = 'playing';
        }
        report(item);
        if (item.type === 'end') finish();
      },
    });
    function onPacket(text) {
      if (typeof text !== 'string' || text.length > 2_000_000) throw Error();
      if (phase === 'opening' && text.startsWith('0')) {
        const info = JSON.parse(text.slice(1));
        interval = info.pingInterval;
        allowance = info.pingTimeout;
        if (![interval, allowance].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 120000)) throw Error();
        phase = 'handshake';
        socket.send('40');
        watchdog(interval + allowance + 2000);
      } else if (phase === 'handshake' && text.startsWith('40')) {
        const ack = JSON.parse(text.slice(2));
        if (typeof ack?.sid !== 'string' || !ack.sid.trim()) throw Error();
        report({type:'connected', interval, allowance});
        if (phase === 'done') return;
        if (mode === 'probe') { phase = 'probe'; return; }
        if (firstName === undefined) return join();
        // https://dev.generals.io/api#set_username — success is the empty string.
        phase = 'naming';
        naming = setTimeout(() => finish('首次命名超时'), 15000);
        send('set_username', userId, firstName);
        report({type:'naming'});
      } else if (text === '2' && interval) {
        socket.send('3');
        watchdog(interval + allowance + 2000);
        if (phase === 'probe') {
          report({type:'heartbeat'});
          finish();
        }
      } else if (text === '1' || text.startsWith('41') || text.startsWith('44')) {
        finish('机器人服拒绝或关闭了连接');
      } else if (text.startsWith('42') && ['naming','queued','playing'].includes(phase)) {
        const packet = JSON.parse(text.slice(2));
        if (!Array.isArray(packet)) throw Error();
        const [name, data] = packet;
        if (phase === 'queued' && lobby?.handle(name,data)) return;
        if (firstName !== undefined && name === 'error_set_username') {
          if (packet.length !== 2 || data !== '') return finish('首次命名未确认');
          if (phase !== 'naming') return;
          clearTimeout(naming);
          report({type:'named'});
          join();
        } else if (phase === 'naming' && events.has(name)) finish('命名确认前收到对局事件');
        else if (phase === 'playing' && name === 'game_update') {
          try { receive(name, data); }
          catch (error) {
            // In-game decode failures must not forfeit the match. Keep the
            // heartbeat and accept only safe deltas or an independent full map.
            const turn = Number.isSafeInteger(data?.turn) ? data.turn : null;
            const message = error.message === '对局更新缺帧，无法还原地图'
              ? '地图更新缺帧，暂停出兵，等待完整地图。'
              : '本步数据异常，已跳过并保持连接。';
            const length = key => Array.isArray(data?.[key]) ? data[key].length : null;
            report({type:'warning', turn, message, mapDelta:length('map_diff'),
              citiesDelta:length('cities_diff'), generals:length('generals'), scores:length('scores')});
          }
        }
        else if (events.has(name)) receive(name, data);
        else if (typeof name === 'string' && /^(error|queue_error|connect_error|join_error)/.test(name)) {
          finish('服务器返回错误，请检查已有机器人身份、房间与队列状态');
        }
      }
    }
    socket.onmessage = ({data}) => {
      if (phase === 'done') return;
      // Do not log arbitrary packets, raw parse errors, or identity fields.
      try { onPacket(data); }
      catch {
        finish(phase === 'queued' && lobby ? '房间回包格式异常，已停止，未自动重试。'
          : '无法处理对局帧，已停止。请检查对局模式、人数及地图更新是否连续。');
      }
    };
    socket.onerror = () => finish('无法连接官方机器人服，请检查网络与服务状态');
    socket.onclose = () => finish('机器人服连接意外中断，未自动重连');
    watchdog(15000);
    signal?.addEventListener('abort', cancel, {once:true});
    if (signal?.aborted) cancel();
  });
}
