// grammar-analysis.ts — the STRUCTURAL static analysis both parser engines derive from a
// Grammar, single-sourced. createParser (interpreter.ts, the runtime interpreter / oracle)
// and emitParser (parser-ir.ts, the portable targets' IR) must agree on precedence/binding
// power, NUD/LED (Pratt) and atom/continuation (left-rec) classification, nullability, and —
// critically — what counts as left-recursive. These are pure functions of the grammar, so a
// second hand-written copy is not an independent oracle, only a place for the two to DRIFT.
// One of those drifts was real: the emitter classified left recursion by the syntactic
// `items[0]===self` test while the interpreter used the left-corner transitive closure, so a
// rule recursive only INDIRECTLY or behind a nullable prefix would be routed differently and
// produce divergent CSTs (issue #45 A3). Single-sourcing makes them agree by construction.
//
// What stays per-engine (NOT here): every parse CONTROL loop. The interpreter keeps its loops
// independent so it remains a genuine oracle for the emitter's loops. The FIRST / SECOND sets ARE
// here and both engines skip work by them, so no comparison of the two sees a set that lacks
// something: test/start-sets.ts does, with an interpreter that skips nothing.
import { markupOf, type CodeElementRegion } from './markup-view.ts';
import { ZERO_WIDTH_MARKERS, collectLiterals, ctxObserves, gtComposites, isKeywordLiteral, isZeroWidthMarker, literalsOf, notStaticBody, whenTest } from './grammar-utils.ts';
import type { ElementRegion, Grammar, RuleExpr, RuleDecl, TokenDecl, TokenPattern } from './types.ts';
import { tokenPatternFirstCharSet, tokenPatternToRegex } from './token-pattern.ts';
import { info as patternInfoOf } from './lex-match-plan.ts';
const patternFirst = (p: Parameters<typeof patternInfoOf>[0]): [number, number][] => patternInfoOf(p).first as [number, number][];

export interface OpInfo {
  lbp: number;
  rbp: number;
  assoc: 'left' | 'right' | 'none';
  position: 'infix' | 'prefix' | 'postfix';
  requireAssignTarget?: boolean;
  assignTargetCtx?: string;   // the left operand must pass this declared target context (PrecOperator.assignTargetCtx)
  // A capped prefix operator (PrecOperator.capped): it begins an operand only while minBp < capBp
  // (its own level's binding power).
  capBp?: number;
  // A gated prefix operator (PrecOperator.when): it exists only where `(word & mask) === val`.
  when?: { mask: number; val: number };
}

/** A KEY of the FIRST and SECOND sets is a literal's text, or KIND + a token's name. The two never
 *  meet: `'Number'` may be a keyword of a grammar that names a token Number. */
export const KIND = '\u0000';
export const kindKey = (token: string): string => KIND + token;
/** The token a key names, or null: the key is a literal's text. */
export const kindOfKey = (key: string): string | null => (key.startsWith(KIND) ? key.slice(KIND.length) : null);

/** A rule's SECOND-token dispatch summary: the keys admissible as the second token (null =
 *  top/anything) and whether a one-token match exists. */
export type Sec = { s: Set<string> | null; len1: boolean };

/** True if an expression carries a Pratt marker (op/prefix/postfix) anywhere. */
export function hasMarker(expr: RuleExpr): boolean {
  if (expr.type === 'op' || expr.type === 'prefix' || expr.type === 'postfix') return true;
  if (expr.type === 'seq' || expr.type === 'alt') return expr.items.some(hasMarker);
  if (expr.type === 'quantifier' || expr.type === 'group') return hasMarker(expr.body);
  if (expr.type === 'sep') return hasMarker(expr.element);
  return false;
}

/** The connector of a LED or left-recursive continuation, given the items after its self `$`:
 *  its first literal, read past a leading zero-width `sameLine` (`[$, sameLine, 'as', Type]` is
 *  the `as` led restricted to its operand's line). The one rule every engine and derivation keys a
 *  led's binding power (ledPrec), gate (LedPrec.when) and dispatch on; null = no literal connector. */
export function ledConnector(rest: readonly RuleExpr[]): string | null {
  // `adjacent` here would be a test on the operand's last token made before the connector is read;
  // no engine dispatches a led on it yet: refused, not silently read as a led without a connector.
  if (rest[0]?.type === 'adjacent') throw new Error('`adjacent` at the head of a led / left-recursive continuation (`[$, adjacent, …]`) is not supported');
  const conn = rest[0]?.type === 'sameLine' ? rest[1] : rest[0];
  return conn?.type === 'literal' ? conn.value : null;
}

/** The entry rule: the declared `entry` (`Grammar.entryRule`), else the last declared rule. */
export function findEntryRule(grammar: Grammar): string {
  return grammar.entryRule ?? grammar.rules[grammar.rules.length - 1].name;
}

/**
 * Derive the full STRUCTURAL analysis, returned as plain data + live closures. Both engines
 * call this once and destructure; their downstream code keeps its own local names.
 */
/**
 * The rules that can derive the EMPTY string (fixpoint over the rule bodies), plus the expression
 * predicate behind it. Single-sourced here because two consumers need the same answer: the
 * analysis below (left-corner edges, alt dispatch) and `defineGrammar`, which REJECTS a nullable
 * non-entry rule at definition time. The engine never lets a rule succeed with an empty match
 * (`parseNonRec` keeps an alternative only when it advanced, `pos > bestPos`), so a nullable
 * rule's empty case is unreachable: a reference to it FAILS wherever it would have matched
 * nothing, which silently drops whole parses (`[Filler, Stmt]` with a `Filler = rule(() =>
 * [[many(NL)]])` rejects every `Stmt`). The entry rule is exempt (an empty document is handled
 * by the driver: entryDerivesEmpty).
 */
export function computeNullableRules(grammar: Grammar): { nullableRules: Set<string>; exprNullable: (e: RuleExpr) => boolean } {
  const tokenNames = new Set(grammar.tokens.map(t => t.name));
  const nullableRules = new Set<string>();
  function exprNullable(e: RuleExpr): boolean {
    switch (e.type) {
      case 'literal': return false;
      case 'ref': return tokenNames.has(e.name) ? false : nullableRules.has(e.name);
      case 'seq': return e.items.every(exprNullable);
      case 'alt': return e.items.some(exprNullable);
      case 'quantifier': return e.kind === '+' ? exprNullable(e.body) : true;
      case 'group': return exprNullable(e.body);
      case 'not': return true;                                   // zero-width assertion: consumes nothing
      case 'sep': return true;                                   // sep matches zero elements
      default: return true;                                      // op/prefix/postfix markers don't consume
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const rule of grammar.rules) {
      if (!nullableRules.has(rule.name) && exprNullable(rule.body)) { nullableRules.add(rule.name); changed = true; }
    }
  }
  return { nullableRules, exprNullable };
}

// ── Rules that two candidates of one alternation both enter at the same position ──
// A candidate that fails after a nested rule N matched throws N's parse away; the next candidate of
// the same alternation that enters N at the same position parses it again. Where N can reach the
// alternation's own rule, that repeats at every nesting level: yaml's `[ [ [ x ] ] ]` reads each
// inner sequence once as FlowSeqEntry's key candidate (`FlowSeqKey ':' …`, refused at the missing
// `:`) and once as its value candidate, 2^depth parses of the innermost entry. N's parse at a
// position is one function of (position, context word), so an engine that keeps N's result there
// does the work once. A SITE is such a place, from the grammar alone:
//   an alternation (a rule's alternatives, or an inline `alt`) has two candidates i < j that each
//   enter N after the same fixed tokens (literal / token-kind items, at most PREFIX of them, and
//   only nullable items between: the same position whatever the input), and N reaches the rule the
//   alternation is in.
// A one-token `not(X)` refuses the token after it: an entry whose next token it refuses (a fixed
// token of the prefix, or every token N can begin with) is none (yaml's Node: `not('-')` before
// the content that holds BlockSequence, so its first arm never enters BlockSequence where its
// `BlockSequence` arm does). `first`: the tokens a match of each of the two candidates that enters
// N anywhere can begin with, both (a superset: whether N is entered at one position is the
// input's; null: not known), as keys of the FIRST sets. yaml's FlowSeqEntry: '[', '{', Anchor, Tag (a property before the collection), not Key.
// A superset of the places that really repeat (whether the first candidate gets past N before it
// fails is the input's), and not every such place: a candidate that reaches N through a Pratt
// rule's led, or after tokens that are not fixed, is not seen. Being a site's N claims nothing
// about a rule but "worth keeping its result": an engine's memo must be sound for any rule.
// (Read by the generated parsers' plan alone, parser-ir.ts markPicks. The interpreter needs no list: its parse sees that it reads again.)
export type ReentrySite = { owner: string; alt: RuleExpr; i: number; j: number; rule: string; first: ReadonlySet<string> | null };
const REENTRY_PREFIX = 2;
const sitesOf = new WeakMap<Grammar, readonly ReentrySite[]>();
export function reenteredSites(grammar: Grammar): readonly ReentrySite[] {
  const known = sitesOf.get(grammar);
  if (known !== undefined) return known;
  const { nullableRules, exprNullable } = computeNullableRules(grammar);
  const rules = new Map(grammar.rules.map((r) => [r.name, r]));
  const tokenNames = new Set(grammar.tokens.map((t) => t.name));
  const { exprFirst, prattClassified, leftRecClassified } = analyzeGrammar(grammar);
  const firstOf = (name: string): ReadonlySet<string> | null => exprFirst({ type: 'ref', name });
  // A state is "<the fixed tokens before here>" joined by '\u0001', and, after a one-token `not`,
  // '\u0002' and the tokens it refuses next joined by '\u0003'. An entry is "<tokens>|<rule>".
  const split = (p: string): [string, Set<string> | null] => { const at = p.indexOf('\u0002'); return at < 0 ? [p, null] : [p.slice(0, at), new Set(p.slice(at + 1).split('\u0003'))]; };
  const extend = (pres: string[], tok: string): string[] => pres.flatMap((s) => {
    const [p, no] = split(s);
    if (no?.has(tok) || (p === '' ? 0 : p.split('\u0001').length) >= REENTRY_PREFIX) return [];
    return [p === '' ? tok : p + '\u0001' + tok];
  });
  // The tokens a one-token lookahead body reads (null: it reads more than one, or not a fixed one).
  const oneToken = (e: RuleExpr): string[] | null => {
    if (e.type === 'literal') return [e.value];
    if (e.type === 'ref' && tokenNames.has(e.name)) return [kindKey(e.name)];
    if (e.type === 'alt') { const all = e.items.map(oneToken); return all.every((x) => x !== null) ? all.flat() as string[] : null; }
    if (e.type === 'group' && e.ctx === undefined && e.when === undefined) return oneToken(e.body);
    return null;
  };
  // The rules `e` enters when it starts after each of `pres`, into `out`; returns the states that
  // can stand right after `e` (none: what `e` consumed is not a fixed token sequence).
  const walk = (e: RuleExpr, pres: string[], out: Set<string>): string[] => {
    if (pres.length === 0) return pres;
    switch (e.type) {
      case 'seq': { let cur = pres; for (const it of e.items) cur = walk(it, cur, out); return cur; }
      case 'alt': { const r = new Set<string>(); for (const it of e.items) for (const p of walk(it, pres, out)) r.add(p); return [...r]; }
      case 'literal': return extend(pres, e.value);
      case 'ref': {
        if (tokenNames.has(e.name)) return extend(pres, kindKey(e.name));
        if (!rules.has(e.name)) return [];
        const f = firstOf(e.name);
        const live = pres.filter((s) => { const no = split(s)[1]; return no === null || f === null || [...f].some((k) => !no.has(k)); });
        for (const s of live) out.add(split(s)[0] + '|' + e.name);
        return nullableRules.has(e.name) ? pres : [];
      }
      case 'quantifier': { const after = walk(e.body, pres, out); return e.kind === '+' ? (exprNullable(e.body) ? [...new Set([...pres, ...after])] : after) : pres; }
      case 'sep': walk(e.element, pres, out); return pres;
      case 'group': return walk(e.body, pres, out);
      case 'not': {
        const ks = oneToken(notStaticBody(e.body));
        if (ks === null) return pres;
        return pres.map((s) => { const [p, no] = split(s); return p + '\u0002' + [...new Set([...(no ?? []), ...ks])].sort().join('\u0003'); });
      }
      case 'op': case 'prefix': case 'postfix': return [];   // an operator token: not a fixed one
      default: return pres;                                  // zero-width: sameLine, …
    }
  };
  // What entering rule N after prefix p enters directly, once per (N, p); the closure follows them.
  const direct = new Map<string, Set<string>>();
  const close = (seeds: Set<string>): Set<string> => {
    const seen = new Set<string>(), todo = [...seeds];
    for (let entry = todo.pop(); entry !== undefined; entry = todo.pop()) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      let d = direct.get(entry);
      if (d === undefined) {
        const bar = entry.lastIndexOf('|');
        d = new Set();
        walk(rules.get(entry.slice(bar + 1))!.body, [entry.slice(0, bar)], d);
        direct.set(entry, d);
      }
      for (const x of d) todo.push(x);
    }
    return seen;
  };
  // Every rule a rule can reach (through any reference, a lookahead's included).
  const refs = new Map<string, Set<string>>();
  const collect = (e: RuleExpr, into: Set<string>): void => {
    switch (e.type) {
      case 'ref': if (rules.has(e.name)) into.add(e.name); if (e.hole !== undefined) into.add(e.hole); return;
      case 'seq': case 'alt': e.items.forEach((x) => collect(x, into)); return;
      case 'quantifier': case 'group': case 'not': collect(e.body, into); return;
      case 'sep': collect(e.element, into); return;
      default: return;
    }
  };
  for (const r of grammar.rules) { const into = new Set<string>(); collect(r.body, into); refs.set(r.name, into); }
  const reachC = new Map<string, Set<string>>();
  const reach = (n: string): Set<string> => {
    let s = reachC.get(n);
    if (s !== undefined) return s;
    s = new Set();
    reachC.set(n, s);
    const todo = [n];
    for (let x = todo.pop(); x !== undefined; x = todo.pop()) for (const y of refs.get(x) ?? []) if (!s.has(y)) { s.add(y); todo.push(y); }
    return s;
  };
  // The tokens a match of `e` that enters rule N can begin with (null: not known). A sequence's
  // match enters N in an item that reaches N, and begins with that item's tokens or with those of
  // an item before it (as far as the items before can be empty: a superset). Over the rules, a fixed point.
  const toMemo = new Map<string, ReadonlySet<string> | null>();
  const firstTo = (e: RuleExpr, n: string): ReadonlySet<string> | null => {
    const go = (x: RuleExpr, seen: Set<string>): ReadonlySet<string> | null => {
      switch (x.type) {
        case 'ref': {
          if (!rules.has(x.name)) return new Set();
          if (x.name === n) return firstOf(n);
          if (!reach(x.name).has(n)) return new Set();
          const key = x.name + '|' + n;
          if (seen.has(key)) return toMemo.get(key) ?? new Set();
          seen.add(key);
          const r = go(rules.get(x.name)!.body, seen);
          toMemo.set(key, r);
          return r;
        }
        case 'seq': {
          const acc = new Set<string>();
          for (let k = 0; k < x.items.length; k++) {
            const it = x.items[k]!;
            const f = go(it, seen);
            if (f === null) return null;
            for (const t of f) acc.add(t);
            if (x.items.slice(k + 1).some((y) => { const d = new Set<string>(); collect(y, d); return [...d].some((m) => m === n || reach(m).has(n)); })) {
              const ff = exprFirst(it);
              if (ff === null) return null;
              for (const t of ff) acc.add(t);
            }
            if (!exprNullable(it)) return acc;
          }
          return acc;
        }
        case 'alt': { const acc = new Set<string>(); for (const it of x.items) { const f = go(it, seen); if (f === null) return null; for (const t of f) acc.add(t); } return acc; }
        case 'quantifier': case 'group': return go(x.body, seen);
        case 'sep': { const f = go(x.element, seen); return f !== null && exprNullable(x.element) ? new Set([...f, x.delimiter]) : f; }
        default: return new Set();
      }
    };
    // Iterate to the fixed point (a rule met again in its own walk reads the value so far).
    for (let prev = ''; ;) { const r = go(e, new Set()); const now = r === null ? 'null' : [...r].sort().join(' '); if (now === prev) return r; prev = now; }
  };
  const found: ReentrySite[] = [];
  // A continuation of a left-recursive / Pratt rule (a led) does not start at the alternation's position. Only
  // a rule's own alternatives are continuations: in an `alt` inside its body, a candidate that begins with the rule does start there.
  const continuations = new Set<RuleExpr>([...[...prattClassified.values()].flatMap((c) => c.leds.map((l) => l.expr)), ...[...leftRecClassified.values()].flatMap((c) => c.contAlts)]);
  const visit = (owner: string, e: RuleExpr): void => {
    switch (e.type) {
      case 'alt': {
        const entered = e.items.map((x) => { const d = new Set<string>(); if (!continuations.has(x)) walk(x, [''], d); return close(d); });
        for (let i = 0; i < entered.length; i++) for (let j = i + 1; j < entered.length; j++) {
          const both = [...entered[i]!].filter((entry) => entered[j]!.has(entry));
          // Of the entries both enter, the outermost: one entered only inside another of them is
          // parsed inside that one's parse, which is kept.
          const inside = new Map(both.map((entry) => [entry, close(direct.get(entry)!)]));
          const kept = new Set<string>();
          for (const entry of both) {
            if (both.some((o) => o !== entry && inside.get(o)!.has(entry) && !inside.get(entry)!.has(o))) continue;
            const n = entry.slice(entry.lastIndexOf('|') + 1);
            if (reach(n).has(owner)) kept.add(n);
          }
          for (const rule of kept) {
            const fi = firstTo(e.items[i]!, rule), fj = firstTo(e.items[j]!, rule);
            found.push({ owner, alt: e, i, j, rule, first: fi === null ? fj : fj === null ? fi : new Set([...fi].filter((k) => fj.has(k))) });
          }
        }
        e.items.forEach((x) => visit(owner, x));
        return;
      }
      case 'seq': e.items.forEach((x) => visit(owner, x)); return;
      case 'quantifier': case 'group': case 'not': visit(owner, e.body); return;
      case 'sep': visit(owner, e.element); return;
      default: return;
    }
  };
  for (const r of grammar.rules) visit(r.name, r.body);
  sitesOf.set(grammar, found);
  return found;
}

