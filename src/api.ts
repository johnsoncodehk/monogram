import type { LedPrec, Grammar, TokenDecl, DeclarationBody, PrecLevel, PrecOperator, RuleDecl, RuleExpr, MarkupFacts, ElementRegion, IndentConfig, NewlineConfig, StringInterpolation, TokenPattern, AssignTargetContext, ContextualScope, Embed, RawTextEmbed, AttributeEmbed, ContentEmbed, ValuePattern } from './grammar/types.ts';
import { computeNullableRules, findEntryRule } from './grammar/grammar-analysis.ts';
import { collectLiterals, ctxEquation, goalWords, tokenGates, whenTest } from './grammar/grammar-utils.ts';
import { markupInjectMoved } from './grammar/markup-view.ts';
import { placeBody } from './grammar/grammar-names.ts';
import {
  altPattern, anyChar, followedBy, never, noneOf, notFollowedBy,
  notPrecededBy, oneOf, optPattern, plus, precededBy, range, repeat,
  seq, star, start, lineStart, end, tokenPatternToRegex,
} from './grammar/token-pattern.ts';

export {
  altPattern, anyChar, followedBy, never, noneOf, notFollowedBy, notPrecededBy, oneOf,
  optPattern, plus, precededBy, range, repeat, seq, star, start, lineStart, end,
};

// ── Token ──

interface TokenOptions {
  skip?: boolean;
  // Display name for `expected …` diagnostics (total parsing's $missing rows): a token `NUM`
  // reads as `expected NUM` by default; `label: 'a number'` renders `expected a number`.
  // Messages ONLY: leaf tokenTypes, scopes, and every derived artifact keep the grammar name.
  label?: string;
  scope?: string;
  escape?: TokenPattern;
  // Highlight-only interpolation regions for ordinary string tokens (e.g. env-spec `${…}` / `$(…)`).
  // The parser/lexer stay token-based; generators re-express these as nested regions.
  interpolation?: StringInterpolation | StringInterpolation[];
  // Highlight-only: this comment token matches only the INTRODUCER (a bare `#`) while the
  // comment runs to end-of-line with parser-tokenized content (a structured-comment dialect).
  // Generators emit a to-EOL region in the token's comment scope so prose dims; `richStarters`
  // lists tokens that keep full token highlighting when one opens the comment body
  // (e.g. env-spec `# @decorator(...)`). See TokenDecl.lineComment.
  lineComment?: {
    richStarters?: TokenRef[];
    continuationBrackets?: [string, string][];
    markup?: { pattern: TokenPattern; scope: string }[];
  };
  // A regex matching exactly one well-formed escape sequence. Engine-scanned tokens
  // (templates) validate each `\`-escape against it and reject any that don't match —
  // unlike `escape` (highlight-only), this drives tokenization. Skipped in tag
  // position, where invalid escapes are legal (cooked = undefined). Optional.
  escapeValid?: TokenPattern;
  regex?: boolean;
  embed?: string;
  // ── Lexer hints (keep interpreter language-agnostic; all optional) ──
  identifier?: boolean;
  // A token that is a fixed literal prefix followed by an IdentifierName (e.g. JS private
  // names, `#x`). Declares the prefix so the lexer's Unicode ID_Start/ID_Continue fallback
  // can match a non-ASCII `prefix`-name (`#℘`, `#<ZWNJ>`) the ASCII token pattern misses —
  // the same fallback the bare `identifier` token gets, just behind the prefix.
  identifierPrefix?: string;
  // On the identifier token: the language's Unicode identifier characters, as two RegExp classes
  // (`\p{…}` allowed), which the lexer's fallback for characters beyond the ASCII pattern uses.
  // Absent: ECMAScript's (`$`, `_`, ZWNJ / ZWJ, ID_Start / ID_Continue). See IdentifierClasses.
  identifierClasses?: { start: string; continue: string };
  // Highlight-only, on the identifier token: names that are spelled in a way that says what they are, and the
  // scope they carry where they are used as a value (`MAX_SIZE`, a constant by its writer's convention). A
  // member of something has the scope with `.property` after it. See TokenDecl.spelled.
  spelled?: { pattern: TokenPattern; scope: string };
  // A template-literal token: the engine tokenizes its `interpOpen … interpClose` holes. The rule
  // that parses a hole belongs to each REFERENCE of the token, not to the token (TypeScript's
  // template-literal type and its template-literal expression share one token): a bare reference
  // takes the grammar's `expression` rule, `withHoles(token, rule)` names another. In a grammar with
  // `indent`, a line break inside a hole is white space: no Indent, Dedent or Newline token stands in one.
  template?: { open: string; interpOpen: string; interpClose: string; holeCtx?: Readonly<Record<string, boolean>> };
  regexContext?: {
    divisionAfterTypes?: string[];
    divisionAfterTexts?: string[];
    regexAfterTexts?: string[];
    regexAfterParenKeywords?: string[];
    memberAccessTexts?: string[];
    postfixAfterValueTexts?: string[];
  };
  string?: boolean;
  // Highlight-only: a markup text token drawn as a tag (`<!DOCTYPE html>`). See TokenDecl.declaration.
  declaration?: true | DeclarationBody;
  // Block-context (flowDepth===0) pattern variant for indentation grammars — see TokenDecl.blockPattern.
  blockPattern?: TokenPattern;
  // Block-context ONLY (indentation grammars): match this token only outside flow — see TokenDecl.blockOnly.
  blockOnly?: boolean;
  // On a skip token: the lexer reads it only in a parse whose goal passes this condition (`'~module'`, over the
  // parameters that only the goals set), so a comment form of one goal is no comment in another. See TokenDecl.when.
  when?: string;
  // On a skip token: only as the first thing on its line but whitespace and comments (a comment that holds a line
  // break begins a line). `lineStart()` in a pattern asks more: a line break right before the token.
  firstOnLine?: true;
}

export class TokenRef {
  readonly __kind = 'token' as const;
  readonly pattern: TokenPattern;
  readonly opts: TokenOptions;
  constructor(pattern: TokenPattern, opts: TokenOptions) {
    this.pattern = pattern;
    this.opts = opts;
  }
}

export function token(pattern: TokenPattern, opts?: TokenOptions): TokenRef {
  return new TokenRef(pattern, opts ?? {});
}

// ── Rule ──

interface RuleOptions {
  type?: boolean;
  // Display name for `expected …` diagnostics (a missing required rule): `expected Value` by
  // default, `expected a value` with `label: 'a value'`. Messages only; `ruleNameOf`, the CST,
  // and every derived artifact keep the rule name.
  label?: string;
  // The scope over the rule's whole match, as a token's `scope` is over the token's, with the language suffix as
  // every declared scope. Drawn by the TextMate rule lowering over an attribute (a rule that is an attribute of a
  // markup tag or one of its arms: `meta.attribute.directive` over a Vue directive); refused inside one.
  scope?: string;
  // The rule's own precedence ladder, loosest level first, instead of the grammar's: each level
  // (`left` / `right` / `none` of plain strings) names CONNECTORS of this rule's arms, the first
  // literal of a NUD arm (`['keyof', $]`) or the first literal after `$` of a LED arm
  // (`[$, '|', $]`). Such an arm binds as an operator of its level: a LED only where the enclosing
  // operand is read below its level, and its trailing `$` (a LED's or a NUD's) is read at the
  // level, as an infix or prefix operator's operand is. TypeScript's `Type`: `|` < `&` < `keyof`.
  prec?: PrecLevelDef[];
}

type Element = string | TokenRef | RuleRef | Marker | Combinator;
// A sequence is read, never written: `as const` tuples (readonly) are sequences too.
type Sequence = readonly Element[];
type Alternative = Element | Sequence | ArmNode;
// `Array.isArray` does not narrow a readonly array: this does.
const isSequence = (x: Alternative): x is Sequence => Array.isArray(x);
type RuleBody = (self: RuleRef) => Alternative[];
/** Where a contextual scope holds: a rule, or one named arm of it ('Rule.arm'). */
type Place = RuleRef | string;

export class RuleRef {
  readonly __kind = 'rule' as const;
  readonly def: RuleBody;
  readonly opts: RuleOptions;
  constructor(def: RuleBody, opts: RuleOptions) {
    this.def = def;
    this.opts = opts;
  }
}

export function rule(def: RuleBody, opts?: RuleOptions): RuleRef {
  return new RuleRef(def, opts ?? {});
}

// ── Special slots for rules ──

