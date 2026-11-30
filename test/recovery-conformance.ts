// Error-recovery conformance: on every single-file conformance test that tsc's
// PARSER rejects, compare Monogram's total-parse diagnostics against tsc's
// parseDiagnostics (the live source of the .errors.txt syntax baselines),
// BIDIRECTIONALLY:
//   recall    — tsc diagnostics with a Monogram diagnostic within ±SLACK chars
//   precision — Monogram diagnostics with a tsc diagnostic within ±SLACK chars
//   first     — files where the FIRST error positions agree within ±SLACK
// Diagnostic positions are parser-policy choices (where to blame a missing
// token), so the slack absorbs token-boundary differences; the metric is about
// reporting the same BREAKAGES, not byte-equal spans. Monogram's diagnostics are the TS
// target's total parse (the recovery emission's `parseTotal(src, cstBuilder).errors`).
//
// Two kinds of tsc diagnostic no repair engine can reach are listed apart from recall, each by a
// rule over our verdict or tsc's own diagnostics (no list of messages):
//   ACCEPTED     — the top-level entry of our tree that holds the diagnostic has no repair and no
//                  fallback comes before it: our strict grammar derives that statement (await / yield
//                  as identifiers, `?.#x`: the parser models the productions, a static-semantic rule
//                  is not its job, docs/CORRECTNESS.md), so no repair is due there;
//   TSC CASCADE  — the previous tsc diagnostic is matched (or is itself one) and nothing but white
//                  space lies between its end and this one's start: tsc reports again at the very next
//                  token for one break we report once. A cascade over a longer distance is not
//                  recognised (a window in characters would be a guess): this class is a lower bound.
// The misses are also printed per file: one file can hold a third of them, which a total hides.
//
//   node --max-old-space-size=4096 test/recovery-conformance.ts
import { writeFileSync, readFileSync } from 'node:fs';
import { readdir } from 'fs/promises';
import { join } from 'path';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import ts from 'tsc-oracle';
import { scratchDir } from './scratch.ts';

const TMP = scratchDir('recovery-conformance');

const grammar = (await import('../typescript.ts')).default;
const emPath = `${TMP}/emitted.mts`;
writeFileSync(emPath, cachedEmit('typescript.ts', tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
type Cst = { rule?: string; offset: number; end: number; children?: Cst[] };
type Total = { root: Cst | null; errors: { offset: number; end: number; message: string }[] };
const em = (await import(emPath + '?v=' + process.pid)) as { parseTotal(s: string, b: unknown): Total; cstBuilder: unknown };

const baseDir = '/tmp/ts-repo/tests/cases/conformance';
const SLACK = 8;

async function allTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...await allTsFiles(full));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}
const isMulti = (t: string) => /^\s*\/\/\s*@filename:/im.test(t);

const files = (await allTsFiles(baseDir)).sort();
let nFiles = 0, tTotal = 0, tHit = 0, mTotal = 0, mHit = 0, firstOK = 0, weSilent = 0, oracleCrash = 0;
const worst: { file: string; kind: string; at: number; msg: string }[] = [];
let tAccepted = 0, tCascade = 0;
const perFile: { file: string; t: number; m: number; rMiss: number; pMiss: number }[] = [];
const hasRepair = (n: Cst): boolean => n.rule === '$missing' || n.rule === '$error' || (n.children ?? []).some(hasRepair);

