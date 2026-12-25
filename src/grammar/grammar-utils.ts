// Structural primitives over the grammar AST (RuleExpr), shared by the parser
// generator (interpreter) and the TextMate highlighter generator (gen-textmate).
//
// Only PURE, structural helpers belong here — the small things both consumers
// build on. The high-level logic stays separate: interpreter's parse strategy
// (FIRST sets, left-recursion, Pratt classification) answers "how to parse";
// gen-textmate's shape detection answers "how to emit TextMate regexes". Those change
// for different reasons and must not be coupled.
import type { Grammar, RuleExpr } from './types.ts';

/** The ZERO-WIDTH MARKERS of the grammar language: assertions that consume nothing and build no
 *  child (a negative lookahead, the line and comment conditions, the left-leaf gate, a declared
 *  target check). Every reader that skips or names them asks this one set. */
export const ZERO_WIDTH_MARKERS: ReadonlySet<RuleExpr['type']> = new Set<RuleExpr['type']>(['not', 'sameLine', 'adjacent', 'noCommentBefore', 'noMultilineFlowBefore', 'notLeftLeaf', 'assignTarget']);
export const isZeroWidthMarker = (t: RuleExpr['type']): boolean => ZERO_WIDTH_MARKERS.has(t);

/** The grammar's context parameters (docs/GRAMMAR.md "Contexts"), declared by the grammar
 *  (`Grammar.params`: name -> its value at entry), one bit each of the context WORD in declaration
 *  order: bit 1 << k is set where parameter k DIFFERS from its entry value, so the entry word is 0.
 *  ECMAScript's are [Await], [Yield] and [In]; JavaScript's `syncFn` is set where `await` is no
 *  operator: a non-async body (function, method, arrow, accessor, class element) and the top level of
 *  its `script` and `commonjs` goals. With no goal named (docs/GRAMMAR.md "Goals") the top level has
 *  neither `syncFn` nor [Await] and reads both (Module: the operator, Script: the identifier), the
 *  reading a caller that names no goal keeps; the `module` goal sets [Await] there. */
export type CtxParams = Readonly<Record<string, boolean>>;
const paramBit = (params: CtxParams | undefined, name: string, where: string): { bit: number; entry: boolean } => {
  const names = Object.keys(params ?? {});
  const i = names.indexOf(name);
  if (i < 0) throw new Error(`${where}: '${name}' is not a context parameter of this grammar (declared: ${names.length ? names.join(', ') : 'none'}; Grammar.params)`);
  return { bit: 1 << i, entry: params![name]! };
};
/** A `when` condition (`'+yield'`, `'~in'`, `'+a ~b'`: a conjunction) as the test
 *  `(word & mask) === val`. An unknown parameter is an error, not a condition that never holds. */
export function whenTest(cond: string, params: CtxParams | undefined): { mask: number; val: number } {
  let mask = 0, val = 0;
  for (const part of cond.trim().split(/\s+/)) {
    if (part[0] !== '+' && part[0] !== '~') throw new Error(`when(${JSON.stringify(cond)}): '${part}' is not +p / ~p`);
    const { bit, entry } = paramBit(params, part.slice(1), `when(${JSON.stringify(cond)})`);
    mask |= bit; if ((part[0] === '+') !== entry) val |= bit;
  }
  return { mask, val };
}
/** Every bit of the grammar's context word. */
export const ctxAll = (params: CtxParams | undefined): number => (1 << Object.keys(params ?? {}).length) - 1;
/** A `ctx` group's equations (`{ yield: true, in: true }`; a parameter it does not name is copied)
 *  as the word its body runs in: `(word & keep) | set`. */
export function ctxEquation(eqs: Readonly<Record<string, boolean>>, params: CtxParams | undefined): { keep: number; set: number } {
  let fixed = 0, set = 0;
  for (const [name, v] of Object.entries(eqs)) {
    const { bit, entry } = paramBit(params, name, `ctx(${JSON.stringify(eqs)})`);
    fixed |= bit; if (v !== entry) set |= bit;
  }
  return { keep: ctxAll(params) & ~fixed, set };
}
/** The grammar's goals (Grammar.goals; docs/GRAMMAR.md "Goals") in declaration order, each with the word a
 *  parse begins in when its caller names it: its equations applied to the entry word 0 (ctxEquation's `set`).
 *  An equation over an undeclared parameter throws by name. */
