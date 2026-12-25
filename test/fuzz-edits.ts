// EDIT FUZZER (not a gate; the nightly workflow `fuzz-edits.yml` runs it, test/check.ts a smoke run).
// Random edit sessions over the TypeScript target's incremental documents of a grammar: a small
// text made of the grammar's accepted snippets (test/portable-cases.ts; one session in four opens on an
// empty, blank or comment-only text and gets it with its first edit), then up to 40 edits, about
// one in six of them (the held mode: half) made in ONE call with the edit after it (an editor's "surround with quotes");
// after EVERY call
//   - the total document (createTotalDoc, validate): its relexed tokens ≡ a fresh total lex's
//     (align().streamEq), and its tree, diagnostics and strict error ≡ a fresh parseTotal's;
//   - the strict document (createDoc, validate): its relexed stream and tree ≡ a fresh parse's
//     (align().streamEq / treeEq), and its root ≡ a fresh parse's (null where that rejects);
//   - (the session's first text and its last) a NEW total document of the text ≡ a fresh parseTotal's, and its tokens the edited
//     document's: a document parses a broken text in forms of its own (they keep rows), and so can differ with no edit made;
//   - the documents of the CHECKED parser (EmitOptions.recovery 'verify': it lexes and parses again what a run keeps, and throws where the two
//     differ) throw nothing and have a tree where a fresh parse has: what is kept may be wrong before any tree is. They are documents
//     of their own beside the others, for a check that lexes again could put right what the emission without it has wrong.
// A grammar that declares target contexts has no total document: its strict document alone.
// With --targets the same sessions also run through the Go / Rust total and strict documents (below).
// Four edit generators:
//   raw    insert / delete / replace 1-3 characters at a random offset, the inserted text a token
//          text or a character of the grammar's snippets; or undo the previous edit. Almost every
//          such edit leaves a broken text: it exercises relex and recovery.
//   valid  edits made of units: insert, delete or replace whole lines by a snippet, replace a token
//          by another token of its kind, insert or delete whitespace between tokens, duplicate,
//          delete or empty a balanced () [] {} group, undo. Up to 8 such candidates are drawn and
//          the first whose result a fresh parse accepts is applied (else the last): most edits go
//          from a valid text to a valid text, where the strict document reuses what it has.
//   held   runs of a valid text broken at one place (a bracket, a quote, a comment or tag opened, a token
//          dropped), edited one to five times before, inside and after that place while it is broken, each
//          time so that the text is valid again without the break, and then repaired; half of the edits
//          in one call with the next. What a document keeps of its last accepted text over the
//          rejected ones, and what a rejected parse has to put back, is used again at the repair. The line of
//          a run says how many rows were put back; fewer than the grammar's floor (FLOOR) fails the run.
//   deep   a text nested to the nesting limit (parser-ir.ts DEPTH_LIMIT) or up to three levels below it, between
//          snippets, edited mostly at its innermost place: tokens of a snippet typed there in one edit, a level
//          put around it or taken away, the edit undone. A parse that passes the limit in an attempt it then drops
//          is refused although it read the whole text, with everything a finished parse has done to the document.
//          The nests are found by trial (nestsOf); a grammar none is found for is reported and skipped.
// A mismatch is shrunk (edits dropped, the first edit folded into the text, chunks of the text
// removed, while the same kind of mismatch remains) and printed as a REPRO line (the first two of a
// grammar's generator; the run goes on with the next session and counts them all); the run then exits 1.
//
//   node test/fuzz-edits.ts [--grammars=a,b] [--mode=raw|valid|held|deep|both] [--seed=N] [--edits=N]
//                           [--seconds=S] [--session=N] [--targets=go,rust] [--goal=NAME]
//       --goal: every document and parse in that goal of the grammar (Grammar.goals), the goal's own texts (test/portable-cases.ts Case.goals)
//       among the snippets; without it a document names none;
//       --mode: both (the default) is all four; --edits: per grammar and mode (default 2000); --seconds: stop a grammar's mode early after
//       S seconds; --targets: also replay every session through the Go / Rust total and strict
//       documents (their states ≡ that target's own parseTotal / parse of each text; builds the
//       native parsers); --grammars=all: every grammar of test/portable-cases.ts.
//   node test/fuzz-edits.ts --smoke                 a fixed seed, a few hundred edits (seconds)
//   node test/fuzz-edits.ts --replay='<REPRO JSON>' (or --replay=<file>) [--targets=go,rust]: replay
//       one session and print the first edit whose documents differ from a fresh parse.
import { readFileSync } from 'node:fs';
import { CUT } from '../src/ir/relex-family.ts';
import type { Outcome, Runner, Total, TotalState, TsLib } from './portable-harness.ts';

/** An edit; a 1 after it: the next edit is made in the same call (each edit's range is of the text the one before it left). */
type Edit = [number, number, string, 1?];
const edit = (start: number, end: number, text: string, more?: 1): Edit => (more ? [start, end, text, 1] : [start, end, text]);
const joined = (log: readonly Edit[], k: number): boolean => log[k]![3] === 1 && k + 1 < log.length;
type Session = { t0: string; log: Edit[]; mode?: string };
type Repro = Session & { grammar: string; mode: string; seed: number };
type Mode = 'raw' | 'valid' | 'held' | 'deep';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const SMOKE = process.argv.includes('--smoke');
const GOAL = arg('goal');
const REPLAY = arg('replay');
// The grammars test/portable-edits.ts runs edit sessions on (its HOLE_EDIT_GRAMMARS, FRAME_EDIT_DOCS
// and EDIT_SCENARIOS): the grammars whose incremental documents are meant to be exercised.
const EDIT_GATE_GRAMMARS = ['javascript', 'typescript', 'typescriptreact', 'javascriptreact', 'html', 'vuetpl', 'vuesfc', 'sfc',
  'yaml', 'indententries', 'outline', 'menu', 'card', 'leaf', 'stage', 'adjjs', 'sitemoves', 'operatorrows', 'nestedprogram', 'calc', 'limits', 'unfinished', 'templatejs', 'envspec', 'envtpl', 'regexjs',
  'tagtokdialect', 'elementdialect', 'tagdialect', 'attrdialect', 'textdialect', 'textdialect-tagstart', 'textdialect-text', 'textdialect-dir'];
const NATIVE = (arg('targets') ?? '').split(',').filter((t) => t === 'go' || t === 'rust');
// the harness builds the Go / Rust runners only for the targets named here
process.env.PORTABLE_TARGETS = NATIVE.length ? NATIVE.join(',') : 'none';
// The documents here stop lexing a few tokens past an edit (THE CUT; 128 in a user's parser, which texts of a few lines hardly ever reach).
CUT.tokens = Number(process.env.CUT_TOKENS ?? 3);
const { CASES, prepareAll } = await import('./portable-harness.ts');

// ── one session: the two documents against fresh parses after each edit ──
type StrictDoc = { edit(e: { start: number; end: number; text: string }[]): unknown; align(): { streamEq?: boolean; treeEq?: boolean | null; reused?: number; newN?: number } | null; root(): unknown; lexError(): unknown };
type Step = { why: string; ok: boolean; reused: number; totalReused: number; back: number };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** The target's module with --goal's goal named at every entry that takes one. */
const inGoal = (lib: TsLib): TsLib => (GOAL === undefined ? lib : { ...lib, parse: (s) => lib.parse(s, { goal: GOAL }), parseTotal: (s, b) => lib.parseTotal(s, b, { goal: GOAL }),
  createDoc: (s, o) => lib.createDoc(s, { ...o, goal: GOAL }), ...(typeof lib.createTotalDoc === 'function' ? { createTotalDoc: (s, o) => lib.createTotalDoc(s, { ...o, goal: GOAL }) } : {}) });
