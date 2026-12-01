// PROBE (not a shipped grammar): a Vue TEMPLATE language built from html.ts's pieces, in which a
// directive attribute is described ONCE as tokens + a rule:
//   `@update:show.once="open = $event"`, `v-model:title.trim="title"`, `:[key]="v"`.
// The parser parses it (probe/run.ts step A); the TextMate injection is derived from the same rule
// (probe/derive-tm.ts). The scopes are the ones vue.monogram.ts's `inject.directives` declares today,
// moved onto the tokens / the literal scope map (the grammar's ordinary scope mechanism).
import { token, rule, defineGrammar, many, opt, alt, seq, oneOf, noneOf, range, plus, star } from '../src/api.ts';
import { tokens as H, markup as htmlMarkup } from '../html.ts';

const word = oneOf(range('A', 'Z'), range('a', 'z'), range('0', '9'), '_');

// A name PART: html's Name without `:` and `.` (those now separate argument parts / modifiers).
const Name = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(word, '-'))), { identifier: true });
const VoidName = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(word, '-'))), { scope: 'entity.name.tag' });
// The long-form directive name `v-<name>` (Vue tokenizer state InDirName).
const DirName = token(seq('v-', plus(oneOf(range('a', 'z'), range('0', '9'), '-'))), { scope: 'entity.other.attribute-name.html.vue' });
// A dynamic argument `[expr]` (Vue tokenizer state InDirDynamicArg): its inside is an expression.

const { AttrValue, UnquotedValue, Text, RawText, Comment } = H;
// The directive punctuation as tokens, so each can carry a scope per enclosing rule (contextualScopes).
const Colon = token(':'), Dot = token('.'), At = token('@'), Hash = token('#'), Eq = token('=');
// A dynamic argument `[expr]` (Vue tokenizer state InDirDynamicArg): its inside is an expression of
// ANOTHER language (the script's), so it is one token here, as an attribute value is.
const DynArg = token(seq('[', star(noneOf(']')), ']'));

// The argument: static parts joined by `:` (`update:show`, `xlink:href`), or a dynamic `[expr]`.
const DirArg = rule(() => [
  [Name, many(Colon, Name)],
  [DynArg],
]);
const Shorthand = rule(() => [Colon, At, Hash, Dot]);
const Modifier = rule(() => [[Dot, Name]]);
// THE construct: a directive attribute — long form `v-name(:arg)?` or a shorthand `:` `@` `#` `.`
// with an argument, then modifiers `.mod`, then an optional value.
const Directive = rule(() => [
  [DirName, opt(Colon, DirArg), many(Modifier), opt(Eq, AttrValue)],
  [Shorthand, DirArg, many(Modifier), opt(Eq, AttrValue)],
]);
const Attr = rule(() => [
  Directive,
  [Name, many(Colon, Name), opt(Eq, alt(AttrValue, Name, UnquotedValue))],
]);
const Node = rule(() => [Element, Comment, RawText, Text]);
const Element = rule(() => [
  ['<', VoidName, many(Attr), opt('/'), '>'],
  ['<', Name, many(Attr), '/', '>'],
  ['<', Name, many(Attr), '>', many(Node), '<', '/', Name, '>'],
  ['<', Name, many(Attr), '>', RawText],
]);
const Document = rule(() => [[many(alt(Element, Comment, Text))]]);

export const tokens = { Colon, Dot, At, Hash, Eq, DirName, DynArg, Name, VoidName, AttrValue, UnquotedValue, Text, RawText, Comment };
export const rules = { DirArg, Shorthand, Modifier, Directive, Attr, Element, Node, Document };

export default defineGrammar({
  name: 'vuetemplate',
  scopeName: 'text.html.vue-template',
  tokens,
  rules,
  entry: Document,
  scopes: {
    'entity.name.tag': [],
    'punctuation.definition.tag': ['<', '>', '/'],
    'punctuation.separator.key-value.html.vue': ['[', ']'],   // a dynamic argument's brackets
  },
  contextualScopes: [
    { token: Colon, within: Shorthand, scope: 'punctuation.attribute-shorthand.bind.html.vue' },
    { token: Dot, within: Shorthand, scope: 'punctuation.attribute-shorthand.bind.html.vue' },
    { token: At, within: Shorthand, scope: 'punctuation.attribute-shorthand.event.html.vue' },
    { token: Hash, within: Shorthand, scope: 'punctuation.attribute-shorthand.slot.html.vue' },
    { token: Colon, within: [Directive, DirArg], scope: 'punctuation.separator.key-value.html.vue' },
    { token: Dot, within: Modifier, scope: 'punctuation.separator.key-value.html.vue' },
    { token: Eq, within: Directive, scope: 'punctuation.separator.key-value.html.vue' },
    { token: Name, within: [DirArg, Modifier], scope: 'entity.other.attribute-name.html.vue' },
  ],
  // html's markup config, minus `attributeNameToken`: an attribute is no longer one opaque name token.
  markup: { ...htmlMarkup, attributeNameToken: undefined, inject: undefined },
});
