// Error-MESSAGE parity gate for the EMITTED parser (the TS target's strict error: the recovery
// emission's `parseTotal(src, cstBuilder).strict`) against the RUNTIME INTERPRETER
// (createParser) — the oracle. The portable gates pin accept/reject parity and CSTs but not
// error text; this gate pins the text.
//
// The PRIMARY error (offset + reason) is the consumer-facing contract and must be EQUAL for
// every input both parsers reject. The related location (`the parse reached this far`; the
// interpreter's trailing `[farthest: …]` hint) is the parser's exploration HIGH-WATER mark and
// may differ: the engine also counts a guard's read of the next token, so it gives one where the
// interpreter gives none on some inputs (docs/TARGETS.md, "Total parsing"; accepted). A
// farthest-only difference is reported and counted, not failed: on master when this gate moved
// off jsTarget it was 2 in-repo and 78 external inputs (the retired emitted-JS parser's was 0 / 0).
//
// HARD gate = the in-repo corpus (test/emit-corpus.ts); the optional /tmp/ts-repo corpus
// is also swept when present. Corpus-free, so it runs in `npm run check` everywhere.
//
//   node test/emit-reject-messages.ts
import { createParser } from '../src/interpreter/interpreter.ts';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { inRepoCorpus, externalTsFiles } from './emit-corpus.ts';
import { readFileSync, writeFileSync } from 'fs';
import { scratchDir } from './scratch.ts';

const TMP = scratchDir('emit-reject-messages');

const grammar = (await import('../typescript.ts')).default;
const oracle = createParser(grammar);

const EMITTED = `${TMP}/emitted.mts`;
writeFileSync(EMITTED, cachedEmit('typescript.ts', tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
type Diag = { offset: number; end: number; message: string; related?: { offset: number; end: number } };
const emitted = (await import(EMITTED + '?v=' + Date.now())) as { parseTotal(s: string, b: unknown): { root: unknown; errors: Diag[]; strict?: Diag }; cstBuilder: unknown; tokenize(s: string): unknown };

function errOf(parse: (s: string) => unknown, code: string): string | null {
  try { parse(code); return null; }
  catch (e) { return (e as Error).message; }
}
// The TS target's strict error in the interpreter's message form: a lexer error is the strict
// lexer's message (tokenize's; strict must carry it unchanged); a parse error is `Parse error at
// offset N: reason`, its related location as the `[farthest: offset M near 'x']` hint.
// A lexer error the total lex stops at (an invalid escape in a template) gives no tree and that
// error as the one diagnostic, without strict (src/targets/target-ts.ts parseTotal).
function emittedErr(code: string): string | null {
  const t = emitted.parseTotal(code, emitted.cstBuilder);
  const d = t.strict;
  const lex = errOf(emitted.tokenize, code);
  if (lex !== null) {
    const carried = d ?? (t.root === null && t.errors.length === 1 ? t.errors[0] : undefined);
    return carried?.message === lex ? lex : `strict ${JSON.stringify(carried)} is not tokenize's error ${lex}`;
  }
  if (d === undefined) return null;
  const far = d.related ? ` [farthest: offset ${d.related.offset} near '${code.slice(d.related.offset, d.related.end)}']` : '';
  return `Parse error at offset ${d.offset}: ${d.message}${far}`;
}

const FARTHEST = / \[farthest: .*\]$/;
const primary = (m: string) => m.replace(FARTHEST, '');

function sweep(samples: { name: string; code: string }[]) {
  let bothReject = 0, mismatches = 0, farthestOnly = 0;
  const out: { name: string; oracle: string; emit: string }[] = [];
  const fout: { name: string; oracle: string; emit: string }[] = [];
  for (const { name, code } of samples) {
    const o = errOf(oracle.parse, code);
    if (o === null) continue;
    if (o.includes('Maximum call stack')) continue; // oracle capacity, not a verdict
    const e = emittedErr(code);
    if (e === null) continue; // accept/reject parity is the portable-targets gates'
    bothReject++;
    if (o === e) continue;
    if (primary(o) === primary(e)) { farthestOnly++; if (fout.length < 5) fout.push({ name, oracle: o, emit: e }); continue; }
    mismatches++; if (out.length < 10) out.push({ name, oracle: o, emit: e });
  }
  return { bothReject, mismatches, farthestOnly, samples: out, fsamples: fout };
}

function report(label: string, r: ReturnType<typeof sweep>) {
  console.log(`${label}: both-reject ${r.bothReject}, primary mismatches ${r.mismatches}, farthest-only ${r.farthestOnly}`);
  for (const s of r.samples) {
    console.log(`  ✗ ${s.name}`);
    console.log(`    oracle: ${s.oracle}`);
    console.log(`    emit:   ${s.emit}`);
  }
  for (const s of r.fsamples) console.log(`  ~ farthest-only: ${s.name} (oracle ${primary(s.oracle) === s.oracle ? '' : 'hint'} differs only in the exploration hint)`);
}

// ── 1) HARD gate: in-repo corpus ──
const r1 = sweep(inRepoCorpus());
report('in-repo corpus', r1);

// ── 2) Optional breadth: external corpus ──
const ext = externalTsFiles();
let extMismatch = 0;
if (ext.length) {
  const samples = ext.map((f) => { try { return { name: f, code: readFileSync(f, 'utf8') }; } catch { return null; } }).filter(Boolean) as { name: string; code: string }[];
  const r2 = sweep(samples);
  report(`external corpus (${samples.length} files)`, r2);
  extMismatch = r2.mismatches;
} else {
  console.log('external corpus (/tmp/ts-repo) absent — in-repo gate only');
}

if (r1.mismatches + extMismatch > 0) {
  console.error('✗ emitted reject messages diverge from the interpreter (primary error)');
  process.exit(1);
}
console.log('✓ emitted reject messages ≡ interpreter (primary error; farthest-exploration hint may differ — see header)');
