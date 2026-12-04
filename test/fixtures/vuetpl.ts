// A template language on HTML (Vue's template syntax, @vue/compiler-core 3.5): html.ts's element rules
// (markupRules), tokens and region, with its own attribute syntax and text syntax as tokens and rules:
// - directives: `v-if` / `v-else-if` / `v-else` / `v-for` (keyword literals), the long form `v-bind:href`,
//   `v-on:[dyn].mod`, the shorthands `:prop` `@event` `.prop` (an argument required), `#slot` (`#` alone
//   too), modifiers `.a.b`, a value quoted, unquoted (`:id=id`) or absent (the same-name shorthand `:id`);
//   the parts of a directive touch (`adjacent`): `@ click` is no directive;
// - plain attributes: a name of parts joined by `:` (`xlink:href`), or any other attribute name (`(e)`,
//   `$x`, `*ngIf`, `é`): the Generic token;
// - `{{ expr }}` in text: one token, ended at the first `}}` (Vue reads no expression to end it); an
//   unterminated `{{` is text;
// - a tag's name is html's tag-name token (`svg:rect`, `template:foo` are one name); void names are
//   case-sensitive (`<Input>` is a component with children, `<input>` void), as Vue's isVoidTag.
// The raw-text declaration is html's (folded, a self-close ignored): Vue's template folds all but the
// first letter and a self-close ends raw text (vuesfc.ts states that list); the markup TextMate grammar
// renders only html's form (markup-view.ts markupOf), and this grammar's highlighting is under test
// (test/textmate-dialect.ts section 5). The scopes are the ones the Vue extension's injections give.
// - `v-pre` (`elements.inert`): an element whose start tag carries it is not compiled, nor is its subtree: every
//   attribute of its tags is HTML's (one name token and a value: `:a="b"` is an attribute named `:a`), `{{ }}` is
//   text. Each row of test/inert-elements.ts was checked against @vue/compiler-dom 3.5.40.
// test/fixtures/vuesfc.ts builds a single-file component on these pieces.
import { type EmbedDecl, token, rule, defineGrammar, many, opt, optPattern, alt, seq, oneOf, noneOf, range, star, plus, anyChar, adjacent } from '../../src/api.ts';
import type { ElementRegion, MarkupFacts } from '../../src/grammar/types.ts';
import { tokens as H, markup as htmlMarkup, elements as htmlElements, markupRules } from '../../html.ts';

const word = oneOf(range('A', 'Z'), range('a', 'z'), range('0', '9'), '_');
const space = oneOf('\t', '\n', '\f', '\r', ' ');
const { Name, VoidName, AttrValue, UnquotedValue, Text, RawText, Comment, Doctype } = H;

// An attribute's name runs, as in Vue's tokenizer, to a blank, `/`, `>` or `=`, a quote one of its units (Vue begins a
// value at a quote only right after `=`: `@['click']`, `:a'b`, `'a` are names); it is read in pieces that touch
// (`adjacent`): name runs (DirName, Part, Generic), bracket runs (DynArg, BracketName) and the punctuation `:` `.` `@` `#`. A name that begins `v-` + a name unit, `:`, `.`, `@` or `#` is a directive:
// its name, then its argument (after the first `:`, or after the shorthand) up to a `.`, then its
// modifiers, each up to the next `.`; any of them may be empty (`@`, `v-on:`, `:a.`), as Vue reads them.
// A long-form directive's name `v-…` (declared before Part: it wins the tie on `v-model`).
// Vue reads any name unit after `v-` as the directive's name, up to `:` or `.` (`v-Foo`, `v-my_dir`).
const DirName = token(seq('v-', plus(noneOf(space, '/', '>', '=', '<', ':', '.'))));
// A run of name units that begins with a letter or `_` (no `:` `.` `@` `#`: those separate the pieces).
const Part = token(seq(oneOf(range('a', 'z'), range('A', 'Z'), '_'), star(oneOf(word, '-'))));
// A dynamic argument `[expr]`: ended at the first `]`, as Vue's InDirDynamicArg state, which a blank, `/`,
// `>` or `=` ends with error 27 (declared before BracketName: it wins the tie on `[k]`).
const DynArg = token(seq('[', star(noneOf(']', space, '/', '>', '=', '<')), ']'));
// A name run that begins with `[` and is no closed `[…]`: a later piece of a plain name
// (`a[b`), never the first, never in an argument (Vue: `:a[b` is error 27). Vue reads `<a [k>` as a plain attribute but `:[k` as error 27 (a dynamic argument with no end);
// telling them apart needs `not(adjacent)` before a first BracketName, which TextMate's attribute
// lowering has no pattern for, so both are rejected.
// Outside a dynamic argument's `[…]` a name run stops at `.`: Vue ends an argument and each modifier
// at every `.` (`:$x.y` is argument `$x`, modifier `y`; `:a.[b.c` modifiers `[b`, `c`).
const BracketName = token(seq('[', star(noneOf(space, '/', '>', '=', '<', '.'))));
// A name run that begins with no other piece's unit (`(e)`, `$x`, `*ngIf`, `é`, `!x`); it stops at `.`
// and at `[`, which in an argument opens a dynamic `[…]` (`:$x[a.b]` is argument `$x[a.b]`, `:$x[b`
// error 27).
const Generic = token(seq(
  noneOf(space, '/', '>', '=', '<', range('a', 'z'), range('A', 'Z'), '_', ':', '.', '@', '#', '['),
  star(noneOf(space, '/', '>', '=', '<', '.', '[')),
));
// A modifier: after a `.` inside a name, the text up to the next `.` or the name's end, whatever it holds (Vue's
// InDirModifier state: `[`, `]`, `:`, `@` are its characters: `:a.[b.c]` has the modifiers `[b` and `c]`). Whether a `[`
// opens an argument's `[…]` or is a modifier's character is decided by the `.` before it, so this token is read only
// there (`elements.tagTokens`, `inner`: a `.` at a name's start is the prop shorthand, and what follows it an argument).
const Modifier = token(plus(noneOf(space, '/', '>', '=', '<', '.')));
// An inert element's attribute name (html's, with quotes): Vue reads a name in a tag of a `v-pre` element as in any
// tag, so a quote is one of its units (`:['a']`, `@'a'`, `'a` are names, no error).
const AttrName = token(plus(noneOf(space, '/', '>', '=', '<', '\0')), { scope: 'entity.other.attribute-name' });
// Vue ends an interpolation at the first `}}` without reading the expression.
const Interpolation = token(seq('{{', star(anyChar(), { greedy: false }), '}}'));

