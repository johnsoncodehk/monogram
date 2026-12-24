// Gate: INCREMENTAL ≡ FRESH for EVERY GRAMMAR — the incremental/recovery gates
// were TypeScript-only while all grammars share the same emitted runtime, so the
// non-TS incremental behavior (markup / indent / newline lexer modes, other
// token algebras) was ungated. Grammar-agnostic by construction:
//
//   inputs come from the generative walker (grammar-gen), edit scripts are seeded
//   char-level mutations, and every step checks these on an edited TOTAL document (the TS
//   target's recovery emission: createTotalDoc, a document of any text):
//     1. edited tree + errors + strict error ≡ a fresh total parse (parseTotal) of the text
//     2. tree SELF-CONSISTENCY: every node and leaf span lies inside all its ancestors'
//        spans (the invariant an external compare can miss when both sides share a corruption)
//     3. totality: no step may throw
//     4. the session's tokens ≡ a fresh total lex (tokenizeTotal) of the text (the relexed
//        window spliced into the kept tokens)
//
//     5. a text whose total lex stops (only an indent grammar's hard lexer error: a tab in
//        indentation, a flow line under-indented, ...): no tree and exactly one diagnostic, at the
//        error (its lexError), as a fresh parseTotal; and the next edit that removes the error
//        gives the tree back. A token-stream grammar's total lex never stops (an invalid escape in
//        a template is the parser's: a tree and its diagnostic)
// (html's and yaml's total documents have no entry reuse, so each edit re-lexes and re-parses the
// whole text; the checks above hold for them as for every grammar: this gate counts no reuse. The
// tokens compared in 4 include an indent grammar's flags beyond nl, Token.fl.)
//
//   node test/incremental-grammars.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { generateInputs } from './grammar-gen.ts';
import { scratchDir } from './scratch.ts';
import { CTX_DOCS, CTX_SCRIPT } from './context-cases.ts';
import { HOLE_EDIT_DOCS, LOOK_EDIT_DOCS } from './relex-edit-docs.ts';

const TMP = scratchDir('incremental-grammars');

type Edit = { start: number; end: number; text: string };
type TsCst = { rule?: string; offset: number; end: number; children?: TsCst[] };
type TsDiag = { offset: number; end: number; message: string };
type TotalDoc = { root(): TsCst | null; errors(): TsDiag[]; strict(): TsDiag | undefined; tokens(): unknown[]; lexError(): { offset: number } | null; edit(edits: Edit[]): void };
type TsEm = { createTotalDoc(s: string): TotalDoc; parseTotal(s: string, b: unknown): { root: TsCst | null; errors: TsDiag[]; strict?: TsDiag }; tokenizeTotal(s: string): unknown[]; cstBuilder: unknown };

// One engine's documents as the gate drives them: a session document opened on a text and edited,
// its comparison key (tree + errors), the session's token check and its self-consistency (null:
// holds; else what is wrong); and a fresh parse's key and whether that parse has errors.
type Session = { open(text: string): void; edit(e: Edit): void; key(): string; tokens(next: string): string | null; consistent(): string | null; hard(): { stopped: boolean; tree: boolean; bad: string | null } };
type Engine = { session(): Session; fresh(text: string): { key: string; errors: boolean } };

