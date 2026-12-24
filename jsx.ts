// The JSX layer: `withJsx(base, …)`. It imports nothing from any grammar file, so every one of the
// ECMAScript family can use it: javascriptreact.ts and typescriptreact.ts are a base with the layer,
// and javascript.ts names its own as the grammar its highlighters are generated from.
//
// `withJsx(base, …)` turns ANY ECMAScript-family base grammar — javascript.ts or
// typescript.ts — into its React/JSX dialect WITHOUT re-declaring the base's rules,
// so each react grammar stays a one-liner and the conformance-proven base files are
// untouched. Why post-process the BUILT grammar instead of importing + extending the
// rule objects: combinator rules bind their sibling references by OBJECT IDENTITY at
// definition time, so a JSX-aware `Expr` cannot be spliced into a frozen base by
// reference (the base's `Block`→`Stmt`→`Expr` chain still points at the non-JSX
// `Expr`). The BUILT grammar references rules by NAME, so we patch at that level — the
// JSX rules reference `Expr`/`Type`/`Block` by name and resolve against whichever base
// they are merged into.
//
// The dialect is exactly the JSX delta JavaScript/TypeScript-to-JSX needs:
//   1. Append a `JSXElement` alternative to `Expr` (a NUD: a leading `<` at
//      expression-start is JSX — comparison `<` and generic-call `f<T>` are LEDs that
//      need a left operand, so they never fire at expression-start).
//   2. Drop the `<T>expr` prefix cast from `Expr` (forbidden in .tsx/.jsx — the leading
//      `<` is JSX; `as`/`satisfies` casts are unaffected). It is the only `Expr`
//      alternative that begins with a literal `<`, so it is removed by shape.
//   3. Add the JSX rules, their four region tokens (`/>`, `</`, the children text, the attribute string) and
//      the ELEMENT REGION that lexes them (`elements`, see ELEMENTS): an element is
//      entered where an operand may start, its children are text, and `</` / `/>` are
//      tokens only inside it. Outside elements the base's lexing is unchanged.
//
// Generic type-arguments on a tag (`<List<string>>`) are TypeScript-only, so the JSX
// rules include them only when the base has a `Type` rule (TS) and omit them for the
// type-free JavaScript base.

import { token, rule, arm, field, defineGrammar, sameLine, sep, opt, many, many1, alt, seq, plus, star, noneOf, oneOf, range, altPattern, optPattern, notFollowedBy } from './src/api.ts';
import type { Grammar, RuleDecl, TokenDecl, RuleExpr, ElementRegion } from './src/grammar/types.ts';

// The element region's own tokens (see ELEMENTS below): each exists only inside an element.
// `/>` ends a self-closing tag, `</` opens a close tag in the children, and a children text run
// is one JSXText token: every character up to the next `{` or `<` (`>` and `}` are not text:
// tsc reports them in text, so they end the run and the parser rejects them).
const JSXSelfClose = token(seq('/', '>'));
const JSXClose = token(seq('<', '/'));
const JSXText = token(plus(noneOf('{', '<', '>', '}')));
// An attribute value string, lexed only inside a tag: tsc's `scanJsxAttributeValue` reads to the
// matching quote with no escapes (`b="\"` is the one-character string `\`), across lines.
const JSXString = token(altPattern(seq('"', star(noneOf('"')), '"'), seq("'", star(noneOf("'")), "'")), { scope: 'string.quoted' });