interface OpMarker { readonly __kind: 'op' }
interface SameLineMarker { readonly __kind: 'sameLine' }
interface AdjacentMarker { readonly __kind: 'adjacent' }
interface NoCommentMarker { readonly __kind: 'noCommentBefore' }
interface NoMultilineFlowMarker { readonly __kind: 'noMultilineFlowBefore' }
interface NotLeftLeafMarker { readonly __kind: 'notLeftLeaf'; readonly words: string[] }
interface AssignTargetMarker { readonly __kind: 'assignTarget'; readonly ctx: string }
interface PrefixSlot {
  readonly __kind: 'prefix';
  (...ops: (string | WhenNode)[]): PrefixOps;
}
interface PostfixSlot {
  readonly __kind: 'postfix';
  (...ops: string[]): PostfixOps;
}
interface PrefixOps { readonly __kind: 'prefix-ops'; ops: (string | WhenNode)[]; requireAssignTarget?: boolean; capped?: boolean }
interface PostfixOps { readonly __kind: 'postfix-ops'; ops: string[]; requireAssignTarget?: boolean }
interface NoUnaryLhsOps { readonly __kind: 'no-unary-lhs-ops'; ops: string[] }
interface OperandsAtOps { readonly __kind: 'operands-at-ops'; ops: string[]; level: string }
interface LhsAssignTargetOps { readonly __kind: 'lhs-assign-target-ops'; ops: string[]; ctx?: string }

type Marker = OpMarker | PrefixSlot | PostfixSlot | SameLineMarker | AdjacentMarker | NoCommentMarker | NoMultilineFlowMarker | NotLeftLeafMarker | AssignTargetMarker;

export const op: OpMarker = { __kind: 'op' };

// Zero-width "no LineTerminator here" assertion (see RuleExpr 'sameLine'). Before the postfix
// slot — `[$, sameLine, postfix]` — it makes the rule's postfix operators a restricted
// production: an operator after a line break is not the operand's (JS `x\n++\ny` is `x; ++y`).
export const sameLine: SameLineMarker = { __kind: 'sameLine' };

// Zero-width "nothing between" assertion (see RuleExpr 'adjacent'): the next token begins where the
// previous one ended, with no whitespace or comment between. `[Shorthand, adjacent, Arg]` makes
// `@click` one directive and `@ click` not one (it is two attributes).
export const adjacent: AdjacentMarker = { __kind: 'adjacent' };

// Zero-width "no comment was skipped before the next token" assertion (indentation grammars). A
// comment ENDS a plain scalar in YAML, so a multi-line plain fold guards each continuation line
// with this so it cannot reabsorb a line that follows a comment (see RuleExpr 'noCommentBefore').
export const noCommentBefore: NoCommentMarker = { __kind: 'noCommentBefore' };

// Zero-width "the flow collection that just closed was single-line" assertion (indentation
// grammars). A flow collection may be an implicit block mapping KEY only on one line (YAML §7.4.2),
// so the flow-collection-as-block-key rule guards the `:` with this so a multi-line flow key is
// rejected while a single-line one accepts (see RuleExpr 'noMultilineFlowBefore').
export const noMultilineFlowBefore: NoMultilineFlowMarker = { __kind: 'noMultilineFlowBefore' };

// Zero-width LEFT-operand head-leaf guard for a Pratt LED arm. Place it at the HEAD of a LED
// alternative, before the self `$` (e.g. `[notLeftLeaf('void','null'), $, '.', Ident]`). The arm
// matches only when the LEFT node's OUTERMOST (head) leaf token TEXT is NOT one of `words`; when it
// IS, the arm is treated as not-matched (skipped) and the connector rebinds to nothing. Models TS's
// rule that a qualified type name's root is an IdentifierReference, so the keyword/literal types
// `void`/`null`/`true`/`false`/`this` are not `.`-qualifiable (`void.x` has no parse tree) while an
// identifier-rooted type (`A.B`, `undefined.x`, `number.x`) is. Mirrors the AssignmentTargetType gate
// (`lhsAssignTarget`/`prefixAssignTarget`), reading the SAME head leaf but predicated on TEXT membership.
export function notLeftLeaf(...words: string[]): NotLeftLeafMarker {
  return { __kind: 'notLeftLeaf', words };
}

// Zero-width DECLARED ASSIGNMENT-TARGET check (Grammar.assignTargets): it matches iff the node that
// ends IMMEDIATELY BEFORE it passes the target context `ctx` (`[StarExpressions, assignTarget('star'),
// '=', …]`): a node passes iff its arm is one of the context's leaves, or one of its containers
// whose named children all pass (a unit node, one child and nothing else, is its child). So a head
// is parsed once, as an expression, and checked only where the `=` tail is taken.
export function assignTarget(ctx: string): AssignTargetMarker {
  return { __kind: 'assignTarget', ctx };
}

// Infix operators whose LEFT operand must pass the declared target context `ctx` (as `assignTarget(ctx)`
// after it), in place of `lhsAssignTarget`'s built-in shallow check: ECMAScript `=` takes a pattern.
export const assignTargetOps = (ctx: string, ...ops: string[]): LhsAssignTargetOps => ({ __kind: 'lhs-assign-target-ops' as const, ops, ctx });

export const prefix: PrefixSlot = Object.assign(
  (...ops: (string | WhenNode)[]): PrefixOps => ({ __kind: 'prefix-ops' as const, ops }),
  { __kind: 'prefix' as const },
) as PrefixSlot;

export const postfix: PostfixSlot = Object.assign(
  (...ops: string[]): PostfixOps => ({ __kind: 'postfix-ops' as const, ops }),
  { __kind: 'postfix' as const },
) as PostfixSlot;

// Mark infix operators whose LEFT operand may not be a bare unary-prefix expression
// (a prefix-op result that is NOT also an update `++`/`--`). E.g. JS `**`: `-x ** y`
// is a syntax error (write `(-x) ** y` or `-(x ** y)`), but `x ** -y`, `(-x) ** y`,
// and `++x ** y` are fine. A general, declarable property — Python, by contrast,
// allows `-x ** y` and would not use this. The engine enforces it generically.
export const noUnaryLhs = (...ops: string[]): NoUnaryLhsOps => ({ __kind: 'no-unary-lhs-ops' as const, ops });

// Infix operators whose OPERANDS are expressions of the level of the operator `level` (a tighter
// level), as a grammar production names its operand: the operators of the levels between theirs and
// that one are unordered with them, so a node one of those builds is neither operand of these.
// ECMAScript's `CoalesceExpression : CoalesceExpressionHead ?? BitwiseORExpression` is
// `left(operandsAt('|', '??'))` below `||` and `&&`: `a ?? b || c`, `a || b ?? c` and `a && b ?? c`
// have no parse; `a ?? b ?? c` (a `??` node is its own level's: the associativity decides), `a ?? b | c`
// and the parenthesized `(a || b) ?? c` do. Without it the ladder's order decides, as for TypeScript
// (tsc's parser reads `a ?? b || c` as `a ?? (b || c)`). The engine derives the operators between and
// fails the call, as noUnaryLhs does; one such declaration per ladder.
export const operandsAt = (level: string, ...ops: string[]): OperandsAtOps => ({ __kind: 'operands-at-ops' as const, ops, level });

// Mark infix operators whose LEFT operand must be a valid ASSIGNMENT TARGET
// (a LeftHandSideExpression — identifier / member / element / call / paren / `this`),
// NOT a prefix-unary, prefix-update, or postfix-update expression. E.g. JS `=` and the
// compound assignments: `-x = 1`, `++x = 1`, `x++ = 1` are syntax errors, but `x = 1`,
// `x.y = 1`, `(x++) = 1` (a parenthesized cover) are fine. This is ECMAScript's
// AssignmentTargetType, enforced at PARSE time. A general, declarable property; the
// engine enforces it generically via the operand node's outermost form (head/tail leaf).
export const lhsAssignTarget = (...ops: string[]): LhsAssignTargetOps => ({ __kind: 'lhs-assign-target-ops' as const, ops });

// Postfix operators whose OPERAND must be a valid assignment target (LHS), same shape
// rule as `lhsAssignTarget` above — e.g. JS postfix `++`/`--`: `x++` is fine but `-x++` parses
// as `-(x++)`, and `++x++`, `x++ ++` are syntax errors (the operand `++x` / `x++` is not
// a LeftHandSideExpression). Distinct from `postfix(...)` (no operand-shape constraint).
export const postfixAssignTarget = (...ops: string[]): PostfixOps => ({ __kind: 'postfix-ops' as const, ops, requireAssignTarget: true });

// Prefix operators whose OPERAND must be a valid assignment target (LHS) — e.g. JS prefix
// `++`/`--` (the update prefixes): `++x`, `++x.y` are fine but `++-x`, `++ ++x`, `++x--`
// are syntax errors. Distinct from `prefix(...)` (the pure-unary `-`/`!`/`typeof`/… take
// ANY operand, including an update: `-x++`, `void ++x` are fine).
export const prefixAssignTarget = (...ops: string[]): PrefixOps => ({ __kind: 'prefix-ops' as const, ops, requireAssignTarget: true });

