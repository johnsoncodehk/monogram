// ShapeSpec v2: the CORE CALCULUS a shape is written in. A shape maps each (rule, arm NAME) of a
// grammar to a TERM: plain data over the arm's NAMED children (src/grammar/grammar-names.ts), closed
// under the operators below. There is no escape to code: a spec holding a function, or a term
// tag not listed here, is rejected when it is loaded (src/shape/shape2-eval.ts `defineShape`).
//
// It is an attribute grammar in a restricted form:
// - The node's VALUE is a synthesized attribute: computed from its arm and its named children.
//   A value term may also read the node's INHERITED attributes (`inh`).
// - Further SYNTHESIZED attributes (`synthesized`) are scalars computed from the arm and the
//   children's scalars / syntheses only. They never read inherited context, so each is a
//   function of the node's own subtree.
// - INHERITED attributes (`inherited`) are scalars a parent hands each child. An equation is a
//   constant or a copy of the parent's own inherited attribute; every (parent arm, child) not
//   given an equation gets the attribute's default. So inherited context is a finite label set
//   that flows down, decided by the parent's ARM and the child's NAME; it never carries a value
//   or a subtree. That is the declared, limited use of outer context, and it is what tells the
//   generator which nodes depend on where they sit (see `dependencies` in shape2-eval.ts).
// - One inherited attribute type is not a scalar: a NODE-VALUED attribute (`NodesAttr`), an
//   immutable list of nodes built from children to the LEFT of the child it feeds (tsc's
//   `modifiers`, which the arms wrapping a declaration hand the declaration). It is L-attributed
//   by construction and placed only, never inspected.
// - One list-level construct, THREADED state (`thread`), is the only way a node's context can
//   depend on its SIBLINGS: a parent arm, for a repeated child, threads one scalar left to right
//   across the repetition's iterations (the ELEMENTS): element k receives state k as the
//   inherited attribute; state 0 is the equation's `init` (a constant or a copy of the parent's
//   attribute, like any inherited equation); state k+1 is `next`, a scalar term over state k
//   (`var(acc)`) and element k's OWN children and their synthesized attributes, nothing else
//   (no `inh`, no child outside the element). So an element's context is a function of the
//   synthesized attributes of the elements before it: the directive prologue (a statement is a
//   directive while every statement before it in a Program / function body is one) is
//   `thread(init, 'p', and(v('p'), syn('directive', 'stmt')))`. Nothing else reads a sibling.
//
// Each operator's dependency class is in OPERATORS (`synthesized`: own subtree only;
// `inherited`: reads the parent's context). The survey's primitives (P2 type by operator text,
// P3 present / text / armOf, P5 conditional wrapping, P6 pass-through, P7 list fold / map) are
// these operators or short compositions of them (the constructor helpers at the end).

import type { Grammar } from '../grammar/types.ts';

/** A scalar a term computes. */
export type Scalar = string | number | boolean | null;
export type ScalarType = 'string' | 'number' | 'bool';

/** A span: the start of `from` to the end of `to`; each a child name or a bound variable. A
 * list-valued child contributes its first element's start / its last element's end. Without a
 * span, a node spans the arm (its CST node).
 *
 * `{ after: X }` is ZERO WIDTH at the END of X: a node that consumed no token, placed where the
 * previous token ends (tsc's "missing" nodes: an `OmittedExpression` for an array hole is built
 * at getNodePos, the end of the token before it: in `[e, , f]` at the end of the first `,`; in
 * `[,]` at the end of `[`). X is a child that is always present in its scope (a required child:
 * an optional or repeated one is a load error, since it can be absent and the previous token is
 * not then X) or a bound variable.
 *
 * `{ inside: X }` is X without its DELIMITERS, where X is a token that always starts with the same text (`@name`: its
 * name) or a part of a template literal (the
 * `quasi` / `head` / `literal` leaves of a template reference: see TemplateView in
 * src/shape/shape2-eval.ts): ESTree's TemplateElement spans the text between `` ` `` / `}` and `${` /
 * `` ` ``. The delimiters are the template token's own (its `template` config), known when the
 * spec is loaded; any other X is a load error. */
export type Span = { from: string; to: string } | { after: string } | { inside: string };

