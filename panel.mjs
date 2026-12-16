import {explain} from './decision.mjs';
let ffa=false, rivals;
const palette=['#b7503a','#4e66b9','#8b50a6','#b87c29','#51823c','#ba4977','#437690','#96664d','#6263af','#376c57','#c35341','#7155a2','#76465e','#ac9828','#447780'];
const shade=(i,me)=>i===me?'#1a8a78':palette[i-(i>me?1:0)];
import {createBot} from './strategy.mjs';
import {createArena} from './arena.mjs';
import {createChallenger} from './challenger.mjs';

const $ = id => document.getElementById(id);
const teal='#66efce', coral='#ff9678';
let game, bot, opponent, human=false, local=false, seed=7, running=false;
let frames=[], cursor=0, selected=-1, half=false, pending=null, box, outcome='';
const frame = () => frames[cursor];
const show = (id, value) => {$(id).hidden=!value;};
function setup(id) {
  const el=$(id), w=el.clientWidth, h=el.clientHeight, scale=devicePixelRatio;
  el.width=w*scale; el.height=h*scale;
  const c=el.getContext('2d'); c.scale(scale,scale);
  return {c,w,h};
}
function view() {
  const f=frame();
  if (!local || !f.b || ffa) return f.a;
  if (human || $('vision').selectedIndex===2) return f.b;
  if ($('vision').selectedIndex===1) return f.a;
  const {a,b}=f;
  return {...a, terrain:a.terrain.map((x,i)=>x < -2 ? b.terrain[i] : x),
    armies:a.armies.map((x,i)=>a.terrain[i]<-2 ? b.armies[i] : x),
    cities:[...new Set([...a.cities,...b.cities])],generals:[a.generals[0],b.generals[1]]};
}
function drawBoard(v, move) {
  const {c,w,h}=setup('board'), {width:cols,height:rows,terrain,armies,playerIndex}=v;
  const size=Math.min((w-12)/cols,(h-12)/rows), x=(w-size*cols)/2, y=(h-size*rows)/2;
  box={x,y,size,cols,rows};
  const me=local?0:playerIndex, cities=new Set(v.cities), swamps=new Set(v.swamps);
  c.textAlign='center'; c.textBaseline='middle';
  for (let i=0;i<terrain.length;i++) {
    const l=x+i%cols*size, top=y+Math.floor(i/cols)*size, cx=l+size/2, cy=top+size/2;
    const t=terrain[i], general=v.generals.includes(i), city=cities.has(i);
    c.fillStyle=t>=0?shade(t,me):t===-1?'#2a3949':t===-2?'#24303e':'#141f2e';
    c.beginPath(); c.roundRect(l+.6,top+.6,size-1.2,size-1.2,size*.1); c.fill();
    if (general || city || selected===i || move?.to===i) {
      c.strokeStyle=selected===i?'#fff59c':general?'#fff0ac':city?'#abc1dc':'white';
      c.lineWidth=general || selected===i ? 2.7:1.3;
      c.stroke();
    }
    const label=armies[i] || (t===-2?'△':t===-4?'⋀':swamps.has(i)?'≈':t===-3?'·':'');
    c.fillStyle=t===-4?'#53647a':t===-3?'#344256':t===-2?'#9aabba':'white';
    c.font='600 '+Math.max(7,size*(String(label).length>=3?.4:.5))+'px system-ui';
    c.fillText(label,cx,cy+(general||city?size*.1:0),size*.95);
    if (general || city) {
      c.fillStyle=general?'#fff09a':'#cedcec';
      c.font='bold '+size*.42+'px system-ui';
      c.fillText(general?'◆':'▪',cx,top+size*.16);
    }
    if (swamps.has(i) && armies[i]) {c.fillStyle='#729eff'; c.fillRect(l+3,top+size-3,size-6,2);}
  }
  if (move) {
    const point=p=>[x+(p%cols+.5)*size,y+(Math.floor(p/cols)+.5)*size];
    const [a,b]=point(move.from), [d,e]=point(move.to);
    c.save(); c.translate((a+d)/2,(b+e)/2); c.rotate(Math.atan2(e-b,d-a));
    c.fillStyle='#fff9a5'; c.beginPath(); c.moveTo(size*.21,0); c.lineTo(-size*.12,-size*.2);
    c.lineTo(-size*.12,size*.2); c.fill(); c.restore();
  }
}
function render() {
  if (!frame()) return;
  const f=frame(), v=view(), me=local?0:v.playerIndex, end=f.result || (!local && outcome);
  $('empty').hidden=true;
  $('map').textContent=(local?'#'+seed+'  ·  ':'')+v.width+' × '+v.height;
  $('status').textContent=end || (running || !local?'对战中':human?'等待出兵':'已暂停');
  $('clock').textContent='第 '+v.turn+' 步';
  $('growth').textContent=end?'本局结束':'还有 '+(50-v.turn%50)+' 步全地增兵';
  const scores=v.scores;
  const ally=i=>v.teams?.[me]>=0 && v.teams[i]===v.teams[me];
  const other=scores.filter(s=>s.i!==me).sort((a,b)=>Number(ally(a.i))-Number(ally(b.i))||Number(a.dead)-Number(b.dead)||b.total-a.total);
  const rival=other[0]?.i;
  const label=i=>(ally(i)?'队友 ':'玩家 ')+(i+1);
  const multi=ffa || scores.length!==2 || ally(rival);
  if(multi){
    $('enemy').textContent=rival==null?'–':label(rival);
    $('enemy').style.color=rival==null?'':shade(rival,me);
    $('others').replaceChildren();
    for(const s of other.slice(1)){
      const row=document.createElement('div'); row.className='line row';
      const name=document.createElement('strong');name.textContent=label(s.i);
      name.style.color=shade(s.i,me);
      const army=document.createElement('b'), land=document.createElement('b');
      army.textContent=s.dead?'出局':s.total;land.textContent=s.dead?'–':s.tiles;
      row.append(name,army,land);$('others').append(row);
    }
  }
  for(const i of [0,1]){
    const s=scores[i?rival:me];
    $('a'+i).textContent=s?.total??'–'; $('n'+i).textContent=s?.tiles??'–';
  }
  const diff=scores[me].total-(scores[rival]?.total??0);
  $('delta').textContent=rival==null?'北辰':multi?'对比'+label(rival):'北辰 '+(diff>=0?'+':'')+diff;
  drawBoard(v,human?pending:local && $('vision').selectedIndex===2?null:f.move);
  const {c,w,h}=setup('chart'), start=Math.max(0,cursor-500);
  let max=1;
  for(let i=start;i<=cursor;i++) for(const s of frames[i].a.scores) max=Math.max(max,s.total);
  for(const j of rival==null?[me]:[me,rival]){
    c.beginPath(); c.strokeStyle=j===me?teal:multi?shade(j,me):coral; c.lineWidth=2;
    for(let i=start;i<=cursor;i++) c.lineTo((i-start)*w/Math.max(cursor-start,1),
      h-2-(h-5)*frames[i].a.scores[j].total/max);
    c.stroke();
  }
  $('seek').max=frames.length; $('seek').value=cursor+1;
  $('toggle').textContent=end?'再来一局':running?'暂停':'开始';
  $('half').setAttribute('aria-pressed',half);
  if (human) return;
  $('why').textContent=explain(local && cursor>0?frames[cursor-1].a:f.a,f.move);
  $('log').replaceChildren();
  let last='';
  for(let i=cursor;i>=start && $('log').childElementCount<9;i--){
    const m=frames[i].move, reason=m?.reason || '蓄兵待机';

    last=reason;
    const li=document.createElement('li'), step=document.createElement('span'), tile=document.createElement('small');
    step.textContent='#'+frames[i].a.turn;
    tile.textContent=m?(m.to%v.width+1)+', '+(Math.floor(m.to/v.width)+1):'';
    li.append(step,reason,tile); $('log').append(li);
  }
}
function advance() {
  if (cursor+1<frames.length) {cursor++; if(frame().result) running=false; return;}
  if (frame()?.result) {running=false;return;}
  const a=game.view(0), b=game.view(1), move=bot(a);
  if(ffa) game.step([move,...rivals.map((decide,i)=>decide(game.view(i+1)))]);
  else game.step([move, human?pending:opponent(b)]);
  pending=null;
  const result=ffa && frame().a.scores[0].dead?'北辰出局':ffa && game.winner>0?'玩家 '+(game.winner+1)+' 获胜':game.winner===0?'北辰获胜':game.winner===1?(human?'你赢了':'陪练获胜'):
    game.turn>1500?'达到模拟步数上限':'';
  if (result) running=false;
  frames.push({a:game.view(0),b:game.view(1),move,result});
  cursor=frames.length-1;
}
function start(challenge,multi=ffa) {
  ffa=multi;
  rivals=Array.from({length:3},()=>createBot());
  document.querySelector('main').classList.toggle('analysis',!challenge);
  $('others').replaceChildren(); $('enemy').style.color='';
  show('why',!challenge);
  $('ffa').setAttribute('aria-pressed',ffa);
  human=challenge;
  game=createArena({seed,players:ffa?4:2}); bot=createBot(); opponent=createChallenger();
  frames=[{a:game.view(0),b:game.view(1)}]; cursor=0;
  selected=human?frame().b.generals[1]:-1; half=false; pending=null;
  $('mode').textContent=human?'本地人机 · 你执橙方':ffa?'本地模拟 FFA · 北辰视野':'本地模拟 · 1v1';
  $('enemy').textContent=human?'你':'陪练';
  $('watch').setAttribute('aria-pressed',!human && !ffa); $('play').setAttribute('aria-pressed',human);
  for (const id of ['vision','seek','log']) show(id,!human);
  show('vision',!ffa && !human);
  for (const id of ['half','guide']) show(id,human);
  $('logTitle').textContent=human?'怎么操作':'北辰决策';
  $('foot').textContent='离线规则模拟 · 双方独立计算视野。每秒 2 步，50 步全地增兵。';
  $('rate').value=human?'1':'4'; $('vision').selectedIndex=0;
  running=!human;
  if(!human) for(let i=0;i<100 && !frame().result;i++) advance();
  render();
}
function toggle() {
  if(frame().result) start(human);
  else {running=!running;render();}
}
function action(to) {
  if(!human || frame().result) return;
  const {terrain,armies,width}=view(), from=selected;
  const dist=Math.abs(from%width-to%width)+Math.abs(Math.floor(from/width)-Math.floor(to/width));
  if (terrain[from]===1 && armies[from]>1 && dist===1 && terrain[to]>=-1) {
    pending={from,to,half}; selected=to; half=false;
    if(!running) advance();
  } else if(terrain[to]===1) { selected=to; pending=null; }
  render();
}
$('board').onclick=e=>{
  if (!human) return;
  const {x,y,size,cols,rows}=box;
  const col=Math.floor((e.offsetX-x)/size),row=Math.floor((e.offsetY-y)/size);
  if(col>=0 && col<cols && row>=0 && row<rows) action(row*cols+col);
};
$('watch').onclick=()=>{if(human || ffa) start(false,false);};
$('ffa').onclick=()=>start(false,true);
$('play').onclick=()=>{if(!human) start(true,false);};
$('toggle').onclick=toggle;
$('step').onclick=()=>{running=false;advance();render();};
$('new').onclick=()=>{seed++; start(human);};
$('reset').onclick=()=>start(human);
$('seek').oninput=()=>{running=false;cursor=Number($('seek').value)-1;render();};
$('half').onclick=()=>{half=!half;render();};
$('vision').onchange=render;
window.onkeydown=e=>{
  if(!local || e.altKey || e.metaKey || e.ctrlKey || e.target.tagName==='SELECT') return;
  const key=e.key.toLowerCase();
  if(key===' '){e.preventDefault();toggle();return;}
  if(!human) return;
  const v=view(), w=v.width;
  if(key==='g'){selected=v.generals[1];pending=null;render();}
  if(key==='f') $('half').click();
  const dir={w:-w,s:w,a:-1,d:1,arrowleft:-1,arrowright:1,arrowup:-w,arrowdown:w}[key];
  if(dir){e.preventDefault();action(selected+dir);}
};
window.onresize=render;
function tick() {
  if(local && running) {advance();render();}
  setTimeout(tick, running?500/Number($('rate').value):100);
}
const feed=new EventSource('/events');
feed.onmessage=e=>{
  const item=JSON.parse(e.data);
  if(item.type==='local'){
    feed.close(); local=true;
    for(const id of ['modes','new','controls']) show(id,true);
    start(false); tick(); return;
  }
  ffa=item.mode==='ffa';
  document.querySelector('main').classList.add('analysis');
  const duel=item.mode==='duel', room=item.mode==='room';
  if(duel) document.title='北辰 · 官方机器人服 1v1';
  if(room) document.title='北辰 · 官方自定义房';
  $('mode').textContent=ffa?'官方 FFA · 北辰视野':duel?'官方 1v1 · 北辰视野':room?'官方自定义房 · 北辰视野':'官方机器人服 · 北辰视野'; $('enemy').textContent='对手';
  $('foot').textContent=room?'仅展示北辰收到的地图。可在官方房间参战或观战。':'仅展示北辰收到的地图。官方匹配可能遇到真人或其他机器人。';
  if(item.type==='warning'){
    $('status').textContent='保持连接';
    $('growth').textContent=item.message;
    $('empty').textContent=item.message;
    return;
  }
  if(item.type==='frame'){
    frames.push({a:item.view,move:item.move});
    if(frames.length>501) frames.shift();
    cursor=frames.length-1; render();return;
  }
  const label={connecting:'正在连接',connected:'已连接',naming:'等待官方确认首次命名',named:'命名成功',
    queued:item.team?'旧版程序未核实分队，请以 Chrome 为准':'已请求入队，等待开局',
    lobby:item.message,ready:'已发送准备请求，等待开局',start:'对局开始',
    end:item.winner?'北辰获胜':'北辰落败',error:item.message}[item.type];
  $('status').textContent=label; $('empty').textContent=label;
  const url=(!item.team && item.roomUrl) || (item.type==='end' && item.replayUrl);
  show('link',!!url);
  if(url){$('link').href=url;$('link').textContent=item.roomUrl?'加入官方房间 ↗':'查看官方回放 ↗';}
  if(item.type==='end' || item.type==='error') {outcome=label;render();}
};
feed.onopen=()=>{
  frames=[]; cursor=0; outcome='';
  $('empty').hidden=false;
  $('empty').textContent='等待服务器状态';
  $('others').replaceChildren();
  $('log').replaceChildren();
  $('why').textContent='';
  $('clock').textContent='';
  $('growth').textContent='';
  $('delta').textContent='';
  for(const id of ['a0','a1','n0','n1']) $(id).textContent='–';
  for(const id of ['board','chart']) $(id).width=$(id).width;
};
feed.onerror=()=>{$('status').textContent='本地服务已断开';};
