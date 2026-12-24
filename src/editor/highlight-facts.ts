// The highlighter generators' shared FACTS about a grammar: what a highlighter must know about the
// language, read from the Grammar, independent of how any one highlighter spells it.
//
// `highlightFacts(grammar)` is the one entry: each fact is computed on its first read and then kept
// on the grammar object (a WeakMap), so every generator that reads it on the same grammar (TextMate
// today; Monarch and tree-sitter's highlights to follow) gets the one computed answer instead of
// re-deriving it. A fact is a pure function of the grammar: nothing here may mutate the grammar or a
// fact a caller holds.
//
// The detectors below moved here from src/editor/gen-textmate.ts unchanged (bbcaf41). Some still return
// Oniguruma regex source rather than the neutral fact (noted at each); separating the fact from its
// spelling is owed, construct by construct, together with the readers that would spell it otherwise.
import type { ContextualScope, Grammar, RuleExpr, TokenDecl } from '../grammar/types.ts';
import { placeBody } from '../grammar/grammar-names.ts';
import { collectLiterals, escapeRegex, goalFreeView, isKeywordLiteral, isZeroWidthMarker } from '../grammar/grammar-utils.ts';
import { analyzeGrammar, findEntryRule, kindKey, kindOfKey, ledConnector, type OpInfo } from '../grammar/grammar-analysis.ts';
import { expandArms } from './region-view.ts';   // small bodies only: getTypeParamElementKeywords, prefixPairKeywords
import { armGraph, armOrderKey, compareArmOrder, findWindows, foldArmsFrom, hasWindow, inArmOrder, reachable, reachesThrough, sortInArmOrder, type ArmGraph } from './arm-graph.ts';
import { compileTokenizer, lexSpecOf } from '../interpreter/lexer.ts';
import { isWordOperator, tokenRole, UNCLASSIFIED_ROLE } from './highlight-roles.ts';
import { continuesAt, info as patternInfo, type CSet } from '../grammar/lex-match-plan.ts';
import { tokenPatternBlockDelimiterSources, tokenPatternBlockDelimiters, tokenPatternEqualsPattern, tokenPatternIsNever, tokenPatternLeadingSource, tokenPatternLiteralPrefix, tokenPatternNodeContainsLiteral, tokenPatternPrefixBeforeTrailingLookahead, tokenPatternQuoteDelimAndEscape, tokenPatternSource, tokenPatternStringDelimiters, tokenPatternTrailingCharClass } from '../grammar/token-pattern.ts';

export interface ContextualPattern {
  keyword: string;
  identScope: string;
}

/**
 * Infer the identifier-scope that follows a keyword in definition patterns.
 * Driven entirely by `scopeOverrides` from the DSL `scopes` section:
 *   storage.type.function*  → entity.name.function
 *   storage.type.X (other)  → entity.name.type
 */
export function getScope(overrides: Map<string, string[]>, key: string): string | undefined {
  return overrides.get(key)?.[0];
}

/** A word that lists bases (`extends`): one of its scopes ends in `.extends`. */
const listsBases = (scopes: readonly string[] | undefined): boolean => !!scopes?.some(s => /(^|\.)extends$/.test(s));
/** A word that modifies what stands behind it (`static`, `readonly`): `storage.modifier`, but for one that lists bases, which VS Code names the same. */
export function isModifier(overrides: Map<string, string[]>, word: string): boolean {
  const scopes = overrides.get(word);
  return isKeywordLiteral(word) && !!scopes?.some(s => s.startsWith('storage.modifier')) && !listsBases(scopes);
}

// TextMate-convention remaps from a `storage.type.<kind>` declaration keyword to
// the leaf of the `entity.name.type.<leaf>` it introduces. Most kinds keep their
// own name (`class`→`class`, `interface`→`interface`, `enum`→`enum`); two follow
// the established convention of a different leaf: a `type` alias name is
// `.type.alias`, and a `namespace`/`module` name is `.type.module`. Driven by the
// scope subtype, not by any specific keyword — a grammar gets the finer name for
// free by scoping its declaration keyword `storage.type.<kind>`.
export const TYPE_NAME_LEAF: Record<string, string> = { type: 'alias', namespace: 'module', module: 'module' };

const INHERITED = 'entity.other.inherited-class';

export function inferIdentScope(keyword: string, scopeOverrides: Map<string, string[]>): string | null {
  const scope = getScope(scopeOverrides, keyword);
  if (!scope) return null;
  // The name behind a word that lists bases (`extends`) is one of them: by the ending of a scope, no word is asked for.
  if (listsBases(scopeOverrides.get(keyword))) return INHERITED;
  if (scope.startsWith('storage.type.function')) return 'entity.name.function';
  if (scope.startsWith('storage.type.') && scope !== 'storage.type') {
    // Refine to `entity.name.type.<kind>` so themes keying on the full path color
    // the declared name like the official grammar (class → entity.name.type.class).
    const kind = scope.slice('storage.type.'.length).split('.')[0];
    const leaf = TYPE_NAME_LEAF[kind] ?? kind;
    return leaf ? `entity.name.type.${leaf}` : 'entity.name.type';
  }
  return null;
}

/** Whether rule `refName` is the identifier token, or begins (through rule references at its head)
 *  with it: so a `keyword Ident` pattern is still detected when the identifier is reached through a
 *  rule reference (e.g. `extends ClassHeritage`, whose base alternative is `Ident`). */
export function startsWithIdent(grammar: Grammar, refName: string, identTokenName: string): boolean {
  return refName === identTokenName || ruleBeginsWith(grammar, refName, (h) => h.type === 'ref' && h.name === identTokenName);
}

export function findContextualPatterns(
  grammar: Grammar,
  expr: RuleExpr,
  tokenNames: Set<string>,
  identTokenName: string | null,
): ContextualPattern[] {
  const { scopeOverrides } = grammar;
  const patterns: ContextualPattern[] = [];

  function walkSeq(items: RuleExpr[]) {
    for (let i = 0; i < items.length - 1; i++) {
      const a = items[i];
      const b = items[i + 1];
      if (a.type !== 'literal' || !isKeywordLiteral(a.value) || b.type !== 'ref') continue;
      const scope = inferIdentScope(a.value, scopeOverrides);
      if (!scope) continue;
      // Direct identifier-token adjacency, or the identifier reached through a
      // rule-ref whose base alternative starts with the identifier token.
      const adjacent =
        tokenNames.has(b.name) ||
        (identTokenName !== null && startsWithIdent(grammar, b.name, identTokenName));
      if (adjacent) patterns.push({ keyword: a.value, identScope: scope });
    }
  }

  function walk(node: RuleExpr) {
    if (node.type === 'seq') walkSeq(node.items);
    if (node.type === 'seq' || node.type === 'alt') node.items.forEach(walk);
    if (node.type === 'quantifier' || node.type === 'group') walk(node.body);
    if (node.type === 'sep') walk(node.element);
  }

  walk(expr);
  return patterns;
}

// ── Type annotation detection ──

/**
 * Check if any rule contains a `':' @type-ref` sequence,
 * meaning the language uses `:` for type annotations.
 */
export function hasColonTypeAnnotation(grammar: Grammar, typeRuleNames: Set<string>): boolean {
  function walk(expr: RuleExpr): boolean {
    if (expr.type === 'seq') {
      for (let i = 0; i < expr.items.length - 1; i++) {
        if (expr.items[i].type === 'literal' && (expr.items[i] as { value: string }).value === ':' &&
            expr.items[i + 1].type === 'ref' && typeRuleNames.has((expr.items[i + 1] as { name: string }).name)) {
          return true;
        }
      }
    }
    if (expr.type === 'alt' || expr.type === 'seq') return expr.items.some(walk);
    if (expr.type === 'quantifier' || expr.type === 'group') return walk(expr.body);
    if (expr.type === 'sep') return walk(expr.element);
    return false;
  }
  return grammar.rules.some(r => walk(r.body));
}

/** The closing bracket of an opening one. */
const PAIR: Record<string, string> = { '{': '}', '[': ']', '(': ')' };

/**
 * Derive the CLOSE brackets that terminate a destructuring BINDING PATTERN
 * (`{ a } : T`, `[ a ] : T`), data-driven from the grammar.
 *
 * A binding-pattern rule is one whose every alternative is a bracket-delimited
 * sequence (`OPEN … CLOSE`) AND which is referenced as a direct alternative
 * standing in for the identifier — i.e. it appears in an `alt(…)` whose items also
 * reach the grammar's identifier token (the `alt([Ident,…], BindingPattern)` shape
 * every binding/param uses). That co-reference is what distinguishes a binding
 * pattern from a same-bracketed block / object-type body, which never substitutes
 * for a name. The brackets themselves are read off the rule, not hardcoded: a
 * grammar whose patterns are delimited by other paired brackets yields those, and a
 * grammar with no destructuring binding yields the empty set (so the dependent rule
 * is omitted entirely). `:`/`?` stay literal here, matching the rest of this
 * generator's type-annotation derivations (`#param-type-annotation`, etc.).
 */
export function deriveBindingCloseBrackets(grammar: Grammar, identName: string | undefined): string[] {
  const directRef = (expr: RuleExpr | undefined, name: string): boolean => {
    if (!expr) return false;
    if (expr.type === 'ref') return expr.name === name;
    if (expr.type === 'seq' || expr.type === 'alt') return expr.items.some(i => directRef(i, name));
    if (expr.type === 'quantifier' || expr.type === 'group' || expr.type === 'sameLine') {
      return directRef((expr as { body?: RuleExpr }).body, name);
    }
    if (expr.type === 'sep') return directRef((expr as { element: RuleExpr }).element, name);
    return false;
  };
  // Rule names that appear in an `alt` whose siblings reach the identifier token —
  // candidates for "stands in for a binding name".
  const nameSubstitutes = new Set<string>();
  const scan = (expr: RuleExpr | undefined): void => {
    if (!expr) return;
    if (expr.type === 'alt' && identName && expr.items.some(i => directRef(i, identName))) {
      for (const it of expr.items) if (it.type === 'ref') nameSubstitutes.add(it.name);
    }
    if (expr.type === 'seq' || expr.type === 'alt') for (const i of expr.items) scan(i);
    if (expr.type === 'quantifier' || expr.type === 'group' || expr.type === 'sameLine') {
      scan((expr as { body?: RuleExpr }).body);
    }
    if (expr.type === 'sep') scan((expr as { element: RuleExpr }).element);
  };
  for (const r of grammar.rules) scan(r.body);

  const closes = new Set<string>();
  for (const r of grammar.rules) {
    if (!nameSubstitutes.has(r.name)) continue;
    const alts = r.body.type === 'alt' ? r.body.items : [r.body];
    const allBracketed = alts.length > 0 && alts.every(a => {
      if (a.type !== 'seq' || a.items.length < 2) return false;
      const f = a.items[0], l = a.items[a.items.length - 1];
      return f.type === 'literal' && l.type === 'literal' &&
        PAIR[(f as { value: string }).value] === (l as { value: string }).value;
    });
    if (!allBracketed) continue;
    for (const a of alts as { items: RuleExpr[] }[]) {
      const l = a.items[a.items.length - 1];
      if (l.type === 'literal') closes.add((l as { value: string }).value);
    }
  }
  return [...closes];
}

/**
 * Derive the CLOSE bracket(s) of a COMPUTED MEMBER KEY (`[ expr ] : T`), data-driven
 * from the grammar. A member's `: Type` annotation only opens a type region when the
 * key is a plain identifier (`#member-type-annotation`'s ident-anchored begin); a
 * computed key ends in a non-identifier bracket (`['x']: T`, `[Symbol.iterator]: T`),
 * so its `:` would otherwise fall through to bare punctuation and the type name be
 * scoped as a value — the same gap `#param-bind-type-annotation` closes for binding
 * patterns. This finds the bracket that wraps a computed key: a member-NAME rule
 * (one whose `ref` stands immediately before a member `(':' Type)` annotation) that
 * has a `[ OPEN … CLOSE ]` alternative; the CLOSE is read off the rule, not hardcoded.
 */
export function deriveComputedMemberCloseBrackets(grammar: Grammar, typeRuleNames: Set<string>): string[] {
  const memberNameRules = annotatedNameRules(grammar, typeRuleNames);

  // Does a rule-expr (transitively, within this alternative) reference a non-type
  // rule — i.e. wrap an EXPRESSION? A computed property KEY brackets an expression
  // (`[ Expr ]`); a TUPLE type brackets types (`[ Type, … ]`). Requiring an
  // expression ref inside the bracket pair keeps this to genuine computed keys.
  const wrapsExpr = (expr: RuleExpr | undefined): boolean => {
    if (!expr) return false;
    if (expr.type === 'ref') return !typeRuleNames.has(expr.name);
    if (expr.type === 'seq' || expr.type === 'alt') return expr.items.some(wrapsExpr);
    if (expr.type === 'quantifier' || expr.type === 'group' || expr.type === 'sameLine') {
      return wrapsExpr((expr as { body?: RuleExpr }).body);
    }
    if (expr.type === 'sep') return wrapsExpr((expr as { element: RuleExpr }).element);
    return false;
  };

  const closes = new Set<string>();
  for (const r of grammar.rules) {
    if (!memberNameRules.has(r.name)) continue;
    const alts = r.body.type === 'alt' ? r.body.items : [r.body];
    for (const a of alts) {
      if (a.type !== 'seq' || a.items.length < 2) continue;
      const f = a.items[0], l = a.items[a.items.length - 1];
      if (f.type === 'literal' && l.type === 'literal' &&
          PAIR[(f as { value: string }).value] === (l as { value: string }).value &&
          // the bracket must wrap an expression (computed key), not types (a tuple)
          a.items.slice(1, -1).some(wrapsExpr)) {
        closes.add((l as { value: string }).value);
      }
    }
  }
  return [...closes];
}

/** The rules that name a member with a type annotation: `key (?) : Type`. */
function annotatedNameRules(grammar: Grammar, typeRuleNames: Set<string>): Set<string> {
  // Member-NAME rules: a `ref` that, within some sequence, is followed (allowing an
  // intervening optional `?`/group) by a literal `:` then a type-rule ref — the
  // `key (?) : Type` member shape. Those refs name the rules that occupy a key slot.
  const memberNameRules = new Set<string>();
  // The member shape `key (?) (signature | (: Type)? (= Expr)?)`: an alternation one of whose
  // branches leads with a (possibly optional) `: <typeRef>` annotation. Only an alternation
  // counts, so a lone optional annotation (a binding pattern's `{ a }: T`) does not make its ref
  // a member key.
  const isAnnotation = (e: RuleExpr): boolean => {
    if (e.type === 'seq') {
      const [c, t] = e.items;
      return c?.type === 'literal' && (c as { value: string }).value === ':' && t?.type === 'ref' && typeRuleNames.has((t as { name: string }).name)
        || (c !== undefined && isAnnotation(c));
    }
    if (e.type === 'quantifier' || e.type === 'group') return isAnnotation((e as { body: RuleExpr }).body);
    return false;
  };
  const isMemberTail = (e: RuleExpr): boolean => e.type === 'alt' && e.items.some(isAnnotation);
  const scanSeq = (items: RuleExpr[]): void => {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      // A member KEY is never a type-rule ref itself (excludes a TYPE `ref` that
      // happens to sit before a `:` in a type-internal construct — a conditional
      // type `T extends U ? X : Y`, a mapped-type `[K in T]: U`, etc.).
      if (it.type !== 'ref' || typeRuleNames.has(it.name)) continue;
      // look ahead for `… : <typeRef>`, or the member tail above, after this ref (skip an
      // optional `?`/group)
      for (let j = i + 1; j < items.length; j++) {
        const nx = items[j];
        if (nx.type === 'literal' && (nx as { value: string }).value === ':') {
          const after = items[j + 1];
          if (after && after.type === 'ref' && typeRuleNames.has((after as { name: string }).name)) {
            memberNameRules.add((it as { name: string }).name);
          }
          break;
        }
        if (isMemberTail(nx)) { memberNameRules.add((it as { name: string }).name); break; }
        // allow an optional `?` or a small group/quantifier to sit between key and `:`
        if (nx.type === 'literal' && (nx as { value: string }).value === '?') continue;
        if (nx.type === 'quantifier' || nx.type === 'group') continue;
        break;
      }
    }
  };
  const walk = (expr: RuleExpr | undefined): void => {
    if (!expr) return;
    if (expr.type === 'seq') scanSeq(expr.items);
    if (expr.type === 'seq' || expr.type === 'alt') for (const i of expr.items) walk(i);
    if (expr.type === 'quantifier' || expr.type === 'group' || expr.type === 'sameLine') {
      walk((expr as { body?: RuleExpr }).body);
    }
    if (expr.type === 'sep') walk((expr as { element: RuleExpr }).element);
  };
  for (const r of grammar.rules) walk(r.body);
  return memberNameRules;
}

// ── Token lookups (the role tables are in src/editor/highlight-roles.ts) ──

// The grammar's CALLEE token: one scoped as a function name whose pattern is gated on a
// following `(` (e.g. env-spec FUNCTION_NAME, `name(?=\s*\()`). Shared by the two derived
// call-argument regions (the contextualScopes call-args region and the lineComment
// continuation-bracket call variant), which must agree on what a callee looks like.
export function findCalleeToken(grammar: Grammar): TokenDecl | undefined {
  return grammar.tokens.find((t) => {
    const sc = tokenRole(t).scope;
    return (sc.startsWith('variable.function') || sc.startsWith('entity.name.function')) && tokenPatternSource(t).includes('\\(');
  });
}

/**
 * The repository keys of the grammar's COMMENT token entries, in declaration
 * order. A token is a comment iff its emitted scope (the `@scope` override, else
 * the classified scope) starts with `comment.` — the same classification the
 * token-emission pass uses — and its repo key is `tok.name.toLowerCase()`, the
 * same key that pass registers the entry under. Deriving the keys this way (not
 * by hardcoding e.g. `"linecomment"`) lets any region that may legally contain a
 * comment — a multiline type-arg list, a JSX open tag — `#include` the real
 * comment entries the grammar declared, whatever they are named.
 */
export function commentRepoKeys(grammar: Grammar): string[] {
  const keys: string[] = [];
  for (const tok of grammar.tokens) {
    if (tok.flags.includes('regex')) continue;   // @regex tokens aren't comments
    const scope = tokenRole(tok).scope;
    if (scope.startsWith('comment.')) keys.push(tok.name.toLowerCase());
  }
  return keys;
}

/** What each comment token begins with. */
export function commentOpeners(grammar: Grammar): string[] {
  return [...new Set(grammar.tokens.filter(t => t.flags.includes('skip') && tokenRole(t).scope.startsWith('comment'))
    .map(t => tokenPatternBlockDelimiters(t)?.[0] ?? tokenPatternLiteralPrefix(t)).filter((x): x is string => !!x))];
}

/**
 * The full-match regexes of the grammar's BLOCK-comment tokens (a `comment.block…`
 * token whose pattern has a delimited body — `/* … *​/`, `(* … *)`, whatever the
 * grammar declared). Derived, never hardcoded: a token is a block comment iff its
 * classified scope is `comment.block…` AND the token-pattern IR reports a
 * begin/body/end shape — the same `isBlock` test `tokenRole` uses. The
 * token's own `pattern` IS its full match, so it can be embedded directly into a
 * lookahead to "see through" a block comment (a LINE comment can't precede
 * same-line code — it eats to EOL — so only block comments are collected here). `open` matches
 * its opener alone.
 */
export function blockCommentMatchers(grammar: Grammar): { open: string; pattern: string }[] {
  const pats: { open: string; pattern: string }[] = [];
  for (const tok of grammar.tokens) {
    if (tok.flags.includes('regex')) continue;
    const c = tokenRole(tok);
    const scope = c.scope;
    if (scope.startsWith('comment.') && c.isBlock) pats.push({ open: tokenPatternBlockDelimiterSources(tok)?.[0] ?? escapeRegex(tokenPatternBlockDelimiters(tok)![0]), pattern: tokenPatternSource(tok) });
  }
  return pats;
}

// ── Type-keyword detection ──

/**
 * Find keywords that are directly followed by a @type rule ref.
 * E.g., 'extends' Type  →  the identifier after 'extends' is a type name.
 *
 * Excludes the words with a second use, where no type follows: storage-modifier keywords (`readonly x`)
 * and operators of an expression (`k in o`).
 */
export function findTypeKeywordPatterns(
  grammar: Grammar,
  typeRuleNames: Set<string>,
): string[] {
  const keywords: string[] = [];

  // A `ctx` group is transparent here and a zero-width `when` test or `not` lookahead matches
  // nothing: a highlighter renders them unconditionally (api.ts when / ctx / not), so
  // `'extends', when(…), ctx({…}, Type)` and `'keyof', not(…), Type` are `'extends' Type` /
  // `'keyof' Type` to it.
  function isTypeRef(item: RuleExpr): boolean {
    if (item.type === 'ref') return typeRuleNames.has(item.name);
    if (item.type === 'sep') return isTypeRef(item.element);
    if (item.type === 'group' && item.ctx !== undefined && item.when === undefined) return isTypeRef(item.body);
    return false;
  }
  const zeroWidthWhen = (e: RuleExpr): boolean => e.type === 'group' && e.when !== undefined && e.body.type === 'seq' && e.body.items.length === 0;

  function checkSeq(all: RuleExpr[]) {
    const items = all.filter((e) => !zeroWidthWhen(e) && e.type !== 'not');
    for (let i = 0; i < items.length - 1; i++) {
      const a = items[i];
      const b = items[i + 1];
      if (a.type === 'literal' && isKeywordLiteral(a.value) && isTypeRef(b)) {
        if (!keywords.includes(a.value)) {
          keywords.push(a.value);
        }
      }
    }
  }

  function walk(expr: RuleExpr) {
    if (expr.type === 'seq') checkSeq(expr.items);
    if (expr.type === 'alt' || expr.type === 'seq') expr.items.forEach(walk);
    if (expr.type === 'quantifier' || expr.type === 'group') walk(expr.body);
    if (expr.type === 'sep') walk(expr.element);
  }

  for (const rule of grammar.rules) {
    walk(rule.body);
  }

  // A word that elsewhere stands right before an expression (`k in o`, beside `[K in T]`) tells no type.
  const g = armGraph(grammar), expressions = operatorRules(grammar);
  const beforeExpression = new Set(findWindows(g, [isKeywordItem, (e) => e.type === 'ref' && expressions.has(e.name)]).map(([k]) => wordAt(g, k)));
  return keywords.filter(k => !beforeExpression.has(k) && !isModifier(grammar.scopeOverrides, k));
}

// ── Contextual operator keyword detection ──

/**
 * Collect the grammar's reserved words: the words some `not(...)` guard excludes from the
 * identifier token (`[not(alt('class', …)), Ident]` — binding name, shorthand property,
 * expression NUD). A word no guard excludes from it is never reserved by the grammar, i.e. it
 * is a valid identifier somewhere.
 *
 * A lookahead consumes nothing: what it holds says what may FOLLOW its position, not what is
 * matched there. So a guard excludes a word from the identifier only when both hold:
 *   - it rejects the one token `w` whatever comes after it: `w` is the guard's body or an
 *     alternative of it. `not(['type', not(Ident)])` rejects `type` only before a non-name,
 *     and `not(not(w))` requires `w`, so neither excludes `type` / `w`;
 *   - what follows the guard can begin with the identifier token (its FIRST set, read from
 *     grammar-analysis; a continuation that can end the rule counts as reaching it, since the
 *     caller's next item is not looked at). `'export' not('default') '{'` only says which
 *     token follows `export`.
 * Guards nested in a guard's body are conditions of that lookahead, never exclusions at a
 * consumed position, so they are not visited.
 *
 * A guard inside a type rule (`{ type: true }`) excludes the word from types only: TypeScript's
 * `[not(alt('keyof', …)), Ident]` type name leaves `keyof` an identifier in every expression
 * (`let keyof = 1`), so it reserves nothing for this question, which every caller asks of the
 * whole language (may the word stand as an identifier, or is it a keyword wherever it appears).
 *
 * Language-agnostic: reads only the `not` AST nodes and the rules' type flag, never specific words.
 */
export function collectReservedWords(grammar: Grammar): Set<string> {
  const reserved = new Set<string>();
  const identToken = grammar.tokens.find(t => t.identifier);
  if (!identToken) return reserved;
  const ident = identToken.name;
  const { exprFirst, exprNullable } = analyzeGrammar(grammar);
  const rejectedAlone = (e: RuleExpr): void => {
    if (e.type === 'literal') { if (isKeywordLiteral(e.value)) reserved.add(e.value); }
    else if (e.type === 'alt') e.items.forEach(rejectedAlone);
    else if (e.type === 'group') rejectedAlone(e.body);
    else if (e.type === 'seq' && e.items.length === 1) rejectedAlone(e.items[0]);
  };
  // `next`: the items that follow `e` inside its rule, in order.
  function walk(e: RuleExpr, next: RuleExpr[]): void {
    if (e.type === 'seq') e.items.forEach((item, i) => walk(item, [...e.items.slice(i + 1), ...next]));
    else if (e.type === 'alt') e.items.forEach(i => walk(i, next));
    else if (e.type === 'quantifier') walk(e.body, e.kind === '?' ? next : [{ type: 'quantifier', kind: '*', body: e.body }, ...next]);
    else if (e.type === 'group') walk(e.body, next);
    else if (e.type === 'sep') walk(e.element, next);
    else if (e.type === 'not') {
      const rest: RuleExpr = { type: 'seq', items: next };
      const first = exprFirst(rest);
      if (first === null || first.has(kindKey(ident)) || exprNullable(rest)) rejectedAlone(e.body);
    }
  }
  for (const rule of grammar.rules) if (!rule.flags.includes('type')) walk(rule.body, []);
  return reserved;
}

/** The expression rule and the operator rules it begins with: the rules whose reference is an operand. */
function operatorRules(grammar: Grammar): Set<string> {
  if (!grammar.expressionRule) return new Set();
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  return new Set([grammar.expressionRule, ...leftCornerPrattRules(grammar.expressionRule, byName, analyzeGrammar(grammar).prattRules)]);
}

/**
 * Find "contextual operator keywords": operators the grammar does not reserve (collectReservedWords),
 * which are therefore ordinary identifiers elsewhere (`const is = 1`, `keyof()`, `infer.x`). These are
 * keywords only in operator position (`keyof T`, `p is T`, `infer U`, `x satisfies T`): the flat
 * keyword match would mis-scope every identifier use, so the caller scopes them by the operand ahead.
 *
 * Read from the rules: an arm of a type or an expression rule holds the word right before an operand (a
 * type, an expression, or in a type a name: `infer U`). A word that also stands before a name outside
 * those rules is a modifier (`readonly x`), no operator. Reserved operator words (`typeof`, `new`) are
 * not returned: they can never be identifiers, so the flat match is correct.
 */
export function findContextualOperatorKeywords(grammar: Grammar): Set<string> {
  const g = armGraph(grammar), { typeRuleNames, identToken } = highlightFacts(grammar);
  const reserved = collectReservedWords(grammar), expressions = operatorRules(grammar);
  const operators = new Set<string>(), modifiers = new Set<string>();
  const zeroWidth = (e: RuleExpr) => e.type === 'sameLine' || e.type === 'not';
  g.node.forEach((e, k) => {
    if (!isKeywordItem(e) || reserved.has(e.value)) return;
    const rule = grammar.rules[g.ruleIndex[g.root[k]]].name, inType = typeRuleNames.has(rule);
    const before = (ref: (name: string) => boolean) => reachesThrough(g, k, zeroWidth, (x) => x.type === 'ref' && ref(x.name));
    const beforeName = before(n => n === identToken?.name);
    if (!inType && !expressions.has(rule)) { if (beforeName) modifiers.add(e.value); return; }
    if (before(n => typeRuleNames.has(n) || expressions.has(n)) || (inType && beforeName)) operators.add(e.value);
  });
  return new Set([...operators].filter(w => !modifiers.has(w)));
}

/** The words the grammar does not reserve that stand between what a loop binds and the expression it
 *  loops over (`for (const x of xs)`: `of`): a keyword only there, a name elsewhere. */
export function loopConnectorKeywords(grammar: Grammar): Set<string> {
  const { varDeclarationKeywords, reservedWords, lexedByToken } = highlightFacts(grammar);
  return new Set([...varDeclarationKeywords].flatMap(w => bindingFollowWords(grammar, w)).filter(w => !reservedWords.has(w) && !lexedByToken(w)));
}

