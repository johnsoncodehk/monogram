import { readFileSync } from 'node:fs';
import { fromSource } from './algo-src.ts';
const wt = new URL('..', import.meta.url).pathname;
const r = await fromSource(readFileSync(new URL('src/memo.algo.ts', import.meta.url), 'utf8'), wt, { consts: { n: 2, w: 5, ctx: true } });
console.log(r.fns.map((f) => `${f.name}${f.extern ? '(extern)' : ''}:${f.body.length}`).join(' '), JSON.stringify(r.fields));
