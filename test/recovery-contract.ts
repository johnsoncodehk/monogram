// The recovered-tree contract (recovery-1/DESIGN.md section 1), checked on one parseTotal outcome of
// a rejected input, and its measurements. Used by the recovery class (test/portable-recovery.ts).
//   P1 a root; P4 lossless: leaves in order, non-overlapping, each a token (or the tokens of a composed
//   operator), every token a leaf; a `$missing` is zero-width
//   with no children; a node's span is its children's; P5 one diagnostic per repair node, in tree
//   order, at its span (`expected …` for a `$missing`, `unexpected …` for an `$error`). One repair
//   node may stand for several leaves: a `$missing` for a whole missing operand (`expected <Rule>`)
//   and, in a markup grammar (a container arm), for a whole missing end tag (`expected '</i>'`); a
//   tag that does not parse is one `$error` in its element's place (inside an element the content
//   rule's node over it, at the top level a bare `$error`), and so is an end tag naming no open element;
//   an end tag's wrong name in an element region entered from code is one `$error` over the name, but
//   says what stood there to be written (`expected '</a>'`), and P10 writes it in its place;
//   P10 repair validity: each `$missing` replaced by its literal (or a sample token of its kind)
//   between the tokens it stands between, each `$error` span blanked (its white space kept, so no
//   token's line-break flag moves), the strict parser accepts the text.
//   A `$missing`'s offset is the start of the token after it (at the end of the input, the last
//   token's end: each target's enMiss). The trivia before that token ends there, and a line comment
//   can end there too: in a newline-mode grammar the line break after the comment is a token. So
//   the substitute goes at the end of the token BEFORE the `$missing` (the input's start when there
//   is none). That is the start of the gap, and no trivia can hold it.
//   A total lex can put zero-width tokens at the `$missing`'s offset (indent mode's layout tokens: a
//   Newline, Indent or Dedent at the start of a line; a template tail at the end of the input). In
//   the stream they come before the `$missing`'s offset ends, but in the tree some of them can come
//   after the `$missing`, so the token before it is read in TREE order: the leaf before it. A leaf
//   with a width: the substitute goes at its end, and no line break is written (the line break is
//   the layout tokens' after the `$missing`: written before the substitute it would move it to the
//   next line); a zero-width leaf (a layout token the tree puts before the `$missing`), or none: the
//   substitute goes at the offset, after the line's indentation, with no white space before it.
//   Where the tokens around the `$missing` touch (no gap between them in the input), the substitute
//   is written touching both, as the input had them (a grammar's `adjacent` reads that gap:
//   `<a v-:/>` repaired with a name after `:` is `<a v-:href/>`), unless the lexer would then join it
//   to a neighbour (`(1)2` with `in` supplied): then between blanks, as everywhere else.
import { compileTokenizer, lexSpecOf } from '../src/interpreter/lexer.ts';
import { slashFormsOf } from '../src/grammar/grammar-analysis.ts';
import type { Grammar } from '../src/grammar/types.ts';
export type Tok = { off: number; end: number; kind: string; text: string };
/** The P10 substitute of a missing operand (`expected <Rule>`, a Pratt rule's NUD repair), added to
 *  `samples` (a sample token per kind) by rule name: a minimal operand of the rule, the grammar's
 *  identifier token (ParserIR.identToken: every operand rule of the ECMAScript grammars admits a
 *  name: a reference, a type reference) when the lists hold a sample of it, else the rule's first
 *  NUD token arm (`nudToks`) that has one. A token or rule that declares a label is named by it in
 *  its `expected …` (ParserIR.tokenLabels / ruleLabels): its sample is added under the label too. */