// `=` and a value (Vue reads `v-if=` with no value as the empty value: not written here, because
// TextMate's attribute lowering refuses a tail item that can be empty).
const Value = rule(() => [['=', alt(AttrValue, UnquotedValue)]]);
// A directive's argument: a run of pieces up to a `.`, a `[` opening a closed `[…]` (`update:show`, `:a`
// in `::a`, `v-if` in `:v-if`). Vue reads it as dynamic when it begins `[` (`:[k]x` is one directive), and
// as static otherwise, a closed `[…]` inside it included (`:a[b.c]d` is the static argument `a[b.c]d`).
const DynamicArg = rule(() => [[DynArg, many(adjacent, alt(Part, DirName, Generic, DynArg, ':', '@', '#'))]]);
const Arg = rule(() => [
  DynamicArg,
  [alt(Part, DirName, Generic, ':', '@', '#'), many(adjacent, alt(Part, DirName, Generic, DynArg, ':', '@', '#'))],
]);
const Shorthand = rule(() => [':', '@', '.']);
// Vue's slot directive has no modifiers: what follows a `.` of its name is part of its argument (`#a.b` is the slot
// `a.b`, compiler-core's ondirmodifier), so the head holds it.
const SlotRest = rule(() => [['.', many(adjacent, alt('.', Modifier))]]);
const DirHead = rule(() => [
  [alt('v-if', 'v-else-if', 'v-else', 'v-for'), opt(adjacent, ':', opt(adjacent, Arg))],
  ['v-slot', opt(adjacent, ':', opt(adjacent, Arg)), opt(adjacent, SlotRest)],
  [DirName, opt(adjacent, ':', opt(adjacent, Arg))],
  [Shorthand, opt(adjacent, Arg)],
  ['#', opt(adjacent, Arg), opt(adjacent, SlotRest)],
]);
// modifiers: a `.` touching the head, then a run of touching pieces; each `.` begins one, empty when
// another `.` or the name's end follows (one run, not a list of lists: recovery repairs a run's piece)
const Directive = rule(() => [[DirHead, opt(adjacent, '.', many(adjacent, alt('.', Modifier))), opt(Value)]]);
// HTML's attribute (one name token, a value; the name with quotes, as Vue's): the only one a tag of an inert element
// holds (`elements.inert`); its name token is lexed nowhere else. It is the first alternative: a name token whose text
// is a keyword of the template's (`v-if`) is a name.
const PlainAttr = rule(() => [[AttrName, opt('=', alt(AttrValue, UnquotedValue))]]);
const Attr = rule(() => [
  PlainAttr,
  Directive,
  [Part, many(adjacent, alt(Part, DirName, Generic, DynArg, BracketName, Modifier, ':', '.', '@', '#')), opt(Value)],
  [alt(Generic, DynArg), many(adjacent, alt(Part, DirName, Generic, DynArg, BracketName, Modifier, ':', '.', '@', '#')), opt(Value)],
]);
// `{{ }}` and a DOCTYPE (html's text token: Vue drops one anywhere without an error) are nodes of their own
const { Element, Node, Document } = markupRules({ TagName: Name, Attr, text: [Interpolation, Doctype] });