export type Term =
  /** A constant scalar. */
  | { t: 'const'; value: Scalar }
  /** No value: a node field holding it is omitted; a list element holding it is null. */
  | { t: 'absent' }
  /** The value of a named child: a rule node's value under its own rule's mapping (a list when
   * the child repeats; absent when an optional child is missing). Pass-through (P6) is an arm
   * whose term is just `child`. */
  | { t: 'child'; name: string }
  /** The source text of a named single child, or of the arm when `name` is omitted; with `to`, the text from the start of `name`
   * to the end of `to`, as a span `{ from, to }` reads them (a name the grammar reads in several tokens: JSX's `data-id`). */
  | { t: 'text'; name?: string; to?: string }
  /** A closed leaf cooking function (COOK_FNS) applied to a named leaf's text (some are absent
   * for some spellings: `tsNumericLiteralFlags` of a literal tsc flags nothing on). In a checks spec it may be a
   * rule node's text too, and so may a `name`'s: a grammar that reads a name character by character has no leaf
   * for it (regexp.ts). It lowers to the same function over the node's span. */
  | { t: 'cook'; fn: CookFn | CheckCookFn; name: string }
  /** Whether an optional child is present / a repeated child has at least one element. */
  | { t: 'present'; name: string }
  /** The arm name of a named rule-node child, or the branch name of a named inline alternation. */
  | { t: 'armOf'; name: string }
  /** A synthesized attribute of a named rule-node child (`name`), or of this node (no `name`). */
  | { t: 'syn'; attr: string; name?: string }
  /** An inherited attribute of this node. */
  | { t: 'inh'; attr: string }
  /** A node. `type` is a string term (a constant, or a `match` on an operator's text: P2). */
  | { t: 'node'; type: Term; fields: Record<string, Term>; span?: Span }
  /** A plain record (a value that is not a node, e.g. ESTree's `regex: { pattern, flags }`). An
   * arm whose whole term is a record makes its rule RECORD-VALUED (see `get`). */
  | { t: 'record'; fields: Record<string, Term> }
  /** A field of a named child's value, where the child's rule is RECORD-VALUED: every mapped arm
   * of that rule is a `record` term, all with the same field names (an arm without a value for
   * one writes `absent`). Such a rule is an interface, not a node: its child is read only through
   * `get` (`child` of it is a load error), and `get` of a field the rule does not declare, or of a
   * child of any other rule, is a load error. Only records are projectable, never a node's fields,
   * so a parent reads no descendant beyond what the child's rule exposes. A helper rule that the
   * grammar factors out of one production (ForHead: the `( … )` of a `for` statement, whose node
   * also holds the body) is mapped this way. */
  | { t: 'get'; name: string; field: string }
  /** A case on the KIND of the node a named single child was built as (`cases`: kind -> term; `else`: any other; without it, no
   * case is an error). With `field` and `with`, the one place a parent looks into a child's NODE: where the oracle's
   * tree gives a construct another shape under some parent, the parent restates the child it has instead of handing
   * it context: a type's name `A` (a TypeReference) left of `<` or `.` is the bare Identifier in it; the union left of
   * `|` gives its members; an `export` joins the declaration's modifiers. An absent optional child has no value here
   * either (the term is absent). */
  | { t: 'onKind'; name: string; cases: Record<string, Term>; else?: Term }
  /** A field of the node a named single child was built as (absent when the node leaves it out): under a case of `onKind` of
   * that child, or in the fields of a `with` of it. A kind no node term gives that field is an error. */
  | { t: 'field'; name: string; field: string }
  /** The node a named single child was built as, with `fields` put in place of its own (their kind and their order stay); it
   * spans the arm, or `span`. The child's node is taken over, not copied from: an arm that says `with(x)` uses the value of
   * x nowhere else. A kind no node term gives all of `fields` is an error, so every node term of a kind that may
   * be restated writes them (`absent` where it has none). */
  | { t: 'with'; name: string; fields: Record<string, Term>; span?: Span }
  /** A list; a `spread` item splices a list-valued term in. */
  | { t: 'list'; items: (Term | { spread: Term })[] }
  /** `list` without its final element when `cond` (a bool) holds; an empty list stays empty. The
   * condition is an ordinary term over the arm's children, never an absence test on the list's
   * values (a hole a spec writes as null and a missing child stay distinct). An array pattern or
   * literal is `[ E? (, E?)* ]` in the grammar and both oracles drop its final element when that
   * is a hole (`[a,]` -> [a]; `[a,,]` -> [a, hole]; `[,]` -> [hole]): the condition is the fold
   * "the final iteration's element is absent". */
  | { t: 'dropLastIf'; cond: Term; list: Term }
  /** A case on a string term; `else` when no case matches (without it, no match is an error). */
  | { t: 'match'; on: Term; cases: Record<string, Term>; else?: Term }
  | { t: 'if'; cond: Term; then: Term; else: Term }
  | { t: 'and' | 'or'; args: Term[] }
  | { t: 'not'; arg: Term }
  /** `of`, or `else` when `of` is absent. */
  | { t: 'orElse'; of: Term; else: Term }
  /** Dispatch on the branch taken by a named inline alternation; each case is evaluated in that
   * branch's scope (its own named children, then the enclosing arm's). */
  | { t: 'branch'; name: string; cases: Record<string, Term> }
  /** For each iteration of the repetition holding `over`, the body, in that iteration's scope
   * (the iteration's own children by name, then the enclosing scope's). */
  | { t: 'map'; over: string; body: Term }
  /** Left fold over the iterations of the repetition holding `over`: `acc` is bound to `init`
   * (spanning `init`'s child), then to each body result (spanning from the first item to the
   * iteration). A left-nested chain (tsc's comma `BinaryExpression`) is a fold. right: from the last
   * iteration to the first, `acc` with the span of the value it is bound to (a right-nested chain:
   * tsc's `namespace A.B {}`, a module in the body of a module). */
  | { t: 'fold'; over: string; init: Term; acc: string; body: Term; right?: true }
  /** Bind a name to a value for `body`; its span is the value's span (a node) or the arm's. */
  | { t: 'let'; name: string; value: Term; body: Term }
  | { t: 'var'; name: string }
  /** NAMES, a checks spec only (CHECK_OPS): the names a scope declares or a construct uses, as a bag of
   * occurrences (src/shape/names.ts: a name's VALUE and where it stands, repeats kept). `name`: the
   * occurrence a leaf is, cooked by `fn` (an absent leaf: none). `union` of no bag is the empty one, and
   * so is a names term with no value (`syn` of an absent child); `syn` of a list is the union over it. */
  | { t: 'name'; name: string; fn: CookFn | CheckCookFn }
  | { t: 'union'; args: Term[] }
  /** The occurrences whose name occurs earlier in `of`. */
  | { t: 'repeated'; of: Term }
  /** The occurrences of `of` whose name is / is not a name of `in`. */
  | { t: 'within' | 'without'; of: Term; in: Term }
  /** NUMBERS, a checks spec only (CHECK_OPS): how many occurrences a bag has; whether `a` is less than `b`
   * (false where either is absent). They lower to the size every pair of a bag's arena keeps (names.ts), and
   * to `<` over the type of a `number` attribute. */
  | { t: 'count'; of: Term }
  | { t: 'less'; a: Term; b: Term }
  /** A checks spec only (CHECK_OPS): whether the list `name` is the element of (`sep`) ends in a delimiter,
   * which the tree holds and no name reaches (`{ ...a, }`). It lowers to how the binding loop of the list
   * ended: after a delimiter, not after an element. */
  | { t: 'trailing'; name: string };

