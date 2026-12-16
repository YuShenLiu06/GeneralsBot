import test from 'node:test';
import assert from 'node:assert/strict';
import {connect} from '../transport.mjs';

// Non-string test double, impossible to use as an actual ID. No process.env.
const marker = Object.freeze({opaqueTestObject:true, trim() { return this; }});
const event = (...args) => '42' + JSON.stringify(args);
const opening = '0' + JSON.stringify({sid:'fake-session',pingInterval:25000,pingTimeout:20000});
const accepted = '40' + JSON.stringify({sid:'fake-socket'});
const start = event('game_start', {
  playerIndex:0, replay_id:'duel/fixture', usernames:['private-name','other'], chat_room:marker,
});
const update = event('game_update', {
  turn:72, map_diff:[0,6,2,1,12,1,0,1], cities_diff:[], generals:[0,1],
  scores:[{i:1,tiles:1,total:1},{i:0,tiles:1,total:12,private:marker}],
});

function client(t, mode, room, firstName, team) {
  const sent = [], reports = [], controller = new AbortController();
  let socket;
  class FakeSocket {
    constructor(url) {
      assert.equal(url,'wss://botws.generals.io/socket.io/?EIO=4&transport=websocket');
      assert.equal(socket,undefined);
      this.readyState = 1;
      socket = this;
    }
    send(packet) {
      assert.equal(this.readyState,1);
      sent.push(packet);
    }
    close() {
      this.readyState = 3;
      this.onclose();
    }
  }
  let confirm;
  const done = connect({mode,room,firstName,team,requestReady:fn=>{confirm=fn;},userId:marker,Socket:FakeSocket,
    signal:controller.signal,report:item => reports.push(item)});
  function receive(data) { socket.onmessage({data}); }
  function handshake() {
    receive(opening);
    assert.deepEqual(sent,['40']);
    receive(accepted);
  }
  t.after(() => {
    controller.abort();
    assert.doesNotMatch(JSON.stringify(reports), /opaqueTestObject|private-name|fake-session|fake-socket/);
  });
  return {sent,reports,done,socket,receive,handshake,canReady:()=>!!confirm,ready:()=>confirm?.(),cancel:() => controller.abort()};
}

test('validation blocks missing identity, unsupported modes and bad rooms before creating a socket', () => {
  let attempts = 0;
  class ForbiddenSocket { constructor() { attempts++; } }
  for (const [mode,room,userId] of [
    ['duel'], ['ffa'], ['duel',undefined,'   '], ['room','abc'], ['other',undefined,marker],
    ['room','a/b',marker], ['room','',marker], ['room','a'.repeat(65),marker],
  ]) {
    assert.throws(() => connect({mode,room,userId,Socket:ForbiddenSocket}));
  }
  assert.equal(attempts,0);
});

const chosenName = '[Bot] BEICHEN';
const namingPacket = event('set_username',marker,chosenName);
const nameAck = event('error_set_username','');

test('naming requires explicit FFA selection and the exact permitted display name', () => {
  let attempts = 0;
  class ForbiddenSocket { constructor() { attempts++; } }
  for (const [mode,firstName] of [
    ['room',chosenName], ['duel',chosenName], ['probe',chosenName], ['ffa',null],
    ['ffa',true], ['ffa',''], ['ffa',chosenName+' '], ['ffa','other'],
  ]) {
    assert.throws(() => connect({mode,room:'x',userId:marker,firstName,Socket:ForbiddenSocket}));
  }
  assert.equal(attempts,0);
});

test('explicit naming waits for the empty-string acknowledgement before a single play request', async t => {
  const c = client(t,'ffa',undefined,chosenName);
  c.receive(nameAck);
  c.handshake();
  c.receive(accepted);
  c.receive(event('chat_message',marker));
  c.receive('2');
  assert.deepEqual(c.sent,['40',namingPacket,'3']);
  assert.deepEqual(c.reports.map(r=>r.type),['connected','naming']);
  c.receive(nameAck);
  c.receive(nameAck);
  assert.deepEqual(c.sent,['40',namingPacket,'3',event('play',marker)]);
  assert.deepEqual(c.reports.map(r=>r.type),['connected','naming','named','queued']);
  c.cancel();
  await c.done;
  assert.equal(c.sent.at(-1),event('cancel'));
});

