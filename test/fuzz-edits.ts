// EDIT FUZZER (not a gate; the nightly workflow `fuzz-edits.yml` runs it, test/check.ts a smoke run).
// Random edit sessions over the TypeScript target's incremental documents of a grammar: a small
// text made of the grammar's accepted snippets (test/portable-cases.ts), then up to 40 edits;
// after EVERY edit
//   - the total document (createTotalDoc, validate): its relexed tokens ≡ a fresh total lex's
//     (align().streamEq), and its tree, diagnostics and strict error ≡ a fresh parseTotal's;
//   - the strict document (createDoc, validate): its relexed stream and tree ≡ a fresh parse's
//     (align().streamEq / treeEq), and its root ≡ a fresh parse's (null where that rejects).
// Two edit generators:
//   raw    insert / delete / replace 1-3 characters at a random offset, the inserted text a token
//          text or a character of the grammar's snippets; or undo the previous edit. Almost every
//          such edit leaves a broken text: it exercises relex and recovery.
//   valid  edits made of units: insert, delete or replace whole lines by a snippet, replace a token
//          by another token of its kind, insert or delete whitespace between tokens, duplicate,
//          delete or empty a balanced () [] {} group, undo. Up to 8 such candidates are drawn and
//          the first whose result a fresh parse accepts is applied (else the last): most edits go
//          from a valid text to a valid text, where the strict document reuses what it has.
// A mismatch is shrunk (edits dropped, the first edit folded into the text, chunks of the text
// removed, while the same kind of mismatch remains) and printed as a REPRO line (the first two of a
// grammar's generator; the run goes on with the next session and counts them all); the run then exits 1.
//
//   node test/fuzz-edits.ts [--grammars=a,b] [--mode=raw|valid|both] [--seed=N] [--edits=N]
//                           [--seconds=S] [--session=N] [--targets=go,rust]
//       --edits: per grammar and mode (default 2000); --seconds: stop a grammar's mode early after
//       S seconds; --targets: also replay every session through the Go / Rust total document
//       (its states ≡ that target's own parseTotal of each text; builds the native parsers).
//   node test/fuzz-edits.ts --smoke                 a fixed seed, a few hundred edits (seconds)
//   node test/fuzz-edits.ts --replay='<REPRO JSON>' (or --replay=<file>): replay one session and
//       print the first edit whose documents differ from a fresh parse.
import { readFileSync } from 'node:fs';
import type { Runner, TsLib } from './portable-harness.ts';

type Edit = [number, number, string];
type Session = { t0: string; log: Edit[] };
type Repro = Session & { grammar: string; mode: string; seed: number };
type Mode = 'raw' | 'valid';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const SMOKE = process.argv.includes('--smoke');
const REPLAY = arg('replay');
// The grammars test/portable-edits.ts runs edit sessions on (its HOLE_EDIT_GRAMMARS, FRAME_EDIT_DOCS
// and EDIT_SCENARIOS): the grammars whose incremental documents are meant to be exercised.
const EDIT_GATE_GRAMMARS = ['javascript', 'typescript', 'typescriptreact', 'javascriptreact', 'html', 'vuetpl', 'vuesfc', 'sfc',
  'yaml', 'indententries', 'adjjs', 'sitemoves', 'calc', 'templatejs', 'envspec', 'envtpl', 'regexjs',
  'tagtokdialect', 'elementdialect', 'textdialect', 'textdialect-tagstart', 'textdialect-text', 'textdialect-dir'];
const NATIVE = (arg('targets') ?? '').split(',').filter((t) => t === 'go' || t === 'rust');
// the harness builds the Go / Rust runners only for the targets named here
process.env.PORTABLE_TARGETS = NATIVE.length ? NATIVE.join(',') : 'none';
const { CASES, prepareAll } = await import('./portable-harness.ts');