export type TermTag = Term['t'];

/** Each operator's dependency class: `synthesized` reads only the node's own subtree; `inherited`
 * reads the context the parent hands down. `synAttr` marks the operators a synthesized
 * attribute's equation may use (scalars over the subtree only). */
export const OPERATORS: Record<TermTag, { dep: 'synthesized' | 'inherited'; synAttr: boolean }> = {
  const: { dep: 'synthesized', synAttr: true },
  absent: { dep: 'synthesized', synAttr: true },
  child: { dep: 'synthesized', synAttr: false },
  text: { dep: 'synthesized', synAttr: true },
  cook: { dep: 'synthesized', synAttr: true },
  present: { dep: 'synthesized', synAttr: true },
  armOf: { dep: 'synthesized', synAttr: true },
  syn: { dep: 'synthesized', synAttr: true },
  inh: { dep: 'inherited', synAttr: false },
  node: { dep: 'synthesized', synAttr: false },
  record: { dep: 'synthesized', synAttr: false },
  get: { dep: 'synthesized', synAttr: false },
  onKind: { dep: 'synthesized', synAttr: false },
  field: { dep: 'synthesized', synAttr: false },
  with: { dep: 'synthesized', synAttr: false },
  list: { dep: 'synthesized', synAttr: false },
  dropLastIf: { dep: 'synthesized', synAttr: false },
  match: { dep: 'synthesized', synAttr: true },
  if: { dep: 'synthesized', synAttr: true },
  and: { dep: 'synthesized', synAttr: true },
  or: { dep: 'synthesized', synAttr: true },
  not: { dep: 'synthesized', synAttr: true },
  orElse: { dep: 'synthesized', synAttr: true },
  branch: { dep: 'synthesized', synAttr: true },
  map: { dep: 'synthesized', synAttr: false },
  fold: { dep: 'synthesized', synAttr: false },
  let: { dep: 'synthesized', synAttr: false },
  var: { dep: 'synthesized', synAttr: false },
  name: { dep: 'synthesized', synAttr: false },
  union: { dep: 'synthesized', synAttr: false },
  repeated: { dep: 'synthesized', synAttr: false },
  within: { dep: 'synthesized', synAttr: false },
  without: { dep: 'synthesized', synAttr: false },
  count: { dep: 'synthesized', synAttr: false },
  less: { dep: 'synthesized', synAttr: false },
  trailing: { dep: 'synthesized', synAttr: true },
};
/** The operators of a checks spec only (over names, and over numbers): no shape builds a value from them. */
export const CHECK_OPS: ReadonlySet<TermTag> = new Set<TermTag>(['name', 'union', 'repeated', 'within', 'without', 'count', 'less', 'trailing']);