/**
 * Find "contextual accessibility modifiers": storage.modifier keywords that ALSO
 * double as ordinary identifiers / property names and therefore must only be
 * scoped `storage.modifier` when they actually stand in modifier position
 * (`public x`, `private static y`, `protected [e]`), falling through to the
 * surrounding identifier scoping otherwise (`var public = 1`, `x = private`,
 * `class C { public }`, `[public]: 0`).
 *
 * A storage.modifier keyword is a *pure prefix modifier* — and thus safe to
 * guard this way — when every token that can immediately follow it (its grammar
 * FOLLOW first-set) can also begin a class member / binding name: an identifier,
 * `[` (computed member / array binding), `*` (generator), `#` (private field),
 * `{`/`...` (a binding pattern / rest the shared member-body rules permit), or
 * another such modifier. Modifiers whose FOLLOW also contains a non-member token
 * — `(` / `=>` (`async () =>`), `{` reached as a *block* / `+`/`-` (`static {…}`,
 * `static +readonly [`), `<` (`async <T>()`),
 * or a declaration keyword (`declare function`) — are NOT
 * pure prefixes: their flat unconditional match stays correct, so they are
 * excluded. Language-agnostic: reads only the rule graph and the scope map.
 */
export function findContextualAccessibilityModifiers(grammar: Grammar): Set<string> {
  const reserved = collectReservedWords(grammar);
  const modKws = new Set<string>();
  for (const lit of grammar.scopeOverrides.keys()) if (!reserved.has(lit) && isModifier(grammar.scopeOverrides, lit)) modKws.add(lit);
  if (modKws.size === 0) return modKws;

  const ruleByName = new Map(grammar.rules.map(r => [r.name, r]));
  const byName = new Map(grammar.rules.map(r => [r.name, r.body]));

  // Modifier literals an expression can END with (its last-set), peeking through
  // opt/many/group/alt — used to attribute the NEXT sibling's first-set as FOLLOW.
  const lastModifiers = (e: RuleExpr, out: Set<string>): void => {
    switch (e.type) {
      case 'literal': if (modKws.has(e.value)) out.add(e.value); return;
      case 'seq':   // looks back past nullable items, as FIRST looks past them
        for (let j = e.items.length - 1; j >= 0; j--) { lastModifiers(e.items[j], out); if (!ruleIsNullable(e.items[j], byName)) return; }
        return;
      case 'alt': for (const it of e.items) lastModifiers(it, out); return;
      case 'quantifier': case 'group': lastModifiers(e.body, out); return;
      case 'sep': lastModifiers(e.element, out); return;
    }
  };
  // First-set literals of an expression, resolving rule refs (so `Block` → `{`). A nullable item
  // (a zero-width lookahead, an `opt`, a `many`) is no occurrence of what follows it: FIRST looks
  // past it to the next item (`not(…)` says what may follow, it is not a follower itself).
  const firstOfItems = (items: RuleExpr[], from: number, out: Set<string>, seen: Set<string>): void => {
    for (let j = from; j < items.length; j++) {
      firstLiterals(items[j], out, seen);
      if (!ruleIsNullable(items[j], byName)) return;
    }
  };
  const firstLiterals = (e: RuleExpr, out: Set<string>, seen: Set<string>): void => {
    switch (e.type) {
      case 'literal': out.add(e.value); return;
      case 'ref': {
        if (seen.has(e.name)) return;
        seen.add(e.name);
        const r = ruleByName.get(e.name);
        if (r) firstLiterals(r.body, out, seen);
        return;
      }
      case 'seq': firstOfItems(e.items, 0, out, seen); return;
      case 'alt': for (const it of e.items) firstLiterals(it, out, seen); return;
      case 'quantifier': case 'group': firstLiterals(e.body, out, seen); return;
      case 'sep': firstLiterals(e.element, out, seen); return;
    }
  };

  const followers = new Map<string, Set<string>>();
  for (const m of modKws) followers.set(m, new Set());
  const walk = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      for (let i = 0; i < e.items.length; i++) {
        const enders = new Set<string>();
        lastModifiers(e.items[i], enders);
        if (enders.size) for (const m of enders) firstOfItems(e.items, i + 1, followers.get(m)!, new Set());
      }
      e.items.forEach(walk);
    } else if (e.type === 'alt') e.items.forEach(walk);
    else if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
    else if (e.type === 'sep') walk(e.element);
  };
  // (a type reads the word by a rule of its own: what follows it there, `readonly (A | B)[]`, says nothing here)
  for (const r of grammar.rules) if (!r.flags.includes('type')) walk(r.body);

  // A follower literal begins a member/binding name iff its first char is an
  // identifier-start char or one of `[ * # @ " ' { ...` / a digit. A decorator, a spread `...`
  // and a binding-pattern `{` are member/binding starts; `(` `<` `=>` `+` `-`
  // `=` `:` `;` etc. are not (they reveal a non-modifier production).
  const memberStart = (lit: string): boolean =>
    lit.length > 0 && (/[a-zA-Z_$\p{L}\p{Nl}]/u.test(lit[0]) || '[*#@"\'{.0123456789'.includes(lit[0]));

  const result = new Set<string>();
  for (const m of modKws) {
    const f = followers.get(m)!;
    // Require at least one known follower: a modifier that never appears before
    // anything would never satisfy the member-start lookahead, so guarding it
    // would silently stop it from ever being scoped. Keep such a word flat.
    if (f.size > 0 && [...f].every(memberStart)) result.add(m);
  }
  return result;
}

/**
 * Read the NO-COMMA disambiguating constraint keyword(s) off the type-parameter
 * rule — the `.tsx` analogue of how the comma separator is read off `sep(…, ',')`.
 *
 * A `.tsx` `<…>` with a single type-param and NO trailing comma is ambiguous with a
 * JSX tag, EXCEPT when the param carries a CONSTRAINT keyword: `<T extends X>() =>`
 * is an unambiguous generic arrow (verified against tsc/ScriptKind.TSX — 0 parse
 * errors, an ArrowFunction), whereas a bare `<T>` / a modifier-only `<const T>` /
 * `<in T>` is parsed as JSX. So the constraint keyword (and ONLY it) is the second
 * no-comma signal a generic-arrow guard may rely on.
 *
 * The keyword is declared, not hardcoded: the type-param rule (the `sep` element of
 * the `'<' sep(TypeParam, ',') '>'` form) contains an OPTIONAL `[<word-literal>, Type]`
 * pair — the constraint (`opt('extends', Type)`). We surface every such WORD literal
 * (alphabetic, so it can be `\b`-bounded and JSX-attr-ambiguous — unlike the `=`
 * default, whose `[ '=' , Type]` pair is punctuation and is NOT a usable no-comma
 * signal: a top-level `=` also appears in JSX attributes, e.g. `<Foo a={x}>(c)</Foo>`,
 * and would mis-flip them). A grammar whose constraint keyword is something other than
 * `extends` yields THAT word; a type-param rule with no such constraint (e.g. the
 * agnostic test's bare `<T,>` generics) yields none, and the guard falls back to the
 * comma-only form — output unchanged. test/agnostic.ts proves the derivation.
 *
 * `typeArgRule` is the rule used inside a generic type-ARGUMENT list (`Foo<Type>`,
 * detectAngleBracketAmbiguity's innerRuleName, e.g. `Type`). Type-argument lists share
 * the same `'<' sep(…, ',') '>'` shape but their element is a TYPE, not a param
 * DECLARATION — and a type rule's own `opt('is', Type)` type-predicate would otherwise
 * be misread as a "constraint". So that rule is excluded from the param-rule scan.
 */
export function detectTypeParamConstraintKeywords(grammar: Grammar, typeArgRule: string | null): string[] {
  const g = armGraph(grammar);
  const sepElementRules = new Set<string>();
  for (const [, s] of findWindows(g, [isLit('<'), (e) => e.type === 'sep', isLit('>')], ruleRoots(g))) {
    const el = (g.node[s] as { element: RuleExpr }).element;
    if (el.type === 'ref' && el.name !== typeArgRule) sepElementRules.add(el.name);
  }
  return prefixPairKeywords(grammar, sepElementRules);
}

function prefixPairKeywords(grammar: Grammar, sepElementRules: Set<string>): string[] {
  // In each such rule, find the constraint keyword: the WORD literal that BEGINS an OPTIONAL
  // `[keyword, type…]` segment. "Optional" is read structurally from expandArms(body): the constraint
  // is exactly the segment by which one branch EXTENDS a prefix-shorter sibling — so `opt(kw, type)`
  // (a `?` body), a separate alt branch `alt([…, kw, type], […])`, and a `sep`-wrapped type ALL reduce
  // to "branch B = branch A ++ [kw, …]". The keyword is `B[len(A)]` when it is a word literal. This
  // reads the OPTIONALITY (the distinguishing fact), so a LEADING modifier (`const`/`in`/`out`, whose
  // own optionality makes `[name]` vs `[const,name]` — NOT a prefix pair) is not mistaken for it, and a
  // punctuation lead like `=` (the default) is excluded by the word test.
  const keywords = new Set<string>();
  const isWord = (s: string) => /^[A-Za-z_]/.test(s);
  const sig = (e: RuleExpr): string =>
    e.type === 'literal' ? 'L:' + (e as { value: string }).value
    : e.type === 'ref' ? 'R:' + (e as { name: string }).name
    : e.type === 'sep' ? 'S:' + sig((e as { element: RuleExpr }).element)
    : e.type === 'seq' || e.type === 'alt' ? e.type + '[' + (e as { items: RuleExpr[] }).items.map(sig).join(',') + ']'
    : e.type === 'quantifier' ? 'Q' + (e as { kind: string }).kind + sig((e as { body: RuleExpr }).body)
    : (e.type === 'group' || e.type === 'not') ? e.type[0] + sig((e as { body: RuleExpr }).body)
    : e.type;
  for (const rule of grammar.rules) {
    if (!sepElementRules.has(rule.name)) continue;
    const branches = expandArms(rule.body);
    for (const a of branches) for (const b of branches) {
      if (b.length <= a.length) continue;
      if (!a.every((it, i) => sig(it) === sig(b[i]))) continue;   // a is a strict prefix of b
      const head = b[a.length];
      if (head.type === 'literal' && isWord((head as { value: string }).value)) keywords.add((head as { value: string }).value);
    }
  }
  return [...keywords];
}

// ── Angle bracket disambiguation ──

export interface AngleBracketAmbiguity {
  innerRuleName: string;     // e.g., 'Type'
  confirmTokens: string[];   // e.g., ['(', '`']  — chars that confirm > is generic-close
  separator: string;         // the `sep` delimiter inside `<…>` (e.g. ',' from `sep(Type, ',')`)
  // Where the grammar also takes the list with nothing behind it (`f<T>`): the characters that end an
  // expression, begin none and are no operator (`,`, `)`, `;`), so that a `>` before one compares nothing.
  bareEnds: string[];
}

/**
 * Detect if '<' appears both as an operator (prec table) and as a
 * delimiter (rule body) paired with '>'.  Collects ALL confirm tokens
 * across every matching alternative (e.g. '(' for calls, '`' for
 * tagged templates).
 */