export function withOperandSamples(ir: { identToken: string | null; rules: { kind: string; name: string; nudToks?: string[] }[]; tokenLabels: Record<string, string>; ruleLabels: Record<string, string> }, samples: Map<string, string>): Map<string, string> {
  const out = new Map(samples);
  for (const r of ir.rules) {
    if (r.kind !== 'pratt' || out.has(r.name)) continue;
    const k = [ir.identToken, ...(r.nudToks ?? [])].find((x) => x !== null && samples.has(x));
    if (k) out.set(r.name, samples.get(k)!);
  }
  for (const [name, label] of [...Object.entries(ir.tokenLabels), ...Object.entries(ir.ruleLabels)]) if (out.has(name)) out.set(label, out.get(name)!);
  return out;
}
type Node = { rule?: string; tokenType?: string; children?: Node[]; offset: number; end: number };
export type ContractRow = {
  missing: number; errors: number; fallbacks: number; errSpans: number[]; errShare: number[]; attempts: number; steps: number; strictSteps: number;
  p10: 'missing-only' | 'with-error' | 'unchecked'; p10ok: boolean;
  // A whole plan's (undefined in others): the only repair is the entry's trailing `$error` over the
  // tokens it left (recovery-family.ts riTailOk), the cheapest repair a whole entry has.
  tailOnly?: boolean;
  // A mutant's (`damage`; absent: its original is unknown).
  errTokens?: number; stable?: boolean;
};
const at = (src: string) => JSON.stringify(src.length > 90 ? src.slice(0, 90) + '…' : src);

