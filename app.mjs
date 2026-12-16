import {createServer} from 'node:http';
import {openSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {ReadStream} from 'node:tty';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';
import {connect,validate} from './transport.mjs';

const {values: flags} = parseArgs({options:{
  port:{type:'string',default:'5178'}, probe:{type:'boolean'}, duel:{type:'boolean'},
  first:{type:'boolean'},ffa:{type:'boolean'},pipe:{type:'boolean'},room:{type:'string'},team:{type:'string'}, help:{type:'boolean'},
}});
if (flags.help) {
  console.log(`node app.mjs             本机观战和挑战
node app.mjs --probe     仅握手和心跳
node app.mjs --room NAME 现有机器人身份加入自定义房
./FFA.command            在本机隐藏输入，参加一场官方 FFA
./1v1.command            本机隐藏输入，使用已有身份排一局官方 1v1
./mvpf.command           自定义房 mvpf，偏好 Team 2，输入 ready 后准备
--port 5178              本地面板端口，0 表示自动选择`);
  process.exit(0);
}
if (flags.first && (!flags.ffa || !flags.pipe)) {
  console.error('首次命名只接受由本人启动的 FFA.command --first'); process.exit(1);
}
const firstName = flags.first ? '[Bot] BEICHEN' : undefined;
const modes = [flags.probe, flags.duel, flags.ffa, flags.room !== undefined].filter(Boolean).length;
const mode = flags.ffa ? 'ffa' : flags.probe ? 'probe' : flags.duel ? 'duel' : flags.room !== undefined ? 'room' : 'local';
const team = flags.team === undefined ? undefined : Number(flags.team);
if (team !== undefined && (!flags.pipe || mode !== 'room' || !/^[1-8]$/.test(flags.team))) {
  console.error('指定队伍请使用自定义房隐藏输入入口，队号为 1 到 8。'); process.exit(1);
}
async function pipedInput() {
  if (process.stdin.isTTY) throw Error('仅支持管道输入，请使用对应的 .command 文件');
  let id = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) {
    id += part;
    if (id.length > 1024 || /[\s\x00-\x1f]/u.test(id)) throw Error('输入格式错误，未入队');
  }
  return id;
}
let userId;
if (flags.pipe && ['ffa','duel','room'].includes(mode)) {
  try { userId = await pipedInput(); }
  catch { console.error('隐藏输入无效，请重新启动对应的 .command 文件'); process.exit(1); }
  if (!userId) { console.error('未输入，已取消，未连接游戏服务器。'); process.exit(1); }
} else if (['ffa','duel','room'].includes(mode)) userId = process.env.BOT_USER_ID;
const port = Number(flags.port);
if (modes > 1 || !/^\d+$/.test(flags.port) || port > 65535) {
  console.error('参数有误。请运行 node app.mjs --help');
  process.exit(1);
}
try { if (mode !== 'local') validate(mode,flags.room,userId,firstName,team); }
catch (error) { console.error(error.message); process.exit(1); }

const controller = new AbortController();
let terminal, confirmation;
if (team !== undefined) {
  try { terminal = new ReadStream(openSync('/dev/tty','r')); }
  catch { console.error('需要本机交互式终端来确认分队，未连接。'); process.exit(1); }
}
function closeConfirmation() {
  confirmation?.close();
  terminal?.destroy();
}
function requestReady(confirm) {
  console.log('请在 Chrome 查看实际分队。输入 ready 并回车让北辰准备，若房间重置准备可再次输入。');
  confirmation = createInterface({input:terminal, terminal:false});
  confirmation.on('line', line => {
    if (line !== 'ready') { console.log('未发送新请求。准备时输入 ready 并回车。'); return; }
    confirm();
  });
}
const clients = new Set();
let recent = {type: mode === 'local' ? 'local' : 'connecting',mode}, lastFrame;
function report(item) {
  item = {...item, mode};
  if (item.type === 'frame') {
    if (!lastFrame) console.log('首帧已解析，地图', item.view.width, '×', item.view.height,
      item.view.tunnelLimits ? '三层' : '两层');
    lastFrame = item;
    if (recent.type === 'warning') recent = {type:'start',mode};
  }
  else recent = item;
  if (item.type === 'warning') console.warn('对局更新',item.turn,item.message,
    '地图增量长度',item.mapDelta,'城市增量长度',item.citiesDelta,'主将数',item.generals,'计分项',item.scores);
  if (item.type === 'connected') console.log('官方机器人服 Socket.IO 已连接，心跳间隔',item.interval,'ms');
  if (item.type === 'heartbeat') console.log('收到服务器心跳并已回复，未发送身份或加入队列。');
  if (item.type === 'naming') console.log('已请求首次命名，等待官方确认。');
  if (item.type === 'named') console.log('官方已确认首次命名。');
  if (item.type === 'lobby') console.log(item.message);
  if (item.type === 'queued') console.log('已发送入队请求，等待开局',mode === 'ffa' ? 'FFA' : '1v1');
  if (item.type === 'start') {
    closeConfirmation();
    console.log('对局开始，赛后回放',item.replayUrl);
  }
  if (item.type === 'end') console.log(item.winner ? '机器人胜' : '机器人负',item.replayUrl);
  for (const client of clients) {
    if (client.writableLength > 1_000_000) client.destroy();
    else client.write('data: '+JSON.stringify(item)+'\n\n');
  }
}

const files = new Set(['index.html','panel.css','panel.mjs','decision.mjs','arena.mjs','strategy.mjs','challenger.mjs']);
const server = createServer(async (req,res) => {
  const origin = 'http://127.0.0.1:'+server.address().port;
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  if (req.method !== 'GET' || 'http://'+req.headers.host !== origin ||
      (req.headers.origin && req.headers.origin !== origin)) {
    res.writeHead(403); res.end(); return;
  }
  if (req.url === '/events') {
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'});
    const push = payload => res.write('data: '+JSON.stringify(payload)+'\n\n');
    if (lastFrame && recent.type !== 'start') push(lastFrame);
    push(recent);
    if (lastFrame && recent.type === 'start') push(lastFrame);
    clients.add(res);
    res.on('close',()=>clients.delete(res));
    return;
  }
  const name = req.url === '/' ? 'index.html' : req.url.slice(1);
  if (!files.has(name)) {res.writeHead(404); res.end(); return;}
  try {
    const content = await readFile(new URL(name, import.meta.url));
    const mime = name.endsWith('mjs') ? 'text/javascript' : name.endsWith('css') ? 'text/css' : 'text/html';
    res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'}); res.end(content);
  } catch {res.writeHead(500); res.end();}
});

if (mode !== 'probe') {
  server.once('error',error=>{
    console.error(error.code === 'EADDRINUSE' ? '端口已占用。请加 --port 0 自动选择。' : '本地服务无法启动');
    process.exit(1);
  });
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  console.log('对战台 http://127.0.0.1:'+server.address().port+'/  ·  Ctrl+C 退出');
}
function stop() {
  closeConfirmation();
  controller.abort();
  for (const client of clients) client.end();
  server.close();
}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
if (mode !== 'local') {
  try { await connect({mode, firstName, room:flags.room, team, requestReady, userId, report, signal:controller.signal}); }
  catch (error) {
    console.error(error.message);
    report({type:'error', message:error.message});
    process.exitCode = 1;
  }
  finally { closeConfirmation(); }
}