/** The closed set of leaf cooking functions: each a pure function of one leaf's source text.
 * Every printer will implement exactly these (shape2-eval.ts holds the reference definitions). */
export const COOK_FNS = [
  'identifierName',   // an IdentifierName's StringValue: `a` / `\u{61}` escapes decoded
  'stringValue',      // a string literal's SV (ECMA-262 12.9.4): quotes removed, escapes decoded
  'numberValue',      // a NumericLiteral's MV: decimal, `0x` / `0o` / `0b`, legacy octal, `_` separators
  'bigintValue',      // a BigInt literal's value as decimal digits + `n` (the oracles' JSON form of a bigint)
  'bigintText',       // a BigInt literal as written, without the `n` suffix and `_` separators (ESTree `bigint`)
  'privateName',      // a PrivateIdentifier's name: the text after `#`, escapes decoded
  'tsNumericText',    // tsc's NumericLiteral text: the MV as a JavaScript number string (`0x1F` -> "31", `1.50` -> "1.5")
  'tsNumericLiteralFlags', // tsc's numericLiteralFlags (TokenFlags of the literal's spelling), absent when none
  'tsBigIntText',     // tsc's BigIntLiteral text: as written, `_` separators removed
  'hasExtendedUnicodeEscape', // whether a string literal or a template part holds a valid `\u{...}` escape (tsc stores it on every string, and on a template part only when true)
  'regexPattern',     // a RegularExpressionLiteral's body (between the slashes)
  'regexFlags',       // a RegularExpressionLiteral's flags
  'stringBody',       // a string literal's source between its quotes, escapes kept (ESTree's `directive`)
  // A template literal's part (the token of a `quasi` / `head` / `literal` leaf, delimiters
  // included: `` `a${ ``, `` }b` ``; the text between them is the part's body):
  'templateCooked',   // the TV (ECMA-262 13.15.3): escapes decoded, CR / CRLF as LF; null when an escape is invalid (a tagged template's NotEscapeSequence)
  'templateRaw',      // the TRV: the body as written, CR / CRLF as LF (ESTree `raw`)
  'tsTemplateText',   // tsc's `text`: the TV, but an invalid escape keeps its backslash and the characters after it stay ordinary text
  'tsTemplateRawText', // tsc's `rawText`: the body exactly as written (CR / CRLF kept)
  'tsJsxBlankText',   // tsc's containsOnlyTriviaWhiteSpaces of a JSX text: whether it is blank and holds a line break
  'tsTemplateFlags',  // tsc's templateFlags (TokenFlags of the body's escapes: ExtendedUnicodeEscape 8, UnicodeEscape 1024, ContainsInvalidEscape 2048, HexEscape 4096), absent when none
] as const;
export type CookFn = (typeof COOK_FNS)[number];
/** The leaf functions of a checks spec only (src/shape/checks.ts): no shape builds a value from one, so
 * no parser carries them. */
