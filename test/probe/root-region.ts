// PROBE (lane/root-region-probe): html.ts lexed by markup mode (old) vs by a root element region
// (new), on html's parity corpus. Compares token streams and interpreter parse results per input,
// and counts the lexer's string/regex reads (the TS counting twins of test/lexer-work.ts).
//   node test/probe/root-region.ts [--work] [--show=N]
import { readdirSync, readFileSync } from 'node:fs';
import { compileTokenizer, lexSpecOf } from '../../src/interpreter/lexer.ts';
import { createParser } from '../../src/interpreter/interpreter.ts';
import { oneOf, range, seq, star, anyChar, notFollowedBy, altPattern } from '../../src/api.ts';
import { end } from '../../src/grammar/token-pattern.ts';
import { parityInputs, type Tok } from '../parity-corpus.ts';
import { HTML_MALFORMED, HTML_WELL_FORMED } from '../html-cases.ts';
import type { Grammar } from '../../src/grammar/types.ts';

const html = (await import('../../html.ts')).default as Grammar;
const m = html.markup!;
// The comment's end at EOF (markup mode: `indexOf(close)` or the end of the file) moves into the
// token's own pattern; --comment-as-is keeps html.ts's pattern (which needs `-->`).
const commentEof = !process.argv.includes('--comment-as-is');
const tokens = html.tokens.map((t) => t.name === m.comment!.token && commentEof
  ? { ...t, pattern: seq('<!--', star(seq(notFollowedBy('-->'), anyChar()), { greedy: false }), altPattern('-->', end())) } : t);
export const rootGrammar: Grammar = {
  ...html, tokens,
  elements: {
    entry: 'root', tagOpen: m.tagOpen, tagClose: m.tagClose, closeMarker: m.closeMarker!,
    text: m.textToken,
    tagStart: oneOf(range('a', 'z'), range('A', 'Z'), '/', '!', '?'),
    textTokens: [{ token: m.comment!.token }],
    rawText: [{ tags: m.rawText!.tags, token: m.rawText!.token, ignoreCase: true, ignoreSelfClose: true }],
    tagName: 'Name',
    voidTags: { tags: m.voidTags!, token: m.voidNameToken!, ignoreCase: true },
    attributeName: m.attributeNameToken!,
    unquotedValue: { token: m.unquotedValueToken!, assign: m.attributeAssign!, quotes: m.attributeQuotes! },
  },
};

const oldLex = compileTokenizer(lexSpecOf(html)) as (s: string) => Tok[];
const newLex = compileTokenizer(lexSpecOf(rootGrammar)) as (s: string) => Tok[];
const oldP = createParser(html), newP = createParser(rootGrammar);

function goldenInputs(): string[] {
  const dir = new URL('../golden/lexer/', import.meta.url);
  const out = new Set<string>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const g = JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as { spec: { markup?: unknown }; cases: [string, unknown][] };
    if (g.spec.markup) for (const [src] of g.cases) out.add(src);
  }
  return [...out];
}
const inputs: { src: string; kind: string }[] = [
  ...[...parityInputs(html, oldLex, { refusedOperands: false })].map(({ src, kind }) => ({ src, kind })),
  ...goldenInputs().map((src) => ({ src, kind: 'markup lexer golden' })),
];
const extra = [...HTML_WELL_FORMED, ...HTML_MALFORMED].map((src) => (typeof src === 'string' ? src : (src as { src: string }).src));
const corpusSet = new Set(inputs.map((i) => i.src));
const listsNotInCorpus = extra.filter((s) => !corpusSet.has(s));
for (const src of listsNotInCorpus) inputs.push({ src, kind: 'html-cases list' });