export function goalWords(g: Pick<Grammar, 'params' | 'goals'>): Array<{ name: string; word: number }> {
  return Object.entries(g.goals ?? {}).map(([name, eqs]) => ({ name, word: ctxEquation(eqs, g.params).set }));
}
/** The word a parse begins in for `goal` (undefined: no goal, the entry word 0); a goal the grammar does not
 *  declare throws by name. */
export function goalWord(g: Pick<Grammar, 'params' | 'goals'>, goal: string | undefined): number {
  if (goal === undefined) return 0;
  const hit = goalWords(g).find((w) => w.name === goal);
  if (hit === undefined) throw new Error(`goal '${goal}': the grammar declares ${g.goals === undefined ? 'no goal' : `the goals ${Object.keys(g.goals).join(', ')}`}`);
  return hit.word;
}
/** The GOAL-ONLY parameters' bits: a parameter some goal names and no context equation of the grammar
 *  (a `ctx` group's, a template's holeCtx) does. Its value is the goal's for a whole parse, so a
 *  portable parser keeps it in a word of its own, set once per parse (the GOAL word), not in the
 *  context word a `ctx` group saves and restores (parser-ir.ts "The goal word"). 0: no goals. */
export function goalOnlyMask(g: Pick<Grammar, 'params' | 'goals' | 'rules' | 'tokens'>): number {
  if (g.goals === undefined) return 0;
  let named = 0, set = 0;
  for (const eqs of Object.values(g.goals)) named |= ctxEquation(eqs, g.params).keep ^ ctxAll(g.params);
  const walk = (e: RuleExpr): void => {
    if (!e || typeof e !== 'object') return;
    switch (e.type) {
      case 'group': if (e.ctx !== undefined) set |= ctxEquation(e.ctx, g.params).keep ^ ctxAll(g.params); walk(e.body); if (e.treeSitterRelaxed !== undefined) walk(e.treeSitterRelaxed); return;
      case 'seq': case 'alt': e.items.forEach(walk); return;
      case 'quantifier': case 'not': walk(e.body); return;
      case 'sep': walk(e.element); return;
      default: return;
    }
  };
  for (const r of g.rules) walk(r.body);
  for (const t of g.tokens) if (t.template?.holeCtx !== undefined) set |= ctxEquation(t.template.holeCtx, g.params).keep ^ ctxAll(g.params);
  return named & ~set;
}
/** Where the lexer reads a gated skip token (TokenDecl.when, TokenDecl.firstOnLine): in a parse whose GOAL word
 *  passes `(word & mask) === val`, and (`first`) with only whitespace and skip tokens before it on its line. */
export type TokenGate = { mask: number; val: number; first: boolean };
/** The grammar's gated tokens, by name; null: it has none, and its lexer reads neither a goal nor a line's start for
 *  one. A gate the lexers do not read throws by name. */
export function tokenGates(g: Pick<Grammar, 'params' | 'goals' | 'rules' | 'tokens' | 'indent' | 'newline' | 'elements' | 'whitespace'>): Record<string, TokenGate> | null {
  const gated = g.tokens.filter((t) => t.when !== undefined || t.firstOnLine);
  if (gated.length === 0) return null;
  const goalBits = goalOnlyMask(g);
  return Object.fromEntries(gated.map((t) => {
    const no = (why: string): never => { throw new Error(`token '${t.name}': ${t.when !== undefined ? `when: ${JSON.stringify(t.when)}` : 'firstOnLine'} ${why}`); };
    if (!t.flags.includes('skip')) no('is read on a skip token only');
    if (g.indent || g.newline || g.whitespace || g.elements) no("is not read by the lexer of a grammar with `indent`, `newline`, `whitespace: 'token'` or `elements`");
    const { mask, val } = t.when === undefined ? { mask: 0, val: 0 } : whenTest(t.when, g.params);
    if ((mask & ~goalBits) !== 0) no('names a parameter that is not set by the goals only: the lexer knows the goal of a parse, not the context of a token');
    if (t.firstOnLine && !g.tokens.some((x) => x.regexContext)) no('needs a token with `regexContext`: only that lexer keeps whether a token came before');
    return [t.name, { mask, val, first: t.firstOnLine === true }];
  }));
}
/** The grammar without the skip tokens of one goal (TokenDecl.when), for a reader that knows no goal: the text
 *  highlighters, tree-sitter, an editor's language configuration. Itself where it has none. */