export const CHECK_COOK_FNS = [
  'legacyEscape',     // whether a string literal holds a LegacyOctalEscapeSequence or a NonOctalDecimalEscapeSequence (ECMA-262 12.9.4: `\1`, `\01`, `\8`; `\0` alone is neither)
  // Of a regular expression (regexp.ts, regexp.checks.ts):
  'regexpGoal',       // the goal its flags give the pattern: `unicodeSets` (`v`), `unicode` (`u`), else `legacy`
  'decimalValue',     // the MV of DecimalDigits (`{007}` is 7: no legacy octal)
  'hexValue',         // the MV of HexDigits, no prefix
  'regexpCharacter',  // the CharacterValue of one character of a pattern, a code point: `a`, `\n`, `\cA`, `\x41`, `\u{1f600}`, `\101`
  'regexpName',       // a group's name, escapes decoded; the empty string when it is no IdentifierName
  'loneSurrogate',    // whether a string literal's value holds a surrogate code unit without its other half (not IsStringWellFormedUnicode)
] as const;
export type CheckCookFn = (typeof CHECK_COOK_FNS)[number];

/** A synthesized scalar attribute: an equation per (rule, arm); an arm without one takes
 * `default` (required unless every arm of every rule that is asked has an equation). */
export type SynAttr<R extends string = string> = { type: ScalarType; default?: Scalar; rules: ByRule<R, Record<string, Term>> };
/** A threaded equation (see the header): on a REPEATED child of the arm's own scope. Every rule
 * node inside iteration k of the innermost repetition holding that child (the child itself, or
 * the rule nodes of the branch an alternation took there) receives state k; state 0 is `init`
 * (a constant or `inh` of the parent's attribute), state k+1 is `next` evaluated in iteration
 * k's scope (only that iteration's children) with `acc` bound to state k. */
export type ThreadEq = { t: 'thread'; init: Term; acc: string; next: Term };
/** An equation of a CHECKS spec read in the scope that HOLDS its child: a name in `of` is a child of
 * the innermost branch that holds the child being fed, else of the scope around that branch, and so on
 * out to the arm. (Any other equation is read in the arm's own scope, whatever branch its child is
 * in.) An arm with several branches that hold a child of one name needs it: `body` in the equation of
 * the parameters of `if (a) function f() {} else function g() {}` is the body of the function they
 * belong to. It lowers to a conditional on the arm's branches: `of` compiled once per scope that holds
 * the child, chosen by the branch the parser took. */
export type OwnEq = { t: 'own'; of: Term };
/** An inherited equation: a constant, `inh` of the parent's own attribute, a thread, or an `own`. */
export type InhEq = Term | ThreadEq | OwnEq;
/** An inherited scalar attribute: per (rule, arm, child name) an equation (InhEq); every other
 * child, and the root, gets `default`. An arm holding a thread for the attribute has no other
 * equation for it. */
export type InhAttr<R extends string = string> =
  | { type: ScalarType; default: Scalar; rules: ByRule<R, Record<string, Record<string, InhEq>>>; copy?: boolean; values?: readonly string[] }
  | NodesAttr<R>;
/* `copy: true` (an AUTOCOPY attribute): a child with no equation receives the parent's value instead
 * of `default` (which is then the root's value only), and so does a template hole, from the arm that
 * holds the template. Context that holds everywhere below a construct until another construct
 * resets it (inside a function; in a derived class's constructor) is written once per construct
 * that sets it, not once per arm it passes through.
 * `values`: every value a `string` attribute can be given at the root of a checks spec (another is an error). */