// Prefix operators CAPPED at their own level: such an operator may begin an operand only where an
// operator of its level or a looser one could stand, never as the operand of a tighter operator.
// Python's `not`, a level between `and` and the comparisons: `a and not b` and `not a == b`
// (`not (a == b)`) parse, `a == not b` and `-not x` do not. A plain `prefix(...)` binds at any
// operand position (`2 ** -1`), which is right for a tight unary and wrong for a loose one.
export const cappedPrefix = (...ops: string[]): PrefixOps => ({ __kind: 'prefix-ops' as const, ops, capped: true });

// ── Combinators ──

class SepNode {
  readonly __kind = 'sep' as const;
  readonly item: Element;
  readonly delimiter: string;
  constructor(item: Element, delimiter: string) {
    this.item = item;
    this.delimiter = delimiter;
  }
}
class OptNode {
  readonly __kind = 'opt' as const;
  readonly items: Element[];
  constructor(items: Element[]) { this.items = items; }
}
class ManyNode {
  readonly __kind = 'many' as const;
  readonly items: Element[];
  constructor(items: Element[]) { this.items = items; }
}
class Many1Node {
  readonly __kind = 'many1' as const;
  readonly items: Element[];
  constructor(items: Element[]) { this.items = items; }
}
class AltNode {
  readonly __kind = 'alt' as const;
  // Branches may be a single element OR a sequence (array), so alt() can express
  // a left-factored rule: alt([a, b], [a, c]) etc.
  readonly items: Alternative[];
  constructor(items: Alternative[]) { this.items = items; }
}
class CtxNode {
  // The items with the grammar's context parameters set or cleared (Grammar.params; the spec's
  // `[+Yield]`, `[~In]` at a reference); a parameter the equations do not name is copied.
  // Every parser parses the body in that word (grammar-utils.ts ctxEquation); every other
  // consumer treats it as a transparent group.
  readonly __kind = 'ctx' as const;
  readonly eqs: Readonly<Record<string, boolean>>;
  readonly items: Element[];
  constructor(eqs: Readonly<Record<string, boolean>>, items: Element[]) { this.eqs = eqs; this.items = items; }
}
class NotNode {
  readonly __kind = 'not' as const;
  // Zero-width negative lookahead over an element, or an array (a seq, like
  // everywhere else in the rule DSL). Matches nothing; succeeds only when
  // `item` can't match.
  readonly item: Element | Sequence;
  constructor(item: Element | Sequence) { this.item = item; }
}

class CutNode {
  // A commit point (see `cut`). Lowered to a marker the rule's alternative list takes out of the
  // arm's items into the arm's commit test (RuleExpr.cut); it never reaches a consumer as an item.
  readonly __kind = 'cut' as const;
  readonly ahead: Element[];
  constructor(ahead: Element[]) { this.ahead = ahead; }
}

class RelaxNode {
  // A tree-sitter-only divergence: the PARSER (and every other generator) parses
  // `strict`; gen-tree-sitter renders `relaxed`. Use when a parser-correct constraint is
  // tree-sitter-GLR-hostile and the highlighter can safely over-accept the rare malformed
  // form (see RuleExpr.group.treeSitterRelaxed). Like ctx/exclude it lowers to a transparent group.
  readonly __kind = 'relax' as const;
  readonly strict: Sequence;
  readonly relaxed: Sequence;
  // When set, gen-tree-sitter emits `relaxed` ONCE as a shared rule of this name and renders
  // every reference as `$.<ruleName>`, instead of inlining `relaxed` at each site. Inlining a
  // relaxed form duplicates its states at every use; a shared rule keeps them in ONE place
  // (the difference is large — see issue #46). Visibility follows tree-sitter's `_`-prefix
  // convention (a leading `_` hides the node).
  readonly ruleName?: string;
  constructor(strict: Sequence, relaxed: Sequence, ruleName?: string) { this.strict = strict; this.relaxed = relaxed; this.ruleName = ruleName; }
}

class AtLevelNode {
  // See atLevel(). Lowered to a transparent `group` carrying `atLevel`.
  readonly __kind = 'at-level' as const;
  readonly operator: string;
  readonly rule: RuleRef;
  readonly above: boolean;   // aboveLevel(): the operator's own level excluded
  constructor(operator: string, rule: RuleRef, above: boolean) { this.operator = operator; this.rule = rule; this.above = above; }
}

class CapExprNode {
  // Wrap a NUD alternative that is a complete assignment-level expression — an
  // ArrowFunction, the LOWEST-precedence ECMAScript AssignmentExpression. `below` names
  // the operator whose binding power is the cap: the alternative may be parsed only when
  // the enclosing Pratt minBp is looser than `below`, and once parsed it admits NO led
  // (`() => {} || a` is not `(() => {}) || a` — an arrow can be neither operand of
  // `||`/`??`/`?:`/binary, nor an assignment target). Reuses the transparent `group` node:
  // matched exactly like the bare alternative (no extra CST node), the cap is read only by
  // the expression engine. A general property — any grammar with a lowest-precedence
  // primary expression form can declare it; the engine enforces it generically.
  readonly __kind = 'cap-expr' as const;
  readonly below: string;
  readonly items: Element[];
  constructor(below: string, items: Element[]) { this.below = below; this.items = items; }
}

class HolesNode {
  // A reference to a `template` token whose `${…}` holes are parsed by `rule` instead of the
  // grammar's `expression` rule. Lowers to the same `ref` a bare token reference does, with its
  // `hole` set to this rule.
  readonly __kind = 'holes' as const;
  readonly token: TokenRef;
  readonly rule: RuleRef;
  constructor(token: TokenRef, rule: RuleRef) { this.token = token; this.rule = rule; }
}

class TemplateStartNode {
  // The one token a `template` token's match begins with (see `templateStart`). Lowers to the
  // token's `ref` with `head` set and no hole rule.
  readonly __kind = 'template-start' as const;
  readonly token: TokenRef;
  constructor(token: TokenRef) { this.token = token; }
}

class CookedNode {
  // A reference to a `template` token (bare or `withHoles`) whose pieces must each have a cooked
  // value (see `cooked`). Lowers to the reference's `ref` with `cooked` set.
  readonly __kind = 'cooked' as const;
  readonly ref: TokenRef | HolesNode;
  readonly cooked: 'all' | 'substituted';
  constructor(ref: TokenRef | HolesNode, cooked: 'all' | 'substituted') { this.ref = ref; this.cooked = cooked; }
}

// Names (read through src/grammar/grammar-names.ts). A name describes a SYNTAX role: the keyword or
// spec production an alternative is (`arm('if', ...)`, `arm('memberDot', ...)`), the role a
// child plays (`field('condition', Expr)`, `field('then', Stmt)`), never one AST's node or
// field names: each consumer's ShapeSpec maps the names to its own AST. A name is a property
// of the node it names, so it is transparent to parsing (no parser, CST or highlighter reads
// it). Without one, a derived name stands (grammar-names.ts), which is positional when it
// repeats in its scope.
class ArmNode {
  // A named alternative: a rule arm (an item of the array a rule body returns) or an `alt`
  // branch. Lowers to exactly what the unnamed alternative lowers to, plus `arm: name`.
  readonly __kind = 'arm' as const;
  readonly name: string;
  readonly items: Element[];
  constructor(name: string, items: Element[]) { this.name = name; this.items = items; }
}
class FieldNode {
  // A named child: ONE item (a reference, literal, quantifier, alternation, ...). Lowers to
  // exactly what the item lowers to, plus `field: name`. One item, not a run of them: a run
  // would need a group node of its own, and a node the unnamed grammar does not have is not
  // transparent to the parsers that read a sequence's items.
  readonly __kind = 'field' as const;
  readonly name: string;
  readonly item: Element;
  constructor(name: string, item: Element) { this.name = name; this.item = item; }
}

type Combinator = HolesNode | TemplateStartNode | CookedNode | SepNode | OptNode | ManyNode | Many1Node | AltNode | NotNode | CtxNode | WhenNode | RelaxNode | CapExprNode | AtLevelNode | FieldNode | CutNode;

/** A named alternative (see ArmNode). */
export function arm(name: string, ...items: Element[]): ArmNode {
  return new ArmNode(name, items);
}
/** A named child (see FieldNode). */
export function field(name: string, item: Element): FieldNode {
  return new FieldNode(name, item);
}

export function sep(item: Element, delimiter: string): SepNode {
  return new SepNode(item, delimiter);
}

export function opt(...items: Element[]): OptNode {
  return new OptNode(items);
}

export function many(...items: Element[]): ManyNode {
  return new ManyNode(items);
}

export function many1(...items: Element[]): Many1Node {
  return new Many1Node(items);
}

export function alt(...items: Alternative[]): AltNode {
  return new AltNode(items);
}