/** By a grammar's parser, the checked one of the same grammar (libOf). */
const CHECKED = new Map<TsLib, TsLib>();
const freshOf = (lib: TsLib, text: string): unknown => { try { return lib.parse(text); } catch { return null; } };
// What a strict document's edit moved: the deltas of every call of the builder's shift (countMoves). A parse that is rejected moves the
// rows it adopts behind the edit, and the document then moves them back.
const moves: { bd: number; td: number }[] = [];
const counted = new WeakSet<object>();
function countMoves(lib: TsLib): void {
  const b = lib.cstBuilder as unknown as { shift?: (h: unknown, bd: number, td: number) => unknown };
  if (b.shift === undefined || counted.has(b)) return;
  counted.add(b);
  const shift = b.shift;
  b.shift = (h, bd, td) => { moves.push({ bd, td }); return shift.call(b, h, bd, td); };
}
/** The rows moved and moved back by the last strict edit, whose text was rejected. */
function movedBack(): number {
  const f = moves[0];
  if (f === undefined) return 0;
  return f.bd === 0 && f.td === 0 ? moves.length >> 1 : moves.filter((m) => m.bd === -f.bd && m.td === -f.td).length;
}
/** Where a total document of text differs from a fresh parseTotal ('' nowhere). */
function newDiffers(lib: TsLib, text: string, d: ReturnType<TsLib['createTotalDoc']>): string {
  const t = lib.parseTotal(text, lib.cstBuilder);
  return !same(t.root, d.root()) ? 'new total tree' : !same(t.errors, d.errors()) ? 'new total errors' : !same(t.strict, d.strict()) ? 'new total strict' : '';
}
class Docs {
  text: string;
  private d: ReturnType<TsLib['createTotalDoc']> | null;
  private s: StrictDoc;
  // the strict document again, asked nothing between its calls but where `calls` says so: an answer worked out when asked (lexError() of a
  // text the relex cut, relex-family.ts THE CUT) must hold over the edits made before anyone asked. cuts, cutCuts: the calls whose text
  // was cut (a rejected text that lexes, aligned with nothing), and those made on a text cut and never asked about.
  private q: StrictDoc;
  private calls = 0;
  private wasCut = false;
  cuts = 0;
  cutCuts = 0;
  // the checked parser's documents (the smoke run has the strict one alone: its time)
  private cs: StrictDoc | null;
  private cd: ReturnType<TsLib['createTotalDoc']> | null;
  private lib: TsLib;
  private call: { start: number; end: number; text: string }[] = [];
  private first: string;   // what the first text's document has wrong (newDiffers), said at the first edit
  constructor(lib: TsLib, t0: string) {
    this.lib = lib;
    this.text = t0;
    // a grammar that declares target contexts emits no total document: its strict document alone
    this.d = typeof lib.createTotalDoc === 'function' ? lib.createTotalDoc(t0, { validate: true }) : null;
    this.first = this.d ? newDiffers(lib, t0, this.d) : '';
    this.s = lib.createDoc(t0, { validate: true }) as unknown as StrictDoc;
    this.q = lib.createDoc(t0) as unknown as StrictDoc;
    const checked = CHECKED.get(lib);
    this.cs = (checked?.createDoc(t0) ?? null) as StrictDoc | null;
    this.cd = SMOKE || !checked ? null : checked.createTotalDoc(t0);
  }
  /** One edit of a session; `more`: it waits for the next one, which is made in the same call (nothing to compare yet). */
  apply([start, end, ins]: Edit, more: boolean, fresh?: unknown, last = false): Step | null {
    this.text = this.text.slice(0, start) + ins + this.text.slice(end);
    this.call.push({ start, end, text: ins });
    if (more) return null;
    const call = this.call;
    this.call = [];
    const f = fresh !== undefined ? fresh : freshOf(this.lib, this.text);
    let why = this.first, reused = 0, totalReused = 0, back = 0;
    if (!why && this.d) try {
      this.d.edit(call);
      const t = this.lib.parseTotal(this.text, this.lib.cstBuilder), a = this.d.align();
      totalReused = a?.reused ?? 0;
      if (a?.streamEq === false) why = 'total streamEq';
      else if (!same(t.root, this.d.root())) why = 'total tree';
      else if (!same(t.errors, this.d.errors())) why = 'total errors';
      else if (!same(t.strict, this.d.strict())) why = 'total strict';
      else if (last) { const n = this.lib.createTotalDoc(this.text); why = newDiffers(this.lib, this.text, n) || (same(n.tokens(), this.d.tokens()) ? '' : 'total tokens'); }
    } catch (e) { why = `total THROW ${String(e).slice(0, 300)}`; }
    if (!why) try {
      moves.length = 0;
      this.s.edit(call);
      if (f === null) back = movedBack();
      const a = this.s.align();
      reused = a?.reused ?? 0;
      if (a?.streamEq === false) why = 'strict streamEq';
      else if (a?.treeEq === false) why = 'strict treeEq';
      else if (!same(this.s.root(), f)) why = 'strict tree';
      else if (f === null && !same(this.s.lexError(), (this.lib.createDoc(this.text) as unknown as StrictDoc).lexError())) why = 'strict lexError';
    } catch (e) { why = `strict THROW ${String(e).slice(0, 300)}`; }
    if (!why) try {
      this.q.edit(call);
      const err = f === null ? (this.lib.createDoc(this.text) as unknown as StrictDoc).lexError() : null, a = this.q.align();
      const isCut = f === null && err === null && a?.newN === 0;
      if (isCut) { this.cuts++; if (this.wasCut) this.cutCuts++; }
      this.wasCut = isCut;
      if (last || Math.imul(++this.calls, 0x9e3779b1) >>> 29 === 0) {
        this.wasCut = false;
        if (!same(this.q.root(), f)) why = 'strict tree (asked nothing before)';
        else if (!same(this.q.lexError(), err)) why = 'strict lexError (asked nothing before)';
      }
    } catch (e) { why = `strict THROW (asked nothing before) ${String(e).slice(0, 300)}`; }
    if (!why && this.cs) try {
      if ((this.cs.edit(call) === null) !== (f === null)) why = 'checked strict tree';
    } catch (e) { why = `checked strict THROW ${String(e).slice(0, 300)}`; }
    if (!why && this.cd) try { this.cd.edit(call); } catch (e) { why = `checked total THROW ${String(e).slice(0, 300)}`; }
    return { why, ok: f !== null, reused, totalReused, back };
  }
}
/** A session's edits by the call they are made in. */
function callsOf(log: readonly Edit[]): Edit[][] {
  const out: Edit[][] = [[]];
  log.forEach((e, k) => { out[out.length - 1]!.push(e); if (!joined(log, k) && k + 1 < log.length) out.push([]); });
  return log.length ? out : [];
}
/** Per call, the index of its last edit: where a mismatch after that call is reported. */
const callEnds = (log: readonly Edit[]): number[] => log.flatMap((_, k) => (joined(log, k) ? [] : [k]));
const textAfter = (S: Session, at: number): string => S.log.slice(0, at + 1).reduce((x, [s, e, t]) => x.slice(0, s) + t + x.slice(e), S.t0);
const whyClass = (why: string) => why.replace(/ THROW[^]*/, ' THROW');
/** The first edit of a session whose documents differ from a fresh parse (a session out of range: none). */
function firstMismatch(lib: TsLib, S: Session): { at: number; why: string } | null {
  let docs: Docs;
  try { docs = new Docs(lib, S.t0); } catch (e) { return { at: -1, why: `create THROW ${String(e).slice(0, 300)}` }; }
  for (let k = 0; k < S.log.length; k++) {
    const [s, e] = S.log[k]!;
    if (s < 0 || e < s || e > docs.text.length) return null;
    const r = docs.apply(S.log[k]!, joined(S.log, k), undefined, k === S.log.length - 1);
    if (r?.why) return { at: k, why: r.why };
  }
  return null;
}
type First = (S: Session) => { at: number; why: string } | null;
/** Shrink a failing session while the same class of mismatch remains (bounded in time); `first` is the
 * check that found it (the TypeScript documents, or one native runner's document). */
