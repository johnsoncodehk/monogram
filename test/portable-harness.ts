// The shared harness of the portable-targets gates: the TARGET-AGNOSTIC emitter (issue #6) —
// `emitParser(grammar, target)` derives a parser in EACH target language that accepts/rejects the
// same inputs the interpreter (createParser) does. The agnosticism proof by EXECUTION: every
// grammar of test/portable-cases.ts is rendered to TypeScript, Go, and Rust; the Go/Rust sources
// are COMPILED and RUN, and each parser's outcome is compared against the createParser oracle.
//
// The gates check ACCEPT/REJECT PARITY and, on each accepted input, the CST byte for byte: every
// target's default CST is the oracle's (every token a leaf, punctuation included), read in the
// oracle's form (cstInOracleForm: canonical JSON, offsets in UTF-16 units).
//
// The checks are split into classes, one gate (one process) each, run in parallel by
// test/check.ts; this module is what they share:
//   - test/portable-lists.ts     the hand-written accept/reject lists, tok-spans, the Unicode corpus, the default-prefix property
//                                of the recovery emission, the empty-entry refusal;
//   - test/portable-edits.ts     edited ≡ fresh: exhaustive one-character edits and the edit
//                                sessions (token alignment, reuse, fast ≡ validated);
//   - test/portable-corpus.ts    the PARITY CORPUS (test/parity-corpus.ts): verdict, CST,
//                                token stream, literal ids, the Doc path;
//   - test/portable-recovery.ts  total parsing (parseTotal) on the corpus and a mutation corpus.
// A class may run a subset of the grammars (`--grammars=a,b`, or PORTABLE_GRAMMARS=a,b), which is
// how check.ts shards the long ones.
//
// BUILD ONCE, RUN MANY: the compiled Go and Rust runners live in a build cache shared by every
// class and every run (`buildCache` below): an entry is keyed by the sha-256 of everything the
// build reads (the emitted sources, the build command, the toolchain's version), so a hit is
// the same binary a fresh build would give. Two processes that need the same entry build it once:
// one takes the entry's lock, the other builds something else meanwhile and then waits.
//
// Go/Rust toolchains are optional: a missing `go`/`rustc` is logged and skipped (the TS
// rendering, which needs only node, always runs).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createParser } from '../src/interpreter/interpreter.ts';
import { compileTokenizer, lexSpecOf } from '../src/interpreter/lexer.ts';
import { slashFormsOf } from '../src/grammar/grammar-analysis.ts';
import { tokenGates } from '../src/grammar/grammar-utils.ts';
import { lexReadsGoal } from '../src/ir/parser-ir.ts';
import { RI_LEVELS } from '../src/ir/recovery-family.ts';
import { lexAsOf } from './recovery-contract.ts';
import { emitParser, type EmitOptions, type Target } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { goTarget } from '../src/targets/target-go.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { asGoMain } from './go-main.ts';
import { parityInputs, type Tok } from './parity-corpus.ts';
import { goBuild, scratchDir } from './scratch.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { CASES, type Case } from './portable-cases.ts';
import { CHECK_TARGETS, QUICK, QUICK_GO } from './check-targets.ts';
import { cachedEmit } from './emit-cache.ts';
import { ROOT as ROOT_DIR } from './gate-deps.ts';
import { buildAll, buildKey, GO_VERSION, RUSTC_PATH, RUSTC_PATH_FLAGS, RUSTC_VERSION, type Build, RUSTC_LINTS, judgeEmittedRust } from './build-cache.ts';
export { buildAll, buildKey, type Build };

export { CASES, type Case };

/** The failure count of the running class: every check adds to it; `finish` exits on it. */
export const gate = { failures: 0 };

// The element-region grammars' cases may be run alone: --grammars=a,b or PORTABLE_GRAMMARS=a,b;
// check.ts shards a class this way; without it a class runs every case).
export const ONLY = (process.argv.find((a) => a.startsWith('--grammars='))?.slice('--grammars='.length) ?? process.env.PORTABLE_GRAMMARS)?.split(',');
// Likewise PORTABLE_TARGETS=go,rust: which compiled targets run (TypeScript always does); and
// CHECK_TARGETS (test/check-targets.ts), set by `check.ts --changed`, narrows them further.
const PORTABLE_ONLY = process.env.PORTABLE_TARGETS?.split(',');
export const TARGETS_ONLY = PORTABLE_ONLY || CHECK_TARGETS ? ['go', 'rust'].filter((t) => (!PORTABLE_ONLY || PORTABLE_ONLY.includes(t)) && (!CHECK_TARGETS || CHECK_TARGETS.includes(t))) : undefined;

// tsc's JSX conformance cases (each `// @filename` part one input), when the pinned corpus is present.
export const JSX_GRAMMARS = new Set(['typescriptreact', 'javascriptreact']);
export const JSX_CORPUS = '/tmp/ts-repo/tests/cases/conformance/jsx';
export function jsxCorpus(): string[] {
  if (!existsSync(JSX_CORPUS)) { console.log(`  (no ${JSX_CORPUS}: the JSX conformance parity inputs are skipped)`); return []; }
  return readdirSync(JSX_CORPUS, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort().flatMap((f) => readFileSync(`${JSX_CORPUS}/${f}`, 'utf8').split(/^\/\/\s*@filename:.*$/im));
}
export const sortKeys = (o: unknown): unknown =>
  Array.isArray(o) ? o.map(sortKeys)
  : (o && typeof o === 'object') ? Object.fromEntries(Object.keys(o as object).sort().map((k) => [k, sortKeys((o as Record<string, unknown>)[k])]))
  : o;
export const canon = (o: unknown) => JSON.stringify(sortKeys(o));

// Each UTF-8 byte offset of src (and its end) -> its UTF-16 unit offset. A byte inside a character is no offset a correct parser
// gives: it maps to a fraction, equal to no unit offset, so that a comparison fails there instead of rounding the fault away.
export function utf16Offsets(src: string): number[] {
  const u16: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src.codePointAt(i)!;
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    for (let k = 0; k < n; k++) u16.push(i + k / 8);
    if (c >= 0x10000) i++;
  }
  u16.push(src.length);
  return u16;
}
/** A runner's CST JSON in the oracle's form: canonical, offsets in UTF-16 units (`utf8`: the
 *  runner's are UTF-8 bytes, Go / Rust), so it compares with the oracle's byte for byte. */
export function cstInOracleForm(cst: string, src: string, utf8: boolean): string {
  if (!utf8) return canon(JSON.parse(cst));
  const u16 = utf16Offsets(src);
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, (k === 'offset' || k === 'end') && typeof v === 'number' ? u16[v] : walk(v)]));
    return x;
  };
  return canon(walk(JSON.parse(cst)));
}

export const TMP = scratchDir('portable-targets');
export const have = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: 'pipe' }); return true; } catch { return false; } };
export const HAS_GO = have('go', ['version']);
export const HAS_RUST = have('rustc', ['--version']);
if (!HAS_GO) console.log('  go: (toolchain absent — skipped)');
if (!HAS_RUST) console.log('  rust: (toolchain absent — skipped)');

