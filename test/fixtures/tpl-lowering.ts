// A template language on html.ts's pieces whose attribute syntax (directives `v-if`, `v-bind:href`,
// `:prop`, `@click.once`, `#slot`, `.prop`, `v-on:[dyn].mod`, values quoted or not) and text syntax
// (`{{ expr }}`) are tokens and rules, and whose injection grammars are DERIVED from those rules
// (`manifest.injections`, src/editor/tm-rule-lowering.ts). The scopes are the ones the options-driven
// injection (`markup.inject`) of the Vue extension gives today, on the grammar's own parts.
// Test-local: replaced by test/fixtures/vuetpl.ts when land/template-parsing is on master.
import { token, rule, defineGrammar, many, opt, alt, seq, oneOf, noneOf, range, star, plus, anyChar, adjacent } from '../../src/api.ts';
import { tokens as H, markup as htmlMarkup, elements as htmlElements } from '../../html.ts';

const word = oneOf(range('A', 'Z'), range('a', 'z'), range('0', '9'), '_');
const space = oneOf('\t', '\n', '\f', '\r', ' ');
const { VoidName, AttrValue, UnquotedValue, Text, RawText, Comment } = H;

const DirName = token(seq('v-', plus(oneOf(range('a', 'z'), range('0', '9'), '-'))));
const Name = token(seq(oneOf(range('a', 'z'), range('A', 'Z'), '_'), star(oneOf(word, '-'))));
const Generic = token(seq(
  noneOf(space, '/', '>', '=', '"', "'", '<', '`', range('a', 'z'), range('A', 'Z'), '_', ':', '.', '@', '#', '[', '!', '?'),
  star(noneOf(space, '/', '>', '=', '"', "'", '<', '`')),
));
const DynArg = token(seq('[', star(noneOf(']', '"', "'", '>')), ']'));
// Vue ends an interpolation at the first `}}` without reading the expression.
const Interpolation = token(seq('{{', star(anyChar(), { greedy: false }), '}}'));

const Value = rule(() => [['=', alt(AttrValue, UnquotedValue)]]);
const Arg = rule(() => [[Name, many(adjacent, ':', adjacent, Name)], [DynArg]]);
const Shorthand = rule(() => [':', '@', '.']);
const DirHead = rule(() => [
  [alt('v-if', 'v-else-if', 'v-else', 'v-for')],
  [DirName, opt(adjacent, ':', adjacent, Arg)],
  [Shorthand, adjacent, Arg],
  ['#', opt(adjacent, Arg)],
]);
const Directive = rule(() => [[DirHead, many(adjacent, '.', adjacent, Name), opt(Value)]]);
const Attr = rule(() => [
  Directive,
  [Name, many(adjacent, ':', adjacent, Name), opt(Value)],
  [Generic, opt(Value)],
]);
const Node = rule(() => [Element, Comment, RawText, Text]);
const Element = rule(() => [
  ['<', VoidName, many(Attr), opt('/'), '>'],
  ['<', Name, many(Attr), '/', '>'],
  ['<', Name, many(Attr), '>', many(Node), '<', '/', Name, '>'],
  ['<', Name, many(Attr), '>', RawText],
]);
const Document = rule(() => [[many(alt(Element, Comment, Text))]]);

const elements = {
  ...htmlElements,
  tagTokens: (htmlElements.tagTokens ?? []).filter((t) => typeof t !== 'string'),
  textTokens: [{ token: 'Interpolation' }, ...(htmlElements.textTokens ?? [])],
};
const { attributeEmbed: _, ...markup } = htmlMarkup;

const name = 'entity.other.attribute-name.html.vue', sep = 'punctuation.separator.key-value.html.vue';
const ts = { language: 'source.ts', include: 'source.ts#expression', scope: 'source.ts.embedded.html.vue' };
const tagScopes = [
  { scope: 'meta.tag', excludes: ['meta.attribute', 'meta.ng-binding', 'entity.name.tag.pug', 'attribute_value', 'source.tsx', 'source.js.jsx'] },
  { scope: 'meta.element', excludes: ['meta.attribute'] },
];
const injectTo = ['text.html.vue', 'text.html.markdown', 'text.html.derivative', 'text.pug'];

export default defineGrammar({
  name: 'vue',
  scopeName: 'text.html.vue',
  tokens: { DirName, Name, VoidName, Generic, DynArg, Interpolation, AttrValue, UnquotedValue, Text, RawText, Comment },
  rules: { Value, Arg, Shorthand, DirHead, Directive, Attr, Node, Element, Document },
  entry: Document,
  scopes: {
    'punctuation.definition.tag': ['<', '>', '/'],
    'keyword.control.loop.vue': ['v-for'],
    'keyword.control.conditional.vue': ['v-if', 'v-else-if', 'v-else'],
    'punctuation.definition.interpolation.begin.html.vue': ['{{'],
    'punctuation.definition.interpolation.end.html.vue': ['}}'],
    [sep]: ['[', ']'],
  },
  contextualScopes: [
    { literal: ':', within: Shorthand, scope: 'punctuation.attribute-shorthand.bind.html.vue' },
    { literal: '.', within: Shorthand, scope: 'punctuation.attribute-shorthand.bind.html.vue' },
    { literal: '@', within: Shorthand, scope: 'punctuation.attribute-shorthand.event.html.vue' },
    { literal: '#', within: DirHead, scope: 'punctuation.attribute-shorthand.slot.html.vue' },
    { literal: ':', within: [DirHead, Arg, Attr], scope: sep },
    { literal: '.', within: Directive, scope: sep },
    { literal: '=', within: Value, scope: sep },
    { token: DirName, within: DirHead, scope: name },
    { token: Name, within: [Arg, Directive, Attr], scope: name },
  ],
  embeds: [
    { token: 'AttrValue', within: 'Directive', ...ts },
    { token: 'UnquotedValue', within: 'Directive', ...ts },
    { token: 'DynArg', within: 'Arg', ...ts },
    { token: 'Interpolation', ...ts },
    { token: 'AttrValue', within: 'Attr', when: { sibling: 'Name', text: 'style' }, language: 'source.css', include: 'source.css#rule-list-innards' },
  ],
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