function shrink(first: First, S: Session, cls: string): Session {
  const fails = (T: Session) => { const m = first(T); return m !== null && whyClass(m.why) === cls; };
  const deadline = Date.now() + 60_000;
  let progress = true;
  while (progress && Date.now() < deadline) {
    progress = false;
    const m = first(S);
    if (m && m.at >= 0 && m.at < S.log.length - 1) { S = { t0: S.t0, log: S.log.slice(0, m.at + 1) }; progress = true; }
    for (let i = 0; i < S.log.length - 1; i++) {
      const T = { t0: S.t0, log: S.log.filter((_, j) => j !== i) };
      if (fails(T)) { S = T; progress = true; i--; }
    }
    while (S.log.length > 1) {
      const [s, e, t] = S.log[0]!;
      const T = { t0: S.t0.slice(0, s) + t + S.t0.slice(e), log: S.log.slice(1) };
      if (!fails(T)) break;
      S = T; progress = true;
    }
    // remove chunks of the text that hold no edit, halving the chunk size; later edits shift by it
    for (let size = Math.max(1, S.t0.length >> 1); size >= 1 && Date.now() < deadline; size >>= 1) {
      for (let o = 0; o + size <= S.t0.length;) {
        const end = o + size;
        if (S.log.some(([s, e]) => s < end && e > o || (s === e && s > o && s < end))) { o += size; continue; }
        const T = { t0: S.t0.slice(0, o) + S.t0.slice(end), log: S.log.map(([s, e, t, j]): Edit => (s >= end ? edit(s - size, e - size, t, j) : edit(s, e, t, j))) };
        if (fails(T)) { S = T; progress = true; } else o += size;
      }
    }
    // shorten each edit's inserted text
    for (let i = 0; i < S.log.length; i++) {
      for (let c = 0; c < S.log[i]![2].length;) {
        const [s, e, t, more] = S.log[i]!;
        const T = { t0: S.t0, log: S.log.map((x, j): Edit => (j === i ? edit(s, e, t.slice(0, c) + t.slice(c + 1), more) : x)) };
        if (fails(T)) { S = T; progress = true; } else c++;
      }
    }
  }
  return S;
}
/** Replay one session showing its first mismatch: the text, the two documents' alignments, the first differing node. */
function show(lib: TsLib, S: Session): boolean {
  const m = firstMismatch(lib, S);
  if (!m) { console.log('no mismatch'); return false; }
  let text = S.t0;
  for (let k = 0; k <= m.at; k++) { const [s, e, t] = S.log[k]!; text = text.slice(0, s) + t + text.slice(e); }
  console.log(`edit ${m.at} (${JSON.stringify(S.log[m.at])}): ${m.why}\n  text before: ${JSON.stringify(S.log.slice(0, m.at).reduce((x, [s, e, t]) => x.slice(0, s) + t + x.slice(e), S.t0))}\n  text after:  ${JSON.stringify(text)}`);
  // the edited documents against fresh ones, node by node
  const d = typeof lib.createTotalDoc === 'function' ? lib.createTotalDoc(S.t0, { validate: true }) : null, sd = lib.createDoc(S.t0, { validate: true }) as unknown as StrictDoc;
  for (const call of callsOf(S.log.slice(0, m.at + 1))) { const es = call.map(([start, end, text]) => ({ start, end, text })); try { d?.edit(es); } catch { /* shown above */ } try { sd.edit(es); } catch { /* shown above */ } }
  console.log(`  total align ${JSON.stringify(d?.align() ?? null)}, strict align ${JSON.stringify(sd.align())}`);
  type N = { rule?: string; tokenType?: string; offset?: number; end?: number; children?: N[] };
  const diff = (a: N | null, b: N | null, path: string): boolean => {
    if (!a || !b || a.rule !== b.rule || a.tokenType !== b.tokenType || a.offset !== b.offset || a.end !== b.end || (a.children?.length ?? -1) !== (b.children?.length ?? -1)) {
      console.log(`  first differing node at ${path || '/'}\n    edited ${JSON.stringify(a).slice(0, 300)}\n    fresh  ${JSON.stringify(b).slice(0, 300)}`);
      return true;
    }
    return (a.children ?? []).some((c, i) => diff(c, b.children![i]!, `${path}/${a.rule}[${i}]`));
  };
  if (d && m.why.startsWith('total')) {
    const t = lib.parseTotal(text, lib.cstBuilder);
    if (!diff(d.root() as N, t.root as N, '')) console.log(`  trees equal; errors edited ${JSON.stringify(d.errors()).slice(0, 300)} fresh ${JSON.stringify(t.errors).slice(0, 300)}; strict edited ${JSON.stringify(d.strict())} fresh ${JSON.stringify(t.strict)}`);
  } else if (!diff(sd.root() as N, freshOf(lib, text) as N, '')) console.log('  trees equal');
  return true;
}

// ── the generators ──
const pick = <T>(rnd: (n: number) => number, a: readonly T[]): T => a[rnd(a.length)]!;
// an offset not inside a surrogate pair (the documents reject an edit that splits one)
const whole = (text: string, o: number) => (o > 0 && o < text.length && /[\uDC00-\uDFFF]/.test(text[o]!) && /[\uD800-\uDBFF]/.test(text[o - 1]!) ? o - 1 : o);
type Pools = { typed: string[]; opens: string[]; units: string[]; ins: string[]; byKind: Map<string, string[]> };
// The texts a new document may hold: nothing, blanks, a comment (those the grammar accepts).
const OPENINGS = ['', ' ', '\n', '// c\n', '# c\n', '/* c */', '<!-- c -->'];
function pools(lib: TsLib, accept: string[], goalTexts: string[] = [], typed: string[] = []): Pools {
  const units = accept.filter((s) => s.length < 200).map((s) => (s.endsWith('\n') ? s : `${s}\n`));
  const byKind = new Map<string, Set<string>>(), texts = new Set<string>([' ', '\n']);
  for (const u of units) {
    for (const ch of u) texts.add(ch);
    let toks: ReturnType<TsLib['tokenize']>;
    try { toks = lib.tokenize(u); } catch { continue; }
    for (const t of toks) {
      if (t.text.length <= 12) texts.add(t.text);
      if (t.kind !== '') { let s = byKind.get(t.kind); if (!s) byKind.set(t.kind, (s = new Set())); s.add(t.text); }
    }
  }
  const opens = OPENINGS.filter((s) => freshOf(lib, s) !== null);
  // --goal: a quarter of the inserted texts are the goal's own (its texts, their words, a line break)
  const own = GOAL === undefined ? [] : goalTexts.flatMap((s) => [s, ...s.split(/\s+/), '\n']).filter((s) => s !== '' && s.length <= 12);
  const ins = [...texts], n = own.length ? ins.length / 3 : 0;
  for (let i = 0; i < n; i++) ins.push(own[i % own.length]!);
  return { typed, opens, units, ins, byKind: new Map([...byKind].filter(([, s]) => s.size > 1).map(([k, s]) => [k, [...s]])) };
}
function rawEdit(rnd: (n: number) => number, P: Pools, lib: TsLib, text: string, log: Edit[], undo: Edit[]): Edit {
  const kind = rnd(10);
  if (kind === 9 && log.length) return undo[undo.length - 1]!;
  // half the edits start at an offset of the text, half at or inside one of its tokens (the total
  // lex's): a short token (`{{`, `${`, `</`) is then as likely a place as a long one
  let toks: ReturnType<TsLib['tokenize']> = [];
  if (rnd(2)) try { toks = (lib.tokenizeTotal ?? lib.tokenize)(text); } catch { /* the offsets of the text only */ }
  const t = toks.length ? pick(rnd, toks) : undefined;
  const start = whole(text, t ? t.off + rnd(t.end - t.off + 1) : rnd(text.length + 1));
  if (kind < 5) return [start, start, pick(rnd, P.ins)];
  const end = whole(text, Math.min(text.length, start + 1 + rnd(kind < 8 ? 3 : 2)));
  return [start, end, kind < 8 ? '' : pick(rnd, P.ins)];
}
const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
// the kind of the last edit unitEdit made (the run counts the kinds it applied)
let unitKind = '';
const as = (kind: string, e: Edit): Edit => { unitKind = kind; return e; };
function unitEdit(rnd: (n: number) => number, P: Pools, lib: TsLib, text: string, log: Edit[], undo: Edit[]): Edit {
  const lines = [0];
  for (let i = text.indexOf('\n'); i >= 0 && i + 1 < text.length; i = text.indexOf('\n', i + 1)) lines.push(i + 1);
  lines.push(text.length);
  let toks: ReturnType<TsLib['tokenize']> = [];
  try { toks = lib.tokenize(text); } catch { /* a text that does not lex: the line edits only */ }
  const kind = rnd(log.length ? 7 : 6);
  if (kind === 6) return as('undo', undo[undo.length - 1]!);
  if (kind <= 2 || toks.length === 0) {
    const i = rnd(lines.length);
    if (kind === 0 || lines.length < 2) return as('unit insert', [lines[i]!, lines[i]!, pick(rnd, P.units)]);
    const a = Math.min(i, lines.length - 2), b = Math.min(lines.length - 1, a + 1 + rnd(2));
    return as(kind === 1 ? 'unit delete' : 'unit replace', [lines[a]!, lines[b]!, kind === 1 ? '' : pick(rnd, P.units)]);
  }
  if (kind === 3) {
    const cand = toks.filter((t) => P.byKind.has(t.kind));
    if (cand.length) { const t = pick(rnd, cand); return as('token', [t.off, t.end, pick(rnd, P.byKind.get(t.kind)!)]); }
  }
  if (kind === 5) {
    const opens = toks.map((_, i) => i).filter((i) => PAIRS[toks[i]!.text]);
    if (opens.length) {
      const i = pick(rnd, opens), o = toks[i]!.text;
      let depth = 0, j = i;
      for (; j < toks.length; j++) { const x = toks[j]!.text; if (x === o) depth++; else if (x === PAIRS[o]) { if (--depth === 0) break; } }
      if (j < toks.length) {
        const a = toks[i]!, z = toks[j]!, w = rnd(3);
        return as('pair', w === 0 ? [z.end, z.end, text.slice(a.off, z.end)] : w === 1 ? [a.off, z.end, ''] : [a.end, z.off, '']);
      }
    }
  }
  // whitespace: insert a space or a newline at a token's edge, or delete one whitespace character between tokens
  const i = rnd(toks.length), t = toks[i]!;
  if (rnd(2) === 0) { const at = rnd(2) ? t.off : t.end; return as('space', [at, at, rnd(2) ? ' ' : '\n']); }
  const gapEnd = i + 1 < toks.length ? toks[i + 1]!.off : text.length;
  const ws = [];
  for (let k = t.end; k < gapEnd; k++) if (/\s/.test(text[k]!)) ws.push(k);
  if (ws.length) { const k = pick(rnd, ws); return as('space', [k, k + 1, '']); }
  return as('space', [t.end, t.end, ' ']);
}