export function detectAngleBracketAmbiguity(grammar: Grammar): AngleBracketAmbiguity | null {
  const precOps = new Set(grammar.precs.flatMap(l => l.operators.map(o => o.value)));
  if (!precOps.has('<') || !precOps.has('>')) return null;
  const confirmChar = (item: RuleExpr): string | null => {
    if (item.type === 'literal') return item.value;
    if (item.type === 'ref') {
      const token = grammar.tokens.find(t => t.name === item.name);
      const delimiter = token ? tokenPatternStringDelimiters(token)[0] : undefined;
      if (delimiter && /^[`'"]/.test(delimiter)) return delimiter[0];
    }
    return null;
  };
  const g = armGraph(grammar);
  const sepOfRef = (e: RuleExpr) => e.type === 'sep' && e.element.type === 'ref';
  let innerRuleName: string | null = null, separator: string | null = null;
  const confirmTokens: string[] = [];
  for (const [, s, , x] of sortInArmOrder(g, findWindows(g, [isLit('<'), sepOfRef, isLit('>'), () => true], ruleRoots(g)))) {
    const ch = confirmChar(g.node[x]);
    if (!ch || confirmTokens.includes(ch)) continue;
    const sep = g.node[s] as { element: { name: string }; delimiter: string };
    innerRuleName = sep.element.name;
    separator = sep.delimiter;
    confirmTokens.push(ch);
  }
  if (!innerRuleName || !confirmTokens.length) return null;
  // (an operator rule, which begins with itself: `Expr '<' types '>'` and no more)
  const { typeRuleNames, allLiterals } = highlightFacts(grammar), { prattRules } = analyzeGrammar(grammar), byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const nameOf = (r: number) => (g.rootKind[r] === 'rule' ? grammar.rules[g.ruleIndex[r]].name : '');
  const self = (p: number) => { const e = g.node[p]; return e.type === 'ref' && e.name === nameOf(g.root[p]) && g.first[g.root[p]].includes(p) && prattRules.has(e.name) && !typeRuleNames.has(e.name); };
  const bare = findWindows(g, [(e) => e.type === 'ref', isLit('<'), sepOfRef, isLit('>')], ruleRoots(g)).filter(w => self(w[0]) && g.isLast[w[3]]);
  const goesOn = new Set(bare.flatMap(([p]) => [
    ...firstLiterals(g.node[p], byName), ...grammar.precs.flatMap(l => l.operators.map(o => o.value)),
    ...g.node.flatMap((_, q) => (self(q) && nameOf(g.root[q]) === nameOf(g.root[p]) ? g.follow[q].flatMap(n => [...firstLiterals(g.node[n], byName)]) : [])),
  ]));
  const bareEnds = bare.length ? [...allLiterals].filter(l => l.length === 1 && !isKeywordLiteral(l) && ![...goesOn].some(b => b.startsWith(l))) : [];
  return { innerRuleName, confirmTokens, separator: separator ?? ',', bareEnds };
}


/** What a type can hold besides words and angle brackets, read from the rule the type arguments list
 *  (AngleBracketAmbiguity.innerRuleName): the bracket pairs it opens, the punctuation that joins two
 *  types (`A | B`, `A & B`, `A.B`), the longer literals a `>` belongs to (`=>`) and the quotes of the
 *  string tokens it begins with, and the words a `(` of a type stands right behind (`import('a')`, no call). A prefix or postfix mark (`!T`, `T?`) and what a conditional type
 *  needs after its keyword (`? :`) are left out: before a `>` they are an expression's far more often. */
export function typeArgumentText(grammar: Grammar, innerRuleName: string): { brackets: [string, string][]; infix: string[]; closing: string[]; quotes: string[]; roundAfter: string[] } {
  const g = armGraph(grammar), root = rootOfRule(g, grammar, innerRuleName), { typeRuleNames } = highlightFacts(grammar);
  const roundAfter = new Set(findWindows(g, [isKeywordItem, isLit('(')]).filter(([w]) => typeRuleNames.has(grammar.rules[g.ruleIndex[g.root[w]]].name)).map(([w]) => wordAt(g, w)));
  const literals = new Set<string>(), infix = new Set<string>(), quotes = new Set<string>();
  const zeroWidth = (e: RuleExpr) => e.type === 'sameLine' || e.type === 'adjacent' || e.type === 'not' || e.type === 'notLeftLeaf';
  const isInner = (e: RuleExpr) => e.type === 'ref' && e.name === innerRuleName;
  const joins = (p: number): number[] => reachable(g, p, zeroWidth, (e) => e.type === 'literal' && !isKeywordLiteral(e.value));
  for (let p = 0; p < g.node.length; p++) {
    const e = g.node[p];
    if (g.root[p] !== root) continue;
    if (e.type === 'literal') literals.add(e.value);
    if (e.type === 'ref') for (const t of grammar.tokens) if (t.name === e.name && (t.string || t.template)) for (const q of tokenPatternStringDelimiters(t)) quotes.add(q[0]);
  }
  for (const p of root < 0 ? [] : g.first[root]) {   // (the arguments may be a list of tokens: no rule)
    const starts = zeroWidth(g.node[p]) ? reachable(g, p, zeroWidth, isInner) : isInner(g.node[p]) ? [p] : [];
    for (const s of starts) for (const l of joins(s)) if (reachesThrough(g, l, zeroWidth, (e) => !zeroWidth(e))) infix.add((g.node[l] as { value: string }).value);
  }
  const brackets = ([['(', ')'], ['[', ']'], ['{', '}']] as [string, string][]).filter(([o, c]) => literals.has(o) && literals.has(c));
  const opens = new Set([...brackets.flat(), '<', '>']);
  return { brackets, infix: [...infix].filter(l => !opens.has(l)), closing: [...literals].filter(l => l.length > 1 && l.includes('>')), quotes: [...quotes], roundAfter: [...roundAfter] };
}


/**
 * Detect an angle-bracket TYPE-ASSERTION (cast) alternative:
 *   '<' <typeRef> '>' <operand>
 * i.e. a literal `<`, then a single ref to a @type rule, then `>`, then a
 * following item (the operand the cast applies to). This is the TS prefix cast
 * `<Type>expr`, distinct from `'<' sep(Type) '>'` generics (whose second item is
 * a `sep`, not a bare ref). Also through a CAST-HEAD rule, `[<castHeadRef>, operand]`: a rule every
 * arm of which is exactly `'<' <typeRef> '>'` (the `<…>` hidden behind the ref boundary, resolved by
 * name as detectCallExpression reaches its arguments through a rule of their own). Over the
 * rule-body arms; the inner type rule name of the LAST match in arm order, or null.
 */
export function detectAngleBracketCast(grammar: Grammar): string | null {
  const typeRules = new Set(grammar.rules.filter(r => r.flags.includes('type')).map(r => r.name));
  if (typeRules.size === 0) return null;
  const g = armGraph(grammar);
  const typeRef = (e: RuleExpr) => e.type === 'ref' && typeRules.has(e.name);
  const lastKey = (w: number[], atStart = false) => armOrderKey(g, w, [], atStart, { atEnd: atStart, last: true });
  const castHeadMemo = new Map<string, string | null>();
  const castHeadType = (name: string): string | null => {
    if (castHeadMemo.has(name)) return castHeadMemo.get(name)!;
    const r = rootOfRule(g, grammar, name);
    let ty: string | null = null;
    if (r >= 0 && !g.nullable[r]) {
      // every arm `'<' T '>'`: each first is `<` (not an end), each next a type ref (not an end),
      // each next `>` ending the arm; the type of the last arm.
      const arms: number[][] = [];
      const ok = g.first[r].every(a => isLit('<')(g.node[a]) && !g.isLast[a] && g.follow[a].every(b => typeRef(g.node[b]) && !g.isLast[b]
        && g.follow[b].every(c => { arms.push([a, b, c]); return isLit('>')(g.node[c]) && g.isLast[c] && g.follow[c].length === 0; })));
      if (ok && arms.length) ty = (g.node[arms.map(w => ({ w, key: lastKey(w, true) })).sort((x, y) => compareArmOrder(y.key, x.key))[0].w[1]] as { name: string }).name;
    }
    castHeadMemo.set(name, ty);
    return ty;
  };
  const met: { ty: string; key: number[] }[] = [];
  for (const w of findWindows(g, [isLit('<'), typeRef, isLit('>'), () => true], ruleRoots(g))) met.push({ ty: (g.node[w[1]] as { name: string }).name, key: lastKey(w) });
  for (const w of findWindows(g, [(e) => e.type === 'ref' && grammar.rules.some(r => r.name === e.name), () => true], ruleRoots(g))) {
    const ty = castHeadType((g.node[w[0]] as { name: string }).name);
    if (ty) met.push({ ty, key: lastKey(w) });
  }
  return met.sort((x, y) => compareArmOrder(y.key, x.key))[0]?.ty ?? null;
}

// ── Conditional-type detection ──

/**
 * Detect a conditional-type production: a `{ type: true }` rule whose body
 * contains the literal sequence `<ref> KW <ref> '?' <ref> ':' <ref>` — i.e.
 * `Type extends Type ? Type : Type`, the ternary form of the type ternary.
 * Returns the connector keyword literal (`extends`) so the caller can look up
 * its scope from the derived scope map (NOT hardcoded). `null` if no rule has
 * the shape, in which case no `type-conditional` region is emitted.
 *
 * The first such window in arm order, in the arms of a type-flagged rule (or of a
 * `sep` element within one). Like detectTernary's window, but gated on a type-flagged rule and a
 * keyword connector between the head/check types — that connector is what
 * distinguishes a conditional `?`/`:` (a ternary) from an OPTIONAL `?`
 * (`{ a?: T }`). The emitted region anchors on the connector so the inner
 * ternary scope only exists inside a conditional.
 */
export function detectConditionalType(grammar: Grammar): string | null {
  const g = armGraph(grammar);
  const typeRoot = (r: number) => grammar.rules[g.ruleIndex[r]].flags.includes('type');
  const w = sortInArmOrder(g, findWindows(g, [isRefItem, isKeywordItem, isRefItem, isLit('?'), isRefItem, isLit(':'), isRefItem], typeRoot))[0];
  return w ? (g.node[w[1]] as { value: string }).value : null;
}


// ── Regex literal disambiguation ──

export interface RegexLiteralInfo {
  flagsPattern: string;   // e.g., '[gimsuy]*'
  // The whole literal, as a lookahead at its opening `/`, when the token can contain no line break: a line
  // on which the token does not match holds no regex literal, so no region may open there. Empty for a token
  // that can span lines, of which an engine that reads line by line sees only the first part.
  literalAhead: string;
  preceedingKeywords: string[];  // keywords that can precede a regex literal
  precedingChars: string[];  // single-char operators/punctuation that can precede regex
  // Chars (e.g. `!`) that are AMBIGUOUS postfix/prefix ops: a regex may follow one ONLY in
  // its prefix form (`!/re/`), i.e. when the op-run is ITSELF in a regex-start position; in
  // postfix form (`x! / y` — non-null) a following `/` is division. Kept OUT of precedingChars
  // (which would make every `/` after one a regex) and handled by a recursive lookbehind that
  // checks the context BEFORE the op-run. From the grammar's regexContext.postfixAfterValueTexts.
  postfixAmbiguousChars: string[];
  commentSecondChars: string[];  // chars after '/' that start comments (e.g., ['/', '*'])
  // The member-access texts (`.`, `?.`: regexContext.memberAccessTexts): a keyword right after
  // one is a property NAME, not the keyword, so it is no regex position (`o.new / 2` divides).
  memberAccessTexts: string[];
  // Regex-escaped block-comment delimiter pairs that share the regex's `/` prefix
  // (e.g. `['\\/\\*', '\\*\\/']` for `/* … */`). A comment is transparent to the
  // regex-vs-division decision, so a regex literal may begin right after one.
  blockComments: { begin: string; end: string }[];
}

/**
 * Detect if a @regex token exists and '/' is also in the prec table (ambiguity).
 * Infer "regex-preceding keywords" from rule bodies: keywords directly before
 * an expression-rule reference indicate positions where regex can appear.
 *
 * E.g., 'return' Expr  →  'return' can precede regex
 *        'throw' Expr   →  'throw' can precede regex
 */
export function detectRegexLiteral(grammar: Grammar): RegexLiteralInfo | null {
  const regexToken = grammar.tokens.find(t => t.flags.includes('regex'));
  if (!regexToken) return null;

  // Check if '/' is in prec table (confirming ambiguity)
  const hasSlashOp = grammar.precs.some(level =>
    level.operators.some(op => op.value === '/' || op.value === '/=')
  );
  if (!hasSlashOp) {
    // No ambiguity — just generate a simple match pattern
    return null;
  }

  const flagChars = tokenPatternTrailingCharClass(regexToken);
  const flagsPattern = flagChars ? `[${flagChars}]*` : '[a-z]*';

  // Collect keywords that can directly precede a regex: a keyword followed by a reference to a
  // rule that can BEGIN with the regex token (grammar-analysis FIRST; null = anything, as a Pratt
  // expression rule is). A rule that cannot begin with one (a binding after `let` / `var`) does
  // not make the keyword a regex position: `o.var / 2` stays a division.
  const { exprFirst } = analyzeGrammar(grammar);
  const beginsRegex = (ref: RuleExpr): boolean => {
    const first = exprFirst(ref);
    return first === null || first.has(kindKey(regexToken.name));
  };

  const preceedingKeywords = regexPrecedingKeywords(grammar, beginsRegex);
  const prefixOps = new Set<string>();

  // Prefix operators from prec table
  for (const level of grammar.precs) {
    for (const op of level.operators) {
      if (op.position === 'prefix' && isKeywordLiteral(op.value)) {
        prefixOps.add(op.value);
      }
    }
  }

  // Also add alphabetic prefix operators (typeof, void, delete, await, etc.)
  for (const op of prefixOps) {
    if (!preceedingKeywords.includes(op)) {
      preceedingKeywords.push(op);
    }
  }

  // Collect single-char operators/punctuation that can precede a regex literal.
  // Derived from prec table (infix/prefix operators) and grammar rule literals.
  const precedingChars: string[] = [];
  const seenChars = new Set<string>();
  // Close brackets precede division, not regex
  const closeBrackets = new Set([')', ']', '}']);
  // Ambiguous postfix/prefix op chars (TS `!`): handled by a dedicated recursive lookbehind,
  // so keep them OUT of the flat preceding-char class (else `x! / y` would lex as a regex).
  const regexCtx = grammar.tokens.find(t => t.regexContext)?.regexContext;
  const postfixAmbiguousChars = (regexCtx?.postfixAfterValueTexts ?? []).filter(c => c.length === 1);
  const postfixAmbiguousSet = new Set(postfixAmbiguousChars);
  // Infix/prefix operators from prec table
  for (const level of grammar.precs) {
    for (const op of level.operators) {
      if (op.value.length === 1 && !/[a-zA-Z]/.test(op.value) &&
          op.position !== 'postfix' && op.value !== '/' &&
          !postfixAmbiguousSet.has(op.value) && !seenChars.has(op.value)) {
        precedingChars.push(op.value);
        seenChars.add(op.value);
      }
    }
  }
  // Single-char structural punctuation from grammar rules (open brackets, separators)
  for (const rule of grammar.rules) {
    for (const lit of collectLiterals(rule.body)) {
      if (lit.length === 1 && !/[a-zA-Z]/.test(lit) &&
          !closeBrackets.has(lit) && !postfixAmbiguousSet.has(lit) && !seenChars.has(lit)) {
        precedingChars.push(lit);
        seenChars.add(lit);
      }
    }
  }

  // Derive comment-second-chars: skip tokens starting with '/' indicate which
  // chars after '/' start a comment (e.g., '/' for //, '*' for /*).
  // The regex literal must exclude these to avoid matching comment starts.
  // Also collect `/…`-prefixed BLOCK comment delimiter pairs (e.g. `/* … */`):
  // a comment is transparent to the regex-vs-division decision, so a regex may
  // begin right after one (`= /**/ /re/`). Sharing the `/` prefix is what makes
  // them ambiguous with the regex's opening `/`, so only those are relevant.
  const commentSecondChars: string[] = [];
  const blockComments: { begin: string; end: string }[] = [];
  const seenBlock = new Set<string>();
  for (const tok of grammar.tokens) {
    if (!tok.flags.includes('skip')) continue;
    const prefix = tokenPatternLiteralPrefix(tok) ?? '';
    if (prefix.length >= 2 && prefix[0] === '/') {
      const ch = prefix[1];
      if (!commentSecondChars.includes(ch)) commentSecondChars.push(ch);
      const delims = tokenPatternBlockDelimiters(tok);
      if (delims) {
        const [beginLit, endLit] = delims;
        const [begin, end] = tokenPatternBlockDelimiterSources(tok) ?? [escapeRegex(beginLit), escapeRegex(endLit)];
        const sig = `${begin}${end}`;
        if (!seenBlock.has(sig)) { seenBlock.add(sig); blockComments.push({ begin, end }); }
      }
    }
  }

  const spansLines = patternInfo(regexToken.pattern).chars.some(([from, to]) => from <= 10 && 10 <= to);
  const literalAhead = spansLines ? '' : `(?=${tokenPatternSource(regexToken)})`;

  return { flagsPattern, literalAhead, preceedingKeywords, precedingChars, postfixAmbiguousChars, commentSecondChars, blockComments, memberAccessTexts: highlightFacts(grammar).memberAccessTexts };
}

// ── Declaration pattern detection ──

export interface DeclInfo {
  keyword: string;
  nameScope: string;      // entity.name.function | entity.name.type
  keywordScope: string;   // storage.type.function | storage.type.class etc.
  hasParams: boolean;     // has '(' ... ')' in the sequence
  hasTypeParams: boolean; // has ref to angle-bracket-sep rule (e.g., TypeParams)
  hasBody: boolean;       // has '{' ... '}' or Block ref
  // The body is OPTIONAL: the keyword appears in BOTH a body-having expansion and a
  // body-LESS one — i.e. `alt(Block, opt(';'))` (a function overload / ambient
  // `declare function f();`). Such a declaration must close its region on the
  // body-less `;` terminator too, not only `(?<=\})`, or the meta.function region
  // runs away into the next statement. Derived from the expanded sequences.
  optionalBody: boolean;
  typeParamKeywords: string[];  // keywords in type param rule (e.g., ['extends'])
  endHint?: string;       // for bodyless decls: next literal after name/type-params
  midLiterals: string[];  // non-alphabetic literals between keyword and name (e.g., ['*'] for function*)
  qualifiedName: boolean; // name is a dotted EntityName (e.g., `namespace A.B.C`): name followed by ('.' Ident)*
  heritage: string[];     // the words of its head that list bases (scoped `*.extends`; e.g., ['extends', 'implements'])
  unnamed: boolean;       // some form has no name and no parameter list: `{` may follow the keyword (`class { … }`)
}

/** Whether some arm of `body` (a rule body) is exactly `'<' sep(…, ',') '>'` (a type-parameter
 *  list rule, however factored: a trailing `opt(',')`, an alt split, a group wrapper). */
export function isAngleBracketSepRule(grammar: Grammar, body: RuleExpr): boolean {
  const g = armGraph(grammar);
  const r = rootOfBody(g, body);
  if (r < 0) return false;
  return g.first[r].some(p => isLit('<')(g.node[p]) && !g.isLast[p] && g.follow[p].some(s => {
    const e = g.node[s];
    return e.type === 'sep' && e.delimiter === ',' && !g.isLast[s] && g.follow[s].some(t => isLit('>')(g.node[t]) && g.isLast[t]);
  }));
}

export function getTypeParamElementKeywords(body: RuleExpr, grammar: Grammar): string[] {
  // Find the `'<' sep '>'` adjacency in any NORMALISED branch (so a trailing `opt(',')` or an
  // alt-wrapped body still surfaces it; a small body: expandArms), then hoist
  // the element's keywords. Without this the keyword sub-pattern (the `\bextends\b` scoping inside
  // `<…>`) is dropped for those equivalent factorings even though the region itself is still emitted.
  let elementBody: RuleExpr | null = null;
  for (const items of expandArms(body)) {
    const i = items.findIndex(x => x.type === 'literal' && (x as { value: string }).value === '<');
    if (i >= 0 && items[i + 1]?.type === 'sep' && items[i + 2]?.type === 'literal' && (items[i + 2] as { value: string }).value === '>') {
      elementBody = (items[i + 1] as { element: RuleExpr }).element; break;
    }
  }
  if (!elementBody) return [];
  if (elementBody.type === 'ref') {
    const rule = grammar.rules.find(r => r.name === (elementBody as { name: string }).name);
    if (rule) elementBody = rule.body;
  }
  const keywords: string[] = [];
  function walk(e: RuleExpr) {
    // collect a literal the element CONSUMES that bears a scope obligation: a keyword, OR any
    // literal the grammar declares a scope for (e.g. a `&` separator scoped punctuation.separator)
    // — so a declared-scope PUNCTUATION inside the element keeps its scope inside `<…>` too, not
    // only keywords. The emit site picks the right boundary (`\b` for words, none for punctuation).
    if (e.type === 'literal' && (isKeywordLiteral(e.value) || grammar.scopeOverrides.has(e.value))) keywords.push(e.value);
    if (e.type === 'seq' || e.type === 'alt') e.items.forEach(walk);
    if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
    // A keyword reached through a `sep` sub-list of the element is just as direct as one in a
    // seq/alt — recurse into its element so it is hoisted too (e.g. a type-param whose constraint
    // is a `&`-separated list carrying a keyword). `not` stays omitted on purpose: a literal under
    // a negative lookahead is a forbidden word, not present at the site, so it bears no scope; and
    // `ref` stays unresolved (like collectLiterals) so a constraint TYPE's own keywords — `keyof`,
    // `typeof` — are NOT mis-hoisted to type-parameter keyword scope.
    if (e.type === 'sep') walk(e.element);
  }
  walk(elementBody);
  return [...new Set(keywords)];
}

/**
 * Detect declaration patterns: rule alternatives that start with a keyword,
 * have an Ident name, and have a brace-delimited body or type parameters.
 *
 * E.g., 'class' Ident TypeParams? ... '{' ClassMember* '}'
 *       'function' Ident TypeParams? ... '(' Param ')' ... Block
 *       'type' Ident TypeParams? '=' Type ';'?
 *
 * Read per rule-body arm that begins with a keyword (with a name scope), then only non-keyword
 * literals (the mid literals: `function*`) and zero-width guards, then a token (the name). The rest
 * of each such arm is FOLDED over the arm graph (foldArmsFrom) into what the declaration needs, so
 * no arm is expanded: a body (a `{`, or a rule every arm of which is `{ … }`), parameters (a `(`),
 * type parameters (the first angle-sep rule before the first literal after the name) and the
 * literal after them (the end hint, for a body-less arm), a dotted name (`.` and a token right
 * after the name). Per keyword the arms' facts are joined: a flag is set when some arm has it; the
 * body is optional when one arm with parameters has a body and another has none; the
 * type-parameter keywords, the end hint and the order (of the keywords and of the mid literals)
 * are those of the first keyword-to-name prefix, in arm order, that has them. A keyword is a
 * declaration when some arm has a body or type parameters.
 */
export function detectDeclarations(grammar: Grammar): DeclInfo[] {
  const g = armGraph(grammar);
  const { tokenNames } = highlightFacts(grammar);
  const blockMemo = new Map<string, boolean>();
  // A rule every arm of which is `{ … }`.
  const isBlockRule = (name: string): boolean => {
    let b = blockMemo.get(name);
    if (b !== undefined) return b;
    const r = rootOfRule(g, grammar, name);
    b = r >= 0 && !g.nullable[r] && g.first[r].every(p => isLit('{')(g.node[p]) && !g.isLast[p])
      && rootPositions(g, r).every(p => !g.isLast[p] || isLit('}')(g.node[p]));
    blockMemo.set(name, b);
    return b;
  };
  const containsLiteral = (e: RuleExpr, value: string): boolean =>
    e.type === 'literal' ? e.value === value
    : e.type === 'seq' || e.type === 'alt' ? e.items.some(i => containsLiteral(i, value))
    : e.type === 'quantifier' || e.type === 'group' ? containsLiteral(e.body, value)
    : e.type === 'sep' ? containsLiteral(e.element, value) : false;
  const containsBlockRef = (e: RuleExpr): boolean =>
    e.type === 'ref' ? isBlockRule(e.name)
    : e.type === 'seq' || e.type === 'alt' ? e.items.some(containsBlockRef)
    : e.type === 'quantifier' || e.type === 'group' ? containsBlockRef(e.body)
    : e.type === 'sep' ? containsBlockRef(e.element) : false;
  const isBody = (e: RuleExpr) => isLit('{')(e) || containsBlockRef(e);
  const isParams = (e: RuleExpr) => containsLiteral(e, '(');
  const isGuard = (e: RuleExpr) => e.type === 'sameLine' || e.type === 'adjacent' || e.type === 'noCommentBefore' || e.type === 'noMultilineFlowBefore' || e.type === 'notLeftLeaf' || e.type === 'assignTarget';
  const tpRuleOf = (e: RuleExpr): string | null => {
    if (e.type !== 'ref' || tokenNames.has(e.name)) return null;
    const rule = grammar.rules.find(r => r.name === e.name);
    return rule && isAngleBracketSepRule(grammar, rule.body) ? rule.name : null;
  };
  // The fold after the name. tp: 0 looking for the type-parameter rule (until a literal), 1 found
  // (looking for the end hint: the next literal), 2 done. qual: 0 next item, 1 after `.`, 2 a
  // dotted name, 3 not.
  type S = { body: boolean; params: boolean; tp: 0 | 1 | 2; tpRule: string | null; endHint: string | null; qual: 0 | 1 | 2 | 3; heritage: string[] };
  const heritageWords = [...grammar.scopeOverrides.keys()].filter(w => isKeywordLiteral(w) && inferIdentScope(w, grammar.scopeOverrides) === INHERITED);
  const beginsWith = (e: RuleExpr, w: string): boolean => isLit(w)(e) || (e.type === 'ref' && !tokenNames.has(e.name) && ruleBeginsWith(grammar, e.name, isLit(w)));
  const step = (s: S, e: RuleExpr): S => {
    const n = { ...s, body: s.body || isBody(e), params: s.params || isParams(e), heritage: s.body ? s.heritage : heritageWords.filter(w => s.heritage.includes(w) || beginsWith(e, w)) };
    if (s.tp === 0) { const t = tpRuleOf(e); if (t) { n.tp = 1; n.tpRule = t; } else if (e.type === 'literal') n.tp = 2; }
    else if (s.tp === 1 && e.type === 'literal') { n.tp = 2; n.endHint = e.value; }
    n.qual = s.qual === 0 ? (isLit('.')(e) ? 1 : 3) : s.qual === 1 ? (e.type === 'ref' && tokenNames.has(e.name) ? 2 : 3) : s.qual;
    return n;
  };
  const key = (s: S) => `${+s.body}${+s.params}${s.tp}${s.tpRule}\0${s.endHint}\0${s.qual}\0${s.heritage}`;
  type Prefix = { keyword: string; key: number[]; midLits: string[]; ends: S[] };
  const prefixes: Prefix[] = [];
  for (let r = 0; r < g.body.length; r++) {
    if (g.rootKind[r] !== 'rule') continue;
    for (const k of g.first[r]) {
      const kw = g.node[k];
      if (!isKeywordItem(kw) || !inferIdentScope(kw.value, grammar.scopeOverrides)) continue;
      const extend = (path: number[]): void => {
        for (const n of g.follow[path[path.length - 1]]) {
          const e = g.node[n];
          if (e.type === 'ref' && tokenNames.has(e.name)) {
            const mid = path.slice(1).map(p => g.node[p]);
            const init: S = { body: mid.some(isBody), params: mid.some(isParams), tp: 0, tpRule: null, endHint: null, qual: 0, heritage: [] };
            const ends = g.isLast[n] ? [init] : [];
            for (const f of g.follow[n]) ends.push(...foldArmsFrom(g, f, init, step, key));
            prefixes.push({ keyword: kw.value, key: armOrderKey(g, [...path, n], [], true), midLits: mid.flatMap(e => e.type === 'literal' ? [e.value] : []), ends });
          } else if ((e.type === 'literal' && !isKeywordLiteral(e.value)) || isGuard(e)) extend([...path, n]);
        }
      };
      extend([k]);
    }
  }
  prefixes.sort((a, b) => compareArmOrder(a.key, b.key));
  const results: DeclInfo[] = [];
  const keywords = [...new Set(prefixes.filter(p => p.ends.some(s => s.body || s.tpRule)).map(p => p.keyword))];
  for (const keyword of keywords) {
    const mine = prefixes.filter(p => p.keyword === keyword);
    const ends = mine.flatMap(p => p.ends);
    const tpRule = ends.find(s => s.tpRule)?.tpRule ?? null;
    const midLiterals: string[] = [];
    for (const p of mine) for (const l of p.midLits) if (!midLiterals.includes(l)) midLiterals.push(l);
    results.push({
      keyword,
      nameScope: inferIdentScope(keyword, grammar.scopeOverrides)!,
      keywordScope: getScope(grammar.scopeOverrides, keyword) ?? `storage.type.${keyword}`,
      hasParams: ends.some(s => s.params),
      hasTypeParams: tpRule !== null,
      hasBody: ends.some(s => s.body),
      optionalBody: ends.some(s => s.params && s.body) && ends.some(s => s.params && !s.body),
      typeParamKeywords: tpRule ? getTypeParamElementKeywords(grammar.rules.find(r => r.name === tpRule)!.body, grammar) : [],
      endHint: ends.find(s => !s.body && s.endHint !== null)?.endHint ?? undefined,
      midLiterals,
      qualifiedName: ends.some(s => s.qual === 2),
      heritage: heritageWords.filter(w => ends.some(s => s.heritage.includes(w))),
      unnamed: ends.some(s => s.body) && hasWindow(g, [isLit(keyword), isLit('{')]),
    });
  }
  return results;
}

// ── Value-position derivation (the depth-bug CLASS, one analysis) ──
//
// A flat per-line grammar carries no indent stack, so it re-introduces depth only where a region
// fires. The depth bugs (#23/#24, the `? a:\n  -` gap) are all ONE class: a structural INTRODUCER
// (`-`/`?`/`:`) opens an indented VALUE block, and the indicator at the deeper line must be scoped
// STRUCTURALLY — but a per-shape detector that did not cover that exact (introducer × enclosing
// position) combination lets a FOLD region claim the value line instead. detectExplicitKey (the
// `? key` shape) and detectBlockSequence (the `[item, (Newline item)*]` shape) are PARTIAL VIEWS of
// the SAME fact: those are two of the introducers that open a value block. This derives the WHOLE
// set from the IR so emission and verification share one source — a value-position no detector named
// can no longer be a silent gap.
//
// A VALUE-POSITION is an introducer literal `I` — drawn from `indent.compactIndicators ∪
// {keyValueSeparator}` (the structural single-char literals that lead a nested block) — that is
// IMMEDIATELY FOLLOWED, in some rule seq, by an (optional) element that REACHES, after an `Indent`
// boundary, a value/`Node` alternation (`Indent <…alt…> Dedent` — the recursive value). That is:
//   • `:` → MapValue/MapValueScalar (`[Indent, Node, Dedent]`), the block-mapping value;
//   • `-` → Value (`[Indent, Node, Dedent]`), the sequence-item value;
//   • `?` → MapValue (the explicit-key value half), AND the `:` inside ExplicitEntry.
// Returns null when the family has no such shape (every non-indentation grammar), so the value-
// position machinery is gated exactly like the detectors it subsumes.
//
// The set this returns is, by derivation, EXACTLY the introducer set the fold regions must yield to:
// at a value-position introducer that ends its line (`key:`-EOL, `?`-EOL, `-`-EOL) the indented block
// is a FRESH dispatch site (routed to the shared top-level dispatch, which the meta.stream wrapper
// re-anchors per line), NEVER a fold continuation. `structAhead`/`structRelease` (the fold-bounding
// lookaheads) are spelled from this same `{compactIndicators, keyValueSeparator}` set — so a fold
// releases at, and never opens past, a value-position. The explicit-key value (`? k:\n  -`) FALLS
// OUT as one instance: `? k:` is a `?`-led key whose trailing `:` opens a value block, so the
// explicit-key fold must NOT treat `k` as a foldable scalar (a bare `? a\n  b` fold has no such `:`).
export interface ValuePosition {
  introducer: string;   // the structural literal that opens the value block (`:` / `-` / `?`)
  source: 'keyValueSeparator' | 'compactIndicator';  // which config field the introducer came from
}
export function valuePositions(grammar: Grammar): ValuePosition[] | null {
  if (!grammar.indent) return null;
  const { indentToken } = grammar.indent;
  const ruleByName = new Map(grammar.rules.map(r => [r.name, r] as const));
  // The structural introducer literals: the compact indicators (`-`/`?`) and the key/value
  // separator (`:`) — the single-char literals that, in this family, can precede a nested block.
  const kvSep = grammar.indent.keyValueSeparator ?? ':';
  const introSource = new Map<string, 'keyValueSeparator' | 'compactIndicator'>();
  for (const c of grammar.indent.compactIndicators ?? []) if (c.length === 1) introSource.set(c, 'compactIndicator');
  if (kvSep.length === 1 && !introSource.has(kvSep)) introSource.set(kvSep, 'keyValueSeparator');
  if (!introSource.size) return null;

  // Does `e` (a rule body, transitively through refs) reach an `Indent <reaches value-alt> …`?
  // i.e. an `Indent` token followed in a seq by an element that contains an `alt` (the value/Node
  // alternation) — the recursive value block. A bounded visited-set guards the rule recursion.
  const reachesIndentedValue = (e: RuleExpr, seen: Set<string>): boolean => {
    const containsAlt = (x: RuleExpr, vseen: Set<string>): boolean =>
      x.type === 'alt' ? true
      : x.type === 'seq' ? x.items.some(it => containsAlt(it, vseen))
      : x.type === 'quantifier' || x.type === 'group' ? containsAlt(x.body, vseen)
      : x.type === 'sep' ? containsAlt(x.element, vseen)
      : x.type === 'ref' ? (vseen.has(x.name) ? false : (vseen.add(x.name), (() => { const r = ruleByName.get(x.name); return r ? containsAlt(r.body, vseen) : false; })()))
      : false;
    const walk = (x: RuleExpr): boolean => {
      if (x.type === 'seq') {
        for (let i = 0; i < x.items.length - 1; i++) {
          const cur = x.items[i];
          if (cur.type === 'ref' && cur.name === indentToken && containsAlt(x.items[i + 1], new Set())) return true;
        }
        return x.items.some(walk);
      }
      if (x.type === 'alt') return x.items.some(walk);
      if (x.type === 'quantifier' || x.type === 'group') return walk(x.body);
      if (x.type === 'sep') return walk(x.element);
      if (x.type === 'ref') { if (seen.has(x.name)) return false; seen.add(x.name); const r = ruleByName.get(x.name); return r ? walk(r.body) : false; }
      return false;
    };
    return walk(e);
  };

  // An introducer `I` is a value-position when some seq has `I` immediately followed by an element
  // that reaches an indented value block. `I` may be a head literal (`['-', opt(Value)]`,
  // `['?', opt(MapValue), …]`) or an inner one (the `:` inside an explicit entry's `[…, ':', opt(MapValue)]`).
  const found = new Set<string>();
  const visit = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      for (let i = 0; i < e.items.length - 1; i++) {
        const lit = e.items[i];
        if (lit.type === 'literal' && introSource.has(lit.value) && reachesIndentedValue(e.items[i + 1], new Set())) found.add(lit.value);
      }
      e.items.forEach(visit);
    } else if (e.type === 'alt') e.items.forEach(visit);
    else if (e.type === 'quantifier' || e.type === 'group') visit(e.body);
    else if (e.type === 'sep') visit(e.element);
  };
  for (const r of grammar.rules) visit(r.body);
  if (!found.size) return null;
  // Order: key/value separator first, then compact indicators in declaration order (stable, for
  // a deterministic emit). The set — not the order — is what the emitter/verifier consume.
  const order = [kvSep, ...(grammar.indent.compactIndicators ?? [])];
  return [...found].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map(introducer => ({ introducer, source: introSource.get(introducer)! }));
}

/**
 * Explicit mapping-key detection (e.g. YAML `? key` / `: value`).
 *
 * An indentation grammar may mark a mapping key NOT by a trailing key-separator on the key
 * itself but by a PRECEDING indicator (YAML's `?`): `? somekey` on one line, `: value` on
 * the next. The key scalar then carries no `:` and a flat per-token rule scopes it as an
 * ordinary string. The official grammar paints it as a key (entity.name.tag), so this derives
 * the shape and lets gen-textmate emit a contextual rule scoping the scalar right after the
 * indicator as a key.
 *
 * detectExplicitKey is a PARTIAL VIEW of `valuePositions` (above): the `?` it finds is exactly the
 * `?` value-position introducer, here resolved to its key SCOPE + key BODY pattern (the extra facts
 * the `#explicit-key` match rule needs). It stays a focused helper so the emit site keeps the scope/
 * body it derives, but the value-position FACT (a `?`-led entry opens an indented value block) is
 * owned by `valuePositions`, which the fold regions consult so they yield at a `? key:` value site.
 *
 * Signal (all from the grammar, nothing hardcoded):
 *   • the grammar is INDENTATION-mode (`grammar.indent`) — the family this construct lives in;
 *   • some rule has an alternative `seq` whose HEAD is a single-char punctuation literal `I`
 *     and which contains, as a sibling, a `seq` headed by another single-char literal `S`
 *     (the value-separator) — i.e. the `I … S …` explicit-entry shape;
 *   • the grammar has a KEY token: a scalar token whose pattern ends in a lookahead that
 *     mentions `S` (`(?=…S…)`) — its scope is THE key scope, and the matching scalar WITHOUT
 *     the lookahead (same head, broadest scope) supplies the key BODY pattern.
 * Returns null when the shape is absent (so non-YAML grammars are unaffected).
 */
// Whether — and HOW — a grammar's plain scalars FOLD across lines, DETECTED from its rules (not
// hardcoded). The fold logic already lives in the PARSER rules (e.g. YAML's foldedPlain / foldedPlainBlock
// / DocFold, assembled from the lexer's Indent/Dedent/Newline tokens), so the derived highlighter reads
// it from there instead of re-encoding the same logic. A FOLD is a plain-scalar LEAF token that repeats
// across an indent boundary: `Indent <leaf> … Dedent` is a DEEPER continuation (§2a′), `Newline <leaf>`
// is a SAME-COLUMN continuation (§2a″). A leaf is a token declared with a `blockPattern` (the plain-scalar
// marker) and a scope. Crucially, an `Indent`/`Newline` followed by a RULE ref (a sequence item / mapping
// entry — e.g. BlockSequence's `many(Newline, SeqItem)`) is a SIBLING separator, not a fold — only a LEAF
// TOKEN after the boundary counts, which is what distinguishes a scalar continuing itself from a new node.
// Returns null when the grammar's plain scalars never fold → NO fold regions are emitted, so the
// highlighter generalises to any indentation language (a non-folding one gets nothing).
export function detectFold(grammar: Grammar): { hasDeeper: boolean; hasSameColumn: boolean } | null {
  if (!grammar.indent) return null;
  const { indentToken, newlineToken } = grammar.indent;
  const leafNames = new Set(grammar.tokens.filter(t => t.blockPattern && t.scope).map(t => t.name));
  if (!leafNames.size) return null;
  const refsLeaf = (e: RuleExpr): boolean =>
    e.type === 'ref' ? leafNames.has(e.name)
    : e.type === 'seq' || e.type === 'alt' ? e.items.some(refsLeaf)
    : e.type === 'quantifier' || e.type === 'group' ? refsLeaf(e.body)
    : e.type === 'sep' ? refsLeaf(e.element)
    : false;
  const isRefTo = (e: RuleExpr, name: string): boolean => e.type === 'ref' && e.name === name;
  let hasDeeper = false, hasSameColumn = false;
  const visit = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      for (let i = 0; i < e.items.length - 1; i++) {
        if (isRefTo(e.items[i], indentToken) && refsLeaf(e.items[i + 1])) hasDeeper = true;
        if (isRefTo(e.items[i], newlineToken) && refsLeaf(e.items[i + 1])) hasSameColumn = true;
      }
      e.items.forEach(visit);
    } else if (e.type === 'alt') e.items.forEach(visit);
    else if (e.type === 'quantifier' || e.type === 'group') visit(e.body);
    else if (e.type === 'sep') visit(e.element);
  };
  for (const r of grammar.rules) visit(r.body);
  return (hasDeeper || hasSameColumn) ? { hasDeeper, hasSameColumn } : null;
}

export function detectExplicitKey(grammar: Grammar): { indicator: string; keyScope: string; keyBody: string; prefixGroups: { scope: string; pattern: string }[] } | null {
  if (!grammar.indent) return null;

  // Find a separator literal S that heads a nested seq sibling of a head-indicator literal I.
  const headSinglePunct = (e: RuleExpr): string | null =>
    e.type === 'literal' && e.value.length === 1 && !/[\w\s]/.test(e.value) ? e.value : null;
  let indicator: string | null = null;
  let separator: string | null = null;
  const visit = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      const head = headSinglePunct(e.items[0]);
      if (head) {
        for (let i = 1; i < e.items.length; i++) {
          let inner = e.items[i];
          if (inner.type === 'quantifier') inner = inner.body;
          if (inner.type === 'seq') {
            const sep = headSinglePunct(inner.items[0]);
            if (sep && sep !== head) { indicator = head; separator = sep; }
          }
        }
      }
      e.items.forEach(visit);
    } else if (e.type === 'alt') e.items.forEach(visit);
    else if (e.type === 'quantifier' || e.type === 'group') visit(e.body);
    else if (e.type === 'sep') visit(e.element);
  };
  for (const r of grammar.rules) visit(r.body);
  if (!indicator || !separator) return null;
  const sep: string = separator;

  // KEY token = a plain-scalar token PLUS a trailing key-separator lookahead. The key token
  // supplies the scope; the body before its final lookahead supplies the emitted key body. The
  // emitted body comes from the key token's BLOCK-context variant (`blockPattern`) when it has one:
  // the explicit key (`? key`) lives in BLOCK context, where a flow indicator (`[`/`{`) AFTER the
  // node's first char is plain CONTENT, not a flow open (`? a[ b` is the one key "a[ b"). The FLOW
  // body (the default `pattern`) excludes `,[]{}`, so it would stop the key at a mid-key `[`/`{`,
  // leaving the rest for #flow-sequence/#flow-mapping to wrongly claim — the explicit-key analogue
  // of the fold-region distinction at the `keyColonGuard` site below. The BLOCK body (`[^:#\n]`) is
  // the SAME one the `#key` rule and the other block node contexts (root/map-value/seq-item) use, so
  // the explicit key absorbs the flow char exactly like them. A leading `[`/`{` still opens a flow
  // collection: the block body's HEAD (`PLAIN_HEAD_BLOCK`) excludes `[`/`{` as scalar STARTS, so the
  // match never begins on one (`? [a, b]:` stays a flow sequence). A token without a blockPattern
  // (every non-indentation grammar) falls back to the flow body — byte-identical.
  let keyScope: string | null = null;
  let keyBody: string | null = null;
  for (const k of grammar.tokens) {
    if (!k.scope || k.string) continue;
    const keyShape = tokenPatternPrefixBeforeTrailingLookahead(k);
    if (!keyShape || !tokenPatternNodeContainsLiteral(keyShape.lookahead, sep)) continue;
    const plain = grammar.tokens.find(t => t !== k && tokenPatternEqualsPattern(t, keyShape.body));
    if (!plain) continue;
    const blockShape = k.blockPattern ? tokenPatternPrefixBeforeTrailingLookahead({ pattern: k.blockPattern }) : null;
    keyScope = k.scope; keyBody = (blockShape ?? keyShape).bodySource; break;
  }
  if (!keyScope || !keyBody) return null;

  // NODE-PREFIX tokens — the optional decorators a value/node may carry BEFORE the scalar
  // (YAML's anchor `&a` and tag `!!t`): in an explicit entry `? &a a` / `? !!str a` the key
  // scalar is preceded by them, so the bare `(indicator)(ws)(key)` shape misses it. They are
  // exactly the tokens that appear as an `opt(token)` (a `?`-quantified ref to a TOKEN) as a
  // NON-FINAL element of some seq AND carry a real pattern (the structural indent/dedent/newline
  // placeholders are `(?!)` and excluded). Their patterns join into an optional, repeatable
  // `(?:<pat>[\t ]+)*` group inserted between the indicator's whitespace and the key body — so a
  // node decorated by any run of anchors/tags still resolves the trailing scalar as the key.
  // The prefix tokens are grouped BY SCOPE so §2b can emit one CAPTURING group per scope (anchor →
  // variable.other.anchor, tag → storage.type.tag): a `*`-repeated capture takes the LAST match,
  // which scopes the common single `? &a key` / `? !!t key` correctly (a rare multi-decorator run
  // scopes only its last anchor + last tag — acceptable). Derived from the grammar; empty when the
  // family has no such prefix token (most grammars).
  const tokenByName = new Map(grammar.tokens.map(t => [t.name, t] as const));
  const prefixByScope = new Map<string, Set<string>>();
  // A NODE-prefix token is an `opt(token)` that decorates a value: it sits in a seq whose tail
  // (after it) eventually reaches the VALUE ALTERNATION — i.e. the seq contains an `alt` later on.
  // This selects YAML's `opt(Anchor)`/`opt(Tag)` at the head of `Node`/`InlineNode` (each followed
  // by the collection/scalar `alt`) while EXCLUDING stream-level optionals like `opt(DocEnd)` /
  // `opt(Newline)`, whose seq is a flat marker list with no value alternation.
  const containsAlt = (e: RuleExpr): boolean =>
    e.type === 'alt' ? true
    : e.type === 'seq' ? e.items.some(containsAlt)
    : e.type === 'quantifier' || e.type === 'group' ? containsAlt(e.body)
    : e.type === 'sep' ? containsAlt(e.element)
    : false;
  const seqHasAltLater = (items: RuleExpr[], from: number): boolean => {
    for (let j = from; j < items.length; j++) if (containsAlt(items[j])) return true;
    return false;
  };
  const findPrefix = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      for (let i = 0; i < e.items.length - 1; i++) {       // non-final items only
        const it = e.items[i];
        if (it.type === 'quantifier' && it.kind === '?' && it.body.type === 'ref' && seqHasAltLater(e.items, i + 1)) {
          const t = tokenByName.get(it.body.name);
          if (t && !tokenPatternIsNever(t) && !t.string && t.scope) {
            (prefixByScope.get(t.scope) ?? prefixByScope.set(t.scope, new Set()).get(t.scope)!).add(tokenPatternSource(t));
          }
        }
      }
      e.items.forEach(findPrefix);
    } else if (e.type === 'alt') e.items.forEach(findPrefix);
    else if (e.type === 'quantifier' || e.type === 'group') findPrefix(e.body);
    else if (e.type === 'sep') findPrefix(e.element);
  };
  for (const r of grammar.rules) findPrefix(r.body);
  const prefixGroups = [...prefixByScope].map(([scope, pats]) => ({ scope, pattern: [...pats].join('|') }));
  return { indicator, keyScope, keyBody, prefixGroups };
}