export function checkContract(src: string, toks: Tok[], root: Node | null, errors: [number, number, string][], steps: number, attempts: number, strictSteps: number,
  samples: Map<string, string>, accepts: (s: string) => boolean, lineBreak: RegExp, bad: string[], p10Gate: (k: ContractRow['p10']) => boolean = () => true, whole = false,
  lex: (s: string) => { off: number; end: number }[] | null = () => null): ContractRow | null {
  if (root === null) { bad.push(`P1: no root — ${at(src)}`); return null; }
  const leaves: Node[] = [], reps: Node[] = [];
  // The leaf before each repair node in tree order (undefined: none).
  const leafBefore = new Map<Node, Node | undefined>();
  const walk = (x: Node): void => {
    if (x.tokenType !== undefined) { leaves.push(x); return; }
    const ks = x.children ?? [];
    if (x.rule === '$missing' || x.rule === '$error') reps.push(x), leafBefore.set(x, leaves[leaves.length - 1]);
    if (x.rule === '$missing' && (ks.length !== 0 || x.offset !== x.end)) bad.push(`P4: a $missing with children or a width — ${at(src)}`);
    // An extra token is text taken out: an `$error` over tokens of no width (an indent lexer's layout)
    // takes out nothing and names a token it does not hold (recovery-family.ts riErrTok refuses one).
    // At the end of the input the tokens left are skipped whatever their width (riSkip: every token is
    // a leaf; an unterminated template's zero-width tail).
    if (x.rule === '$error' && ks.length !== 0 && x.offset === x.end && x.end < src.length) bad.push(`P4: an $error over no text — ${at(src)}`);
    if (ks.length && (x.offset !== ks[0]!.offset || x.end !== ks[ks.length - 1]!.end)) bad.push(`P4: ${x.rule}'s span [${x.offset}, ${x.end}) is not its children's — ${at(src)}`);
    ks.forEach(walk);
  };
  walk(root);
  // A leaf is a token, or the adjacent tokens a composed operator spans (`>>>` read from three '>').
  const starts = new Set(toks.map((t) => t.off)), ends = new Set(toks.map((t) => t.end));
  let last = -1;
  for (const l of leaves) {
    if (!starts.has(l.offset) || !ends.has(l.end)) { bad.push(`P4: a leaf [${l.offset}, ${l.end}) is no token — ${at(src)}`); break; }
    if (l.offset < last) { bad.push(`P4: leaves out of order at ${l.offset} — ${at(src)}`); break; }
    last = l.end;
  }
  const covered = (t: Tok) => leaves.some((l) => l.offset <= t.off && t.end <= l.end);
  const lost = toks.filter((t) => !covered(t));
  if (lost.length) bad.push(`P4: token ${JSON.stringify(lost[0]!.text)} at ${lost[0]!.off} is no leaf — ${at(src)}`);
  // The repair of an end tag's NAME (recovery-family.ts riEndName; an element region entered from code): it stands right
  // after the token that opens the end tag, and its diagnostic spells the end tag (`expected '</a>'`): an `$error` over
  // the wrong name, or a `$missing` for no name. What stands for it: the name, and the end tag's last character (its
  // tagClose) where none is after it. Undefined: another repair.
  const endName = (r: Node, msg: string): string | undefined => {
    const open = leafBefore.get(r), lit = /^expected '([\s\S]*)'$/.exec(msg)?.[1];
    const text = open && src.slice(open.offset, open.end);
    // (that token is a mark such as `</`, no word: `in` before a missing `interface` is another repair)
    if (!text || text.length < 2 || /[\w$]/.test(text) || !lit?.startsWith(text) || lit.length < text.length + 2) return undefined;
    const rest = lit.slice(text.length), next = toks.find((t) => t.off >= r.end);
    return next?.text === rest.slice(-1) ? rest.slice(0, -1) : rest;
  };
  // P5
  if (reps.length !== errors.length) bad.push(`P5: ${reps.length} repair nodes, ${errors.length} diagnostics — ${at(src)}`);
  else reps.forEach((r, i) => {
    const [o, e, msg] = errors[i]!;
    const want = r.rule === '$missing' || endName(r, msg) !== undefined ? 'expected ' : 'unexpected ';
    if (o !== r.offset || e !== r.end || !msg.startsWith(want)) bad.push(`P5: ${r.rule} [${r.offset}, ${r.end}) has the diagnostic ${JSON.stringify(errors[i])} — ${at(src)}`);
  });
  // P10
  // Whether the gap [a, b) holds a line break the lexer breaks a line at. A line-break character
  // inside a comment is the comment's text (envtpl's `#` comment runs up to LF and holds a CR):
  // a token written right after it is still comment, so `ins` there lexes as no token of its own.
  // Without a lexer (lex answers null) every line-break character counts.
  const gapBreak = (a: number, b: number, ins: string): boolean => {
    for (let q = a; q < b; q++) {
      if (!lineBreak.test(src[q]!)) continue;
      const ts = lex(`${src.slice(0, q + 1)} ${ins} ${src.slice(q + 1)}`);
      if (!ts || ts.some((t) => t.off === q + 2 && t.end === q + 2 + ins.length)) return true;
    }
    return false;
  };
  let text = src, checkable = true;
  const nMiss = reps.filter((r) => r.rule === '$missing').length;
  for (let i = reps.length - 1; i >= 0; i--) {
    const r = reps[i]!;
    const name = endName(r, errors[i]?.[2] ?? '');
    if (name !== undefined) { text = `${text.slice(0, r.offset)} ${name} ${text.slice(r.end)}`; continue; }
    if (r.rule === '$error') { text = text.slice(0, r.offset) + text.slice(r.offset, r.end).replace(/\S/g, ' ') + text.slice(r.end); continue; }
    const msg = errors[i]?.[2] ?? '';
    const lit = /^expected '([\s\S]*)'$/.exec(msg);
    const kind = lit ? undefined : /^expected ([\s\S]+)$/.exec(msg)?.[1];
    const ins = lit ? lit[1]! : kind !== undefined ? samples.get(kind) : undefined;
    if (ins === undefined) { checkable = false; break; }
    // At the end of the token before it (the header: the node's own offset can be the end of a line
    // comment). The parse never reads a supplied token's line-break flag, only the real tokens': a
    // line break between the token before and the one after is kept on both sides of the supplied
    // token, written before it and left in the gap after it (`( { *g()⏎h() {} })`: the body-less
    // `*g()` ends at the break, then the supplied ','; `{ x⏎++⏎break }`: the supplied operand of `++`,
    // then `break` on its own line). A line break is one the grammar's lexer breaks a line at
    // (`lineBreak`). In newline mode that is LF / CR, and outside a flow bracket each one is a token,
    // so a gap holds one only inside a flow bracket, where '\n' is white space. An LS / PS in a
    // comment there is the comment's text.
    if (toks.some((t) => t.off === r.offset && t.end === r.offset)) {
      // (zero-width tokens at the offset: the leaf before it in tree order, as the header says)
      const prev = leafBefore.get(r);
      text = prev && prev.end > prev.offset ? `${text.slice(0, prev.end)} ${ins} ${text.slice(prev.end)}` : `${text.slice(0, r.offset)}${ins} ${text.slice(r.offset)}`;
      continue;
    }
    const prev = toks.filter((t) => t.end <= r.offset).pop();
    const at0 = prev ? prev.end : 0;
    if (prev && at0 === r.offset && r.offset < src.length) {
      // the tokens around it touch: written touching both where it lexes as a token of its own there
      const glued = `${text.slice(0, at0)}${ins}${text.slice(at0)}`, ts = lex(glued);
      if (ts && ts.some((t) => t.end === at0) && ts.some((t) => t.off === at0 && t.end === at0 + ins.length) && ts.some((t) => t.off === at0 + ins.length)) { text = glued; continue; }
    }
    const nl = gapBreak(at0, r.offset, ins) ? '\n' : ' ';
    text = `${text.slice(0, at0)}${nl}${ins} ${text.slice(at0)}`;
  }
  const p10: ContractRow['p10'] = !checkable ? 'unchecked' : nMiss === reps.length ? 'missing-only' : 'with-error';
  const p10ok = checkable && accepts(text);
  if (checkable && !p10ok && p10Gate(p10)) bad.push(`P10: the repaired text is rejected: ${at(text)} — ${at(src)}`);
  // The totality fallback's `$error` nodes are top-level entries (children of the root); a skip
  // inside an entry is a local repair. The measurements are the fallback's. Where the scope is the
  // whole input (`whole`: the root is the entry's node, no top-level entries), the fallback is the
  // root over one `$error` of every token; an `$error` beside other children is the entry's own
  // repair (an extra token before its first token or after its last: recovery-family.ts riRdInOf).
  const kids = root.children ?? [];
  const errs = whole ? (kids.length === 1 && kids[0]!.rule === '$error' ? [kids[0]!] : []) : kids.filter((r) => r.rule === '$error');
  const span = (r: Node) => toks.filter((t) => t.off >= r.offset && t.end <= r.end).length;
  return {
    missing: nMiss, errors: reps.length - nMiss, fallbacks: errs.length, errSpans: errs.map(span), errShare: errs.map((r) => span(r) / Math.max(1, toks.length)),
    attempts, steps, strictSteps, p10, p10ok,
    ...(whole ? { tailOnly: errs.length === 0 && reps.length === 1 && reps[0] === kids[kids.length - 1] && reps[0]!.rule === '$error' && reps[0]!.end === (toks[toks.length - 1]?.end ?? -1) } : {}),
  };
}