// The held mode's plan for the next edits of a session: the text broken at one place, edited, repaired.
// The rows a held run's rejected parses must have moved back, per 1,000 edits (checked from 2,000 edits on): about a third of the lowest
// of eight seeds (run 51324782127). A run below it says nothing about the move back, however green: an offset wrong by one was once
// missed in TSX and JavaScript for that reason. No floor: grammars whose rows are all at the top level, which are never listed one by
// one (indententries, adjjs, calc, envspec, envtpl), and those that move too few to tell (yaml 0 to 2, textdialect and its forms 0 to 17).
const FLOOR: Record<string, number> = {
  javascript: 8, typescript: 10, typescriptreact: 1.5, javascriptreact: 1.5, html: 60, vuetpl: 65, vuesfc: 2, sfc: 4, sitemoves: 65,
  templatejs: 6, regexjs: 1, tagtokdialect: 2.5, elementdialect: 4,
};
// Texts cut (relex-family.ts THE CUT) and typed into again before anyone asked for their lexer error, in a raw run, per 1,000 edits: a third
// of the least that seeds 17, 72 and 91 counted (typescriptreact 77, typescript 33, javascript 14, regexjs 5; the most: 124, 74, 43, 22). They come in clusters, a few sessions holding
// most of them (regexjs, seed 1506: 11 in 6,000 edits), so a run that has not drawn that many in its edits goes on until it has, for CUT_MORE
// times its edits and its time at most: weak is a mode that hardly ever types into a cut text, not a seed that drew few.
const CUT_FLOOR: Record<string, number> = { typescriptreact: 25, typescript: 11, javascript: 5, regexjs: 2 };
const CUT_MORE = 4;
const cutsAsked = (g: string, mode: Mode, edits: number): number => (mode === 'raw' && edits >= 2000 ? Math.ceil((CUT_FLOOR[g] ?? 0) * edits / 1000) : 0);
const WRAPS = [['{\n', '}\n'], ['<i>', '</i>\n']] as const;
// The text as the body of a function that stands in an expression: its rows are made by the recording forms of the operator rules.
const EXPR_WRAPS = [['(function () {\n', '})();\n'], ['f(a, () => {\n', '}).g(1);\n'], ['x = [1, { m() {\n', '} }];\n'], ['x = class { m() {\n', '} };\n'], ['x = a ? b : function () {\n', '};\n'], ['x = a + (b => {\n', '});\n']] as const;
const BLOCKS = ['{', '{', '<i>', '(', '- ', '<i a=', '{a('];
const OPENS = ['(', '[', '{', '"', "'", '`', '`${', '/*', '<', '<i>', '<i a="b', '<!--', ')', ']', '}', '>', '</i>', '=', '/', '- ', '? ', '|\n', '<i a=', '<i ', '</i', '</', '{a(', '<i>{', '{a && <i'];
type Hold = { at: number; end: number; old: string; left: number } | null;
const cut = (text: string, [s, e, t]: Edit): string => text.slice(0, s) + t + text.slice(e);
/** The next edit: a break of a valid text (what mends it is kept in the plan), an edit beside a break, or its repair. */
function heldEdit(rnd: (n: number) => number, P: Pools, lib: TsLib, text: string, log: Edit[], undo: Edit[], H: Hold): { e: Edit; H: Hold } {
  if (H !== null && H.left === 0) { unitKind = 'repair'; return { e: [H.at, H.end, H.old], H: null }; }
  if (H === null) {
    let toks: ReturnType<TsLib['tokenize']> = [];
    try { toks = lib.tokenize(text); } catch { /* offsets of the text only */ }
    // half of them open a block or an element where a statement or a child may start: the rows a rejected parse moves (and the document
    // moves back) are those behind such a place in the same list
    const starts = toks.filter((t, i) => i === 0 || /[{};>\n]$/.test(text.slice(toks[i - 1]!.off, t.off).trimEnd() || '\n'));
    for (let c = 0; c < 8; c++) {
      const t = toks.length ? pick(rnd, toks) : { off: whole(text, rnd(text.length + 1)), end: 0 };
      const at = starts.length && rnd(2) === 0 ? pick(rnd, starts).off : -1;
      const e: Edit = at >= 0 ? [at, at, pick(rnd, BLOCKS)] : toks.length && rnd(3) === 0 ? [t.off, t.end, ''] : [t.off, t.off, rnd(4) ? pick(rnd, OPENS) : pick(rnd, P.ins)];
      if (freshOf(lib, cut(text, e)) !== null) continue;
      unitKind = 'break';
      return { e, H: { at: e[0], end: e[0] + e[2].length, old: text.slice(e[0], e[1]), left: 1 + rnd(5) } };
    }
    return { e: unitEdit(rnd, P, lib, text, log, undo), H: null };
  }
  // an edit made on the text as it would be without the break, moved over it: before it, after it, or (a replaced
  // stretch around it is not taken) right at one of its edges
  const mended = text.slice(0, H.at) + H.old + text.slice(H.end), d = H.end - H.at - H.old.length;
  for (let c = 0; c < 12; c++) {
    let e = unitEdit(rnd, P, lib, mended, [], undo);
    // half of them near the break
    if (rnd(2) === 0) { const o = whole(mended, Math.max(0, Math.min(mended.length, H.at + rnd(25) - 12))); e = as('near', [o, o, pick(rnd, P.ins)]); }
    if (freshOf(lib, cut(mended, e)) === null) continue;
    const g = e[2].length - (e[1] - e[0]);
    if (e[1] <= H.at) return { e, H: { ...H, at: H.at + g, end: H.end + g, left: H.left - 1 } };
    if (e[0] >= H.at + H.old.length) return { e: [e[0] + d, e[1] + d, e[2]], H: { ...H, left: H.left - 1 } };
  }
  return { e: [H.end, H.end, ' '], H: { ...H, end: H.end + 1, old: H.old + ' ', left: H.left - 1 } };
}