// ── Block-sequence detection (YAML `- item` block sequence) ──
//
// A flat per-line grammar cannot tell a COMPACT nested sequence's sibling from a plain-scalar fold:
// `- - a\n  - b` (the `  - b` is the INNER sequence's 2nd item) and `x: y\n  - b` (the `  - b` folds
// into the plain scalar `y`) share the same continuation line but get OPPOSITE answers — the decider
// is the ENCLOSING node column (an inner sequence at column 2 vs a mapping at column 0), which the
// line-relative `\1` of the §2a′ fold region cannot see (both lines start at column 0). monogram#24.
// The fix is a column-anchored region (§2c below) for the COMPACT block sequence, whose `\G`-anchored
// `while` (re-anchored each line by the meta.stream wrapper) reclaims a sibling `- ` at the inner
// indicator's column BEFORE the plain-scalar fold can swallow it. This detects the block-sequence rule
// + its indicator literal from the grammar so the region is DERIVED, not hardcoded.
//
// Signal (all from the grammar): a rule whose body is `[item, (Newline item)*]` — an item then a
// same-column-NEWLINE-separated run of further items — where `item` is a `ref` to a rule whose body is
// a `seq` headed by a SINGLE-char punctuation literal (the sequence indicator `-`). Returns the
// indicator literal, or null when the family has no such block sequence (every non-YAML grammar).
export function detectBlockSequence(grammar: Grammar): { indicator: string } | null {
  if (!grammar.indent) return null;
  const { newlineToken } = grammar.indent;
  const ruleByName = new Map(grammar.rules.map(r => [r.name, r] as const));
  const headSinglePunct = (e: RuleExpr): string | null =>
    e.type === 'literal' && e.value.length === 1 && !/[\w\s]/.test(e.value) ? e.value : null;
  // The item rule's indicator: unwrap a ref to a rule whose body's first seq element is a 1-char punct.
  const itemIndicator = (e: RuleExpr): string | null => {
    let body = e.type === 'ref' ? ruleByName.get(e.name)?.body : e;
    if (!body) return null;
    // a rule body written `[[...]]` is a single-alt seq; unwrap a lone-arm alt
    if (body.type === 'alt' && body.items.length === 1) body = body.items[0];
    return body.type === 'seq' ? headSinglePunct(body.items[0]) : null;
  };
  let indicator: string | null = null;
  const visit = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      // `[…, item, (Newline item)*, …]`: an item ADJACENT to a `*`/`+` over a `[Newline, item]` seq.
      // Scanned pairwise (any k, not only items[0]/items[1]) so a leading element before the
      // sequence pattern does not hide it. NOT routed through expandArms on purpose — that would
      // expand the `(Newline item)*` quantifier this match depends on.
      for (let k = 0; k + 1 < e.items.length; k++) {
        const head = e.items[k];
        const q = e.items[k + 1];
        if (q.type === 'quantifier' && (q.kind === '*' || q.kind === '+') && q.body.type === 'seq'
          && q.body.items.length >= 2 && q.body.items[0].type === 'ref' && q.body.items[0].name === newlineToken) {
          const ind = itemIndicator(head);
          // the repeated element's item must share the head's indicator (a homogeneous sequence)
          if (ind && itemIndicator(q.body.items[1]) === ind) indicator = ind;
        }
      }
      e.items.forEach(visit);
    } else if (e.type === 'alt') e.items.forEach(visit);
    else if (e.type === 'quantifier' || e.type === 'group') visit(e.body);
    else if (e.type === 'sep') visit(e.element);
  };
  for (const r of grammar.rules) visit(r.body);
  return indicator ? { indicator } : null;
}

// ── Flow-collection detection (YAML `{ … }` mapping / `[ … ]` sequence) ──
//
// A flat per-token grammar cannot scope a flow MAPPING's keys: in `{ a: 1 }` the `a` is a key
// (entity.name.tag) but in `{ [1]: v }` the `1` is a SEQUENCE element (a value) — the distinction
// is the ENCLOSING bracket, which a context-free token can't see. The maintained RedCMD grammar
// solves this with nested begin/end FLOW REGIONS (a `{`…`}` / `[`…`]` region IS a scope-stack
// frame, so depth nests), scoping a scalar that leads an entry as a key inside a mapping and as a
// value inside a sequence. This derives that structure from the grammar's OWN flow rules — the
// bracket pair (from `indent.flowOpen`/`flowClose`), the entry/value separators, and whether a
// collection is a mapping (its entry carries a `:` key/value separator) or a sequence (it does not).
//
// Signal (all from the grammar, nothing hardcoded):
//   • the grammar is INDENTATION-mode AND declares `flowOpen`/`flowClose` bracket pairs;
//   • for a pair (O,C): a rule whose body is a `seq` headed by literal `O` and ended by literal `C`
//     — that is the flow-collection rule. Its entry-separator literal (the `,` repeated between
//     entries) and, for a mapping, its key/value-separator literal (the `:` inside the entry rule)
//     are read off the rule's own literals.
//   • the KEY scope + plain-scalar shape come from the same Key/Plain token pair detectExplicitKey
//     uses (a scalar token whose pattern is `<plain>(?=…sep…)` over a broader plain scalar).
// Returns null when the family has no flow collections (every non-YAML grammar).
// `punct` (when present) are the SPECIFIC open/close/separator scopes the grammar declared for THIS
// collection via `indent.flowScopes.byOpen[open]` (null → fall back to the generic `punctuation.*`).
// Scope strings are bare (no `.${lang}` suffix); the region builder appends it.
export interface FlowColl { open: string; close: string; sep: string; colon: string | null; punct: { begin: string; end: string; separator: string } | null; }
export function detectFlowCollections(grammar: Grammar): {
  colls: FlowColl[];
  plainStart: string;          // plain-scalar LEADING char class (no enclosing group)
  keyScope: string;            // the key scope (e.g. entity.name.tag)
  plainScope: string;          // the broad plain-scalar scope (e.g. string.unquoted)
  dq: string | null;           // double-quoted scalar body pattern (`"(?:\\.|…)*"`)
  sq: string | null;           // single-quoted scalar body pattern
  dqScope: string | null;      // double-quoted scalar scope (string.quoted.double)
  sqScope: string | null;      // single-quoted scalar scope
  dqEscape: string | null;     // in-string escape sub-pattern for the double quote
  sqEscape: string | null;     // in-string escape sub-pattern for the single quote
  keyValueScope: string | null;   // declared `:` key/value separator scope (indent.flowScopes.keyValue), bare
  explicitKeyScope: string | null; // declared `?` explicit-key indicator scope (indent.flowScopes.explicitKey), bare
} | null {
  const indent = grammar.indent;
  if (!indent || !indent.flowOpen?.length || !indent.flowClose?.length) return null;
  // top-level literals of a rule body: direct children only (unwrap quantifier/group/sep), do NOT
  // descend into `alt` or `ref` (those are nested sub-constructs, not THIS rule's own structure).
  const topLits = (e: RuleExpr, out: string[]): void => {
    if (e.type === 'literal') out.push(e.value);
    else if (e.type === 'seq') e.items.forEach(x => topLits(x, out));
    else if (e.type === 'quantifier' || e.type === 'group') topLits(e.body, out);
    else if (e.type === 'sep') { out.push(e.delimiter); topLits(e.element, out); }
  };
  // refs reachable anywhere inside an expr.
  const allRefs = (e: RuleExpr, out: Set<string>): void => {
    if (e.type === 'ref') out.add(e.name);
    else if (e.type === 'seq' || e.type === 'alt') e.items.forEach(x => allRefs(x, out));
    else if (e.type === 'quantifier' || e.type === 'group') allRefs(e.body, out);
    else if (e.type === 'sep') allRefs(e.element, out);
  };
  const ruleByName = new Map(grammar.rules.map(r => [r.name, r] as const));

  const colls: FlowColl[] = [];
  const n = Math.min(indent.flowOpen.length, indent.flowClose.length);
  for (let i = 0; i < n; i++) {
    const open = indent.flowOpen[i], close = indent.flowClose[i];
    // the collection rule: seq starting with lit(open), ending with lit(close).
    const collRule = grammar.rules.find(r => {
      const b = r.body;
      if (b.type !== 'seq' || b.items.length < 2) return false;
      const first = b.items[0], last = b.items[b.items.length - 1];
      return first.type === 'literal' && first.value === open && last.type === 'literal' && last.value === close;
    });
    if (!collRule) continue;
    // entry separator = a non-bracket single-char punctuation literal repeated in the collection
    // (the `,` of `many(',', Entry)` — surfaces as a top-level literal alongside the brackets).
    const collLits: string[] = []; topLits(collRule.body, collLits);
    const sep = collLits.find(l => l.length === 1 && l !== open && l !== close && !/[\w\s]/.test(l)) ?? ',';
    // mapping vs sequence: the ENTRY rule (a ref inside the collection) carries a `:` key/value
    // separator (top-level literal) → mapping; otherwise → sequence.
    const refs = new Set<string>(); allRefs(collRule.body, refs);
    let colon: string | null = null;
    for (const rn of refs) {
      const er = ruleByName.get(rn);
      if (!er) continue;
      const eLits: string[] = []; topLits(er.body, eLits);
      const c = eLits.find(l => l.length === 1 && l !== sep && l !== open && l !== close && !/[\w\s]/.test(l));
      if (c) { colon = c; break; }
    }
    // The grammar may DECLARE specific open/close/separator scopes for this collection (keyed by the
    // open bracket); absent → null → the region builder uses the generic `punctuation.${lang}`.
    const punct = indent.flowScopes?.byOpen?.[open] ?? null;
    colls.push({ open, close, sep, colon, punct });
  }
  if (!colls.length) return null;

  // The Key/Plain token pair (same shape detectExplicitKey pins): a non-string token whose IR
  // ends with a trailing lookahead. The body before the lookahead gives the plain scalar body;
  // its leading token gives the flow scalar start pattern.
  let keyScope: string | null = null, plainPat: string | null = null, plainScope: string | null = null, plainToken: TokenDecl | null = null;
  for (const k of grammar.tokens) {
    if (!k.scope || k.string || tokenPatternIsNever(k)) continue;
    const keyShape = tokenPatternPrefixBeforeTrailingLookahead(k);
    if (!keyShape) continue;
    const p = grammar.tokens.find(t => t !== k && tokenPatternEqualsPattern(t, keyShape.body) && !tokenPatternIsNever(t));
    if (p) { keyScope = k.scope; plainPat = keyShape.bodySource; plainScope = p.scope ?? null; plainToken = p; break; }
    if (keyScope) break;
  }
  if (!keyScope || !plainPat || !plainScope || !plainToken) return null;

  const lead = tokenPatternLeadingSource(plainToken);
  if (!lead) return null;
  const plainStart = lead;

  // Quoted-scalar tokens (string-flagged begin/end OR a match): give the flow quoted-KEY regions
  // (a quoted scalar in key position carries entity.name.tag). Detect by the `string` flag; the
  // body pattern is the token's `match` (key/quoted-scalar tokens are match-form here).
  const quoteByScope = (suffix: string) =>
    grammar.tokens.find(t => t.string && !tokenPatternIsNever(t) && t.scope?.startsWith(`string.quoted.${suffix}`) && !t.scope.includes('entity'));
  const dqTok = quoteByScope('double'), sqTok = quoteByScope('single');
  // The in-string escape: the FIRST sub-alternation of the quoted body after the opening quote
  // (`\\.` for double, `''` for single). Derive it from the token's own pattern.
  const quoteEscape = (tok: typeof dqTok): string | null => tok ? tokenPatternQuoteDelimAndEscape(tok)?.escape ?? null : null;

  return {
    colls, plainStart, keyScope, plainScope,
    dq: dqTok ? tokenPatternSource(dqTok) : null, sq: sqTok ? tokenPatternSource(sqTok) : null,
    dqScope: dqTok?.scope ?? null, sqScope: sqTok?.scope ?? null,
    dqEscape: quoteEscape(dqTok), sqEscape: quoteEscape(sqTok),
    keyValueScope: indent.flowScopes?.keyValue ?? null,
    explicitKeyScope: indent.flowScopes?.explicitKey ?? null,
  };
}


// ── Expression keywords (read by gen-textmate's rule-rooted `#expression` derivation) ──

export const isExprKeyword = (s: string) => /^[a-zA-Z]/.test(s);

/** Whether a rule expression can match the empty string — so FIRST must look past it. */
export function ruleIsNullable(e: RuleExpr, byName: Map<string, RuleExpr>, seen = new Set<string>()): boolean {
  switch (e.type) {
    case 'seq': return e.items.every(i => ruleIsNullable(i, byName, seen));
    case 'alt': return e.items.some(i => ruleIsNullable(i, byName, seen));
    case 'quantifier': return e.kind === '*' || e.kind === '?';
    case 'group': return ruleIsNullable(e.body, byName, seen);
    case 'not': case 'sameLine': case 'adjacent': case 'noCommentBefore': case 'noMultilineFlowBefore': case 'notLeftLeaf': case 'assignTarget': return true;  // zero-width assertions
    case 'ref': { if (seen.has(e.name)) return false; seen.add(e.name); const b = byName.get(e.name); return b ? ruleIsNullable(b, byName, seen) : false; }
    default: return false;                                     // literal / token / op / prefix / postfix / sep
  }
}

/** FIRST set (literals only) — keywords that can BEGIN this rule. Follows refs only at
 *  START positions, so it never descends into a statement block (which always sits after
 *  `=>`, never at an alternative's start), and stops on cycles (left-recursion adds nothing). */
export function firstLiterals(e: RuleExpr, byName: Map<string, RuleExpr>, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  switch (e.type) {
    case 'literal': out.add(e.value); break;
    case 'alt': for (const i of e.items) for (const x of firstLiterals(i, byName, seen)) out.add(x); break;
    case 'seq': for (const i of e.items) { for (const x of firstLiterals(i, byName, seen)) out.add(x); if (!ruleIsNullable(i, byName)) break; } break;
    case 'quantifier': case 'group': for (const x of firstLiterals(e.body, byName, seen)) out.add(x); break;
    case 'sep': for (const x of firstLiterals(e.element, byName, seen)) out.add(x); break;
    case 'ref': if (!seen.has(e.name) && byName.has(e.name)) { seen.add(e.name); for (const x of firstLiterals(byName.get(e.name)!, byName, seen)) out.add(x); } break;
  }
  return out;
}

/** The Pratt rules an expression of `rule` can begin with: `rule` itself when it is one, and any
 *  reached through references at START positions (a comma list `E (, E)*` begins with its operand E). */
function leftCornerPrattRules(rule: string, byName: Map<string, RuleExpr>, prattRules: ReadonlySet<string>): string[] {
  const seen = new Set<string>([rule]);
  const walk = (e: RuleExpr): void => {
    switch (e.type) {
      case 'alt': for (const i of e.items) walk(i); break;
      case 'seq': for (const i of e.items) { walk(i); if (!ruleIsNullable(i, byName)) break; } break;
      case 'quantifier': case 'group': walk(e.body); break;
      case 'sep': walk(e.element); break;
      case 'ref': if (!seen.has(e.name) && byName.has(e.name)) { seen.add(e.name); walk(byName.get(e.name)!); } break;
    }
  };
  walk(byName.get(rule)!);
  return [...seen].filter((n) => prattRules.has(n));
}

/** The keywords that may appear in an EXPRESSION: the expression rule's FIRST set + the DIRECT
 *  literals of the expression rule and of the Pratt rules it begins with (its operator rule: to catch
 *  infix operators like `as`/`in`/`instanceof` that FIRST skips; the expression rule may be a comma
 *  list of that operator rule, whose own literals are only the comma), plus the keywords the grammar
 *  SCOPES as expression-level constants / globals and its operators: the words of the precedence table
 *  (`typeof` / `await`: no literals of a rule) and those that double as names. */
export function expressionKeywords(grammar: Grammar): Set<string> {
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const kw = new Set<string>();
  const body = grammar.expressionRule ? byName.get(grammar.expressionRule) : undefined;
  if (body) {
    for (const l of collectLiterals(body)) if (isExprKeyword(l)) kw.add(l);
    for (const r of leftCornerPrattRules(grammar.expressionRule!, byName, analyzeGrammar(grammar).prattRules)) {
      for (const l of collectLiterals(byName.get(r)!)) if (isExprKeyword(l)) kw.add(l);
    }
    for (const l of firstLiterals(body, byName)) if (isExprKeyword(l)) kw.add(l);
  }
  const exprScopePrefixes = ['constant.language', 'variable.language', 'support.', 'storage.type.function', 'storage.type.class'];
  for (const [lit, scopes] of grammar.scopeOverrides) {
    if (isExprKeyword(lit) && scopes.some(s => exprScopePrefixes.some(p => s.startsWith(p)))) kw.add(lit);
  }
  for (const l of grammar.precs) for (const o of l.operators) if (isExprKeyword(o.value)) kw.add(o.value);
  for (const w of highlightFacts(grammar).contextualOperatorKeywords) kw.add(w);
  return kw;
}

// ── Facts lifted from generateTmLanguage's closures ──

/** The characters an iterable may begin with directly after a contextual loop-connector keyword
 *  (`for(x of[1])`): the open brackets the rules use, the first character of each string / template
 *  delimiter, `/` with a regex token, `-` when a @type rule uses it. In discovery order. */
export function loopConnectorOpeners(grammar: Grammar): Set<string> {
  const loopConnOpeners = new Set<string>();
  const allLits = new Set<string>();
  for (const rule of grammar.rules) for (const l of collectLiterals(rule.body)) allLits.add(l);
  for (const open of ['(', '{', '[']) if (allLits.has(open)) loopConnOpeners.add(open);
  for (const tok of grammar.tokens) {
    if (tok.string || tok.template) {
      const first = tokenPatternStringDelimiters(tok)[0]?.[0];
      if (first && !/[a-zA-Z0-9]/.test(first)) loopConnOpeners.add(first);
    }
    if (tok.flags.includes('regex')) loopConnOpeners.add('/');
  }
  if ([...grammar.rules].some(r => r.flags.includes('type') && collectLiterals(r.body).includes('-'))) {
    loopConnOpeners.add('-');
  }
  return loopConnOpeners;
}

/** Every literal of the rules, then every precedence operator's text, in that order. */
export function allLiterals(grammar: Grammar): Set<string> {
  const allLiterals = new Set<string>();
  for (const rule of grammar.rules) {
    for (const lit of collectLiterals(rule.body)) {
      allLiterals.add(lit);
    }
  }
  for (const level of grammar.precs) {
    for (const op of level.operators) {
      allLiterals.add(op.value);
    }
  }
  return allLiterals;
}

/** Whether a @type rule uses `(`. */
export function parenType(grammar: Grammar): boolean {
  return grammar.rules.some(r =>
    r.flags.includes('type') && collectLiterals(r.body).includes('(')
  );
}

/** Whether a @type rule uses `[` and `]`. */
export function bracketType(grammar: Grammar): boolean {
  return grammar.rules.some(r =>
    r.flags.includes('type') && collectLiterals(r.body).includes('[') && collectLiterals(r.body).includes(']')
  );
}

/** Whether a @type rule uses `{`. */
export function objectType(grammar: Grammar): boolean {
  return grammar.rules.some(r =>
    r.flags.includes('type') && collectLiterals(r.body).includes('{')
  );
}

/** The literals that may stand right before one of the positions, also where its rule begins and what is
 *  before is the text before the rule or, for an element of a list, the list's delimiter. */
function precedingLiterals(grammar: Grammar, positions: number[]): string[] {
  const g = armGraph(grammar), out = new Set<string>(), seen = new Set<number>(), preds: number[][] = g.node.map(() => []);
  g.follow.forEach((ns, q) => { for (const n of ns) preds[n].push(q); });
  const back = (p: number): void => {
    if (seen.has(p)) return;
    seen.add(p);
    for (const q of preds[p]) { const x = g.node[q]; if (x.type === 'literal') out.add(x.value); else if (x.type === 'sameLine' || x.type === 'adjacent' || x.type === 'not' || x.type === 'notLeftLeaf') back(q); }
    const root = g.root[p];
    if (!g.first[root].includes(p)) return;
    g.node.forEach((x, u) => {
      if (g.rootKind[root] === 'sep' ? x.type === 'sep' && x.element === g.body[root] : x.type === 'ref' && x.name === grammar.rules[g.ruleIndex[root]].name) {
        if (x.type === 'sep') out.add(x.delimiter);
        back(u);
      }
    });
  };
  positions.forEach(back);
  return [...out];
}

/** The keys of a member with a type annotation that are one token and no identifier (`'a': T`, `1: T`):
 *  the tokens, and the literals that may stand right before such a key, less those that may stand
 *  between a key and its `:` (`?`, the `]` of a computed one), which say that the key is over. */
export function literalMemberKeys(grammar: Grammar): { tokens: string[]; before: string[] } {
  const g = armGraph(grammar), rules = annotatedNameRules(grammar, highlightFacts(grammar).typeRuleNames), tokens = new Set<string>();
  const literal = new Set(grammar.tokens.filter(t => t.string || /(^|\.)numeric/.test(t.scope ?? '')).map(t => t.name));
  g.node.forEach((e, p) => { if (e.type === 'ref' && literal.has(e.name) && rules.has(grammar.rules[g.ruleIndex[g.root[p]]].name) && g.isLast[p] && g.first[g.root[p]].includes(p)) tokens.add(e.name); });
  const keys = g.node.flatMap((e, p) => e.type === 'ref' && rules.has(e.name) ? [p] : []), over = new Set(highlightFacts(grammar).computedMemberCloseBrackets);
  for (const p of keys) for (const q of g.follow[p]) { const x = g.node[q]; if (x.type === 'literal' && g.follow[q].some(n => isLit(':')(g.node[n]))) over.add(x.value); }
  return { tokens: [...tokens], before: precedingLiterals(grammar, keys).filter(l => !over.has(l)) };
}

/** The members that are a name, a parameter list and a body, `name(a) { … }`, in an object or a class,
 *  as one line shows them: `body` is the text a body begins with, which no call has after its `)`;
 *  `before` the literals that may stand right before the name of an object's (the bracket and the
 *  delimiter of the list, and the words and marks of a member: `get`, `*`); `wrapped` the names that
 *  are no identifier: the token of a string with its quotes, the brackets of a computed one; `heads` the words with a
 *  bracket of their own, which with a body after it is a statement or a function (`if (a) {`); `quotes`
 *  the quotes of the strings and templates, a bracket in which is none of the list's. Null
 *  when the grammar has none. */
export function bodyMembers(grammar: Grammar): { body: string; before: string[]; wrapped: { token?: string; open: string; close: string }[]; heads: string[]; quotes: string[] } | null {
  const g = armGraph(grammar), { prattRules } = analyzeGrammar(grammar);
  const identifiers = new Set(grammar.tokens.filter(t => t.identifier).map(t => t.name)), index = new Map(grammar.rules.map((r, i) => [r.name, i] as const));
  const rootOf = (name: string) => g.ruleIndex.findIndex((i, root) => i === index.get(name) && g.rootKind[root] === 'rule');
  const isName = (e: RuleExpr) => e.type === 'ref' && index.has(e.name) && !prattRules.has(e.name) && g.first[rootOf(e.name)].some(p => { const x = g.node[p]; return x.type === 'ref' && identifiers.has(x.name) && g.isLast[p]; });
  const bodies = new Set<string>(), named = new Set<number>(), names = new Set<string>();
  const listed = new Set(g.first.flatMap((ps, root) => (g.rootKind[root] === 'sep' ? ps.map(p => g.node[p]) : []).flatMap(e => e.type === 'ref' ? [e.name] : [])));
  for (const [name, open] of findWindows(g, [isName, isLit('(')])) {
    for (const close of reachable(g, open, () => true, isLit(')'))) for (const b of reachable(g, close, () => true, e => e.type === 'ref' && index.has(e.name))) {
      const firsts = g.first[rootOf((g.node[b] as { name: string }).name)].map(p => g.node[p]);
      if (!g.isLast[b] || firsts.length !== 1 || firsts[0].type !== 'literal') continue;
      bodies.add(firsts[0].value); names.add((g.node[name] as { name: string }).name);
      if (listed.has(grammar.rules[g.ruleIndex[g.root[name]]].name)) named.add(name);
    }
  }
  if (bodies.size !== 1) return null;
  const wrapped: { token?: string; open: string; close: string }[] = [];
  for (const root of new Set([...names].map(rootOf))) for (const p of g.node.keys()) {
    const e = g.node[p];
    if (g.root[p] !== root || !g.isLast[p]) continue;
    if (e.type === 'literal') for (const f of g.first[root]) { const o = g.node[f]; if (o.type === 'literal' && PAIR[o.value] === e.value) wrapped.push({ open: o.value, close: e.value }); }
    if (e.type === 'ref') for (const t of grammar.tokens) if (t.name === e.name && t.string) for (const q of tokenPatternStringDelimiters(t)) wrapped.push({ token: t.name, open: q[0], close: q[0] });
  }
  const heads = new Set(findWindows(g, [e => e.type === 'literal' && isKeywordLiteral(e.value), isLit('(')])
    .filter(([, open]) => reachable(g, open, () => true, isLit(')')).some(c => g.follow[c].some(n => g.node[n].type === 'ref' || isLit([...bodies][0])(g.node[n])))).map(([w]) => (g.node[w] as { value: string }).value));
  return { body: [...bodies][0], before: precedingLiterals(grammar, [...named]), wrapped, heads: [...heads],
    quotes: [...new Set(grammar.tokens.filter(t => t.string || t.template).flatMap(t => tokenPatternStringDelimiters(t).map(q => q[0])))] };
}

/** Whether a token begins with `#` (a private name). */
export function privateFields(grammar: Grammar): boolean {
  return grammar.tokens.some(t => tokenPatternLiteralPrefix(t)?.startsWith('#'));
}

/** Every literal of the @type rules, in rule order. */
export function typeLiterals(grammar: Grammar): Set<string> {
  const typeLiterals = new Set<string>();
  for (const rule of grammar.rules) {
    if (rule.flags.includes('type')) {
      for (const lit of collectLiterals(rule.body)) {
        typeLiterals.add(lit);
      }
    }
  }
  return typeLiterals;
}

/** The keyword literals of @type rules that are type-context keywords: every one except a
 *  keyword each of whose occurrences is directly followed by `(` (paren-gated). */
export function typeContextKeywords(grammar: Grammar): Set<string> {
  const typeLiterals = highlightFacts(grammar).typeLiterals;
  const parenGatedTypeKw = (kw: string): boolean => {
    let saw = false, gated = true;
    const walk = (e: RuleExpr): void => {
      if (!e || !gated) return;
      switch (e.type) {
        case 'seq':
          for (let i = 0; i < e.items.length; i++) {
            const it = e.items[i];
            if (it.type === 'literal' && it.value === kw) {
              saw = true;
              const next = e.items[i + 1];
              if (!(next && next.type === 'literal' && next.value === '(')) gated = false;
            } else walk(it);
          }
          return;
        case 'alt':
          for (const it of e.items) {
            if (it.type === 'literal' && it.value === kw) { saw = true; gated = false; } else walk(it);
          }
          return;
        // (`not` is absent: a lookahead's words are not literals OF the rule — the same
        // reading as collectLiterals, which produced `typeLiterals`. A reserved-word guard
        // `not(alt('function', …))` in a type rule is no occurrence of `function` in a type.)
        case 'quantifier': case 'group':
          if (e.body.type === 'literal' && e.body.value === kw) { saw = true; gated = false; } else walk(e.body);
          return;
        case 'sep':
          if (e.delimiter === kw) { saw = true; gated = false; }
          if (e.element.type === 'literal' && e.element.value === kw) { saw = true; gated = false; } else walk(e.element);
          return;
        case 'literal':
          if (e.value === kw) { saw = true; gated = false; }
          return;
        default: return;
      }
    };
    for (const r of grammar.rules) if (r.flags.includes('type')) walk(r.body);
    return saw && gated;
  };
  const typeContextKeywords = new Set<string>();
  for (const lit of typeLiterals) {
    if (isKeywordLiteral(lit) && !parenGatedTypeKw(lit)) typeContextKeywords.add(lit);
  }
  
  // Statement-starting keywords: alphabetic literals whose scope indicates
  // they begin a new statement or declaration, and are NOT type-context keywords.
  return typeContextKeywords;
}

