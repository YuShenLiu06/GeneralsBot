// 从 Hugging Face strakammm/generals_io_replays 下载真实 70★+ 人类 1v1 高手录像
// 用法: node training/fetch_pro_replays.mjs --count 400 --out training/data/pro_replays_400.jsonl
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {parseArgs} from 'node:util';

const {values} = parseArgs({
  options: {
    count: {type: 'string', default: '400'},
    offset: {type: 'string', default: '0'},
    out: {type: 'string', default: 'training/data/pro_replays_400.jsonl'},
  },
});

const total = Math.max(10, Number(values.count) || 400);
const startOffset = Math.max(0, Number(values.offset) || 0);
const outPath = values.out;

const pageSize = 100;
const pages = Math.ceil(total / pageSize);
const rows = [];
const t0 = Date.now();

for (let p = 0; p < pages; p++) {
  const off = startOffset + p * pageSize;
  const len = Math.min(pageSize, total - p * pageSize);
  const url = `https://datasets-server.huggingface.co/rows?dataset=strakammm/generals_io_replays&config=default&split=train&offset=${off}&length=${len}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} at offset ${off}`);
  const data = await res.json();
  for (const item of data.rows || []) {
    rows.push(item.row);
  }
  process.stderr.write(`[fetch-pro] ${rows.length}/${total} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);
}

mkdirSync(dirname(outPath), {recursive: true});
writeFileSync(outPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
const avgStar = rows.reduce((s, r) => s + Math.max(...(r.stars || [0])), 0) / Math.max(1, rows.length);
console.log(JSON.stringify({
  outPath,
  count: rows.length,
  avgTopStar: Number(avgStar.toFixed(1)),
  sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
}, null, 2));