const show = Number(process.argv.find((a) => a.startsWith('--show='))?.slice(7) ?? 3);
type Out = { ok: true; v: string } | { ok: false; err: string };
const run = <T>(f: () => T, ser: (x: T) => string): Out => { try { return { ok: true, v: ser(f()) }; } catch (e) { return { ok: false, err: String((e as Error).message).slice(0, 120) }; } };
const serToks = (ts: Tok[]) => JSON.stringify(ts.map((t) => [t.type, t.offset, t.text, (t as { t?: number }).t, (t as { newlineBefore?: boolean }).newlineBefore]));
const classes = new Map<string, { n: number; ex: string[] }>();
let same = 0, tokDiff = 0, parseDiff = 0;
for (const { src, kind } of inputs) {
  const a = run(() => oldLex(src), serToks), b = run(() => newLex(src), serToks);
  const pa = run(() => oldP.parse(src), (x) => JSON.stringify(x)), pb = run(() => newP.parse(src), (x) => JSON.stringify(x));
  const tokSame = a.ok === b.ok && (a.ok ? a.v === (b as { v: string }).v : true);
  const parseSame = pa.ok === pb.ok && (pa.ok ? pa.v === (pb as { v: string }).v : true);
  if (tokSame && parseSame) { same++; continue; }
  if (!tokSame) tokDiff++;
  if (!parseSame) parseDiff++;
  // class: the first differing token
  let cls = '';
  if (!tokSame) {
    if (!a.ok || !b.ok) cls = `lex ${a.ok ? 'ok' : 'error'} → ${b.ok ? 'ok' : 'error'}`;
    else {
      const x = JSON.parse(a.v) as unknown[][], y = JSON.parse(b.v) as unknown[][];
      let i = 0; while (i < x.length && i < y.length && JSON.stringify(x[i]) === JSON.stringify(y[i])) i++;
      cls = `token ${i}: ${JSON.stringify(x[i]?.slice(0, 1).concat(x[i]?.[2] as never))} → ${JSON.stringify(y[i]?.slice(0, 1).concat(y[i]?.[2] as never))}`.replace(/"[^"]{12,}"/g, '"…"');
      cls = cls.replace(/token \d+/, 'token');
    }
  } else cls = `parse only: ${pa.ok ? 'accept' : 'reject'} → ${pb.ok ? 'accept' : 'reject'}`;
  const c = classes.get(cls) ?? classes.set(cls, { n: 0, ex: [] }).get(cls)!;
  c.n++;
  if (c.ex.length < show) c.ex.push(`[${kind}] ${JSON.stringify(src.length > 140 ? src.slice(0, 140) + '…' : src)}${!a.ok || !b.ok ? `  old: ${a.ok ? 'ok' : a.err}  new: ${b.ok ? 'ok' : b.err}` : ''}`);
}
console.log(`inputs ${inputs.length} (corpus ${inputs.length - listsNotInCorpus.length} + html-cases not in it ${listsNotInCorpus.length})`);
console.log(`identical (tokens and parse) ${same}; token stream differs ${tokDiff}; parse result differs ${parseDiff}`);
for (const [k, v] of [...classes].sort((p, q) => q[1].n - p[1].n)) {
  console.log(`  ${v.n}× ${k}`);
  for (const e of v.ex) console.log(`      ${e}`);
}