/** The scope-mapped keywords (storage.type / keyword.control / storage.modifier) a statement may begin
 *  with that are not type-context keywords. */
export function statementStartKeywords(grammar: Grammar): Set<string> {
  const { scopeOverrides } = grammar;
  const typeContextKeywords = highlightFacts(grammar).typeContextKeywords;
  const stmtStartKeywords = new Set<string>();
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const first = firstLiterals(byName.get(findEntryRule(grammar)!)!, byName);
  for (const [kw, scopes] of scopeOverrides) {
    if (!isKeywordLiteral(kw)) continue;
    if (typeContextKeywords.has(kw) || !first.has(kw)) continue;
    if (scopes.some(s =>
      s.startsWith('storage.type') ||
      s.startsWith('keyword.control') || s.startsWith('keyword.other')) || isModifier(scopeOverrides, kw)) {
      stmtStartKeywords.add(kw);
    }
  }
  return stmtStartKeywords;
}


/** The non-identifier token the grammar's own lexer gives a whole keyword text, if any. */
export function lexedByToken(grammar: Grammar): (kw: string) => TokenDecl | undefined {
  const lexKw = compileTokenizer(lexSpecOf(grammar));
  const lexedByToken = (kw: string): TokenDecl | undefined => {
    const toks = lexKw(kw);
    if (toks.length !== 1 || toks[0].text !== kw) return undefined;
    const tok = grammar.tokens.find(t => t.name === toks[0].type);
    return tok && !tok.identifier ? tok : undefined;
  };
  return lexedByToken;
}

/** Whether a literal occurs and every occurrence is directly followed by the string token. */
export function alwaysBeforeString(grammar: Grammar): (lit: string) => boolean {
  const stringTokName = grammar.tokens.find(t => t.string)?.name;
  const alwaysBeforeString = (lit: string): boolean => {
    if (!stringTokName) return false;
    let seen = false, ok = true;
    const walk = (e: RuleExpr | undefined): void => {
      if (!e) return;
      if (e.type === 'seq') {
        for (let i = 0; i < e.items.length; i++) {
          const it = e.items[i];
          if (it.type === 'literal' && it.value === lit) {
            seen = true;
            const nx = e.items[i + 1];
            if (!(nx && nx.type === 'ref' && nx.name === stringTokName)) ok = false;
          }
          walk(it);
        }
      } else if (e.type === 'alt') e.items.forEach(walk);
      else if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
      else if (e.type === 'sep') walk(e.element);
    };
    for (const r of grammar.rules) walk(r.body);
    return seen && ok;
  };
  return alwaysBeforeString;
}

// ── Adjacency detectors over the arm graph (src/editor/arm-graph.ts) ──
// Each asks for a window of consecutive arm items, which the arm graph answers without expanding
// the arms.

const isRefItem = (e: RuleExpr) => e.type === 'ref';
const isLit = (v: string) => (e: RuleExpr) => e.type === 'literal' && e.value === v;
const isAnyLit = (e: RuleExpr) => e.type === 'literal';

/** An `Expr '?' Expr ':' Expr` window: ref, `?`, ref, `:`, ref in a row. */
export function hasTernary(grammar: Grammar): boolean {
  return hasWindow(armGraph(grammar), [isRefItem, isLit('?'), isRefItem, isLit(':'), isRefItem]);
}

/** A ref directly followed by an item whose FIRST holds `(` (a call's argument list, written
 *  inline or as a rule of its own). */
export function hasCallExpression(grammar: Grammar): boolean {
  const byName = new Map(grammar.rules.map(r => [r.name, r.body]));
  return hasWindow(armGraph(grammar), [isRefItem, (e) => firstLiterals(e, byName).has('(')]);
}

/** What else than `(` makes the name before it a called one: a member access that a `(` may follow
 *  (`f?.(x)`), and the quote of a template token that may follow an expression (a tagged template). */
export function callMarks(grammar: Grammar): { access: string[]; quotes: string[] } {
  const g = armGraph(grammar);
  const access = highlightFacts(grammar).memberAccessTexts.filter(t => hasWindow(g, [isLit(t), isLit('(')]));
  const quotes = grammar.tokens.filter(t => t.template && findWindows(g, [isRefItem, (e) => e.type === 'ref' && e.name === t.name])
    .some(([p]) => g.first[g.root[p]].includes(p) && (g.node[p] as { name: string }).name === grammar.rules[g.ruleIndex[g.root[p]]]?.name))
    .map(t => t.template!.open);
  return { access, quotes };
}

/** `.` / `?.` directly followed by a token reference (a property name). */
export function propertyAccess(grammar: Grammar): { hasDot: boolean; hasOptionalChain: boolean } {
  const { tokenNames } = highlightFacts(grammar);
  const tokenRef = (e: RuleExpr) => e.type === 'ref' && tokenNames.has(e.name);
  const g = armGraph(grammar);
  return { hasDot: hasWindow(g, [isLit('.'), tokenRef]), hasOptionalChain: hasWindow(g, [isLit('?.'), tokenRef]) };
}

/** A token reference directly followed by `=>` (a bare arrow parameter: `x => x + 1`). */
export function hasBareArrowParam(grammar: Grammar): boolean {
  const { tokenNames } = highlightFacts(grammar);
  // An identifier token, then `=>` past `[no LineTerminator here]` (`ArrowParameters [no LineTerminator
  // here] =>`): the TextMate match reads both on one line.
  const g = armGraph(grammar);
  return findWindows(g, [(e) => e.type === 'ref' && tokenNames.has(e.name)])
    .some(([p]) => reachesThrough(g, p, (e) => e.type === 'sameLine', isLit('=>')));
}

// What may stand between an arrow's parameter list and its `=>`: anything but a literal other than
// `:` / `?` (a return-type annotation).
const betweenParamsAndArrow = (e: RuleExpr) => e.type !== 'literal' || e.value === ':' || e.value === '?';

/** The `open middle close … '=>'` windows (an arrow's parameter list), each as its three
 *  positions, in the order a scan of the expanded arms meets them. */
function arrowParamWindows(grammar: Grammar, open: (e: RuleExpr) => boolean, middle: (e: RuleExpr) => boolean, close: (e: RuleExpr) => boolean): number[][] {
  const g = armGraph(grammar);
  return findWindows(g, [open, middle, close])
    .filter(([, , c]) => reachesThrough(g, c, betweenParamsAndArrow, isLit('=>')))
    .map(w => ({ w, key: armOrderKey(g, w) }))
    .sort((a, b) => compareArmOrder(a.key, b.key))
    .map(({ w }) => w);
}

/** A `'(' X ')' … '=>'` window: a parenthesised arrow parameter list (`(x, y) => x + y`). */
export function hasParenArrowParams(grammar: Grammar): boolean {
  return arrowParamWindows(grammar, isLit('('), () => true, isLit(')')).length > 0;
}

/** The two literals around the `sep` of the first `open sep(…) close … '=>'` window: the arrow
 *  parameter list's delimiters, read from the grammar rather than assumed. */
export function arrowParamDelims(grammar: Grammar): { open: string; close: string } | null {
  const w = arrowParamWindows(grammar, isAnyLit, (e) => e.type === 'sep', isAnyLit)[0];
  if (!w) return null;
  const { node } = armGraph(grammar);
  return { open: (node[w[0]] as { value: string }).value, close: (node[w[2]] as { value: string }).value };
}

/** The keywords an arrow function's parameter list may follow directly (`async (x) => …`): from each the
 *  list's opening literal is reached past zero-width items and rule references (type parameters) only.
 *  Not in a type (`new (x: T) => U`), where the list is no function's. */
export function arrowParamPrefixWords(grammar: Grammar): string[] {
  const g = armGraph(grammar);
  const { tokenNames, typeRuleNames } = highlightFacts(grammar);
  const opens = new Set(arrowParamWindows(grammar, isAnyLit, (e) => e.type === 'sep', isAnyLit).map(w => g.node[w[0]]));
  const between = (e: RuleExpr) => e.type === 'sameLine' || e.type === 'not' || (e.type === 'ref' && !tokenNames.has(e.name));
  return [...new Set(findWindows(g, [isKeywordItem], (r) => g.rootKind[r] !== 'rule' || !typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name)).filter(([k]) => reachesThrough(g, k, between, (e) => opens.has(e)))
    .map(([k]) => (g.node[k] as { value: string }).value))];
}

/** The keywords a function type may begin with, before its type parameters or parameter list
 *  (`new (x: T) => U`, `abstract new () => U`). */
export function functionTypeWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { tokenNames, typeRuleNames } = highlightFacts(grammar);
  const opens = new Set(arrowParamWindows(grammar, isAnyLit, (e) => e.type === 'sep', isAnyLit).map(w => g.node[w[0]]));
  const between = (e: RuleExpr) => isKeywordItem(e) || e.type === 'sameLine' || e.type === 'not' || (e.type === 'ref' && !tokenNames.has(e.name) && !typeRuleNames.has(e.name));
  return [...new Set(g.first.flatMap((ps, r) => (g.rootKind[r] === 'rule' && typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name) ? ps : [])
    .filter(p => isKeywordItem(g.node[p]) && reachesThrough(g, p, between, (e) => opens.has(e)))
    .map(p => (g.node[p] as { value: string }).value)))];
}

/** The marks that may stand between a declared variable's name and the `:` of its type (`let a!: T`). */
export function annotatedNameMarks(grammar: Grammar): string[] {
  const g = armGraph(grammar), { identToken, varDeclarationKeywords } = highlightFacts(grammar);
  const declared = new Set<string>();
  for (const [, r] of findWindows(g, [(e) => isKeywordItem(e) && varDeclarationKeywords.has(e.value), (e) => e.type === 'ref' || e.type === 'sep'])) {
    const e = g.node[r], x = e.type === 'sep' ? (e as { element: RuleExpr }).element : e;
    if (x.type === 'ref') declared.add(x.name);
  }
  return [...new Set(findWindows(g, [(e) => e.type === 'ref' && e.name === identToken?.name, isAnyLit, isLit(':')], (r) => declared.has(grammar.rules[g.ruleIndex[r]].name))
    .map(([, m]) => (g.node[m] as { value: string }).value))].filter(l => !isKeywordLiteral(l));
}

/** The marks that may stand between a member's name and the `:` of its type (`a?: T`, `b!: T`): a member
 *  is named by a rule, not by a token alone. */
export function memberNameMarks(grammar: Grammar): string[] {
  const { typeContexts: { sites }, tokenNames } = highlightFacts(grammar);
  return [...new Set(sites.filter(s => s.opener === ':').flatMap(s => s.left)
    .filter(([mark, name]) => name?.startsWith('<') && name !== '<sep>' && !tokenNames.has(name.slice(1, -1)) && !/^[<()\[\]{}]/.test(mark) && !isKeywordLiteral(mark))
    .map(([mark]) => mark))];
}

/** The signs that may stand before the `?` of a type's member (a mapped type's `[K in T]-?: U`). */
export function optionalMarkSigns(grammar: Grammar): string[] {
  const g = armGraph(grammar), { typeRuleNames } = highlightFacts(grammar);
  return [...new Set(findWindows(g, [isAnyLit, isLit('?')], (r) => typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name))
    .map(([p]) => (g.node[p] as { value: string }).value))].filter(l => /^[^\w\s()\[\]{}<>]$/.test(l));
}

/** Of the keywords a parameter list follows (directParamKeywords), those an expression can begin with:
 *  `function`, not `constructor`. */
export function functionValueKeywords(grammar: Grammar): string[] {
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const body = grammar.expressionRule ? byName.get(grammar.expressionRule) : undefined;
  const first = body ? firstLiterals(body, byName) : new Set<string>();
  return directParamKeywords(grammar).map(d => d.keyword).filter(w => first.has(w));
}

/** The keywords that may stand between the name a declaration keyword binds and an expression
 *  (`for (const x of xs)`: `in`, `of`). Not one before a type: `<const T extends U>` binds a type. */
export function bindingFollowWords(grammar: Grammar, introducer: string): string[] {
  const g = armGraph(grammar);
  const { typeRuleNames } = highlightFacts(grammar);
  return [...new Set(findWindows(g, [isLit(introducer), isRefItem, isKeywordItem, (e) => e.type === 'ref' && !typeRuleNames.has(e.name)]).map(([, , k]) => (g.node[k] as { value: string }).value))].sort();
}

/** The keywords that open a declaration together with the keyword behind them, on whose line they stand (`await using a`), each
 *  with those keywords. No modifier is one (`public`, `async`): it stands before other things too, in its own colour. */
export function declarationHeads(grammar: Grammar): Map<string, string[]> {
  const g = armGraph(grammar), { varDeclarationKeywords } = highlightFacts(grammar), out = new Map<string, Set<string>>();
  const declares = (e: RuleExpr): boolean => e.type === 'literal' && varDeclarationKeywords.has(e.value);
  for (const [p, q] of findWindows(g, [isKeywordItem, (e) => e.type === 'sameLine'])) for (const d of reachable(g, q, (e) => isZeroWidthMarker(e.type), declares)) {
    const word = (g.node[p] as { value: string }).value;
    if (isModifier(grammar.scopeOverrides, word)) continue;
    out.set(word, (out.get(word) ?? new Set()).add((g.node[d] as { value: string }).value));
  }
  return new Map([...out].map(([w, ds]) => [w, [...ds]]));
}

/** A statement's label, or null: a name and a `:` before a statement (`outer: for (…)`), in the rule whose other arms begin
 *  with the `words` that take one (`break outer`: a keyword, on its own line a name, and no more). A token that ends the
 *  statement is one no rule goes on from. */
export function labels(grammar: Grammar): { colon: string; words: string[] } | null {
  const g = armGraph(grammar), { identToken } = highlightFacts(grammar), root = ruleRoots(g);
  const isIdent = (e: RuleExpr) => e.type === 'ref' && e.name === identToken?.name, between = (e: RuleExpr) => zeroWidthItem(e) || e.type === 'not';
  const nameOf = (r: number) => grammar.rules[g.ruleIndex[r]].name, { prattRules } = analyzeGrammar(grammar);
  for (const [name, c, body] of findWindows(g, [isIdent, (e) => e.type === 'literal' && !isKeywordLiteral(e.value), (e) => e.type === 'ref'], root)) {
    const r = g.root[name], begins = (p: number) => g.first[r].some(f => f === p || (between(g.node[f]) && reachable(g, f, between, (e) => e === g.node[p]).includes(p)));
    if (!begins(name) || (g.node[body] as { name: string }).name !== nameOf(r) || prattRules.has(nameOf(r))) continue;   // (`x => x` is an expression)
    const words = g.first[r].filter(p => isKeywordItem(g.node[p]) && g.follow[p].some(q => g.node[q].type === 'sameLine' && reachable(g, q, between, (e) => !between(e)).every(n => isIdent(g.node[n]))));
    return { colon: wordAt(g, c), words: [...new Set(words.map(p => wordAt(g, p)))] };
  }
  return null;
}

/** The type operators between a parameter's name and a type (`x is T`): keywords before a type that some
 *  arm holds right after the identifier token, and none right after a type (`T extends U`). The name
 *  before one is a value's, no type's. */
export function typePredicateKeywords(grammar: Grammar): string[] {
  const g = armGraph(grammar);
  const { identToken, typeKeywords, typeRuleNames } = highlightFacts(grammar);
  const zeroWidth = (e: RuleExpr) => e.type === 'sameLine' || e.type === 'not';
  const names = findWindows(g, [(e) => e.type === 'ref' && e.name === identToken?.name]);
  const afterType = (kw: string) => findWindows(g, [(e) => e.type === 'ref' && typeRuleNames.has(e.name)]).some(([p]) => reachesThrough(g, p, zeroWidth, isLit(kw)));
  return typeKeywords.filter(kw => !afterType(kw)
    && names.some(([p]) => reachable(g, p, zeroWidth, isLit(kw)).some(k => reachesThrough(g, k, zeroWidth, (e) => e.type === 'ref' && typeRuleNames.has(e.name)))));
}

/** The modifier keywords (scoped storage.modifier) that may stand before a parameter's name
 *  (`constructor(private readonly x = 1)`): what the element of a parameter list can begin with. */
export function parameterModifiers(grammar: Grammar): string[] {
  const { node } = armGraph(grammar);
  const first = analyzeGrammar(grammar).exprFirst;
  const words = new Set<string>();
  for (const w of arrowParamWindows(grammar, isAnyLit, (e) => e.type === 'sep', isAnyLit))
    for (const t of first((node[w[1]] as { element: RuleExpr }).element) ?? [])
      if (isModifier(grammar.scopeOverrides, t)) words.add(t);
  return [...words];
}

/** Keywords that stand in the place of a name, and the scope they keep there. */
export interface ScopedWords { scope: string; words: string[] }
const scopedWords = (grammar: Grammar, all: Iterable<string>): ScopedWords | undefined => {
  const words = [...new Set(all)], scopes = new Set(words.map(w => getScope(grammar.scopeOverrides, w)));
  if (scopes.size > 1) throw new Error(`${words.join(', ')} stand in one place with different scopes: a highlighter reads them as one`);
  const [scope] = scopes;
  return scope ? { scope, words } : undefined;
};

/** The keyword that is a whole parameter, in the place of a name (`function f(this: T)`): an arm of the
 *  parameter rule may begin and end with it. */
export function parameterWords(grammar: Grammar): ScopedWords | undefined {
  const g = armGraph(grammar), words: string[] = [];
  for (const w of arrowParamWindows(grammar, isAnyLit, (e) => e.type === 'sep', isAnyLit)) {
    const { element } = g.node[w[1]] as { element: RuleExpr };
    const root = element.type === 'ref' ? rootOfRule(g, grammar, element.name) : -1;
    for (const p of root < 0 ? [] : g.first[root]) { const x = g.node[p]; if (isKeywordItem(x) && g.isLast[p]) words.push(x.value); }
  }
  return scopedWords(grammar, words);
}

/** The keyword that heads a member of an object type in the place of a method's name
 *  (`{ new (a: T): U }`): the member may begin with it, directly before its `(`. */
export function signatureWords(grammar: Grammar): ScopedWords | undefined {
  const g = armGraph(grammar), words: string[] = [], { typeRuleNames } = highlightFacts(grammar);
  const inTypeRule = (r: number) => g.rootKind[r] === 'rule' && typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name);
  for (const [, m] of findWindows(g, [isLit('{'), (e) => e.type === 'ref', isLit('}')], inTypeRule)) {
    const root = rootOfRule(g, grammar, (g.node[m] as { name: string }).name);
    for (const p of root < 0 ? [] : g.first[root]) { const x = g.node[p]; if (isKeywordItem(x) && g.follow[p].some(q => isLit('(')(g.node[q]))) words.push(x.value); }
  }
  return scopedWords(grammar, words);
}

/** The keywords of a type whose operand is a value's name (typeBody's `valueAfter`), and the keywords
 *  that begin an operand that is no name (`typeof import('a')`). */
export function typeValueOperands(grammar: Grammar): { word: string; notBefore: string[] }[] {
  const { typeBody: body, typeRuleNames, tokenNames } = highlightFacts(grammar);
  const g = armGraph(grammar), byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const inTypeRule = (r: number) => typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name);
  return (body?.valueAfter ?? []).map(word => ({
    word,
    notBefore: [...new Set(findWindows(g, [isLit(word), (e) => e.type === 'ref' && !tokenNames.has(e.name)], inTypeRule)
      .flatMap(([, q]) => [...firstLiterals(g.node[q], byName)]))].filter(isKeywordLiteral),
  }));
}

/** A keyword whose scope a `contextualScopes` entry gives by its place, and how a reader of text tells the
 *  place. `inType`: in a type rule, so whatever reads a type. In code: `beside`, the entries cover every
 *  place but the head of the word's own declaration (`type X = …`), which has a rule of its own; or
 *  `ahead`, the literals that follow it there and follow it nowhere else. `untold`: what else follows it
 *  there (a literal, a token's name), which tells no place. */
export interface ScopedPlace { entry: ContextualScope; word: string; scope: string; inType: boolean; beside: boolean; ahead: string[]; untold: string[] }
export function scopedPlaces(grammar: Grammar): ScopedPlace[] {
  const entries = (grammar.contextualScopes ?? []).flatMap(e => 'literal' in e && isKeywordLiteral(e.literal) ? [e] : []);
  if (!entries.length) return [];
  const g = armGraph(grammar), { typeRuleNames, declarations, tokenNames, reservedWords } = highlightFacts(grammar), { exprFirst } = analyzeGrammar(grammar);
  const within = (e: RuleExpr, out: Set<RuleExpr>): Set<RuleExpr> => {
    out.add(e);
    if (e.type === 'seq' || e.type === 'alt') e.items.forEach(i => within(i, out));
    else if (e.type === 'quantifier' || e.type === 'group') within(e.body, out);
    else if (e.type === 'sep') within(e.element, out);
    return out;
  };
  const held = entries.map(e => new Set(e.within.flatMap(p => [...within(placeBody(grammar.rules, p)!, new Set())])));
  const inTypeRule = (p: number) => typeRuleNames.has(grammar.rules[g.ruleIndex[g.root[p]]].name);
  const zeroWidth = (e: RuleExpr) => zeroWidthItem(e) || e.type === 'not';
  const next = (p: number) => reachable(g, p, zeroWidth, e => !zeroWidth(e)).map(n => g.node[n]);
  return entries.map((entry, i) => {
    const { literal: word, scope } = entry, all = g.node.flatMap((e, p) => isLit(word)(e) ? [p] : []);
    const mine = all.filter(p => held[i].has(g.node[p])), code = mine.filter(p => !inTypeRule(p));
    const rest = all.filter(p => !inTypeRule(p) && !entries.some((e, k) => e.literal === word && e.scope === scope && held[k].has(g.node[p])));
    const heads = rest.length > 0 && declarations.some(d => d.keyword === word)
      && rest.every(p => g.first[g.root[p]].includes(p) && next(p).every(e => e.type === 'ref' && tokenNames.has(e.name)));
    const follow = (ps: number[]) => [...new Set(ps.flatMap(p => next(p).flatMap(e => [...exprFirst(e) ?? []])))];
    // (a word that is no reserved one is a name anywhere else, and what may follow a name tells nothing)
    const mineAhead = follow(code), elsewhere = new Set([...follow(rest), ...reservedWords.has(word) ? [] : highlightFacts(grammar).keywordFollowers.names.literals]), tells = (l: string) => !elsewhere.has(l) && kindOfKey(l) === null && !isKeywordLiteral(l);
    const beside = code.length > 0 && heads;
    return { entry, word, scope, inType: mine.some(inTypeRule), beside, ahead: beside ? [] : mineAhead.filter(tells),
      untold: beside ? [] : mineAhead.filter(l => !tells(l)).map(l => kindOfKey(l) ?? l) };
  });
}

const wordAt = (g: ArmGraph, p: number): string => (g.node[p] as { value: string }).value;
const isKeywordItem = (e: RuleExpr): e is { type: 'literal'; value: string } => e.type === 'literal' && isKeywordLiteral(e.value);
const ruleRoots = (g: ArmGraph) => (r: number) => g.rootKind[r] === 'rule';
const rootOfRule = (g: ArmGraph, grammar: Grammar, name: string): number => {
  const i = grammar.rules.findIndex(r => r.name === name);
  return i < 0 ? -1 : g.rootKind.findIndex((k, r) => k === 'rule' && g.ruleIndex[r] === i);
};

/** The keywords a type predicate may begin with (`asserts x`, `asserts x is T`): a parameter's name follows. */
export function typeAssertionWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { typeRuleNames, identToken, typePredicateKeywords } = highlightFacts(grammar);
  const inTypeRule = (r: number) => g.rootKind[r] === 'rule' && typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name);
  return [...new Set(findWindows(g, [isKeywordItem, (e) => e.type === 'ref' && e.name === identToken?.name, (e) => isKeywordItem(e) && typePredicateKeywords.includes(e.value)], inTypeRule)
    .filter(([w]) => g.first[g.root[w]].includes(w)).map(([w]) => wordAt(g, w)))];
}

/** The keywords of a type rule that a type follows (`is`, `keyof`, `extends`): what begins after one, a `{` too, is
 *  a type still. */
export function typeOperandWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { typeRuleNames } = highlightFacts(grammar);
  const inTypeRule = (r: number) => g.rootKind[r] === 'rule' && typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name);
  return [...new Set(findWindows(g, [isKeywordItem, (e) => e.type === 'ref' && typeRuleNames.has(e.name)], inTypeRule).map(([w]) => wordAt(g, w)))];
}

/** The keywords directly followed by `(` whose scope is storage.type.function (`function (…)`), in
 *  the order the arms meet them. */
export function directParamKeywords(grammar: Grammar): { keyword: string; keywordScope: string }[] {
  const g = armGraph(grammar);
  const met = findWindows(g, [isKeywordItem, isLit('(')])
    .filter(([k]) => getScope(grammar.scopeOverrides, (g.node[k] as { value: string }).value)?.startsWith('storage.type.function'))
    .map(w => ({ value: (g.node[w[0]] as { value: string }).value, window: w }));
  return inArmOrder(g, met).map(keyword => ({ keyword, keywordScope: getScope(grammar.scopeOverrides, keyword)! }));
}

/** Constructor-call keywords (`new NewTarget (…)`): an operator that is a word (`isWordOperator`),
 *  directly followed by a rule reference (the callee) with a `(` later in the arm; each with the
 *  reserved words that can stand right after it (`new this.a()`, `new class { … }`), in the order a
 *  rule-body arm scan meets them. Rule bodies only. */
export function constructorKeywords(grammar: Grammar): { kw: string; words: string[] }[] {
  const g = armGraph(grammar);
  const { tokenNames } = highlightFacts(grammar);
  const kwThenRule = [isKeywordItem, (e: RuleExpr) => e.type === 'ref' && !tokenNames.has(e.name)];
  const value = (p: number) => (g.node[p] as { value: string }).value;
  const { exprFirst } = analyzeGrammar(grammar), reserved = collectReservedWords(grammar);
  const wordsAfter = (kw: string): string[] => {
    const next = findWindows(g, [isLit(kw), () => true], ruleRoots(g)).flatMap(([, n]) => [...exprFirst(g.node[n]) ?? []]);
    return [...new Set(next)].filter(w => reserved.has(w));
  };
  const met: { value: string; window: number[]; gapFree: boolean[] }[] = [];
  for (const [k, b] of findWindows(g, kwThenRule, ruleRoots(g))) {
    if (!isWordOperator(getScope(grammar.scopeOverrides, value(k)))) continue;
    for (const p of reachable(g, b, () => true, isLit('('))) met.push({ value: value(k), window: [k, b, p], gapFree: [false, true] });
  }
  return inArmOrder(g, met).map(kw => ({ kw, words: wordsAfter(kw) }));
}

/** The keywords directly followed (past `sameLine` assertions) by a non-token rule reference that
 *  `beginsRegex`, in the order the arms meet them. */
export function regexPrecedingKeywords(grammar: Grammar, beginsRegex: (ref: RuleExpr) => boolean): string[] {
  const g = armGraph(grammar);
  const { tokenNames } = highlightFacts(grammar);
  const met: { value: string; window: number[] }[] = [];
  for (let k = 0; k < g.node.length; k++) {
    const kw = g.node[k];
    if (!isKeywordItem(kw)) continue;
    const extend = (path: number[]): void => {
      for (const n of g.follow[path[path.length - 1]]) {
        const e = g.node[n];
        if (e.type === 'sameLine' || e.type === 'adjacent') extend([...path, n]);
        else if (e.type === 'ref' && !tokenNames.has(e.name) && beginsRegex(e)) met.push({ value: kw.value, window: [...path, n] });
      }
    };
    extend([k]);
  }
  return inArmOrder(g, met);
}

/** Whether rule `name` (or a rule its arms begin with, recursively) can begin with an item `head`
 *  matches. */
export function ruleBeginsWith(grammar: Grammar, name: string, head: (e: RuleExpr) => boolean, seen = new Set<string>()): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const g = armGraph(grammar);
  const r = rootOfRule(g, grammar, name);
  if (r < 0) return false;
  return g.first[r].some(p => head(g.node[p]) || (g.node[p].type === 'ref' && ruleBeginsWith(grammar, (g.node[p] as { name: string }).name, head, seen)));
}

/** The import / export keywords (scoped keyword.control.import, not phase modifiers), those that
 *  introduce a namespace `*` (directly, or through a rule that begins with one; `export` too), and per such
 *  keyword the phase modifiers that may stand between it and the `*` (`import defer * as ns`). */