// Reference the template token `token` with its `${…}` holes parsed by `rule`. A bare reference
// to a template token parses its holes with the grammar's `expression` rule; this names another
// one where the language has a second kind of template — `withHoles(Template, $)` inside
// TypeScript's Type rule is the template-literal type, whose holes are types.
export function withHoles(token: TokenRef, rule: RuleRef): HolesNode {
  return new HolesNode(token, rule);
}

// The token a template of the template token `token` begins with: the whole literal when it has
// no holes, else its head (up to and including the first `${`). It reads that one token and none
// of the holes, so it tests what tsc's scanner-level checks test (isStartOfType,
// canFollowTypeArgumentsInExpression: `NoSubstitutionTemplateLiteral | TemplateHead`), where a
// bare reference would parse the whole template. Consuming only a head would leave its holes
// unread, so it stands only where nothing is consumed: in a rule reached only through `not(…)`
// (defineGrammar refuses it elsewhere).
export function templateStart(token: TokenRef): TemplateStartNode {
  return new TemplateStartNode(token);
}

// Reference the template token `ref` (bare, or `withHoles(token, rule)`) where the language gives
// the template a COOKED value: every piece it is made of (the whole literal, or the head, each
// middle and the tail of an interpolated one) must have one, so a piece holding a backslash that
// begins no escape of the token's `escapeValid` pattern fails the match (ECMAScript: a
// NotEscapeSequence is an error in an untagged template; a tagged one has only a raw value, so a
// bare reference, the tagged sites', checks nothing). The lexer never checks it: whether a
// template is tagged is a fact of the grammar, not of the token before it.
// `exceptNoSubstitution`: a template without substitutions is not checked (only its interpolated
// form is): TypeScript's template-literal type, as tsc's parser reads it.
export function cooked(ref: TokenRef | HolesNode, opts: { exceptNoSubstitution?: boolean } = {}): CookedNode {
  return new CookedNode(ref, opts.exceptNoSubstitution ? 'substituted' : 'all');
}

// Parse `strict` (in the parser and all generators) but render `relaxed` for tree-sitter.
// For a parser-correct constraint that explodes / inflates the tree-sitter GLR table while
// the highlighter doesn't need it. Each side is a single element or an array (a seq).
export function treeSitterRelax(strict: Element | Sequence, relaxed: Element | Sequence, ruleName?: string): RelaxNode {
  return new RelaxNode(isSequence(strict) ? strict : [strict], isSequence(relaxed) ? relaxed : [relaxed], ruleName);
}

// Mark a NUD alternative as a complete assignment-level expression (an ArrowFunction —
// the lowest-precedence ECMAScript AssignmentExpression). `below` names the operator whose
// binding power caps it: the alternative parses only when the enclosing Pratt minBp is
// looser than `below`, and once parsed admits no led. See CapExprNode.
export function capExpr(below: string, ...items: Element[]): CapExprNode {
  return new CapExprNode(below, items);
}

// A reference to a Pratt rule read at the named operator's level: only that level's operators and
// tighter ones continue it, as they would the operand of an operator of that level. Python's
// `'*' bitwise_or` is `['*', atLevel('|', Expression)]`: `[*a | b]` parses, `[*a == b]` does not.
export function atLevel(operator: string, rule: RuleRef): AtLevelNode {
  return new AtLevelNode(operator, rule, false);
}

// A reference to a Pratt rule read just above the named operator's level: that level no longer
// continues it, only tighter levels and the continuations on no level do. ECMAScript's
// LeftHandSideExpression is `aboveLevel('++', Expr)`: the postfix `++` / `--` do not bind, member
// access and calls do. The operator needs a left operand (infix, postfix or a LED connector).
export function aboveLevel(operator: string, rule: RuleRef): AtLevelNode {
  return new AtLevelNode(operator, rule, true);
}

// The items parsed with the named context parameters set (true) or cleared (false); the others
// are copied from the reference's context: `ctx({ yield: true, await: false }, body)` is the
// spec's `FunctionBody[+Yield, ~Await]`, `ctx({ in: false }, Expr)` its `Expression[~In]`.
export function ctx(eqs: Readonly<Record<string, boolean>>, ...items: Element[]): CtxNode { return new CtxNode(eqs, items); }

// The items exist only where the context condition holds: `when('+yield', 'yield', ...)` is
// ECMAScript's `[+Yield]` (the condition: `+p` / `~p` over the grammar's declared params, a
// conjunction: `'+yield ~await'`). With no items it is a zero-width test. Among a `prefix(...)`'s
// operators, `when(cond, 'op')` gates that operator; `[$, when('+in', 'in'), $]` gates a led; an
// item `when(cond, 'word')` of a `not`'s alternation is refused only where cond holds. The
// parsers read it; every other consumer (tree-sitter, TextMate, Monarch) renders the items
// unconditionally, and drops them inside a `not`.
class WhenNode {
  readonly __kind = 'when' as const;
  readonly cond: string;
  readonly items: Element[];
  constructor(cond: string, items: Element[]) {
    if (!/^\s*[+~][A-Za-z_$][\w$]*(\s+[+~][A-Za-z_$][\w$]*)*\s*$/.test(cond)) throw new Error(`when(${JSON.stringify(cond)}): a condition is +p / ~p words`);
    this.cond = cond; this.items = items;
  }
}
export function when(cond: string, ...items: Element[]): WhenNode { return new WhenNode(cond, items); }

// A COMMIT POINT in an arm: once the arm has matched up to here — and, with `ahead`, those items
// follow (a zero-width test of literals, tokens and `sameLine`; nothing consumed) — the arm is the
// choice: its match is the choice's match and its later failure fails the whole choice, with no
// other alternative tried (TypeScript's arrow function after `async ( ...`, where tsc's parser
// commits: `async(...a);` is an error at an assignment-expression start). Standing in an arm's own
// sequence (through capExpr / ctx / when / field), of a Pratt rule's NUD arm; anywhere else the
// grammar is refused by name. docs/GRAMMAR.md "Commit points".
export function cut(...ahead: Element[]): CutNode {
  for (const a of ahead) {
    if (typeof a === 'string' || a instanceof TokenRef || (a as Marker).__kind === 'sameLine') continue;
    throw new Error(`cut(…): an ahead item is a literal, a token or sameLine, not ${JSON.stringify(a)}`);
  }
  return new CutNode(ahead);
}

// Zero-width negative lookahead: `not(x)` matches nothing and succeeds only when
// `x` would NOT match here.
export function not(item: Element | Sequence): NotNode {
  return new NotNode(item);
}

// ── Precedence ──

interface PrecLevelDef {
  readonly __kind: 'prec-level';
  assoc: 'left' | 'right' | 'none';
  operators: PrecOperator[];
}

type OpSpec = string | PrefixOps | PostfixOps | NoUnaryLhsOps | OperandsAtOps | LhsAssignTargetOps;

function buildPrecOps(ops: OpSpec[]): PrecOperator[] {
  const result: PrecOperator[] = [];
  for (const o of ops) {
    if (typeof o === 'string') {
      result.push({ value: o, position: 'infix' });
    } else if (o.__kind === 'prefix-ops') {
      for (const v of o.ops) {
        // `when(cond, 'op')` among the operators: the operator exists only where cond holds.
        if (v instanceof WhenNode && (v.items.length !== 1 || typeof v.items[0] !== 'string')) throw new Error(`prefix(when(${JSON.stringify(v.cond)}, ...)): a gated operator is one literal`);
        const value = v instanceof WhenNode ? v.items[0] as string : v;
        result.push({ value, position: 'prefix', requireAssignTarget: o.requireAssignTarget, ...(o.capped ? { capped: true } : {}), ...(v instanceof WhenNode ? { when: v.cond } : {}) });
      }
    } else if (o.__kind === 'postfix-ops') {
      for (const v of o.ops) result.push({ value: v, position: 'postfix', requireAssignTarget: o.requireAssignTarget });
    } else if (o.__kind === 'lhs-assign-target-ops') {
      for (const v of o.ops) result.push({ value: v, position: 'infix', ...(o.ctx !== undefined ? { assignTargetCtx: o.ctx } : { requireAssignTarget: true }) });
    } else if (o.__kind === 'operands-at-ops') {
      for (const v of o.ops) result.push({ value: v, position: 'infix', operandsAt: o.level });
    } else {
      for (const v of o.ops) result.push({ value: v, position: 'infix', noUnaryLhs: true });
    }
  }
  return result;
}

export function left(...ops: OpSpec[]): PrecLevelDef {
  return { __kind: 'prec-level', assoc: 'left', operators: buildPrecOps(ops) };
}

export function right(...ops: OpSpec[]): PrecLevelDef {
  return { __kind: 'prec-level', assoc: 'right', operators: buildPrecOps(ops) };
}

export function none(...ops: OpSpec[]): PrecLevelDef {
  return { __kind: 'prec-level', assoc: 'none', operators: buildPrecOps(ops) };
}

// ── AST conversion ──