const goalFreeViews = new WeakMap<object, unknown>();
export function goalFreeView<G extends { tokens: Grammar['tokens'] }>(g: G): G {
  if (!g.tokens.some((t) => t.when !== undefined)) return g;
  let view = goalFreeViews.get(g) as G | undefined;
  if (view === undefined) goalFreeViews.set(g, view = { ...g, tokens: g.tokens.filter((t) => t.when === undefined) });
  return view;
}
/** The number of distinct values of the context word: a key that joins a position with a word
 *  (the packrat memo's) is `pos * ctxSpan + word`. */
export const ctxSpan = (params: CtxParams | undefined): number => 1 << Object.keys(params ?? {}).length;
/** The words a negative lookahead refuses only in some contexts: the `when(cond, 'word')` items
 *  of its alternation (the reserved-word guard `not(alt(...reservedWords, when('+yield',
 *  'yield')))`: ECMAScript's IdentifierReference `[~Yield] yield`). Every other consumer than a
 *  parser drops them (a guard that refuses a word in some context refuses it in none of a
 *  context-free reading). */
export function notCtxWords(body: RuleExpr, params: CtxParams | undefined): Array<{ text: string; mask: number; val: number }> {
  const items = body.type === 'alt' ? body.items : [body];
  return items.flatMap((it) => (it.type === 'group' && it.when !== undefined && it.body.type === 'literal' ? [{ text: it.body.value, ...whenTest(it.when, params) }] : []));
}
/** The grammar as a context-free consumer reads it (tree-sitter): every `ctx` group is its body (a
 *  sequence one spliced into the sequence around it), and every `not` body loses its `when` items
 *  (notStaticBody); a `when` group elsewhere stays, a transparent group (its items exist). Rules
 *  keep their names and order. */
const cfViews = new WeakMap<object, unknown>();
export function contextFreeView<G extends Pick<Grammar, 'rules'>>(g: G): G {
  const hit = cfViews.get(g) as G | undefined;
  if (hit !== undefined) return hit;
  const plainCtx = (e: RuleExpr): boolean =>
    e.type === 'group' && e.ctx !== undefined && e.when === undefined && e.capBelow === undefined && e.atLevel === undefined && e.treeSitterRelaxed === undefined;
  const map = (e: RuleExpr): RuleExpr => {
    if (!e || typeof e !== 'object') return e;
    if (plainCtx(e)) { const b = map((e as Extract<RuleExpr, { type: 'group' }>).body); return e.field !== undefined || e.arm !== undefined ? { ...b, ...(e.field !== undefined ? { field: e.field } : {}), ...(e.arm !== undefined ? { arm: e.arm } : {}) } : b; }
    switch (e.type) {
      case 'not': return { ...e, body: map(notStaticBody(e.body)) };
      case 'seq': return { ...e, items: e.items.flatMap((x) => { const m = map(x); return plainCtx(x) && m.type === 'seq' && m.field === undefined && m.arm === undefined ? m.items : [m]; }) };
      case 'alt': return { ...e, items: e.items.map(map) };
      case 'group': return { ...e, body: map(e.body), ...(e.treeSitterRelaxed !== undefined ? { treeSitterRelaxed: map(e.treeSitterRelaxed) } : {}) };
      case 'quantifier': return { ...e, body: map(e.body) };
      case 'sep': return { ...e, element: map(e.element) };
      default: return e;
    }
  };
  const view = { ...g, rules: g.rules.map((r) => ({ ...r, body: map(r.body) })) };
  cfViews.set(g, view);
  return view;
}
/** A `not` body without its `when` items (the context-free reading of a guard: notCtxWords). */
export function notStaticBody(body: RuleExpr): RuleExpr {
  if (body.type !== 'alt') return body;
  const items = body.items.filter((it) => !(it.type === 'group' && it.when !== undefined));
  return items.length === body.items.length ? body : items.length === 1 ? items[0]! : { ...body, items };
}
/** The bits of the context word each rule's parse can read: a `when` (an item, a gated led or a
 *  gated operator of a Pratt rule), or a rule it reaches, minus the bits a `ctx` group on the way
 *  fixes (what lies under it reads the group's value, not the caller's). A rule's parse is a
 *  function of (position, word & observes): the key a memo entry or a reused row needs beside the
 *  rule. */