test('naming never retries or queues on refusals, malformed responses, errors, timeout or abort', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const fail of [
    ...[false,0,null,{},[],' ','private-name',marker].map(v=> c=>c.receive(event('error_set_username',v))),
    c=>c.receive(event('error_set_username')), c=>c.receive(event('error_set_username','',marker)),
    c=>c.receive('42["private-name"'), c=>c.receive(event('error',marker)),
    c=>c.receive('44{"message":"private-name"}'), c=>c.receive(start),
    c=>c.socket.onerror({message:'private-name'}), c=>c.socket.onclose(),
    ()=>t.mock.timers.tick(15001),
  ]) {
    const c = client(t,'ffa',undefined,chosenName);
    c.handshake();
    fail(c);
    c.receive(nameAck);
    await assert.rejects(c.done,error=>{
      assert.match(error.message,/support@generals\.io/);
      assert.doesNotMatch(error.message,/private-name|opaqueTestObject/);
      return true;
    });
    assert.deepEqual(c.sent,['40',namingPacket]);
    assert.deepEqual(c.reports.map(r=>r.type),['connected','naming']);
  }
  const c = client(t,'ffa',undefined,chosenName);
  c.handshake();
  c.cancel();
  c.receive(nameAck);
  await c.done;
  assert.deepEqual(c.sent,['40',namingPacket]);
});

test('a signal already aborted prevents socket creation', async () => {
  let attempts = 0;
  class ForbiddenSocket { constructor() { attempts++; } }
  await connect({mode:'duel',userId:marker,signal:AbortSignal.abort(),Socket:ForbiddenSocket});
  assert.equal(attempts,0);
});

test('only a valid Socket.IO connect acknowledgement permits queuing', async t => {
  for (const ack of ['40','40{','40{}','40{"sid":""}','40{"sid":" "}','40{"sid":1}','40null']) {
    const c = client(t,'duel');
    c.receive(opening);
    c.receive(ack);
    assert.deepEqual(c.sent,['40']);
    assert.deepEqual(c.reports,[]);
    await assert.rejects(c.done);
  }
});

test('probe answers the first heartbeat, never identifies or joins, then closes', async t => {
  const c = client(t,'probe');
  c.handshake();
  c.receive(start);
  c.receive('2');
  await c.done;
  assert.deepEqual(c.sent,['40','3']);
  assert.deepEqual(c.reports,[{type:'connected',interval:25000,allowance:20000},{type:'heartbeat'}]);
  assert.equal(c.socket.readyState,3);
});

test('invalid Engine.IO handshake and cancellation before acceptance send no identity', async t => {
  for (const packet of ['0{', '0{"pingInterval":0,"pingTimeout":1}', '0{"pingTimeout":-1}']) {
    const c = client(t,'duel');
    c.receive(packet);
    await assert.rejects(c.done);
    assert.deepEqual(c.sent,[]);
  }
  const c = client(t,'duel');
  c.receive(opening);
  c.cancel();
  c.receive(accepted);
  await c.done;
  assert.deepEqual(c.sent,['40']);
  assert.deepEqual(c.reports,[]);
});

test('duel handles one game through the real strategy, ignores chat, and never requeues', async t => {
  const c = client(t,'duel');
  c.handshake();
  c.receive(accepted);
  c.receive('2');
  c.receive(event('chat_message',marker));
  c.receive(start);
  c.receive(update);
  c.receive(update);
  c.receive(event('game_won',marker));
  c.receive(event('game_lost'));
  c.receive(start);
  await c.done;
  assert.deepEqual(c.sent,['40',event('join_1v1',marker),'3',event('attack',0,1,false),event('leave_game')]);
  assert.deepEqual(c.reports.map(r=>r.type),['connected','queued','start','frame','end']);
  assert.deepEqual(c.reports.at(-1),{
    type:'end',winner:true,replayUrl:'https://bot.generals.io/replays/duel%2Ffixture',
  });
});

test('FFA queues via play and handles a third player elimination without leaving', async t => {
  const c = client(t,'ffa');
  c.handshake();
  c.receive(event('game_start',{
    playerIndex:0,replay_id:'ffa',usernames:['private-name','x','y'],
  }));
  c.receive(event('game_update',{
    turn:72,map_diff:[0,8,3,1,12,1,1,0,1,1],cities_diff:[],generals:[0,1,-1],
    scores:[{i:2,dead:true},{i:1,tiles:2,total:2},{i:0,tiles:1,total:12}],
  }));
  assert.deepEqual(c.sent,['40',event('play',marker),event('attack',0,1,false)]);
  assert.equal(c.reports.at(-1).view.scores[2].dead,true);
  c.receive(event('game_won'));
  await c.done;
  assert.equal(c.sent.at(-1),event('leave_game'));
});

