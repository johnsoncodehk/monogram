// check.ts <json>...: the three checks over what run.ts wrote: declared inputs, exceptions with a reason, alarms.
import { readFileSync } from 'node:fs';
/** Engine variable -> input, in the words of src/ir/kept.ts (locality); a + marks an engine input added to that list for this (mode, probe, bars, count, cut, before). */
export const INPUT: Record<string, string> = {
  toks: 'kind', pos: 'start', _ctx: 'word', _gw: 'goal', _src: 'source', _bud: 'levels', _room: 'levels', _deepAt: 'levels', _conf: 'levels', _builder: 'builder',
  _form: 'node', _capped: 'node', _tail: 'node', _n: 'order', _tn: 'order', _hs: 'order', _sp: 'order', _tb: 'order', _th: 'order', _marks: 'order', _mks: 'order',
  _rec: '+mode', _rb: '+mode', _tot: '+mode', _rcv: '+mode', '_rm[0]': '+mode', '_rm[15]': '+mode', '_rm[16]': '+mode',
  _lg: 'lexer', _lgi: 'lexer', _so: 'lexer', soK: 'lexer', lgTaken: 'lexer', _mt: 'lexer', _lk: 'lexer', _gm: 'lexer', _gl: 'lexer', _gid: 'lexer', _lxK: 'lexer', _cf: 'lexer', _cc: 'lexer',
  '_rm[2]': '+probe', '_rm[3]': '+probe', '_rm[4]': '+probe', '_rm[5]': '+bars', '_rm[6]': '+bars', '_rm[7]': '+bars', '_rm.bars': '+bars', '_rm[11]': 'windows', '_rm.repairs': 'windows', '_rm[1]': '+fail', '_rm[9]': '+fail', _tf: '+fail', _tq: '+fail', rbmCap: '+mode', _md: '+mode', _went: '+mode', _opens: 'name', _mk: 'name', _finOff: 'node', '_rm[13]': '+cut',
  '_rm[12]': '+count', _steps: '+count', _scanned: '+count', '_rm[10]': 'levels', '_rm.answers': '+store',
};
type D = { key: string[]; extent: string[] };
export const KEPT: Record<string, D> = {
  failmemo: { key: ['start', 'word', 'name', 'lexer', 'levels'], extent: ['kind', 'right'] },
  rows: { key: ['start', 'word', 'levels'], extent: ['kind', 'right'] },
  outcomes: { key: ['start', 'word', 'name', 'lexer', 'levels', '+probe', '+bars', 'windows'], extent: ['kind', 'right'] },
  native: { key: ['start', 'word', 'lexer', 'levels', '+bars'], extent: ['kind', 'right'] },
  picks: { key: ['start', 'word'], extent: ['kind', 'right'] },
};
const drop = process.argv.find((a) => a.startsWith('--without='))?.slice(10).split(':'); if (drop) KEPT[drop[0]!]!.key = KEPT[drop[0]!]!.key.filter((x) => x !== drop[1]);
/** store (or *), input, the functions it is excused in (all where none is named), why. */
export const EXCEPT: { store: string; input: string; fns?: RegExp; why: string }[] = JSON.parse(readFileSync(new URL('./except.json', import.meta.url), 'utf8')).map((x: any) => ({ ...x, fns: x.fns && new RegExp(x.fns) }));
const used = new Map<object, number>();
const excused = (store: string, input: string, fn: string): boolean => { const x = EXCEPT.find((e) => (e.store === '*' || e.store === store) && e.input === input && (!e.fns || e.fns.test(fn))); if (x) used.set(x, (used.get(x) ?? 0) + 1); return !!x; };
let alarms = 0;
for (const f of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  const L = JSON.parse(readFileSync(f, 'utf8')), out: string[] = [], say = (check: string, k: string, v: { n: number; s: string }) => out.push(`  ${check}\t${k.replace(/\t/g, ' ')}\t${v.n}\t${JSON.stringify(v.s).slice(0, 170)}`);
  const each = (t: string, g: (k: string[], v: any, raw: string) => void) => { for (const [k, v] of Object.entries(L[t] as object)) g(k.split('\t'), v, k); };
  each('reads', ([s, x, fn], v, k) => { const i = INPUT[x!] ?? `?${x}`; if (!KEPT[s!]!.key.includes(i) && !KEPT[s!]!.extent.includes(i) && !excused(s!, i, fn!)) say('1 DECLARED', k, v); });
  each('before', ([s, fn, m], v, k) => { if (!excused(s!, '+before', fn!)) say('1 DECLARED, a token before the start', k, v); });
  each('beyond', ([s, fn], v, k) => { if (!excused(s!, '+beyond', fn!)) say('1 DECLARED, a token behind the extent', k, v); });
  each('source', ([s, fn], v, k) => { if (!excused(s!, 'source', fn!)) say('1 DECLARED, source', k, v); });
  each('levels', (_, v, k) => say('1 DECLARED, levels', k, v));
  each('relexed', ([s, what], v, k) => { if (s === 'rows' && what!.startsWith('served') || /another text/.test(what!)) say('2 SAME, lexed again', k, v); });
  for (const t of ['short', 'refused', 'otherText', 'tokens']) each(t, (_, v, k) => say(`2 SAME, ${t}`, k, v));
  // (a position moves with the text and a slot with the nodes before it: both are the place itself; levels are compared as `short`)
  each('changed', ([s, x, fn], v, k) => { const i = INPUT[x!] ?? `?${x}`; if (!['start', 'order', 'levels', 'kind'].includes(i) && !(s === 'rows' && i === 'source') && !excused(s!, i, fn!)) say('2 SAME', k, v); });
  each('left', ([x], v, k) => { if (!excused('door', x!.split(':')[0]!, x!)) say('3 LEFT OVER', k, v); });
  alarms += out.length;
  console.log(`${L.grammar}: ${L.texts} texts, ${L.edits} edits, ${L.wrong} results unlike the original's; kept ${JSON.stringify(L.kept)}, served ${JSON.stringify(L.served)}; relexed ${JSON.stringify(L.relexed)}; picks ${JSON.stringify(L.pickLevels)}; alarms ${out.length}`);
  if (out.length) console.log(out.sort().join('\n'));
}
console.log(`exceptions ${EXCEPT.length}, used ${used.size}, not used: ${EXCEPT.filter((e) => !used.has(e)).map((e) => `${e.store}/${e.input}`).join(', ') || 'none'}; alarms ${alarms}`);
process.exitCode = alarms ? 1 : 0;