/** A mutant's DAMAGE and STABILITY (test/mutation-corpus.ts Mutant: the original's [at, at + del)
 *  edited, the text growing by `delta`; the original text parsed to `orig`): `errTokens`, the tokens
 *  inside `$error` nodes (every one, not only the root's); `stable`, whether the tree outside the
 *  damaged region is the original's. The damaged region is the edit's span (widened over a token
 *  it touches) widened over every `$missing` and `$error` node; the original's is the same, its
 *  end shifted by the edit. In each tree what lies inside the region is cut out (a leaf or node
 *  within it, a zero-width one at its edge too), each node keeping its kind and the children
 *  left. The top-level entries (the root's children) left wholly before the region, and those
 *  left wholly after it (offsets shifted by the edit), must be the original's, in order: the same
 *  kinds, the same leaves, and between two children (or before the first, after the last) the
 *  same region content, up to the edit: the same unedited tokens, in order, and a `$missing` only
 *  where the original has edited text (the repair stands in for the edit); the edit's own text may
 *  go (the original's edited tokens) or come (the mutant's inserted ones, an `$error` of them).
 *  The CST names a node by its rule, not its alternative, so that content is what tells a call
 *  `g()` from a parenthesis `( $missing )`, a tag's template (`a?.` skipped) from a template, a
 *  name from a member name (`$missing '.'` before `x`).
 *  Both trees hold every token as a leaf, punctuation included (the default CST): an entry's
 *  extent is then its own tokens, as the parse attributed them, a statement's ';' or a leading
 *  '(' included. */