test('room argument order and abort in waiting vs playing phases', async t => {
  const room = 'Demo_3-A';
  for (const playing of [false,true]) {
    const c = client(t,'room',room);
    c.handshake();
    assert.deepEqual(c.sent,['40',event('join_private',room,marker)]);
    c.receive(event('queue_update',{id:room,usernames:['other','private-name'],lobbyIndex:1,teams:[1,2]}));
    if (playing) c.receive(start);
    c.cancel();
    await c.done;
    assert.deepEqual(c.sent,['40',event('join_private',room,marker),
      event('set_force_start',room,true),event(playing ? 'leave_game' : 'cancel')]);
    assert.equal(c.reports[1].type,'lobby');
    assert.equal(c.socket.readyState,3);
  }
});

const lobbyUpdate = (changes={}) => event('queue_update', {
  id:'mvpf', lobbyIndex:1, usernames:['SkydiveBot2026','[Bot] BEICHEN'], numPlayers:2,
  teams:[1,2], numForce:[], private:marker, ...changes,
});
const joinRoom=['40',event('join_private','mvpf',marker)];

test('mvpf selects Team 2 and waits for manual readiness before playing one game as player 2', async t => {
  const c = client(t,'room','mvpf',undefined,2);
  c.handshake();
  const request=['40',event('join_private','mvpf',marker),event('set_custom_team','mvpf',2)];
  assert.deepEqual(c.sent,joinRoom);
  assert.equal(c.canReady(),false);
  c.receive(lobbyUpdate({teams:[1,1]}));
  c.receive(lobbyUpdate({teams:[1,1]}));
  assert.deepEqual(c.sent,request);
  assert.equal(c.canReady(),true);
  c.receive(event('queue_update',{teams:[1,2]}));
  assert.equal(c.canReady(),true);
  assert.match(c.reports.at(-1).message,/已确认入房.*Team 2/);
  c.receive('2');
  c.ready(); c.ready();
  assert.deepEqual(c.sent,[...request,'3',event('set_force_start','mvpf',true)]);
  assert.match(c.reports.at(-1).message,/已发出准备请求/);
  c.receive(event('queue_update',{numForce:[1]}));
  assert.match(c.reports.at(-1).message,/已确认北辰准备/);
  c.receive(event('game_start',{playerIndex:1, replay_id:'offline', usernames:['other','private-name']}));
  c.receive(event('game_update',{turn:42,map_diff:[0,8,2,1,1,12,0,1,0,0],cities_diff:[0],generals:[0,1],
    scores:[{i:1,tiles:1,total:12},{i:0,tiles:1,total:1}]}));
  assert.equal(c.reports.at(-1).view.playerIndex,1);
  c.receive(event('game_won'));
  await c.done;
  assert.deepEqual(c.sent,[...request,'3',event('set_force_start','mvpf',true),
    event('attack',1,0,false),event('leave_game')]);
});

test('private lobby cancellation or early start suppresses a late confirmation', async t => {
  for (const playing of [false,true]) {
    const c=client(t,'room','mvpf',undefined,2);
    c.handshake();
    c.receive(lobbyUpdate());
    assert.equal(c.canReady(),true);
    assert.deepEqual(c.sent,joinRoom);
    if (playing) { c.receive(start); c.ready(); }
    c.cancel(); c.ready();
    await c.done;
    assert.deepEqual(c.sent,[...joinRoom,event(playing?'leave_game':'cancel')]);
  }
});

test('invalid team or missing readiness handler cannot create a connection', () => {
  let sockets=0;
  class ForbiddenSocket { constructor(){sockets++;} }
  for(const [mode,team,requestReady] of [['duel',2,()=>{}],['room',0,()=>{}],['room',9,()=>{}],
      ['room',1.5,()=>{}],['room',2,undefined]]) {
    assert.throws(()=>connect({mode,room:'mvpf',team,requestReady,userId:marker,Socket:ForbiddenSocket}));
  }
  assert.equal(sockets,0);
});