if (process.argv.includes('--work')) {
  // The TS counting twins of test/lexer-work.ts: units each String routine / RegExp exec may read.
  const S = String.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const reads: Record<string, (s: string, a: unknown[], r: unknown) => number> = {
    slice: (_s, _a, r) => (r as string).length, substring: (_s, _a, r) => (r as string).length, substr: (_s, _a, r) => (r as string).length,
    startsWith: (_s, a) => String(a[0]).length, endsWith: (_s, a) => String(a[0]).length,
    indexOf: (s, a, r) => ((r as number) < 0 ? s.length : (r as number) + String(a[0]).length) - Math.max(0, Number(a[1] ?? 0)),
    lastIndexOf: (s) => s.length, includes: (s, a) => s.length - Number(a[1] ?? 0), split: (s) => s.length,
    normalize: (s) => s.length, toLowerCase: (s) => s.length, toUpperCase: (s) => s.length,
  };
  const exec = RegExp.prototype.exec;
  const saved = Object.fromEntries(Object.keys(reads).map((k) => [k, S[k]!]));
  const by = new Map<string, number>();
  const add = (k: string, w: number) => by.set(k, (by.get(k) ?? 0) + w);
  const measure = (lex: (s: string) => Tok[], src: string, tag = '') => {
    let work = 0, calls = 0, execs = 0;
    RegExp.prototype.exec = function (this: RegExp, s: string) {
      const from = this.sticky || this.global ? this.lastIndex : 0;
      const r = exec.call(this, s);
      execs++;
      const w = this.sticky ? Math.min((r ? r[0].length : 0) + 1, s.length - from) : s.length - from;
      work += w;
      if (tag) add(`${tag} re ${(saved.slice as (this: string, a: number, b: number) => string).call(this.source, 0, 40)}`, w);
      return r;
    };
    for (const [k, f] of Object.entries(reads)) { const orig = saved[k]!; S[k] = function (this: string, ...a: unknown[]) { const r = orig.apply(this, a); calls++; const w = f(String(this), a, r); work += w; if (tag) add(`${tag} ${k}`, w); return r; }; }
    try { let n = -1; try { n = lex(src).length; } catch { /* lex error */ } return { work, calls, execs, n }; }
    finally { RegExp.prototype.exec = exec; Object.assign(S, saved); }
  };
  const tot = { old: { work: 0, calls: 0, execs: 0 }, new: { work: 0, calls: 0, execs: 0 } };
  let units = 0, more = 0, less = 0;
  const worst: [number, string][] = [];
  for (const { src } of inputs) {
    const o = measure(oldLex, src), w = measure(newLex, src);
    units += src.length;
    for (const k of ['work', 'calls', 'execs'] as const) { tot.old[k] += o[k]; tot.new[k] += w[k]; }
    if (w.work > o.work) more++; else if (w.work < o.work) less++;
    worst.push([w.work - o.work, src]);
  }
  worst.sort((p, q) => q[0] - p[0]);
  console.log(`\nlexer work over ${inputs.length} inputs, ${units} units:`);
  console.log(`  old (markup):  units read ${tot.old.work}  (${(tot.old.work / units).toFixed(3)}/unit)  string-routine calls ${tot.old.calls}  regex execs ${tot.old.execs}`);
  console.log(`  new (root):    units read ${tot.new.work}  (${(tot.new.work / units).toFixed(3)}/unit)  string-routine calls ${tot.new.calls}  regex execs ${tot.new.execs}`);
  console.log(`  inputs where new reads more ${more}, less ${less}, equal ${inputs.length - more - less}`);
  for (const [d, s] of worst.slice(0, 3)) console.log(`  +${d}: ${JSON.stringify(s.slice(0, 100))}`);
  for (const [d, s] of worst.slice(-2)) console.log(`  ${d}: ${JSON.stringify(s.slice(0, 100))}`);
  // Real documents: given files (a DOCTYPE / <?xml> line removed: neither lexer has a state for it)
  const files = process.argv.filter((a) => a.startsWith('--file=')).map((a) => a.slice(7));
  for (const f of files) {
    const src = readFileSync(f, 'utf8').replace(/<![Dd][Oo][Cc][Tt][Yy][Pp][Ee][^>]*>|<\?xml[^>]*>/g, '');
    const a = run(() => oldLex(src), serToks), b = run(() => newLex(src), serToks);
    const pa = run(() => oldP.parse(src), (x) => JSON.stringify(x)), pb = run(() => newP.parse(src), (x) => JSON.stringify(x));
    by.clear();
    const o = measure(oldLex, src, 'old'), w = measure(newLex, src, 'new');
    console.log(`\n${f} (${src.length} units, ${o.n} tokens): tokens ${a.ok && b.ok && a.v === b.v ? 'identical' : `DIFFER (${a.ok ? 'ok' : a.err} / ${b.ok ? 'ok' : b.err})`}; parse ${pa.ok === pb.ok && (!pa.ok || pa.v === (pb as { v: string }).v) ? `identical (${pa.ok ? 'accepted' : 'rejected'})` : 'DIFFERS'}`);
    console.log(`  old: units read ${o.work} (${(o.work / src.length).toFixed(3)}/unit), calls ${o.calls}, execs ${o.execs};  new: units read ${w.work} (${(w.work / src.length).toFixed(3)}/unit), calls ${w.calls}, execs ${w.execs}`);
    for (const [k, v] of [...by].sort((p, q) => q[1] - p[1]).slice(0, 12)) console.log(`    ${String(v).padStart(8)}  ${k}`);
  }
}