/** Whether the empty input (zero tokens: nothing, or only trivia) is a document: exactly when the
 *  entry rule derives the empty string. The grammar decides, not the engine: an author who wants the
 *  empty document writes a nullable entry (`many(...)`); an entry that needs a token rejects it.
 *  The document is then an entry node with no children. Both engines read this one statement (the
 *  interpreter's driver, parser-ir.ts entryEmpty). */
export function entryDerivesEmpty(nullableRules: ReadonlySet<string>, entry: string): boolean {
  return nullableRules.has(entry);
}

/** A generator that draws nothing of a grammar, and says why. src/cli.ts lists it and writes the other outputs. */
export class GrammarRefused extends Error {}

/** The token a markup grammar's attribute NAME is (`markup.attributeNameToken`): the one pattern the
 *  Monarch and tree-sitter markup renderers draw an attribute from. Without it a tag's attributes are
 *  the grammar's rules over the ordinary scan (several tokens and literals, as
 *  `test/fixtures/vuetpl.ts` writes them), which only the TextMate grammar derives (through the rule
 *  lowering): `who` refuses the grammar here, by name, instead of drawing its attributes with a
 *  pattern the grammar never states; likewise text tokens besides the comment, unless `who` draws them. */
export function markupAttributeNameToken(grammar: Grammar, who: string, drawsTextTokens = false): TokenDecl {
  const name = markupOf(grammar)?.attributeNameToken;
  if (name === undefined) {
    throw new GrammarRefused(`${who}: grammar ${grammar.name} is a markup grammar without markup.attributeNameToken: its attributes are rules over several tokens, and ${who} draws an attribute only as one attribute-name token's pattern (deriving it from the attribute rules is built for TextMate only, src/editor/tm-rule-lowering.ts)`);
  }
  const more = markupOf(grammar)!.textTokens;
  if (more && !drawsTextTokens) throw new GrammarRefused(`${who}: grammar ${grammar.name} has text tokens besides the comment (${more.join(', ')}), which ${who} does not draw (the TextMate grammar draws them through the rule lowering)`);
  const tok = grammar.tokens.find(t => t.name === name);
  if (!tok) throw new Error(`${who}: grammar ${grammar.name}: markup.attributeNameToken names ${name}, which is not a token`);
  return tok;
}

/** The markup CONTAINER arm — `tagOpen Name … tagClose content* tagOpen closeMarker Name tagClose`
 *  (an element with children) of a ROOT region, or `tagOpen Name … tagClose content* closeTag Name
 *  tagClose` of a region entered from code that declares its name rule (ElementRegion.tagName) — and
 *  the data its two rules read:
 *    • the end tag's name is the start tag's (exactly, or in any case: ElementRegion.ignoreNameCase), in
 *      every markup grammar (a root region with a close marker), whatever else it declares;
 *    • an element named in `optionalEnd` stops its content at a start tag whose name is one of
 *      its triggers, and its end tag may be omitted (markup.optionalEndTags; empty without it).
 *  Recognised STRUCTURALLY, from the markup delimiters and the name token — no tag name is
 *  known here. A pure function of the grammar: both engines match this arm with their own
 *  control, over this one description of it. null → the grammar has no such arm (no root
 *  region, or no arm of that shape) and every arm is a plain sequence. */
export interface MarkupContainer {
  arm: RuleExpr;            // the container alternative (a `seq`)
  items: RuleExpr[];        // its sequence items
  openNameIdx: number;      // index of the start tag's name (a token ref)
  contentIdx: number;       // index of the `content*` quantifier
  closeStart: number;       // index where the end tag begins (its tagOpen)
  closeNameIdx: number;     // index of the end tag's name (a token ref)
  nameTokens: Set<string>;  // token name(s) that carry an element name (e.g. Name); empty where a rule does
  nameLits: string[];       // the literals such a rule's name may hold (`<a.b>`)
  closeTag: string | null;  // a region entered from code: the token that opens an end tag, the name being a RULE's tokens; null: a root region's
  tagOpen: string; closeMarker: string;   // the root region's delimiters the container's tests read
  ignoreCase: boolean;                    // names are compared lowercased (ElementRegion.ignoreNameCase)
  optionalEnd: Map<string, Set<string>>;  // name → trigger start-tag names (lowercased under ignoreCase)
}
export function markupContainerOf(grammar: Grammar): MarkupContainer | null {
  // the parser facts of a markup file: its root region's delimiters and its optional end tags
  const el = grammar.elements;
  if (el?.ignoreNameCase && el.entry !== 'root') throw new Error('elements.ignoreNameCase: only a root region\'s names are compared in any case so far');
  if (el && el.entry !== 'root') return el.tagName === undefined ? null : ruleNamedContainer(grammar, el, el.tagName);
  if (el?.closeMarker === undefined) return null;
  const ignoreCase = !!el.ignoreNameCase, key = (name: string): string => (ignoreCase ? name.toLowerCase() : name);
  const optionalEnd = new Map<string, Set<string>>();
  for (const [name, triggers] of Object.entries(grammar.markup?.optionalEndTags ?? {})) {
    optionalEnd.set(key(name), new Set(triggers.map(key)));
  }
  const open = el.tagOpen, close = el.tagClose, cm = el.closeMarker;
  const tokenNames = new Set(grammar.tokens.map(t => t.name));
  const isLit = (e: RuleExpr | undefined, v: string) => !!e && e.type === 'literal' && e.value === v;
  for (const rule of grammar.rules) {
    const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
    for (const alt of alts) {
      const items = alt.type === 'seq' ? alt.items : [alt];
      const n = items.length;
      // Shape: open  Name  …  close  <content*>  open  closeMarker  Name  close
      if (n < 6) continue;
      const openName = items[1], closeName = items[n - 2];
      if (!isLit(items[0], open) || openName.type !== 'ref' || !tokenNames.has(openName.name)) continue;
      if (!(isLit(items[n - 4], open) && isLit(items[n - 3], cm) && closeName.type === 'ref' && tokenNames.has(closeName.name) && isLit(items[n - 1], close))) continue;
      // The content quantifier sits right before the end tag, after the start tag's `close`.
      const contentIdx = n - 5;
      const content = items[contentIdx];
      if (!content || content.type !== 'quantifier' || content.kind !== '*') continue;
      if (!isLit(items[contentIdx - 1], close)) continue;   // the start tag's `>` precedes content
      return {
        arm: alt, items, openNameIdx: 1, contentIdx, closeStart: n - 4, closeNameIdx: n - 2,
        nameTokens: new Set([openName.name, closeName.name]), nameLits: [], closeTag: null, ignoreCase, optionalEnd, tagOpen: open, closeMarker: cm,
      };
    }
  }
  return null;
}

/** The container arm of a region entered from code (markupContainerOf), whose element name is rule `name`. The parser
 *  compares the two names from their last tokens back to the token before each (parser-ir.ts MkOp `same`), so a name
 *  holds neither the tagOpen nor the closeTag. A declaration no arm answers, or two do, is refused: names would go
 *  uncompared in silence. */