test('failure closes without exposing packet contents, retrying, or sending moves', async t => {
  for (const fail of [
    c => c.receive('44{"message":"private-name"}'),
    c => c.receive(event('queue_error',marker)),
    c => c.receive('42["private-name",'),
    c => c.receive(update), // update before start
    c => c.socket.onerror({message:'private-name'}),
    c => c.socket.onclose({reason:'private-name'}),
  ]) {
    const c = client(t,'duel');
    c.handshake();
    fail(c);
    await assert.rejects(c.done, error => {
      assert.doesNotMatch(error.message,/opaqueTestObject|private-name|fake-session|fake-socket/);
      return true;
    });
    assert.deepEqual(c.sent,['40',event('join_1v1',marker)]);
    assert.equal(c.socket.readyState,3);
  }
});

test('watchdog resets on ping; idle connection and long queue are bounded', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const idle = client(t,'probe');
  idle.handshake();
  t.mock.timers.tick(50000);
  await assert.rejects(idle.done,/超时/);
  const c = client(t,'duel');
  c.handshake();
  for (let i=0;i<30;i++) {
    t.mock.timers.tick(20000);
    if (i<29) c.receive('2');
  }
  await assert.rejects(c.done,/取消排队/);
  assert.equal(c.sent.at(-1),event('cancel'));
  assert.equal(c.sent.filter(s=>s==='3').length,29);
});

test('v31 duel decodes tunnel layer, follows deltas, survives bad update and resumes on a fresh snapshot', async t => {
  const c = client(t,'duel');
  c.handshake();
  c.receive(event('game_start',{playerIndex:0, replay_id:'offline',swamps:[3]}));
  const map = [4,1, 12,1,0,0, 0,1,-5,-6, 0,0,-1,8];
  const first = {turn:72,map_diff:[0,map.length,...map],cities_diff:[0,0],generals:[0,1],
    scores:[{i:1,total:1,tiles:1},{i:0,total:12,tiles:1}]};
  c.receive(event('game_update',first));
  assert.deepEqual(c.reports.at(-1).view.tunnelLimits,[0,0,-1,8]);
  assert.deepEqual(c.reports.at(-1).view.terrain,[0,1,-2,-2]);
  assert.deepEqual(c.reports.at(-1).view.swamps,[3]);
  assert.equal(c.sent.at(-1),event('attack',0,1,false));
  c.receive(event('game_update',{...first,turn:73,map_diff:[2,1,13,10,1,7]}));
  assert.deepEqual(c.reports.at(-1).view.tunnelLimits,[0,0,-1,7]);
  assert.equal(c.reports.at(-1).view.armies[0],13);
  const before = c.sent.length;
  c.receive(event('game_update',{...first,turn:74,map_diff:[999,'private-name']}));
  assert.equal(c.reports.at(-1).type,'warning');
  c.receive(event('game_update',{...first,turn:75,map_diff:[14]}));
  assert.equal(c.reports.at(-1).type,'warning');
  assert.equal(c.sent.length,before);
  assert.equal(c.socket.readyState,1);
  c.receive('2');
  assert.equal(c.sent.at(-1),'3');
  c.receive(event('game_update',{...first,turn:76}));
  assert.equal(c.sent.at(-1),event('attack',0,1,false));
  assert.equal(c.reports.at(-1).view.turn,76);
  c.receive(event('game_won'));
  await c.done;
  assert.equal(c.sent.filter(x=>x===event('leave_game')).length,1);
});

test('v31 opening through the first expansion uses 1202 map entries on a 20x20 board', async t => {
  const c=client(t,'duel');
  c.handshake(); c.receive(start);
  const n=400, tiles=Array(n).fill(-3), army=Array(n).fill(0), limits=Array(n).fill(0);
  for(const i of [11,13,32]) tiles[i]=-1;
  tiles[12]=0; army[12]=1;
  const map=[20,20,...army,...tiles,...limits];
  for(let turn=1;turn<=20;turn++){
    const total=1+Math.floor(turn/2);
    const map_diff=turn===1?[0,map.length,...map]:turn%2?[map.length]:[14,1,total,map.length-15];
    c.receive(event('game_update',{turn,map_diff,cities_diff:[0],generals:[12,-1],
      scores:[{i:0,total,tiles:1},{i:1,total:1,tiles:1}]}));
    assert.equal(c.reports.at(-1).type,'frame');
    assert.equal(c.reports.at(-1).view.armies[12],total);
  }
  assert.equal(c.reports.at(-1).move.from,12);
  assert.ok(c.sent.at(-1).startsWith('42["attack",12,'));
  c.receive(event('game_lost'));
  await c.done;
});

