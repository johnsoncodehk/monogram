// Error-MESSAGE parity gate for the EMITTED parser (the TS target's strict error: the recovery
// emission's `parseTotal(src, cstBuilder).strict`) against the RUNTIME INTERPRETER
// (createParser) — the oracle. The portable gates pin accept/reject parity and CSTs but not
// error text; this gate pins the text.
//
// Compared is the error where the strict parse stopped (the interpreter's ParseError.stopped): offset and reason must be EQUAL for
// every input both parsers reject. The related location (how far the parse read) is the engine's own and not compared.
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
  catch (e) { return (e as { stopped?: string }).stopped ?? (e as Error).message; }
}
// The TS target's strict error in the interpreter's message form: a lexer error is the strict
// lexer's message (tokenize's; strict must carry it unchanged); a parse error is `Parse error at
// offset N: reason`.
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
  return `Parse error at offset ${d.offset}: ${d.message}`;
}

function sweep(samples: { name: string; code: string }[]) {
  let bothReject = 0, mismatches = 0;
  const out: { name: string; oracle: string; emit: string }[] = [];
  for (const { name, code } of samples) {
    const o = errOf(oracle.parse, code);
    if (o === null) continue;
    if (o.includes('Maximum call stack')) continue; // oracle capacity, not a verdict
    const e = emittedErr(code);
    if (e === null) continue; // accept/reject parity is the portable-targets gates'
    bothReject++;
    if (o === e) continue;
    mismatches++; if (out.length < 10) out.push({ name, oracle: o, emit: e });
  }
  return { bothReject, mismatches, samples: out };
}

function report(label: string, r: ReturnType<typeof sweep>) {
  console.log(`${label}: both-reject ${r.bothReject}, primary mismatches ${r.mismatches}`);
  for (const s of r.samples) {
    console.log(`  ✗ ${s.name}`);
    console.log(`    oracle: ${s.oracle}`);
    console.log(`    emit:   ${s.emit}`);
  }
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
  console.error('✗ emitted reject messages diverge from the interpreter');
  process.exit(1);
}
console.log('✓ emitted reject messages ≡ interpreter (where the parse stopped)');