function ruleNamedContainer(grammar: Grammar, el: ElementRegion, name: string): MarkupContainer {
  const no = (m: string): never => { throw new Error(`elements.tagName: ${m}`); };
  const rules = new Map(grammar.rules.map((r) => [r.name, r.body]));
  if (!rules.has(name)) no(`no rule named '${name}' (in a region entered from code it is the rule of an element's name)`);
  const seen = new Set([name]);
  for (const n of seen) {
    const body = rules.get(n);
    if (body === undefined ? n === el.closeTag : collectLiterals(body).includes(el.tagOpen)) no(`'${name}' may hold the token that opens a tag (in '${n}'): no element's name`);
    if (body !== undefined) for (const r of refNames(body)) seen.add(r);
  }
  const isLit = (e: RuleExpr | undefined, v: string) => e?.type === 'literal' && e.value === v;
  const isRef = (e: RuleExpr | undefined, v: string) => e?.type === 'ref' && e.name === v;
  const found: MarkupContainer[] = [];
  for (const rule of grammar.rules) for (const arm of rule.body.type === 'alt' ? rule.body.items : [rule.body]) {
    if (arm.type !== 'seq') continue;
    const items = arm.items, n = items.length, contentIdx = n - 4, content = items[contentIdx];
    if (n < 7 || !isLit(items[0], el.tagOpen) || !isRef(items[1], name) || !isLit(items[contentIdx - 1], el.tagClose)) continue;
    if (content?.type !== 'quantifier' || content.kind !== '*' || !isRef(items[n - 3], el.closeTag!) || !isRef(items[n - 2], name) || !isLit(items[n - 1], el.tagClose)) continue;
    found.push({ arm, items, openNameIdx: 1, contentIdx, closeStart: n - 3, closeNameIdx: n - 2, nameTokens: new Set(), nameLits: [...new Set([...seen].flatMap((n) => (rules.has(n) ? collectLiterals(rules.get(n)!) : [])))], closeTag: el.closeTag!, ignoreCase: false, optionalEnd: new Map(), tagOpen: el.tagOpen, closeMarker: el.closeMarker });
  }
  if (found.length !== 1) no(`${found.length === 0 ? 'no arm is' : `${found.length} arms are`} \`${el.tagOpen} ${name} … ${el.tagClose} content* ${el.closeTag} ${name} ${el.tagClose}\`: exactly one compares its names`);
  return found[0]!;
}
/** The rules and tokens an expression names. */
const refNames = (e: unknown): string[] => (e === null || typeof e !== 'object' ? []
  : [...((e as RuleExpr).type === 'ref' ? [(e as { name: string }).name] : []), ...Object.values(e).flatMap(refNames)]);

/** A precedence ladder resolved to binding powers: what the Pratt core of a rule reads. Levels are
 *  spaced 2 apart (level i has bp 2*(i+1)), so `below` (lbp-1) sits between two levels. */
export interface Ladder {
  opTable: ReadonlyMap<string, OpInfo>;          // infix and postfix MARKER operators (`[$, op, $]`, `[$, postfix]`)
  prefixOps: ReadonlyMap<string, OpInfo>;        // prefix marker operators (`[prefix, $]`)
  noUnaryLhsOps: ReadonlySet<string>;            // infix ops whose left operand may not be a bare unary-prefix expression (`**`)
  // An operandsAt declaration (PrecOperator.operandsAt): the infix ops whose operands are read at a
  // tighter level, and the ops of the levels between theirs and that one: a node a skipped op builds
  // is no operand of an operandsAt op (`a ?? b || c`). Empty without one.
  operandsAtOps: ReadonlySet<string>;
  skipOps: ReadonlySet<string>;
  postfixOpValues: ReadonlySet<string>;
  requireAssignTargetOps: ReadonlySet<string>;   // ops whose operand must be an assignment target (PrecOperator.requireAssignTarget)
  // Alternative-form LEDs (`[$, connector, …]`): the led binds only where lbp > minBp; a non-null
  // rhsBp reads its trailing self operand at that bp (else as a full parse of the rule).
  ledPrecByConnector: ReadonlyMap<string, { lbp: number; rhsBp: number | null }>;
  // Alternative-form NUDs of a rule ladder (`[connector, …, $]`): the trailing self operand is read
  // at this bp, as a prefix operator's operand is read at its rbp.
  nudOperandBp: ReadonlyMap<string, number>;
  // A node whose MIDDLE child is one of these is a binary form, not an assignment target (`a in b = c`).
  binaryConnectors: ReadonlySet<string>;
  connectorLbp: (connector: string) => number;
  nudCapOf: (nud: RuleExpr) => number | null;
  maxBp: number;                         // above every level: the bp no operand is read at
}

function finishLadder(levels: number, opTable: Map<string, OpInfo>, prefixOps: Map<string, OpInfo>, noUnaryLhsOps: Set<string>, postfixOpValues: Set<string>, requireAssignTargetOps: Set<string>,
  ledPrecByConnector: Ladder['ledPrecByConnector'], nudOperandBp: Ladder['nudOperandBp'], operandsAtOps = new Set<string>(), skipOps = new Set<string>()): Ladder {
  // Alternative-form binary connectors (`?`, `in`, `as`, …: the MIDDLE child of a ledPrec LED) —
  // a node with one at child[1] is not a LeftHandSideExpression, so not an assignment target
  // (`a in b = c`). Ladder INFIX ops are recognized by their operator-tagged leaf instead: the
  // same text as a LED literal (`<` of `f<T>()`) is punctuation and keeps the call a target.
  const binaryConnectors = new Set<string>(ledPrecByConnector.keys());
  // A `cap`-group NUD (an ArrowFunction — the lowest-precedence AssignmentExpression) parses
  // only when minBp is LOOSER than the named connector's binding power; the value resolves
  // from the ladder or the ledPrec table.
  const connectorLbp = (connector: string): number => {
    const op = opTable.get(connector);
    if (op) return op.lbp;
    const lp = ledPrecByConnector.get(connector);
    if (lp) return lp.lbp;
    throw new Error(`capExpr / atLevel: connector ${JSON.stringify(connector)} is not a ladder operator or ledPrec connector`);
  };
  const nudCapOf = (nud: RuleExpr): number | null =>
    nud.type === 'group' && nud.capBelow !== undefined ? connectorLbp(nud.capBelow) : null;
  return { opTable, prefixOps, noUnaryLhsOps, operandsAtOps, skipOps, postfixOpValues, requireAssignTargetOps, ledPrecByConnector, nudOperandBp, binaryConnectors, connectorLbp, nudCapOf, maxBp: (levels + 1) * 2 };
}

/** The grammar's ladder: marker operators by level, and the ledPrec entries anchored to them. */
function buildGrammarLadder(grammar: Grammar): Ladder {
  const opTable = new Map<string, OpInfo>();
  const prefixOps = new Map<string, OpInfo>();
  // Infix ops whose LEFT operand may not be a bare unary-prefix expression (e.g. `**`).
  const noUnaryLhsOps = new Set<string>();
  const postfixOpValues = new Set<string>();
  // Infix/prefix/postfix ops whose operand must be a valid assignment target (see
  // PrecOperator.requireAssignTarget).
  const requireAssignTargetOps = new Set<string>();
  for (let i = 0; i < grammar.precs.length; i++) {
    const level = grammar.precs[i];
    const bp = (i + 1) * 2;
    for (const op of level.operators) {
      if (op.position === 'prefix') {
        prefixOps.set(op.value, { lbp: 0, rbp: level.assoc === 'right' ? bp - 1 : bp, assoc: level.assoc, position: 'prefix', requireAssignTarget: op.requireAssignTarget, ...(op.capped ? { capBp: bp } : {}), ...(op.when !== undefined ? { when: whenTest(op.when, grammar.params) } : {}) });
        if (op.requireAssignTarget) requireAssignTargetOps.add(op.value);
      } else if (op.position === 'postfix') {
        postfixOpValues.add(op.value);
        opTable.set(op.value, { lbp: bp, rbp: 0, assoc: level.assoc, position: 'postfix', requireAssignTarget: op.requireAssignTarget });
        if (op.requireAssignTarget) requireAssignTargetOps.add(op.value);
      } else {
        const lbp = bp;
        const rbp = level.assoc === 'right' ? bp - 1 : bp;
        opTable.set(op.value, { lbp, rbp, assoc: level.assoc, position: 'infix', requireAssignTarget: op.requireAssignTarget, ...(op.assignTargetCtx !== undefined ? { assignTargetCtx: op.assignTargetCtx } : {}) });
        if (op.noUnaryLhs) noUnaryLhsOps.add(op.value);
        if (op.requireAssignTarget) requireAssignTargetOps.add(op.value);
      }
    }
  }

  // Alternative-form LED binding powers (see LedPrec in types.ts): resolve the ladder
  // anchors to concrete lbp numbers. Levels are spaced 2 apart, so `below` (lbp-1) sits
  // BETWEEN two ladder levels without colliding with any op's lbp/rbp.
  const ledPrecByConnector = new Map<string, { lbp: number; rhsBp: number | null }>();
  for (const lp of grammar.ledPrecs ?? []) {
    const anchorOp = lp.sameAs ?? lp.below;
    if (!anchorOp && lp.when !== undefined && !lp.chainRhs) continue;   // an entry that only gates its led (LedPrec.when)
    if (!anchorOp) throw new Error(`ledPrec ${lp.connector}: needs sameAs or below`);
    const op = opTable.get(anchorOp);
    if (!op) throw new Error(`ledPrec ${lp.connector}: anchor ${JSON.stringify(anchorOp)} is not a ladder operator`);
    const lbp = lp.sameAs !== undefined ? op.lbp : op.lbp - 1;
    ledPrecByConnector.set(lp.connector, { lbp, rhsBp: lp.chainRhs ? lbp : null });
  }

  const { operandsAtOps, skipOps } = operandsAtOf(grammar, ledPrecByConnector);
  return finishLadder(grammar.precs.length, opTable, prefixOps, noUnaryLhsOps, postfixOpValues, requireAssignTargetOps, ledPrecByConnector, new Map(), operandsAtOps, skipOps);
}

/** The grammar ladder's operandsAt declaration (api.ts operandsAt): its operators, and the operators
 *  of the levels strictly between their level and the operand level (`??` at `|`: `||`, `&&`). A
 *  node such an operator builds carries one mark (the engines' form FORM_SKIP), so a ladder holds one
 *  declaration: one level, one operand level. Every operator between is a binary one and no
 *  alternative-form led binds between: each node built there is an operator node the engines mark. */
function operandsAtOf(grammar: Grammar, ledPrecs: Ladder['ledPrecByConnector']): { operandsAtOps: Set<string>; skipOps: Set<string> } {
  const operandsAtOps = new Set<string>(), skipOps = new Set<string>();
  const decl = grammar.precs.flatMap((level, i) => level.operators.filter((o) => o.operandsAt !== undefined).map((o) => ({ i, op: o.value, at: o.operandsAt! })));
  if (decl.length === 0) return { operandsAtOps, skipOps };
  const { i, at } = decl[0]!;
  const other = decl.find((d) => d.i !== i || d.at !== at);
  if (other) throw new Error(`operandsAt: one declaration per ladder; ${JSON.stringify(decl[0]!.op)} reads its operands at ${JSON.stringify(at)}, ${JSON.stringify(other.op)} at ${JSON.stringify(other.at)}`);
  const j = grammar.precs.findIndex((level) => level.operators.some((o) => o.value === at && o.position === 'infix'));
  if (j < 0) throw new Error(`operandsAt(${JSON.stringify(at)}): not an infix operator of the ladder`);
  if (j <= i + 1) throw new Error(`operandsAt(${JSON.stringify(at)}, ${JSON.stringify(decl[0]!.op)}): the operand level must be tighter than the operators' own with a level between (no operator would be refused)`);
  for (let k = i + 1; k < j; k++) {
    for (const o of grammar.precs[k]!.operators) {
      if (o.position !== 'infix') throw new Error(`operandsAt(${JSON.stringify(at)}): the ${o.position} operator ${JSON.stringify(o.value)} stands between; only binary operators may`);
      skipOps.add(o.value);
    }
  }
  const lo = (i + 1) * 2, hi = (j + 1) * 2;
  for (const [c, lp] of ledPrecs) if (lp.lbp > lo && lp.lbp < hi) throw new Error(`operandsAt(${JSON.stringify(at)}): the led ${JSON.stringify(c)} binds between the operators' level and the operand level`);
  for (const d of decl) operandsAtOps.add(d.op);
  return { operandsAtOps, skipOps };
}

/** A rule's own ladder (RuleDecl.prec): its levels name CONNECTORS, the first literal of a NUD arm
 *  (`['keyof', $]`) or the first literal after the self `$` of a LED arm (`[$, '|', $]`, read past a
 *  leading `sameLine`). An arm whose connector is on level i binds as a ladder operator there: a LED
 *  only where minBp < bp, and its trailing self operand (a LED's or a NUD's) is read at the level's
 *  rbp (bp, or bp - 1 for a right-associative level). Such an arm must end in that operand, and every
 *  connector must begin some arm, or the grammar is refused here. */