// What lowering a rule body reads besides the element itself: the declared name of every token
// and rule, and the grammar's `expression` rule (the hole rule of a bare template reference).
interface Lowering {
  get(ref: object): string | undefined;
  expression: RuleRef | undefined;
  rule?: string;   // the rule being lowered, for a message
}

function toRuleExpr(el: Element, names: Lowering): RuleExpr {
  if (typeof el === 'string') {
    return { type: 'literal', value: el };
  }
  if (el instanceof TokenRef) {
    const name = names.get(el);
    if (!name) throw new Error(`rule '${names.rule}': it reads a token that \`tokens\` of defineGrammar does not list (pattern /${tokenPatternToRegex(el.pattern)}/)`);
    if (!el.opts.template) return { type: 'ref', name };
    // A template reference carries the rule that parses its holes. Nothing stands in for a
    // missing declaration: the parse context a reference happens to be reached from is not one.
    if (!names.expression) {
      throw new Error(
        `Template token '${name}' is referenced without a rule for its \`${el.opts.template.interpOpen}…${el.opts.template.interpClose}\` holes: `
        + `declare the grammar's \`expression\` rule (the hole rule of a bare reference), or reference the token as \`withHoles(${name}, rule)\`.`,
      );
    }
    if (!(names.expression instanceof RuleRef)) throw new Error("`expression` of defineGrammar is not a rule: name the rule that parses a template's holes");
    const hole = names.get(names.expression);
    if (!hole) throw new Error('The `expression` rule is not registered in defineGrammar');
    return { type: 'ref', name, hole };
  }
  if (el instanceof CookedNode) {
    const r = toRuleExpr(el.ref, names);
    if (r.type !== 'ref' || r.hole === undefined) throw new Error('cooked(…): the reference is not one of a template token');
    const tok = el.ref instanceof HolesNode ? el.ref.token : el.ref;
    if (!tok.opts.escapeValid) throw new Error(`cooked(${r.name}): the template token declares no \`escapeValid\` pattern, so a cooked value has nothing to check`);
    return { ...r, cooked: el.cooked };
  }
  if (el instanceof TemplateStartNode) {
    const name = names.get(el.token);
    if (!name) throw new Error(`rule '${names.rule}': it reads a token that \`tokens\` of defineGrammar does not list`);
    if (!el.token.opts.template) throw new Error(`templateStart(${name}): '${name}' is not a template token (it declares no \`template\` delimiters)`);
    return { type: 'ref', name, head: true };
  }
  if (el instanceof HolesNode) {
    const name = names.get(el.token);
    if (!name) throw new Error(`rule '${names.rule}': it reads a token that \`tokens\` of defineGrammar does not list`);
    if (!el.token.opts.template) {
      throw new Error(`withHoles(${name}, …): '${name}' is not a template token (it declares no \`template\` delimiters), so it has no holes to parse`);
    }
    if (!(el.rule instanceof RuleRef)) throw new Error(`withHoles(${name}, …): the holes are parsed by a rule, and ${names.get(el.rule) ?? 'what is given'} is none: name a rule, such as \`rule(() => [${names.get(el.rule) ?? 'Name'}])\``);
    const hole = names.get(el.rule);
    if (!hole) throw new Error(`withHoles(${name}, …): the hole rule is not registered in defineGrammar`);
    return { type: 'ref', name, hole };
  }
  if (el instanceof RuleRef) {
    const name = names.get(el);
    if (!name) throw new Error(`rule '${names.rule}': it reads a rule that \`rules\` of defineGrammar does not list`);
    return { type: 'ref', name };
  }
  if (el instanceof SepNode) {
    return { type: 'sep', element: toRuleExpr(el.item, names), delimiter: el.delimiter };
  }
  if (el instanceof OptNode) {
    const body = el.items.length === 1
      ? toRuleExpr(el.items[0], names)
      : { type: 'seq' as const, items: el.items.map(i => toRuleExpr(i, names)) };
    return { type: 'quantifier', body, kind: '?' };
  }
  if (el instanceof ManyNode) {
    const body = el.items.length === 1
      ? toRuleExpr(el.items[0], names)
      : { type: 'seq' as const, items: el.items.map(i => toRuleExpr(i, names)) };
    return { type: 'quantifier', body, kind: '*' };
  }
  if (el instanceof Many1Node) {
    const body = el.items.length === 1
      ? toRuleExpr(el.items[0], names)
      : { type: 'seq' as const, items: el.items.map(i => toRuleExpr(i, names)) };
    return { type: 'quantifier', body, kind: '+' };
  }
  if (el instanceof CtxNode) {
    // Transparent group carrying the equations; only the parsers read them (see CtxNode),
    // everyone else recurses into body as a plain group.
    const body = el.items.length === 1
      ? toRuleExpr(el.items[0], names)
      : { type: 'seq' as const, items: el.items.map(i => toRuleExpr(i, names)) };
    return { type: 'group', body, ctx: el.eqs };
  }
  if (el instanceof WhenNode) {
    const body: RuleExpr = el.items.length === 1
      ? toRuleExpr(el.items[0], names)
      : { type: 'seq' as const, items: el.items.map(i => toRuleExpr(i, names)) };
    return { type: 'group', body, when: el.cond };
  }
  if (el instanceof RelaxNode) {
    // Transparent group: every consumer reads `body` (strict); only gen-tree-sitter
    // renders `treeSitterRelaxed`.
    const build = (items: Sequence): RuleExpr => items.length === 1
      ? toRuleExpr(items[0], names)
      : { type: 'seq', items: items.map(i => toRuleExpr(i, names)) };
    return { type: 'group', body: build(el.strict), treeSitterRelaxed: build(el.relaxed), treeSitterRuleName: el.ruleName };
  }
  if (el instanceof AtLevelNode) return { type: 'group', body: toRuleExpr(el.rule, names), atLevel: el.operator, ...(el.above ? { above: true as const } : {}) };
  if (el instanceof CapExprNode) {
    // Reuse the transparent `group` node (every walker recurses into `body`); `capBelow`
    // is read only by the expression engine's Pratt core.
    const body = el.items.length === 1
      ? toRuleExpr(el.items[0], names)
      : { type: 'seq' as const, items: el.items.map(i => toRuleExpr(i, names)) };
    return { type: 'group', body, capBelow: el.below };
  }
  if (el instanceof CutNode) {
    const mark: RuleExpr = { type: 'seq', items: [] };
    cutAhead.set(mark, el.ahead.map((a) => toRuleExpr(a, names)));
    return mark;
  }
  if (el instanceof AltNode) return { type: 'alt', items: el.items.map(i => alternativeExpr(i, names)) };
  if (el instanceof FieldNode) {
    const e = toRuleExpr(el.item, names);
    if (e.field !== undefined) throw new Error(`field(${JSON.stringify(el.name)}): the item is already named ${JSON.stringify(e.field)}`);
    return { ...e, field: el.name };
  }
  if (el instanceof NotNode) {
    // an array is a seq here like everywhere else in the rule DSL
    const body = isSequence(el.item)
      ? { type: 'seq' as const, items: el.item.map(i => toRuleExpr(i, names)) }
      : toRuleExpr(el.item, names);
    return { type: 'not', body };
  }
  const marker = el as Marker;
  if (marker.__kind === 'op') return { type: 'op' };
  if (marker.__kind === 'prefix') return { type: 'prefix' };
  if (marker.__kind === 'postfix') return { type: 'postfix' };
  if (marker.__kind === 'sameLine') return { type: 'sameLine' };
  if (marker.__kind === 'adjacent') return { type: 'adjacent' };
  if (marker.__kind === 'noCommentBefore') return { type: 'noCommentBefore' };
  if (marker.__kind === 'noMultilineFlowBefore') return { type: 'noMultilineFlowBefore' };
  if (marker.__kind === 'notLeftLeaf') return { type: 'notLeftLeaf', words: marker.words };
  if (marker.__kind === 'assignTarget') return { type: 'assignTarget', ctx: marker.ctx };
  throw new Error(`Unknown element: ${JSON.stringify(el)}`);
}

// One alternative (a rule arm or an `alt` branch): an element, a sequence (an array: a seq,
// or its one item), or a named arm (what its items lower to, plus `arm`).
function alternativeExpr(a: Alternative, names: Lowering): RuleExpr {
  if (a instanceof ArmNode) return { ...alternativeExpr(a.items, names), arm: a.name };
  if (isSequence(a)) {
    if (a.length === 1) return toRuleExpr(a[0], names);
    return { type: 'seq' as const, items: a.map(el => toRuleExpr(el, names)) };
  }
  return toRuleExpr(a, names);
}