// ── the deep mode: texts at the nesting limit ──
/** A nest: open and close repeated around core, head before and tail after it; max: the most levels a parse accepts. */
type Nest = { head: string; open: string; close: string; core: string; tail: string; max: number };
const NESTERS = [['(', ')'], ['[', ']'], ['{', '}'], ['<i>', '</i>'], ['- ', ''], ['if (a) ', ''], ['<b><i>', '</i></b>']] as const;
// A nest a grammar is not given: the repair of `if () ` before n times `if (a) ` calls a recognizer about n³ times (630,321 calls at 96 levels, 62,381 at
// 48; near the nesting limit one edit took 15 s), and a night's run stopped at it. It comes back when 96 levels take about twice the calls of 48.
const NOT_NESTED: Record<string, string> = { pickword: 'if (a) ' };
const nested = (n: Nest, levels: number): string => n.head + n.open.repeat(levels) + n.core + n.close.repeat(levels) + n.tail;
const tooDeep = (lib: TsLib, text: string): boolean => { try { lib.parse(text); return false; } catch (e) { return /nesting/.test(String(e)); } };
/** The grammar's nests: brackets and elements around a token or a snippet that a parse accepts at three levels and refuses for the limit at more. */
function nestsOf(g: string, lib: TsLib, P: Pools): Nest[] {
  const out: Nest[] = [], deep = (text: string): boolean => tooDeep(lib, text);
  const cores = ['', ...new Set([...P.byKind.values()].flatMap((x) => x.slice(0, 3))), ...P.units.map((u) => u.trim()).filter((u) => u.length <= 12)].slice(0, 60);
  const add = (n: Nest): boolean => {
    if (freshOf(lib, nested(n, 3)) === null || !deep(nested(n, 400))) return false;
    let hi = 400;
    while (hi - n.max > 1) { const mid = (n.max + hi) >> 1; if (freshOf(lib, nested(n, mid)) !== null) n.max = mid; else hi = mid; }
    out.push(n);
    return true;
  };
  // (an element of a snippet, nested where it stands: a grammar may take elements only inside something)
  const seen = new Set<string>();
  for (const u of P.units) for (const m of u.matchAll(/<([A-Za-z][\w-]*)>/g)) {
    const close = `</${m[1]}>`, z = u.indexOf(close, m.index);
    if (z >= 0 && seen.size < 4 && !seen.has(close) && add({ head: u.slice(0, m.index), open: m[0], close, core: u.slice(m.index, z + close.length), tail: u.slice(z + close.length), max: 3 })) seen.add(close);
  }
  for (const [open, close] of NESTERS) {
    if (NOT_NESTED[g] === open) continue;
    let found = 0;
    for (const core of cores) for (const tail of ['', ';', '\n']) {
      if (found >= 2 || !add({ head: '', open, close, core, tail, max: 3 })) continue;
      found++;
      break;
    }
  }
  // (nothing above nests: a call of a snippet, in its own argument)
  if (!out.length) for (const u of P.units) for (const m of u.matchAll(/[A-Za-z]\w*\(/g)) {
    const z = u.indexOf(')', m.index);
    if (z >= 0 && out.length < 2) add({ head: u.slice(0, m.index), open: m[0], close: ')', core: u.slice(m.index, z + 1), tail: u.slice(z + 1), max: 3 });
  }
  return out;
}
/** A text of snippets around a nest at most three levels below its limit (one that parses, where 20 draws give one). */
function deepText(rnd: (n: number) => number, P: Pools, lib: TsLib, N: Nest): string {
  const mid = nested(N, N.max - (rnd(2) ? 0 : rnd(4)));
  for (let c = 0; c < 20; c++) {
    let a = '', b = '';
    for (let n = rnd(3); n > 0; n--) a += pick(rnd, P.units);
    for (let n = 1 + rnd(3); n > 0; n--) b += pick(rnd, P.units);
    if (freshOf(lib, a + mid + '\n' + b) !== null) return a + mid + '\n' + b;
  }
  return mid;
}
/** The next edit of a deep text: three in four at its innermost place, and there one in two (after another such edit) takes the last one back. */
function deepEdit(rnd: (n: number) => number, P: Pools, lib: TsLib, text: string, log: Edit[], undo: Edit[], N: Nest): Edit {
  if ((unitKind === 'inner' || unitKind === 'level') && undo.length && rnd(2)) return as('undo', undo[undo.length - 1]!);
  const run = text.indexOf(N.open.repeat(8));
  if (run < 0 || rnd(4) === 0) return unitEdit(rnd, P, lib, text, log, undo);
  let a = run;
  while (text.startsWith(N.open, a)) a += N.open.length;
  const z = N.close === '' ? text.indexOf('\n', a) : text.indexOf(N.close.repeat(8), a), b = z < a ? a : z;
  const w = rnd(8);
  if (w === 0) return as('level', [a, b, N.open + text.slice(a, b) + N.close]);
  if (w === 1) return as('level', [a - N.open.length, Math.min(text.length, b + N.close.length), text.slice(a, b)]);
  // up to 16 candidates, the first that takes the text past the limit: a sign, alone or with a name after it, or one to six
  // tokens of a snippet as they stand in it
  const signs = P.ins.filter((x) => !/[\w\s]/.test(x)), names = P.ins.filter((x) => /^\w+$/.test(x));
  let e: Edit = [b, b, ''];
  for (let c = 0; c < 16; c++) {
    let ins = signs.length ? pick(rnd, signs) : '';
    if (rnd(2) && names.length) ins += pick(rnd, names);
    if (rnd(3) === 0) {
      const unit = pick(rnd, P.units);
      let toks: ReturnType<TsLib['tokenize']> = [];
      try { toks = lib.tokenize(unit); } catch { /* a snippet that lexes only in its place */ }
      if (toks.length) { const i = rnd(toks.length); ins = unit.slice(toks[i]!.off, toks[Math.min(toks.length - 1, i + rnd(6))]!.end); }
    }
    const at = rnd(4);
    e = at === 0 ? [a, a, ins] : at === 1 ? [a, b, ins] : [b, b, ins];
    if (tooDeep(lib, cut(text, e))) break;
  }
  return as('inner', e);
}

// ── the run ──
type Stats = { kinds: Record<string, number>; sessions: number; edits: number; valid: number; vv: number; reused: number; reusedVv: number; totalReused: number; back: number; mended: number; deep: number; cuts: number; cutCuts: number; ms: number; bad: number; repros: Repro[] };
function fuzz(g: string, lib: TsLib, P: Pools, mode: Mode, seed: number, edits: number, perSession: number, seconds: number, sessions: Session[]): Stats {
  // one stream per grammar and mode, from the seed
  let st = (seed ^ [...`${g}/${mode}`].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261)) >>> 0;
  const rnd = (n: number) => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return Math.floor(st / 4294967296 * n); };
  // whether an edit is made in one call with the next: drawn apart, so the edits of a seed are the same with and without
  let st2 = st ^ 0x5bd1e995;
  const rnd2 = (n: number) => { st2 = (Math.imul(st2, 1664525) + 1013904223) >>> 0; return Math.floor(st2 / 4294967296 * n); };
  const S: Stats = { kinds: {}, sessions: 0, edits: 0, valid: 0, vv: 0, reused: 0, reusedVv: 0, totalReused: 0, back: 0, mended: 0, deep: 0, cuts: 0, cutCuts: 0, ms: 0, bad: 0, repros: [] };
  const nests = mode === 'deep' ? nestsOf(g, lib, P) : [];
  if (mode === 'deep' && !nests.length) { console.log(`${g.padEnd(20)} deep : no text of this grammar reaches the nesting limit by the brackets tried`); return S; }
  const t0ms = Date.now();
  // (within the edits, then up to CUT_MORE times them where the cut texts asked for are not drawn yet)
  const going = (k: number): boolean => S.edits < k * edits && Date.now() - t0ms < k * seconds * 1000;
  while (going(1) || (S.cutCuts < cutsAsked(g, mode, Math.min(edits, S.edits)) && going(CUT_MORE))) {
    const most = S.edits < edits ? edits : CUT_MORE * edits;
    S.sessions++;
    let t0 = '';
    for (let tries = 0; tries < (mode !== 'raw' ? 20 : 1); tries++) {
      t0 = '';
      for (let n = 2 + rnd(10); n > 0; n--) t0 += pick(rnd, P.units);
      if (mode === 'raw' || freshOf(lib, t0) !== null) break;
      if (tries === 19) t0 = pick(rnd, P.units);
    }
    // (raw: a text broken at one place, near which the edits then fall)
    if (mode === 'raw' && P.typed.length && S.sessions % 4 === 2) t0 = pick(rnd, P.typed);
    const N = nests.length ? pick(rnd, nests) : null;
    if (N !== null) { perSession = Math.min(perSession, 8); t0 = deepText(rnd, P, lib, N); }
    // (held: half of the texts are one block or element, so that what lies behind a break is rows of a list inside a list)
    if (mode === 'held' && rnd(2) === 0) for (const [a, b] of WRAPS) if (freshOf(lib, a + t0 + b) !== null) { t0 = a + t0 + b; break; }
    if ((mode === 'held' || mode === 'valid') && rnd(3) === 0) { const [a, b] = pick(rnd, EXPR_WRAPS); if (freshOf(lib, a + t0 + b) !== null) t0 = a + t0 + b; }
    const log: Edit[] = [], undo: Edit[] = [];
    // One session in four opens a new document (OPENINGS) and puts the text in by the call that makes its first edit: the
    // first parse that is refused then follows a tree nothing can be reused of.
    let pasted = '';
    if (S.sessions % 4 === 1 && P.opens.length) { pasted = t0; t0 = P.opens[(S.sessions >> 2) % P.opens.length]!; }
    let docs: Docs;
    try { docs = new Docs(lib, t0); } catch (e) { S.bad++; if (S.repros.length < 2) S.repros.push({ grammar: g, mode, seed, t0, log }); console.log(`create THROW ${String(e).slice(0, 300)}`); continue; }
    if (pasted !== '') {
      const e = edit(t0.length, t0.length, pasted, 1);
      docs.apply(e, true);
      log.push(e);
      undo.push([t0.length, docs.text.length, '']);
    }
    let ok = freshOf(lib, docs.text) !== null, H: Hold = null;
    unitKind = '';
    for (let k = 0; k < perSession && S.edits < most; k++) {
      let e: Edit, fresh: unknown;
      if (mode === 'raw') e = rawEdit(rnd, P, lib, docs.text, log, undo);
      else if (N !== null) {
        e = deepEdit(rnd, P, lib, docs.text, log, undo, N);
        S.kinds[unitKind] = (S.kinds[unitKind] ?? 0) + 1;
      }
      else if (mode === 'held') {
        ({ e, H } = heldEdit(rnd, P, lib, docs.text, log, undo, H));
        S.kinds[unitKind] = (S.kinds[unitKind] ?? 0) + 1;
      }
      else {
        // up to 8 candidates: the first whose text a fresh parse accepts; one edit in ten is the first
        // candidate as it comes, so a session also passes through broken texts and back
        const tries = rnd(10) === 0 ? 1 : 8;
        for (let c = 0; ; c++) {
          e = unitEdit(rnd, P, lib, docs.text, log, undo);
          const next = docs.text.slice(0, e[0]) + e[2] + docs.text.slice(e[1]);
          fresh = freshOf(lib, next);
          if (fresh !== null || c === tries - 1) break;
        }
        S.kinds[unitKind] = (S.kinds[unitKind] ?? 0) + 1;
      }
      const more = rnd2(mode === 'held' && unitKind !== 'repair' ? 2 : 6) === 0 && k + 1 < perSession && S.edits + 1 < most;
      log.push(edit(e![0], e![1], e![2], more ? 1 : undefined));
      undo.push([e![0], e![0] + e![2].length, docs.text.slice(e![0], e![1])]);
      const r = docs.apply(e!, more, fresh, k + 1 === perSession || S.edits + 1 >= most);
      S.edits++;
      if (!r) continue;
      if (lib.__mended?.()) S.mended++;
      if (r.ok) S.valid++;
      if (r.ok && ok) { S.vv++; S.reusedVv += r.reused; }
      if (N !== null && !r.ok && tooDeep(lib, docs.text)) S.deep++;
      S.reused += r.reused; S.totalReused += r.totalReused; S.back += r.back;
      ok = r.ok;
      if (r.why) {
        console.log(`MISMATCH ${g} ${mode} seed ${seed} session ${S.sessions} edit ${k}: ${r.why}`);
        S.bad++;
        // the first two mismatching sessions are shrunk and printed; the run goes on with the next session
        if (S.repros.length < 2) S.repros.push({ grammar: g, mode, seed, ...shrink((T) => firstMismatch(lib, T), { t0, log }, whyClass(r.why)) });
        break;
      }
    }
    S.cuts += docs.cuts; S.cutCuts += docs.cutCuts;
    sessions.push({ t0, log, mode });
  }
  S.ms = Date.now() - t0ms;
  return S;
}
// ── the same sessions through a Go / Rust runner's documents ──
// After every edit of every session:
//   total   (NewTotalDoc / TotalDoc::new; a grammar with a total document): its own validation holds
//           (tokens ≡ a fresh total lex; tree, diagnostics and strict error ≡ a fresh ParseTotal) and
//           its tree, diagnostics and strict error ≡ that runner's own parseTotal of the text (as
//           portable-edits.ts's totalCheck);
//   strict  (NewDoc / Doc::new; every grammar): its own validation of the edit holds (align streamEq /
//           treeEq) and its tree ≡ that runner's own fresh parse of the text, none where that rejects.
//           The runner's edit-session mode reports the document after a session's last edit only, so
//           each state is the session's prefix up to that edit, replayed from the start (a session of L
//           edits costs L(L+1)/2 edits): what a rejected text leaves in the document (rows, arena) is
//           carried into the edits after it, as in an editor.
// The edits' offsets go as UTF-8 bytes. A runner that panics on a session fails at its first panicking
// prefix, and one that panics on a fresh parse at the edit whose text it was (freshStates).
type NativeKind = 'total' | 'strict';
type Mismatch = { at: number; why: string } | null;
/** The text after each CALL of a session (callsOf), or null where an edit is out of range (a shrunk session). */
function sessionTexts(S: Session): string[] | null {
  let text = S.t0;
  const out: string[] = [];
  for (const [k, [s, e, t]] of S.log.entries()) {
    if (s < 0 || e < s || e > text.length) return null;
    text = text.slice(0, s) + t + text.slice(e);
    if (!joined(S.log, k)) out.push(text);
  }
  return out;
}
/** A session (its first n calls) as a runner's edit-session payload, offsets in UTF-8 bytes. */
function nativeJson(S: Session, n = Infinity): string {
  const bytes = (s: string, o: number) => Buffer.byteLength(s.slice(0, o));
  let text = S.t0;
  const batches = callsOf(S.log).slice(0, n).map((call) => call.map(([s, e, t]) => { const b = [bytes(text, s), bytes(text, e), t]; text = text.slice(0, s) + t + text.slice(e); return b; }));
  return JSON.stringify({ init: S.t0, batches, goal: GOAL });
}
// (Rust says what it was on the line after)
const panicLine = (err: string) => (/^.*panicked at .*:\n.*$/m.exec(err)?.[0].replace('\n', ' ') ?? err.split('\n').find((l) => /panic/.test(l)) ?? err.trim().split('\n').pop() ?? '').trim().slice(0, 300);
/** The runner's fresh parses of every state of the sessions in `chunk`, in order. A text that crashes the runner
 * fails the whole call: the first such text (the shortest failing prefix of the batch ends in it) fails its session
 * at that edit, the session leaves the chunk, and the rest run again. */