/** A NODE-VALUED inherited attribute: an immutable list of nodes a parent arm builds from what
 * sits to the LEFT of the child it hands them to, and that child's arm places in its own node.
 * tsc's `modifiers`: the `export` / `declare` words and the outer decorators sit in the Decl arms
 * that wrap a declaration, and tsc puts them on the inner declaration node (`export declare
 * function f(): void;` is one FunctionDeclaration whose modifiers are [ExportKeyword,
 * DeclareKeyword]). Its default, at the root and for every child without an equation, is the
 * empty list. An equation is a value term (list / spread / child / inh / node / ..., no `syn`,
 * `get`, `fold`, `let`) that reads only children strictly to the LEFT of the child it feeds, so
 * it is L-attributed by construction. The attribute is IMMUTABLE: `inh` of it (and a `let`
 * variable bound to it) appears only as a `spread` item of a list, a span endpoint, or under
 * `present` (non-empty); anything else is a load error. A list-valued variable spans its first
 * element's start to its last element's end, as a list-valued child does, so a receiver that
 * starts at its first inherited node says so: `let_('m', inh('modifiers'), iff(present('m'),
 * node(T, {...}, { from: 'm', to: … }), node(T, {...})))`. */
export type NodesAttr<R extends string = string> = { type: 'nodes'; rules: ByRule<R, Record<string, Record<string, Term>>> };

/** A table keyed by rule name: with the grammar's rule names known (`R`, from `defineGrammar`'s
 * type), a key that is not one of them is a TypeScript error; arm and child names are strings,
 * checked when the shape is loaded (`defineShape`). */
export type ByRule<R extends string, X> = string extends R ? Record<string, X> : { [K in R]?: X };

/** A NAMES attribute of a checks spec: its value is a bag of names (the `names` operators); an arm
 * without an equation, and the root, has the empty one. Inherited, `copy` is a scalar attribute's. */
export type NamesSyn<R extends string = string> = { type: 'names'; rules: ByRule<R, Record<string, Term>> };
export type NamesInh<R extends string = string> = { type: 'names'; rules: ByRule<R, Record<string, Record<string, InhEq>>>; copy?: boolean };
/** A CHECK (src/shape/checks.ts): on a node of its (rule, arm), the diagnostic `id` / `message` when
 * `when` (a bool term over the arm, its children's synthesized attributes and its own inherited
 * ones) holds; it spans the child `at` (a child of the arm or of a branch it took, present when
 * `when` holds), or the node. With `each` (a names term) in place of `when`: one diagnostic per
 * occurrence, at the occurrence, `{name}` in the message standing for its name; an occurrence that
 * is an error because of another one (`repeated`, `within`) is reported at the later of the two, with
 * the earlier as the diagnostic's `related` place. */
export type Check = { id: string; when: Term; at?: string; message: string } | { id: string; each: Term; message: string } | EmbeddedCheck;
/** A check of a leaf that is a text of ANOTHER grammar (a regular expression, one token of JavaScript): the leaf
 * `leaf` (absent: nothing) is parsed with the grammar `as` was defined over, in the goal the string term `goal`
 * names, and `as` checks the tree, its own inherited attribute `goal` given the same word. Where the text does not parse, and at each diagnostic of `as`, this check
 * raises its `id`; places are the text's own. `as` is a finished `Checks` (defineChecks), so two grammars never
 * share a scope: all that passes between them is the goal.
 *
 * It lowers to two calls on the leaf's slice of the source, with its start as the base of every offset: the
 * parser emitted for the second grammar, then its emitted checks. A second emitted parser is what it costs. */
export type EmbeddedCheck = { id: string; leaf: string; as: { spec: ChecksSpec; shape: { source: Grammar } }; goal: Term };
/** A CHECKS spec: the attribute calculus of a shape (synthesized and scalar inherited attributes)
 * with checks in place of values, over a FINISHED tree: an inherited equation may read any scalar
 * of the parent arm (its children's synthesized attributes included), and a synthesized equation
 * may fold over a repetition (`fold` with `var`), since nothing is built while the text is read. */
export type ChecksSpec<R extends string = string> = {
  name: string;
  synthesized?: Record<string, SynAttr<R> | NamesSyn<R>>;
  inherited?: Record<string, Extract<InhAttr<R>, { default: Scalar }> | NamesInh<R>>;
  checks: ByRule<R, Record<string, Check[]>>;
};