// ── one session: the two documents against fresh parses after each edit ──
type StrictDoc = { edit(e: { start: number; end: number; text: string }[]): unknown; align(): { streamEq?: boolean; treeEq?: boolean | null; reused?: number } | null; root(): unknown };
type Step = { why: string; ok: boolean; reused: number; totalReused: number };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const freshOf = (lib: TsLib, text: string): unknown => { try { return lib.parse(text); } catch { return null; } };
class Docs {
  text: string;
  private d: ReturnType<TsLib['createTotalDoc']>;
  private s: StrictDoc;
  private lib: TsLib;
  constructor(lib: TsLib, t0: string) {
    this.lib = lib;
    this.text = t0;
    this.d = lib.createTotalDoc(t0, { validate: true });
    this.s = lib.createDoc(t0, { validate: true }) as unknown as StrictDoc;
  }
  apply([start, end, ins]: Edit, fresh?: unknown): Step {
    this.text = this.text.slice(0, start) + ins + this.text.slice(end);
    const f = fresh !== undefined ? fresh : freshOf(this.lib, this.text);
    let why = '', reused = 0, totalReused = 0;
    try {
      this.d.edit([{ start, end, text: ins }]);
      const t = this.lib.parseTotal(this.text, this.lib.cstBuilder), a = this.d.align();
      totalReused = a?.reused ?? 0;
      if (a?.streamEq === false) why = 'total streamEq';
      else if (!same(t.root, this.d.root())) why = 'total tree';
      else if (!same(t.errors, this.d.errors())) why = 'total errors';
      else if (!same(t.strict, this.d.strict())) why = 'total strict';
    } catch (e) { why = `total THROW ${String(e).slice(0, 300)}`; }
    if (!why) try {
      this.s.edit([{ start, end, text: ins }]);
      const a = this.s.align();
      reused = a?.reused ?? 0;
      if (a?.streamEq === false) why = 'strict streamEq';
      else if (a?.treeEq === false) why = 'strict treeEq';
      else if (!same(this.s.root(), f)) why = 'strict tree';
    } catch (e) { why = `strict THROW ${String(e).slice(0, 300)}`; }
    return { why, ok: f !== null, reused, totalReused };
  }
}
const whyClass = (why: string) => why.replace(/ THROW[^]*/, ' THROW');
/** The first edit of a session whose documents differ from a fresh parse (a session out of range: none). */
function firstMismatch(lib: TsLib, S: Session): { at: number; why: string } | null {
  let docs: Docs;
  try { docs = new Docs(lib, S.t0); } catch (e) { return { at: -1, why: `create THROW ${String(e).slice(0, 300)}` }; }
  for (let k = 0; k < S.log.length; k++) {
    const [s, e] = S.log[k]!;
    if (s < 0 || e < s || e > docs.text.length) return null;
    const { why } = docs.apply(S.log[k]!);
    if (why) return { at: k, why };
  }
  return null;
}
/** Shrink a failing session while the same class of mismatch remains (bounded in time). */
function shrink(lib: TsLib, S: Session, cls: string): Session {
  const fails = (T: Session) => { const m = firstMismatch(lib, T); return m !== null && whyClass(m.why) === cls; };
  const deadline = Date.now() + 60_000;
  let progress = true;
  while (progress && Date.now() < deadline) {
    progress = false;
    const m = firstMismatch(lib, S);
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
        const T = { t0: S.t0.slice(0, o) + S.t0.slice(end), log: S.log.map(([s, e, t]): Edit => (s >= end ? [s - size, e - size, t] : [s, e, t])) };
        if (fails(T)) { S = T; progress = true; } else o += size;
      }
    }
    // shorten each edit's inserted text
    for (let i = 0; i < S.log.length; i++) {
      for (let c = 0; c < S.log[i]![2].length;) {
        const [s, e, t] = S.log[i]!;
        const T = { t0: S.t0, log: S.log.map((x, j): Edit => (j === i ? [s, e, t.slice(0, c) + t.slice(c + 1)] : x)) };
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
  const d = lib.createTotalDoc(S.t0, { validate: true }), sd = lib.createDoc(S.t0, { validate: true }) as unknown as StrictDoc;
  for (let k = 0; k <= m.at; k++) { const [s, e, t] = S.log[k]!; try { d.edit([{ start: s, end: e, text: t }]); } catch { /* shown above */ } try { sd.edit([{ start: s, end: e, text: t }]); } catch { /* shown above */ } }
  console.log(`  total align ${JSON.stringify(d.align())}, strict align ${JSON.stringify(sd.align())}`);
  type N = { rule?: string; tokenType?: string; offset?: number; end?: number; children?: N[] };
  const diff = (a: N | null, b: N | null, path: string): boolean => {
    if (!a || !b || a.rule !== b.rule || a.tokenType !== b.tokenType || a.offset !== b.offset || a.end !== b.end || (a.children?.length ?? -1) !== (b.children?.length ?? -1)) {
      console.log(`  first differing node at ${path || '/'}\n    edited ${JSON.stringify(a).slice(0, 300)}\n    fresh  ${JSON.stringify(b).slice(0, 300)}`);
      return true;
    }
    return (a.children ?? []).some((c, i) => diff(c, b.children![i]!, `${path}/${a.rule}[${i}]`));
  };
  const t = lib.parseTotal(text, lib.cstBuilder);
  if (m.why.startsWith('total')) {
    if (!diff(d.root() as N, t.root as N, '')) console.log(`  trees equal; errors edited ${JSON.stringify(d.errors()).slice(0, 300)} fresh ${JSON.stringify(t.errors).slice(0, 300)}; strict edited ${JSON.stringify(d.strict())} fresh ${JSON.stringify(t.strict)}`);
  } else if (!diff(sd.root() as N, freshOf(lib, text) as N, '')) console.log('  trees equal');
  return true;
}

// ── the generators ──
const pick = <T>(rnd: (n: number) => number, a: readonly T[]): T => a[rnd(a.length)]!;
// an offset not inside a surrogate pair (the documents reject an edit that splits one)
const whole = (text: string, o: number) => (o > 0 && o < text.length && /[\uDC00-\uDFFF]/.test(text[o]!) && /[\uD800-\uDBFF]/.test(text[o - 1]!) ? o - 1 : o);
type Pools = { units: string[]; ins: string[]; byKind: Map<string, string[]> };
function pools(lib: TsLib, accept: string[]): Pools {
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
  return { units, ins: [...texts], byKind: new Map([...byKind].filter(([, s]) => s.size > 1).map(([k, s]) => [k, [...s]])) };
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

// ── the run ──
type Stats = { kinds: Record<string, number>; sessions: number; edits: number; valid: number; vv: number; reused: number; reusedVv: number; totalReused: number; ms: number; bad: number; repros: Repro[] };
function fuzz(g: string, lib: TsLib, P: Pools, mode: Mode, seed: number, edits: number, perSession: number, seconds: number, sessions: Session[]): Stats {
  // one stream per grammar and mode, from the seed
  let st = (seed ^ [...`${g}/${mode}`].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261)) >>> 0;
  const rnd = (n: number) => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return Math.floor(st / 4294967296 * n); };
  const S: Stats = { kinds: {}, sessions: 0, edits: 0, valid: 0, vv: 0, reused: 0, reusedVv: 0, totalReused: 0, ms: 0, bad: 0, repros: [] };
  const t0ms = Date.now();
  while (S.edits < edits && Date.now() - t0ms < seconds * 1000) {
    S.sessions++;
    let t0 = '';
    for (let tries = 0; tries < (mode === 'valid' ? 20 : 1); tries++) {
      t0 = '';
      for (let n = 2 + rnd(10); n > 0; n--) t0 += pick(rnd, P.units);
      if (mode === 'raw' || freshOf(lib, t0) !== null) break;
      if (tries === 19) t0 = pick(rnd, P.units);
    }
    const log: Edit[] = [], undo: Edit[] = [];
    let docs: Docs;
    try { docs = new Docs(lib, t0); } catch (e) { S.bad++; if (S.repros.length < 2) S.repros.push({ grammar: g, mode, seed, t0, log }); console.log(`create THROW ${String(e).slice(0, 300)}`); continue; }
    let ok = freshOf(lib, t0) !== null;
    for (let k = 0; k < perSession && S.edits < edits; k++) {
      let e: Edit, fresh: unknown;
      if (mode === 'raw') e = rawEdit(rnd, P, lib, docs.text, log, undo);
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
      log.push(e!);
      undo.push([e![0], e![0] + e![2].length, docs.text.slice(e![0], e![1])]);
      const r = docs.apply(e!, fresh);
      S.edits++;
      if (r.ok) S.valid++;
      if (r.ok && ok) { S.vv++; S.reusedVv += r.reused; }
      S.reused += r.reused; S.totalReused += r.totalReused;
      ok = r.ok;
      if (r.why) {
        console.log(`MISMATCH ${g} ${mode} seed ${seed} session ${S.sessions} edit ${k}: ${r.why}`);
        S.bad++;
        // the first two mismatching sessions are shrunk and printed; the run goes on with the next session
        if (S.repros.length < 2) S.repros.push({ grammar: g, mode, seed, ...shrink(lib, { t0, log }, whyClass(r.why)) });
        break;
      }
    }
    sessions.push({ t0, log });
  }
  S.ms = Date.now() - t0ms;
  return S;
}
// The same sessions through a Go / Rust runner's total document: each state's validation holds and its
// tree, diagnostics and strict error ≡ that runner's own parseTotal of the text (as portable-edits.ts's
// totalCheck). The edits' offsets are converted to UTF-8 bytes.
// A session as a runner's batch-total-edit payload (offsets in UTF-8 bytes); each edited text is pushed on texts.
function nativeJson(S: Session, texts: string[] = []): string {
  const bytes = (s: string, o: number) => Buffer.byteLength(s.slice(0, o));
  let text = S.t0;
  const batches = S.log.map(([s, e, t]) => { const b = [[bytes(text, s), bytes(text, e), t]]; text = text.slice(0, s) + t + text.slice(e); texts.push(text); return b; });
  return JSON.stringify({ init: S.t0, batches });
}
function nativeCheck(r: Runner, sessions: Session[]): string[] {
  const texts: string[] = [], jsons = sessions.map((S) => nativeJson(S, texts));
  // The runner is called per chunk of sessions: one call's output (a tree per edit) for a 40,000-edit run
  // passed Node's largest string (fuzz-edits.yml run 48116025137, tagtokdialect).
  const got: ReturnType<Runner['totalEdit']> = [], total: ReturnType<Runner['total']> = [], bad: string[] = [];
  for (let i = 0, j = 0; i < sessions.length;) {
    let n = 0, k = i;
    while (k < sessions.length && (k === i || n + sessions[k]!.log.length <= 2000)) n += sessions[k++]!.log.length;
    try {
      got.push(...r.totalEdit(jsons.slice(i, k)));
    } catch (e) {
      // The runner failed on the chunk (a panic in the document): each session alone, and for one that
      // fails (the first two) the shortest prefix of its edits that does, printed as a REPRO; its states count as
      // missing.
      for (let x = i; x < k; x++) {
        try { got.push(...r.totalEdit([jsons[x]!])); continue; } catch { /* below */ }
        const S = sessions[x]!;
        bad.push(`session ${x}: the ${r.label} runner failed`);
        got.push([]);
        if (bad.filter((b) => b.endsWith('runner failed')).length > 2) continue; // the first two are shrunk and printed
        let m = 1;
        for (; m < S.log.length; m++) {
          try { r.totalEdit([nativeJson({ t0: S.t0, log: S.log.slice(0, m) })]); } catch { break; }
        }
        console.log(`  ${r.label} runner failed on session ${x} at edit ${m - 1}: ${String((e as Error).message).split('\n').find((l) => /panic/.test(l)) ?? 'see above'}`);
        console.log(`  REPRO ${JSON.stringify({ t0: S.t0, log: S.log.slice(0, m) })}`);
      }
    }
    total.push(...r.total(texts.slice(j, j + n)));
    i = k; j += n;
  }
  let j = 0;
  sessions.forEach((S, i) => S.log.forEach((_, k) => {
    const a = got[i]![k + 1], t = total[j++]!;
    if (!a) bad.push(`session ${i} edit ${k}: no state`);
    else if (!a.s) bad.push(`session ${i} edit ${k}: tokens ≢ a fresh total lex`);
    else if (!same([a.x, a.g, a.p], [t.cst ?? null, t.errors, t.strict])) bad.push(`session ${i} edit ${k}: tree / diagnostics ≢ parseTotal`);
    if (bad.length === 1 && bad[0]!.startsWith(`session ${i} edit ${k}`)) console.log(`  REPRO ${JSON.stringify({ t0: S.t0, log: S.log.slice(0, k + 1) })}`);
  }));
  return bad;
}