function freshStates(r: Runner, kind: NativeKind, chunk: { S: Session; i: number; texts: string[] | null }[], out: Mismatch[]): (Total | Outcome)[] {
  const run = (texts: string[]): (Total | Outcome)[] => (kind === 'total' ? r.total(texts, GOAL) : r.batch(texts, GOAL));
  const crash = (texts: string[]): string | null => { try { run(texts); return null; } catch (e) { return panicLine(String((e as Error).message)); } };
  for (;;) {
    const states = chunk.flatMap((x) => x.texts!.map((text, k) => ({ x, k, text }))), texts = states.map((s) => s.text);
    try { return texts.length ? run(texts) : []; } catch { /* which text: below */ }
    let lo = 0, hi = texts.length;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (crash(texts.slice(0, mid)) !== null) hi = mid; else lo = mid; }
    const { x, k, text } = states[hi - 1]!, alone = crash([text]);
    out[x.i] = { at: callEnds(x.S.log)[k]!, why: `fresh ${kind} THROW ${alone ?? `${crash(texts.slice(0, hi))} (only after the texts before it in the batch)`}` };
    chunk.splice(chunk.indexOf(x), 1);
  }
}
/** Per session, the first edit after which the runner's document of that kind differs (null: none). */
function nativeFirst(r: Runner, kind: NativeKind, sessions: Session[]): Mismatch[] {
  const out: Mismatch[] = sessions.map(() => null);
  const live = sessions.map((S, i) => ({ S, i, texts: sessionTexts(S) })).filter((x) => x.texts !== null && x.S.log.length > 0);
  // The runner is called per chunk of at most 2,000 states: one call's output (a tree per state) for a
  // 40,000-edit run passed Node's largest string (fuzz-edits.yml run 48116025137, tagtokdialect).
  for (let a = 0; a < live.length;) {
    let n = 0, b = a;
    while (b < live.length && (b === a || n + live[b]!.texts!.length <= 2000)) n += live[b++]!.texts!.length;
    const chunk = live.slice(a, b);
    a = b;
    const fresh = freshStates(r, kind, chunk, out);
    if (!chunk.length) continue;
    let j = 0;
    if (kind === 'total') {
      let got: TotalState[][];
      try { got = r.totalEdit(chunk.map((x) => nativeJson(x.S))); } catch {
        // a panic in the document fails the whole call: each session alone, and for one that fails, its
        // shortest failing prefix
        got = chunk.map((x) => {
          try { return r.totalEdit([nativeJson(x.S)])[0]!; } catch (e) {
            let m = 1;
            for (; m < x.texts!.length; m++) try { r.totalEdit([nativeJson(x.S, m)]); } catch { break; }
            out[x.i] = { at: callEnds(x.S.log)[m - 1]!, why: `total THROW ${panicLine(String((e as Error).message))}` };
            return [];
          }
        });
      }
      chunk.forEach((x, c) => callEnds(x.S.log).forEach((at, k) => {
        const st = got[c]![k + 1], t = fresh[j++] as Total;
        if (out[x.i] || !st) return;
        if (!st.s) out[x.i] = { at, why: 'total streamEq/treeEq (its own validation)' };
        else if (!same([st.x, st.g, st.p], [t.cst ?? null, t.errors, t.strict])) out[x.i] = { at, why: 'total tree / diagnostics ≢ parseTotal' };
      }));
    } else {
      const got = r.editBatch(chunk.flatMap((x) => x.texts!.map((_, k) => nativeJson(x.S, k + 1))), false);
      chunk.forEach((x) => callEnds(x.S.log).forEach((at) => {
        const o = got[j]!, f = fresh[j++] as Outcome;
        if (out[x.i]) return;
        // a rejected text, run alone, reports its alignment line and "parse error"; anything else is a failure
        const failed = o.err !== undefined && o.err.replace(/^\{.*\}$/m, '').trim() !== 'parse error';
        const why = failed ? `strict THROW ${panicLine(o.err!)}`
          : o.align?.streamEq === false ? 'strict streamEq (its own validation)'
          : o.align?.treeEq === false ? 'strict treeEq (its own validation)'
          : o.ok !== f.ok || (o.ok && !same(o.cst, f.cst)) ? `strict tree ≢ parse (${o.ok ? 'a tree' : 'none'} where a fresh parse gives ${f.ok ? 'a tree' : 'none'})` : '';
        if (why) out[x.i] = { at, why };
      }));
    }
  }
  return out;
}