test('only a room update can allow readiness, no arbitrary chat or malformed packet', async t => {
  for (const packet of [event('queue_update',{}),event('queue_update',null),
    event('queue_chat_history',marker),event('private-name',marker)]) {
    const c = client(t,'room','mvpf',undefined,2);
    c.handshake(); c.receive(packet);
    assert.equal(c.canReady(),false);
    assert.deepEqual(c.sent,joinRoom);
    c.cancel(); await c.done;
  }
});

test('custom rooms do not require an opponent name, exact count, team layout or complete roster', async t=>{
  for(const data of [
    {id:'mvpf',lobbyIndex:0,teams:[2]},
    {id:'mvpf',lobbyIndex:1,teams:[2,2],usernames:['other','[Bot] BEICHEN']},
    {id:'mvpf',lobbyIndex:0,teams:[9,3,1,11],numPlayers:4},
    {id:'mvpf',lobbyIndex:0,teams:[1,1,1,2],usernames:['','','','']},
    {id:'mvpf',lobbyIndex:1,teams:[1,2,17],numPlayers:3},
    {queue_id:'mvpf',lobbyIndex:1,numPlayers:2},
    {lobbyIndex:0,teams:[2,16,17,17,17]},
    {id:'mvpf',teams:[4,2],usernames:['private-name','[Bot] BEICHEN']},
    {id:'mvpf',lobbyIndex:15,teams:Array(16).fill(4),numPlayers:16},
  ]){
    const c=client(t,'room','mvpf',undefined,2);
    c.handshake(); c.receive(event('queue_update',data));
    assert.equal(c.canReady(),true);
    assert.equal(c.sent.some(s=>s.includes('force_start')),false);
    c.ready(); c.ready();
    assert.equal(c.sent.filter(s=>s.includes('force_start')).length,1);
    assert.equal(c.sent.at(-1),event('set_force_start','mvpf',true));
    c.cancel(); await c.done;
  }
});

test('spectators can precede or follow players and do not alter game player indices',async t=>{
  for(const numPlayers of [2,3]){
    const c=client(t,'room','mvpf',undefined,2);
    c.handshake();
    c.receive(lobbyUpdate({lobbyIndex:2, teams:[17,1,2],numPlayers,
      usernames:['SkydiveBot2026','GOD','[Bot] BEICHEN']}));
    assert.equal(c.canReady(),true);
    assert.match(c.reports.at(-1).message,/2 人参赛 · 1 人观战/);
    c.receive(lobbyUpdate({lobbyIndex:1, teams:[1,2,17],numPlayers,
      usernames:['GOD','[Bot] BEICHEN','SkydiveBot2026']}));
    c.ready();
    c.receive(event('queue_update',{numForce:[1]}));
    assert.match(c.reports.at(-1).message,/已确认北辰准备/);
    c.receive(event('game_start',{playerIndex:0,replay_id:'offline',teams:[2,1]}));
    c.receive(update);
    assert.equal(c.reports.at(-1).view.scores.length,2);
    assert.deepEqual(c.sent,[...joinRoom,event('set_force_start','mvpf',true),event('attack',0,1,false)]);
    assert.doesNotMatch(JSON.stringify(c.reports),/GOD|SkydiveBot2026|BEICHEN/);
    c.receive(event('game_won')); await c.done;
  }
});

test('a spectator bot never votes and can switch back to a playing seat without leaving', async t=>{
  const c=client(t,'room','mvpf',undefined,2);
  c.handshake(); c.receive(lobbyUpdate({teams:[1,17]}));
  assert.equal(c.canReady(),false);
  c.receive(lobbyUpdate()); c.receive(lobbyUpdate({teams:[1,17]}));
  c.ready(); assert.deepEqual(c.sent,joinRoom);
  c.receive(lobbyUpdate()); c.ready();
  assert.equal(c.sent.at(-1),event('set_force_start','mvpf',true));
  c.cancel(); await c.done;
});