function tsSelfConsistent(root: TsCst | null): string | null {
  // no tree: a text whose total lex stops (an invalid escape in a template); the key compare has
  // checked that a fresh parse has none either
  if (root === null) return null;
  let bad: string | null = null;
  (function walk(n: TsCst, lo: number, hi: number) {
    if (bad !== null) return;
    if (n.offset < lo || n.end > hi || n.offset > n.end) { bad = `${n.children ? 'node' : 'leaf'} span [${n.offset},${n.end}) outside parent [${lo},${hi})`; return; }
    if (n.children) for (const c of n.children) walk(c, n.offset, n.end);
  })(root, root.offset, root.end);
  return bad;
}
function tsEngine(em: TsEm): Engine {
  const keyOf = (root: unknown, errors: unknown, strict: unknown) => JSON.stringify(root) + JSON.stringify(errors) + JSON.stringify(strict ?? null);
  return {
    session() {
      let d: TotalDoc;
      return {
        open(text) { d = em.createTotalDoc(text); },
        edit(e) { d.edit([e]); },
        key() { return keyOf(d.root(), d.errors(), d.strict()); },
        tokens(next) {
          const want = em.tokenizeTotal(next), got = d.tokens();
          if (JSON.stringify(got) === JSON.stringify(want)) return null;
          let i = 0; while (i < want.length && JSON.stringify(want[i]) === JSON.stringify(got[i])) i++;
          return `token ${i} ≠ tokenizeTotal: ${JSON.stringify(got[i])} vs ${JSON.stringify(want[i])}`;
        },
        consistent() { return tsSelfConsistent(d.root()); },
        hard() {
          const le = d.lexError(), root = d.root(), errs = d.errors();
          if (le === null) return { stopped: false, tree: root !== null, bad: null };
          const bad = root !== null ? 'a tree where the total lex stops'
            : errs.length !== 1 ? `${errs.length} diagnostics where the total lex stops`
            : errs[0]!.offset !== le.offset ? `its diagnostic at ${errs[0]!.offset}, the error at ${le.offset}` : null;
          return { stopped: true, tree: false, bad };
        },
      };
    },
    fresh(text) { const t = em.parseTotal(text, em.cstBuilder); return { key: keyOf(t.root, t.errors, t.strict), errors: t.errors.length > 0 }; },
  };
}
const GRAMMARS = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'yaml', 'html', 'test/fixtures/envspec', 'test/fixtures/elementdialect', 'test/fixtures/textdialect'];
const engines = new Map<string, Engine>();
async function engineOf(name: string): Promise<Engine> {
  let e = engines.get(name);
  if (e) return e;
  const grammar = (await import(`../${name}.ts`)).default;
  const emPath = `${TMP}/${name.replace(/\//g, '_')}.mts`;
  writeFileSync(emPath, cachedEmit(`${name}.ts`, tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
  e = tsEngine((await import(emPath + '?v=' + process.pid)) as TsEm);
  engines.set(name, e);
  return e;
}

let seedState = 0x5EED1E55;
const rand = () => ((seedState = (seedState * 48271) % 0x7fffffff) / 0x7fffffff);
const randInt = (n: number) => Math.floor(rand() * n);
const INS = ['x', '1', ';', ' ', '"', '<', '>', '(', ')', '\n', '-', ':'];
function mutate(text: string): { next: string; edit: Edit } {
  if (text.length === 0) {
    const ins = INS[randInt(INS.length)];
    return { next: ins, edit: { start: 0, end: 0, text: ins } };
  }
  switch (randInt(3)) {
    case 0: {
      const at = randInt(text.length);
      const ins = INS[randInt(INS.length)];
      return { next: text.slice(0, at) + ins + text.slice(at), edit: { start: at, end: at, text: ins } };
    }
    case 1: {
      const at = randInt(Math.max(1, text.length - 4));
      const n = 1 + randInt(3);
      const end = Math.min(text.length, at + n);
      return { next: text.slice(0, at) + text.slice(end), edit: { start: at, end, text: '' } };
    }
    default: {
      const at = randInt(text.length);
      return { next: text.slice(0, at) + 'z' + text.slice(at + 1), edit: { start: at, end: at + 1, text: 'z' } };
    }
  }
}


let totalSteps = 0, totalEqual = 0, totalErr = 0;
// per grammar: the random sessions' steps whose text the total lex stops in, and the steps that left one
const hardSteps = new Map<string, number>(), hardLeft = new Map<string, number>();
// The grammars whose lexers have hard errors (indent-family.ts hardLexKinds): indent mode's.
const INDENT_GRAMMARS = new Set(['yaml']);
let fails = 0;
const failures: string[] = [];
for (const name of GRAMMARS) {
  const grammar = (await import(`../${name}.ts`)).default;
  const eng = await engineOf(name);
  const session = eng.session();

  // a handful of generated documents per grammar, a short edit session on each
  const inputs = generateInputs(grammar, { depth: 4, nestDepth: 4, cap: 5, fuzzRounds: 40, maxInputs: 24, seed: 11 });
  let docs = 0;
  for (const input of inputs) {
    if (input.text.length < 8) continue;
    if (docs >= 8) break;
    docs++;
    let text = input.text;
    try { session.open(text); } catch (e) {
      fails++; failures.push(`${name}: parse THREW on generated input: ${(e as Error).message.slice(0, 60)}`);
      continue;
    }
    let wasHard = session.hard().stopped;
    for (let k = 0; k < 12; k++) {
      const { next, edit } = mutate(text);
      totalSteps++;
      if (process.env.TRACE && name === process.env.TRACE) console.log(`  [${name} doc${docs} step${k}]`, JSON.stringify(edit).slice(0, 70), '→', JSON.stringify(next.slice(0, 40)));
      let fc: { key: string; errors: boolean };
      try {
        session.edit(edit);
        fc = eng.fresh(next);
      } catch (e) {
        fails++;
        if (failures.length < 10) failures.push(`${name} doc${docs} step${k}: THREW: ${(e as Error).message.slice(0, 80)}`);
        break;
      }
      if (fc.errors) totalErr++;
      const a = fc.key;
      const b = session.key();
      if (a !== b) {
        fails++;
        if (process.env.DUMP) {
          console.log('DOC:', JSON.stringify(text));
          console.log('NEXT:', JSON.stringify(next));
          console.log('FRESH:', a);
          console.log('INC:  ', b);
        }
        if (failures.length < 10) {
          let i = 0; while (i < a.length && a[i] === b[i]) i++;
          failures.push(`${name} doc${docs} step${k}: edit ≠ fresh @${i} edit=${JSON.stringify(edit).slice(0, 60)}\n      fresh: …${a.slice(Math.max(0, i - 40), i + 60)}…\n      inc:   …${b.slice(Math.max(0, i - 40), i + 60)}…`);
        }
        break;
      }
      const tk = session.tokens(next);
      if (tk !== null) {
        fails++;
        if (failures.length < 10) failures.push(`${name} doc${docs} step${k}: ${tk}`);
        break;
      }
      const sc = session.consistent();
      if (sc !== null) {
        fails++;
        if (failures.length < 10) failures.push(`${name} doc${docs} step${k}: SELF-INCONSISTENT: ${sc}`);
        break;
      }
      // 5: where the total lex stops, no tree and one diagnostic at the error; the edit after one
      // that leaves the error gives the tree back
      const hd = session.hard();
      if (hd.stopped) hardSteps.set(name, (hardSteps.get(name) ?? 0) + 1);
      else if (wasHard) hardLeft.set(name, (hardLeft.get(name) ?? 0) + 1);
      const hb = (hd.stopped && !INDENT_GRAMMARS.has(name) ? 'the total lex of a token-stream grammar stopped' : null) ?? hd.bad ?? (wasHard && !hd.stopped && !hd.tree ? 'no tree after the edit that removed the error the total lex stopped at' : null);
      if (hb !== null) {
        fails++;
        if (failures.length < 10) failures.push(`${name} doc${docs} step${k}: ${hb}`);
        break;
      }
      wasHard = hd.stopped;
      totalEqual++;
      text = next;
    }
  }
}

// ── An indent grammar's hard lexer errors (property 5) ──────────────────────────────
// The random mutator inserts no tab and rarely breaks an indentation, so it reaches none of yaml's
// five hard lexer errors; each is introduced and then removed by an edit here, in one document,
// and every step is held to the main loop's checks (≡ a fresh parseTotal, tokens ≡ tokenizeTotal,
// self-consistency) and to property 5.
const HARD_DOC = 'a:\n  - b\n  - c\nd: [e,\n  f]\ng: "q\n  r"\nk: |\n  t\nm: !!str n\n';
const HARD_EDITS: [string, string][] = [
  ['  - c', '\t- c'], ['\t- c', '  - c'],         // a tab in indentation
  ['[e,\n  f]', '[e,\nf]'], ['[e,\nf]', '[e,\n  f]'], // a flow line under-indented
  ['"q\n  r"', '"q\nr"'], ['"q\nr"', '"q\n  r"'], // a quoted scalar's continuation under-indented
  ['|\n  t', '|\n    \n  t'], ['|\n    \n  t', '|\n  t'], // a block scalar's leading blank line over-indented
  ['!!str n', '!e!str n'], ['!e!str n', '!!str n'], // an undeclared tag handle
];
{
  const name = 'yaml';
  const eng = await engineOf(name);
  const session = eng.session();
  let text = HARD_DOC;
  session.open(text);
  let wasHard = session.hard().stopped;
  for (const [find, repl] of HARD_EDITS) {
    const at = text.indexOf(find);
    if (at < 0) { fails++; failures.push(`${name} hard-error edit: ${JSON.stringify(find)} not in the document`); break; }
    const next = text.slice(0, at) + repl + text.slice(at + find.length);
    totalSteps++;
    session.edit({ start: at, end: at + find.length, text: repl });
    const why = eng.fresh(next).key !== session.key() ? 'edit ≠ fresh' : session.tokens(next) ?? session.consistent();
    const hd = session.hard();
    const bad = why ?? hd.bad ?? (wasHard && !hd.stopped && !hd.tree ? 'no tree after the edit that removed the error' : null) ?? (hd.stopped === wasHard ? `the edit ${hd.stopped ? 'kept' : 'made no'} hard lexer error` : null);
    if (hd.stopped) hardSteps.set(name, (hardSteps.get(name) ?? 0) + 1);
    else if (wasHard) hardLeft.set(name, (hardLeft.get(name) ?? 0) + 1);
    if (bad !== null) { fails++; failures.push(`${name} hard-error edit ${JSON.stringify(repl)}: ${bad}`); break; }
    wasHard = hd.stopped;
    totalEqual++;
    text = next;
  }
}

// A token-stream grammar's total lex never stops: an edit that makes an untagged template's escape
// invalid, or a tagged one untagged, keeps a tree (the invalid escape is the parser's diagnostic),
// and each step is edit ≡ fresh (the reuse sees the new verdict, not the old node).
{
  const name = 'javascript';
  const eng = await engineOf(name);
  const session = eng.session();
  let text = 'tag`\\u${a}x`;\nb = `y`;\n';
  session.open(text);
  const edits: [string, string][] = [['`y`', '`\\u`'], ['tag`', ';`'], [';`', 'tag`'], ['`\\u`', '`y`']];
  for (const [find, repl] of edits) {
    const at = text.indexOf(find);
    if (at < 0) { fails++; failures.push(`${name} escape edit: ${JSON.stringify(find)} not in the document`); break; }
    const next = text.slice(0, at) + repl + text.slice(at + find.length);
    totalSteps++;
    session.edit({ start: at, end: at + find.length, text: repl });
    const why = eng.fresh(next).key !== session.key() ? 'edit ≠ fresh' : session.tokens(next) ?? session.consistent();
    const hd = session.hard();
    const bad = why ?? (hd.stopped ? 'the total lex stopped' : !hd.tree ? 'no tree' : null);
    if (bad !== null) { fails++; failures.push(`${name} escape edit ${JSON.stringify(repl)}: ${bad}`); break; }
    totalEqual++;
    text = next;
  }
}

// ── Targeted [Await]/[Yield] fork edit class ────────────────────────────────────────
// Flipping `async`/`*` on an enclosing function changes the RULE IDENTITY of its body
// (Block -> Block$A / Block$Y / Block$AY) — exactly what the build-time name-fork must
// survive incrementally. A body row keys on its forked rid, so an async-toggle FAR from a
// body statement must re-parse the body under the new family rather than reuse a
// cross-family row, and a surgery-eligible in-body keystroke must re-run the body
// statement's rule (Stmt$A, …) with the right ambient context. The random mutator above
// only hits these by luck; this scripts them. Each step stays edit≡fresh + self-consistent.
// The documents and edits are test/context-cases.ts's (the portable targets' Doc path runs them too).
function replaceOnce(text: string, find: string, repl: string): { next: string; edit: Edit } | null {
  const at = text.indexOf(find);
  if (at < 0) return null;
  return { next: text.slice(0, at) + repl + text.slice(at + find.length), edit: { start: at, end: at + find.length, text: repl } };
}
for (const name of ['javascript', 'typescript']) {
  const eng = await engineOf(name);
  const session = eng.session();
  for (const doc of CTX_DOCS) {
    let text = doc;
    try { session.open(text); } catch (e) { fails++; failures.push(`${name} fork-doc: parse THREW: ${(e as Error).message.slice(0, 60)}`); continue; }
    for (const [find, repl] of CTX_SCRIPT) {
      const m = replaceOnce(text, find, repl);
      if (!m) continue;
      totalSteps++;
      let fc: { key: string; errors: boolean };
      try { session.edit(m.edit); fc = eng.fresh(m.next); }
      catch (e) { fails++; if (failures.length < 10) failures.push(`${name} fork "${find}": THREW ${(e as Error).message.slice(0, 70)}`); break; }
      if (fc.errors) totalErr++;
      const a = fc.key;
      const b = session.key();
      if (a !== b) {
        fails++;
        let i = 0; while (i < a.length && a[i] === b[i]) i++;
        if (failures.length < 10) failures.push(`${name} fork "${find}"->"${repl}": edit ≠ fresh @${i}\n      fresh: …${a.slice(Math.max(0, i - 40), i + 60)}…\n      inc:   …${b.slice(Math.max(0, i - 40), i + 60)}…`);
        break;
      }
      const sc = session.consistent();
      if (sc !== null) { fails++; if (failures.length < 10) failures.push(`${name} fork "${find}": SELF-INCONSISTENT ${sc}`); break; }
      totalEqual++;
      text = m.next;
    }
  }
}

// ── Lexer-frame edit class ──────────────────────────────────────────────────────────
// A window re-lex restarts only at a token recorded outside every lexer frame (a template's
// `${ … }` hole) and resyncs only there, so every token that opens, continues or sits in a
// hole must record a non-zero depth. Every one-character insertion of the characters that
// open, close or change a frame, and every one-character deletion, at every offset of
// documents with holes (nested, sibling, adjacent to code): edited ≡ fresh, self-consistent.
// The random mutator above reaches a hole only by chance. With them, the portable Doc's documents
// (test/relex-edit-docs.ts): a `/` decided by the text after it, a paren-head keyword, and tokens
// decided by reading past their end + 1, each LOOK document with its own insertions (the relex
// anchor rule, src/ir/relex-family.ts).
type FrameDoc = string | { doc: string; ins: string[] };
// the text dialect's insertions: the frame characters, and a digit and `_` (a tag start or not)
const TEXT_INS = ['{', '}', '<', '>', '/', ';', 'x', ' ', '\n', '9', '_', '.'];
const FRAME_DOCS: Record<string, FrameDoc[]> = {
  javascript: ['f(a, `x${b + c}`);', 'let q = 1;\nf(`x${(b)}y${c}`);\ng`t${`u${v}`}w`;', ...HOLE_EDIT_DOCS, ...LOOK_EDIT_DOCS],
  typescript: ['let s: string = `a${b as T}c${{ d: 1 }.d}`;\nx = 1;', ...HOLE_EDIT_DOCS, ...LOOK_EDIT_DOCS],
  // element regions (JSX) share the frame stack: text, tags, holes, templates in holes, a
  // type-parameter signature the lexer decides by rewinding, `</*` outside elements
  typescriptreact: [
    'let s = `a${b}c${{ d: 1 }.d}`;\nx = 1;',
    'let a = <p>It\'s {x} 50%</p>;\nlet b = 1;',
    'f(<a b={c > d}><i/>t</a>, `x${<b>y</b>}`);',
    'type F = <T>(x: T) => T;\nlet g = <T,>(y: T) => <q>{y}</q>;',
    'let m = new Map</* c */string, X>();',
    'let m = f() < / 2;\nlet n = <T,>(y: T) => y;',
    // a type-parameter head veto reads one unit past its match (its trailing lookahead)
    'let g = <T extends U>(y: T) => y;\nlet h = <T = U,>(y: T) => y;',
    // a tag-only attribute string (no escapes, may span lines)
    'let a = <a b="\\" c=\'d\ne\'>t</a>;\nlet z = "q";',
  ],
  javascriptreact: ['let s = `a${b}c${`${d}`}`;\nx = 1;', 'let a = <><p>It\'s</p>{`${<b/>}`}</>;\nx</*c*/y;'],
  // CODE children (no text token) and the derived entry (every `<` in code opens an element):
  // directives and regions in children, a dynamic tag, an element right after a value, holes
  'test/fixtures/elementdialect': [
    'component C(a) {\n  <a k="v">@if (a) { <b/> } @else { "e" } {a}</a> "z" <c/>\n}',
    'component D() { <a><b>{1}</b><{t} id="d">"s"</{t}></a> }\ncomponent E() { "q" }',
    // a raw-text element (`rawText`): one body token up to `</style`; edits that break or make
    // the close tag, and an empty raw body
    'component S() { <a><style k="v">.a { b: "c" } <i></style>"t"</a> <style></style> }',
  ],
  // raw bodies in a root region, where the tokens around them are restart points: edits after the name of a close tag that
  // make it another name or make it this one again
  html: [{ doc: '<p>a</p><script>"</scripts>"</script><title>b</title>c', ins: [...TEXT_INS, 's', '"'] }],
  // TEXT children (test/fixtures/textdialect.ts), an `operand` entry (`<` is also relational):
  // edits that make or break a tag start (`<` before a blank, a digit, `<`, a letter, `{`), a
  // comparison next to an element, and a `<style>` raw or not by the `{` after its open tag
  'test/fixtures/textdialect': [
    { doc: 'component C(a) {\n  <p k="v">1 < 2 {a} <b/>x<9 <></></p>;\n  const z = a <b;\n  return <{a}>y</{a}>;\n}', ins: TEXT_INS },
    { doc: 'component S() { <style>{a}</style>; <style> .x{}</style>; <script>a<b</script> }', ins: TEXT_INS },
    // comments in text (`textTokens`): edits that make or break `/*`, `*/`, `//` and the blank
    // before it; an unterminated `/*` in text reads to the end of the file, past the element
    { doc: 'component C(a) {\n  <p>hi // n\n a/* c */b {a}// m\n</p>;\n  const z = 1; /* k */\n}', ins: [...TEXT_INS, '*'] },
    { doc: 'component C() { <p>q /*</p>; const z = 1; }', ins: ['*/', '*', '/', ' ', 'x'] },
    // directives (derived openers, heads, bodies, continuations): edits that make and break an
    // opener (`@if (` / `@iffy`), a head's parens and braces, a body's closer, a continuation;
    // and an opener / a continuation made by closing a comment after the element (their tests
    // read the comment to the end of the file)
    { doc: 'component C(a) {\n  <p>x @if (a) { y <b/> } @else if ({a}.a) {m} @else { n } z@for await (i of a) {{i}} @empty {e}</p>;\n}', ins: ['{', '}', '<', '/', ';', 'x', ' ', '\n', '@', '(', ')', 'e', 'f'] },
    { doc: 'component C(a) { <p>@if /* (a) {y}</p>; const z = 1; }', ins: ['*/ (a) {y}</p>; ', '*/'] },
    { doc: 'component C(a) { <p>@if (a) {y} @else /* {n}</p>; const z = 1; }', ins: ['*/ {n}</p>; ', '*/'] },
  ],
};
// (`"` and `\` make lex errors: inside an undecided type-parameter signature an error is the
// signature's rewind verdict, in the strict and the recovering pass alike)
const FRAME_INS = ['`', '$', '{', '}', '(', ')', '<', '>', '/', ':', ',', 'x', ' ', '\n', '"', '\\'];
let frameSteps = 0;
for (const [name, docs] of Object.entries(FRAME_DOCS)) {
  const eng = await engineOf(name);
  const session = eng.session();
  for (const fd of docs) {
    const doc = typeof fd === 'string' ? fd : fd.doc;
    const edits: Edit[] = [];
    for (let at = 0; at <= doc.length; at++) {
      for (const ins of typeof fd === 'string' ? FRAME_INS : fd.ins) edits.push({ start: at, end: at, text: ins });
      if (at < doc.length) edits.push({ start: at, end: at + 1, text: '' });
    }
    for (const edit of edits) {
      const next = doc.slice(0, edit.start) + edit.text + doc.slice(edit.end);
      totalSteps++; frameSteps++;
      let fc: { key: string; errors: boolean };
      try { session.open(doc); session.edit(edit); fc = eng.fresh(next); }
      catch (e) { fails++; if (failures.length < 10) failures.push(`${name} frame ${JSON.stringify(edit)} on ${JSON.stringify(doc)}: THREW ${(e as Error).message.slice(0, 70)}`); continue; }
      if (fc.errors) totalErr++;
      const a = fc.key;
      const b = session.key();
      if (a !== b) {
        fails++;
        let i = 0; while (i < a.length && a[i] === b[i]) i++;
        if (failures.length < 10) failures.push(`${name} frame ${JSON.stringify(edit)} on ${JSON.stringify(doc)}: edit ≠ fresh @${i}\n      fresh: …${a.slice(Math.max(0, i - 40), i + 60)}…\n      inc:   …${b.slice(Math.max(0, i - 40), i + 60)}…`);
        continue;
      }
      const sc = session.consistent();
      if (sc !== null) { fails++; if (failures.length < 10) failures.push(`${name} frame ${JSON.stringify(edit)}: SELF-INCONSISTENT ${sc}`); continue; }
      totalEqual++;
    }
  }
}
console.log(`  lexer-frame edits: ${frameSteps} one-character edits over ${Object.values(FRAME_DOCS).flat().length} documents`);

// The per-token frame-depth record is one byte and only a zero is read: it must SATURATE at 255.
// A wrap at 256 nested holes would record 0 inside them and offer those tokens as relex anchors.
// Documents with 254 … 257 (and 300) nested template holes: an edit inside the innermost hole,
// one that closes a template there, and two after the nest.
let deepSteps = 0;
{
  const eng = await engineOf('javascript');
  const session = eng.session();
  for (const n of [254, 255, 256, 257, 300]) {
    const doc = 'a = ' + '`${'.repeat(n) + 'x' + '}`'.repeat(n) + ';\nb = 1;\nc = 2;';
    const x = doc.indexOf('x');
    const edits: Edit[] = [
      { start: x, end: x + 1, text: 'y' }, { start: x + 1, end: x + 1, text: '`' },
      { start: doc.indexOf('1;'), end: doc.indexOf('1;') + 1, text: '3' }, { start: doc.indexOf('2;'), end: doc.indexOf('2;') + 1, text: '`' },
    ];
    for (const edit of edits) {
      totalSteps++; deepSteps++;
      const next = doc.slice(0, edit.start) + edit.text + doc.slice(edit.end);
      session.open(doc); session.edit(edit); const fc = eng.fresh(next);
      if (fc.errors) totalErr++;
      const a = fc.key;
      const b = session.key();
      if (a !== b) { fails++; if (failures.length < 10) failures.push(`javascript ${n} nested holes ${JSON.stringify(edit)}: edit ≠ fresh`); continue; }
      totalEqual++;
    }
  }
}
console.log(`  deep-hole edits: ${deepSteps} edits on documents with 254-300 nested template holes`);

// ── TypeScript: adversarial boundary edits and a long session (from incremental-verify) ──
// A token ending exactly at the damage start can be EXTENDED under maximal munch ('b'+'x' = 'bx',
// '='+'=' = '==', deleting a gap glues neighbours): these pairs pin the strict-< restart anchor
// (seeded random sessions missed that hole). The first pairs pin the recovery protocol: a
// pre-edit RECOVERY tree must not leak its probe reaches, rows or shape into the edited re-parse.
// Each pair: parse the base, edit it to the second text (the range from a prefix/suffix diff), ≡ fresh.
{
  const eng = await engineOf('typescript');
  const session = eng.session();
  const diffChange = (a: string, b: string): Edit => {
    const minL = Math.min(a.length, b.length);
    let s = 0;
    while (s < minL && a.charCodeAt(s) === b.charCodeAt(s)) s++;
    let e = 0;
    while (e < minL - s && a.charCodeAt(a.length - 1 - e) === b.charCodeAt(b.length - 1 - e)) e++;
    return { start: s, end: a.length - e, text: b.slice(s, b.length - e) };
  };
  const GLUE: Array<[string, string]> = [
    ['class za {" z', 'zlass za {" z'],
    ['funtionzaaz( a z { }', 'funtiznzaaz( a z { }'],
    ['function \\u{0} ( (aa ) { }', 'functionx \\u{0} ( (aa ) { }'],
    ['const x = f(1, 2);', 'const x = f(1, 2;'],
    ['function g() { return 1; }', 'function g() { return 1;'],
    ['const a = 1;\nconst b = 2;\n', 'const a = 1;\nconst bx = 2;\n'],
    ['let a = b; let c = 1;\n', 'let a = b1; let c = 1;\n'],
    ['if (a = b) { f(); }\n', 'if (a == b) { f(); }\n'],
    ['const x = a b;\n', 'const x = ab;\n'],
    ['const q = w / 2;\n', 'const q = w /= 2;\n'],
    ['const t = a + b;\n', 'const t = a ++ b;\n'],
    ['const u = x<y>(z);\n', 'const u = x<y>>(z);\n'],
    ['f(a, b);\ng(c);\n', 'f(a, bc);\ng(c);\n'],
    // expression-splitting ';' injections (structure breaks, not appended garbage)
    ['const x = a + b;\n', 'const x = a; + b;\n'],
    ['const y = (a + b) * c;\n', 'const y = (a +; b) * c;\n'],
    ['const z = obj.m(1).n;\n', 'const z = obj.m(;1).n;\n'],
  ];
  for (const [base, edited] of GLUE) {
    totalSteps++;
    session.open(base);
    session.edit(diffChange(base, edited));
    const fc = eng.fresh(edited);
    if (fc.errors) totalErr++;
    const a = fc.key;
    const b = session.key();
    if (a !== b) { fails++; if (failures.length < 10) failures.push(`typescript glue ${JSON.stringify(edited.slice(0, 30))}: edit ≠ fresh`); continue; }
    totalEqual++;
  }
  console.log(`  boundary-glue edits: ${GLUE.length} TypeScript edit pairs`);

  // A long edit session on one document: every edit ≡ fresh. Edits: inserts, deletions,
  // replacements, statement insertions at a line boundary, appends, on an in-repo source. (On the
  // emitted-JS parser this session also forced its arena compaction; the total document keeps no
  // arena, so there is no such path to reach.)
  const cSes = eng.session();
  let cSeed = 0x2F6E2B1;
  const cRand = (n: number) => Math.floor(((cSeed = (cSeed * 48271) % 0x7fffffff) / 0x7fffffff) * n);
  const C_INS = ['x', '_v', '42', ' + y', '.m', '()', ' /*c*/ ', '"s"', 'await ', '!', '?', ';', '; '];
  const C_STMTS = ['const q9 = 1;\n', 'function g9(a) { return a; }\n', 'if (x9) { y9(); }\n', '// note\n', 'type T9 = string | number;\n'];
  const cMutate = (text: string): { next: string; edit: Edit } => {
    switch (cRand(5)) {
      case 0: { const at = cRand(text.length); const ins = C_INS[cRand(C_INS.length)]; return { next: text.slice(0, at) + ins + text.slice(at), edit: { start: at, end: at, text: ins } }; }
      case 1: { const at = cRand(Math.max(1, text.length - 8)); const n = 1 + cRand(6); return { next: text.slice(0, at) + text.slice(at + n), edit: { start: at, end: at + n, text: '' } }; }
      case 2: { const at = cRand(Math.max(1, text.length - 1)); return { next: text.slice(0, at) + 'z' + text.slice(at + 1), edit: { start: at, end: at + 1, text: 'z' } }; }
      case 3: {
        const lines = text.split('\n');
        const at = cRand(lines.length);
        const stmt = C_STMTS[cRand(C_STMTS.length)].trimEnd();
        lines.splice(at, 0, stmt);
        const start = at === 0 ? 0 : lines.slice(0, at).join('\n').length + 1;
        return { next: lines.join('\n'), edit: { start, end: start, text: stmt + '\n' } };
      }
      default: { const stmt = '\n' + C_STMTS[cRand(C_STMTS.length)]; return { next: text + stmt, edit: { start: text.length, end: text.length, text: stmt } }; }
    }
  };
  let ctext = readFileSync(new URL('../src/grammar/types.ts', import.meta.url), 'utf-8');
  cSes.open(ctext);
  let cEqual = 0;
  for (let k = 0; k < 120; k++) {
    const { next, edit } = cMutate(ctext);
    totalSteps++;
    const fc = eng.fresh(next);
    cSes.edit(edit);
    if (fc.errors) totalErr++;
    const a = fc.key;
    const b = cSes.key();
    if (a === b) { cEqual++; totalEqual++; }
    else { fails++; if (failures.length < 10) failures.push(`typescript compact step ${k}: edit ≠ fresh`); }
    ctext = next;
  }
  console.log(`  long session: ${cEqual}/120 edits ≡ fresh`);
}

console.log(`incremental-grammars: ${totalEqual}/${totalSteps} steps equal+consistent across ${GRAMMARS.length} grammars (${totalErr} recovered with errors)`);
console.log(`  steps where the total lex stops (no tree, one diagnostic at the error): ${GRAMMARS.map((g) => `${g} ${hardSteps.get(g) ?? 0} (${hardLeft.get(g) ?? 0} edits leaving one)`).join(', ')}`);
for (const s of failures) console.log('  ✗ ' + s);
if (fails > 0) {
  console.error('✗ cross-grammar incremental equivalence violated');
  process.exit(1);
}
console.log('✓ every grammar: edited re-parses byte-identical to fresh, trees self-consistent, no throws');