function buildRuleLadder(rule: RuleDecl): Ladder {
  if (hasMarker(rule.body)) throw new Error(`rule ${rule.name}: a rule with its own ladder spells its operators as connectors; its op / prefix / postfix markers read the grammar's ladder`);
  const ledPrecByConnector = new Map<string, { lbp: number; rhsBp: number | null }>();
  const nudOperandBp = new Map<string, number>();
  const levels = rule.prec!;
  const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
  const isSelf = (e: RuleExpr | undefined): boolean => e?.type === 'ref' && e.name === rule.name;
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    const bp = (i + 1) * 2;
    const rbp = level.assoc === 'right' ? bp - 1 : bp;
    for (const op of level.operators) {
      const c = op.value;
      if (ledPrecByConnector.has(c) || nudOperandBp.has(c)) throw new Error(`rule ${rule.name}: connector ${JSON.stringify(c)} is on two levels of its ladder`);
      let used = false;
      for (const alt of alts) {
        const items = alt.type === 'seq' ? alt.items : [alt];
        const head = items[0]?.type === 'notLeftLeaf' ? 1 : 0;
        const led = isSelf(items[head]);
        const conn = led ? ledConnector(items.slice(head + 1)) : items[0]?.type === 'literal' ? items[0].value : null;
        if (conn !== c) continue;
        if (!isSelf(items[items.length - 1]) || items.length < (led ? head + 3 : 2)) throw new Error(`rule ${rule.name}: the arm of ladder connector ${JSON.stringify(c)} must end in its operand (the rule itself)`);
        if (led) ledPrecByConnector.set(c, { lbp: bp, rhsBp: rbp });
        else nudOperandBp.set(c, rbp);
        used = true;
      }
      if (!used) throw new Error(`rule ${rule.name}: ladder connector ${JSON.stringify(c)} begins no arm of the rule`);
    }
  }
  return finishLadder(levels.length, new Map(), new Map(), new Set(), new Set(), new Set(), ledPrecByConnector, nudOperandBp);
}

type Kept<T> = T extends (...a: infer A) => infer R ? (...a: A) => Kept<R>
  : T extends Map<infer K, infer V> ? ReadonlyMap<K, Kept<V>> : T extends Set<infer K> ? ReadonlySet<K> : T;