export function importStar(grammar: Grammar): { importExportKws: Set<string>; starAllKws: Set<string>; phaseModsByKw: Map<string, string[]> } {
  const g = armGraph(grammar);
  const { scopeOverrides } = grammar;
  const usedAsKeywordOnlyBeforeStar = (lit: string): boolean => {
    let beforeStar = false, elsewhere = false;
    const walk = (e: RuleExpr | undefined): void => {
      if (!e) return;
      if (e.type === 'seq') {
        for (let i = 0; i < e.items.length; i++) {
          const it = e.items[i];
          if (it.type === 'literal' && it.value === lit) {
            const nx = e.items[i + 1];
            if (nx && nx.type === 'literal' && nx.value === '*') beforeStar = true; else elsewhere = true;
          }
          walk(it);
        }
      } else if (e.type === 'alt') e.items.forEach(walk);
      else if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
      else if (e.type === 'sep') walk(e.element);
    };
    for (const r of grammar.rules) walk(r.body);
    return beforeStar && !elsewhere;
  };
  const importExportKws = new Set<string>();
  for (const [lit, scopes] of scopeOverrides) {
    if (scopes.some(s => s.startsWith('keyword.control.import')) && !usedAsKeywordOnlyBeforeStar(lit)) importExportKws.add(lit);
  }
  // The `[K, '*']`-headed arms of a rule (K a keyword), through rule references at the head.
  const phaseStarKws = (refName: string, seen: Set<string> = new Set()): string[] => {
    if (seen.has(refName)) return [];
    seen.add(refName);
    const r = rootOfRule(g, grammar, refName);
    if (r < 0) return [];
    const heads: number[][] = [];
    for (const h of g.first[r]) {
      const e = g.node[h];
      if (e.type === 'ref') heads.push([h]);
      else if (isKeywordItem(e)) for (const n of g.follow[h]) if (isLit('*')(g.node[n])) heads.push([h, n]);
    }
    const out: string[] = [];
    for (const w of heads.map(w => ({ w, key: armOrderKey(g, w, [], true) })).sort((a, b) => compareArmOrder(a.key, b.key)).map(({ w }) => w)) {
      const e = g.node[w[0]];
      if (e.type === 'ref') out.push(...phaseStarKws(e.name, seen)); else out.push((e as { value: string }).value);
    }
    return out;
  };
  const starAllKws = new Set<string>();
  const phaseModsByKw = new Map<string, string[]>();
  const kwFirst = (e: RuleExpr) => e.type === 'literal' && importExportKws.has(e.value);
  for (const [a, b] of sortInArmOrder(g, findWindows(g, [kwFirst, (e) => isLit('*')(e) || e.type === 'ref']))) {
    const kw = (g.node[a] as { value: string }).value, next = g.node[b];
    if (next.type === 'literal' || (next.type === 'ref' && ruleBeginsWith(grammar, next.name, isLit('*')))) starAllKws.add(kw);
    if (next.type === 'ref') {
      const mods = phaseStarKws(next.name).filter(usedAsKeywordOnlyBeforeStar);
      if (mods.length) {
        starAllKws.add(kw);
        const cur = phaseModsByKw.get(kw) ?? [];
        for (const m of mods) if (!cur.includes(m)) cur.push(m);
        phaseModsByKw.set(kw, cur);
      }
    }
  }
  // `export * from`, `export * as`: a reserved word before a `*` that a word of the statement follows (a name or an
  // operand follows the `*` of a generator, of `yield *` and of a product)
  const { reservedWords } = highlightFacts(grammar);
  for (const [a] of findWindows(g, [isKeywordItem, isLit('*'), isKeywordItem])) { const kw = wordAt(g, a); if (reservedWords.has(kw)) starAllKws.add(kw); }
  return { importExportKws, starAllKws, phaseModsByKw };
}

/** The words of an import that the module's name, a string, stands right behind (`import "m"`, `… from "m"`). */
export function moduleStringWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), string = grammar.tokens.find(t => t.string)?.name;
  const isWord = (e: RuleExpr) => e.type === 'literal' && /^keyword\.control\.(?:import|from)(?:\.|$)/.test(getScope(grammar.scopeOverrides, e.value) ?? '');
  return [...new Set(findWindows(g, [isWord, (e) => e.type === 'ref' && e.name === string]).map(([w]) => (g.node[w] as { value: string }).value))];
}

/** The lists of names a module imports and exports in braces (`import type a, { type b, c as d } from`), or null: the `heads`
 *  such a list stands behind, the `modifiers` that may stand between, whether a name of its own may (`named`), the modifiers of
 *  one name (`ofName`: no modifier but a name itself before the word that renames) and the word that `renames`. */
export interface ModuleLists { heads: string[]; modifiers: string[]; named: boolean; ofName: string[]; renames: string }
export function moduleLists(grammar: Grammar): ModuleLists | null {
  const g = armGraph(grammar), { identToken, valueWords, importStar: { importExportKws } } = highlightFacts(grammar);
  const isIdent = (e: RuleExpr) => e.type === 'ref' && e.name === identToken?.name, between = (e: RuleExpr) => zeroWidthItem(e) || e.type === 'not';
  const isHead = (e: RuleExpr) => e.type === 'literal' && (importExportKws.has(e.value) || !!getScope(grammar.scopeOverrides, e.value)?.startsWith('keyword.control.export'));
  const inRule = (name: string) => (r: number) => g.rootKind[r] === 'rule' && grammar.rules[g.ruleIndex[r]].name === name;
  const out = { heads: new Set<string>(), modifiers: new Set<string>(), named: false, ofName: new Set<string>(), renames: new Set<string>() };
  // the braces that hold a list of a rule with an arm `name word name`, by the rule they are written in
  const braces = findWindows(g, [isLit('{'), (e) => e.type === 'sep' && e.element.type === 'ref', isLit('}')], ruleRoots(g)).filter(([, list]) => {
    const { name } = (g.node[list] as { element: { name: string } }).element, words: string[] = [];
    for (const [, w] of findWindows(g, [isIdent, isKeywordItem], inRule(name)))
      if (reachable(g, w, between, isIdent).some(n => g.isLast[n])) words.push(wordAt(g, w));
    if (!words.length) return false;
    for (const w of words) out.renames.add(w);
    for (const p of g.first[rootOfRule(g, grammar, name)] ?? []) if (isKeywordItem(g.node[p])) out.ofName.add(wordAt(g, p));
    return true;
  }).map(([open]) => open);
  if (!braces.length || out.renames.size !== 1) return null;
  const ruleOf = (p: number) => grammar.rules[g.ruleIndex[g.root[p]]].name, holders = new Set(braces.map(ruleOf));
  const isList = (p: number) => { const e = g.node[p]; return braces.includes(p) || (e.type === 'ref' && holders.has(e.name)); };
  g.node.forEach((e, h) => {
    if (!isHead(e) || !inRule(ruleOf(h))(g.root[h])) return;
    for (const p of g.follow[h]) {
      if (isList(p)) out.heads.add(wordAt(g, h));
      // (`export default {` is an object)
      else if (isKeywordItem(g.node[p]) && !valueWords.includes(wordAt(g, p)) && g.follow[p].some(isList)) { out.heads.add(wordAt(g, h)); out.modifiers.add(wordAt(g, p)); }
    }
  });
  out.named = braces.some(p => g.node.some((e, n) => g.root[n] === g.root[p] && isIdent(e) && reachesThrough(g, n, (x) => x.type === 'literal' && !isKeywordLiteral(x.value) && x.value !== '{', (x) => x === g.node[p])));
  return out.heads.size ? { heads: [...out.heads], modifiers: [...out.modifiers], named: out.named, ofName: [...out.ofName], renames: [...out.renames][0] } : null;
}

/** Statements that begin with words of a fixed order, up to a name. `equals`: `import a = require(…)`, the heads, the modifiers
 *  that may stand before the name and the words the value begins with, which are calls anywhere else; `rows`: three words and
 *  a name, the second an operator anywhere else (`export as namespace A`). */
export function wordStatements(grammar: Grammar): { equals: { heads: string[]; modifiers: string[]; words: string[] } | null; rows: string[][] } {
  const g = armGraph(grammar), { identToken, reservedWords, typeKeywords, importStar: { importExportKws } } = highlightFacts(grammar);
  const isIdent = (e: RuleExpr) => e.type === 'ref' && e.name === identToken?.name, between = (e: RuleExpr) => zeroWidthItem(e) || e.type === 'not', isWord = (e: RuleExpr) => isKeywordItem(e);
  const heads = new Set<string>(), modifiers = new Set<string>(), words = new Set<string>(), rows: string[][] = [];
  const inRule = ruleRoots(g), names = (p: number) => reachable(g, p, between, isIdent);
  g.node.forEach((e, h) => {
    if (!isWord(e) || !inRule(g.root[h])) return;
    const named = (p: number, modifier?: string): void => {
      for (const n of names(p)) for (const q of g.follow[n]) if (isLit('=')(g.node[q])) for (const v of g.follow[q]) {
        const x = g.node[v], root = x.type === 'ref' ? rootOfRule(g, grammar, x.name) : -1;
        for (const w of root < 0 ? [] : g.first[root]) if (isWord(g.node[w]) && !reservedWords.has(wordAt(g, w)) && g.follow[w].some(r => isLit('(')(g.node[r]))) {
          heads.add(wordAt(g, h)); words.add(wordAt(g, w)); if (modifier) modifiers.add(modifier);
        }
      }
    };
    if (importExportKws.has(wordAt(g, h))) { named(h); for (const m of g.follow[h]) if (isWord(g.node[m])) named(m, wordAt(g, m)); }
  });
  for (const w of findWindows(g, [isWord, isWord, isWord], inRule)) if (g.first[g.root[w[0]]].includes(w[0]) && names(w[2]).length) {
    const row = w.map(p => wordAt(g, p));
    if (reservedWords.has(row[0]) && typeKeywords.includes(row[1]) && !rows.some(r => r.join() === row.join())) rows.push(row);
  }
  return { equals: words.size ? { heads: [...heads], modifiers: [...modifiers], words: [...words] } : null, rows };
}

/** The words of a declaration whose braces hold what the file itself holds (`namespace A { if (b) c(); }`), not members. */
export function statementBodyWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { declarations } = highlightFacts(grammar), entry = rootOfRule(g, grammar, findEntryRule(grammar)!);
  const held = new Set((g.first[entry] ?? []).flatMap(p => { const e = g.node[p]; return e.type === 'ref' ? [e.name] : []; }));
  return declarations.map(d => d.keyword).filter(w => g.first.some((first, r) => g.rootKind[r] === 'rule' && first.some(p => isLit(w)(g.node[p])
    && reachable(g, p, (e) => !isLit('{')(e), isLit('{')).some(b => g.follow[b].some(q => { const e = g.node[q]; return e.type === 'ref' && held.has(e.name); })))));
}

/** The modifiers of a member that is a block of statements (`static { … }`). */
export function blockMemberWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { prattRules } = analyzeGrammar(grammar);
  const block = (e: RuleExpr) => e.type === 'ref' && !prattRules.has(e.name) && ruleBeginsWith(grammar, e.name, isLit('{'));
  return [...new Set(findWindows(g, [isKeywordItem, block]).map(([w]) => wordAt(g, w)))].filter(w => isModifier(grammar.scopeOverrides, w));
}

/** The words that stand between an operand and what follows (`a as T`): one that is no reserved word is a name where no
 *  operand is. */
export function infixWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { typeRuleNames } = highlightFacts(grammar), { prattRules } = analyzeGrammar(grammar);
  const nameOf = (r: number) => grammar.rules[g.ruleIndex[r]].name, isSelf = (p: number) => { const e = g.node[p]; return e.type === 'ref' && e.name === nameOf(g.root[p]) && g.first[g.root[p]].includes(p); };
  const out = findWindows(g, [(e) => e.type === 'ref' && prattRules.has(e.name) && !typeRuleNames.has(e.name), (e) => isKeywordItem(e) || zeroWidthItem(e)], ruleRoots(g))
    .filter(([a]) => isSelf(a)).flatMap(([, b]) => reachable(g, b, zeroWidthItem, isKeywordItem)).map(p => wordAt(g, p));
  return [...new Set(out)];
}

/** The words that are no reserved ones and stand as keywords only right behind reserved words (`import source a from`), with
 *  these. A place behind a sign that makes a word of it (`import.source(a)`, placedWords.meta) has a rule of its own. */
export function wordsBehind(grammar: Grammar): Map<string, string[]> {
  const g = armGraph(grammar), { reservedWords, placedWords: { meta } } = highlightFacts(grammar), before = new Map<number, number[]>(), out = new Map<string, Set<string> | null>();
  g.follow.forEach((next, q) => { for (const p of next) before.set(p, [...before.get(p) ?? [], q]); });
  g.node.forEach((e, p) => {
    if (!isKeywordItem(e) || reservedWords.has(wordAt(g, p))) return;
    const word = wordAt(g, p), froms = [p], from: number[] = [];
    for (const at of froms) for (const q of before.get(at) ?? []) if (!zeroWidthItem(g.node[q])) from.push(q); else if (!froms.includes(q)) froms.push(q);
    if (from.length && from.every(q => meta.some(m => isLit(m.symbol)(g.node[q])))) return;
    const heads = from.length && !froms.some(q => g.first[g.root[p]].includes(q)) && from.every(q => isKeywordItem(g.node[q]) && reservedWords.has(wordAt(g, q))) ? from.map(q => wordAt(g, q)) : null, had = out.get(word);
    out.set(word, heads && had !== null ? new Set([...had ?? [], ...heads]) : null);
  });
  return new Map([...out].flatMap(([w, heads]) => heads ? [[w, [...heads]]] : []));
}

/** The keywords of a clause whose operand a `:` ends (`case a:`): the keyword begins an arm, an expression and the `:` follow. */
export function valueClauseWords(grammar: Grammar): string[] {
  const g = armGraph(grammar), { typeRuleNames } = highlightFacts(grammar), { prattRules } = analyzeGrammar(grammar);
  const inRule = (r: number) => g.rootKind[r] === 'rule' && !typeRuleNames.has(grammar.rules[g.ruleIndex[r]].name);
  return [...new Set(findWindows(g, [isKeywordItem, (e) => e.type === 'ref' && prattRules.has(e.name) && !typeRuleNames.has(e.name), isLit(':')], inRule)
    .filter(([w]) => g.first[g.root[w]].includes(w)).map(([w]) => wordAt(g, w)))];
}

/** The import keywords directly followed by the identifier, or by a rule that begins with it (a
 *  default-import binding: `import x from …`). */
export function defaultBindImportKeywords(grammar: Grammar): Set<string> {
  const g = armGraph(grammar);
  const { identToken, importStar: { importExportKws } } = highlightFacts(grammar);
  const out = new Set<string>();
  if (!identToken) return out;
  const startsWithIdent = (e: RuleExpr) => e.type === 'ref' && (e.name === identToken.name || ruleBeginsWith(grammar, e.name, (h) => h.type === 'ref' && h.name === identToken.name));
  for (const [a] of sortInArmOrder(g, findWindows(g, [(e) => e.type === 'literal' && importExportKws.has(e.value), startsWithIdent]))) out.add((g.node[a] as { value: string }).value);
  return out;
}


/** The positions of a root (a root's positions are consecutive). */
const rootPositions = (g: ArmGraph, r: number): number[] => {
  const to = r + 1 < g.rootFrom.length ? g.rootFrom[r + 1] : g.node.length;
  return Array.from({ length: to - g.rootFrom[r] }, (_, i) => g.rootFrom[r] + i);
};
const rootOfBody = (g: ArmGraph, body: RuleExpr): number => g.body.indexOf(body);



/** What may directly follow a place of the grammar: the literals and the tokens of the next items of
 *  its arm (through zero-width and empty ones) and, where the arm may end there, of what follows the
 *  uses of its rule. */
export interface FollowSet { literals: Set<string>; tokens: Set<string> }

/** Per keyword literal of the rules and per keyword operator: what may follow it where it is the
 *  keyword. A word followed by something else is not that keyword there: it is a name (`set:`,
 *  `const from = 1`, `(of, x)`, `else?: T`). `names`: what may follow an identifier. `members`: the words
 *  that are keywords after a `.` only (`new.target`). */
export function keywordFollowers(grammar: Grammar): { keywords: Map<string, FollowSet>; names: FollowSet; members: Set<string> } {
  const g = armGraph(grammar);
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const { tokenNames } = highlightFacts(grammar);
  const identifiers = new Set(grammar.tokens.filter(t => t.identifier).map(t => t.name));
  const ops = (position: string) => grammar.precs.flatMap(l => l.operators.filter(o => o.position === position).map(o => o.value));
  const opsOf: Record<string, string[]> = { op: ops('infix'), prefix: ops('prefix'), postfix: ops('postfix') };
  const zeroWidth = (e: RuleExpr) => ['sameLine', 'adjacent', 'noCommentBefore', 'noMultilineFlowBefore', 'notLeftLeaf', 'assignTarget', 'not'].includes(e.type);
  // the token references and the prefix operators that may begin an expression (refs followed at
  // start positions only)
  const firstMore = (e: RuleExpr, out: FollowSet, seen = new Set<string>()): void => {
    switch (e.type) {
      case 'prefix': for (const o of opsOf.prefix) out.literals.add(o); break;
      case 'ref':
        if (tokenNames.has(e.name)) out.tokens.add(e.name);
        else if (!seen.has(e.name) && byName.has(e.name)) { seen.add(e.name); firstMore(byName.get(e.name)!, out, seen); }
        break;
      case 'alt': for (const i of e.items) firstMore(i, out, seen); break;
      case 'seq': for (const i of e.items) { firstMore(i, out, seen); if (!ruleIsNullable(i, byName)) break; } break;
      case 'quantifier': case 'group': firstMore(e.body, out, seen); break;
      case 'sep': firstMore(e.element, out, seen); break;
    }
  };
  // where a root is used: a rule's references, a sep element's seps
  const uses: number[][] = g.body.map(() => []);
  const ruleRoot = new Map<string, number>(), sepRoot = new Map<RuleExpr, number>();
  g.body.forEach((b, r) => { if (g.rootKind[r] === 'rule') ruleRoot.set(grammar.rules[g.ruleIndex[r]].name, r); else sepRoot.set(b, r); });
  g.node.forEach((x, p) => {
    const r = x.type === 'ref' ? ruleRoot.get(x.name) : x.type === 'sep' ? sepRoot.get(x.element) : undefined;
    if (r !== undefined) uses[r].push(p);
  });
  const after = (p: number, f: FollowSet, seen: Set<number>): void => {
    if (seen.has(p)) return;
    seen.add(p);
    for (const n of g.follow[p]) {
      const x = g.node[n];
      if (zeroWidth(x)) { after(n, f, seen); continue; }
      for (const l of opsOf[x.type] ?? firstLiterals(x, byName)) f.literals.add(l);
      firstMore(x, f);
      if (ruleIsNullable(x, byName)) after(n, f, seen);
    }
    if (g.isLast[p]) for (const u of uses[g.root[p]]) {
      const x = g.node[u];
      if (x.type === 'sep') f.literals.add(x.delimiter);
      after(u, f, seen);
    }
  };
  // A word right after a member-access text (`import.source`, `new.target`) is a name there (the
  // member rule reads it), not the keyword: such an occurrence says nothing about what follows
  // the keyword.
  const member = new Set(highlightFacts(grammar).memberAccessTexts);
  const preds: number[][] = g.node.map(() => []);
  g.follow.forEach((ns, q) => { for (const n of ns) preds[n].push(q); });
  const atStart = new Set(g.first.flat());
  const afterMember = (p: number) => !atStart.has(p) && preds[p].length > 0
    && preds[p].every(q => { const x = g.node[q]; return x.type === 'literal' && member.has(x.value); });
  const alone = new Set<string>(), keywords = new Map<string, FollowSet>(), names: FollowSet = { literals: new Set(), tokens: new Set() }, nameSeen = new Set<number>();
  g.node.forEach((e, p) => {
    if (e.type === 'ref' && identifiers.has(e.name)) after(p, names, nameSeen);
    for (const k of e.type === 'literal' ? [e.value] : opsOf[e.type] ?? []) {
      if (!isKeywordLiteral(k)) continue;
      if (!keywords.has(k)) keywords.set(k, { literals: new Set(), tokens: new Set() });
      if (!afterMember(p)) { after(p, keywords.get(k)!, new Set()); alone.add(k); }
    }
  });
  return { keywords, names, members: new Set([...keywords.keys()].filter(k => !alone.has(k))) };
}

/** keywordFollowers as the highlighters test it: the keywords grouped by the characters after which
 *  the word can only be a name. `always`: characters that may begin what follows a name, and begin
 *  nothing that may follow the keyword. `ahead`: the same as a pattern (for Oniguruma and for
 *  JavaScript), with a member access that also begins a longer literal or a token that may follow
 *  the keyword (`...`, `.5`), and an operator that also begins a comment (`/`), told from it by the
 *  second character. */
export interface KeywordNameGroup { words: string[]; always: string[]; ahead: string }
export function keywordNameGroups(grammar: Grammar): KeywordNameGroup[] {
  const { keywords, names } = highlightFacts(grammar).keywordFollowers;
  const symbols = (f: FollowSet) => [...f.literals].filter(l => !isKeywordLiteral(l));
  const pattern = new Map(grammar.tokens.map(t => [t.name, t.pattern] as const));
  const access = highlightFacts(grammar).memberAccessTexts, inClass = (cs: string) => cs.replace(/[\[\]\\^-]/g, '\\$&');
  const starts = [...new Set(symbols(names).map(l => l[0]))].sort();
  const has = (set: CSet, u: number) => set.some(([lo, hi]) => lo <= u && u <= hi);
  // A word under which a module rule names an expression (`export default x`) is that keyword in the
  // module rules' lists of names too (`export { default, a as default }`): what follows a name of a
  // list tells nothing about such a word.
  const g = armGraph(grammar), { prattRules } = analyzeGrammar(grammar);
  const moduleWord = (e: RuleExpr) => e.type === 'literal' && (grammar.scopeOverrides.get(e.value) ?? []).some(sc => /^keyword\.control\.(import|export)/.test(sc));
  const exported = new Set(findWindows(g, [moduleWord, e => e.type === 'literal' && isKeywordLiteral(e.value), e => e.type === 'ref' && prattRules.has(e.name)]).map(([, q]) => (g.node[q] as { value: string }).value));
  const inList = new Set(findWindows(g, [e => e.type === 'sep']).filter(([q]) => g.first[g.root[q]].some(f => moduleWord(g.node[f])))
    .flatMap(([q]) => [(g.node[q] as { delimiter: string }).delimiter, ...g.follow[q].flatMap(n => { const x = g.node[n]; return x.type === 'literal' ? [x.value] : []; })]));
  const byKey = new Map<string, KeywordNameGroup>();
  for (const [word, f] of keywords) {
    const always: string[] = [], unless: string[] = [];
    for (const c of starts) {
      if (exported.has(word) && inList.has(c)) continue;
      const u = c.charCodeAt(0), literals = symbols(f).filter(l => l[0] === c);
      const seconds = [...f.tokens].filter(t => has(patternInfo(pattern.get(t)!).first, u)).map(t => continuesAt(pattern.get(t)!, u));
      // (a comment after the word says nothing about it)
      const comments = commentOpeners(grammar).filter(o => o[0] === c);
      if (comments.some(o => o.length === 1)) continue;
      if (!literals.length && !seconds.length && !comments.length) { always.push(c); continue; }
      // (a token that reads on at more than one range of visible ASCII leaves little to tell a name by)
      if ((literals.length || seconds.length) && !access.includes(c) || literals.includes(c) || seconds.some(s => s.length > 1 || s.some(([lo, hi]) => lo <= 32 || hi > 126))) continue;
      const then = [...[...literals, ...comments].map(l => l[1]), ...seconds.flat().flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => String.fromCharCode(lo + i)))];
      unless.push(`${escapeRegex(c)}(?![${inClass([...new Set(then)].sort().join(''))}])`);
    }
    if (!always.length && !unless.length) continue;
    const ahead = [...always.length ? [`[${inClass(always.join(''))}]`] : [], ...unless].join('|');
    (byKey.get(ahead) ?? byKey.set(ahead, { words: [], always, ahead: unless.length ? `(?:${ahead})` : ahead }).get(ahead)!).words.push(word);
  }
  return [...byKey.values()];
}

// ── Type positions ──

/** One TYPE POSITION of the grammar: a reference to a `@type` rule outside the `@type` rules, as a
 *  highlighter that sees only text reads it: what opens it, what stands before the opener, and
 *  what may follow the type there. Computed on the arm graph. */
export interface TypeContext {
  /** The rule whose arm holds the reference, and the reference's arm-graph position. */
  rule: string;
  position: number;
  /** The literal right before the reference (`:` `as` `=` `<` …). A reference that begins a
   *  `sep` element is opened by the sep's predecessor (the `<` of `'<', sep(Type, ','), '>'`).
   *  Null when no literal stands there. */
  opener: string | null;
  /** Per arm: the two items before the opener, nearest first, each its literal or `<Name>` (a
   *  token or rule reference, `<sameLine>` …): `['<Ident>', …]` for `x: T`. */
  left: string[][];
  /** The literals that may follow the type there, through rule ends (where the rule holding the
   *  reference may end, what follows its call sites), longest first. A `sep` element adds its
   *  delimiter; a precedence-operator item adds every binary operator. */
  closers: string[];
  /** The token references and zero-width items that may follow it (`<Template>`, `<sameLine>`). */
  closerTokens: string[];
  /** The delimiter when the reference is a whole `sep` element (`implements A, B`, `<A, B>`):
   *  after it another type of the list follows. */
  delimiter: string | null;
  /** The bracket whose list holds the reference's rule, when every call site of the rule is the
   *  element of a `sep` right after that bracket (`TypeParam` in `'<', sep(TypeParam, ','), '>'`):
   *  a reader of that bracket's list reads the position. */
  insideBracket: string | null;
  /** The closers that are also CONTINUERS of the type (TypeBody.continuers): there the text alone
   *  does not tell whether the type goes on. `type`: the parser reads the type on (a
   *  left-recursive arm of the type rule takes the literal with no lookahead guard: its longest
   *  reading); `closer`: the type goes on only inside a construct (a conditional type's `?` /
   *  `:`) or behind a lookahead, so a reader of the text that does not track it ends the type. */
  conflicts: { literal: string; reads: 'type' | 'closer' }[];
}

/** The words that are keywords in some places and names in others, by what stands right before them where they can only
 *  be the name: something an operand follows and the keyword never does (`= module`, `[as]`, `return out`, `=> of(`). The
 *  mirror of keywordFollowers. Types are left out: a type's words are read inside a type only. */
