// Capture every family printed while emitting parsers, then round-trip each family through algo-TS.
import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { toSource, fromSource, parserSetupMs } from './algo-src.ts';
const wt = process.argv[2], outDir = process.argv[3];
mkdirSync(outDir, { recursive: true });
const cap: any[] = [];
(globalThis as any).__algoCapture = cap;
const targets: Record<string, any> = { ts: (await import(`${wt}/src/targets/target-ts.ts`)).tsTarget, go: (await import(`${wt}/src/targets/target-go.ts`)).goTarget, rust: (await import(`${wt}/src/targets/target-rust.ts`)).rustTarget };
const OPTS: Record<string, object> = { default: {}, recovery: { recovery: true }, trivia: { trivia: true } };
for (const g of (process.argv[4] ?? 'javascript,typescript,yaml,html').split(',')) {
  const gram = (await import(`${wt}/${g}.ts`)).default;
  for (const [tn, t] of Object.entries(targets)) for (const [on, o] of Object.entries(OPTS)) { try { t.emitParser(gram, o); } catch (e) { console.error(g, tn, on, String(e).slice(0, 100)); } }
}
if (process.env.SHAPES) {
  const shapes: [string, () => Promise<any>][] = [
    ['namedcalc', async () => (await import(`${wt}/test/fixtures/shape-namedcalc.ts`)).default],
    ['estree-expr', async () => (await import(`${wt}/test/fixtures/shape-v2-estree-expr.ts`)).estreeExprShape],
    ['tsc-expr', async () => (await import(`${wt}/test/fixtures/shape-v2-tsc-expr.ts`)).tscExprShape],
    ['tsc-synth', async () => (await import(`${wt}/test/fixtures/shape-tsc-synthesized.ts`)).default],
  ];
  for (const [sn, ld] of shapes) { const shape = await ld(); for (const [tn, t] of Object.entries(targets)) { try { t.emitParser(shape.source, { shape }); } catch (e) { console.error(sn, tn, String(e).slice(0, 100)); } } }
}
const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, v[k]])) : v));
// unique families: a family = the Fn list of one printFns call (+ its records)
const fams = new Map<string, any>();
for (const c of cap) { const h = createHash('sha1').update(canon([c.fns, c.records])).digest('hex'); if (!fams.has(h)) fams.set(h, c); }
const uniqFns = new Map<string, any>();
for (const c of fams.values()) for (const f of c.fns) uniqFns.set(canon(f), f);
let ok = 0, okFlag = 0, bad = 0, famFail = 0, srcLines = 0, readMs = 0;
const errs = new Map<string, number>(), seen = new Set<string>();
let k = 0;
for (const c of fams.values()) {
  const src = toSource(c.fns, c.records);
  const file = `${outDir}/fam${k++}.algo.ts`;
  writeFileSync(file, src);
  let back;
  const t0 = performance.now();
  try { back = await fromSource(src, wt, {}, file); } catch (e) { famFail++; const m = String((e as Error).message).replace(/^.*?: /, '').replace(/\d+/g, 'N'); errs.set(m, (errs.get(m) ?? 0) + 1); console.log('FAMILY FAIL', String((e as Error).message).slice(0, 300)); continue; }
  readMs += performance.now() - t0;
  for (let i = 0; i < c.fns.length; i++) {
    const key = canon(c.fns[i]);
    if (seen.has(key)) continue;
    seen.add(key);
    srcLines += 0;
    const noFalse = (f: any) => canon({ ...f, inline: f.inline || undefined, cold: f.cold || undefined, method: f.method || undefined, reads: f.reads || undefined, extern: f.extern || undefined });
    if (canon(c.fns[i]) === canon(back.fns[i])) ok++; else if (noFalse(c.fns[i]) === noFalse(back.fns[i])) okFlag++; else { bad++; if (bad <= 5) { writeFileSync(`${outDir}/diff-${bad}.json`, JSON.stringify({ want: c.fns[i], got: back.fns[i] }, null, 1)); console.log('MISMATCH', c.fns[i].name, file); } }
  }
  if (canon(c.records) !== canon(back.records)) console.log('RECORDS MISMATCH', file);
}
console.log(JSON.stringify({ captures: cap.length, families: fams.size, uniqueFns: uniqFns.size, roundTripOk: ok, equalButFalseFlagDropped: okFlag, mismatch: bad, familiesThatThrew: famFail, parserSetupMs: Math.round(parserSetupMs), readMsTotal: Math.round(readMs), errs: [...errs] }, null, 1));