// A `<` at an operand position that begins a TYPE-PARAMETER list (TypeScript bases only), as
// tsc decides it under JSX: `<T,`, `<T =`, `<const T,`, `<T extends U` (not `extends =` /
// `extends >` / `extends /`, which are attributes). A `<T>` followed by a
// parameter list (a function / constructor type or a call signature in a type) is the parser's to tell.
const ws = star(oneOf(' ', '\t', '\n', '\r'));
const idStart = oneOf(range('a', 'z'), range('A', 'Z'), '_', '$');
const idCont = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_', '$');
// The part of a name after a `-` that begins with a digit (`data-1p-ignore`, `a-0x1`): tsc reads on over every identifier
// part. Lexed only right after a `-` inside a name (a part that begins as an identifier does is an Ident). ASCII only: none
// where a character beyond it follows (`b-1é` is an error here, not the name `b-1` and an attribute `é`).
const JSXNamePart = token(seq(range('0', '9'), star(idCont), notFollowedBy(noneOf(range('\0', '#'), range('%', '/'), range(':', '@'), '[', '\\', ']', '^', '`', range('{', '\x7f')))));
// Blanks only: a pattern that skips comments can pass every unit, so each tag would count as read to the end of the
// text, and each edit would lex the rest again; a list with a comment in its head is the parser's to tell too.
// (The name is the whole run, or `<Textends a>` is `T` with a constraint. After `extends` the blanks are refused with the
// others: the blank run must not give one back.)
const typeParameterHead = seq(
  ws, optPattern(seq('const', plus(oneOf(' ', '\t', '\n', '\r')))), idStart, star(idCont), notFollowedBy(idCont), ws,
  altPattern(',', seq('=', notFollowedBy(oneOf('=', '>'))), seq('extends', notFollowedBy(idCont), ws, notFollowedBy(oneOf(' ', '\t', '\n', '\r', '=', '>', '/')))),
);
// What a parameter list can begin with after its `(`, and what only a parameter list does: `(x: T`,
// `(x?: T`, `(...x`; and `(x,` too where the list is not closed (`(one, two), three` is text).
const parameterStart = altPattern('...', noneOf(...' \t\n\r!"#%&\'(*+,-./:;<=>?]^`|}~', range('0', '9')));
const typedParameter = altPattern('...', seq(idStart, star(idCont), ws, oneOf(':', '?')));
// React's highlighting vocabulary, as highlighter data on the region (the lexer does not read it;
// docs/REGIONS.md, "Highlighter data"):
//   • a tag name whose first character is a lowercase ASCII letter is an intrinsic element (tsc's
//     `isIntrinsicJsxName` reads the same range) → `entity.name.tag`; any other is a component →
//     `support.class.component`, as the official TypeScriptReact grammar scopes them;
//   • an HTML character entity in text (`&amp;`, `&#123;`, `&#x1F600;`): one scope-only pattern,
//     its `&` and `;` the entity punctuation (tsc does not decode entities; the text token keeps them);
//   • the children carry `meta.jsx.children`;
//   • `:` in a tag or attribute name is an XML namespace prefix (`svg:rect`, `xlink:href`).
const alnum = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'));
const hex = oneOf(range('0', '9'), range('a', 'f'), range('A', 'F'));
const JSX_HIGHLIGHT = {
  tagName: [
    { match: range('a', 'z'), scope: 'entity.name.tag' },
    { scope: 'support.class.component' },
  ],
  text: [{
    match: seq('&', altPattern(seq('#', plus(range('0', '9'))), seq('#', oneOf('x', 'X'), plus(hex)), seq(oneOf(range('a', 'z'), range('A', 'Z')), star(alnum))), ';'),
    scope: 'constant.character.entity', delimiters: 'punctuation.definition.entity', inStrings: true,
  }],
  childrenScope: 'meta.jsx.children',
  nameJoiners: [{ text: ':', scope: 'punctuation.separator.namespace', prefix: 'namespace' }],
};
const ELEMENTS = (hasTypes: boolean): ElementRegion => ({
  tagOpen: '<', tagClose: '>', closeMarker: '/',
  text: 'JSXText', closeTag: 'JSXClose', selfClose: 'JSXSelfClose',
  hole: { open: '{', close: '}' },
  tagTokens: ['JSXString', { token: 'JSXNamePart', after: '-', inner: true }],
  tagName: 'JSXTagName',   // an end tag spells its start tag's name (`<a.b></a . b>`)
  name: 'jsx',
  highlight: JSX_HIGHLIGHT,
  ...hasTypes ? { typeParameters: { head: typeParameterHead, signature: { open: '(', close: ')', then: ['=>', ':'], begin: parameterStart, certain: typedParameter, unclosed: altPattern(typedParameter, seq(idStart, star(idCont), ws, ',')) } } } : {},
});