// Each variant says the other's field is absent, so a reader may ask either variant for it.
export type Outcome = { ok: true; cst: string; err?: undefined } | { ok: false; err?: string; stop?: string; stopped?: string; at?: number; cst?: undefined };
// A native runner under an address limit: a parser that allocates without end fails its own check in seconds, and the machine stays up.
// (sh sets it: Node has no option for it. A system that has no such limit runs without.) The largest runner of the edit fuzz takes 0.5 GB.
const NATIVE_KB = 4 << 20;
function spawnNative(cmd: string, args: string[], opts: { input: string; encoding: 'utf8'; maxBuffer?: number }) {
  return spawnSync('sh', ['-c', `ulimit -v ${NATIVE_KB} 2>/dev/null; exec "$0" "$@"`, cmd, ...args], opts);
}
export function runProc(cmd: string, args: string[], src: string): Outcome {
  const r = spawnNative(cmd, args, { input: src, encoding: 'utf8', maxBuffer: 32 << 20 });
  if (r.status !== 0) return { ok: false, err: (r.stderr ?? '').replace(/\n$/, '') };
  try { return { ok: true, cst: canon(JSON.parse(r.stdout)) }; }
  catch { return { ok: false, err: 'bad json' }; }
}
export function runTokSpans(cmd: string, args: string[], src: string): string | null {
  const r = spawnNative(cmd, args, { input: src, encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout;
}
// A native runner's `batch` mode: NUL-separated inputs in, one line per input out — the CST
// JSON, or "!" and the message of the error. An input holding a NUL
// cannot travel that way and runs alone.
export function runBatch(cmd: string, srcs: string[], goal?: string, entry?: string): Outcome[] {
  const sent = srcs.filter((s) => !s.includes('\0'));
  const r = spawnNative(cmd, [...(entry !== undefined ? ['batch-entry', entry] : ['batch']), ...(goal !== undefined ? [goal] : [])], { input: sent.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== sent.length + 1) {
    throw new Error(`${cmd} batch: exit ${r.status}, ${lines.length - 1} lines for ${sent.length} inputs\n${(r.stderr ?? '').slice(0, 2000)}`);
  }
  let li = 0;
  return srcs.map((src): Outcome => {
    if (src.includes('\0')) return runProc(cmd, [], src);
    const line = lines[li++];
    if (line.startsWith('!')) return { ok: false, err: line.slice(1) };
    return { ok: true, cst: canon(JSON.parse(line)) };
  });
}
export type Align = { oldN: number; newN: number; prefix: number; suffix: number; relexed?: number; reused?: number; streamEq?: boolean; treeEq?: boolean };
export type EditOutcome = Outcome & { align?: Align };
export function parseAlignStderr(stderr: string): Align | undefined {
  for (const line of stderr.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { return JSON.parse(t) as Align; } catch { /* keep scanning */ }
  }
  return undefined;
}
export function runEditSession(cmd: string, args: string[], json: string): EditOutcome {
  const r = spawnNative(cmd, args, { input: json, encoding: 'utf8', maxBuffer: 32 << 20 });
  const align = parseAlignStderr(r.stderr ?? '');
  if (r.status !== 0) return { ok: false, align, err: r.stderr ?? '' };
  try {
    return { ok: true, cst: canon(JSON.parse(r.stdout)), align };
  } catch { return { ok: false, align, err: 'bad json' }; }
}

// A native runner's `batch-edit-session` mode: the payloads NUL-separated in, one line per session
// out (its alignment JSON or nothing, a tab, its CST JSON or "-"). A session that panicked ("!")
// runs again alone in the one-session mode, which reports it as it always did; so does every
// session when the batch process itself fails. PORTABLE_EDIT_COMPARE=1 runs every session both
// ways and throws on the first one whose outcome differs (the proof that batching changes nothing).
export function editSessionBatch(cmd: string, jsons: string[], fast: boolean): EditOutcome[] {
  const one = (json: string) => runEditSession(cmd, [fast ? 'edit-session-fast' : 'edit-session'], json);
  const r = spawnNative(cmd, [fast ? 'batch-edit-session-fast' : 'batch-edit-session'], { input: jsons.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== jsons.length + 1) return jsons.map(one);
  const out = jsons.map((json, i): EditOutcome => {
    const line = lines[i]!;
    if (line === '!') return one(json);
    const tab = line.indexOf('\t');
    const align = tab > 0 ? JSON.parse(line.slice(0, tab)) as Align : undefined;
    const cst = line.slice(tab + 1);
    return cst === '-' ? { ok: false, align } : { ok: true, cst: canon(JSON.parse(cst)), align };
  });
  if (process.env.PORTABLE_EDIT_COMPARE === '1') {
    const key = (o: EditOutcome) => JSON.stringify([o.ok, o.ok ? o.cst : null, o.align ?? null]);
    jsons.forEach((json, i) => { if (key(out[i]!) !== key(one(json))) throw new Error(`${cmd} batch-edit-session differs from edit-session on session ${i}: ${json.slice(0, 200)}`); });
    console.log(`  (PORTABLE_EDIT_COMPARE: ${jsons.length} sessions of ${cmd} ≡ in both modes)`);
  }
  return out;
}

// The ts target's library runs in this process: one module load per grammar instead of one
// node start per input. Go/Rust run their emitted CLI runner per input (a native start is ~1 ms).
export type TsDoc = { edit(edits: { start: number; end: number; text: string }[]): unknown; align(): unknown; root(): unknown };
export type TsLib = {
  parse(src: string, opts?: { goal?: string; entry?: string }): unknown; tokenize(src: string): { kind: string; text: string; nl: boolean; lid: number; off: number; end: number }[];
  tokenizeTotal?(src: string): { kind: string; text: string; nl: boolean; lid: number; off: number; end: number }[];
  trivia(src: string, a: number, b: number): number[]; TRIVIA_KINDS: readonly string[];
  createDoc(src: string, opts?: { validate?: boolean; builder?: unknown; goal?: string }): TsDoc;
  __lexTotalAs?(src: string, forms: [number, boolean][]): ReturnType<TsLib['tokenize']>;
  __mended?(): boolean;
  /** tok-spans in process (TS_TOK_SPANS). */
  __tok_spans(src: string): string | null;
  parseTotal(src: string, builder: unknown, opts?: { goal?: string }): TsTotal;
  parseWith(src: string, builder: unknown): unknown;
  parseInterpreted(src: string, builder: unknown, depth: number): { root: unknown; steps: number };
  lastTotalWork(): { steps: number; attempts: number; maxAttempts: number; scanned: number };
  cstBuilder: unknown;
  createTotalDoc(src: string, opts?: { validate?: boolean; goal?: string }): TsTotalDoc;
};
export type TsTotalDoc = {
  edit(edits: { start: number; end: number; text: string }[]): void; text(): string;
  tokens(): { off: number; end: number; kid: number; lid: number; nl: boolean }[]; lexDiagnostics(): { offset: number; end: number; message: string }[];
  lexError(): { offset: number } | null; align(): { relexed: number; reused: number; streamEq?: boolean; treeEq?: boolean } | null;
  root(): unknown; errors(): TsTotal['errors']; strict(): TsTotal['errors'][number] | undefined;
};
// A total document's state (the emit option `recovery`: createTotalDoc / NewTotalDoc / TotalDoc),
// after its creation and after each edit batch: tokens relexed (-1 at creation), the offset of the
// error the total lex stops at (-1: none), its tokens as flat (off, end, kid, lid, nl 0/1) runs, its
// lexer diagnostics as [off, end, message], its own validation (tokens ≡ a fresh total lex's); its
// tree (canonical CST JSON, offsets in the target's units; null: none), its diagnostics and strict
// error as parseTotal's rows (Total), and the top-level entries the edit reused (-1 at creation).
export type TotalState = { r: number; e: number; t: number[]; d: [number, number, string][]; s: boolean; x: string | null; g: DiagRow[]; p: DiagRow | null; u: number };
const diagRow = (e: TsTotal['errors'][number]): DiagRow => [e.offset, e.end, e.message, e.related?.offset ?? -1, e.related?.end ?? -1, e.related?.message ?? ''];
function tsTotalState(d: TsTotalDoc, r: number, s: boolean, u: number): TotalState {
  const st = d.strict();
  return { r, e: d.lexError()?.offset ?? -1, t: d.tokens().flatMap((k) => [k.off, k.end, k.kid, k.lid, k.nl ? 1 : 0]), d: d.lexDiagnostics().map((g) => [g.offset, g.end, g.message]), s, x: d.root() === null ? null : canon(d.root()), g: d.errors().map(diagRow), p: st ? diagRow(st) : null, u };
}
export function tsTotalEdit(lib: TsLib, json: string): TotalState[] {
  const { init, batches, goal } = JSON.parse(json) as { init: string; batches: [number, number, string][][]; goal?: string };
  const d = lib.createTotalDoc(init, { validate: true, ...(goal !== undefined ? { goal } : {}) });
  const out = [tsTotalState(d, -1, true, -1)];
  for (const b of batches) {
    try { d.edit(b.map(([start, end, text]) => ({ start, end, text }))); } catch (e) { if (!editRejected(e)) throw e; }
    const a = d.align()!;
    // (treeEq: the TypeScript document's own comparison of its tree, diagnostics and strict error with a fresh parseTotal)
    out.push(tsTotalState(d, a.relexed, a.streamEq === true && a.treeEq !== false, a.reused));
  }
  return out;
}
// A native runner's batch-total-edit mode: the payloads NUL-separated in, one line per session out
// (its tree as the runner's CST JSON, canonicalised here).
export function totalEditBatch(cmd: string, jsons: string[]): TotalState[][] {
  const r = spawnNative(cmd, ['batch-total-edit'], { input: jsons.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== jsons.length + 1) throw new Error(`${cmd} batch-total-edit: exit ${r.status}, ${lines.length - 1} lines for ${jsons.length} sessions\n${(r.stderr ?? '').slice(0, 2000)}`);
  return lines.slice(0, -1).map((l) => (JSON.parse(l) as TotalState[]).map((st) => ({ ...st, x: st.x === null || st.x === '' ? null : canon(JSON.parse(st.x)), p: st.p ?? null })));
}
// tok-spans in process: the same builder as the TS runner's `tok-spans` mode (reading the parser
// cursor, pos, from inside the module), returning what that mode prints, or null where it
// fails; so the TypeScript target needs no node process per input.
export const TS_TOK_SPANS = `
export const __tok_spans = (src: string): string | null => {
  type _Span = { name: string; s: number; e: number; kids: _Span[] };
  let _root: _Span | null;
  try {
    _root = parseWith<_Span>(src, {
      leaf: (tokenType) => ({ name: tokenType, s: pos, e: pos + 1, kids: [] }),
      node: (rule, children) => ({ name: rule, s: children.length > 0 ? children[0]!.s : pos, e: pos, kids: children }),
    });
  } catch { return null; }
  if (_root === null) return null;
  let out = '';
  for (const k of _root.kids) out += k.name + '\\t' + k.s + '\\t' + k.e + '\\n';
  return out + 'total\\t0\\t' + pos + '\\n';
};
`;
// A builder that keeps nothing but shifts, so a ts Doc given it takes the builder engine.
export const TS_PROBE_BUILDER = { leaf: () => 1, node: () => 1, shift: (h: number) => h };
/** The interpreter's error as an emitted parse() gives it: for a template's invalid escape, the place the parse stopped at (docs/TARGETS.md). */
export const parseErr = (e: unknown) => { const c = (e as Error).cause; return errText(c instanceof Error ? c : e); };
export const errText = (e: unknown) => String((e as Error)?.message ?? e);
export function tsRun(lib: TsLib, src: string, goal?: string, entry?: string): Outcome {
  try {
    const root = goal !== undefined ? lib.parse(src, { goal }) : entry !== undefined ? lib.parse(src, { entry }) : lib.parse(src);
    return { ok: true, cst: canon(root) };
  } catch (e) { return { ok: false, err: errText(e) }; }
}
export function tsEditSession(lib: TsLib, json: string, fast: boolean): EditOutcome {
  let doc: TsDoc, a: unknown;
  try {
    const { init, batches, goal } = JSON.parse(json) as { init: string; batches: EditBatch[]; goal?: string };
    doc = lib.createDoc(init, { validate: !fast, ...(goal !== undefined ? { goal } : {}) });
    for (const batch of batches) {
      try { doc.edit(batch.map(([start, end, text]) => ({ start, end, text }))); } catch (e) { if (!editRejected(e)) throw e; }
    }
    a = doc.align();
  } catch (e) { return { ok: false, err: errText(e) }; }
  // Through JSON, as the CLI runner reports it: a field left undefined is absent.
  const align = a ? JSON.parse(JSON.stringify(a)) as Align : undefined;
  try {
    const root = doc.root();
    return root === null ? { ok: false, align } : { ok: true, cst: canon(root), align };
  } catch (e) { return { ok: false, align, err: errText(e) }; }
}

// Two CSTs equal, walked with an explicit stack (a deep tree: test/portable-edits.ts DEEP): null, or where they differ.
function sameCst(a: unknown, b: unknown): string | null {
  type N = { rule?: string; tokenType?: string; offset: number; end: number; children?: N[] };
  const st = [a as N | null, b as N | null];
  while (st.length > 0) {
    const y = st.pop()!, x = st.pop()!;
    if (x === null || y === null) return x === y ? null : 'one of the trees is missing';
    if (x.rule !== y.rule || x.tokenType !== y.tokenType || x.offset !== y.offset || x.end !== y.end || x.children?.length !== y.children?.length) return `the trees differ at offset ${x.offset}`;
    for (let i = 0; i < (x.children?.length ?? 0); i++) st.push(x.children![i]!, y.children![i]!);
  }
  return null;
}
export function tsDeepEdit(lib: TsLib, json: string, final: string): string | null {
  try {
    const { init, batches } = JSON.parse(json) as { init: string; batches: EditBatch[] };
    const doc = lib.createDoc(init, { validate: false });
    for (const batch of batches) doc.edit(batch.map(([start, end, text]) => ({ start, end, text })));
    return sameCst(doc.root(), lib.parse(final));
  } catch (e) { return errText(e); }
}
// The same through a native runner: the validated document's own comparison (treeEq) and its tree's JSON against a
// fresh run's, byte for byte (the runner's own writer both times).
const crashLine = (stderr: string | null): string => { const ls = (stderr ?? '').split('\n'); return (ls.find((l) => /overflow|exceeds|fatal|panic/.test(l)) ?? ls.filter(Boolean).at(-1) ?? '').slice(0, 300); };
export function nativeDeepEdit(bin: string, json: string, final: string): string | null {
  const e = spawnNative(bin, ['edit-session'], { input: json, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (e.status !== 0) return `edit-session: exit ${e.status ?? e.signal}: ${crashLine(e.stderr)}`;
  if (parseAlignStderr(e.stderr ?? '')?.treeEq !== true) return 'the edited tree is not a fresh parse\'s (treeEq)';
  const f = spawnNative(bin, [], { input: final, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (f.status !== 0) return `fresh parse: exit ${f.status ?? f.signal}: ${crashLine(f.stderr)}`;
  return e.stdout === f.stdout ? null : 'the edited tree\'s JSON is not a fresh parse\'s';
}

// A token stream as JSON rows [kind, text, newline-before, lid], or null for a lexer error.
export type TokStream = string | null;
/** The rows without their lid: what the oracle lexer (which has no literal ids) also gives. */
export const unLid = (t: TokStream): TokStream => (t === null || t === 'NUL' ? t : JSON.stringify((JSON.parse(t) as unknown[][]).map((r) => r.slice(0, 3))));
export function tokBatch(cmd: string, srcs: string[]): TokStream[] {
  const sent = srcs.filter((s) => !s.includes('\0'));
  const r = spawnNative(cmd, ['batch-tokens'], { input: sent.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== sent.length + 1) {
    throw new Error(`${cmd} batch-tokens: exit ${r.status}, ${lines.length - 1} lines for ${sent.length} inputs\n${(r.stderr ?? '').slice(0, 2000)}`);
  }
  let li = 0;
  return srcs.map((src): TokStream => {
    if (src.includes('\0')) return 'NUL';
    const line = lines[li++];
    return line.startsWith('!') ? null : JSON.stringify(JSON.parse(line));
  });
}
export const tsTokens = (lib: TsLib, src: string): TokStream => {
  try { return JSON.stringify(lib.tokenize(src).map((t) => [t.kind, t.text, t.nl, t.lid])); } catch { return null; }
};
// The Doc path: each input typed into an empty Doc in one edit, so the whole text is parsed from
// tokens the Doc rebuilds from its metadata. One outcome per input (a rejection carries no message).
export function docBatch(cmd: string, mode: string, srcs: string[]): (string | null)[] {
  const sent = srcs.filter((s) => !s.includes('\0'));
  const r = spawnNative(cmd, [mode], { input: sent.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== sent.length + 1) {
    throw new Error(`${cmd} ${mode}: exit ${r.status}, ${lines.length - 1} lines for ${sent.length} inputs\n${(r.stderr ?? '').slice(0, 2000)}`);
  }
  let li = 0;
  return srcs.map((src) => (src.includes('\0') ? 'NUL' : lines[li++]!));
}
export const docOutcomes = (lines: (string | null)[]): Outcome[] => lines.map((l) => (l === '-' || l === null ? { ok: false } : l === 'NUL' ? { ok: false, err: 'NUL' } : { ok: true, cst: canon(JSON.parse(l)) }));
export const verdicts = (lines: (string | null)[]): (boolean | null)[] => lines.map((l) => (l === 'NUL' ? null : l === '+'));
export function tsDoc(lib: TsLib, src: string, builder: boolean): { ok: boolean; cst?: string } {
  try {
    const doc = builder ? lib.createDoc('', { builder: TS_PROBE_BUILDER }) : lib.createDoc('');
    doc.edit([{ start: 0, end: 0, text: src }]);
    const root = doc.root();
    return root === null ? { ok: false } : builder ? { ok: true } : { ok: true, cst: canon(root) };
  } catch { return { ok: false }; }
}

export type Runner = {
  label: string;
  run: (src: string) => Outcome;
  /** The demand re-parses so far (the TS library's demandRestarts; a grammar with a demand context). */
  demandRestarts?: () => { restarts: number; overBound: number } | undefined;
  /** `run` over a whole corpus: one outcome per input, in order (goal: each parsed in that goal, Case.goals; entry: as that rule, Case.entries). */
  batch: (srcs: string[], goal?: string, entry?: string) => Outcome[];
  /** The lexer alone over a whole corpus. */
  tokens: (srcs: string[]) => TokStream[];
  /** Each input typed into an empty CST Doc ("-" rejected, else its CST JSON). */
  doc: (srcs: string[]) => Outcome[];
  /** The same through the builder Doc, where the target has one apart from the CST Doc: accepted or not. */
  docBuilder?: (srcs: string[]) => (boolean | null)[];
  edit: (json: string, fast: boolean) => EditOutcome;
  /** A deep tree's edit session (test/portable-edits.ts DEEP), the document not validated: null when its tree is a
   *  fresh parse's of `final`, else what went wrong. Compared without a recursion: the tree is as deep as its text. */
  deepEdit: (json: string, final: string) => string | null;
  /** `edit` over many sessions: one outcome per payload, in order (Go / Rust: one process for all). */
  editBatch: (jsons: string[], fast: boolean) => EditOutcome[];
  /** tok-spans: the runner's process mode, or `run` in process (TypeScript). */
  spans: { cmd: string; args: string[]; run?: (src: string) => string | null };
  /** Doc.edit offsets are UTF-8 bytes (go/rust), not UTF-16 units (ts). */
  utf8Edits: boolean;
  /** (Rust: the gates' build is unoptimised) `run` with the main thread's stack limited to `kb` KiB. */
  runOnStack?: (src: string, kb: number) => Outcome;
  /** parseTotal over a whole corpus (the emit option `recovery`): its verdict and diagnostics, offsets in the target's units. */
  total: (srcs: string[], goal?: string) => Total[];
  /** Edit sessions through the total document (the emit option `recovery`): its state after creation and after each batch. */
  totalEdit: (jsons: string[]) => TotalState[][];
  /** The trivia (comments) of each text, every gap between its tokens walked (EmitOptions.trivia). */
  trivia?: (srcs: string[]) => (TriviaRow[] | null)[];
  /** The strict interpreter (recovery-family.ts) over a whole corpus, `depth` rule levels interpreted. */
  interp: (srcs: string[], depth: number) => Interp[];
  /** (TS target) the target's tokens of src (kind '' for punctuation; lid 0: no literal), or null on a lexer error. */
  lexToks?: (src: string) => { off: number; end: number; kind: string; text: string; lid: number }[] | null;
  /** (TS target) the tokens total parsing reads (tokenizeTotal: a total lex), or null where none is emitted or it stops. */
  /** (forms: slashes read as said, by offset; true: the regex token) */
  // (forms: as the recovering parse reads it, recovery-contract.ts lexAsOf; none: the lexer's own reading)
  lexTotal?: (src: string, forms?: [number, boolean][]) => { off: number; end: number; kind: string; text: string; lid: number }[] | null;
};
// One parseTotal outcome: accepted (a tree and no diagnostic), whether it gave a tree, each
// diagnostic as [off, end, message, relOff, relEnd, relMessage] (relOff -1: no related location),
// the tree (canonical CST JSON), and the work a recovery took (interpreted steps, attempts).
export type DiagRow = [number, number, string, number, number, string];
export type Total = { ok: boolean; root: boolean; errors: DiagRow[]; cst?: string; steps: number; attempts: number; maxAttempts: number; strict: DiagRow | null; scanned: number };
export function totalBatch(cmd: string, srcs: string[], goal?: string): Total[] {
  const sent = srcs.filter((s) => !s.includes('\0'));
  const r = spawnNative(cmd, ['batch-total', ...(goal !== undefined ? [goal] : [])], { input: sent.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== sent.length + 1) throw new Error(`${cmd} batch-total: exit ${r.status}, ${lines.length - 1} lines for ${sent.length} inputs\n${(r.stderr ?? '').slice(0, 2000)}`);
  let li = 0;
  return srcs.map((src): Total => {
    if (src.includes('\0')) return { ok: false, root: false, errors: [[0, 0, 'NUL', -1, -1, '']], steps: 0, attempts: 0, maxAttempts: 0, strict: null, scanned: 0 };
    const [root, errors, cst, steps, attempts, maxAttempts, strict, scanned] = JSON.parse(lines[li++]!) as [boolean, DiagRow[], string, number, number, number, DiagRow | null, number];
    return { ok: root && errors.length === 0, root, errors, cst: root ? canon(JSON.parse(cst)) : undefined, steps, attempts, maxAttempts, strict: strict ?? null, scanned };
  });
}
// One interpreted parse: its verdict, its tree (the CST JSON, as `batch` gives it), the steps it
// interpreted, and (TS) the leaves the builder was offered by it and by the native parse. The recovery
// interpreter tries every led; the native parse does not try one whose start failed in the led before it
// (parser-ir.ts ledStarts), so `every`, the same parser with every led tried, offers the native leaves for a run interpreted at all levels.
export type Interp = { ok: boolean; cst?: string; steps: number; leaves?: [number, number] };
// Kept calls (candmemo.algo.ts) are not read again, and an interpreted run keeps none: natively none is kept either then (`unkept`).
const unkept = (src: string): string => src.replace(/(function cfmBegin\(\): void \{\n[^\n]*\n)/, '$1  return;\n');
export const everyLed = (src: string): string => unkept(src).replace(/(function cfmRetry\(m: number\): boolean \{)/, '$1 if (m >= -1) return true;');
export function tsInterp(lib: TsLib, src: string, depth: number, every: TsLib = lib): Interp {
  let leaves = 0;
  const b = lib.cstBuilder as { leaf: (...a: unknown[]) => unknown; node: (...a: unknown[]) => unknown };
  const counting = { leaf: (...a: unknown[]) => { leaves++; return b.leaf(...a); }, node: (...a: unknown[]) => b.node(...a) };
  try { every.parseWith(src, counting); } catch { /* a lexer error: no parse, and parseInterpreted rejects it */ }
  const native = leaves;
  leaves = 0;
  try {
    const r = lib.parseInterpreted(src, counting, depth);
    return { ok: r.root !== null, cst: r.root === null ? undefined : canon(r.root), steps: r.steps, leaves: [native, leaves] };
  } catch (e) { return { ok: false, cst: errText(e), steps: -1 }; }
}
export function interpBatch(cmd: string, srcs: string[], depth: number): Interp[] {
  const sent = srcs.filter((s) => !s.includes('\0'));
  const r = spawnNative(cmd, ['batch-interp', String(depth)], { input: sent.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== sent.length + 1) throw new Error(`${cmd} batch-interp: exit ${r.status}, ${lines.length - 1} lines for ${sent.length} inputs\n${(r.stderr ?? '').slice(0, 2000)}`);
  let li = 0;
  return srcs.map((src): Interp => {
    if (src.includes('\0')) return { ok: false, steps: 0 };
    const [ok, steps, cst] = JSON.parse(lines[li++]!) as [boolean, number, string];
    return ok ? { ok, steps, cst: canon(JSON.parse(cst)) } : { ok, steps };
  });
}
type TsDiag = { offset: number; end: number; message: string; related?: { offset: number; end: number; message: string } };
export type TsTotal = { root: unknown; errors: TsDiag[]; strict?: TsDiag };
export function tsTotal(lib: TsLib, src: string, goal?: string): Total {
  const t = lib.parseTotal(src, lib.cstBuilder, goal !== undefined ? { goal } : undefined);
  const w = lib.lastTotalWork();
  const row = (e: TsTotal['errors'][number]): DiagRow => [e.offset, e.end, e.message, e.related?.offset ?? -1, e.related?.end ?? -1, e.related?.message ?? ''];
  return { ok: t.root !== null && t.errors.length === 0, root: t.root !== null, cst: t.root === null ? undefined : canon(t.root), errors: t.errors.map(row), steps: w.steps, attempts: w.attempts, maxAttempts: w.maxAttempts, strict: t.strict ? row(t.strict) : null, scanned: w.scanned };
}
// The trivia of a text, every gap between its tokens walked (EmitOptions.trivia): [kind index, start,
// end] per span, offsets in UTF-16 units whatever the target's; null on a lexer error.
export type TriviaRow = [number, number, number];
export function tsTrivia(lib: TsLib, src: string): TriviaRow[] | null {
  let toks;
  try { toks = lib.tokenize(src); } catch { return null; }
  const out: TriviaRow[] = [];
  let prev = 0;
  for (const t of [...toks, { off: src.length, end: src.length }]) {
    const tr = lib.trivia(src, prev, t.off);
    for (let i = 0; i < tr.length; i += 3) out.push([tr[i + 2]!, tr[i]!, tr[i + 1]!]);
    prev = t.end;
  }
  return out;
}
export function triviaBatch(cmd: string, srcs: string[]): (TriviaRow[] | null)[] {
  const sent = srcs.filter((s) => !s.includes('\0'));
  const r = spawnNative(cmd, ['batch-trivia'], { input: sent.join('\0'), encoding: 'utf8', maxBuffer: 1 << 30 });
  const lines = (r.stdout ?? '').split('\n');
  if (r.status !== 0 || lines.length !== sent.length + 1) throw new Error(`${cmd} batch-trivia: exit ${r.status}, ${lines.length - 1} lines for ${sent.length} inputs\n${(r.stderr ?? '').slice(0, 2000)}`);
  let li = 0;
  return srcs.map((src) => {
    if (src.includes('\0')) return null;
    const line = lines[li++]!;
    if (line === '!') return null;
    const u16 = utf16Offsets(src);
    const v = JSON.parse(line) as number[];
    const rows: TriviaRow[] = [];
    for (let i = 0; i < v.length; i += 3) rows.push([v[i + 2]!, u16[v[i]!]!, u16[v[i + 1]!]!]);
    return rows;
  });
}

export type EditBatch = [number, number, string][];
// A batch holding a malformed edit (relex-family.ts editRange: not a range of the text it applies
// to) is rejected whole and leaves the text as it was (the sessions' texts here are ASCII).
export const applyEdits = (init: string, batches: EditBatch[]): string => {
  let text = init;
  for (const batch of batches) {
    let t: string | null = text;
    for (const [start, end, repl] of batch) {
      if (!(Number.isInteger(start) && Number.isInteger(end) && 0 <= start && start <= end && end <= t.length)) { t = null; break; }
      t = t.slice(0, start) + repl + t.slice(end);
    }
    if (t !== null) text = t;
  }
  return text;
};
/** A document's edit that rejected a malformed edit (relex-family.ts editRange): the session goes on. */
export const editRejected = (e: unknown): boolean => e instanceof RangeError && e.message.startsWith('edit: ');

// ── Unicode on the real javascript grammar ──
// Every target accepts the oracle's non-ASCII inputs (no panic / no silent reject) with the same
// CST, byte for byte, rejects what it rejects with the same primary lexer message, and an edit next
// to a multi-byte character (go/rust Doc.edit offsets are UTF-8 bytes) ≡ a fresh parse.
export const UNICODE_ACCEPT: string[] = [
  // template head / middle / tail each carry non-ASCII
  'const head = `héllo`;',
  'const mid = `pré${x}süff`;',
  'const both = `頭${a}中${b}尾🎉`;',
  // comments
  '/* 多行注释 🚀 */\nconst a = 1;',
  '// кириллица коммент\nconst b = 2;',
  // string / regex
  'const s = "日本語🎉";',
  'const r = /[α-ω]+/u;',
  // CJK / emoji ZWJ / combining / 4-byte
  'const z = "👨‍👩‍👧‍👦";',
  'const c = "e\u0301";',
  'const u = "\u{1F600}";',
  'const mix = `café /* not comment */`;',
  'const line = "你好"; // 行尾é',
  // critical closed forms (guard against over-reject after unterminated fix)
  '/* abc */',
  '`cafe`',
  '"abc"',
  "const x = /* abc */ 1;",
  'const x = `cafe`;',
  'const x = "abc";',
  // Unicode whitespace between tokens (JS \s non-ASCII set) — interpreter skips these
  'const a =\u00A01;',              // NBSP
  'const b\u3000= 2;',              // ideographic space
  '\uFEFFconst c = 3;',             // BOM
  'const d\u2003=\u20024;',         // EM space / EN space
  'const e\u202F= 5;',              // narrow NBSP
  'const f\u1680= 6;',              // Ogham space mark
  'const g\u2000=\u200A7;',         // en-quad / hair space (range ends)
  // Unicode identifiers (ID_Start letters) — interpreter's \p{ID_Start} fallback
  'const \u03B1 = \u03B2;',         // α = β
  'const caf\u00E9 = 1;',           // precomposed é
  'const \u5909\u6570 = 42;',       // CJK identifier
  'let \u03C2 = \u03B1 + \u03B2;',  // Greek mix in expression
];

// Non-ASCII at and inside tokens, compared as token streams (kind, text, newline flag, literal id)
// in the parity corpus of the ECMAScript grammars: a lexer that tries at a non-ASCII byte only the
// candidates that can begin with one must still give the interpreter's tokens.
export const NON_ASCII_LEX: string[] = [
  ...UNICODE_ACCEPT,
  'a\u2028b', 'a\u2029b', 'x\u00A0=\u00A0y;', '\uFEFFx\uFEFF;', 'a\u2028\u2029\u3000b', 'return\u2028x;',
  '/* é\u2028 */ x', '/* 日本 */ x\n// é\u2029\ny', '// a\u2028\nb', '/** ドキュメント\u2029 */ y', '/* — ’ … */ z', '// — ’ …\nz',
  'const r = /日本語/u.test(s);', 'x = a / 日 / b;', 'const t = `日本${変数}語 😀`;', "s = '日本\\'語' + \"é\";",
  'const 変数 = 関数(引数, ŉame);', 'let café = naïve + résumé;', 'é', '😀', 'a\u0301b', 'x\u200Cy', '#!é\nx',
  // Identifier characters by Unicode property, across scripts and planes: combining marks (Mn, Mc),
  // ZWJ, connector punctuation (Pc), Other_ID_Start / Other_ID_Continue, letter numbers (Nl),
  // astral ID_Start and ID_Continue, and characters that are letters but not ID_Start
  // (Pattern_Syntax U+2E2F) or symbols (U+2603), which start no identifier.
  'x\u200Dy', 'क्षत्रिय = 1;', 'a\u203Fb + \u2040', '℘ + ℮ + ゛', 'a\u00B7b', 'ⅰⅱ + Ⅻ', 'ab\u0903c',
  '𝑥 = 𝑦 + 1;', 'let 𐐀𐐁 = 1;', 'a\u{E0100}b', '_\u0301', '$\u200C', 'x\u{1F600}', '\u2E2F', 'a\u2E2Fb', 'x = \u2603;',
  'éa1 + a1é', 'α.β?.γ', 'x\u0301\u0301\u0301',
  // Identifier escapes, checked against the same classes: an escape must decode to an
  // IdentifierStart (first) or IdentifierPart character. Accepted: letters, a leading-zero
  // braced escape, a non-ASCII ID_Start, an astral one as a surrogate-pair escape (as the
  // interpreter decodes it), a combining mark after the first character, a private name.
  // Refused: NUL, a private-use and a non-character code point, a digit or combining mark first,
  // lone surrogates, a code point past U+10FFFF, a symbol, a digit-first private name.
  'a\\u0062c', '\\u{000000061}b', '\\u00e9t\\u00E9', '\\uD835\\uDC9C', 'x\\u{1D465}', 'a\\u0301', '#\\u0061 in o', 'class C { #\\u{61}b; }',
  // A surrogate pair's edges (the high surrogate U+D800 and the low U+DC00 decode to U+10000, an ID_Start).
  '\\uD800\\uDC00',
  '\\u0000', 'a\\uF000', 'a\\u{10FFFF}', '\\u0030a', '\\u0301a', 'a\\uD800', 'a\\uDC00b', '\\uD835\\u0041', 'a\\u{110000}', 'x\\u2603', 'class C { #\\u0030; }',
];

// Every LineTerminator (LF, CR, LS, PS, and CR LF) ends a line comment, a shebang and a
// triple-slash directive, sets the newline flag of the next token, and ends a regular expression
// (a refusal); compared as token streams in the parity corpus of the ECMAScript grammars.
export const LINE_TERMINATORS: string[] = ['\n', '\r', '\u2028', '\u2029', '\r\n'].flatMap((t) => [
  `// c${t}x;`, `x // c${t}++y`, `a${t}// c${t}b`, `//${t}`, `// é${t}x`, `// \u2028 é \u2029${t}x`,
  `#! sh${t}x;`, `#!${t}x`, `/// <reference path="a" />${t}x;`, `/// <a${t}x`,
  `return // c${t}x;`, `x = y${t}// c${t}/re/g.exec(z)`, `/a${t}b/;`, `/[${t}]/;`, `/a/${t}/b/`,
  `x${t}++y`, `a = \`x${t}y\`;`, `a = \`\${b // c${t}}\`;`, `/* c${t} */ x`,
]);

/** The interpreter's hint past the primary error: how far the parse got (the emitted parse() keeps no such place). */
export const FARTHEST_HINT = / \[farthest: offset (\d+) near [\s\S]*\]$/;
/** parse()'s error of src as the oracle says it: offsets in UTF-16 units (utf8: the target counts bytes), the primary error only. */
export function primaryErr(err: string, src: string, utf8: boolean): string {
  const at = (b: number): number => Buffer.from(src).subarray(0, b).toString().length;
  return err.replace(FARTHEST_HINT, '').replace(/ at offset (\d+)/, (_, n: string) => ` at offset ${utf8 ? at(Number(n)) : n}`).replaceAll('\n', ' ');
}

/** Primary lexer-error text shared with the interpreter's lexer (lexer.ts). */
export function primaryLexMsg(err?: string): string | null {
  if (!err) return null;
  const u = err.match(/Unterminated template literal at offset \d+|Invalid escape sequence in template at offset \d+|Invalid identifier escape at offset \d+: '[^']*'/);
  if (u) return u[0];
  const c = err.match(/Unexpected character at offset \d+: '[\s\S]'/u);
  return c ? c[0] : null;
}

// The grammars the refused-operand matrix is written for.
export const ECMASCRIPT = new Set(['javascript', 'typescript']);

// The build cache (Build, buildKey, buildAll) and the toolchains' versions: test/build-cache.ts.

// ── One grammar, ready to run: the oracle and a runner per target ──
export type Prepared = {
  c: Case; grammar: Grammar; dir: string; runners: Runner[];
  oracleOut: (src: string, goal?: string, entry?: string) => Outcome;
  /** The oracle lexer (compileTokenizer of the grammar's lex spec). */
  tokenize: (s: string) => Tok[];
  /** The emitted sources, without and with the recovery option (the default-prefix property). */
  emitted: { label: string; def: () => string; rec: string }[];
};

// --grammars-except=a,b: every grammar but those (check.ts: the grammars no shard of a class names).
const EXCEPT = process.argv.find((a) => a.startsWith('--grammars-except='))?.slice('--grammars-except='.length).split(',');
// The QUICK tier's sample (CHECK_QUICK=1, `check.ts --quick`): two small grammars and one real one,
// unless --grammars names others.
export const QUICK_GRAMMARS = ['calc', 'templatejs', 'javascript'];
// ... and in it the real grammar runs the TypeScript target only, and Go too when the Go target's
// own code changed (CHECK_QUICK_GO: the commonest Go printer mistake, a variable declared and not
// used, is seen only by a Go compile, and a small grammar's parser may not reach the printed code
// that has it: land/decisions-commit; the compile is a few seconds). Not Rust: a debug compile of a
// real grammar's parser takes about a minute on a 2-core box; the native parsers of the real
// grammars are `--changed`'s and CI's.
const QUICK_TS_ONLY = new Set(['javascript']);
const nativeFor = (c: Case, t: 'go' | 'rust'): boolean => !(QUICK && QUICK_TS_ONLY.has(c.grammar) && !(t === 'go' && QUICK_GO));
// `covers`: the grammars a class runs (all by default). A name asked for that the class does not run stops the run: the
// class would check the others, or nothing, and pass (land/jsx-name-match took such a pass of the recovery class for JSX).
export const selectedCases = (covers: (c: Case) => boolean = () => true): Case[] => {
  const mine = CASES.filter(covers), lost = ONLY?.filter((g) => !mine.some((c) => c.grammar === g)) ?? [];
  if (lost.length) {
    console.error(`--grammars / PORTABLE_GRAMMARS: ${lost.map((g) => `${JSON.stringify(g)} ${CASES.some((c) => c.grammar === g) ? 'is not run by this class' : 'is no grammar of test/portable-cases.ts'}`).join('; ')}\n  this class runs: ${[...new Set(mine.map((c) => c.grammar))].join(', ')}`);
    process.exit(1);
  }
  return mine.filter((c) => (ONLY ? ONLY.includes(c.grammar) : !QUICK || QUICK_GRAMMARS.includes(c.grammar)) && !EXCEPT?.includes(c.grammar));
};

/**
 * Every selected grammar emitted for the three targets (with total parsing; `recovery` 'verify': the checked parsers, EmitOptions.recovery) and its Go
 * and Rust runners built through the cache. `oracleOut` is memoised: the interpreter is a pure
 * function of the text.
 */
export async function prepareAll(cases: Case[] = selectedCases(), recovery: true | 'verify' = true): Promise<Prepared[]> {
  type Pending = { p: Prepared; native: { label: 'go' | 'rust'; build: Build }[] };
  const pend: Pending[] = [];
  for (const c of cases) {
    const grammar: Grammar = c.parts ? (await import(c.path)).textDialect(c.parts) : (await import(c.path)).default;
    const oracle = createParser(grammar);
    const memo = new Map<string, Outcome>();
    const oracleOut = (src: string, goal?: string, entry?: string): Outcome => {
      const key = goal === undefined && entry === undefined ? src : `${goal}\0${entry}\0${src}`;
      let o = memo.get(key);
      if (o === undefined) {
        try { o = { ok: true, cst: canon(oracle.parse(src, { goal, entry })) }; } catch (e) { o = { ok: false, err: errText(e), stop: parseErr(e), stopped: (e as { stopped?: string }).stopped, at: (e as { at?: number }).at }; }
        memo.set(key, o);
      }
      return o;
    };
    const dir = `${TMP}/${c.grammar}${recovery === true ? '' : '-checked'}`;
    mkdirSync(dir, { recursive: true });
    // emitParser is the parser LIBRARY (exports a `parse` entry, no I/O); the executable CLI
    // runner (stdin → CST JSON) is the target's emitRunner(), assembled in HERE — the harness's
    // job, not the parser's. rust appends the runner to the library (one file); Go needs it as
    // a SEPARATE runner.go in the same `package main` (its import rules forbid appending inline).
    // The ts library has no CLI runner: it is imported in process; tok-spans reads the parser cursor from inside the module (TS_TOK_SPANS).
    // every emission through the emission cache (test/emit-cache.ts): keyed by the grammar's and the target's code
    const gfile = relative(ROOT_DIR, fileURLToPath(new URL(c.path, import.meta.url)));
    const emit = (t: Target, opts: EmitOptions = {}) => cachedEmit(gfile, t.name, opts, () => emitParser(grammar, t, opts), c.parts ?? null);
    // A grammar that declares target contexts has no total parsing yet (recoveryTables refuses it).
    // ... and the trivia walk where the grammar declares a skip token (emitParser refuses it elsewhere).
    const trivia = grammar.tokens.some((t) => t.flags.includes('skip'));
    // Every parser of this gate is emitted with total parsing (the emit option `recovery`) and, where
    // the grammar has comments, the trivia walk (`trivia`), whose regions are appended to the default
    // module; the recovery module's lexer also takes `total` (total parsing's lex: lex-family.ts
    // openForm), and its strict entries lex as the default module does.
    const plain = c.entries ? { entries: Object.keys(c.entries) } : {}, rec = { ...(grammar.assignTargets ? {} : { recovery }), trivia, ...plain };
    const runnerOpts = { ...rec, ...(grammar.goals ? { goals: Object.keys(grammar.goals) } : {}), slash: slashFormsOf(grammar) !== null, lexGoal: lexReadsGoal({ gates: tokenGates(grammar) ?? undefined }) };
    const tsLibSrc = emit(tsTarget, rec);
    const emitted: Prepared['emitted'] = [{ label: 'typescript', def: () => emit(tsTarget, plain), rec: tsLibSrc }];
    writeFileSync(`${dir}/lib.ts`, tsLibSrc + TS_TOK_SPANS + lexAsOf(tsLibSrc));
    const tsLib = await import(`${dir}/lib.ts`) as TsLib;
    // (the library itself where the change changes nothing)
    const changed = async (name: string, by: (src: string) => string): Promise<TsLib> => { const s = by(tsLibSrc); if (s === tsLibSrc) return tsLib; writeFileSync(`${dir}/${name}.ts`, s); return await import(`${dir}/${name}.ts`) as TsLib; };
    const every = await changed('every', everyLed), once = await changed('unkept', unkept);
    const runners: Runner[] = [{
      label: 'typescript', run: (src) => tsRun(tsLib, src), demandRestarts: () => (tsLib as { demandRestarts?: () => { restarts: number; overBound: number } }).demandRestarts?.(), batch: (srcs, goal, entry) => srcs.map((src) => tsRun(tsLib, src, goal, entry)), tokens: (srcs) => srcs.map((src) => tsTokens(tsLib, src)),
      doc: (srcs) => srcs.map((src) => tsDoc(tsLib, src, false) as Outcome), docBuilder: (srcs) => srcs.map((src) => tsDoc(tsLib, src, true).ok),
      edit: (json, fast) => tsEditSession(tsLib, json, fast), deepEdit: (json, final) => tsDeepEdit(tsLib, json, final), editBatch: (jsons, fast) => jsons.map((json) => tsEditSession(tsLib, json, fast)),
      spans: { cmd: '', args: [], run: (src) => tsLib.__tok_spans(src) }, utf8Edits: false, total: (srcs, goal) => srcs.map((src) => tsTotal(tsLib, src, goal)), totalEdit: (jsons) => jsons.map((json) => tsTotalEdit(tsLib, json)), ...(trivia ? { trivia: (srcs: string[]) => srcs.map((src) => tsTrivia(tsLib, src)) } : {}),
    interp: (srcs, depth) => srcs.map((src) => tsInterp(tsLib, src, depth, depth >= RI_LEVELS ? every : once)),
    lexToks: (src) => { try { return tsLib.tokenize(src).map((t) => ({ off: t.off, end: t.end, kind: t.kind, text: t.text, lid: t.lid })); } catch { return null; } },
    lexTotal: (src, forms) => { try { return (forms && tsLib.__lexTotalAs ? tsLib.__lexTotalAs(src, forms) : (tsLib.tokenizeTotal ?? tsLib.tokenize)(src)).map((t) => ({ off: t.off, end: t.end, kind: t.kind, text: t.text, lid: t.lid })); } catch { return null; } },
    }];
    const native: Pending['native'] = [];
    if (HAS_GO && nativeFor(c, 'go') && (!TARGETS_ONLY || TARGETS_ONLY.includes('go'))) {
      const goSrc = emit(goTarget, rec);
      emitted.push({ label: 'go', def: () => emit(goTarget, plain), rec: goSrc });
      const files: Record<string, string> = { 'parser.go': asGoMain(goSrc), 'runner.go': goTarget.emitRunner?.(runnerOpts) ?? '', 'go.mod': 'module p\n\ngo 1.21\n' };
      native.push({ label: 'go', build: {
        key: buildKey('go', GO_VERSION, ...Object.entries(files).flat()),
        build: (out) => {
          const gdir = `${dir}/go`; mkdirSync(gdir, { recursive: true });
          for (const [f, text] of Object.entries(files)) writeFileSync(`${gdir}/${f}`, text);
          goBuild(['-o', `${out}/p`, '.'], { cwd: gdir });
        },
      } });
    }
    if (HAS_RUST && nativeFor(c, 'rust') && (!TARGETS_ONLY || TARGETS_ONLY.includes('rust'))) {
      const rsSrc = emit(rustTarget, rec);
      emitted.push({ label: 'rust', def: () => emit(rustTarget, plain), rec: rsSrc });
      const main = rsSrc + (rustTarget.emitRunner?.(runnerOpts) ?? '');
      native.push({ label: 'rust', build: {
        key: buildKey('rust', RUSTC_VERSION, RUSTC_PATH, 'remap-path-prefix', main),
        build: (out) => {
          const rfile = `${dir}/main.rs`;
          writeFileSync(rfile, main);
          judgeEmittedRust(rfile);
          try { execFileSync('rustc', [...RUSTC_PATH_FLAGS(dir, out), ...RUSTC_LINTS, rfile, '-o', `${out}/pr`], { stdio: 'pipe', maxBuffer: 1 << 30 }); }
          catch (e) { throw new Error(`rustc ${rfile} failed:\n${String((e as { stderr?: Buffer }).stderr ?? e)}`); }
        },
      } });
    }
    let tokenizer: ((s: string) => Tok[]) | undefined;
    const tokenize = (s: string) => (tokenizer ??= compileTokenizer(lexSpecOf(grammar)) as (s: string) => Tok[])(s);
    pend.push({ p: { c, grammar, dir, runners, oracleOut, tokenize, emitted }, native });
  }
  const dirs = buildAll(pend.flatMap((x) => x.native.map((n) => n.build)));
  let i = 0;
  for (const { p, native } of pend) {
    for (const n of native) {
      const out = dirs[i++]!;
      const bin = n.label === 'go' ? `${out}/p` : `${out}/pr`;
      p.runners.push(n.label === 'go' ? {
        label: 'go', run: (src) => runProc(bin, [], src), batch: (srcs, goal, entry) => runBatch(bin, srcs, goal, entry), tokens: (srcs) => tokBatch(bin, srcs),
        doc: (srcs) => docOutcomes(docBatch(bin, 'batch-doc', srcs)), docBuilder: (srcs) => verdicts(docBatch(bin, 'batch-doc-builder', srcs)),
        edit: (json, fast) => runEditSession(bin, [fast ? 'edit-session-fast' : 'edit-session'], json), deepEdit: (json, final) => nativeDeepEdit(bin, json, final), editBatch: (jsons, fast) => editSessionBatch(bin, jsons, fast),
        spans: { cmd: bin, args: ['tok-spans'] }, utf8Edits: true, total: (srcs, goal) => totalBatch(bin, srcs, goal), totalEdit: (jsons) => totalEditBatch(bin, jsons), ...(p.runners[0]!.trivia ? { trivia: (srcs: string[]) => triviaBatch(bin, srcs) } : {}), interp: (srcs, depth) => interpBatch(bin, srcs, depth),
      } : {
        label: 'rust', run: (src) => runProc(bin, [], src), runOnStack: (src, kb) => runProc('sh', ['-c', `ulimit -s ${kb} && exec "$0"`, bin], src), batch: (srcs, goal, entry) => runBatch(bin, srcs, goal, entry), tokens: (srcs) => tokBatch(bin, srcs),
        doc: (srcs) => docOutcomes(docBatch(bin, 'batch-doc', srcs)),
        edit: (json, fast) => runEditSession(bin, [fast ? 'edit-session-fast' : 'edit-session'], json), deepEdit: (json, final) => nativeDeepEdit(bin, json, final), editBatch: (jsons, fast) => editSessionBatch(bin, jsons, fast),
        spans: { cmd: bin, args: ['tok-spans'] }, utf8Edits: true, total: (srcs, goal) => totalBatch(bin, srcs, goal), totalEdit: (jsons) => totalEditBatch(bin, jsons), ...(p.runners[0]!.trivia ? { trivia: (srcs: string[]) => triviaBatch(bin, srcs) } : {}), interp: (srcs, depth) => interpBatch(bin, srcs, depth),
      });
    }
  }
  return pend.map((x) => x.p);
}

// ── The parity corpus of a grammar: the inputs test/portable-corpus.ts and test/portable-recovery.ts run ──
export type CorpusInput = { src: string; kind: string };
export function parityCorpus(p: Pick<Prepared, 'c' | 'grammar' | 'tokenize'>): CorpusInput[] {
  const c = p.c;
  return [...parityInputs(p.grammar, p.tokenize, { refusedOperands: ECMASCRIPT.has(c.grammar) }),
    ...(ECMASCRIPT.has(c.grammar) ? NON_ASCII_LEX.map((src) => ({ src, kind: 'non-ASCII lexing' })) : []),
    ...(ECMASCRIPT.has(c.grammar) ? LINE_TERMINATORS.map((src) => ({ src, kind: 'line terminators' })) : []),
    ...(JSX_GRAMMARS.has(c.grammar) ? jsxCorpus().map((src) => ({ src, kind: 'tsc JSX conformance' })) : []),
    ...(c.grammar === 'yaml' ? goldenInputs((spec) => !!spec.indent?.tagScope).map((src) => ({ src, kind: 'yaml lexer golden' })) : []),
    ...(c.grammar === 'html' ? goldenInputs((spec) => spec.elements?.entry === 'root').map((src) => ({ src, kind: 'markup lexer golden' })) : [])];
}
// Every input of the lexer goldens (test/golden/lexer) whose spec `holds` names, accepted and
// rejected alike. yaml: the specs with a tag scope (the yaml-test-suite inputs and what the yaml
// gates feed the lexer). html: the root-region specs (html's own and an earlier html spec's: the inputs
// the html gates fed the lexer, lexer-verify's emitted-html check among them).
function goldenInputs(holds: (spec: { indent?: { tagScope?: unknown }; elements?: { entry?: string } }) => boolean): string[] {
  const dir = new URL('./golden/lexer/', import.meta.url);
  const out = new Set<string>();
  for (const f of readdirSync(dir)) {
    // a regex, not endsWith of a string: test/gate-deps.ts reads a bare suffix as every root file that has it
    if (!/\.json$/.test(f)) continue;
    const g = JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as { spec: { indent?: { tagScope?: unknown }; elements?: { entry?: string } }; cases: [string, unknown][] };
    if (holds(g.spec)) for (const [src] of g.cases) out.add(src);
  }
  return [...out];
}

/** The class's last line: the check.ts summary. */
export function finish(what: string): void {
  if (gate.failures > 0) {
    console.error(`\n✗ portable targets diverge from the interpreter: ${what} (${gate.failures} case(s))`);
    process.exit(1);
  }
  console.log(`\n✓ portable parsers (ts/go/rust) ≡ interpreter: ${what}`);
}