export function damage(root: Node, orig: Node, toks: Tok[], at: number, del: number, delta: number): { errTokens: number; stable: boolean } {
  // The edit: the original's [at, at + del) is the mutant's [at, at + del + delta) (an insertion's
  // trailing space included), widened over a mutant token it touches (a deletion that joins two
  // tokens, a literal glued to its neighbour: `b;` -> `bdebugger`).
  let eLo = at, eHi = at + del + delta;
  const end = eHi;
  for (const t of toks) if (t.off < end && t.end > at) eLo = Math.min(eLo, t.off), eHi = Math.max(eHi, t.end);
  let lo = eLo, hi = eHi;
  const errs: Node[] = [];
  const walk = (x: Node): void => {
    if (x.rule === '$missing' || x.rule === '$error') { lo = Math.min(lo, x.offset); hi = Math.max(hi, x.end); if (x.rule === '$error') errs.push(x); }
    (x.children ?? []).forEach(walk);
  };
  walk(root);
  const errTokens = toks.filter((t) => errs.some((e) => e.offset <= t.off && t.end <= e.end)).length;
  // One tree with what lies inside its region [l, h] cut out (null: nothing is left of it), offsets
  // in the original's coordinates. `gaps[i]` is the region content before kept child i (the last:
  // after them all), flattened: `E` a token of the edit (the original's edited, the mutant's
  // inserted: inside [el, eh]), `M` a `$missing`, else the token itself (`U`: unedited). A node's
  // span is its children's (P4), so it is recomputed from what is left; a childless one keeps its own.
  type Cut = { s: string; ks: Cut[]; gaps: string[][]; off: number; end: number };
  const inside = (x: Node, l: number, h: number) => l <= x.offset && x.end <= h;
  const tree = (l: number, h: number, el: number, eh: number, pos: (p: number) => number) => {
    const key = (x: Node) => `${x.rule ?? x.tokenType}@${pos(x.offset)}+${x.end - x.offset}`;
    const flat = (x: Node, out: string[]): void => {
      if (x.rule === '$missing') out.push('M');
      else if (x.children === undefined) out.push(inside(x, el, eh) ? 'E' : `U${key(x)}`);
      else x.children.forEach((y) => flat(y, out));
    };
    const cut = (x: Node): Cut | null => {
      if (inside(x, l, h)) return null;
      if (!x.children?.length) return { s: key(x), ks: [], gaps: [[]], off: x.offset, end: x.end };
      const ks: Cut[] = [], gaps: string[][] = [[]];
      for (const y of x.children) {
        const c = cut(y);
        if (c) ks.push(c), gaps.push([]);
        else flat(y, gaps[gaps.length - 1]!);
      }
      return ks.length ? { s: x.rule!, ks, gaps, off: ks[0]!.off, end: ks[ks.length - 1]!.end } : null;
    };
    return cut;
  };
  // A gap of the mutant against the original's: the same unedited tokens in order, and between
  // two of them a `$missing` only where the original has edited text (the repair stands in for
  // the edit); the edit's own text may go (the original's) or come (the mutant's).
  const gapOk = (m: string[], o: string[]): boolean => {
    const us = (g: string[]) => g.filter((x) => x[0] === 'U');
    if (us(m).join() !== us(o).join()) return false;
    const slots = (g: string[]) => { const ss: string[][] = [[]]; for (const x of g) if (x[0] === 'U') ss.push([]); else ss[ss.length - 1]!.push(x); return ss; };
    const so = slots(o);
    return slots(m).every((s, i) => !s.includes('M') || so[i]!.includes('E'));
  };
  const same = (m: Cut, o: Cut): boolean => m.s === o.s && m.ks.length === o.ks.length && m.ks.every((k, i) => same(k, o.ks[i]!))
    && m.gaps.every((g, i) => gapOk(g, o.gaps[i]!));
  const ohi = hi - delta, oeHi = eHi - delta, eEnd = at + del + delta;
  const mCut = tree(lo, hi, eLo, eHi, (p) => (p >= eEnd ? p - delta : p)), oCut = tree(lo, ohi, eLo, oeHi, (p) => p);
  const side = (n: Node, cut: (x: Node) => Cut | null, keep: (y: Cut) => boolean): Cut[] =>
    (n.children ?? []).map(cut).filter((y): y is Cut => y !== null && keep(y));
  const eq = (m: Cut[], o: Cut[]) => m.length === o.length && m.every((x, i) => same(x, o[i]!));
  const stable = eq(side(root, mCut, (y) => y.end <= lo), side(orig, oCut, (y) => y.end <= lo))
    && eq(side(root, mCut, (y) => y.off >= hi), side(orig, oCut, (y) => y.off >= ohi));
  return { errTokens, stable };
}
const q = (xs: number[], p: number): number => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };
const mpm = (xs: number[], f = (x: number) => String(x)) => `median ${f(q(xs, 0.5))}, p90 ${f(q(xs, 0.9))}, max ${f(q(xs, 1))}`;
/** The measurements over the rejected inputs (the coordinator's (a)-(c)). */
export function summarize(label: string, rows: (ContractRow | null)[]): string {
  const rs = rows.filter((r): r is ContractRow => r !== null);
  const fb = rs.filter((r) => r.fallbacks > 0).length, tail = rs.filter((r) => r.tailOnly).length;
  const spans = rs.flatMap((r) => r.errSpans), shares = rs.flatMap((r) => r.errShare);
  const pct = (a: number, b: number) => `${(100 * a / Math.max(1, b)).toFixed(1)}%`;
  const dm = rs.filter((r) => r.stable !== undefined);
  const mo = rs.filter((r) => r.p10 === 'missing-only'), we = rs.filter((r) => r.p10 === 'with-error'), un = rs.filter((r) => r.p10 === 'unchecked');
  return [
    `${label}: ${rs.length} rejected inputs recovered; repairs: $missing ${rs.reduce((s, r) => s + r.missing, 0)}, $error ${rs.reduce((s, r) => s + r.errors, 0)} (of them the fallback's ${spans.length})`,
    `  the fallback on ${fb} (${pct(fb, rs.length)}); its $error spans in tokens ${mpm(spans)}; as a share of the input's tokens ${mpm(shares, (x) => pct(x, 1))}`,
    ...(rs.some((r) => r.tailOnly !== undefined) ? [`  only a trailing $error over the tokens the entry left on ${tail} (${pct(tail, rs.length)})`] : []),
    `  attempts per input ${mpm(rs.map((r) => r.attempts))}; recovered / strict interpreted steps ${mpm(rs.map((r) => r.steps / Math.max(1, r.strictSteps)), (x) => x.toFixed(2))}`,
    `  damage: more than N tokens inside \$error nodes on ${[1, 3, 5].map((k) => `${pct(dm.filter((r) => r.errTokens! > k).length, dm.length)} (N = ${k})`).join(', ')}; stable outside the damaged region on ${pct(dm.filter((r) => r.stable).length, dm.length)} (of ${dm.length} with their original)`,
    `  P10 checkable on ${mo.length + we.length} (${pct(mo.length + we.length, rs.length)}): $missing only ${mo.length} (holds ${mo.filter((r) => r.p10ok).length}), with $error ${we.length} (holds ${we.filter((r) => r.p10ok).length}); unchecked ${un.length}`,
  ].join('\n');
}