// Build the JSX rule + token DECLARATIONS (serialized, name-referenced). The JSX
// rules reference `Ident`/`Expr`/`Type` via stubs of those names, so once spliced into a
// base grammar the names resolve to the base's real ones. Run through
// defineGrammar purely to serialize; only the JSX entries are kept.
function buildJsxDecls(hasTypes: boolean, spreadOperand: JsxSpreadOperand): { rules: RuleDecl[]; tokens: TokenDecl[] } {
  const Ident = token(plus(idCont), { identifier: true }); // stub → supplies the name "Ident"
  const Expr = rule(() => [Ident]); // stub → supplies the name "Expr"
  const Expression = rule(() => [Ident]); // stub → supplies the name "Expression" (the base's comma list)
  const spread = spreadOperand === 'Expression' ? Expression : Expr;
  const Type = rule(() => [Ident]); // stub → supplies the name "Type"
  // JSXElementName: a JSXIdentifier (`Foo`, `data-id`), a JSXNamespacedName (`svg:rect`) or a JSXMemberExpression (`Foo.Bar`);
  // the two are not mixed (`a:b.c`, `a.b:c`). The lexer splits `data-id` into `Ident '-' Ident`, `data-1p` into `Ident '-' JSXNamePart`.
  const part = (more: string) => field(more, alt(Ident, JSXNamePart));
  const name = (first: string, more: string) => [field(first, Ident), many(sameLine, '-', part(more))];
  const namespaced = arm('namespaced', ':', ...name('local', 'localMore'));
  const member = arm('member', many1('.', ...name('member', 'memberMore')));
  // `Ident ('-' part)* rest?`, written so that ONE look at the next token ends a plain name, by far the most common one.
  const nameThen = (...rest: Parameters<typeof alt>) => [field('name', Ident), opt(field('tail', alt(
    arm('hyphens', many1(sameLine, '-', part('more')), opt(field('rest', alt(...rest)))),
    arm('rest', field('rest', alt(...rest))),
  )))];
  const typeArgs = hasTypes ? [opt(field('typeArguments', alt(arm('list', '<', sep(field('type', Type), ','), '>'))))] : [];

  const JSXTagName = rule(() => [arm('name', ...nameThen(namespaced, member))]);
  // An attribute name has no '.' (JSXAttributeName: JSXIdentifier or JSXNamespacedName), unlike a tag name.
  // JSXAttributeValue: a string, `{Expression}`, a JSXElement or a JSXFragment (an arm of JSXElement).
  // A container reads an Expression, a comma list (`b={c, d}`), as tsc and acorn-jsx do
  // (parseExpression); the JSX draft says AssignmentExpression, which neither parser follows.
  const JSXAttrValue = rule(() => [arm('string', field('string', JSXString)), arm('expression', '{', field('expression', Expression), '}'), arm('element', field('element', JSXElement))]);
  const JSXAttr = rule(() => [
    arm('spread', '{', '...', field('expression', spread), '}'),                     // spread attribute {...expr}
    arm('attribute', ...nameThen(namespaced), opt('=', field('value', JSXAttrValue))), // name (= value)?
  ]);
  // A child container: `{ JSXChildExpression? }`, where JSXChildExpression is an Expression (a
  // comma list, as for an attribute value) or `...` and the dialect's spread operand
  // (JSXSpreadChild): a spread needs its operand (`{...}` has no parse), and an empty container
  // (`{}`, `{/* c */}`) takes no `...`.
  const JSXContainer = rule(() => [arm('container', '{', opt(field('content', alt(arm('spread', '...', field('expression', spread)), arm('expression', field('expression', Expression))))), '}')]);
  const JSXChild = rule(() => [
    arm('element', field('element', JSXElement)),
    arm('container', field('container', JSXContainer)),
    arm('text', field('text', JSXText)),                                       // a text run (the element region's text token)
  ]);
  const JSXElement = rule(() => [
    arm('selfClosing', '<', field('name', JSXTagName), ...typeArgs, many(field('attribute', JSXAttr)), JSXSelfClose),
    arm('element', '<', field('name', JSXTagName), ...typeArgs, many(field('attribute', JSXAttr)), '>', many(field('child', JSXChild)), JSXClose, field('closingName', JSXTagName), '>'),
    arm('fragment', '<', '>', many(field('child', JSXChild)), JSXClose, '>'),      // fragment
  ]);

  const g = defineGrammar({
    name: 'jsx-decls',
    tokens: { Ident, JSXSelfClose, JSXClose, JSXText, JSXString, JSXNamePart },
    rules: { Expr, Expression, Type, JSXTagName, JSXAttrValue, JSXAttr, JSXContainer, JSXChild, JSXElement },
    entry: JSXElement,
  });
  const ruleNames = new Set(['JSXTagName', 'JSXAttrValue', 'JSXAttr', 'JSXContainer', 'JSXChild', 'JSXElement']);
  const tokNames = new Set(['JSXSelfClose', 'JSXClose', 'JSXText', 'JSXString', 'JSXNamePart']);
  return {
    rules: g.rules.filter(r => ruleNames.has(r.name)),
    tokens: g.tokens.filter(t => tokNames.has(t.name)),
  };
}