/** Per session, the first edit at which the checked runner's document stops or differs. Each session is run once, whole: a state is
 * compared with nothing here (the other runner's are), so its prefixes are replayed for a session that stopped only. */
function checkedFirst(r: Runner, kind: NativeKind, sessions: Session[]): Mismatch[] {
  const stops = (S: Session): boolean => {
    if (kind === 'total') try { r.totalEdit([nativeJson(S)]); return false; } catch { return true; }
    const e = r.edit(nativeJson(S), true).err;
    return e !== undefined && e.replace(/^\{.*\}$/m, '').trim() !== 'parse error';
  };
  const live = sessions.filter((S) => S.log.length > 0 && sessionTexts(S) !== null);
  const bad = new Set<Session>();
  for (let a = 0; a < live.length; a += 200) {
    const part = live.slice(a, a + 200);
    if (kind === 'total') { try { r.totalEdit(part.map((S) => nativeJson(S))); } catch { for (const S of part) if (stops(S)) bad.add(S); } }
    else r.editBatch(part.map((S) => nativeJson(S)), true).forEach((o, i) => { if (o.err !== undefined && stops(part[i]!)) bad.add(part[i]!); });
  }
  return sessions.map((S) => (bad.has(S) ? nativeFirst(r, kind, [S])[0] ?? { at: S.log.length - 1, why: `${kind} THROW (only when the whole session is one run)` } : null));
}

/** The native documents a grammar has: the strict one always, the total one where it emits recovery. */
const nativeKinds = (lib: TsLib): NativeKind[] => (typeof lib.createTotalDoc === 'function' ? ['total', 'strict'] : ['strict']);
const libOf = async (g: string) => {
  const c = CASES.find((x) => x.grammar === g);
  if (!c) throw new Error(`no grammar ${g} in test/portable-cases.ts`);
  const [p] = await prepareAll([c]);
  const lib = inGoal(await import(`${p!.dir}/lib.ts`) as TsLib);
  // (a grammar that declares target contexts has no total parsing, and so no checked parser)
  const [checked] = typeof lib.createTotalDoc === 'function' ? await prepareAll([c], 'verify') : [];
  if (checked) CHECKED.set(lib, inGoal(await import(`${checked.dir}/lib.ts`) as TsLib));
  return { c, p: p!, lib, checked: checked?.runners.slice(1) ?? [] };
};