export type NodeKeys = { kind?: string; start?: string; end?: string };
export const nodeKeysOf = (spec: { node?: NodeKeys }): { kind: string; start: string; end: string } =>
  ({ kind: spec.node?.kind ?? 'kind', start: spec.node?.start ?? 'start', end: spec.node?.end ?? 'end' });
export type ShapeSpec<R extends string = string> = {
  name: string;
  /** Every arm of every rule in `rules` must be mapped (an unmapped arm is a load error), and
   * every `branch` must have a case for each branch. Without it, evaluating an unmapped arm
   * throws `ShapeUnmapped` naming it. */
  total?: boolean;
  /** The keys a node value holds its kind and span under, beside its fields, in this order (one
   * flat object per node: `{ [kind]: …, [start]: …, [end]: …, ...fields }`). Default `kind`,
   * `start`, `end`; ESTree's are `type`, `start`, `end`. A node term with a field of one of these
   * names is a load error. */
  node?: NodeKeys;
  /** rule -> arm name -> the arm's value. */
  rules: ByRule<R, Record<string, Term>>;
  synthesized?: Record<string, SynAttr<R>>;
  inherited?: Record<string, InhAttr<R>>;
};

// ── Constructor helpers: plain-data builders, and the survey's primitives as sugar ──

export const c = (value: Scalar): Term => ({ t: 'const', value });
export const absent: Term = { t: 'absent' };
export const child = (name: string): Term => ({ t: 'child', name });
/** The name of a literal the grammar gives none: its text (`present(literal('?'))`, `node(K, {}, { from: literal('declare'), … })`).
 * Where the scope (the arm, or the branch) has it more than once: which of how many, so a grammar that adds or drops one is an
 * error where the shape is defined, never another literal read. */
export const literal = (value: string, i = 1, of = 1): string => `'${value}'${of === 1 ? '' : ` ${i} of ${of}`}`;
export const text = (name?: string, to?: string): Term => ({ t: 'text', ...(name === undefined ? {} : { name }), ...(to === undefined ? {} : { to }) });
export const cook = (fn: CookFn | CheckCookFn, name: string): Term => ({ t: 'cook', fn, name });
export const present = (name: string): Term => ({ t: 'present', name });
export const armOf = (name: string): Term => ({ t: 'armOf', name });
export const syn = (attr: string, name?: string): Term => (name === undefined ? { t: 'syn', attr } : { t: 'syn', attr, name });
export const inh = (attr: string): Term => ({ t: 'inh', attr });
export const node = (type: string | Term, fields: Record<string, Term> = {}, span?: Span): Term =>
  ({ t: 'node', type: typeof type === 'string' ? c(type) : type, fields, ...(span ? { span } : {}) });
export const record = (fields: Record<string, Term>): Term => ({ t: 'record', fields });
export const get = (name: string, field: string): Term => ({ t: 'get', name, field });
export const onKind = (name: string, cases: Record<string, Term>, orElse?: Term): Term => ({ t: 'onKind', name, cases, ...(orElse ? { else: orElse } : {}) });
export const field = (name: string, of: string): Term => ({ t: 'field', name, field: of });
export const with_ = (name: string, fields: Record<string, Term>, span?: Span): Term => ({ t: 'with', name, fields, ...(span ? { span } : {}) });
export const list = (...items: (Term | { spread: Term })[]): Term => ({ t: 'list', items });
export const spread = (of: Term): { spread: Term } => ({ spread: of });
export const dropLastIf = (cond: Term, of: Term): Term => ({ t: 'dropLastIf', cond, list: of });
export const match = (on: Term, cases: Record<string, Term>, orElse?: Term): Term =>
  ({ t: 'match', on, cases, ...(orElse ? { else: orElse } : {}) });