// Repository-key NAMING CONSTRAINT — the JSX delta. The base's `canonicalRepoNames`
// (`jsBaseCanonical`, owned by javascript.ts) is inherited through the `{ ...base }` spread
// below; this adds ONLY the JSX-key correspondences, so BOTH the `.jsx` and `.tsx` dialects
// (each built via `withJsx`) emit the official names natively. Monogram's JSX decomposition
// differs from the official's (it splits element/fragment/self-closing where the official splits
// tag-with/without-attributes), so MOST JSX keys are deliberately NOT mapped — only a genuine 1:1
// is aligned. `jsx-children`, `jsx-string-double-quoted`, `jsx-string-single-quoted` ALREADY match
// by name (gen-textmate never clobbers an existing key, so listing them is unnecessary). Verified 1:1:
//   • `jsx-entities` ← `jsx-entity` — the JSX character-entity construct (`&amp;`/`&#65;`/`&#x41;`),
//     same emitted scopes (`constant.character.entity` + `punctuation.definition.entity`); the
//     official name is the plural wrapper, Monogram's is the single match rule. A pure rename.
// Deliberately NOT mapped (decompose/scope differently — a rename would NOT be a faithful
// projection, so it would mis-serve an `#include`): `jsx-evaluated-code` (Monogram's `jsx-expression`
// scopes the braces with `name`, the official scopes only the content with `contentName`, and embeds
// `$self` vs `#expression`), `jsx-tag-attributes` (Monogram's `jsx-attributes` is a bare wrapper; the
// official is a `meta.tag.attributes`-scoped begin/end region), and the whole `jsx-tag*` element
// family (a different structural split).
const JSX_CANONICAL: Record<string, string | string[]> = {
  'jsx-entities': 'jsx-entity',
};

const isLiteral = (e: RuleExpr, v: string): boolean => e.type === 'literal' && e.value === v;

// `not('<' const? Name '>')` before each optional type-parameter list of an arrow arm (the base's arms
// hold it at the top of their sequence, in a `capExpr` group or not).
const loneName: RuleExpr = { type: 'not', body: { type: 'seq', items: [
  { type: 'literal', value: '<' }, { type: 'quantifier', kind: '?', body: { type: 'literal', value: 'const' } }, { type: 'ref', name: 'Ident' }, { type: 'literal', value: '>' },
] } };
function noLoneName(e: RuleExpr): RuleExpr {
  if (e.type === 'group') return { ...e, body: noLoneName(e.body), ...(e.cut ? { cut: noLoneName(e.cut) } : {}) };   // (cut: the arm up to its commit point)
  if (e.type !== 'seq' || !e.items.some(it => isLiteral(it, '=>'))) return e;
  return { ...e, items: e.items.flatMap(it => (it.type === 'quantifier' && it.body.type === 'ref' && it.body.name === 'TypeParams' ? [loneName, it] : [it])) };
}