if (REPLAY !== undefined) {
  const R = JSON.parse(REPLAY.trim().startsWith('{') ? REPLAY : readFileSync(REPLAY, 'utf8')) as Repro;
  const { lib, p, checked } = await libOf(R.grammar);
  let failed = show(lib, R);
  // with --targets: the same session through those runners' documents
  for (const [r, first, form] of [...p.runners.slice(1).map((r) => [r, nativeFirst, ''] as const), ...checked.map((r) => [r, checkedFirst, 'checked '] as const)]) for (const kind of nativeKinds(lib)) {
    const m = first(r, kind, [R])[0];
    console.log(`${r.label} ${form}${kind} document: ${m ? `edit ${m.at} (${JSON.stringify(R.log[m.at])}): ${m.why}\n  text after: ${JSON.stringify(textAfter(R, m.at))}` : 'no mismatch'}`);
    if (m) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

const seed = Number(arg('seed') ?? (SMOKE ? 7 : 1)) >>> 0;
const grammars = SMOKE ? ['javascript'] : arg('grammars') === 'all' ? CASES.map((c) => c.grammar) : (arg('grammars')?.split(',') ?? EDIT_GATE_GRAMMARS);
const modes: Mode[] = (arg('mode') ?? 'both') === 'both' ? ['raw', 'valid', 'held', 'deep'] : [arg('mode') as Mode];
const edits = Number(arg('edits') ?? (SMOKE ? 60 : 2000)), perSession = Number(arg('session') ?? 40), seconds = Number(arg('seconds') ?? 1e9);
let bad = 0;
let nativeBad = 0, weak = 0;
for (const g of grammars) {
  const { c, p, lib, checked } = await libOf(g);
  countMoves(lib);
  const goalTexts = GOAL === undefined ? [] : c.goals?.[GOAL]?.accept ?? [];
  const P = pools(lib, GOAL === undefined ? c.accept : [...c.accept.filter((t) => freshOf(lib, t) !== null), ...goalTexts], goalTexts, c.typed);
  const sessions: Session[] = [];
  for (const mode of modes) {
    const s = fuzz(g, lib, P, mode, seed, edits, perSession, seconds, sessions);
    const per = (n: number, d: number) => (d ? (n / d).toFixed(2) : '-');
    console.log(`${g.padEnd(20)} ${mode.padEnd(5)} seed ${seed}: ${s.sessions} sessions, ${s.edits} edits in ${(s.ms / 1000).toFixed(1)} s; valid after ${(100 * s.valid / Math.max(1, s.edits)).toFixed(1)}%, valid→valid ${s.vv}; reused per edit strict ${per(s.reused, s.edits)} (valid→valid ${per(s.reusedVv, s.vv)}), total ${per(s.totalReused, s.edits)}${mode === 'valid' ? `; kinds ${Object.entries(s.kinds).sort().map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}${mode === 'held' ? `; rows moved back ${s.back}` : ''}${s.bad ? `: ${s.bad} MISMATCHING SESSION(S)` : ''}`);
    if (lib.__mended) console.log(`${g.padEnd(20)} ${mode.padEnd(5)} edits whose recovering parse read the mending lex: ${s.mended}`);
    if (mode === 'deep' && s.edits) console.log(`${g.padEnd(20)} deep  ${s.deep} of the edits left a text past the nesting limit`);
    if (s.cuts) console.log(`${g.padEnd(20)} ${mode.padEnd(5)} texts cut ${s.cuts}, ${s.cutCuts} of them typed into a text cut and not asked about`);
    bad += s.bad;
    const floor = mode === 'held' && s.edits >= 2000 && !s.bad ? (FLOOR[g] ?? 0) : 0;
    if (s.back * 1000 < floor * s.edits) { weak++; console.log(`WEAK ${g} held seed ${seed}: ${s.back} rows moved back in ${s.edits} edits, at least ${floor} per 1,000 expected: the mode no longer reaches what it is there for`); }
    const asked = s.bad ? 0 : cutsAsked(g, mode, Math.min(edits, s.edits));
    if (s.cutCuts < asked) { weak++; console.log(`WEAK ${g} raw seed ${seed}: ${s.cutCuts} texts typed into a cut text in ${s.edits} edits, ${asked} asked for: the mode no longer reaches what it is there for`); }
    for (const m of s.repros) {
      console.log(`  REPRO ${JSON.stringify(m)}`);
      show(lib, m);
      console.log(`  replay: node test/fuzz-edits.ts${GOAL === undefined ? '' : ` --goal=${GOAL}`} --replay='${JSON.stringify(m).replace(/'/g, "'\\''")}'`);
    }
  }
  // At the limit the targets are also compared with one another: each has to count the same levels, and refuse a text at the same token.
  const deepTexts = [...new Set(sessions.filter((s) => s.mode === 'deep').flatMap((s) => [s.t0, ...(sessionTexts(s) ?? [])]))].filter((t) => /^[\x00-\x7f]*$/.test(t));
  if (deepTexts.length && nativeKinds(lib).includes('total')) for (const r of p.runners.slice(1)) {
    let differ = 0;
    for (let a = 0; a < deepTexts.length; a += 1000) {
      const part = deepTexts.slice(a, a + 1000), want = p.runners[0]!.total(part);
      let got: Total[];
      try { got = r.total(part); } catch { continue; /* a text that crashes the runner: reported below */ }
      part.forEach((text, k) => {
        const x = want[k]!, y = got[k]!;
        if (same([x.cst ?? null, x.errors, x.strict ?? null], [y.cst ?? null, y.errors, y.strict ?? null])) return;
        if (differ++ < 2) console.log(`MISMATCH ${g}/${r.label} deep seed ${seed}: parseTotal of a text ≢ TypeScript's: strict ${JSON.stringify(y.strict ?? null)}, TypeScript's ${JSON.stringify(x.strict ?? null)}\n  text: ${JSON.stringify(text)}`);
      });
    }
    nativeBad += differ;
    console.log(`  ${g}/${r.label}: ${deepTexts.length} texts at the nesting limit parsed as TypeScript parses them${differ ? `: ${differ} DIFFER` : ''}`);
  }
  for (const [r, first, form] of [...p.runners.slice(1).map((r) => [r, nativeFirst, ''] as const), ...checked.map((r) => [r, checkedFirst, 'checked '] as const)]) for (const kind of nativeKinds(lib)) {
    const t = Date.now(), firsts = first(r, kind, sessions);
    const failing = firsts.flatMap((m, i) => (m ? [i] : []));
    nativeBad += failing.length;
    console.log(`  ${g}/${r.label}: ${sessions.reduce((n, S) => n + S.log.length, 0)} edits of the same sessions through the ${form}${kind} document in ${((Date.now() - t) / 1000).toFixed(1)} s${failing.length ? `: ${failing.length} MISMATCHING SESSION(S)` : ''}`);
    // the first two mismatching sessions are shrunk against the same runner and printed
    for (const i of failing.slice(0, 2)) {
      const m = firsts[i]!, S = sessions[i]!;
      console.log(`MISMATCH ${g}/${r.label} ${form}${kind} ${S.mode} seed ${seed} session ${i} edit ${m.at}: ${m.why}\n  text after: ${JSON.stringify(textAfter(S, m.at))}`);
      const R = { grammar: g, mode: S.mode, seed, ...shrink((T) => first(r, kind, [T])[0]!, { t0: S.t0, log: S.log.slice(0, m.at + 1) }, whyClass(m.why)) };
      console.log(`  REPRO ${JSON.stringify(R)}`);
      console.log(`  replay: node test/fuzz-edits.ts --targets=${r.label}${GOAL === undefined ? '' : ` --goal=${GOAL}`} --replay='${JSON.stringify(R).replace(/'/g, "'\\''")}'`);
    }
  }
}
if (weak) { console.error(`\n✗ edit fuzzer: ${weak} run(s) below a floor (WEAK)`); process.exitCode = 1; }
if (bad || nativeBad) { console.error(`\n✗ edit fuzzer: ${bad} mismatching session(s) in TypeScript, ${nativeBad} native mismatch(es)`); process.exit(1); }
if (!weak) console.log(`\n✓ edit fuzzer: every edited document ≡ a fresh parse (${grammars.length} grammar(s), seed ${seed})`);