export const iff = (cond: Term, then: Term, otherwise: Term): Term => ({ t: 'if', cond, then, else: otherwise });
export const and = (...args: Term[]): Term => ({ t: 'and', args });
export const or = (...args: Term[]): Term => ({ t: 'or', args });
export const not = (arg: Term): Term => ({ t: 'not', arg });
export const orElse = (of: Term, otherwise: Term): Term => ({ t: 'orElse', of, else: otherwise });
export const branch = (name: string, cases: Record<string, Term>): Term => ({ t: 'branch', name, cases });
export const map = (over: string, body: Term): Term => ({ t: 'map', over, body });
export const fold = (over: string, init: Term, acc: string, body: Term): Term => ({ t: 'fold', over, init, acc, body });
export const foldRight = (over: string, init: Term, acc: string, body: Term): Term => ({ t: 'fold', over, init, acc, body, right: true });
export const let_ = (name: string, value: Term, body: Term): Term => ({ t: 'let', name, value, body });
export const v = (name: string): Term => ({ t: 'var', name });
export const name = (leaf: string, fn: CookFn | CheckCookFn = 'identifierName'): Term => ({ t: 'name', name: leaf, fn });
export const union = (...args: Term[]): Term => ({ t: 'union', args });
/** The union of a names term over the iterations of a repetition. */
export const unionOf = (over: string, body: Term): Term => fold(over, union(), 'names', union(v('names'), body));
export const repeated = (of: Term): Term => ({ t: 'repeated', of });
export const within = (of: Term, names: Term): Term => ({ t: 'within', of, in: names });
export const without = (of: Term, names: Term): Term => ({ t: 'without', of, in: names });
export const count = (of: Term): Term => ({ t: 'count', of });
export const less = (a: Term, b: Term): Term => ({ t: 'less', a, b });
export const trailing = (name: string): Term => ({ t: 'trailing', name });
export const own = (of: Term): OwnEq => ({ t: 'own', of });
export const thread = (init: Term, acc: string, next: Term): ThreadEq => ({ t: 'thread', init, acc, next });

/** P2: a node type chosen by a child's text (an operator or a leaf), from a table. */
export const typeByText = (name: string, table: Record<string, string>): Term =>
  match(text(name), Object.fromEntries(Object.entries(table).map(([k, ty]) => [k, c(ty)])));
/** P5: wrap `inner` in a node of `type` holding it as `field` when `cond` holds. */
export const wrapIf = (cond: Term, type: string, field: string, inner: Term): Term =>
  let_('$wrapped', inner, iff(cond, node(type, { [field]: v('$wrapped') }), v('$wrapped')));

/** The constant kinds a node term's `type` can give, or null when it is not a closed set. */
export function kindsOf(t: Term): string[] | null {
  if (t.t === 'const') return typeof t.value === 'string' ? [t.value] : null;
  if (t.t === 'match') {
    const out: string[] = [];
    for (const x of [...Object.values(t.cases), ...(t.else ? [t.else] : [])]) {
      const k = kindsOf(x);
      if (k === null) return null;
      for (const y of k) if (!out.includes(y)) out.push(y);
    }
    return out;
  }
  return null;
}

/** One order of a kind's fields that keeps each term's own (the evaluator writes a node's fields as its term lists them): of
 * the fields no remaining one comes before in some term, the first seen; where terms disagree, the first seen. */
export function fieldOrder(orders: string[][]): string[] {
  const before = new Map<string, Set<string>>();
  for (const o of orders) o.forEach((f, i) => { const b = before.get(f) ?? new Set(); o.slice(0, i).forEach((x) => b.add(x)); before.set(f, b); });
  const out: string[] = [], left = [...before.keys()];
  while (left.length) {
    const i = left.findIndex((f) => left.every((x) => x === f || !before.get(f)!.has(x)));
    out.push(...left.splice(Math.max(i, 0), 1));
  }
  return out;
}

/** Each node kind of a spec's value terms with its fields, in their order. */
export function kindFields(spec: ShapeSpec): Map<string, string[]> {
  const orders = new Map<string, Map<string, string[]>>();
  const walk = (x: unknown): void => {
    if (x === null || typeof x !== 'object') return;
    const n = x as Term;
    if (n.t === 'node') for (const k of kindsOf(n.type) ?? []) { const names = Object.keys(n.fields), o = orders.get(k) ?? new Map<string, string[]>(); o.set(names.join(), names); orders.set(k, o); }
    for (const y of Object.values(x)) walk(y);
  };
  walk(spec.rules);
  return new Map([...orders].map(([k, o]) => [k, fieldOrder([...o.values()])]));
}