// The cut markers made by toRuleExpr, with their lowered `ahead` items. A marker is taken out of its
// arm by withCut; one met anywhere else refuses the grammar.
const cutAhead = new WeakMap<RuleExpr, RuleExpr[]>();
const seqOf = (items: RuleExpr[]): RuleExpr => (items.length === 1 ? items[0]! : { type: 'seq', items });
// An alternative of rule `rule` with its commit points taken out (the main tree: every consumer sees
// the arm as written without them) and kept in RuleExpr.cut: the arm again, each point in its place
// as a zero-width marker (RuleExpr.cutAhead: the point's `ahead`). The parsers run that copy. A point
// stands in the arm's own sequence, through ctx / when / capExpr groups; any other place, or a point
// after the rule's own operand or an operator marker, is refused by name.
function withCut(alt: RuleExpr, rule: string): RuleExpr {
  const refuse = (where: string): never => { throw new Error(`rule ${rule}: cut(…) ${where}`); };
  // Any marker below `e` is out of place.
  const none = (e: RuleExpr, where: string): void => {
    if (cutAhead.has(e)) refuse(`stands ${where}; it stands only in an arm's own sequence (through capExpr / ctx / when / field)`);
    switch (e.type) {
      case 'seq': case 'alt': e.items.forEach((i) => none(i, where)); break;
      case 'quantifier': case 'not': none(e.body, where); break;
      case 'group': none(e.body, where); if (e.treeSitterRelaxed) none(e.treeSitterRelaxed, where); break;
      case 'sep': none(e.element, where); break;
    }
  };
  // Whether `e` reads the rule at a binding power (its own operand, an operator marker).
  const reads = (e: RuleExpr): boolean => {
    switch (e.type) {
      case 'ref': return e.name === rule;
      case 'op': case 'prefix': case 'postfix': return true;
      case 'seq': case 'alt': return e.items.some(reads);
      case 'quantifier': case 'not': case 'group': return reads(e.body);
      case 'sep': return reads(e.element);
      default: return false;
    }
  };
  // [the item without its markers, the item with them] or null (no marker below); `before`: whether
  // an item before `e` in the arm reads the rule at a binding power.
  const walk = (e: RuleExpr, before: boolean): [RuleExpr, RuleExpr] | null => {
    if (e.type === 'seq') {
      const rest: RuleExpr[] = [], marked: RuleExpr[] = [];
      let found = false, read = before;
      for (const it of e.items) {
        const ahead = cutAhead.get(it);
        if (ahead !== undefined) {
          if (read) refuse(`follows the rule's own operand or an operator marker`);
          marked.push({ type: 'seq', items: [], cutAhead: ahead }); found = true; continue;
        }
        const sub = walk(it, read);
        read ||= reads(it);
        if (sub === null) { rest.push(it); marked.push(it); continue; }
        rest.push(sub[0]); marked.push(sub[1]); found = true;
      }
      if (!found) return null;
      if (rest.length === 0) refuse('is an arm of its own');
      const nm = { ...(e.arm !== undefined ? { arm: e.arm } : {}), ...(e.field !== undefined ? { field: e.field } : {}) };
      return [{ ...seqOf(rest), ...nm }, { type: 'seq', items: marked, ...nm }];
    }
    if (e.type === 'group' && e.atLevel === undefined && e.treeSitterRelaxed === undefined) {
      if (cutAhead.has(e.body)) refuse('is a group of its own');
      const sub = walk(e.body, before);
      if (sub === null) return null;
      return [{ ...e, body: sub[0] }, { ...e, body: sub[1] }];
    }
    none(e, `inside ${e.type === 'quantifier' ? `a '${e.kind}' repetition / option` : `a '${e.type}'${e.type === 'group' ? ' (atLevel / aboveLevel / treeSitterRelax)' : ''}`}`);
    return null;
  };
  if (cutAhead.has(alt)) refuse('is an arm of its own');
  const r = walk(alt, false);
  if (r === null) return alt;
  return { ...r[0], cut: r[1] };
}

function convertAlternatives(alts: Alternative[], names: Lowering, rule: string): RuleExpr {
  const items: RuleExpr[] = alts.map(a => withCut(alternativeExpr(a, names), rule));
  if (items.length === 1) return items[0];
  return { type: 'alt', items };
}

// ── Grammar assembly ──

interface GrammarConfig<R extends Record<string, RuleRef> = Record<string, RuleRef>> {
  name: string;
  displayName?: string;  // the language's name as people read it (`Vue`); absent: `name`
  scopeName?: string;
  tokens: Record<string, TokenRef>;
  prec?: PrecLevelDef[];
  ledPrec?: LedPrec[];
  params?: Readonly<Record<string, boolean>>;   // context parameters: name -> value at entry (Grammar.params; read by `ctx` / `when`)
  goals?: Readonly<Record<string, Readonly<Record<string, boolean>>>>;   // goals: name -> equations over params, the word a parse begins in (Grammar.goals)
  assignTargets?: Record<string, AssignTargetContext>;   // declared assignment-target contexts (Grammar.assignTargets)
  composeGt?: true;       // the lexer scans `>` alone and the parser composes `>`-led operators (Grammar.composeGt)
  composeLt?: true;       // likewise for `<` and the `<`-led operators (Grammar.composeLt)
  punctNotBefore?: Readonly<Record<string, TokenPattern>>;   // a punctuator not formed before a unit of a class (Grammar.punctNotBefore)
  rules: R;
  scopes?: Record<string, string[]>;
  // Highlight-only contextual scopes: token T (or literal L, such as a punctuation `':'`) carries
  // scope S within rule R (its immediate enclosing rule), or within one named arm of it, written
  // 'Rule.arm' (`'Decl.exportAll'`) — see Grammar.contextualScopes for generator fidelity.
  contextualScopes?: ({ token: TokenRef; within: Place | Place[]; scope: string } | { literal: string; within: Place | Place[]; scope: string })[];
  entry?: RuleRef;       // omitted: the entry is the last rule (findEntryRule)
  markup?: MarkupFacts;  // a markup file's highlight / parser facts (its lexing facts: `elements` with entry 'root')
  elements?: ElementRegion;  // opt-in element regions entered from code (JSX), by token TYPE names like `markup`
  embeds?: EmbedDecl[];      // which language tokenizes a token's content (Grammar.embeds), the tokens as refs
  indent?: IndentConfig;  // opt-in indentation-sensitive tokenization (YAML)
  newline?: NewlineConfig;  // opt-in NEWLINE-sensitive tokenization, independent of indent (no indent stack)
  whitespace?: 'token';   // whitespace is text the tokens read, not skipped between them (Grammar.whitespace)
  expression?: RuleRef;   // the rule that produces an EXPRESSION: parses the `${…}` holes of every bare template-token reference (see withHoles), and enables a derived `#expression` sub-grammar (expression-only embeds)
  aliasScopes?: { scope: string; file: string; language?: true }[];  // extra grammars re-exposing this one under another scopeName (e.g. text.html.derivative); `language`: the one an editor opens files with
  canonicalRepoNames?: Record<string, string | string[]>;  // official repo KEY NAME → structural key(s) for the SAME construct; gen-textmate RENAMES the structural key (or synthesises a union wrapper) to emit the official name natively (the 限制器; see Grammar.canonicalRepoNames)
  textmateScopes?: Record<string, string | Record<string, string[]>>;  // role → the TextMate scope it is emitted under, or its words by scope, where that is not the role itself (see Grammar.textmateScopes)
  openParenIsFunction?: boolean;  // `const f = (` at the end of a line names a function (see Grammar.openParenIsFunction)
  manifest?: import('./grammar/types.ts').ContributesManifest;  // VS Code `contributes` packaging (emits a pasteable snippet)
  treeSitterConflicts?: string[][];  // tree-sitter GLR conflict tuples for THIS grammar (see Grammar.treeSitterConflicts)
  treeSitterContextualNames?: string[] | 'all';  // keywords the tree-sitter grammar also reads as names (see Grammar.treeSitterContextualNames)
}

/** One `embeds` entry of `defineGrammar` (`Embed`, src/grammar/types.ts), its tokens named by ref
 *  as `contextualScopes` names them. */
export type EmbedDecl =
  | (Omit<RawTextEmbed, 'token'> & { token: TokenRef })
  | (Omit<AttributeEmbed, 'token' | 'when'> & { token: TokenRef; when: { sibling: TokenRef; text: TokenPattern } })
  | (Omit<ContentEmbed, 'token' | 'within'> & { token: TokenRef; within?: RuleRef });

// The DSL's own vocabulary, for a grammar file's helpers to name what they take and return.
export type { Grammar, Element, Sequence, Alternative, ValuePattern };