/** What `analyzeGrammar` derives. One per grammar, read by every engine and generator: nobody writes to it. */
export type GrammarAnalysis = { readonly [K in keyof ReturnType<typeof analyze>]: Kept<ReturnType<typeof analyze>[K]> };
const analyses = new WeakMap<Grammar, GrammarAnalysis>();
/** The analysis of a grammar, made at the first question. */
export function analyzeGrammar(grammar: Grammar): GrammarAnalysis {
  let known = analyses.get(grammar);
  if (known === undefined) analyses.set(grammar, known = analyze(grammar));
  return known;
}
function analyze(grammar: Grammar) {
  const tokenNames = new Set(grammar.tokens.map(t => t.name));

  // ── Precedence ladders ──
  // The grammar's ladder (Grammar.precs + ledPrecs) is read by every rule that states none; a rule
  // that states its own (RuleDecl.prec) reads only that one (buildRuleLadder).
  const grammarLadder = buildGrammarLadder(grammar);
  const ruleLadders = new Map<string, Ladder>();
  for (const rule of grammar.rules) if (rule.prec !== undefined) ruleLadders.set(rule.name, buildRuleLadder(rule));
  const ladderOf = (ruleName: string): Ladder => ruleLadders.get(ruleName) ?? grammarLadder;
  // An atLevel group (`atLevel(op, R)`): the minBp R is read at, resolved in R's ladder, so that
  // op's level and every tighter one bind (lbp > minBp) and every looser one does not. A PREFIX
  // operator (no infix or postfix use of its text) names its operand's level, its rbp: TypeScript's
  // type assertion `<T>e` reads `e` as `!`'s operand would be (`<T>a++` is `<T>(a++)`, `<T>a = b` is
  // no assignment inside the assertion). An aboveLevel group (`above`) is read at op's lbp itself:
  // op's level does not bind (lbp > minBp fails), every tighter one does.
  const atLevelBp = (g: RuleExpr): number | null => {
    if (g.type !== 'group' || g.atLevel === undefined) return null;
    if (g.body.type !== 'ref') throw new Error(`atLevel('${g.atLevel}', …): its body must be a reference to a Pratt rule`);
    const { prefixOps, opTable, ledPrecByConnector, connectorLbp } = ladderOf(g.body.name);
    const pre = prefixOps.get(g.atLevel);
    const prefixOnly = pre !== undefined && !opTable.has(g.atLevel) && !ledPrecByConnector.has(g.atLevel);
    if (g.above) {
      if (prefixOnly) throw new Error(`aboveLevel('${g.atLevel}', …): a prefix-only operator has no level of its own to read above (name an infix, postfix or LED connector)`);
      return connectorLbp(g.atLevel);
    }
    if (prefixOnly) return pre.rbp;
    return connectorLbp(g.atLevel) - 1;
  };

  // ── Pratt vs ordinary rules ──
  // A rule is a Pratt rule when it has an operator marker or states its own ladder.
  const prattRules = new Set<string>();
  for (const rule of grammar.rules) if (hasMarker(rule.body) || ruleLadders.has(rule.name)) prattRules.add(rule.name);
  // atLevel reads a Pratt rule at a binding power: refuse it on anything else, by name.
  // levelReads: each Pratt rule's level-read binding powers (the level caps below).
  const levelReads = new Map<string, Set<number>>();
  const checkAtLevel = (e: RuleExpr, inRule: string): void => {
    if (e.type === 'group' && e.atLevel !== undefined) {
      if (e.body.type !== 'ref' || !prattRules.has(e.body.name)) throw new Error(`atLevel('${e.atLevel}', …) in rule ${inRule}: its body must be a reference to a Pratt rule`);
      const bp = atLevelBp(e)!;   // the operator resolves, or this throws naming it
      let s = levelReads.get(e.body.name);
      if (s === undefined) levelReads.set(e.body.name, s = new Set());
      s.add(bp);
    }
    if (e.type === 'seq' || e.type === 'alt') for (const i of e.items) checkAtLevel(i, inRule);
    else if (e.type === 'quantifier' || e.type === 'group' || e.type === 'not') checkAtLevel(e.body, inRule);
    else if (e.type === 'sep') checkAtLevel(e.element, inRule);
  };
  for (const rule of grammar.rules) checkAtLevel(rule.body, rule.name);

  // For Pratt rules, split alternatives into NUD (atoms/prefix) and LED (left-recursive).
  function classifyAlts(rule: RuleDecl) {
    const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
    const nuds: RuleExpr[] = [];
    const leds: { expr: RuleExpr; items: RuleExpr[]; notLeftLeaf?: string[] }[] = [];
    // The postfix-operator arm written `[$, sameLine, postfix]`: a restricted production
    // (ECMAScript `LeftHandSideExpression [no LineTerminator here] ++`). The operator binds
    // only on its operand's line; after a line break it is left to whatever follows the
    // operand. The arm's `led.items` stay `[postfix]`, like the unrestricted `[$, postfix]`.
    let postfixSameLine = false;
    for (const alt of alts) {
      let items = alt.type === 'seq' ? alt.items : [alt];
      const self = items[0]?.type === 'notLeftLeaf' ? 1 : 0;
      if (items[self + 1]?.type === 'sameLine' && items[self + 2]?.type === 'postfix') {
        postfixSameLine = true;
        items = [...items.slice(0, self + 1), ...items.slice(self + 2)];
      }
      // A LED arm may carry a leading `notLeftLeaf(...)` head-leaf guard before the self `$`
      // (`[notLeftLeaf('void',…), $, '.', Ident]`). Strip it into LED metadata; the self-ref is
      // the next item and `led.items` is everything after it — identical to a plain LED.
      const guard = items[0]?.type === 'notLeftLeaf' ? items[0].words : undefined;
      const head = guard ? 1 : 0;
      if (items[head]?.type === 'ref' && (items[head] as { name: string }).name === rule.name) {
        leds.push({ expr: alt, items: items.slice(head + 1), notLeftLeaf: guard });
      } else nuds.push(alt);
    }
    return { nuds, leds, postfixSameLine };
  }

  // For non-Pratt left-recursive rules, split into atoms and continuations.
  function classifyLeftRec(rule: RuleDecl) {
    const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
    const atoms: RuleExpr[] = [];
    const continuations: RuleExpr[][] = [];
    const contNotLeftLeaf: (string[] | null)[] = [];
    const contAlts: RuleExpr[] = [];   // the arm each continuation was peeled from
    for (const alt of alts) {
      const items = alt.type === 'seq' ? alt.items : [alt];
      // A continuation may carry a leading `notLeftLeaf(...)` head-leaf guard before the self `$`.
      const guard = items[0]?.type === 'notLeftLeaf' ? items[0].words : undefined;
      const head = guard ? 1 : 0;
      if (items[head]?.type === 'ref' && (items[head] as { name: string }).name === rule.name) {
        continuations.push(items.slice(head + 1));
        contNotLeftLeaf.push(guard ?? null);
        contAlts.push(alt);
      } else atoms.push(alt);
    }
    return { atoms, continuations, contNotLeftLeaf, contAlts };
  }

  // ── Left recursion = a left-corner cycle ──
  // What "left-recursive" MEANS is the left-corner relation, not the syntactic `items[0]===self`
  // shape: a rule is left-recursive iff it can derive ITSELF as its leftmost symbol without
  // consuming input — i.e. reach itself through the transitive closure of the left-corner edge
  // map. That captures DIRECT recursion (A → A …), INDIRECT cycles (A → B → A) and recursion
  // HIDDEN behind a nullable prefix (A → opt(x) A …) alike. The narrower `items[0]===self` test
  // is NOT the definition; it only identifies which alternatives the local atom/continuation
  // (and Pratt NUD/LED) transform peels into an iterative loop — see the residual graph below.
  //
  // Nullability feeds the left-corner edges (a nullable leftmost element passes through to the
  // next), so compute it first. op/prefix/postfix consume an operator token → left-edge BARRIERS.
  const { nullableRules, exprNullable } = computeNullableRules(grammar);

  // The set of rules reachable at the LEFT CORNER of an expression: every rule ref that could be
  // the leftmost symbol, looking through nullable prefixes and stopping at the first non-nullable
  // element or operator barrier.
  function leftRuleRefs(e: RuleExpr): Set<string> {
    switch (e.type) {
      case 'ref': return tokenNames.has(e.name) ? new Set() : new Set([e.name]);
      case 'seq': {
        const acc = new Set<string>();
        for (const item of e.items) {
          if (item.type === 'op' || item.type === 'prefix' || item.type === 'postfix') break;  // operator token → barrier
          for (const r of leftRuleRefs(item)) acc.add(r);
          if (!exprNullable(item)) break;            // a non-nullable element ends the left edge
        }
        return acc;
      }
      case 'alt': { const acc = new Set<string>(); for (const b of e.items) for (const r of leftRuleRefs(b)) acc.add(r); return acc; }
      case 'quantifier': case 'group': return leftRuleRefs(e.body);
      case 'sep': return leftRuleRefs(e.element);
      default: return new Set();                     // literal / not / sameLine / … : no leftmost rule ref
    }
  }

  function altsOf(rule: RuleDecl): RuleExpr[] {
    return rule.body.type === 'alt' ? rule.body.items : [rule.body];
  }
  function itemsOf(alt: RuleExpr): RuleExpr[] {
    return alt.type === 'seq' ? alt.items : [alt];
  }
  // Does this alternative begin with a DIRECT self-reference (`A → A …`)? This is the ONLY thing
  // `items[0]===self` decides: which alts the local transform peels into an iterative loop (and so
  // which edges drop out of the residual graph). It is no longer a standalone definition of LR.
  function peelsDirect(rule: RuleDecl, alt: RuleExpr): boolean {
    const items = itemsOf(alt);
    // A leading zero-width `notLeftLeaf(...)` head-leaf guard precedes the self `$` in a LED arm;
    // the arm is still DIRECT left-recursion (the local Pratt transform peels it), so look past it.
    const head = items[0]?.type === 'notLeftLeaf' ? 1 : 0;
    return items[head]?.type === 'ref' && (items[head] as { name: string }).name === rule.name;
  }
  // The PURE left-corner edge map, over ALL alternatives. This is the relation that DEFINES LR.
  const leftCorner = new Map<string, Set<string>>();
  for (const rule of grammar.rules) {
    const edges = new Set<string>();
    for (const alt of altsOf(rule)) for (const r of leftRuleRefs(alt)) edges.add(r);
    leftCorner.set(rule.name, edges);
  }
  // The RESIDUAL left-corner edge map: `leftCorner` minus each rule's direct `items[0]===self`
  // alts — the edges the local transform turns into an iterative loop. A left-recursive rule is
  // HANDLEABLE iff peeling its direct self-alts breaks every cycle through it.
  const residualCorner = new Map<string, Set<string>>();
  for (const rule of grammar.rules) {
    const edges = new Set<string>();
    for (const alt of altsOf(rule)) {
      if (peelsDirect(rule, alt)) continue;          // peeled into an iterative loop → not a recursive descent
      for (const r of leftRuleRefs(alt)) edges.add(r);
    }
    residualCorner.set(rule.name, edges);
  }
  // Find a cycle start → … → start in a left-corner graph, returned as a path naming the
  // genuinely-recursive edges; null if `start` cannot reach itself.
  function cornerCycle(graph: Map<string, Set<string>>, start: string): string[] | null {
    const stack: { node: string; path: string[] }[] = [{ node: start, path: [start] }];
    const seen = new Set<string>();
    while (stack.length) {
      const { node, path } = stack.pop()!;
      for (const next of graph.get(node) ?? []) {
        if (next === start) return [...path, next];
        if (!seen.has(next)) { seen.add(next); stack.push({ node: next, path: [...path, next] }); }
      }
    }
    return null;
  }
  // THE definition of left recursion: the rule reaches itself through the transitive closure of
  // the pure left-corner relation.
  function isLeftRecursive(rule: RuleDecl): boolean {
    return cornerCycle(leftCorner, rule.name) !== null;
  }

  const ruleByName = new Map<string, RuleDecl>(grammar.rules.map(r => [r.name, r]));

  // Left-recursive rules split two ways against the local transform:
  //   • HANDLEABLE — peeling the direct `items[0]===self` alts breaks every cycle (residual graph
  //     acyclic for this rule). These go in leftRecSet; classifyLeftRec / the Pratt path handle them.
  //   • UNHANDLEABLE — a cycle survives in the residual graph (INDIRECT, or HIDDEN behind a nullable
  //     prefix). The local transform cannot peel it and recursive descent would not terminate, so
  //     reject it at build time. This is the correct product behavior in BOTH engines.
  const leftRecSet = new Set<string>();
  for (const rule of grammar.rules) {
    if (!isLeftRecursive(rule)) continue;
    const residual = cornerCycle(residualCorner, rule.name);
    if (residual) {
      throw new Error(
        `Unhandled left recursion in rule '${rule.name}': it can derive itself as its leftmost `
        + `symbol without consuming input (left-corner cycle ${residual.join(' → ')}). The engine `
        + `transforms only DIRECT left recursion (an alternative beginning with the rule itself); `
        + `this cycle is indirect or hidden behind a nullable prefix, so recursive descent would `
        + `not terminate. Break the cycle or rewrite it as a direct left-recursive/precedence rule.`,
      );
    }
    leftRecSet.add(rule.name);
  }

  const prattClassified = new Map<string, ReturnType<typeof classifyAlts>>();
  const leftRecClassified = new Map<string, ReturnType<typeof classifyLeftRec>>();
  for (const rule of grammar.rules) {
    if (prattRules.has(rule.name)) prattClassified.set(rule.name, classifyAlts(rule));
    else if (leftRecSet.has(rule.name)) leftRecClassified.set(rule.name, classifyLeftRec(rule));
  }

  // An arm `[$, …]` whose rest can match nothing goes on for ever: it matches again where it ended.
  for (const [name, all] of [...[...prattClassified].map(([n, c]) => [n, c.leds.map((l) => l.items)] as const), ...[...leftRecClassified].map(([n, c]) => [n, c.continuations] as const)]) {
    for (const items of all) {
      if (items.every((e) => e.type !== 'op' && e.type !== 'postfix' && e.type !== 'prefix' && exprNullable(e))) {
        throw new Error(`rule ${name}: what follows the rule itself in one of its arms can match nothing, so the arm would match without end at one place. Let a token follow it always (\`[$, '!']\`, not \`[$, opt('!')]\`).`);
      }
    }
  }

  // ── Level caps ──
  // A level read (atLevel / aboveLevel) of a Pratt rule at bp F reads the expression OF THAT LEVEL:
  // besides the leds, a prefix operator, or a NUD arm ending in an operand of the rule read at bp b
  // (`['<', Type, '>', atLevel('!', $)]`, a rule-ladder connector's arm, a bare trailing `$`: b 0),
  // begins it only where it binds at least as tight, F <= b (`aboveLevel('++', Expr)`, ECMAScript's
  // LeftHandSideExpression, begins with no `!x`, `++x`, `await x`, `<T>x`). An OPERATOR's operand
  // keeps the Pratt reading, a prefix binding at any operand position (Python's `2 ** -1`, JavaScript's
  // `++!x` reaching the target check), so the refusal belongs to the read, not to the operator. Every
  // engine reads it as one number per such arm, its LEVEL CAP: the least level read F > b; the arm is a
  // candidate only while minBp < cap, as a capExpr arm is. That is the read's rule exactly while no
  // other read of the rule (a plain call at 0, an operator's operand, a chain or ladder-NUD operand)
  // reaches the cap; a grammar where one does is refused here, by name (one bp, two readings).
  // levelCaps: per rule, the prefix operators' caps (by operator) and the NUD arms' (by arm).
  const levelCaps = new Map<string, { prefix: Map<string, number>; nuds: Map<RuleExpr, number> }>();
  for (const [name, reads] of levelReads) {
    const L = ladderOf(name);
    const Fs = [...reads].sort((x, y) => x - y);
    const operandBps = [0, ...[...L.opTable.values()].filter((o) => o.position === 'infix').map((o) => o.rbp), ...[...L.prefixOps.values()].map((o) => o.rbp),
      ...[...L.ledPrecByConnector.values()].flatMap((lp) => (lp.rhsBp === null ? [] : [lp.rhsBp])), ...L.nudOperandBp.values()];
    const capOf = (b: number, what: string): number | null => {
      const cap = Fs.find((F) => F > b);
      if (cap === undefined) return null;
      const m = operandBps.find((x) => x >= cap);
      if (m !== undefined) throw new Error(`rule ${name}: ${what} has a level cap ${cap} (a level read refuses it there) but an operand of the rule is read at ${m}, where an operator's operand takes it: one binding power cannot hold both readings`);
      return cap;
    };
    const caps = { prefix: new Map<string, number>(), nuds: new Map<RuleExpr, number>() };
    for (const [op, info] of L.prefixOps) {
      if (info.capBp !== undefined) continue;   // a capped prefix is capped at every position
      const cap = capOf(info.rbp, `prefix operator ${JSON.stringify(op)}`);
      if (cap !== null) caps.prefix.set(op, cap);
    }
    for (const nud of prattClassified.get(name)!.nuds) {
      if (L.nudCapOf(nud) !== null) continue;
      const items = nud.type === 'seq' ? nud.items : [nud];
      const first = items[0], last = items[items.length - 1];
      if (first?.type === 'prefix') continue;   // the prefix operators' arm: by operator, above
      const b = first?.type === 'literal' && L.nudOperandBp.has(first.value) ? L.nudOperandBp.get(first.value)!
        : last?.type === 'group' && last.atLevel !== undefined && last.body.type === 'ref' && last.body.name === name ? atLevelBp(last)!
        : last?.type === 'ref' && last.name === name && items.length > 1 ? 0 : null;
      if (b === null) continue;
      const cap = capOf(b, `a NUD arm ending in its operand (bp ${b})`);
      if (cap !== null) caps.nuds.set(nud, cap);
    }
    if (caps.prefix.size > 0 || caps.nuds.size > 0) levelCaps.set(name, caps);
  }
  // A commit point (RuleExpr.cut) is implemented for a Pratt rule's NUD arms only: an rd rule's
  // alternatives, a left-recursive rule's atoms and a led would each need it in every engine's list
  // (owed; no grammar has one), so the grammar is refused here, the one place every parser reads.
  for (const rule of grammar.rules) {
    const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
    for (const alt of alts) {
      if (alt.cut === undefined) continue;
      const nud = prattClassified.get(rule.name)?.nuds.includes(alt);
      if (!nud) throw new Error(`rule ${rule.name}${alt.arm !== undefined ? ` arm '${alt.arm}'` : ''}: cut(…) stands only in a Pratt rule's NUD arm (this is ${prattRules.has(rule.name) ? 'a led' : leftRecSet.has(rule.name) ? "a left-recursive rule's arm" : "an rd rule's alternative"})`);
    }
  }

  const templateTokenName = grammar.tokens.find(t => t.template)?.name;
  const templateTokenNames = new Set<string>(grammar.tokens.filter(t => t.template).map(t => t.name));

  // ── Plain FIRST sets ──
  // The set of tokens each rule can begin with (null = "anything" — left-recursive / prefix
  // rules). This is the PLAIN variant (no reserved-qualified keys, prefix → top). The emitter
  // adds a richer reserved-aware "qualKeys" FIRST on top, for its own FIRST dispatch only; the
  // SECOND sets below feed off the PLAIN one in BOTH engines, so single-sourcing it here keeps
  // their prune decisions engine-identical (the emit-reject-messages gate depends on that).
  const firstSets = new Map<string, Set<string> | null>();   // null = top (anything)
  function exprFirst(e: RuleExpr): Set<string> | null {
    switch (e.type) {
      case 'literal': return new Set([e.value]);
      case 'ref': {
        if (tokenNames.has(e.name)) return new Set([kindKey(e.name)]);
        return firstSets.has(e.name) ? firstSets.get(e.name)! : new Set();  // unresolved → empty this round
      }
      case 'seq': {
        const acc = new Set<string>();
        for (const item of e.items) {
          if (item.type === 'prefix') return null;               // prefix op → any operator token: give up
          if (item.type === 'op' || item.type === 'postfix' || isZeroWidthMarker(item.type)) continue;
          const f = exprFirst(item);
          if (f === null) return null;
          for (const k of f) acc.add(k);
          if (!exprNullable(item)) return acc;                   // stop at first non-nullable element
        }
        return acc;
      }
      case 'alt': {
        const acc = new Set<string>();
        for (const item of e.items) {
          const f = exprFirst(item);
          if (f === null) return null;
          for (const k of f) acc.add(k);
        }
        return acc;
      }
      case 'quantifier': case 'group': return exprFirst(e.body);
      case 'not': case 'sameLine': case 'adjacent': case 'noCommentBefore': case 'noMultilineFlowBefore': case 'notLeftLeaf': case 'assignTarget': return new Set();
      case 'sep': {                                              // (an element that may be empty leaves its delimiter first: `[, a]`)
        const f = exprFirst(e.element);
        return f !== null && exprNullable(e.element) ? new Set([...f, e.delimiter]) : f;
      }
      default: return null;
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const rule of grammar.rules) {
      const prev = firstSets.get(rule.name);
      if (prev === null) continue;                               // null is terminal
      const next = exprFirst(rule.body);
      if (next === null) { firstSets.set(rule.name, null); changed = true; continue; }
      const merged = prev ? new Set(prev) : new Set<string>();
      let grew = false;
      for (const k of next) if (!merged.has(k)) { merged.add(k); grew = true; }
      if (grew || prev === undefined) { firstSets.set(rule.name, merged); changed = true; }
    }
  }

  // ── SECOND-token dispatch refinement ──
  // The keys admissible as a match's SECOND token, plus whether a one-token match exists
  // (len1). An admitted alternative whose SECOND set excludes the actual second token — and
  // that cannot end after one token — provably fails, so its arm is skipped before it runs.
  // Over-approximated everywhere (unknown shapes → top, op/prefix/postfix items are one-op-
  // token consumers with known literal sets). Both engines consume this verbatim, so the
  // prune decisions are engine-identical by construction.
  const SEC_TOP: Sec = { s: null, len1: true };
  const ruleSecond = new Map<string, Sec>();
  // Marker items are the grammar ladder's (a rule with its own ladder has none: buildRuleLadder).
  const { opTable, prefixOps, postfixOpValues } = grammarLadder;
  // (a composed operator, `>>`, is read from the token its lead character is: gtComposites)
  const composed = new Set(gtComposites(grammar));
  const opKeys = new Set<string>([...opTable.keys(), ...postfixOpValues].map((o) => (composed.has(o) ? o[0]! : o)));
  // A template with holes is several tokens: after its head stands what its hole's rule begins with.
  const tokenSecond = (e: RuleExpr & { type: 'ref' }): Sec => ({ s: e.hole === undefined ? new Set() : exprFirst({ type: 'ref', name: e.hole }), len1: true });
  function suffixFirst(items: RuleExpr[], j: number): Set<string> | null {
    const acc = new Set<string>();
    for (let i = j; i < items.length; i++) {
      const item = items[i];
      if (isZeroWidthMarker(item.type)) continue;
      if (item.type === 'op' || item.type === 'postfix') { for (const k of opKeys) acc.add(k); return acc; }
      if (item.type === 'prefix') { for (const k of prefixOps.keys()) acc.add(k); return acc; }
      const f = exprFirst(item);
      if (f === null) return null;
      for (const k of f) acc.add(k);
      if (!exprNullable(item)) return acc;
    }
    return acc;
  }
  function suffixNullable(items: RuleExpr[], j: number): boolean {
    for (let i = j; i < items.length; i++) {
      const item = items[i];
      if (isZeroWidthMarker(item.type)) continue;
      if (item.type === 'op' || item.type === 'prefix' || item.type === 'postfix') return false;
      if (!exprNullable(item)) return false;
    }
    return true;
  }
  function exprSecond(e: RuleExpr): Sec {
    switch (e.type) {
      case 'literal': return { s: new Set(), len1: true };
      case 'ref':
        if (tokenNames.has(e.name)) return tokenSecond(e);
        return ruleSecond.get(e.name) ?? { s: new Set(), len1: false };
      case 'seq': {
        const acc = new Set<string>();
        let len1 = false;
        const items = e.items;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (isZeroWidthMarker(item.type)) continue;
          let isec: Sec;
          let itemNullable: boolean;
          if (item.type === 'op' || item.type === 'postfix' || item.type === 'prefix') {
            isec = { s: new Set(), len1: true };
            itemNullable = false;
          } else {
            isec = exprSecond(item);
            itemNullable = exprNullable(item);
          }
          if (isec.s === null) return SEC_TOP;
          for (const k of isec.s) acc.add(k);
          if (isec.len1) {
            const rf = suffixFirst(items, i + 1);
            if (rf === null) return SEC_TOP;
            for (const k of rf) acc.add(k);
            if (suffixNullable(items, i + 1)) len1 = true;
          }
          if (!itemNullable) return { s: acc, len1 };
        }
        return { s: acc, len1 };
      }
      case 'alt': {
        const acc = new Set<string>();
        let len1 = false;
        for (const item of e.items) {
          const sec = exprSecond(item);
          if (sec.s === null) return SEC_TOP;
          for (const k of sec.s) acc.add(k);
          len1 ||= sec.len1;
        }
        return { s: acc, len1 };
      }
      case 'quantifier': {
        const sec = exprSecond(e.body);
        if (sec.s === null) return SEC_TOP;
        const acc = new Set(sec.s);
        if (e.kind !== '?' && sec.len1) {
          const bf = exprFirst(e.body);
          if (bf === null) return SEC_TOP;
          for (const k of bf) acc.add(k);
        }
        return { s: acc, len1: sec.len1 };
      }
      case 'group': return exprSecond(e.body);
      case 'sep': {
        const sec = exprSecond(e.element);
        if (sec.s === null) return SEC_TOP;
        const acc = new Set(sec.s);
        if (sec.len1) acc.add(e.delimiter);
        if (!exprNullable(e.element)) return { s: acc, len1: sec.len1 };
        const next = exprFirst(e);                               // the delimiter may be the first token (exprFirst): what follows it
        if (next === null) return SEC_TOP;
        for (const k of next) acc.add(k);
        return { s: acc, len1: true };
      }
      case 'not': case 'sameLine': case 'adjacent': case 'noCommentBefore': case 'noMultilineFlowBefore': case 'notLeftLeaf': case 'assignTarget':
        return { s: new Set(), len1: false };
      case 'op': case 'prefix': case 'postfix':
        return { s: new Set(), len1: true };
      default: return SEC_TOP;
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const rule of grammar.rules) {
      const prev = ruleSecond.get(rule.name);
      if (prev && prev.s === null && prev.len1) continue;
      const next = exprSecond(rule.body);
      let nv: Sec;
      if (!prev) nv = next;
      else if (next.s === null || prev.s === null) nv = { s: null, len1: prev.len1 || next.len1 };
      else nv = { s: new Set([...prev.s, ...next.s]), len1: prev.len1 || next.len1 };
      const grew = !prev || (nv.s === null) !== (prev.s === null) || nv.len1 !== prev.len1
        || (nv.s !== null && prev.s !== null && nv.s.size > prev.s.size);
      if (grew) { ruleSecond.set(rule.name, nv); changed = true; }
    }
  }

  // ── SECOND by FIRST ──
  // exprSecond is ONE set for every match, whatever its first token; a list whose candidates all
  // continue with a name after their own first word (`const x` / `enum X`) has no separating
  // second set there. exprSecondBy keeps it per first token: for each key k the expression's
  // non-empty matches can begin with, the keys their second token can be (and whether a match of
  // one token begins with k), by the same over-approximation as exprSecond (null: not known, a
  // Pratt marker or a shape it does not follow). Per rule a fixpoint, as ruleSecond.
  type SecBy = Map<string, Sec>;
  const ruleSecondBy = new Map<string, SecBy | null>();
  const isZeroWidth = isZeroWidthMarker;
  const addSec = (m: SecBy, k: string, x: Sec): void => {
    const o = m.get(k);
    if (o === undefined) m.set(k, { s: x.s === null ? null : new Set(x.s), len1: x.len1 });
    else m.set(k, { s: o.s === null || x.s === null ? null : new Set([...o.s, ...x.s]), len1: o.len1 || x.len1 });
  };
  // x continued by what can follow a one-token match: `follow` (null: anything).
  const extend = (x: Sec, follow: Set<string> | null, followNullable: boolean): Sec =>
    !x.len1 ? x : { s: x.s === null || follow === null ? null : new Set([...x.s, ...follow]), len1: followNullable };
  function exprSecondBy(e: RuleExpr): SecBy | null {
    switch (e.type) {
      case 'literal': return new Map([[e.value, { s: new Set(), len1: true }]]);
      case 'ref':
        if (tokenNames.has(e.name)) return new Map([[kindKey(e.name), tokenSecond(e)]]);
        return ruleSecondBy.has(e.name) ? ruleSecondBy.get(e.name)! : new Map();
      case 'seq': {
        const out: SecBy = new Map();
        const items = e.items;
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          if (isZeroWidth(item.type)) continue;
          if (item.type === 'op' || item.type === 'postfix' || item.type === 'prefix') return null;
          const m = exprSecondBy(item);
          if (m === null) return null;
          const rf = suffixFirst(items, i + 1), rn = suffixNullable(items, i + 1);
          for (const [k, x] of m) addSec(out, k, extend(x, rf, rn));
          if (!exprNullable(item)) return out;
        }
        return out;
      }
      case 'alt': {
        const out: SecBy = new Map();
        for (const item of e.items) { const m = exprSecondBy(item); if (m === null) return null; for (const [k, x] of m) addSec(out, k, x); }
        return out;
      }
      case 'quantifier': {
        const m = exprSecondBy(e.body);
        if (m === null || e.kind === '?') return m;
        const bf = exprFirst(e.body);
        const out: SecBy = new Map();
        for (const [k, x] of m) addSec(out, k, extend(x, bf, true));
        return out;
      }
      case 'group': return exprSecondBy(e.body);
      case 'sep': {
        const m = exprSecondBy(e.element);
        if (m === null) return null;
        const out: SecBy = new Map();
        for (const [k, x] of m) addSec(out, k, extend(x, new Set([e.delimiter]), true));
        if (exprNullable(e.element)) addSec(out, e.delimiter, { s: exprFirst(e), len1: true });   // (as exprSecond)
        return out;
      }
      case 'not': case 'sameLine': case 'adjacent': case 'noCommentBefore': case 'noMultilineFlowBefore': case 'notLeftLeaf': case 'assignTarget': return new Map();
      default: return null;
    }
  }
  const sameSecBy = (x: SecBy | null, y: SecBy | null | undefined): boolean => {
    if (x === null || y === null || y === undefined) return x === y;
    if (x.size !== y.size) return false;
    for (const [k, a] of x) {
      const b = y.get(k);
      if (b === undefined || a.len1 !== b.len1 || (a.s === null) !== (b.s === null) || (a.s !== null && a.s.size !== b.s!.size)) return false;
    }
    return true;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const rule of grammar.rules) {
      const prev = ruleSecondBy.get(rule.name);
      if (prev === null) continue;                               // null is terminal
      const next = exprSecondBy(rule.body);
      let nv: SecBy | null = next;
      if (next !== null && prev !== undefined) { nv = new Map(prev); for (const [k, x] of next) addSec(nv, k, x); }
      if (!sameSecBy(nv, prev)) { ruleSecondBy.set(rule.name, nv); changed = true; }
    }
  }

  return {
    tokenNames,
    grammarLadder, ladderOf, atLevelBp, levelCaps,
    prattRules, classifyAlts, classifyLeftRec,
    nullableRules, exprNullable, leftRuleRefs, altsOf, itemsOf,
    isLeftRecursive, leftCorner, residualCorner, cornerCycle,
    ruleByName, leftRecSet, prattClassified, leftRecClassified,
    templateTokenName, templateTokenNames,
    firstSets, exprFirst, ruleSecond, exprSecond, exprSecondBy,
    // The context-word bits each rule's parse reads (grammar-utils.ts ctxObserves): with the rule,
    // the key of a memo entry and of a reusable row.
    ctxObserve: ctxObserves(grammar, new Set([...prattRules].filter((n) => !ruleLadders.has(n)))),
  };
}