/** What a spread child or a spread attribute (`{...x}`) reads, which the two dialects' oracles answer
 *  differently: tsc's parser reads an Expression (`<a {...b, c} />`), acorn-jsx and the JSX draft an
 *  AssignmentExpression (`Expr`). Each dialect names its own; there is no default. */
export type JsxSpreadOperand = 'Expression' | 'Expr';

/** Turn an ECMAScript-family base grammar into its React/JSX dialect. Its
 *  highlighters are its own (`highlightAs`). See the file header for why this post-processes the built grammar. */
export function withJsx(base: Grammar, opts: { name: string; scopeName: string; spreadOperand: JsxSpreadOperand; manifest: Grammar['manifest'] }): Grammar {
  const hasTypes = base.rules.some(r => r.name === 'Type');
  const jsx = buildJsxDecls(hasTypes, opts.spreadOperand);

  // Patch Expr: drop the literal-`<`-first cast alternative, append JSXElement (after the arrow functions, as tsc
  // tries them: where the lexer took `</* c */T extends U>` for a tag, the list's reader has demanded code by then); under JSX an arrow's
  // `<T>` alone is no type-parameter list (tsc's isArrowFunctionInJsx: a `,`, `=` or `extends` follows
  // the first name), so `<T>(x) => x` is an element.
  const patched: RuleDecl[] = base.rules.map(r => {
    if (r.name !== 'Expr') return r;
    const alts = r.body.type === 'alt' ? r.body.items : [r.body];
    const kept = alts.filter(a => !(a.type === 'seq' && isLiteral(a.items[0], '<'))).map(a => (hasTypes ? noLoneName(a) : a));
    const jsxRef: RuleExpr = { type: 'ref', name: 'JSXElement' };
    return { ...r, body: { type: 'alt', items: [...kept, jsxRef] } };
  });
  // The parser uses the LAST rule as the entry point, so splice the JSX rules in
  // BEFORE the base's entry rule rather than after it.
  const entry = patched[patched.length - 1];
  const rules: RuleDecl[] = [...patched.slice(0, -1), ...jsx.rules, entry];

  // The JSX tokens go right before the regex token (the declaration order the generators
  // read); the lexer scans them only inside an element region, entered where a regex literal
  // may start (the base's regexContext decides both).
  let placed = false;
  const tokens: TokenDecl[] = [];
  for (const t of base.tokens) {
    if (t.regexContext && !placed) {
      tokens.push(...jsx.tokens);
      placed = true;
      tokens.push(t);
    } else {
      tokens.push(t);
    }
  }
  if (!placed) tokens.push(...jsx.tokens); // base has no regex token — just append

  // Inherit the base's canonical repo-key names (jsBaseCanonical for the JS base, the full TS map
  // for the TS base) and add the JSX delta, so both the `.jsx` and `.tsx` dialects emit the official
  // names natively. Pure DATA merge — gen-textmate only looks them up, so the engine stays agnostic.
  return {
    // (`const a = (` at the end of a line is as often an element in brackets as a function)
    ...base, highlightAs: undefined, openParenIsFunction: undefined, name: opts.name, scopeName: opts.scopeName, manifest: opts.manifest, rules, tokens,
    // `>` closes a JSX tag (`<a>>b</a>`), so `>`-led operators are composed from single `>` tokens.
    composeGt: true,
    elements: ELEMENTS(hasTypes),
    canonicalRepoNames: { ...base.canonicalRepoNames, ...JSX_CANONICAL },
    // The JSX layer's own tree-sitter GLR conflicts: `{` after a tag is a JSX expression container
    // or an expression, and over a type base `<T` may open a type parameter list or a JSX tag.
    treeSitterConflicts: [
      ...base.treeSitterConflicts ?? [],
      ['expr', 'jsxcontainer'],
      ...hasTypes ? [['type_param', 'jsxtag_name']] : [],
    ],
  };
}