export function ctxObserves(g: Pick<Grammar, 'rules' | 'precs' | 'params' | 'ledPrecs'>, prattRules: ReadonlySet<string>): Map<string, number> {
  const gatedOps = g.precs.reduce((m, l) => l.operators.reduce((n, o) => (o.when !== undefined ? n | whenTest(o.when, g.params).mask : n), m), 0);
  const gatedLeds = new Map((g.ledPrecs ?? []).flatMap((lp) => (lp.when !== undefined ? [[lp.connector, whenTest(lp.when, g.params).mask] as const] : [])));
  const all = ctxAll(g.params);
  const direct = new Map<string, number>(), reaches = new Map<string, Array<[string, number]>>();
  for (const r of g.rules) {
    const pratt = prattRules.has(r.name);
    let bits = pratt ? gatedOps : 0;
    const refs: Array<[string, number]> = [];
    const walk = (e: RuleExpr, keep: number): void => {
      if (!e || typeof e !== 'object') return;
      switch (e.type) {
        case 'literal': if (pratt) bits |= (gatedLeds.get(e.value) ?? 0) & keep; return;   // a gated led's connector (over-approximate: any use of the word)
        case 'ref': refs.push([e.name, keep]); if (e.hole !== undefined) refs.push([e.hole, keep]); return;
        case 'group':
          if (e.when !== undefined) bits |= whenTest(e.when, g.params).mask & keep;
          walk(e.body, e.ctx !== undefined ? keep & ctxEquation(e.ctx, g.params).keep : keep);
          return;
        case 'seq': case 'alt': e.items.forEach((x) => walk(x, keep)); return;
        case 'quantifier': case 'not': walk(e.body, keep); return;
        case 'sep': walk(e.element, keep); return;
        default: return;
      }
    };
    walk(r.body, all);
    direct.set(r.name, bits); reaches.set(r.name, refs);
  }
  const obs = new Map(direct);
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, refs] of reaches) {
      let b = obs.get(name)!;
      for (const [s, keep] of refs) b |= (obs.get(s) ?? 0) & keep;
      if (b !== obs.get(name)) { obs.set(name, b); changed = true; }
    }
  }
  return obs;
}

/** True if `code` is an identifier-start character: a-z, A-Z, `_`, or `$`. */
export function isIdentStartCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || code === 36;
}

/**
 * Classify a grammar literal as a keyword/identifier-word (`new`, `readonly`, …)
 * vs punctuation (`=>`, `+`, `(`, …). Decided by the first character: every
 * literal/operator in the grammar is either identifier-shaped or starts with
 * punctuation, so the first char discriminates (verified: 0 divergence from a
 * full all-characters check across all 144 literals/operators/token names).
 *
 * charCode-based, NO regex — this runs in the parse hot path (matchLiteral,
 * keyMatchesTok), where a regex-per-call measurably regressed throughput.
 *
 * Single source of truth so the parser and the highlighter classify keywords
 * IDENTICALLY — the project's "single grammar → parser + highlighter, never
 * disagree" invariant would be violated by two private predicates.
 *
 * `@`-headed word literals (`@new`) are keyword-class too: a keyword literal
 * matches a NAMED token by exact text (matchLiteral's keyword branch), which is
 * exactly what a fused decorator-head token (`@new` lexed as one Decorator
 * token) needs — it can never be punctuation. A bare `@` stays punctuation.
 */
export function isKeywordLiteral(s: string): boolean {
  return isIdentStartCode(s.charCodeAt(0)) || (s.charCodeAt(0) === 64 && isIdentStartCode(s.charCodeAt(1)));
}

/** Every literal string reachable in a rule expression (incl. `sep` delimiters). */
export function collectLiterals(expr: RuleExpr): string[] {
  switch (expr.type) {
    case 'literal': return [expr.value];
    case 'seq': case 'alt': return expr.items.flatMap(collectLiterals);
    case 'quantifier': case 'group': return collectLiterals(expr.body);
    case 'sep': return [...collectLiterals(expr.element), expr.delimiter];
    default: return [];
  }
}

/** The grammar's literals, the ones its lexer forms tokens of or composes: its rules', its operators', and the characters of
 *  each composed operator (gtComposites: `a >= b` is read from the tokens `>` and `=`), which no rule needs to name. */
export function literalsOf(grammar: Pick<Grammar, 'rules' | 'precs' | 'composeGt' | 'composeLt'>): string[] {
  const own = [...grammar.rules.flatMap((r) => collectLiterals(r.body)), ...grammar.precs.flatMap((lv) => lv.operators.map((o) => o.value))];
  const leads = compositeLeads(grammar);
  return [...new Set([...own, ...own.filter((l) => l.length > 1 && leads.includes(l[0]!)).flatMap((l) => [...l])])];
}