// What Node runs is not type-checked: a misspelled key would be dropped without a word, and a RegExp where a
// pattern belongs would fail far from its token. Each list is the interface's own (the type says when one is missing).
const GRAMMAR_KEYS: Record<keyof GrammarConfig, true> = { name: true, displayName: true, scopeName: true, tokens: true, prec: true, ledPrec: true, params: true, goals: true, assignTargets: true, composeGt: true, composeLt: true, punctNotBefore: true, rules: true, scopes: true, contextualScopes: true, entry: true, markup: true, elements: true, embeds: true, indent: true, newline: true, whitespace: true, expression: true, aliasScopes: true, canonicalRepoNames: true, textmateScopes: true, openParenIsFunction: true, manifest: true, treeSitterConflicts: true, treeSitterContextualNames: true };
const TOKEN_KEYS: Record<keyof TokenOptions, true> = { skip: true, label: true, scope: true, escape: true, interpolation: true, lineComment: true, escapeValid: true, regex: true, embed: true, identifier: true, identifierPrefix: true, identifierClasses: true, spelled: true, template: true, regexContext: true, string: true, declaration: true, blockPattern: true, blockOnly: true, when: true, firstOnLine: true };
const RULE_KEYS: Record<keyof RuleOptions, true> = { type: true, label: true, scope: true, prec: true };
function knownKeys(what: string, given: object, known: Record<string, true>): void {
  for (const key of Object.keys(given)) if (!Object.hasOwn(known, key)) throw new Error(`${what}: unknown key '${key}' (known: ${Object.keys(known).join(', ')})`);
}
function isPattern(p: unknown): boolean {
  if (typeof p === 'string') return true;
  if (typeof p !== 'object' || p === null || p instanceof RegExp) return false;
  const node = p as { type?: unknown; items?: unknown; body?: unknown };
  if (typeof node.type !== 'string') return false;
  if (node.body !== undefined) return isPattern(node.body);
  return node.type === 'seq' || node.type === 'alt' ? (node.items as unknown[]).every(isPattern) : true;
}
function checkToken(name: string, tok: TokenRef): void {
  knownKeys(`token '${name}'`, tok.opts, TOKEN_KEYS);
  for (const [what, p] of [['pattern', tok.pattern], ['blockPattern', tok.opts.blockPattern], ['escape', tok.opts.escape], ['escapeValid', tok.opts.escapeValid]] as const) {
    if ((p !== undefined || what === 'pattern') && !isPattern(p)) throw new Error(`token '${name}': its ${what} is not a token pattern. A pattern is a string or what the combinators build (seq, oneOf, range, plus, ...), not a RegExp (docs/GRAMMAR.md "Token patterns are combinators")`);
  }
}