// ── FIRST over concrete symbols (the guards of the compiled parsers) ──
// The plain FIRST above names a token kind or a literal text, and gives up where a Pratt rule's
// prefix operator leads. A compiled parser tests a token against a set in which a token is ONE
// symbol: its literal when its text is one of the grammar's literals, else its kind. A set over
// those symbols can say what a key set cannot — an identifier that is no reserved word — so the
// zero-width tests in front of a candidate fold into it. `first1(e)` is the set of symbols a
// NON-EMPTY match of `e` can begin with (a superset):
//   - a literal is its own symbol (a composed `>` operator begins at the `>` token); a token kind is
//     its kind's symbol plus every literal the lexer gives that kind (an interpolated template
//     kind also begins with its head);
//   - a prefix-operator item (`prefix $`) is each prefix operator of the precedence table;
//   - a `not` over a body that reads exactly one token removes that body's symbols from what the
//     items after it begin with, except the words it refuses only in some contexts (its `when`
//     items: whether those are refused is the context's, known only at run time);
//     `not(not(X))` keeps only X's FIRST; every other zero-width test keeps everything.
// Which kinds may carry a literal is the lexer plan's (`kindsOf`, a superset; none: no token does),
// handed in as data: this analysis knows the grammar, not the lexer (which is why the interpreter's
// dispatch reads the key sets above). A symbol is spelled as a key is.
// A SLASH is one token read in several forms (slashFormsOf: the regex token, `/`, `/=`): the parser
// re-lexes it in the form its reader demands, so a match that begins with one form begins at a slash
// in any form, and a symbol set holds every slash form or none (closeSlash, at each leaf).
export type ConcreteLex = { kindsOf: (lit: string) => readonly string[]; gtComps: readonly string[]; slash: SlashForms | null };
export function concreteFirst(grammar: Grammar, a: ReturnType<typeof analyzeGrammar>, lex: ConcreteLex) {
  const literals = new Set<string>();   // (a lookahead's too)
  const collect = (e: RuleExpr): void => {
    if (e.type === 'literal') literals.add(e.value);
    else if (e.type === 'sep') { literals.add(e.delimiter); collect(e.element); }
    else if (e.type === 'seq' || e.type === 'alt') e.items.forEach(collect);
    else if (e.type === 'quantifier' || e.type === 'group' || e.type === 'not') collect(e.body);
  };
  grammar.rules.forEach((r) => collect(r.body));
  literalsOf(grammar).forEach((l) => literals.add(l));
  const litSym = (v: string): string => (lex.gtComps.includes(v) ? v[0]! : v);
  const ofKind = new Map<string, string[]>();
  for (const l of literals) for (const k of lex.kindsOf(l)) (ofKind.get(k) ?? ofKind.set(k, []).get(k)!).push(l);
  const close = (syms: string[]): string[] => closeSlash(syms, lex.slash, (n) => KIND + n, (l) => l);
  const kindSyms = (k: string): string[] => close([KIND + k, ...(ofKind.get(k) ?? []), ...(a.templateTokenNames.has(k) ? [KIND + '$templateHead'] : [])]);
  const litSyms = (v: string): string[] => close([litSym(v)]);
  // The one token a `not` body tests, as symbols (null: the body reads more, or not exactly one).
  const oneToken = (e: RuleExpr): string[] | null => {
    switch (e.type) {
      case 'literal': return lex.gtComps.includes(e.value) ? null : litSyms(e.value);
      case 'ref': return a.tokenNames.has(e.name) ? kindSyms(e.name) : null;
      case 'group': return e.ctx !== undefined || e.when !== undefined ? null : oneToken(e.body);
      case 'seq': return e.items.length === 1 ? oneToken(e.items[0]!) : null;
      case 'alt': { const out: string[] = []; for (const it of e.items) { const m = oneToken(it); if (m === null) return null; out.push(...m); } return out; }
      default: return null;
    }
  };
  type F = { syms: Set<string>; empty: boolean };
  const ruleF = new Map<string, F>(grammar.rules.map((r) => [r.name, { syms: new Set(), empty: false }]));
  // What a zero-width test before an item lets the item's first token be (null: anything).
  type Keep = (sym: string) => boolean;
  const keepOf = (e: RuleExpr): Keep | null => {
    if (e.type !== 'not') return null;
    if (e.body.type === 'not') { const f = first(e.body.body); return f.empty ? null : (s) => f.syms.has(s); }
    const m = oneToken(notStaticBody(e.body));   // a word it refuses only in some contexts may begin the item
    if (m === null) return null;
    const out = new Set(m);
    return (s) => !out.has(s);
  };
  const ZERO = new Set<RuleExpr['type']>([...ZERO_WIDTH_MARKERS, 'op', 'postfix']);
  function seqF(items: readonly RuleExpr[]): F {
    const syms = new Set<string>();
    const keeps: Keep[] = [];
    for (const it of items) {
      if (ZERO.has(it.type)) { const k = keepOf(it); if (k) keeps.push(k); continue; }
      const f = first(it);
      for (const s of f.syms) if (keeps.every((k) => k(s))) syms.add(s);
      if (!f.empty) return { syms, empty: false };
    }
    return { syms, empty: true };
  }
  function first(e: RuleExpr): F {
    switch (e.type) {
      case 'literal': return { syms: new Set(litSyms(e.value)), empty: false };
      case 'ref': return a.tokenNames.has(e.name) ? { syms: new Set(kindSyms(e.name)), empty: false } : ruleF.get(e.name)!;
      case 'seq': return seqF(e.items);
      case 'alt': { const fs = e.items.map(first); return { syms: new Set(fs.flatMap((f) => [...f.syms])), empty: fs.some((f) => f.empty) }; }
      case 'quantifier': { const f = first(e.body); return { syms: f.syms, empty: e.kind === '+' ? f.empty : true }; }
      case 'group': return first(e.body);
      case 'sep': { const f = first(e.element); return { syms: f.empty ? new Set([...f.syms, ...litSyms(e.delimiter)]) : f.syms, empty: true }; }   // (as exprFirst)
      case 'prefix': return { syms: new Set([...a.grammarLadder.prefixOps.keys()].map(litSym)), empty: false };   // a marker: the grammar ladder's

      default: return seqF([e]);   // a zero-width test alone
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const r of grammar.rules) {
      const f = first(r.body), old = ruleF.get(r.name)!;
      const syms = new Set([...old.syms, ...f.syms]);
      if (syms.size !== old.syms.size || f.empty !== old.empty) { ruleF.set(r.name, { syms, empty: old.empty || f.empty }); changed = true; }
    }
  }
  return {
    /** The symbols a non-empty match of `e` can begin with. */
    first1: (e: RuleExpr): Set<string> => first(e).syms,
    /** The grammar's literal texts (rules and operators). */
    literals: [...literals],
  };
}