/** The rules a parse that begins at one of `from` can call: by a reference, or in the holes of a template it reads. */
export function reachedRules(grammar: Pick<Grammar, 'rules'>, from: readonly string[]): Set<string> {
  const bodies = new Map(grammar.rules.map((r) => [r.name, r.body])), out = new Set<string>();
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (x === null || typeof x !== 'object') return;
    const e = x as { type?: string; name?: string; hole?: string };
    if (e.type === 'ref') { reach(e.name!); if (e.hole !== undefined) reach(e.hole); }
    for (const [k, v] of Object.entries(x)) if (k !== 'treeSitterRelaxed') visit(v);   // (only the tree-sitter grammar reads that one)
  };
  const reach = (name: string): void => { if (out.has(name) || !bodies.has(name)) return; out.add(name); visit(bodies.get(name)); };
  from.forEach(reach);
  return out;
}

/** Every literal the grammar writes, in a lookahead too, and its operators. */
export function writtenLiterals(grammar: Pick<Grammar, 'rules' | 'precs'>): string[] {
  const out = new Set(grammar.precs.flatMap((lv) => lv.operators.map((o) => o.value)));
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (x === null || typeof x !== 'object') return;
    const e = x as { type?: string; value?: string; delimiter?: string };
    if (e.type === 'literal') out.add(e.value!);
    if (e.type === 'sep') out.add(e.delimiter!);
    Object.values(x).forEach(visit);
  };
  grammar.rules.forEach((r) => visit(r.body));
  return [...out];
}

/** Every literal inside a `not(...)` lookahead of a rule expression. */
function lookaheadLiterals(expr: RuleExpr, out: Set<string>, inNot = false): void {
  switch (expr.type) {
    case 'literal': if (inNot) out.add(expr.value); return;
    case 'seq': case 'alt': for (const i of expr.items) lookaheadLiterals(i, out, inNot); return;
    case 'quantifier': case 'group': lookaheadLiterals(expr.body, out, inNot); return;
    case 'not': lookaheadLiterals(expr.body, out, true); return;
    case 'sep': lookaheadLiterals(expr.element, out, inNot); if (inNot) out.add(expr.delimiter); return;
    default: return;
  }
}

/**
 * The `>`-led operators (`>>`, `>=`, `>>>=`, …) composed from single-character tokens, longest
 * first; empty unless the grammar declares the re-scan (`composeGt`: `>` closes a bracket, such as
 * type arguments or a JSX tag, where a `>`-led operator could begin). Then the lexer scans every `>`
 * alone and an operator is composed where one is read from the run of adjacent single-character
 * tokens that follows (tsc's reScanGreaterToken), so no token is ever split. A composite must
 * therefore be an infix operator; one that is a rule literal is rejected. The re-scan used to be
 * INFERRED from `>` being a rule literal, which imposed TypeScript's lexing on any grammar that
 * spells `>` in a rule (docs/SECOND-LANGUAGE.md, W2).
 * `composeLt` declares the same for `<` (an opening bracket such as type arguments, where `<<`
 * may be two openings: `X<<T>() => T>`): then the `<`-led operators (`<<`, `<=`, `<<=`) are
 * composed too, from single `<` tokens. The composites of both, longest first; each begins at its
 * lead character's token (compositeLeads).
 */
export function gtComposites(grammar: Grammar): string[] {
  const leads = compositeLeads(grammar);
  if (leads.length === 0) return [];
  const ruleLits = new Set<string>();
  for (const r of grammar.rules) for (const l of collectLiterals(r.body)) ruleLits.add(l);
  const led = (l: string) => l.length > 1 && leads.includes(l[0]!);
  for (const l of ruleLits) {
    if (led(l)) throw new Error(`'${l}' is a rule literal, but '${l[0]}'-led punctuators are composed from single '${l[0]}' tokens and can only be operators`);
  }
  const ops = new Set<string>();
  for (const lv of grammar.precs) for (const o of lv.operators) {
    if (!led(o.value)) continue;
    if (o.position !== 'infix') throw new Error(`'${o.value}' is a ${o.position} operator, but a composed '${o.value[0]}'-led operator must be infix`);
    ops.add(o.value);
  }
  const look = new Set<string>();
  for (const r of grammar.rules) lookaheadLiterals(r.body, look);
  for (const l of look) {
    if (led(l) && !ops.has(l)) throw new Error(`'${l}' in a lookahead is a '${l[0]}'-led punctuator that is not an operator, so it is never composed`);
  }
  // An operator is read from tokens of one character each, and goes on as long as what is read is an operator.
  const forms = literalsOf(grammar).filter((l) => l.length > 1 && !led(l) && !isKeywordLiteral(l));
  for (const o of ops) {
    const by = `'${o}' is composed from single characters under ${o[0] === '>' ? 'composeGt' : 'composeLt'}`;
    const word = /[\w$]/.exec(o), whole = forms.find((l) => o.includes(l, 1));
    if (word) throw new Error(`${by}, but '${word[0]}' is a letter of a word: write an operator of punctuation only, or leave the option out`);
    if (o.length > 2 && !ops.has(o.slice(0, -1))) throw new Error(`${by}, but its beginning '${o.slice(0, -1)}' is no operator: give '${o.slice(0, -1)}' a level in prec too, or leave the option out`);
    if (whole !== undefined) throw new Error(`${by}, but the grammar also has '${whole}', which is read as one token there: '${o}' would never match. Spell one of the two another way, or leave the option out`);
  }
  return [...ops].sort((a, b) => b.length - a.length);
}