export function defineGrammar<const R extends Record<string, RuleRef>>(config: GrammarConfig<R>): Grammar<keyof R & string> {
  // `indent` is the richer layer built on top of newline-significant line boundaries, so the two
  // modes are mutually exclusive — declaring both is a configuration error, not a merge.
  if (config.whitespace && (config.indent || config.newline || config.elements)) throw new Error("whitespace: 'token' has no meaning beside `indent`, `newline` or `elements`, whose lexers read whitespace themselves.");
  if (config.indent && config.newline) {
    throw new Error('A grammar may declare `indent` OR `newline`, not both — `indent` already implies newline-significant line boundaries.');
  }
  for (const k of Object.keys(config.newline ?? {})) {
    if (k !== 'token' && k !== 'flowOpen' && k !== 'flowClose') {
      throw new Error(`newline.${k} is not a newline option (token, flowOpen, flowClose): newline mode emits a NEWLINE at every line break outside flow delimiters, and the grammar decides which breaks it skips (blank lines, comment-only lines)`);
    }
  }
  knownKeys(`grammar '${config.name}'`, config, GRAMMAR_KEYS);
  const names = new Map<object, string>();
  for (const [name, tok] of Object.entries(config.tokens)) {
    checkToken(name, tok);
    names.set(tok, name);
  }
  for (const [name, r] of Object.entries(config.rules)) {
    knownKeys(`rule '${name}'`, r.opts, RULE_KEYS);
    names.set(r, name);
  }

  const tokens: TokenDecl[] = Object.entries(config.tokens).map(([name, tok]) => {
    const flags: string[] = [];
    if (tok.opts.skip) flags.push('skip');
    if (tok.opts.regex) flags.push('regex');
    return {
      name,
      pattern: tok.pattern,
      blockPattern: tok.opts.blockPattern,
      blockOnly: tok.opts.blockOnly,
      flags,
      scope: tok.opts.scope,
      label: tok.opts.label,
      escapePattern: tok.opts.escape,
      interpolation: tok.opts.interpolation
        ? (Array.isArray(tok.opts.interpolation) ? tok.opts.interpolation : [tok.opts.interpolation]).map((i) => ({ ...i }))
        : undefined,
      escapeValidPattern: tok.opts.escapeValid,
      // richStarters are TokenRefs; resolve to declared names (unknown refs are a config error)
      lineComment: tok.opts.lineComment
        ? {
          richStarters: (tok.opts.lineComment.richStarters ?? []).map((ref) => {
            const refName = names.get(ref);
            if (!refName) throw new Error(`lineComment.richStarters on token '${name}' references an undeclared token`);
            return refName;
          }),
          continuationBrackets: tok.opts.lineComment.continuationBrackets?.map((pair) => [...pair] as [string, string]),
          markup: tok.opts.lineComment.markup?.map((m) => ({ ...m })),
        }
        : undefined,
      embed: tok.opts.embed,
      identifier: tok.opts.identifier,
      identifierPrefix: tok.opts.identifierPrefix,
      ...(tok.opts.spelled ? { spelled: tok.opts.spelled } : {}),
      ...(tok.opts.identifierClasses ? { identifierClasses: { ...tok.opts.identifierClasses } } : {}),
      template: tok.opts.template,
      regexContext: tok.opts.regexContext && {
        divisionAfterTypes: tok.opts.regexContext.divisionAfterTypes ?? [],
        divisionAfterTexts: tok.opts.regexContext.divisionAfterTexts ?? [],
        regexAfterTexts: tok.opts.regexContext.regexAfterTexts ?? [],
        regexAfterParenKeywords: tok.opts.regexContext.regexAfterParenKeywords ?? [],
        memberAccessTexts: tok.opts.regexContext.memberAccessTexts ?? [],
        postfixAfterValueTexts: tok.opts.regexContext.postfixAfterValueTexts ?? [],
      },
      string: tok.opts.string,
      ...(tok.opts.declaration ? { declaration: tok.opts.declaration } : {}),
      ...(tok.opts.when !== undefined ? { when: tok.opts.when } : {}),
      ...(tok.opts.firstOnLine ? { firstOnLine: true as const } : {}),
    };
  });

  const precs: PrecLevel[] = (config.prec ?? []).map(p => ({
    assoc: p.assoc,
    operators: [...p.operators],
  }));

  const lowering: Lowering = { get: (ref) => names.get(ref), expression: config.expression };
  const rules = Object.entries(config.rules).map(([name, r]) => {
    const alts = r.def(r);
    return {
      name: name as keyof R & string,
      body: convertAlternatives(alts, { ...lowering, rule: name }, name),
      flags: r.opts.type ? ['type'] : [],
      label: r.opts.label,
      ...(r.opts.scope !== undefined ? { scope: r.opts.scope } : {}),
      ...(r.opts.prec ? { prec: r.opts.prec.map((p) => ({ assoc: p.assoc, operators: p.operators.map((o) => {
        // A rule ladder names its arms' connectors; marker operators (prefix / postfix / noUnaryLhs /
        // assignment-target forms) belong to the grammar's ladder.
        if (o.position !== 'infix' || o.noUnaryLhs || o.operandsAt !== undefined || o.requireAssignTarget || o.assignTargetCtx !== undefined) throw new Error(`rule ${name}: its ladder names connectors (plain strings), not ${JSON.stringify(o.value)} as a marker operator`);
        return { value: o.value, position: o.position };
      }) })) } : {}),
    };
  }) satisfies RuleDecl[];

  const scopeOverrides = new Map<string, string[]>();
  if (config.scopes) {
    for (const [scope, literals] of Object.entries(config.scopes)) {
      for (const lit of literals) {
        const existing = scopeOverrides.get(lit);
        if (existing) {
          existing.push(scope);
        } else {
          scopeOverrides.set(lit, [scope]);
        }
      }
    }
  }

  const contextualScopes = (config.contextualScopes ?? []).map((entry): ContextualScope => {
    const leaf = 'literal' in entry ? `literal ${JSON.stringify(entry.literal)}` : `token '${names.get(entry.token)}'`;
    const withinRefs = Array.isArray(entry.within) ? entry.within : [entry.within];
    const within = withinRefs.map((ref) => {
      if (typeof ref === 'string') {
        if (!ref.includes('.') || !placeBody(rules, ref)) throw new Error(`contextualScopes entry for ${leaf}: '${ref}' names no arm ('Rule.arm') of the grammar`);
        return ref;
      }
      const ruleName = names.get(ref);
      if (!ruleName) throw new Error(`contextualScopes entry for ${leaf} references an undeclared rule`);
      return ruleName;
    });
    if ('literal' in entry) {
      // the literal must be one every place of the entry holds (written in it, directly)
      const without = within.filter((r) => !collectLiterals(placeBody(rules, r)!).includes(entry.literal));
      if (without.length) throw new Error(`contextualScopes entry for ${leaf}: ${without.join(', ')} does not write that literal`);
      return { literal: entry.literal, within, scope: entry.scope };
    }
    const tokenName = names.get(entry.token);
    if (!tokenName) throw new Error('contextualScopes entry references an undeclared token');
    return { token: tokenName, within, scope: entry.scope };
  });
  const embeds = config.embeds?.map((e): Embed => {
    const name = (ref: TokenRef, what: string): string => {
      const n = names.get(ref);
      if (!n) throw new Error(`embeds: an entry's ${what} is not one of the grammar's tokens`);
      return n;
    };
    if (e.when) return { ...e, token: name(e.token, 'token'), when: { sibling: name(e.when.sibling, 'when.sibling'), text: e.when.text } };
    if (e.tag !== undefined) return { ...e, token: name(e.token, 'token') };
    const within = e.within === undefined ? undefined : names.get(e.within);
    if (e.within !== undefined && !rules.some((r) => r.name === within)) throw new Error(`embeds: an entry's within is not one of the grammar's rules`);
    return { ...e, token: name(e.token, 'token'), ...(within !== undefined ? { within } : {}) } as Embed;
  });
  const entryRule = config.entry ? names.get(config.entry) : undefined;   // `entry` may be omitted: findEntryRule then takes the last rule
  if (config.entry && !entryRule) throw new Error('`entry` references an undeclared rule');
  // Every `when` condition and `ctx` equation names a declared parameter (each throws by name).
  const checkCtx = (e: RuleExpr): void => {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'group') { if (e.when !== undefined) whenTest(e.when, config.params); if (e.ctx !== undefined) ctxEquation(e.ctx, config.params); }
    if ('body' in e && e.body) checkCtx(e.body as RuleExpr);
    if ('items' in e) (e.items as RuleExpr[]).forEach(checkCtx);
    if (e.type === 'sep') checkCtx(e.element);
  };
  rules.forEach((r) => checkCtx(r.body));
  for (const l of precs) for (const o of l.operators) if (o.when !== undefined) whenTest(o.when, config.params);
  for (const lp of config.ledPrec ?? []) if (lp.when !== undefined) whenTest(lp.when, config.params);
  for (const t of tokens) if (t.template?.holeCtx !== undefined) ctxEquation(t.template.holeCtx, config.params);
  // Every goal's name is a word each target can spell (TS 'name', Go GoalName, Rust Goal::Name) and its
  // equations name declared parameters (goalWords throws by name).
  for (const name of Object.keys(config.goals ?? {})) if (!/^[a-z][A-Za-z0-9]*$/.test(name)) throw new Error(`goal '${name}': a goal's name is a lowercase word of ASCII letters and digits`);
  goalWords(config);
  // The fields injections were declared in before `manifest.injections` (markup-view.ts markupInjectMoved).
  if ((config.markup && 'inject' in config.markup) || (config.manifest && 'injectTo' in config.manifest)) throw new Error(markupInjectMoved);
  // Every rule or token an injection contributes is declared (each throws by name).
  for (const inj of config.manifest?.injections ?? []) {
    for (const c of inj.contribute) if (typeof c === 'string' && !tokens.some((t) => t.name === c) && !rules.some((r) => r.name === c)) throw new Error(`injection ${inj.scopeName}: '${c}' is not a declared rule or token`);
  }
  const grammar = { name: config.name, ...(config.displayName !== undefined ? { displayName: config.displayName } : {}), scopeName: config.scopeName, tokens, precs, ledPrecs: config.ledPrec, ...(config.params ? { params: config.params } : {}), ...(config.goals ? { goals: config.goals } : {}), ...(config.composeGt ? { composeGt: true as const } : {}), ...(config.composeLt ? { composeLt: true as const } : {}), ...(config.punctNotBefore ? { punctNotBefore: config.punctNotBefore } : {}), ...(config.assignTargets ? { assignTargets: config.assignTargets } : {}), rules, entryRule, scopeOverrides, contextualScopes, markup: config.markup, elements: config.elements, ...(embeds ? { embeds } : {}), indent: config.indent, newline: config.newline, ...(config.whitespace ? { whitespace: config.whitespace } : {}), expressionRule: config.expression ? names.get(config.expression) : undefined, aliasScopes: config.aliasScopes, canonicalRepoNames: config.canonicalRepoNames, textmateScopes: config.textmateScopes, ...(config.openParenIsFunction ? { openParenIsFunction: true } : {}), manifest: config.manifest, treeSitterConflicts: config.treeSitterConflicts, treeSitterContextualNames: config.treeSitterContextualNames };
  tokenGates(grammar);   // refuses a gate no lexer reads, by name

  // A `templateStart` reads one token of a template, so it stands only where nothing is consumed:
  // inside a `not(…)`, or in a rule every reference to which is inside one or in another such rule.
  {
    const entryName = findEntryRule(grammar);
    const consumedRefs = new Map<string, Set<string>>();   // rule -> the rules that reference it outside any not(…)
    const heads: { rule: string; token: string }[] = [];
    const walk = (owner: string, e: RuleExpr, looked: boolean): void => {
      if (!e || typeof e !== 'object') return;
      if (e.type === 'ref') {
        if (e.head && !looked) heads.push({ rule: owner, token: e.name });
        for (const n of [e.name, e.hole]) if (n !== undefined && !looked) { let s = consumedRefs.get(n); if (!s) consumedRefs.set(n, s = new Set()); s.add(owner); }
        return;
      }
      if (e.type === 'not') { walk(owner, e.body, true); return; }
      if ('body' in e && e.body) walk(owner, e.body as RuleExpr, looked);
      if ('items' in e) (e.items as RuleExpr[]).forEach((x) => walk(owner, x, looked));
      if (e.type === 'sep') walk(owner, e.element, looked);
    };
    rules.forEach((r) => walk(r.name, r.body, false));
    // The rules reached only through lookaheads: every rule but the entry points, less (to a fixed
    // point) each rule a consumed rule references outside a lookahead.
    const lookedOnly = new Set<string>(rules.map((r) => r.name).filter((n) => n !== entryName && n !== grammar.expressionRule));
    for (let changed = true; changed;) {
      changed = false;
      for (const n of lookedOnly) if ([...consumedRefs.get(n) ?? []].some((f) => !lookedOnly.has(f))) { lookedOnly.delete(n); changed = true; }
    }
    for (const h of heads) if (!lookedOnly.has(h.rule)) throw new Error(`rule ${h.rule}: templateStart(${h.token}) reads one token of a template and leaves its holes unread, so it stands only inside a not(…) or in a rule reached only through one`);
  }

  // Nullable NON-ENTRY rules are a definition error: the engine never returns an empty match for a
  // rule, so such a rule's empty case is unreachable and references to it fail silently where the
  // author expected an empty match.
  const entryName = findEntryRule(grammar);
  const { nullableRules, exprNullable } = computeNullableRules(grammar), nullable = [...nullableRules].filter((n) => n !== entryName);
  if (nullable.length > 0) {
    const list = nullable.map((n) => `'${n}'`).join(', ');
    throw new Error(
      `Rule${nullable.length > 1 ? 's' : ''} ${list} can match the empty string, but a rule never succeeds with an `
      + `empty match (an empty alternative cannot win longest-match), so the empty case is unreachable: a `
      + `reference to it fails wherever it would have matched nothing. Inline the combinator at the use site `
      + `(e.g. \`many(X)\` in the sequence instead of a \`rule(() => [[many(X)]])\`), or make the rule non-empty `
      + `and wrap references in \`opt(...)\` where emptiness is intended.`,
    );
  }
  // So is an arm that begins with its own rule and can take nothing after it (`[$, many('!')]`): the engine tries such arms
  // for as long as one matches, and that one always does (a rule that is itself and nothing more, without end).
  for (const r of grammar.rules) for (const arm of r.body.type === 'alt' ? r.body.items : [r.body]) {
    const items = arm.type === 'seq' ? arm.items : [arm], head = items[0]?.type === 'notLeftLeaf' ? 1 : 0, self = items[head];
    if (self?.type !== 'ref' || self.name !== r.name || items.slice(head + 1).some((x) => x.type === 'op' || x.type === 'postfix' || !exprNullable(x))) continue;
    throw new Error(
      `Rule '${r.name}': an alternative that begins with '${r.name}' itself can match nothing after it, so it would match without end. `
      + `Make what follows match at least one token (e.g. \`many1(X)\` instead of \`many(X)\`, or X instead of \`opt(X)\`).`,
    );
  }
  return grammar;
}