/** The engine's whitespace (ECMAScript WhiteSpace and LineTerminator: JavaScript's `\s`), as unit ranges. */
export const ENGINE_WHITESPACE: [number, number][] = [[9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a],
  [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
/**
 * The whitespace of a tag: the engine's whitespace minus every unit that can begin one of the
 * region's tag tokens or its tag-name token (a tag's own tokens decide by their patterns: HTML's
 * attribute name and unquoted value take a no-break space, so it is no blank there; WHATWG's tag
 * states know tab, LF, FF, CR and space only). Null when it is the engine's whitespace (no tag
 * token can begin with one: JSX), and every lexer then skips the engine's in a tag as in code.
 */
export function tagBlankOf(grammar: Pick<Grammar, 'tokens'>, region: Pick<ElementRegion, 'entry' | 'tagTokens' | 'tagName'>): [number, number][] | null {
  const names = [...(region.tagTokens ?? []).map((t) => (typeof t === 'string' ? t : t.token)), ...(region.entry === 'root' && region.tagName !== undefined ? [region.tagName] : [])];
  let starts: [number, number][] = [];
  for (const n of names) {
    const t = grammar.tokens.find((x) => x.name === n);
    if (!t) throw new Error(`elements: no token named '${n}'`);
    starts = starts.concat(patternFirst(t.pattern));
  }
  const out: [number, number][] = [];
  for (const [lo, hi] of ENGINE_WHITESPACE) {
    let a = lo;
    for (let u = lo; u <= hi + 1; u++) {
      const taken = u <= hi && starts.some(([x, y]) => u >= x && u <= y);
      if (u > hi || taken) { if (u > a) out.push([a, u - 1]); a = u + 1; }
    }
  }
  const same = out.length === ENGINE_WHITESPACE.length && out.every(([a, b], i) => a === ENGINE_WHITESPACE[i]![0] && b === ENGINE_WHITESPACE[i]![1]);
  return same ? null : out;
}

/**
 * Whether a `tagOpen` can stand inside a tag of the region (outside its holes): the literal is
 * reachable from a tag's content (an element arm's items between its `tagOpen` and its `tagClose`
 * or self-close, and a close tag's name), through rules, not through `hole.open … hole.close`.
 * Then a `tagOpen` in a tag is code (type arguments; an element after `=`); otherwise the ordinary
 * scan lexes it.
 */
// Whether a text token (ElementRegion.textTokens) can start inside a run of the text token's
// class: only then a lexer walks the run's units for one (HTML's `<!--` starts outside `[^<]`, so
// it is tried only at a run's start). Read by the interpreter and the portable frame step.
export function textStopInRun(grammar: Pick<Grammar, 'tokens'>, region: Pick<ElementRegion, 'text' | 'textTokens'>): boolean {
  if (region.text === undefined || !region.textTokens?.length) return false;
  const tok = (n: string) => { const t = grammar.tokens.find((x) => x.name === n); if (!t) throw new Error(`elements: no token named '${n}'`); return t; };
  const run = patternFirst(tok(region.text).pattern);
  return region.textTokens.some(({ token }) => patternFirst(tok(token).pattern).some(([x, y]) => run.some(([u, v]) => x <= v && u <= y)));
}

export function tagOpenInTag(grammar: Grammar, region: Pick<ElementRegion, 'tagOpen' | 'tagClose' | 'closeMarker' | 'closeTag' | 'selfClose' | 'hole'>): boolean {
  const lit = region.tagOpen;
  const rules = new Map(grammar.rules.map((r) => [r.name, r.body]));
  const ops = grammar.precs.flatMap((l) => l.operators.map((o) => o.value));
  const lits = new Set<string>(), seen = new Set<string>();
  const walk = (e: RuleExpr): void => {
    switch (e.type) {
      case 'literal': lits.add(e.value); return;
      case 'ref': { const b = rules.get(e.name); if (b && !seen.has(e.name)) { seen.add(e.name); walk(b); } return; }
      case 'seq': {
        let hole = false;
        for (const it of e.items) {
          if (region.hole && it.type === 'literal' && it.value === (hole ? region.hole.close : region.hole.open)) { hole = !hole; continue; }
          if (!hole) walk(it);
        }
        return;
      }
      case 'alt': e.items.forEach(walk); return;
      case 'quantifier': case 'group': case 'not': walk(e.body); return;
      case 'sep': lits.add(e.delimiter); walk(e.element); return;
      case 'op': case 'prefix': case 'postfix': ops.forEach((o) => lits.add(o)); return;
      default: return;
    }
  };
  const closers = new Set([region.selfClose, region.closeTag].filter((x): x is string => x !== undefined));
  const ends = (it: RuleExpr) => (it.type === 'literal' && it.value === region.tagClose) || (it.type === 'ref' && closers.has(it.name));
  const arm = (e: RuleExpr): void => {
    if (e.type === 'seq' && e.items[0]?.type === 'literal' && e.items[0].value === lit && e.items.some(ends)) {
      const k = e.items.findIndex(ends);
      e.items.slice(1, k).forEach(walk);
      const ct = e.items.findIndex((it, i) => i > k && ((it.type === 'ref' && it.name === region.closeTag)
        || (it.type === 'literal' && it.value === lit && e.items[i + 1]?.type === 'literal' && (e.items[i + 1] as { value: string }).value === region.closeMarker)));
      if (ct > 0) e.items.slice(ct + (e.items[ct]!.type === 'ref' ? 1 : 2), e.items.findIndex((it, i) => i > ct && ends(it))).forEach(walk);
    }
    if (e.type === 'seq' || e.type === 'alt') e.items.forEach(arm);
  };
  for (const r of grammar.rules) arm(r.body);
  return [...lits].some((l) => l.startsWith(lit));
}

// JavaScript's \s.
export const JS_WS: TokenPattern = { type: 'charClass', negate: false, items: [
  { type: 'range', from: '\t', to: '\r' }, ...[' ', '\u00a0', '\u1680'].map((value) => ({ type: 'char' as const, value })),
  ...Array.from({ length: 11 }, (_, i) => ({ type: 'char' as const, value: String.fromCharCode(0x2000 + i) })), ...['\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff'].map((value) => ({ type: 'char' as const, value })),
] };
// Code trivia as a pattern: blanks and the grammar's skip tokens (comments).
export const triviaPattern = (tokens: readonly TokenDecl[]): TokenPattern =>
  ({ type: 'repeat', body: { type: 'alt', items: [JS_WS, ...tokens.filter((t) => t.flags.includes('skip')).map((t) => t.pattern)] }, min: 0, greedy: true });
// What a signature begins with after its type-parameter list, in the text, as a regex's source: its bracket and what
// a parameter list can begin with, code trivia before each. A comment is matched whole or not at all, as a lexer
// matches it (the lookahead with its back reference: a regex does not give back what it matched there), else
// `// (a: b)` would begin a signature inside the comment.
export function signatureStart(tokens: readonly TokenDecl[], sig: { open: string; begin: TokenPattern }): string {
  const trivia = (n: number): string => `(?=(?<trivia${n}>${tokenPatternToRegex(triviaPattern(tokens))}))\\k<trivia${n}>`;
  return `${trivia(1)}${tokenPatternToRegex(sig.open)}${trivia(2)}(?:${tokenPatternToRegex(sig.begin)})`;
}
// The units the lexers' guess at a signature reads for its closer (lex-family.ts EL_GUESS_FN): a bound, so that a
// text of n such heads costs O(n).
export const SIGNATURE_LOOK = 256;
// What can follow a signature's closer where none of its `then` does (`{ <T>(x: T); }`).
export const SIGNATURE_ENDS = ';,}';
// The rules that read a type-parameter list where the region has a signature (ElementRegion.typeParameters):
// every arm is `tagOpen … tagClose` and no element arm (it references neither the close-tag nor the
// self-close token). The lexer opens an element at such a list's tagOpen where an operand may start and no
// `head` begins it; the list's reader demands code there (interpreter.ts recode, trail.algo.ts recode).
export function typeParameterLists(grammar: Pick<Grammar, 'rules' | 'elements'>): string[] {
  const el = grammar.elements;
  if (!el?.typeParameters?.signature) return [];
  const isLit = (e: RuleExpr | undefined, v: string): boolean => e?.type === 'literal' && e.value === v;
  const closers = [el.closeTag, el.selfClose];
  const list = (e: RuleExpr): boolean => e.type === 'seq' && isLit(e.items[0], el.tagOpen) && isLit(e.items[e.items.length - 1], el.tagClose)
    && !e.items.some((it) => it.type === 'ref' && closers.includes(it.name));
  const found = grammar.rules.filter((r) => (r.body.type === 'alt' ? r.body.items : [r.body]).every(list)).map((r) => r.name);
  if (found.length === 0) throw new Error(`elements.typeParameters.signature: no rule reads a type-parameter list (${el.tagOpen} … ${el.tagClose})`);
  return found;
}

/**
 * Whether a grammar uses its element region's `tagOpen` ONLY to open tags (docs/REGIONS.md,
 * "Entry from code"). Then a `tagOpen` in code can only begin an element, and the lexer enters
 * the region at every code position; otherwise (JS / TS: `<` is a comparison and opens type
 * arguments) only where an operand may start. True when all of these hold:
 *   - every occurrence of the `tagOpen` literal in a rule is the FIRST item of a sequence that
 *     also references the region's `closeTag` or `selfClose` token (an element arm);
 *   - no operator table lists it, and no `sep` uses it as its delimiter;
 *   - no other literal, operator or scanned token can begin with it (`<=`, `<<`, a token whose
 *     pattern starts with `<`): the entry test runs before the ordinary scan, so such a token
 *     could never be lexed at a code position. The region's own tokens are not scanned in code.
 * A pure function of the grammar; the lexer reads it once (lexSpecOf).
 */
export function tagOpenOnlyOpensTags(grammar: Grammar, region: CodeElementRegion): boolean {
  const lit = region.tagOpen;
  if (grammar.precs.some((l) => l.operators.some((o) => o.value.startsWith(lit)))) return false;
  const closers = new Set([region.closeTag, region.selfClose]);
  const refsCloser = (e: RuleExpr): boolean => {
    switch (e.type) {
      case 'ref': return closers.has(e.name);
      case 'seq': case 'alt': return e.items.some(refsCloser);
      case 'quantifier': case 'group': return refsCloser(e.body);
      case 'sep': return refsCloser(e.element);
      default: return false;
    }
  };
  let ok = true;
  const walk = (e: RuleExpr, elementHead: boolean): void => {
    switch (e.type) {
      case 'literal': if (e.value.startsWith(lit) && !(elementHead && e.value === lit)) ok = false; return;
      case 'seq': { const arm = refsCloser(e); e.items.forEach((it, i) => walk(it, i === 0 && arm)); return; }
      case 'alt': for (const it of e.items) walk(it, false); return;
      case 'quantifier': case 'group': case 'not': walk(e.body, false); return;
      case 'sep': if (e.delimiter.startsWith(lit)) ok = false; walk(e.element, false); return;
      default: return;
    }
  };
  for (const r of grammar.rules) walk(r.body, false);
  if (!ok) return false;
  const own = new Set([region.text, region.closeTag, region.selfClose, ...region.tagTokens ?? [], ...(region.rawText ?? []).map((r) => r.token)]);
  const cc = lit.charCodeAt(0);
  for (const t of grammar.tokens) {
    if (own.has(t.name)) continue;
    const f = tokenPatternFirstCharSet(t);
    if (f === null || (cc < 128 ? f.ascii.has(cc) : f.nonAscii)) return false;
  }
  return true;
}

/** One derived directive literal and the literal sequences that must follow it (docs/REGIONS.md,
 *  "Directives"): each sequence ends with the head's `(` or the body's `hole.open`. */
export type DirectiveEntry = { lit: string; nexts: string[][] };
export type Directives = {
  openers: DirectiveEntry[];        // begin a children item: `@if` + `(`
  continuations: DirectiveEntry[];  // follow a directive body: `@else` + `{` / `if (`
  blocks: string[];                 // a children item `lit … hole.close` whose lit ends with hole.open: a code hole
  refused: { arm: string; reason: string }[];  // arms the lexer cannot find in text, with why
};

/**
 * The directives of a text-children element region, DERIVED from the grammar (docs/REGIONS.md,
 * "Directives"). The children items are the items repeated between an element arm's `tagClose`
 * and its `closeTag`, and the items of every directive body. An OPENER is a literal that begins a
 * children item, other than `tagOpen` and `hole.open`, with the literal sequences that must follow
 * it up to its head's `(` or its body's `hole.open`; the head is that parenthesised group, and the
 * BODY (a rule whose arms are `hole.open … hole.close`) must follow it. A CONTINUATION is a
 * literal that begins the item right after a body, with its own sequences. An arm the lexer could
 * not delimit (an expression or a token before the body, a body that does not follow the head)
 * is REFUSED by name, with the reason. Null for a region without `text` (code children lex a
 * directive as code).
 */
export function directivesOf(grammar: Grammar, region: CodeElementRegion): Directives | null {
  if (region.text === undefined) return null;
  const rules = new Map(grammar.rules.map((r) => [r.name, r]));
  const out: Directives = { openers: [], continuations: [], blocks: [], refused: [] };
  const show = (e: RuleExpr): string => {
    switch (e.type) {
      case 'literal': return JSON.stringify(e.value);
      case 'ref': return e.name;
      case 'seq': return e.items.map(show).join(' ');
      case 'alt': return `(${e.items.map(show).join(' | ')})`;
      case 'quantifier': return `${show(e.body)}${e.kind}`;
      case 'group': return show(e.body);
      default: return e.type;
    }
  };
  const seqOf = (e: RuleExpr): RuleExpr[] => (e.type === 'seq' ? e.items : e.type === 'group' ? seqOf(e.body) : [e]);
  const altsOf = (e: RuleExpr): RuleExpr[][] => (e.type === 'alt' ? e.items.flatMap(altsOf) : e.type === 'group' ? altsOf(e.body) : [seqOf(e)]);
  const isLit = (e: RuleExpr | undefined, v: string) => e?.type === 'literal' && e.value === v;
  // a body: a rule whose every arm is `hole.open … hole.close`
  const isBody = (e: RuleExpr | undefined): boolean => {
    if (e?.type !== 'ref') return false;
    const r = rules.get(e.name);
    return !!r && altsOf(r.body).every((a) => isLit(a[0], region.hole.open) && isLit(a[a.length - 1], region.hole.close));
  };
  class Refuse extends Error {}
  type Lead = { lits: string[]; items: RuleExpr[]; at: number };
  // the literal sequences from items[i] up to a `(` or a body, each with the items it ended in
  const leads = (items: RuleExpr[], i: number, seen: Set<string>): Lead[] => {
    const it = items[i];
    if (it === undefined) throw new Refuse('nothing follows it: no head and no body');
    const rest = items.slice(i + 1);
    switch (it.type) {
      case 'literal':
        if (it.value === '(' || it.value === region.hole.open) return [{ lits: [it.value], items, at: i }];
        return leads(items, i + 1, seen).map((l) => ({ ...l, lits: [it.value, ...l.lits] }));
      case 'ref': {
        if (isBody(it)) return [{ lits: [region.hole.open], items, at: i }];
        const r = rules.get(it.name);
        if (!r || seen.has(it.name)) throw new Refuse(`\`${it.name}\` stands between it and its body: the body's \`${region.hole.open}\` cannot be told from one inside it`);
        const s = new Set(seen).add(it.name);
        return altsOf(r.body).flatMap((a) => leads([...a, ...rest], 0, s));
      }
      case 'quantifier':
        if (it.kind !== '?') throw new Refuse(`\`${show(it)}\` stands between it and its body`);
        return [...leads([...seqOf(it.body), ...rest], 0, seen), ...leads(items, i + 1, seen)];
      case 'alt': return it.items.flatMap((a) => leads([...seqOf(a), ...rest], 0, seen));
      case 'group': return leads([...seqOf(it.body), ...rest], 0, seen);
      default: throw new Refuse(`\`${show(it)}\` stands between it and its body`);
    }
  };
  // the arms an item list can begin with, rule references and groups at its head expanded
  const arms = (items: RuleExpr[], seen: Set<string> = new Set()): RuleExpr[][] => {
    const [head, ...rest] = items;
    if (head === undefined) return [];
    if (head.type === 'ref') {
      const r = rules.get(head.name);
      if (!r || seen.has(head.name)) return r ? [] : [items];
      const s = new Set(seen).add(head.name);
      return altsOf(r.body).flatMap((a) => arms([...a, ...rest], s));
    }
    if (head.type === 'quantifier') return [...arms([...seqOf(head.body), ...rest], seen), ...(head.kind === '+' ? [] : arms(rest, seen))];
    if (head.type === 'alt' || head.type === 'group') return altsOf(head).flatMap((a) => arms([...a, ...rest], seen));
    return [items];
  };
  const done = new Set<string>();
  const bodies = new Set<string>();
  // a directive arm: items[0] is its literal; derive its sequences, check its head and body, and
  // take the arms of the item right after the body as continuations
  const directive = (items: RuleExpr[], name: string, into: DirectiveEntry[]): void => {
    const lit = (items[0] as { value: string }).value;
    const key = `${into === out.openers ? 'o' : 'c'} ${show({ type: 'seq', items })}`;
    if (done.has(key)) return;
    done.add(key);
    let ls: Lead[];
    const after: RuleExpr[][] = [];
    try {
      ls = leads(items, 1, new Set());
      for (const l of ls) {
        let body = l.at;
        if (l.lits[l.lits.length - 1] === '(') {
          let depth = 0, j = l.at;
          for (; j < l.items.length; j++) {
            if (isLit(l.items[j], '(')) depth++;
            else if (isLit(l.items[j], ')') && --depth === 0) break;
          }
          if (j >= l.items.length || !isBody(l.items[j + 1])) throw new Refuse('its head `( … )` is not followed by a body');
          body = j + 1;
        } else if (!isBody(l.items[body])) throw new Refuse(`its \`${region.hole.open}\` opens no body (a rule whose arms are \`${region.hole.open} … ${region.hole.close}\`)`);
        bodies.add((l.items[body] as { name: string }).name);
        after.push(...arms(l.items.slice(body + 1)));
      }
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      out.refused.push({ arm: `${name}: ${show({ type: 'seq', items })}`, reason: e.message });
      return;
    }
    let ent = into.find((d) => d.lit === lit);
    if (!ent) into.push(ent = { lit, nexts: [] });
    for (const l of ls) if (!ent.nexts.some((x) => x.join(' ') === l.lits.join(' '))) ent.nexts.push(l.lits);
    for (const a of after) if (a[0]?.type === 'literal') directive(a, name, out.continuations);
  };
  const item = (e: RuleExpr, name: string) => {
    for (const a of arms([e])) {
      const h = a[0];
      if (h?.type !== 'literal' || h.value === region.tagOpen || h.value === region.hole.open) continue;
      if (h.value.endsWith(region.hole.open)) {
        if (!isLit(a[a.length - 1], region.hole.close)) out.refused.push({ arm: `${name}: ${show({ type: 'seq', items: a })}`, reason: `its literal ends with \`${region.hole.open}\` but the item does not end with \`${region.hole.close}\`` });
        else if (!out.blocks.includes(h.value)) out.blocks.push(h.value);
        continue;
      }
      directive(a, name, out.openers);
    }
  };
  // the children items: repeated between an element arm's tagClose and its closeTag
  const walk = (e: RuleExpr, name: string): void => {
    if (e.type === 'seq') {
      const k = e.items.findIndex((x) => x.type === 'ref' && x.name === region.closeTag);
      for (let i = 0; i < k; i++) if (isLit(e.items[i], region.tagClose)) for (let j = i + 1; j < k; j++) { const q = e.items[j]; if (q.type === 'quantifier') item(q.body, name); }
    }
    if (e.type === 'seq' || e.type === 'alt') e.items.forEach((x) => walk(x, name));
    else if (e.type === 'quantifier' || e.type === 'group') walk(e.body, name);
  };
  for (const r of grammar.rules) walk(r.body, r.name);
  // ... and the items of every directive body
  for (let seen = 0; seen < bodies.size;) {
    const name = [...bodies][seen++];
    for (const a of altsOf(rules.get(name)!.body)) for (const q of a) if (q.type === 'quantifier') item(q.body, name);
  }
  return out;
}

/** The syntax error at a slash two candidates of one longest match read in two forms (interpreter.ts settle; trail.algo.ts settle). */
export const SLASH_CONFLICT = 'the slash is read both as division and as a regular expression';

// ── The place of an error ──
// The first token that no attempt of the parse could take: the interpreter's `place`, and what the generated parsers of a grammar name
// where this is true (parser-ir.ts ParserIR.guards). Elsewhere an error still names where the parse stopped: the generated parsers do not
// find the place yet in a grammar with slash forms or markup, with an operator of two parts whose first operand may take its second part
// (`? :`, the mixfix re-bind), or with a `not()` that is reached inside another one's body
// (`not(not(x))`, which asks for an x, is none in itself).
export function exactPlace(grammar: Pick<Grammar, 'tokens' | 'rules' | 'precs' | 'elements' | 'markup'>): boolean {
  if (slashFormsOf(grammar) !== null || grammar.elements || grammar.markup) return false;
  const rules = new Map(grammar.rules.map((r) => [r.name, r.body])), seen = new Set<string>();
  const bare = (e: RuleExpr): RuleExpr => (e.type === 'seq' && e.items.length === 1 ? bare(e.items[0]!) : e);
  const self = (e: RuleExpr | undefined, name: string): boolean => e?.type === 'ref' ? e.name === name : e?.type === 'group' && self(e.body, name);
  const twoParts = (e: RuleExpr, name: string): boolean => {
    if (e.type === 'alt') return e.items.some((x) => twoParts(x, name));
    if (e.type !== 'seq') return false;
    const [a, b, c, d, more] = e.items.filter((x) => !isZeroWidthMarker(x.type) && x.type !== 'not' && !(x.type === 'group' && x.body.type === 'seq' && x.body.items.length === 0));
    return self(a, name) && b?.type === 'literal' && self(c, name) && d?.type === 'literal' && more !== undefined;
  };
  // (hidden: in the body of a `not()`)
  const plain = (e: RuleExpr, hidden: boolean): boolean => {
    if (e.type === 'ref') {
      const key = `${hidden} ${e.name}`;
      if (seen.has(key)) return true;
      seen.add(key);
      return (rules.has(e.name) ? plain(rules.get(e.name)!, hidden) : true) && (e.hole === undefined || plain({ type: 'ref', name: e.hole }, hidden));
    }
    if (e.type === 'not') { const b = bare(e.body); return !hidden && (b.type === 'not' ? plain(b.body, false) : plain(b, true)); }
    if (e.type === 'seq' || e.type === 'alt') return e.items.every((x) => plain(x, hidden));
    if (e.type === 'quantifier' || e.type === 'group') return plain(e.body, hidden);
    return e.type !== 'sep' || plain(e.element, hidden);
  };
  return grammar.rules.every((r) => !twoParts(r.body, r.name) && plain(r.body, false));
}

// ── Slash forms (parser-directed regex / division) ──
// The regex token (flag `regex`) and the punctuation literals that begin where it begins (`/`,
// `/=`): the two forms the lexer gives the same text in, chosen by its context rule
// (`regexContext`, prevIsValue). The rule is a guess from the token before; the parser knows
// which form it reads (tsc's reScanSlashToken): a reference to the regex token reads a slash
// literal there as the regex, and a slash literal or an operator read where the regex token stands
// reads it as the literal. Every engine re-lexes the token in the form its reader demands. Null:
// no regex token, or none of the grammar's literals (its rules' and its operators', the lexer's
// literal set) begins where it does.
export type SlashForms = { regex: string; lits: readonly string[] };
export function slashFormsOf(grammar: Pick<Grammar, 'tokens' | 'rules' | 'precs' | 'composeGt' | 'composeLt'>): SlashForms | null {
  const rx = grammar.tokens.filter((t) => t.flags.includes('regex'));
  if (rx.length === 0) return null;
  if (rx.length > 1) throw new Error(`slash forms: ${rx.length} regex tokens (${rx.map((t) => t.name).join(', ')}); a grammar has at most one`);
  const first = tokenPatternFirstCharSet(rx[0]);
  if (first === null || first.nonAscii) throw new Error(`slash forms: the regex token ${rx[0].name} must begin with ASCII characters`);
  const lits = literalsOf(grammar).filter((l) => l.length > 0 && !isKeywordLiteral(l) && first.ascii.has(l.charCodeAt(0))).sort();
  return lits.length === 0 ? null : { regex: rx[0].name, lits };
}
/** A slash token read in any of its forms: a set test of one of them must read all of them (the
 *  slash forms' closure, a FIRST-like set's): the symbols `syms` plus every slash form when they hold
 *  one. A symbol is a literal's text or `kind(name)` of a token kind. */
export function closeSlash<T extends string>(syms: Iterable<T>, forms: SlashForms | null, kind: (name: string) => T, lit: (text: string) => T): T[] {
  const out = [...syms];
  if (forms === null) return out;
  const all = [kind(forms.regex), ...forms.lits.map(lit)];
  return out.some((s) => all.includes(s)) ? [...new Set([...out, ...all])] : out;
}