const libOf = async (g: string) => {
  const c = CASES.find((x) => x.grammar === g);
  if (!c) throw new Error(`no grammar ${g} in test/portable-cases.ts`);
  const [p] = await prepareAll([c]);
  return { c, p: p!, lib: await import(`${p!.dir}/lib.ts`) as TsLib };
};

if (REPLAY !== undefined) {
  const R = JSON.parse(REPLAY.trim().startsWith('{') ? REPLAY : readFileSync(REPLAY, 'utf8')) as Repro;
  const { lib } = await libOf(R.grammar);
  process.exit(show(lib, R) ? 1 : 0);
}

const seed = Number(arg('seed') ?? (SMOKE ? 7 : 1)) >>> 0;
const grammars = SMOKE ? ['javascript'] : (arg('grammars')?.split(',') ?? EDIT_GATE_GRAMMARS);
const modes: Mode[] = (arg('mode') ?? 'both') === 'both' ? ['raw', 'valid'] : [arg('mode') as Mode];
const edits = Number(arg('edits') ?? (SMOKE ? 60 : 2000)), perSession = Number(arg('session') ?? 40), seconds = Number(arg('seconds') ?? 1e9);
let bad = 0;
let nativeBad = 0;
for (const g of grammars) {
  const { c, p, lib } = await libOf(g);
  if (typeof lib.createTotalDoc !== 'function') { console.log(`${g}: no total document (the grammar declares target contexts): not driven`); continue; }
  const P = pools(lib, c.accept);
  const sessions: Session[] = [];
  for (const mode of modes) {
    const s = fuzz(g, lib, P, mode, seed, edits, perSession, seconds, sessions);
    const per = (n: number, d: number) => (d ? (n / d).toFixed(2) : '-');
    console.log(`${g.padEnd(20)} ${mode.padEnd(5)} seed ${seed}: ${s.sessions} sessions, ${s.edits} edits in ${(s.ms / 1000).toFixed(1)} s; valid after ${(100 * s.valid / Math.max(1, s.edits)).toFixed(1)}%, valid→valid ${s.vv}; reused per edit strict ${per(s.reused, s.edits)} (valid→valid ${per(s.reusedVv, s.vv)}), total ${per(s.totalReused, s.edits)}${mode === 'valid' ? `; kinds ${Object.entries(s.kinds).sort().map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}${s.bad ? `: ${s.bad} MISMATCHING SESSION(S)` : ''}`);
    bad += s.bad;
    for (const m of s.repros) {
      console.log(`  REPRO ${JSON.stringify(m)}`);
      show(lib, m);
      console.log(`  replay: node test/fuzz-edits.ts --replay='${JSON.stringify(m).replace(/'/g, "'\\''")}'`);
    }
  }
  for (const r of p.runners.slice(1)) {
    const t = Date.now(), bad = nativeCheck(r, sessions);
    nativeBad += bad.length;
    console.log(`  ${g}/${r.label}: ${sessions.reduce((n, S) => n + S.log.length, 0)} edits of the same sessions through the total document in ${((Date.now() - t) / 1000).toFixed(1)} s${bad.length ? `: ${bad.length} MISMATCH\n    ${bad.slice(0, 4).join('\n    ')}` : ''}`);
  }
}
if (bad || nativeBad) { console.error(`\n✗ edit fuzzer: ${bad} mismatching session(s) in TypeScript, ${nativeBad} native mismatch(es)`); process.exit(1); }
console.log(`\n✓ edit fuzzer: every edited document ≡ a fresh parse (${grammars.length} grammar(s), seed ${seed})`);
