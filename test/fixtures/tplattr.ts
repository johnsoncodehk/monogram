// A markup grammar on html.ts's pieces in which an attribute is written as several tokens and rules,
// not one attribute-name token: a template language's directive `@update:show.once="…"`,
// `v-model:title.trim`, `:[key]`, `#default`, `.prop`, and the control directive `v-if` as a keyword
// literal. The parts of a directive touch (`adjacent`): `@ click` and `v-model . trim` are not one.
// Generic attribute names that are no name part (`(e)`, `$x`, `é`) are one `Generic` token; a name
// part may begin with `_` (`_ngcontent-c0`). Tag names are one name part (no `svg:rect`, `a.b`: the
// ordinary scan lexes the tag name, so a tag name and an attribute's name part are one token).
import { token, rule, defineGrammar, many, opt, alt, seq, oneOf, noneOf, range, star, plus, adjacent } from '../../src/api.ts';
import { tokens as H, markup, elements as htmlElements, embeds as htmlEmbeds } from '../../html.ts';

const word = oneOf(range('A', 'Z'), range('a', 'z'), range('0', '9'), '_');
const space = oneOf('\t', '\n', '\f', '\r', ' ');
const { VoidName, AttrValue, UnquotedValue, Text, RawText, Comment } = H;

// A long-form directive's name `v-…` (declared before Name: it wins the tie on `v-model`).
const DirName = token(seq('v-', plus(oneOf(range('a', 'z'), range('0', '9'), '-'))), { scope: 'entity.other.attribute-name.directive' });
// A name part: a tag name, an attribute name, a directive's argument part or modifier.
const Name = token(seq(oneOf(range('a', 'z'), range('A', 'Z'), '_'), star(oneOf(word, '-'))), { scope: 'entity.name.tag' });
// An attribute name that begins with no name part's or directive punctuation's character: `(e)`,
// `$x`, `*ngIf`, `é`. Never at a tag's name (it cannot begin with a letter, `!` or `?`).
const Generic = token(seq(
  noneOf(space, '/', '>', '=', '"', "'", '<', '`', range('a', 'z'), range('A', 'Z'), '_', ':', '.', '@', '#', '[', '!', '?'),
  star(noneOf(space, '/', '>', '=', '"', "'", '<', '`')),
), { scope: 'entity.other.attribute-name' });
// A tag's name: html's tag-name state (to ASCII whitespace, `/` or `>`).
const TagName = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(noneOf(space, '/', '>'))), { scope: 'entity.name.tag' });
// A dynamic argument `[expr]`: its inside is another language's expression, one token here.
const DynArg = token(seq('[', star(noneOf(']', '"', "'", '>')), ']'), { scope: 'meta.attribute.dynamic' });

// `true` is a keyword literal where the lexer's machine lexes (an unquoted value is one token of it).
const Value = rule(() => [['=', alt(AttrValue, 'true', UnquotedValue)]]);
// A directive's argument: static parts joined by `:` (`update:show`), or a dynamic `[expr]`.
const Arg = rule(() => [[Name, many(adjacent, ':', adjacent, Name)], [DynArg]]);
const Directive = rule(() => [
  ['v-if', opt(Value)],
  [DirName, opt(adjacent, ':', adjacent, Arg), many(adjacent, '.', adjacent, Name), opt(Value)],
  [alt(':', '@', '#', '.'), adjacent, Arg, many(adjacent, '.', adjacent, Name), opt(Value)],
]);
const Attr = rule(() => [
  Directive,
  [Name, many(adjacent, ':', adjacent, Name), opt(Value)],
  [Generic, opt(Value)],
]);
const Node = rule(() => [Element, Comment, RawText, Text]);
const Element = rule(() => [
  ['<', VoidName, many(Attr), opt('/'), '>'],
  ['<', TagName, many(Attr), '/', '>'],
  ['<', TagName, many(Attr), '>', many(Node), '<', '/', TagName, '>'],
  ['<', TagName, many(Attr), '>', RawText],
]);
const Document = rule(() => [[many(alt(Element, Comment, Text))]]);

// html's region without its attribute-name tag token (the attributes are rules over the ordinary
// scan), html's markup facts, and html's raw-text embeds without its attribute embeds.
const elements = { ...htmlElements, tagName: 'TagName', tagTokens: (htmlElements.tagTokens ?? []).filter((t) => typeof t !== 'string') };
const embeds = htmlEmbeds.filter((e) => e.tag !== undefined);

export default defineGrammar({
  name: 'tplattr',
  scopeName: 'text.html.tplattr',
  tokens: { DirName, Name, TagName, VoidName, Generic, DynArg, AttrValue, UnquotedValue, Text, RawText, Comment },
  rules: { Value, Arg, Directive, Attr, Node, Element, Document },
  entry: Document,
  scopes: { 'punctuation.definition.tag': ['<', '>', '/'] },
  elements,
  embeds,
  markup,
});