export interface NamesAfter { words: string[]; symbols: string[]; after: string[] }
export function namesAfter(grammar: Grammar): NamesAfter[] {
  const g = armGraph(grammar), { prattRules } = analyzeGrammar(grammar), types = highlightFacts(grammar).typeRuleNames;
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const)), ruleOf = (p: number) => grammar.rules[g.ruleIndex[g.root[p]]].name;
  const ops = (position: string) => grammar.precs.flatMap(l => l.operators.filter(o => o.position === position).map(o => o.value));
  const opsOf: Record<string, string[]> = { op: ops('infix'), prefix: ops('prefix'), postfix: ops('postfix') };
  const rootOf = new Map<string, number>(), sepRoot = new Map<RuleExpr, number>();
  g.body.forEach((b, r) => { if (g.rootKind[r] === 'rule') rootOf.set(grammar.rules[g.ruleIndex[r]].name, r); else sepRoot.set(b, r); });
  const rootAt = (x: RuleExpr) => x.type === 'ref' ? rootOf.get(x.name) : x.type === 'sep' ? sepRoot.get(x.element) : undefined;
  const uses: number[][] = g.body.map(() => []), firsts: number[][] = [], lasts: number[][] = [], preds: number[][] = g.node.map(() => []);
  g.node.forEach((x, p) => { const r = rootAt(x); if (r !== undefined) uses[r].push(p); });
  // What stands before what, on ONE line: an item that repeats stands before itself, and an arm that only a line's end or
  // the text behind it ends (`not(sameLine)`, a statement without its `;`) ends nothing here.
  const literalsOf = (e: RuleExpr): string[] => e.type === 'literal' ? [e.value] : e.type === 'alt' ? e.items.flatMap(literalsOf) : e.type === 'group' ? literalsOf(e.body) : [];
  const guards = new Map<number, string[]>();   // the words a `not` right before an item refuses there
  g.body.forEach((body, r) => {
    let next = g.rootFrom[r];
    type Part = { first: number[]; last: number[]; nullable: boolean };
    const link = (from: number[], to: number[]) => { for (const t of to) preds[t].push(...from); };
    const walk = (e: RuleExpr): Part => {
      switch (e.type) {
        case 'seq': return e.items.map(walk).reduce((a, b, i) => {
          const guard = e.items[i - 1];
          if (guard?.type === 'not') for (const p of b.first) guards.set(p, literalsOf(guard.body));
          link(a.last, b.first);
          return { first: a.nullable ? [...a.first, ...b.first] : a.first, last: b.nullable ? [...a.last, ...b.last] : b.last, nullable: a.nullable && b.nullable };
        }, { first: [], last: [], nullable: true });
        case 'alt': { const of = e.items.map(walk); return { first: of.flatMap(x => x.first), last: of.flatMap(x => x.last), nullable: of.some(x => x.nullable) }; }
        case 'group': return walk(e.body);
        case 'not': return { first: [], last: [], nullable: e.body.type !== 'sameLine' && !(e.body.type === 'not' && e.body.body.type === 'literal') };
        case 'quantifier': {
          const of = walk(e.body);
          if (e.kind !== '?') link(of.last, of.first);
          return e.kind === '+' ? of : { ...of, nullable: true };
        }
        default: return { first: [next], last: [next++], nullable: false };
      }
    };
    const whole = walk(body);
    firsts.push(whole.first); lasts.push(whole.last);
  });
  const empty = (x: RuleExpr) => zeroWidthItem(x) || x.type === 'assignTarget' || ruleIsNullable(x, byName);
  // the literals an item may end with (a type's own are read in its region)
  const ends = (p: number, out: Set<string>, seen: Set<number>): void => {
    if (seen.has(p)) return;
    seen.add(p);
    const x = g.node[p], r = rootAt(x);
    for (const l of x.type === 'literal' ? [x.value] : opsOf[x.type] ?? []) out.add(l);
    if (r !== undefined && !(x.type === 'ref' && types.has(x.name))) for (const l of lasts[r]) ends(l, out, seen);
    if (empty(x)) for (const q of preds[p]) ends(q, out, seen);
  };
  const endsOf = new Map<number, Set<string>>();
  // the literals that may stand right before a place (at the start of an arm: before the uses of its rule)
  const before = (p: number, out: Set<string>, seen: Set<number>): void => {
    if (seen.has(p)) return;
    seen.add(p);
    for (const q of preds[p]) {
      if (!endsOf.has(q)) { const of = new Set<string>(); ends(q, of, new Set()); endsOf.set(q, of); }
      for (const l of endsOf.get(q)!) out.add(l);
      if (empty(g.node[q])) before(q, out, seen);
    }
    if (firsts[g.root[p]].includes(p)) for (const u of uses[g.root[p]]) {
      const x = g.node[u];
      if (types.has(ruleOf(u))) continue;
      if (x.type === 'sep') out.add(x.delimiter);
      before(u, out, seen);
    }
  };
  // The words an expression refuses as its name are no names (`if`).
  const identifiers = new Set(grammar.tokens.filter(t => t.identifier).map(t => t.name)), refused = new Set<string>();
  const atoms = (e: RuleExpr): void => {
    if (e.type === 'alt') e.items.forEach(atoms);
    else if (e.type === 'group') atoms(e.body);
    else if (e.type === 'seq' && e.items.at(-1)?.type === 'ref' && identifiers.has((e.items.at(-1) as { name: string }).name) && e.items.slice(0, -1).every(i => i.type === 'not')) for (const i of e.items) if (i.type === 'not') literalsOf(i.body).forEach(l => refused.add(l));
  };
  for (const r of prattRules) if (byName.has(r)) atoms(byName.get(r)!);
  // Nor are those a rule of their own draws where they are keywords, and those that are one after a `.` only.
  const { keywordFollowers: { members }, alwaysBeforeString, importStar: { phaseModsByKw } } = highlightFacts(grammar);
  const placed = new Set([...members, ...[...phaseModsByKw.values()].flat(), ]);
  const isName = (k: string) => !refused.has(k) && !placed.has(k) && !alwaysBeforeString(k) && /^(?:keyword|storage)\./.test(getScope(grammar.scopeOverrides, k) ?? 'keyword.');
  const operand = new Set<string>(), seen = new Set<number>(), keywords = new Map<string, Set<string>>();
  g.node.forEach((e, p) => {
    if (types.has(ruleOf(p))) return;
    if (e.type === 'ref' && prattRules.has(e.name)) before(p, operand, seen);
    for (const k of e.type === 'literal' ? [e.value] : opsOf[e.type] ?? []) if (isKeywordLiteral(k) && isName(k)) before(p, keywords.get(k) ?? keywords.set(k, new Set()).get(k)!, new Set());
  });
  // (a sign that ends a comment too tells nothing)
  const commentEnds = (highlightFacts(grammar).regexLiteral?.blockComments ?? []).map(c => c.end.replaceAll('\\', ''));
  const byText = new Map<string, string[]>(), last = (l: string) => l[l.length - 1];
  const signs = [...operand].filter(l => !isKeywordLiteral(l) && !commentEnds.some(e => e.endsWith(l)));
  // (nor does a word where any may be the name before the keyword: `export { default as a }`)
  const anyName = (k: string, w: string) => g.node.some((e, p) => (e.type === 'literal' ? [e.value] : opsOf[e.type] ?? []).includes(k) && !types.has(ruleOf(p))
    && preds[p].some(q => { const x = g.node[q]; return x.type === 'ref' && identifiers.has(x.name) && !guards.get(q)?.includes(w); }));
  for (const [word, texts] of keywords) {
    const free = signs.filter(l => ![...texts].some(t => t.endsWith(l)));
    // (a last sign that every such text may have stands for all of them)
    const whole = new Set(free.map(last).filter(c => ![...texts, ...signs.filter(l => !free.includes(l))].some(t => last(t) === c)));
    for (const t of new Set([...free.map(l => whole.has(last(l)) ? last(l) : l), ...[...operand].filter(l => isKeywordLiteral(l) && refused.has(l) && !texts.has(l) && !anyName(word, l))])) (byText.get(t) ?? byText.set(t, []).get(t)!).push(word);
  }
  // Two groups and no more: the texts that tell (nearly) every word, and those that tell most words (a bracket, which a
  // modifier follows too), each for the words that all its texts tell. A list of words for every text costs an engine four
  // times what the rule is worth, and a text that tells of a few words only is asked for at every other word.
  const all = [...new Set([...byText.values()].flat())].sort(), told = (from: number, to: number): NamesAfter => {
    const texts = [...byText].filter(([, words]) => words.length >= from * all.length && words.length < to * all.length);
    return { words: all.filter(w => texts.every(([, words]) => words.includes(w))), symbols: longestFirstOf(texts.map(([t]) => t).filter(t => !isKeywordLiteral(t))), after: texts.map(([t]) => t).filter(isKeywordLiteral).sort() };
  };
  return [told(0.9, 2), told(0.5, 0.9)].filter(({ words, symbols, after }) => words.length && symbols.length + after.length);
}

/** The words an expression follows and a type never does (`return`, `case`). */
export function valueOnlyWords(grammar: Grammar): string[] {
  const { typeContexts: { sites }, typeBody: body } = highlightFacts(grammar), { prattRules } = analyzeGrammar(grammar), g = armGraph(grammar);
  const words = new Set(grammar.precs.flatMap(l => l.operators.filter(o => o.position === 'prefix' && isKeywordLiteral(o.value)).map(o => o.value)));
  g.node.forEach((e, v) => { if (e.type === 'literal' && isKeywordLiteral(e.value) && reachable(g, v, zeroWidthItem, x => x.type === 'ref' && prattRules.has(x.name)).length) words.add(e.value); });
  const ofType = new Set([...sites.map(s => s.opener), ...body?.continuers ?? [], ...body?.starts ?? []]);
  return [...words].filter(w => !ofType.has(w));
}

/** The words a `*` stands behind as the mark of a generator, and is no product: before what is yielded (`yield *a`), and
 *  behind the word that also stands before an arrow function (`async *m() {}`). */
export function generatorWords(grammar: Grammar): string[] {
  const { arrowParamPrefixWords } = highlightFacts(grammar), { prattRules } = analyzeGrammar(grammar), g = armGraph(grammar), words = new Set<string>();
  const isValue = (e: RuleExpr) => e.type === 'ref' && prattRules.has(e.name);
  g.node.forEach((e, n) => {
    if (isKeywordItem(e) && reachable(g, n, zeroWidthItem, isLit('*')).some(star => arrowParamPrefixWords.includes(e.value) || g.follow[star].some(p => isValue(g.node[p])))) words.add(e.value);
  });
  return [...words];
}

/** Words that are not reserved, and the operators written as a word that none of them can stand before where it is a
 *  keyword: the word is a name there (`type as T`, `target instanceof V`, `for (const type of …)`).
 *  An operand has to follow the operator (`type as = …` declares `as`). */
export function namesBeforeWords(grammar: Grammar): { words: string[]; operators: string[] }[] {
  const { keywordFollowers: { keywords, names, members }, reservedWords, loopConnectorKeywords } = highlightFacts(grammar), { prattRules } = analyzeGrammar(grammar), g = armGraph(grammar);
  const isValue = (e: RuleExpr) => e.type === 'ref' && prattRules.has(e.name), isWord = (e: RuleExpr) => e.type === 'literal' && isKeywordLiteral(e.value);
  const identifiers = new Set(grammar.tokens.filter(t => t.identifier).map(t => t.name)), isOperand = (e: RuleExpr) => isValue(e) || (e.type === 'ref' && identifiers.has(e.name));
  const infix = new Set([...findWindows(g, [isValue, isWord]).map(([, w]) => (g.node[w] as { value: string }).value), ...grammar.precs.flatMap(l => l.operators.filter(o => o.position === 'infix' && isKeywordLiteral(o.value)).map(o => o.value)), ...loopConnectorKeywords]);
  const all = [...infix].filter(o => names.literals.has(o)), groups = new Map<string, { words: string[]; operators: string[] }>();
  for (const [word, follow] of keywords) {
    if (reservedWords.has(word) || members.has(word) || infix.has(word) || getScope(grammar.scopeOverrides, word)?.startsWith('constant.')) continue;
    // (`{ type as }` may be followed by the operator's word as a name: then no operand follows that)
    const operators = all.filter(o => !follow.literals.has(o) || !findWindows(g, [isLit(word), isLit(o), isOperand]).length), key = operators.join(' ');
    if (operators.length) (groups.get(key) ?? groups.set(key, { words: [], operators }).get(key)!).words.push(word);
  }
  return [...groups.values()];
}

/** What is known of a type's own text: the literals that may follow a COMPLETE type at bracket
 *  depth 0 (after a `@type` reference, or after an item an arm of a type rule may end with: never
 *  the FIRST of a type, which follows only an operator), and of those the ones a left-recursive
 *  arm reads with no lookahead guard after it (see `unguarded` in typeBody). */
export interface TypeBody {
  continuers: string[];
  unguarded: string[];
  /** The literals a type may begin with (the type rules' literal FIRST). */
  starts: string[];
  /** The keywords of a type followed by a rule that is no type (`typeof` before `TypeofRef`:
   *  a value's name, `typeof a.b`). */
  valueAfter: string[];
}

const OPEN_CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };
const zeroWidthItem = (e: RuleExpr) => ['sameLine', 'adjacent', 'noCommentBefore', 'noMultilineFlowBefore', 'notLeftLeaf'].includes(e.type);
const longestFirstOf = (xs: Iterable<string>) => [...new Set(xs)].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));

/** typeBody: see TypeBody. Null without `@type` rules. */
export function typeBody(grammar: Grammar): TypeBody | null {
  const types = highlightFacts(grammar).typeRuleNames;
  if (!types.size) return null;
  const g = armGraph(grammar);
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const isTypeRef = (e: RuleExpr) => e.type === 'ref' && types.has(e.name);
  const closeSet = new Set(Object.values(OPEN_CLOSE));
  const cont = new Set<string>();
  // the literal FIRST of the item at q, through zero-width items
  const firstLits = (q: number, seen = new Set<number>()): void => {
    if (seen.has(q)) return;
    seen.add(q);
    const x = g.node[q];
    if (zeroWidthItem(x)) { for (const n of g.follow[q]) firstLits(n, seen); return; }
    for (const l of firstLiterals(x, byName)) cont.add(l);
  };
  g.rootKind.forEach((kind, r) => {
    if (kind !== 'rule' || !types.has(grammar.rules[g.ruleIndex[r]].name)) return;
    const seen = new Set<string>();
    const todo: [number, number][] = g.first[r].map(p => [p, 0]);
    while (todo.length) {
      const [p, d] = todo.pop()!;
      const key = `${p},${d}`;
      if (seen.has(key) || d > 8) continue;
      seen.add(key);
      const e = g.node[p];
      const d2 = e.type === 'literal' && OPEN_CLOSE[e.value] ? d + 1 : e.type === 'literal' && closeSet.has(e.value) && d > 0 ? d - 1 : d;
      if (d2 === 0 && (isTypeRef(e) || g.isLast[p])) for (const q of g.follow[p]) firstLits(q);
      for (const q of g.follow[p]) todo.push([q, d2]);
    }
  });
  // a left-recursive arm of a type rule (`[$, …]`): the literal after the self-reference (through
  // zero-width items), unguarded unless a `not` lookahead after it rejects what begins an operand
  // (a token: `T ?` before a type start is no postfix `T?`; `not('|')` after a `|` rejects none)
  const { tokenNames } = highlightFacts(grammar);
  const rejectsOperand = (e: RuleExpr | undefined): boolean => {
    if (e?.type !== 'not') return false;
    const toks = new Set<string>();
    const walk = (x: RuleExpr, seen: Set<string>): void => {
      if (x.type === 'ref' && tokenNames.has(x.name)) toks.add(x.name);
      else if (x.type === 'ref' && byName.has(x.name) && !seen.has(x.name)) { seen.add(x.name); walk(byName.get(x.name)!, seen); }
      else if (x.type === 'alt') x.items.forEach(i => walk(i, seen));
      else if (x.type === 'seq' && x.items.length) walk(x.items[0], seen);
      else if (x.type === 'group' || x.type === 'quantifier') walk(x.body, seen);
    };
    walk(e.body, new Set());
    return toks.size > 0;
  };
  const unguarded = new Set<string>();
  for (const name of types) {
    const body = byName.get(name)!;
    for (const arm of body.type === 'alt' ? body.items : [body]) {
      const items = arm.type === 'seq' ? arm.items : [arm];
      let i = 0;
      while (i < items.length && zeroWidthItem(items[i])) i++;
      if (!(items[i] && isTypeRef(items[i]))) continue;
      i++;
      while (i < items.length && zeroWidthItem(items[i])) i++;
      const lit = items[i];
      if (lit?.type === 'literal' && !rejectsOperand(items[i + 1])) unguarded.add(lit.value);
    }
  }
  const valueAfter = new Set<string>();
  for (const name of types) {
    const body = byName.get(name)!;
    for (const arm of body.type === 'alt' ? body.items : [body]) {
      const items = arm.type === 'seq' ? arm.items : [];
      items.forEach((x, i) => {
        const y = items[i + 1];
        if (x.type === 'literal' && isKeywordLiteral(x.value) && y?.type === 'ref' && byName.has(y.name) && !types.has(y.name)) valueAfter.add(x.value);
      });
    }
  }
  const starts = new Set<string>();
  for (const name of types) for (const l of firstLiterals(byName.get(name)!, byName)) starts.add(l);
  return { continuers: longestFirstOf(cont), unguarded: longestFirstOf([...unguarded].filter(l => cont.has(l))), starts: longestFirstOf(starts), valueAfter: [...valueAfter].sort() };
}

/** The keys of an object: `key colon value` as the element of a list in braces, or null.
 *  - `before`, the text a key stands after on its line, besides nothing: the brace and the separators.
 *  - `tokens`, the keys that are one token and no identifier (a string, a number); `computed`, the
 *    brackets around a key that is an expression.
 *  - `noValue`, the reserved words no value begins with: a name before a colon and one of them is a label;
 *  - `listWords`, the words before a list of keys and values that is no object (`with { type: 'json' }`). */
export interface ObjectKeys { colons: string[]; before: string[]; tokens: string[]; computed: { open: string; close: string }[]; noValue: string[]; listWords: string[] }
export function objectKeys(grammar: Grammar): ObjectKeys | null {
  const { identToken, expressionKeywords, reservedWords } = highlightFacts(grammar);
  if (!identToken) return null;
  const g = armGraph(grammar), byName = new Map(grammar.rules.map(r => [r.name, r.body] as const)), { prattRules } = analyzeGrammar(grammar);
  // the forms a name has: its rule's alternatives, or the identifier alone
  const forms = (e: RuleExpr): RuleExpr[] => e.type === 'alt' ? e.items.flatMap(forms) : e.type === 'group' ? forms(e.body) : [e];
  const isIdent = (e: RuleExpr) => e.type === 'ref' && e.name === identToken.name;
  const formsOf = (e: RuleExpr) => isIdent(e) ? [e] : e.type === 'ref' && byName.has(e.name) && !prattRules.has(e.name) ? forms(byName.get(e.name)!) : [];
  const colons = new Set<string>(), before = new Set<string>(), tokens = new Set<string>(), computed = new Map<string, { open: string; close: string }>();
  const literal = new Set(grammar.tokens.filter(t => t.string || /(^|\.)numeric/.test(t.scope ?? '')).map(t => t.name));
  for (const [open, list] of findWindows(g, [isLit('{'), e => e.type === 'sep'])) {
    const { element, delimiter } = g.node[list] as RuleExpr & { type: 'sep' };
    if (element.type !== 'ref') continue;
    for (const [key, colon] of findWindows(g, [e => formsOf(e).some(isIdent), e => e.type === 'literal' && !isKeywordLiteral(e.value), e => e.type === 'ref' && prattRules.has(e.name)], r => g.rootKind[r] === 'rule' && grammar.rules[g.ruleIndex[r]].name === element.name)) {
      if (g.isLast[key]) continue;   // a name that may stand alone is a variable, and what follows it its default (`{ a = 1 }`)
      colons.add((g.node[colon] as { value: string }).value); before.add((g.node[open] as { value: string }).value); before.add(delimiter);
      for (const f of formsOf(g.node[key])) {
        if (f.type === 'ref' && literal.has(f.name)) tokens.add(f.name);
        const [a, b] = f.type === 'seq' ? [f.items[0], f.items[f.items.length - 1]] : [];
        if (a?.type === 'literal' && b?.type === 'literal' && !isKeywordLiteral(a.value) && a.value !== b.value) computed.set(a.value, { open: a.value, close: b.value });
      }
    }
  }
  // (in the order of `scopes`; an operator's word begins one: `await x`)
  const operators = new Set(grammar.precs.flatMap(l => l.operators.map(o => o.value)));
  const noValue = [...grammar.scopeOverrides.keys()].filter(k => reservedWords.has(k) && !expressionKeywords.has(k) && !operators.has(k));
  const listWords = new Set(findWindows(g, [e => e.type === 'literal' && isKeywordLiteral(e.value), isLit('{'), isIdent, e => e.type === 'literal' && colons.has(e.value)]).map(([w]) => (g.node[w] as { value: string }).value));
  return colons.size ? { colons: [...colons], before: [...before], tokens: [...tokens], computed: [...computed.values()], noValue, listWords: [...listWords] } : null;
}

/** The words a statement of one line may stand below, indented (an editor's Enter): `paren`, a head with its parentheses
 *  (`if (x)`, `for (…)`), and `bare` (`else`); and the words a list of statements stands below: `clause`, with something between
 *  it and its colon (`case 1:`), and `clauseBare` (`default:`). `colon` is that literal. `arrow`: a function's body may follow `=>`. */
export interface LineHeads { paren: string[]; bare: string[]; clause: string[]; clauseBare: string[]; colon: string; arrow: boolean }
export function lineHeads(grammar: Grammar): LineHeads {
  const g = armGraph(grammar);
  const paren = new Set<string>(), bare = new Set<string>(), clause = new Set<string>(), clauseBare = new Set<string>(), statements = new Set<string>();
  let colon = '';
  const refs = (from: number): string[] => g.follow[from].flatMap(n => { const e = g.node[n]; return e.type === 'ref' ? [e.name] : []; });
  g.first.forEach((ps, root) => {
    if (g.rootKind[root] !== 'rule') return;
    for (const p of ps) if (isKeywordItem(g.node[p])) {
      const word = wordAt(g, p), opened = reachable(g, p, isKeywordItem, isLit('('));
      // the parentheses, then a statement: what the word itself begins
      for (const c of opened.flatMap(o => reachable(g, o, () => true, isLit(')')))) for (const r of refs(c)) if (ruleBeginsWith(grammar, r, isLit(word))) { paren.add(word); statements.add(r); }
    }
  });
  for (const [w] of findWindows(g, [isKeywordItem, e => e.type === 'ref' && statements.has(e.name)])) bare.add(wordAt(g, w));
  // the statements behind a colon that may have none (`case 1:`, unlike a label), and the word that begins the arm
  const isStatement = (e: RuleExpr) => e.type === 'ref' && [...paren].some(w => ruleBeginsWith(grammar, e.name, isLit(w)));
  g.first.forEach((ps, root) => {
    if (g.rootKind[root] !== 'rule') return;
    for (const p of ps) if (isKeywordItem(g.node[p])) for (const c of [...(g.follow[p]), ...reachable(g, p, e => e.type !== 'literal' || e.value === ',', e => e.type === 'literal' && !isKeywordLiteral(e.value))]) {
      const e = g.node[c];
      if (e.type !== 'literal' || isKeywordLiteral(e.value) || !g.isLast[c] || !g.follow[c].some(n => isStatement(g.node[n]))) continue;
      colon = e.value;
      (g.follow[p].includes(c) ? clauseBare : clause).add(wordAt(g, p));
    }
  });
  return { paren: [...paren], bare: [...bare], clause: [...clause], clauseBare: [...clauseBare], colon, arrow: hasBareArrowParam(grammar) || hasParenArrowParams(grammar) };
}

/** A keyword that a `:` follows both where it is the keyword (`default:` of a switch) and where it is
 *  a key (`{ default: 1 }`). `heads` are the keywords of the statement whose body holds such clauses (`switch`): a
 *  highlighter with regions knows the body by it. For one without, what the word's own line shows:
 *  - `inList`, what stands before a key: the separator or the opening bracket of a list of keyed
 *    elements. No clause can stand after either, but for a bracket that opens the body the keyword
 *    stands in: `inBody` (`) {` of `switch (x) {`).
 *  - `ahead`, what follows a key that begins its line, where nothing before it tells: its value and the
 *    separator end the line, or the value begins with a literal, or with an object whose first key is
 *    there. A statement can be written so and does nothing. An object opened at the end of the line
 *    (`default: {`) may be a block, so there the word stays the keyword.
 *  All but `words` are patterns for Oniguruma and for JavaScript, those before the word of a fixed length each. */
export interface ClauseKeys { words: string[]; heads: string[]; colon: string; inList: string[]; inBody: string[]; ahead: string }
export function clauseKeys(grammar: Grammar): ClauseKeys | null {
  const keys = highlightFacts(grammar).objectKeys;
  if (!keys) return null;
  const g = armGraph(grammar);
  const preds: number[][] = g.node.map(() => []);
  g.follow.forEach((ns, q) => { for (const n of ns) preds[n].push(q); });
  const words = new Set<string>(), heads = new Set<string>(), bodies = new Set<string>(), colons = new Set<string>();
  for (const [w, c] of findWindows(g, [e => e.type === 'literal' && isKeywordLiteral(e.value), e => e.type === 'literal' && !isKeywordLiteral(e.value)])) {
    const colon = (g.node[c] as { value: string }).value, root = g.root[w];
    if (g.rootKind[root] !== 'rule' || !g.first[root].includes(w)) continue;
    // the brackets of the bodies the clause stands in
    const rule = grammar.rules[g.ruleIndex[root]].name;
    const opened = g.node.flatMap((e, p) => e.type === 'ref' && e.name === rule ? openedBefore(p) : []);
    if (!opened.length || !keys.colons.includes(colon)) continue;
    words.add((g.node[w] as { value: string }).value); colons.add(colon);
    for (const o of opened) for (const h of g.first[g.root[o]]) if (isKeywordItem(g.node[h]) && reachable(g, h, () => true, e => e === g.node[o]).length) heads.add(wordAt(g, h));
    for (const o of opened) for (const q of preds[o]) { const x = g.node[q]; if (x.type === 'literal') bodies.add(x.value); }
  }
  if (!words.size) return null;
  const any = (xs: Iterable<string>) => [...xs].map(escapeRegex).join('|'), one = (xs: Set<string>) => xs.size > 1 ? `(?:${any(xs)})` : any(xs);
  const c = one(colons), sep = one(new Set(keys.before.filter(b => b !== '{')));
  const quotes = grammar.tokens.filter(t => t.string || t.template).flatMap(t => t.template ? [t.template.open] : tokenPatternStringDelimiters(t));
  const constants = [...grammar.scopeOverrides].filter(([k, ss]) => isKeywordLiteral(k) && ss.some(x => x.startsWith('constant.language'))).map(([k]) => k);
  const spaced = (before: string[]) => [...before, ...before.map(b => `${b}\\s`)];
  const wholeWord = (ks: string[]) => ks.length ? [`(?:${ks.join('|')})\\b`] : [];
  const literal = [...[...new Set(quotes)].map(escapeRegex), '-?[0-9]', ...wholeWord(constants), `\\{\\s*\\w+\\s*${c}`];
  const noValue = [...wholeWord(keys.noValue), ...commentOpeners(grammar).map(escapeRegex)];
  return {
    words: [...words],
    heads: [...heads],
    colon: c,
    inList: spaced([...keys.before].sort((a, b) => Number(a === '{') - Number(b === '{')).map(escapeRegex)),
    inBody: spaced([...bodies].map(escapeRegex).flatMap(b => [`${b}\\{`, `${b} \\{`])),
    ahead: `(?=\\s*${c}(?:\\s*(?:${literal.join('|')})|${noValue.length ? `(?!\\s*(?:${noValue.join('|')}))` : ''}.*${sep}\\s*(?:${['$', ...commentOpeners(grammar).map(escapeRegex)].join('|')})))`,
  };
  function openedBefore(from: number): number[] {
    const out: number[] = [], seen = new Set<number>(), stack = [from];
    while (stack.length) for (const q of preds[stack.pop()!]) {
      if (seen.has(q)) continue;
      seen.add(q);
      const e = g.node[q];
      if (e.type !== 'literal') stack.push(q); else if (e.value === '{') out.push(q);
    }
    return out;
  }
}

/** The type positions of a grammar, and the keywords that open one (see TypeContext). */
export interface TypeContexts {
  sites: TypeContext[];
  /** Each keyword opener (`as`, `satisfies`, `is`, `implements` …) and, where the word stands in
   *  an arm without a type after it (`import * as ns from`, `{ a as b }`), the literals that may
   *  follow the item after it there (`from`, `,`, `}`): a reader that cannot tell the two arms
   *  apart ends the type at them. `ambiguous`: somewhere the word is followed by a rule (an
   *  expression: `class A extends B`), not one token, so its text does not tell a type. */
  openerWords: { word: string; elsewhere: string[]; ambiguous: boolean }[];
}