for (const file of files) {
  const code = readFileSync(file, 'utf-8');
  if (isMulti(code)) continue;
  let sf;
  try {
    sf = ts.createSourceFile('t.ts', code, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  } catch { oracleCrash++; continue; }
  const tDiags = (sf as unknown as { parseDiagnostics: { start: number; length: number }[] }).parseDiagnostics;
  if (tDiags.length === 0) continue;          // parser-valid: the accept/CST gates own it
  const T = [...new Set(tDiags.map(d => d.start ?? 0))].sort((a, b) => a - b);
  const c = em.parseTotal(code, em.cstBuilder);
  const M = [...new Set(c.errors.map(g => g.offset))].sort((a, b) => a - b);
  nFiles++;
  if (M.length === 0) {
    weSilent++;
    if (worst.length < 12) worst.push({ file: file.replace(baseDir + '/', ''), kind: 'WE-ACCEPT', at: T[0], msg: code.slice(Math.max(0, T[0] - 30), T[0] + 20).replace(/\n/g, '⏎') });
  }
  const near = (xs: number[], x: number) => xs.some(y => Math.abs(y - x) <= SLACK);
  tTotal += T.length; mTotal += M.length;
  // The two unreachable kinds (header). Our entries: the root's children, a fallback being an `$error` one.
  const entries = c.root?.children ?? [];
  const accepted = (t: number): boolean => {
    const k = entries.findIndex((e) => e.end > t);
    const i = k < 0 ? entries.length - 1 : k;
    return i >= 0 && !hasRepair(entries[i]!) && !entries.slice(0, i).some((e) => e.rule === '$error');
  };
  // tsc's diagnostics by start, the widest span at each.
  const span = new Map<number, number>();
  for (const d of tDiags) span.set(d.start ?? 0, Math.max(span.get(d.start ?? 0) ?? 0, d.length ?? 0));
  let prevCovered = false, rMiss = 0;
  T.forEach((t, i) => {
    const hit = near(M, t);
    const p = T[i - 1];
    const cascade = !hit && p !== undefined && prevCovered && (p + span.get(p)! >= t || /^\s*$/.test(code.slice(p + span.get(p)!, t)));
    prevCovered = hit || cascade;
    if (hit) { tHit++; return; }
    rMiss++;
    if (cascade) tCascade++;
    else if (accepted(t)) tAccepted++;
    else if (worst.length < 24 && M.length > 0) worst.push({ file: file.replace(baseDir + '/', ''), kind: 'MISSED', at: t, msg: code.slice(Math.max(0, t - 30), t + 20).replace(/\n/g, '⏎') });
  });
  let pHit = 0;
  for (const m of M) if (near(T, m)) pHit++;
  mHit += pHit;
  perFile.push({ file: file.replace(baseDir + '/', ''), t: T.length, m: M.length, rMiss, pMiss: M.length - pHit });
  if (M.length > 0 && Math.abs(M[0] - T[0]) <= SLACK) firstOK++;
}

const pct = (a: number, b: number) => b === 0 ? '—' : (100 * a / b).toFixed(2) + '%';
console.log(`error-recovery conformance vs tsc parseDiagnostics (${baseDir}, slack ±${SLACK}):`);
console.log(`  files tsc-parser-rejects (single-file): ${nFiles}${oracleCrash ? ` (+${oracleCrash} oracle crashes skipped)` : ''}`);
console.log(`  recall    (tsc errors we also report):   ${tHit}/${tTotal} = ${pct(tHit, tTotal)}`);
console.log(`  precision (our errors tsc also reports): ${mHit}/${mTotal} = ${pct(mHit, mTotal)}`);
console.log(`  recall without what no repair can reach: ${tHit}/${tTotal - tAccepted - tCascade} = ${pct(tHit, tTotal - tAccepted - tCascade)} (apart: our grammar accepts the statement ${tAccepted}, tsc's cascade at the next token ${tCascade})`);
console.log(`  first-error agreement:                   ${firstOK}/${nFiles} = ${pct(firstOK, nFiles)}`);
console.log(`  files we accept but tsc rejects:         ${weSilent}`);
{
  // Per file: the misses of each side, the files that hold the most first.
  const rAll = perFile.reduce((a, f) => a + f.rMiss, 0), pAll = perFile.reduce((a, f) => a + f.pMiss, 0);
  const top = [...perFile].sort((a, b) => (b.rMiss + b.pMiss) - (a.rMiss + a.pMiss)).slice(0, 12);
  const clean = perFile.filter((f) => f.rMiss === 0 && f.pMiss === 0).length;
  console.log(`\n  ===== per file: ${clean}/${perFile.length} files with no miss either way; the files with the most misses (recall misses of ${rAll}, precision misses of ${pAll}) =====`);
  for (const f of top) console.log(`  ${String(f.rMiss).padStart(4)} ${String(f.pMiss).padStart(4)}  (tsc ${f.t}, ours ${f.m})  ${f.file}`);
}
if (worst.length) {
  console.log(`\n  ===== sample divergences =====`);
  for (const w of worst) console.log(`  [${w.kind}] ${w.file} @${w.at}  «${w.msg}»`);
}