test('correct bot seat at index zero and partial lobby updates can confirm without selecting again', async t => {
  const c=client(t,'room','mvpf',undefined,2);
  c.handshake();
  c.receive(event('queue_waiting')); c.receive(event('queue_waiting_over'));
  c.receive(lobbyUpdate({usernames:['[Bot] BEICHEN','SkydiveBot2026'],lobbyIndex:0,teams:undefined}));
  assert.equal(c.canReady(),true);
  c.receive(event('queue_update',{teams:[2,1]}));
  assert.equal(c.canReady(),true);
  assert.deepEqual(c.sent,joinRoom);
  c.ready();
  c.receive(event('queue_update',{isForcing:true}));
  assert.match(c.reports.at(-1).message,/服务器已确认北辰准备/);
  assert.doesNotMatch(JSON.stringify(c.reports),/mvpf|BEICHEN|SkydiveBot2026/);
  c.cancel(); await c.done;
});

test('team changes keep the lobby open, and only a manual vote follows a reset',async t=>{
  const c=client(t,'room','mvpf',undefined,2);
  c.handshake(); c.receive(lobbyUpdate()); c.ready();
  c.receive(event('queue_update',{isForcing:true}));
  c.receive(event('queue_update',{teams:[3,3],isForcing:false}));
  assert.deepEqual(c.sent,[...joinRoom,event('set_force_start','mvpf',true)]);
  c.ready();
  assert.equal(c.sent.filter(s=>s.includes('force_start')).length,2);
  c.receive(event('queue_update',{isForcing:true}));
  c.receive(event('queue_update',{isForcing:false}));
  c.receive(event('pre_game_start')); c.ready();
  assert.equal(c.sent.filter(s=>s.includes('force_start')).length,2);
  c.receive(start); c.receive(event('game_won')); await c.done;
});

test('server rejection is categorized safely, no arbitrary text or credentials in reports', async t => {
  for (const [reason,message] of [['error_user_id',/账号已在使用/],['error_queue_full',/房间已满/],
    ['error_join_queue',/拒绝加入/],['queue_left',/离开/],['removed_from_queue',/移出/],
    ['error_kicked',/移出/],['error_banned',/限制/],['gio_error',/账号错误/],['server_down',/停服/]]) {
    const c=client(t,'room','mvpf',undefined,2);
    c.handshake();
    c.receive(event(reason,'private-name',marker));
    await assert.rejects(c.done, err=>{
      assert.match(err.message,message);
      assert.doesNotMatch(err.message,/private-name|opaqueTestObject/);
      return true;
    });
    assert.deepEqual(c.sent,joinRoom);
    assert.equal(c.canReady(),false);
  }
});

test('different lobby cannot receive selection or readiness', async t=>{
  const c=client(t,'room','mvpf',undefined,2);
  c.handshake(); c.receive(lobbyUpdate({id:'private-name',teams:[1,1]}));
  await assert.rejects(c.done,/房间不符/);
  assert.deepEqual(c.sent,joinRoom);
});

test('only unconfirmed room entry times out before the normal game wait', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [packet,reason] of [[null,/未收到 queue_update/],[event('queue_waiting'),/queue_waiting/],
    [event('queue_update',{}),/等待入房信息/]]){
    const c=client(t,'room','mvpf',undefined,2);
    c.handshake();
    if(packet) c.receive(packet);
    t.mock.timers.tick(19999);
    if(packet) c.receive(packet);
    assert.equal(c.socket.readyState,1);
    t.mock.timers.tick(1);
    await assert.rejects(c.done,reason);
    assert.equal(c.sent.at(-1),event('cancel'));
    assert.equal(c.sent.filter(s=>s.includes('join_private')).length,1);
    assert.equal(c.sent.some(s=>s.includes('force_start')),false);
    assert.equal(c.canReady(),false);
  }
});

test('server-assigned team is playable even after a delayed or declined preference',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const c=client(t,'room','mvpf',undefined,2);
  c.handshake(); c.receive(lobbyUpdate({teams:[4,5]}));
  t.mock.timers.tick(21000);
  assert.equal(c.socket.readyState,1);
  c.ready(); c.receive(event('game_start',{playerIndex:2,replay_id:'practice',teams:[1,5,5,1]}));
  c.receive(event('game_update',{turn:42,map_diff:[0,14,4,1,1,12,1,1,1,2,3,0,0,0,0,0],
    cities_diff:[],generals:[3,0,1,2],scores:[0,1,2,3].map(i=>({i,total:i===2?12:1,tiles:1}))}));
  assert.equal(c.reports.at(-1).view.scores.length,4);
  assert.equal(c.sent.at(-1),event('attack',1,2,false));
  c.receive(event('game_won')); await c.done;
});
