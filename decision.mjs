// Explanations refer to the observation that produced the order, before resolution.
const goals = {
  '直取敌将':'预计沿途合兵后能攻下主将，优先结束这条战线。',
  '进逼敌将':'已定位敌将，沿能补兵的路线靠近，等待攻下主将的机会。',
  '深入搜将':'敌将尚未定位，向敌方领地附近未探索的区域推进。',
  '开局调兵':'穿过已占领的格子，给下一波扩张腾出路线。',
  '开局拓地':'按开局路线连续占地，争取在第 50 步前拿到更多增兵点。',
  '扩张探路':'比较后续路线的可占土地和视野，向空地扩张。',
  '集结兵力':'合并分散的兵力，为接下来的扩张或进攻做准备。',
  '切断敌地':'夺走对手的土地，压低其下一轮增兵。',
  '截断突袭':'敌军沿最短路线逼近主将，尝试提前拦截。',
  '回援主将':'预计现有守军不足，向主将方向调兵。',
  '消耗突袭主力':'来敌威胁主将，先削减其兵力。',
  '迎击敌军':'邻近敌军威胁我方腹地，趁局部兵力占优反击。',
  '夺取城池':'预计兵力足以夺城，争取持续增兵。',
  '夺敌城池':'瞄准敌方产兵点，夺城可以削弱对手并为我方增兵。'
};
export function explain(v,m) {
  const g=v.generals[v.playerIndex], coord=i=>'('+[i%v.width+1,Math.floor(i/v.width)+1].join(',')+')';
  if(!m) {
    if(g<0 || v.scores[v.playerIndex].dead) return '当前没有可控制的主将。';
    if(v.turn<20 && v.armies[g]<11) return '主将有 '+v.armies[g]+' 兵。开局先等到约 11 兵，再连续扩张。';
    return '主将有 '+v.armies[g]+' 兵。当前没有选出合适的出兵路线，本步等待。';
  }
  const count=m.half?Math.floor(v.armies[m.from]/2):v.armies[m.from]-1;
  return coord(m.from)+' → '+coord(m.to)+'，派 '+count+' 兵。'+
    (v.terrain[m.to]===v.playerIndex?'友军 ':'守军 ')+v.armies[m.to]+' 兵。'+(goals[m.reason]??'');
}