/** typeContexts: see TypeContexts. Empty without `@type` rules. */
export function typeContexts(grammar: Grammar): TypeContexts {
  const body = highlightFacts(grammar).typeBody;
  if (!body) return { sites: [], openerWords: [] };
  const { tokenNames, typeRuleNames: types } = highlightFacts(grammar);
  const g = armGraph(grammar);
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const binary = grammar.precs.flatMap(l => l.operators.filter(o => o.position === 'infix').map(o => o.value));
  const ruleOf = (r: number) => grammar.rules[g.ruleIndex[r]].name;
  const preds: number[][] = g.node.map(() => []);
  g.follow.forEach((ns, q) => { for (const n of ns) preds[n].push(q); });
  const show = (e: RuleExpr) => e.type === 'literal' ? e.value : e.type === 'ref' ? `<${e.name}>` : `<${e.type}>`;
  type F = { lits: Set<string>; toks: Set<string> };
  const merge = (a: F, b: F) => { for (const l of b.lits) a.lits.add(l); for (const t of b.toks) a.toks.add(t); };
  // Binding powers (the Pratt reading of the grammar, grammar-analysis' ladders): a reference to a
  // Pratt rule is read at a minimum binding power (an `atLevel` group's, a trailing self operand's
  // rbp, else 0), and a read at bp m ends only after arms that bind there: a LED whose lbp > m, a
  // capped NUD (`capExpr`) whose cap > m. So the climb out of a rule end carries `bound`, the
  // least lbp / cap of the arms of the read it ends (Infinity: none binds less than any bp), and a
  // call site admits it only when bound > its bp: the type that ends `y as T` does not end an
  // `atLevel('++', Expr)` read (`@ y as T {` is no decorator before `{`), nor `!`'s operand. The
  // bound is the arm's own (the read's earlier arms bound at least as tightly), never below the
  // truth, so a follower is dropped only where no reading has it.
  const an = analyzeGrammar(grammar);
  const atLevelOf = new Map<RuleExpr, number>();
  const findAtLevel = (e: RuleExpr): void => {
    if (e.type === 'group' && e.atLevel !== undefined) atLevelOf.set(e.body, an.atLevelBp(e)!);
    if (e.type === 'seq' || e.type === 'alt') e.items.forEach(findAtLevel);
    else if (e.type === 'group' || e.type === 'quantifier' || e.type === 'not') findAtLevel(e.body);
    else if (e.type === 'sep') findAtLevel(e.element);
  };
  for (const r of grammar.rules) findAtLevel(r.body);
  // per position of a Pratt rule's body: the arm (top-level alternative) holding it, by the arm
  // graph's numbering (a position per item, in order; a `not` holds none)
  const leaves = (e: RuleExpr): number => e.type === 'seq' || e.type === 'alt' ? e.items.reduce((n, i) => n + leaves(i), 0)
    : e.type === 'group' || e.type === 'quantifier' ? leaves(e.body) : e.type === 'not' ? 0 : 1;
  const armOf: (RuleExpr | undefined)[] = [];
  g.rootKind.forEach((k, r) => {
    const rule = grammar.rules[g.ruleIndex[r]];
    if (k !== 'rule' || !an.prattRules.has(rule.name)) return;
    let at = g.rootFrom[r];
    for (const arm of rule.body.type === 'alt' ? rule.body.items : [rule.body]) for (let n = leaves(arm); n > 0; n--) armOf[at++] = arm;
    if (at !== (g.rootFrom[r + 1] ?? g.node.length)) throw new Error(`typeContexts: the arms of rule ${rule.name} do not number its arm-graph positions`);
  });
  const ledOf = new Map<RuleExpr, RuleExpr[]>();
  for (const { leds } of an.prattClassified.values()) for (const l of leds) ledOf.set(l.expr, l.items);
  const lbpOfOps = (ops: ReadonlyMap<string, OpInfo>, pos: string, admit: (o: OpInfo) => boolean) =>
    Math.max(-Infinity, ...[...ops.values()].filter(o => o.position === pos && admit(o)).map(o => o.lbp));
  // what a call site s admits of a read that ends with `bound`, and the bound of the read s's arm
  // then ends (null: s does not admit it)
  const climb = (s: number, bound: number): number | null => {
    const e = g.node[s], arm = armOf[s];
    const lvl = atLevelOf.get(e);
    if (lvl !== undefined && bound <= lvl) return null;
    if (arm === undefined || !g.isLast[s]) return Infinity;
    const name = ruleOf(g.root[s]), ladder = an.ladderOf(name);
    const items = arm.type === 'seq' ? arm.items : [arm];
    const trailingSelf = lvl === undefined && e.type === 'ref' && e.name === name && items[items.length - 1] === e;
    const led = ledOf.get(arm);
    if (led) {
      if (led[0]?.type === 'op') {   // `[$, op, $]`: some infix operator whose rbp the read passes
        const l = lbpOfOps(ladder.opTable, 'infix', o => !trailingSelf || bound > o.rbp);
        return l === -Infinity ? null : l;
      }
      if (led[0]?.type === 'postfix') return lbpOfOps(ladder.opTable, 'postfix', () => true);
      const conn = ledConnector(led);
      const lp = conn === null ? undefined : ladder.ledPrecByConnector.get(conn);
      if (trailingSelf && lp?.rhsBp != null && bound <= lp.rhsBp) return null;
      return lp?.lbp ?? Infinity;
    }
    if (trailingSelf && items[0]?.type === 'prefix') {   // `[prefix, $]`: some prefix operator's rbp
      if (![...ladder.prefixOps.values()].some(o => bound > o.rbp)) return null;
    } else if (trailingSelf && items[0]?.type === 'literal') {
      const nbp = ladder.nudOperandBp.get(items[0].value);
      if (nbp !== undefined && bound <= nbp) return null;
    }
    return ladder.nudCapOf(arm) ?? Infinity;
  };
  // where a root may end: what follows its call sites (a rule's references, a sep element's sep)
  const followOfRoot = (r: number, bound: number, seen: Set<string>): F => {
    const out: F = { lits: new Set(), toks: new Set() };
    const key = `${r}:${bound}`;
    if (seen.has(key)) return out;
    seen.add(key);
    const sep = g.rootKind[r] === 'sep' ? g.body[r] : null, name = ruleOf(r);
    g.node.forEach((e, p) => {
      if (sep ? !(e.type === 'sep' && e.element === sep) : !(e.type === 'ref' && e.name === name)) return;
      const next = climb(p, bound);
      if (next === null) return;
      if (e.type === 'sep') out.lits.add(e.delimiter);
      merge(out, followOf(p, seen, next));
    });
    return out;
  };
  const followOf = (p: number, seen: Set<string>, bound = climb(p, Infinity)!): F => {
    const out: F = { lits: new Set(), toks: new Set() };
    const visit = (q: number) => {
      const x = g.node[q];
      if (x.type === 'op') for (const o of binary) out.lits.add(o);
      else if (x.type === 'literal') out.lits.add(x.value);
      else if ((x.type === 'ref' && !tokenNames.has(x.name)) || x.type === 'sep') for (const l of firstLiterals(x, byName)) out.lits.add(l);
      else out.toks.add(show(x));
      if (zeroWidthItem(x)) for (const n of g.follow[q]) visit(n);
    };
    for (const q of g.follow[p]) visit(q);
    if (g.isLast[p]) merge(out, followOfRoot(g.root[p], bound, seen));
    return out;
  };
  // the positions that may stand right before q, through zero-width items and root starts (a
  // root's first item: what stands before its call sites; a sep element's: before the sep, or its
  // delimiter)
  const callSites: number[][] = g.body.map(() => []);
  const rootOfRule = new Map<string, number>();
  g.rootKind.forEach((k, r) => { if (k === 'rule') rootOfRule.set(ruleOf(r), r); });
  const sepRoot = new Map(g.body.map((b, r) => [b, r] as const));
  g.node.forEach((x, s) => {
    if (x.type === 'sep' && sepRoot.has(x.element)) callSites[sepRoot.get(x.element)!].push(s);
    else if (x.type === 'ref' && rootOfRule.has(x.name)) callSites[rootOfRule.get(x.name)!].push(s);
  });
  const beforeMemo = new Map<number, number[]>();
  const before = (q0: number): number[] => {
    const hit = beforeMemo.get(q0);
    if (hit) return hit;
    const out = new Set<number>(), seen = new Set<number>();
    const walk = (q: number) => {
      if (seen.has(q)) return;
      seen.add(q);
      if (g.first[g.root[q]].includes(q)) for (const s of callSites[g.root[q]]) walk(s);
      for (const b of preds[q]) { if (zeroWidthItem(g.node[b])) walk(b); else out.add(b); }
    };
    walk(q0);
    const res = [...out];
    beforeMemo.set(q0, res);
    return res;
  };
  const leftOf = (o: number): string[][] => {
    const pairs = new Map<string, string[]>();
    for (const l of before(o)) {
      const seconds = before(l);
      for (const m of seconds.length ? seconds : [-1]) {
        const pair = [show(g.node[l]), ...m < 0 ? [] : [show(g.node[m])]];
        pairs.set(pair.join('\0'), pair);
      }
    }
    return [...pairs.values()];
  };
  const bracketOf = (r: number): string | null => {
    const brackets = new Set<string>();
    for (const c of callSites[r]) {
      const sr = g.root[c];
      if (g.rootKind[sr] !== 'sep' || !g.first[sr].includes(c)) return null;
      for (const s of callSites[sr]) for (const b of preds[s]) {
        const x = g.node[b];
        if (x.type !== 'literal' || !OPEN_CLOSE[x.value]) return null;
        brackets.add(x.value);
      }
    }
    return brackets.size === 1 ? [...brackets][0] : null;
  };
  const cont = new Set(body.continuers), unguarded = new Set(body.unguarded);
  const out: TypeContext[] = [];
  g.node.forEach((e, p) => {
    if (!(e.type === 'ref' && types.has(e.name)) || types.has(ruleOf(g.root[p]))) return;
    const openers = before(p).filter(q => g.node[q].type === 'literal');
    const f = followOf(p, new Set());
    const closers = longestFirstOf(f.lits);
    const r = g.root[p];
    const element = g.rootKind[r] === 'sep' && g.first[r].includes(p) && g.isLast[p];
    const sep = element ? g.node[callSites[r][0]] as { delimiter: string } : null;
    out.push({
      rule: ruleOf(r), position: p,
      opener: openers.length ? (g.node[openers[0]] as { value: string }).value : null,
      left: openers.flatMap(leftOf),
      closers, closerTokens: [...f.toks].sort(),
      delimiter: sep?.delimiter ?? null,
      insideBracket: bracketOf(r),
      conflicts: closers.filter(l => cont.has(l)).map(l => ({ literal: l, reads: unguarded.has(l) ? 'type' as const : 'closer' as const })),
    });
  });
  // a keyword that opens a type position somewhere: what follows the item after it elsewhere
  const opens = new Map<string, { after: Set<string>; ambiguous: boolean }>();
  for (const c of out) if (c.opener && isKeywordLiteral(c.opener)) opens.set(c.opener, { after: new Set(), ambiguous: false });
  g.node.forEach((e, p) => {
    if (e.type !== 'literal' || !opens.has(e.value) || types.has(ruleOf(g.root[p]))) return;
    const w = opens.get(e.value)!;
    for (const q of g.follow[p]) {
      const x = g.node[q];
      const typeRef = (y: RuleExpr): boolean => (y.type === 'ref' && types.has(y.name)) || (y.type === 'sep' && typeRef(y.element)) || (y.type === 'group' && typeRef(y.body));
      if (typeRef(x)) continue;
      if ((x.type === 'ref' && !tokenNames.has(x.name)) || x.type === 'sep') w.ambiguous = true;
      for (const l of followOf(q, new Set()).lits) w.after.add(l);
    }
  });
  return { sites: out, openerWords: [...opens].map(([word, w]) => ({ word, elsewhere: longestFirstOf(w.after), ambiguous: w.ambiguous })) };
}

// ── Types and line breaks ──

/** What a line break after a type means (see typeLines). */
export interface TypeLines {
  /** The literals a COMPLETE type goes on with on the next line. A line that begins with anything
   *  else begins something new: the grammar reads every other continuation of a type (`[`, `<`,
   *  `!`, `extends`) on the type's own line only, and what begins a type (a name, a string, `(`,
   *  `{`, `keyof`) follows a complete type nowhere. */
  continuers: string[];
  /** The literals after which a type is still due, so a line break after one says nothing: the
   *  operators (`|`, `=>`, `keyof` …) and what opens a type position (`:`, `=`, `as` …). */
  operandDue: string[];
  /** The words that begin a statement and no type. */
  statementWords: string[];
}

/** typeLines: see TypeLines. Null without `@type` rules. */
export function typeLines(grammar: Grammar): TypeLines | null {
  const { typeRuleNames: types, typeBody: body, typeContexts: { sites }, statementStartKeywords } = highlightFacts(grammar);
  if (!body) return null;
  const g = armGraph(grammar);
  const byName = new Map(grammar.rules.map(r => [r.name, r.body] as const));
  const continuers = new Set<string>();
  // a left-recursive arm of a type rule whose connector needs no `sameLine`
  for (const name of types) {
    const rule = byName.get(name)!;
    for (const arm of rule.type === 'alt' ? rule.items : [rule]) {
      const items = arm.type === 'seq' ? arm.items : [arm];
      const self = items.findIndex(x => !zeroWidthItem(x)), x = items[self];
      if (!(x?.type === 'ref' && types.has(x.name))) continue;
      const lit = items[self + 1];
      if (lit?.type === 'literal') continuers.add(lit.value);
    }
  }
  const closers = new Set(Object.values(OPEN_CLOSE));
  const due = new Map<string, boolean>();
  // the items that may stand right after position p
  const after = (p: number): number[] => {
    const out: number[] = [], seen = new Set<number>();
    const visit = (q: number): void => {
      if (seen.has(q)) return;
      seen.add(q);
      if (zeroWidthItem(g.node[q])) g.follow[q].forEach(visit); else out.push(q);
    };
    g.follow[p].forEach(visit);
    return out;
  };
  const lit = (q: number): string | null => { const x = g.node[q]; return x.type === 'literal' ? x.value : null; };
  const isType = (q: number): boolean => { const x = g.node[q]; return x.type === 'ref' && types.has(x.name); };
  g.node.forEach((e, p) => {
    if (e.type !== 'literal' || !types.has(grammar.rules[g.ruleIndex[g.root[p]]].name)) return;
    if (closers.has(e.value)) {
      // the `=>` of `( … ) => T`: brackets that are no type yet
      for (const q of after(p)) if (lit(q) && !isKeywordLiteral(lit(q)!) && !body.continuers.includes(lit(q)!) && after(q).some(isType)) continuers.add(lit(q)!);
    } else if (!OPEN_CLOSE[e.value]) {
      due.set(e.value, due.get(e.value) !== false && !g.isLast[p] && !after(p).some(q => closers.has(lit(q) ?? '')));
    }
  });
  for (const c of sites) if (c.opener && !OPEN_CLOSE[c.opener] && due.get(c.opener) !== false) due.set(c.opener, true);
  return {
    continuers: longestFirstOf(continuers),
    operandDue: longestFirstOf([...due].filter(([, d]) => d).map(([l]) => l)),
    statementWords: longestFirstOf(statementStartKeywords),
  };
}

// ── Values and line breaks ──

/** What a line break in an expression means where no `;` need end it (a class field's value). */
export interface ValueLines {
  /** The symbols a COMPLETE expression goes on with on the next line (`.`, `(`, `?`, `+`): a line that
   *  begins with anything else begins something new. A word (`instanceof`) is none: a member may have it
   *  as its name. */
  continuers: string[];
  /** The symbols after which an expression is still due, so that a line break after one says nothing. Left
   *  out is what may be the end of something as well (`>` of type arguments, `/` of a regex, `!`), and
   *  what a second symbol has to follow (the `?` of `a ? b : c`): that stands in a region of its own. */
  operandDue: string[];
}
/** valueLines: see ValueLines. Null for a grammar without operators. */
export function valueLines(grammar: Grammar): ValueLines | null {
  const { prattRules } = analyzeGrammar(grammar);
  if (!prattRules.size) return null;
  const g = armGraph(grammar), infix = grammar.precs.flatMap(l => l.operators.filter(o => o.position === 'infix').map(o => o.value));
  const isValue = (e: RuleExpr) => e.type === 'ref' && prattRules.has(e.name), symbol = (e: RuleExpr) => e.type === 'literal' && !isKeywordLiteral(e.value);
  const text = (p: number) => (g.node[p] as { value: string }).value;
  const continuers = new Set(infix), brackets = new Set(Object.entries(OPEN_CLOSE).flat());
  // a left-recursive arm whose connector needs no `sameLine`; the second symbol of an arm that has two (`a ? b : c`)
  for (const [v, l] of findWindows(g, [isValue, symbol])) {
    const root = g.root[v];
    if (g.rootKind[root] === 'rule' && prattRules.has(grammar.rules[g.ruleIndex[root]].name) && (g.first[root].includes(v) || hasWindow(g, [isLit(text(l)), isValue], q => q === root))) continuers.add(text(l));
  }
  const due = new Set(continuers);
  for (const [l] of findWindows(g, [symbol, isValue])) due.add(text(l));
  const ends = new Set<string>();   // an expression, then the symbol, then nothing
  g.node.forEach((e, v) => { if (isValue(e)) for (const l of reachable(g, v, zeroWidthItem, symbol)) if (g.isLast[l] && g.rootKind[g.root[l]] === 'rule') ends.add(text(l)); });
  for (const [l] of findWindows(g, [symbol, isValue, symbol])) if (continuers.has(text(l)) && !infix.includes(text(l))) ends.add(text(l));
  if (highlightFacts(grammar).regexLiteral) ends.add('/');
  return {
    continuers: longestFirstOf([...continuers].filter(l => !isKeywordLiteral(l))),
    operandDue: longestFirstOf([...due].filter(l => !isKeywordLiteral(l) && !ends.has(l) && ![...l].every(c => brackets.has(c)))),
  };
}

// ── Words with a place of their own ──

/** Words the grammar's rules put in one fixed place, where they are not what they are elsewhere. */
export interface PlacedWords {
  /** `import.meta`, `new.target`: a keyword, the symbol after it, and the words that end the expression there. */
  meta: { keyword: string; symbol: string; words: string[] }[];
  /** `declare global {`: a second word that is no reserved one, where a declaration has its name. */
  blockNames: { keyword: string; word: string }[];
}
/** placedWords: see PlacedWords. */
export function placedWords(grammar: Grammar): PlacedWords {
  const { reservedWords } = highlightFacts(grammar), g = armGraph(grammar), text = (p: number) => (g.node[p] as { value: string }).value;
  const isWord = (e: RuleExpr) => e.type === 'literal' && isKeywordLiteral(e.value), isSymbol = (e: RuleExpr) => e.type === 'literal' && !isKeywordLiteral(e.value);
  const inRule = (r: number) => g.rootKind[r] === 'rule';
  const meta = new Map<string, PlacedWords['meta'][number]>();
  for (const [k, s, w] of findWindows(g, [isWord, isSymbol, isWord], inRule)) {
    const [keyword, symbol, word] = [k, s, w].map(text);
    if (!g.isLast[w] || !reservedWords.has(keyword)) continue;
    const at = meta.get(keyword + symbol) ?? { keyword, symbol, words: [] };
    if (!at.words.includes(word)) at.words.push(word);
    meta.set(keyword + symbol, at);
  }
  // the second word is one no scope of the grammar calls a keyword (`export type {` is none)
  const keyworded = (w: string) => (grammar.scopeOverrides.get(w) ?? []).some(x => /^(?:keyword|storage)\b/.test(x));
  const blockNames = findWindows(g, [isWord, isLit('{')], inRule).filter(([w]) => !reservedWords.has(text(w)) && !keyworded(text(w)))
    .flatMap(([w]) => g.first[g.root[w]].filter(k => isWord(g.node[k]) && reachable(g, k, zeroWidthItem, e => e === g.node[w]).length > 0).map(k => ({ keyword: text(k), word: text(w) })));
  return { meta: [...meta.values()], blockNames };
}

// ── The facts object ──

// One entry per fact: how it is computed from the grammar. A fact that needs another reads it
// through `highlightFacts(g)`, so it too is computed once.
const FACTS = {
  /** Every token name: what tells a token reference from a rule reference. */
  tokenNames: (g: Grammar) => new Set(g.tokens.map(t => t.name)),
  /** The `@type` rules. */
  typeRuleNames: (g: Grammar) => new Set(g.rules.filter(r => r.flags.includes('type')).map(r => r.name)),
  /** THE identifier token as the highlighters read it: the one flagged `identifier: true`
   *  (the lexer's Unicode-identifier fallback), else the first token whose pattern AND resolved
   *  scope both have the unclassified role (a bare identifier with no explicit scope). */
  identToken: (g: Grammar): TokenDecl | undefined => g.tokens.find(t => t.identifier)
    ?? g.tokens.find(t => tokenRole(t, { explicitScope: false }).scope === UNCLASSIFIED_ROLE
      && tokenRole(t).scope === UNCLASSIFIED_ROLE),
  /** The member-access texts (`.`, `?.`: the lexer's `regexContext.memberAccessTexts`): a word
   *  right after one is a property name, never a keyword (the lexer's LX_MEMBER rule). */
  memberAccessTexts: (g: Grammar): string[] => g.tokens.find(t => t.regexContext)?.regexContext?.memberAccessTexts ?? [],
  /** The `@regex` token's name, if any. */
  regexTokenName: (g: Grammar) => g.tokens.find(t => t.flags.includes('regex'))?.name,
  contextualOperatorKeywords: (g: Grammar) => findContextualOperatorKeywords(g),
  loopConnectorKeywords: (g: Grammar) => loopConnectorKeywords(g),
  scopedPlaces: (g: Grammar) => scopedPlaces(g),
  contextualAccessibilityModifiers: (g: Grammar) => findContextualAccessibilityModifiers(g),
  angleBracket: (g: Grammar) => detectAngleBracketAmbiguity(g),
  angleBracketCast: (g: Grammar) => detectAngleBracketCast(g),
  arrowParamDelims: (g: Grammar) => arrowParamDelims(g),
  commentRepoKeys: (g: Grammar) => commentRepoKeys(g),
  commentOpeners: (g: Grammar) => commentOpeners(g),
  blockCommentMatchers: (g: Grammar) => blockCommentMatchers(g),
  regexLiteral: (g: Grammar) => detectRegexLiteral(g),
  calleeToken: (g: Grammar) => findCalleeToken(g),
  explicitKey: (g: Grammar) => detectExplicitKey(g),
  blockSequence: (g: Grammar) => detectBlockSequence(g),
  fold: (g: Grammar) => detectFold(g),
  valuePositions: (g: Grammar) => valuePositions(g),
  flowCollections: (g: Grammar) => detectFlowCollections(g),
  /** A `:` type annotation exists (some `':' <@type rule>` adjacency). */
  typeAnnotations: (g: Grammar) => highlightFacts(g).typeRuleNames.size > 0 && hasColonTypeAnnotation(g, highlightFacts(g).typeRuleNames),
  conditionalType: (g: Grammar) => detectConditionalType(g),
  declarations: (g: Grammar) => detectDeclarations(g),
  bindingCloseBrackets: (g: Grammar) => deriveBindingCloseBrackets(g, highlightFacts(g).identToken?.name),
  directParamKeywords: (g: Grammar) => directParamKeywords(g),
  reservedWords: (g: Grammar) => collectReservedWords(g),
  computedMemberCloseBrackets: (g: Grammar) => deriveComputedMemberCloseBrackets(g, highlightFacts(g).typeRuleNames),
  /** Every rule's keyword + identifier adjacencies, in rule order (duplicates kept). */
  contextualPatterns: (g: Grammar) => g.rules.flatMap(rule =>
    findContextualPatterns(g, rule.body, highlightFacts(g).tokenNames, highlightFacts(g).identToken?.name ?? null)),
  callExpression: (g: Grammar) => hasCallExpression(g),
  callMarks: (g: Grammar) => callMarks(g),
  constructorKeywords: (g: Grammar) => constructorKeywords(g),
  propertyAccess: (g: Grammar) => propertyAccess(g),
  bareArrowParam: (g: Grammar) => hasBareArrowParam(g),
  parenArrowParams: (g: Grammar) => hasParenArrowParams(g),
  arrowParamPrefixWords: (g: Grammar) => arrowParamPrefixWords(g),
  generatorWords: (g: Grammar) => generatorWords(g),
  functionTypeWords: (g: Grammar) => functionTypeWords(g),
  annotatedNameMarks: (g: Grammar) => annotatedNameMarks(g),
  memberNameMarks: (g: Grammar) => memberNameMarks(g),
  optionalMarkSigns: (g: Grammar) => optionalMarkSigns(g),
  functionValueKeywords: (g: Grammar) => functionValueKeywords(g),
  bindingFollowWords: (g: Grammar) => (introducer: string) => bindingFollowWords(g, introducer),
  declarationHeads: (g: Grammar) => declarationHeads(g),
  typePredicateKeywords: (g: Grammar) => typePredicateKeywords(g),
  labels: (g: Grammar) => labels(g),
  parameterModifiers: (g: Grammar) => parameterModifiers(g),
  ternary: (g: Grammar) => hasTernary(g),
  /** Keywords directly followed by a `@type` rule reference (none without `@type` rules). */
  typeKeywords: (g: Grammar) => highlightFacts(g).typeRuleNames.size > 0 ? findTypeKeywordPatterns(g, highlightFacts(g).typeRuleNames) : [],
  expressionKeywords: (g: Grammar) => expressionKeywords(g),
  loopConnectorOpeners: (g: Grammar) => loopConnectorOpeners(g),
  allLiterals: (g: Grammar) => allLiterals(g),
  parenType: (g: Grammar) => parenType(g),
  bracketType: (g: Grammar) => bracketType(g),
  objectType: (g: Grammar) => objectType(g),
  privateFields: (g: Grammar) => privateFields(g),
  bodyMembers: (g: Grammar) => bodyMembers(g),
  literalMemberKeys: (g: Grammar) => literalMemberKeys(g),
  typeLiterals: (g: Grammar) => typeLiterals(g),
  typeContextKeywords: (g: Grammar) => typeContextKeywords(g),
  statementStartKeywords: (g: Grammar) => statementStartKeywords(g),
  importStar: (g: Grammar) => importStar(g),
  defaultBindImportKeywords: (g: Grammar) => defaultBindImportKeywords(g),
  moduleLists: (g: Grammar) => moduleLists(g),
  wordStatements: (g: Grammar) => wordStatements(g),
  valueClauseWords: (g: Grammar) => valueClauseWords(g),
  infixWords: (g: Grammar) => infixWords(g),
  wordsBehind: (g: Grammar) => wordsBehind(g),
  blockMemberWords: (g: Grammar) => blockMemberWords(g),
  statementBodyWords: (g: Grammar) => statementBodyWords(g),
  typeAssertionWords: (g: Grammar) => typeAssertionWords(g),
  lexedByToken: (g: Grammar) => lexedByToken(g),
  alwaysBeforeString: (g: Grammar) => alwaysBeforeString(g),
  moduleStringWords: (g: Grammar) => moduleStringWords(g),
  keywordFollowers: (g: Grammar) => keywordFollowers(g),
  keywordNameGroups: (g: Grammar) => keywordNameGroups(g),
  objectKeys: (g: Grammar) => objectKeys(g),
  namesAfter: (g: Grammar) => namesAfter(g),
  valueOnlyWords: (g: Grammar) => valueOnlyWords(g),
  namesBeforeWords: (g: Grammar) => namesBeforeWords(g),
  clauseKeys: (g: Grammar) => clauseKeys(g),
  /** The variable-declaration keywords (`let` `const` `var` `using`): literals scoped exactly
   *  `storage.type` that start no declaration of their own (detectDeclarations). */
  varDeclarationKeywords: (g: Grammar) => {
    const decl = new Set(highlightFacts(g).declarations.map(d => d.keyword));
    return new Set([...highlightFacts(g).allLiterals].filter(l => getScope(g.scopeOverrides, l) === 'storage.type' && !decl.has(l)));
  },
  typeBody: (g: Grammar) => typeBody(g),
  typeValueOperands: (g: Grammar) => typeValueOperands(g),
  typeOperandWords: (g: Grammar) => typeOperandWords(g),
  parameterWords: (g: Grammar) => parameterWords(g),
  signatureWords: (g: Grammar) => signatureWords(g),
  typeContexts: (g: Grammar) => typeContexts(g),
  typeLines: (g: Grammar) => typeLines(g),
  valueLines: (g: Grammar) => valueLines(g),
  placedWords: (g: Grammar) => placedWords(g),
  /** The words after another word and before an expression (`default` in `export default a`), no modifiers. */
  valueWords: (g: Grammar) => {
    const graph = armGraph(g), { prattRules } = analyzeGrammar(g), isWord = (e: RuleExpr) => e.type === 'literal' && isKeywordLiteral(e.value);
    return [...new Set(findWindows(graph, [isWord, isWord, e => e.type === 'ref' && prattRules.has(e.name)]).map(([, w]) => (graph.node[w] as { value: string }).value))]
      .filter(w => highlightFacts(g).reservedWords.has(w) && !isModifier(g.scopeOverrides, w));
  },
  /** The words with a `variable.language` scope that no rule writes (`arguments`): names like any other to
   *  the parser, before a `:` a key and before a `(` a method. */
  builtinNames: (g: Grammar) => new Set([...g.scopeOverrides].filter(([w, ss]) => isKeywordLiteral(w) && !highlightFacts(g).allLiterals.has(w) && ss.some(s => s.startsWith('variable.language'))).map(([w]) => w)),
};

export type HighlightFacts = { readonly [K in keyof typeof FACTS]: ReturnType<(typeof FACTS)[K]> };

/** The grammar the text highlighters (TextMate, Monarch) are generated from: `highlightAs`, else the grammar itself,
 *  without its skip tokens of one goal. */
export const highlightedGrammar = (grammar: Grammar): Grammar => goalFreeView(grammar.highlightAs ?? grammar);

const factsOf = new WeakMap<Grammar, HighlightFacts>();

/** The facts of `grammar`, each computed on its first read and kept for the grammar's lifetime. */
export function highlightFacts(grammar: Grammar): HighlightFacts {
  let facts = factsOf.get(grammar);
  if (facts) return facts;
  const memo: Record<string, unknown> = {};
  facts = {} as HighlightFacts;
  for (const key of Object.keys(FACTS) as (keyof typeof FACTS)[]) {
    Object.defineProperty(facts, key, {
      enumerable: true,
      get: () => (key in memo ? memo[key] : (memo[key] = FACTS[key](grammar))),
    });
  }
  factsOf.set(grammar, facts);
  return facts;
}