// In a grammar with slash forms a parse reads a slash in the form it demands, so the tokens of a tree are the
// lexer's in the forms the tree states: a leaf that begins with a slash is the regex token or a slash literal.
// Where those are the lexer's guesses the tokens are the guessed ones (`toks`); else the total lex runs again with
// the tree's forms (TS_LEX_AS), and a tree is held to that: a leaf of no such lex, or a token of it that is no leaf, fails.
// A tagOpen has two forms as well where the grammar's elements have a type-parameter signature (trail.algo.ts recode,
// retag): the leaf after the `>` of a type-parameter list or of a start tag states it, a text token (true) or the
// signature's bracket (false); any other leaf is the same token in both.
// (lexed: the tokens the strict lexer gives before its error, the ones an interpreted strict parse runs on.)
type SlashLex = { toks: <T extends { off: number; kind: string }>(src: string, toks: T[], root: Node, lex: (src: string, forms: [number, boolean][]) => T[] | null) => T[]; lexed: (src: string, error: unknown) => number };
export function slashLexOf(grammar: Grammar): SlashLex | null {
  const forms = slashFormsOf(grammar);
  if (forms === null) return null;
  const lex = compileTokenizer(lexSpecOf(grammar), true), el = grammar.elements, signature = el?.typeParameters?.signature;
  return {
    toks: (src, toks, root, lexTotal) => {
      const guess = new Map(toks.map((t) => [t.off, t.kind === forms.regex])), forced = new Map<number, boolean>();
      let differs = false, close = false;
      const open: number[] = [];   // the tagOpens not closed yet
      const walk = (x: Node): void => {
        if (x.children) { x.children.forEach(walk); return; }
        if (signature) {
          const lit = src.slice(x.offset, x.end), text = x.tokenType === el!.text;
          // (the lexer's guess is not on the tagOpen itself: such a form asks for the lex)
          if (close && (text || lit === signature.open) && open.length > 0) forced.set(open[open.length - 1]!, text), differs = true;
          if (close) open.pop();
          close = !text && lit === el!.tagClose;
          if (!text && lit === el!.tagOpen) open.push(x.offset);
        }
        const rx = x.tokenType === forms.regex;
        if (!rx && !forms.lits.includes(src.slice(x.offset, x.end))) return;
        forced.set(x.offset, rx);
        if (guess.get(x.offset) !== rx) differs = true;
      };
      walk(root);
      return differs ? lexTotal(src, [...forced])! : toks;
    },
    lexed: (src, error) => {
      const at = /at offset (\d+)/.exec((error as Error).message);
      if (at === null) throw error;
      return lex(src).filter((t) => t.offset < Number(at[1])).length;
    },
  };
}
// The tokens the recovering parse of a rejected text reads: its total lex, (a grammar with slash forms) with the slash at each offset of
// `forms` read as said (true: the regex token), (a grammar with a mending lex, mend-family.ts) with what the text leaves open closed.
// __mended: whether the last parse read the mending lex's tokens.
// (the mending lex reads the text in the parser's own forms first: that lex says where it goes back.)
const lexAs = (slash: boolean, mend: boolean, gw: string): string => `
export function __lexTotalAs(src: string, forms: [number, boolean][]): Token[] {${mend ? '\n  const ask = mendAsk(src, lexAll(src, true)[0]);' + (slash ? `\n  const went = ask ? mendToks(src${gw}, true, [])[2] : [];` : '') : ''}
  ${slash ? '_lg = forms.map(([o, rx]) => o * 2 + (rx ? 1 : 0)); _so = []; try { ' : ''}${mend ? `if (ask) return mendToks(src${gw}${slash ? ', false, went)[0]' : ')'}.map((t) => ({ kind: tok_kind(t), text: tok_text(src, t), off: t.off, end: t.end, nl: t.nl, kid: t.kid, lid: t.lid }) as Token); ` : ''}return tokenizeTotal(src);${slash ? ' } finally { _lg = []; _so = []; }' : ''}
}
${mend ? 'export function __mended(): boolean { return _mdd; }\n' : ''}`;
// (appended to a TypeScript recovery emission; nothing where total parsing reads the total lex as it is)
export const lexAsOf = (tsLib: string): string => { const slash = /\nlet _tot = /.test(tsLib), mend = /\nfunction mendToks\(src: string(, gw)?/.exec(tsLib); return slash || mend ? lexAs(slash, mend !== null, mend?.[1] ? ', _gw' : '') : ''; };
