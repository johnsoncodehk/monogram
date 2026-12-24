// run.ts <recorded parser> <original parser> <grammar> [--cpu=S] [--seed=N] [--out=F] [--time]: texts and edit sessions through a rewritten parser, with the untouched one beside it.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const W = process.env.WT ?? new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const [recF, origF, grammar] = process.argv.slice(2), arg = (n: string, d: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const R = await import(resolve(recF!)) as any, O = await import(resolve(origF!)) as any;
if (resolve(recF!) === resolve(origF!) || R === O) throw new Error('the recorded parser is the original');
const { CASES } = await import(W + '/test/portable-cases.ts') as any;
const texts: string[] = CASES.filter((c: any) => c.grammar === grammar).flatMap((c: any) => [...c.accept, ...c.reject]).filter((t: string) => t.length < 400);
// The texts of the gates that came with the memo-extent fix (test/portable-recovery.ts SLASH_LEFT, test/portable-edits.ts), and a few about words.
const slash = ['/>/;export default<a.b/a={({}/[]()</', '<a b={({}/f/>()}`', 't=({[k({}/[]()</);', 'function{<a a={({}/ /(/}>{/*c}', 'y = (({} / 1) / 2);', 'x=(a={}/1/3', 'x (({}/{} / /</r(/=1;', 'x (({}/{} / /</r(/=1;,', 'x=(a={}/1/3...', 'x = ( x = (</}};</a/)/'];
const fixed: Record<string, string[]> = { javascript: ['async function f() { await x; }', 'await => 1', 'function* g() { yield /a/; }', 'a = b / c / d;', ...slash], javascriptreact: slash, typescript: slash, typescriptreact: slash, yaml: ['a: b\nc: [1, {x: y}]\n', '? a\n: b\n'] };
let seed = Number(arg('seed', '7')); const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
const bits = [...new Set(texts.flatMap((t) => t.match(/\w+|[^\w\s]|\s/g) ?? []))];
const out = (f: () => unknown): string => { try { return JSON.stringify(f()) ?? 'undefined'; } catch (e) { return `! ${(e as Error).message}`; } };
const D: string[] = []; let calls = 0, wrong = 0, threw = 0;
const both = (what: string, f: (L: any) => unknown): void => { R.__call(); calls++; const a = out(() => f(R)), b = out(() => f(O)); if (a !== b && ++wrong && D.length < 10) D.push(`${what}\n  recorded ${a.slice(0, 200)}\n  original ${b.slice(0, 200)}`); };
const limit = Number(arg('cpu', '20')) * 1e6; let t0 = 0, n = 0, edits = 0;
// nested to about the limit of 145 levels: what a kept entry says about levels matters there only
const nest = (o: string, m: string, c: string) => [30, 46, 47, 48, 70, 71, 72, 73, 142, 143, 144, 145, 146].map((k) => o.repeat(k) + m + c.repeat(k));
const deep = process.argv.includes('--deep') ? [...nest('[', 'a', ']'), ...nest('[', 'a', ']').map((t) => t + ': b'), ...nest('[', 'a: b', ']'), ...nest('{a: ', 'b', '}'), ...nest('- ', 'a', ''), ...nest('? ', 'a', ''), ...nest('(', 'a', ')'), ...nest('{', '', '}'), ...nest('<a>', 'b', '</a>')] : [];
const pool = [...deep, ...(fixed[grammar!] ?? []), ...texts], docs = !process.argv.includes('--no-docs');
const session = (text: string, k: number): void => {
  const ds = [R, O].map((L) => { if (L === R) R.__call(); return [L.createDoc(text), L.createTotalDoc ? L.createTotalDoc(text) : null]; });
  let s = text;
  for (let i = 0; i < k; i++) {
    const a = rnd(s.length + 1), b = Math.min(s.length, a + (rnd(2) ? 0 : rnd(4))), t = rnd(4) ? bits[rnd(bits.length)]! : '', e = [{ start: a, end: b, text: t }]; s = s.slice(0, a) + t + s.slice(b); edits++;
    for (const j of [0, 1]) if (ds[0]![j]) both(`${j ? 'total document' : 'document'} ${JSON.stringify(s)}`, (L) => { const d = ds[L === R ? 0 : 1]![j]; d.edit(e); return j ? [d.root(), d.errors?.()] : d.root(); });
  }
};
if (process.argv.includes('--time')) {
  const run = (L: any): number => { const t = process.cpuUsage().user; for (let i = 0; i < 3; i++) for (const s of pool) { if (L === R) R.__call(); out(() => L.parse(s)); out(() => L.parseTotal(s)); } return process.cpuUsage().user - t; };
  run(O); run(R); const o = run(O), r = run(R); console.log(`slower: ${(r / o).toFixed(1)} times (user CPU ${(r / 1e6).toFixed(2)} s against ${(o / 1e6).toFixed(2)} s, one warm run each)`);
}
t0 = process.cpuUsage().user;
outer: for (let round = 0; ; round++) for (const t of pool) {
  if (process.cpuUsage().user - t0 > limit) break outer;
  n++;
  // a builder of the caller's that throws in the middle: the next call must not see it (docs of parseWith)
  if (rnd(4) === 0) { const k = 1 + rnd(12); for (const L of [R, O]) { let i = 0; const c = L.cstBuilder; if (L === R) R.__call(); try { L.parseWith(t, { ...c, leaf: (...a: any[]) => { if (++i > k) throw new Error('mine'); return c.leaf(...a); } }); } catch (e) { if ((e as Error).message === 'mine') threw++; } } }
  if (round === 0) { both(`parse ${JSON.stringify(t)}`, (L) => L.parse(t)); both(`total ${JSON.stringify(t)}`, (L) => L.parseTotal(t)); }
  else { const u = rnd(3) ? t : t + '\n' + pool[rnd(pool.length)]!, k = rnd(u.length + 1), v = u.slice(0, k) + bits[rnd(bits.length)]! + u.slice(k); both(`total ${JSON.stringify(v)}`, (L) => L.parseTotal(v)); both(`parse ${JSON.stringify(v)}`, (L) => L.parse(v)); }
  if (docs && t.length < 400) session(t, 4);
}
const L = R.__log, row = (o: Record<string, { n: number; s: string }>) => Object.entries(o).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `  ${k}\t${v.n}\t${JSON.stringify(v.s)}`).join('\n');
const text = `${recF}: ${n} texts, ${edits} edits, ${calls} calls, ${((process.cpuUsage().user - t0) / 1e6).toFixed(1)} s user CPU; pool ${pool.length}\nruns ${JSON.stringify(L.runs)} kept ${JSON.stringify(L.kept)} served ${JSON.stringify(L.served)} served without a record ${JSON.stringify(L.unknown)}\npicks and levels ${JSON.stringify(L.pickLevels)}\nresults that differ from the original: ${D.length}\n${D.join('\n')}\n` + ['reads', 'before', 'beyond', 'source', 'levels', 'short', 'refused', 'otherText', 'relexed', 'changed', 'tokens', 'left'].map((k) => `== ${k}\n${row(L[k])}`).join('\n') + '\n';
const js = arg('json', ''); if (js) writeFileSync(js, JSON.stringify({ grammar, texts: n, edits, calls, pool: pool.length, wrong, threw, ...L }));
const f = arg('out', ''); if (f) writeFileSync(f, text); console.log(f ? text.slice(0, 700) : text);