/** The characters whose tokens a composite operator begins at (gtComposites): `>` under
 *  `composeGt`, `<` under `composeLt`; every one is a single-character punctuator of its own. */
export function compositeLeads(grammar: Pick<Grammar, 'composeGt' | 'composeLt'>): string[] {
  return [...grammar.composeGt ? ['>'] : [], ...grammar.composeLt ? ['<'] : []];
}

/** The declared punctuator lookaheads (Grammar.punctNotBefore) of a grammar whose lexer forms `puncts`:
 *  literal -> the ASCII units (sorted ranges) after which the literal is not formed. The one reading of
 *  the declaration: a literal that is no punctuator of the lexer, or a class that is not one ASCII unit
 *  (a target that reads UTF-8 bytes could not test it by one unit), is refused here, by name. */
export function punctNotBeforeOf(grammar: Pick<Grammar, 'punctNotBefore'>, puncts: readonly string[]): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  for (const [lit, pat] of Object.entries(grammar.punctNotBefore ?? {})) {
    if (!puncts.includes(lit)) throw new Error(`punctNotBefore: '${lit}' is no punctuator the lexer forms`);
    const items = typeof pat === 'string' ? (pat.length === 1 ? [{ from: pat, to: pat }] : null)
      : pat.type === 'charClass' && !pat.negate ? pat.items.map((it) => (it.type === 'char' ? { from: it.value, to: it.value } : { from: it.from, to: it.to })) : null;
    if (items === null || items.some((it) => it.from.length !== 1 || it.to.length !== 1 || it.to.charCodeAt(0) > 127)) {
      throw new Error(`punctNotBefore: the class after '${lit}' must be one ASCII character or a non-negated class of ASCII characters`);
    }
    const rs = items.map((it): [number, number] => [it.from.charCodeAt(0), it.to.charCodeAt(0)]).sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [a, b] of rs) { const l = merged[merged.length - 1]; if (l && a <= l[1] + 1) l[1] = Math.max(l[1], b); else merged.push([a, b]); }
    out.set(lit, merged);
  }
  return out;
}

/** A punctuation literal as a highlighter's regex source: the literal, and its declared lookahead
 *  (punctNotBeforeOf) as a negative lookahead over its class (the same in JavaScript's RegExp and
 *  Oniguruma), so a highlighter forms the literal where the lexer does. */
export function punctRegexOf(grammar: Pick<Grammar, 'punctNotBefore'>, puncts: readonly string[]): (lit: string) => string {
  const nb = punctNotBeforeOf(grammar, puncts);
  const unit = (c: number) => (/[0-9A-Za-z]/.test(String.fromCharCode(c)) ? String.fromCharCode(c) : `\\x${c.toString(16).padStart(2, '0')}`);
  return (lit) => {
    const rs = nb.get(lit);
    return escapeRegex(lit) + (rs ? `(?![${rs.map(([a, b]) => (a === b ? unit(a) : `${unit(a)}-${unit(b)}`)).join('')}])` : '');
  };
}

/** A literal text as regex source: every regex metacharacter escaped (the same in JavaScript's
 *  RegExp and Oniguruma). */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A table that is asked for a word of a text or of a grammar. It answers with its own entries alone: every object literal answers to
 *  `constructor`, `toString` and `__proto__` too, and a language may have a keyword, a token or a rule of that name. */
export const table = <T>(entries: Record<string, T> = {}): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, entries);
