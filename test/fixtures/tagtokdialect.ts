// A toy ELEMENT DIALECT whose tag token can FAIL where another token then lexes: the attribute
// string `'…'` (a `tagTokens` token, docs/REGIONS.md) runs to the end of its line, so in
// `<a k=n'/> {x}` it fails after reading to the line's end, and the ordinary scan lexes the `'`
// there as the prime operator of code. That failed read goes past the element's end, over code
// tokens outside every frame: an edit inside it (`{x'}`) can make the attribute string match, so
// those tokens must not anchor a relex (the look end, docs/REGIONS.md "Relex"). In JSX a failed
// attribute string is a lex error (the ordinary string fails too), so only a grammar like this
// one can check that the portable lexers record it (test/portable-targets.ts, the one-character
// edits).
import { token, rule, defineGrammar, seq, oneOf, range, star, opt, many, noneOf } from '../../src/api.ts';

const idStart = oneOf(range('a', 'z'), range('A', 'Z'), '_', '$');
const idCont = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_', '$');

const Ident = token(seq(idStart, star(idCont)), { identifier: true, scope: 'variable' });
const Str = token(seq('"', star(noneOf('"', '\n')), '"'), { string: true, scope: 'string.quoted.double' });
// lexed only inside a tag: fails at a line end before its closing quote
const AttrStr = token(seq("'", star(noneOf("'", '\n')), "'"), { string: true, scope: 'string.quoted.single' });
const CloseOpen = token(seq('<', '/'));
const SelfClose = token(seq('/', '>'));

const Expr = rule(($) => [Ident, Str, ['(', $, ')'], [$, "'"]]);
const Container = rule(() => [['{', Expr, '}']]);
const Attr = rule(() => [[Ident, opt('=', Value)], Container]);
const Value = rule(() => [AttrStr, Str, Container, [Ident, "'"]]);
const Node = rule(() => [Element, Container, Str]);
const Element = rule(() => [
  ['<', TagName, many(Attr), SelfClose],
  ['<', TagName, many(Attr), '>', many(Node), CloseOpen, TagName, '>'],
]);
// The region's name rule (`elements.tagName`): an end tag spells its start tag's name, token by token.
const TagName = rule(() => [[Ident, many('.', Ident)]]);
const Program = rule(() => [many(Node)]);

export default defineGrammar({
  name: 'tagtokdialect',
  scopeName: 'source.tagtokdialect',
  tokens: { Ident, Str, AttrStr, CloseOpen, SelfClose },
  elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', closeTag: 'CloseOpen', selfClose: 'SelfClose', hole: { open: '{', close: '}' }, tagTokens: ['AttrStr'], tagName: 'TagName' },
  rules: { Expr, Container, TagName, Attr, Value, Node, Element, Program },
});