export const tokens = { DirName, Part, Name, VoidName, DynArg, BracketName, Generic, Modifier, Interpolation, AttrName, AttrValue, UnquotedValue, Text, RawText, Comment, Doctype };
export const rules = { Value, DynamicArg, Arg, Shorthand, SlotRest, DirHead, Directive, PlainAttr, Attr, Node, Element, Document };
// html's root region: the attribute names are the rules' tokens (no attribute-name tag token), `{{ }}` a
// text token, void names case-sensitive.
export const elements: ElementRegion = {
  ...htmlElements,
  // a value, quoted or not, only right after `=` (Vue's stateBeforeAttrValue): elsewhere in a tag a quote is a name's unit
  tagTokens: [{ token: 'AttrValue', after: '=' }, { token: 'UnquotedValue', after: '=' }, { token: 'Modifier', after: '.', inner: true }],
  textTokens: [...(htmlElements.textTokens ?? []), { token: 'Interpolation' }],
  voidTags: { ...htmlElements.voidTags!, ignoreCase: false },
  // `v-pre`, with an argument or modifiers too (Vue matches the directive's name)
  inert: {
    attributeName: seq('v-pre', optPattern(oneOf(':', '.'), star(noneOf(space, '/', '>', '=')))),
    attributeRule: 'PlainAttr',
    textTokens: [{ token: 'Comment' }, { token: 'Doctype' }],
  },
};
// html's highlight facts without its optional end tags (a Vue template has none).
const { optionalEndTags: _, ...facts } = htmlMarkup;
// The scopes end `.html.vue`, as the Vue extension's (its attribute syntax inherited from html keeps `.html`).
export const markup: MarkupFacts = { ...facts, language: 'html.vue' };

// Declared without the language suffix: the generators append it (`markup.language`).
const name = 'entity.other.attribute-name', sep = 'punctuation.separator.key-value';
const ts = { language: 'source.ts', include: 'source.ts#expression', scope: 'source.ts.embedded.html.vue' };
export const scopes: Record<string, string[]> = {
  'punctuation.definition.tag': ['<', '>', '/'],
  'keyword.control.loop': ['v-for'],
  'keyword.control.conditional': ['v-if', 'v-else-if', 'v-else'],
  'punctuation.definition.interpolation.begin': ['{{'],
  'punctuation.definition.interpolation.end': ['}}'],
  [sep]: ['[', ']'],
};
export const contextualScopes = [
  { literal: ':', within: Shorthand, scope: 'punctuation.attribute-shorthand.bind' },
  { literal: '.', within: Shorthand, scope: 'punctuation.attribute-shorthand.bind' },
  { literal: '@', within: Shorthand, scope: 'punctuation.attribute-shorthand.event' },
  { literal: '#', within: DirHead, scope: 'punctuation.attribute-shorthand.slot' },
  { literal: ':', within: [DirHead, Arg, DynamicArg], scope: sep },
  { literal: '.', within: Directive, scope: sep },
  { token: DirName, within: [DirHead, Arg, DynamicArg], scope: name },
  { token: Part, within: [Arg, DynamicArg], scope: name },
  { token: Modifier, within: Directive, scope: name },
];
export const embeds: EmbedDecl[] = [
  { token: AttrValue, within: Directive, ...ts },
  { token: UnquotedValue, within: Directive, ...ts },
  { token: DynArg, within: DynamicArg, ...ts },
  { token: Interpolation, ...ts },
  { token: AttrValue, when: { sibling: Part, text: 'style' }, language: 'source.css', include: 'source.css#rule-list-innards' },
];
const tagScopes = [
  { scope: 'meta.tag', excludes: ['meta.attribute', 'meta.ng-binding', 'entity.name.tag.pug', 'attribute_value', 'source.tsx', 'source.js.jsx'] },
  { scope: 'meta.element', excludes: ['meta.attribute'] },
];
const injectTo = ['text.html.vue', 'text.html.markdown', 'text.html.derivative', 'text.pug'];

export default defineGrammar({
  name: 'vuetpl',
  scopeName: 'text.html.vue',
  tokens,
  rules,
  entry: Document,
  scopes,
  contextualScopes,
  embeds,
  manifest: {
    injections: [
      { scopeName: 'vue.interpolations', repoKey: 'vue-interpolations', contribute: ['Interpolation'], injectTo,
        selector: [
          { scope: 'text.html.derivative', excludes: ['comment.block'] },
          { scope: 'text.html.markdown', excludes: ['comment.block'] },
          { scope: 'text.pug', excludes: ['comment', 'string.comment'] },
        ] },
      { scopeName: 'vue.directives', repoKey: 'vue-directives', contribute: [{ embed: 'style' }, 'Directive'], injectTo,
        selector: tagScopes, host: { attributeDelimiters: ['(', ',', ')'] } },
    ],
  },
  elements,
  markup,
});
