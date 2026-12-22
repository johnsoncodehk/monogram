// An ATTRIBUTE DIALECT: an element language whose tags hold what JSX's do not, each written as ordinary rules, so
// that a highlighter can only draw it by reading them (src/editor/region-view.ts attributePlan):
//   • names that begin with a sigil (`@key.up`, `#ref`) or are one token (`$slot`), a joiner that is not JSX's (`on|click`);
//   • a second assign (`b:=…`), and values that are a number, an identifier (`b=p.q`), a list, an element;
//   • an attribute with arguments (`@on(x, y)`), a keyword form (`bind:value={v}`), a type after a name (`x as T`),
//     a spread without braces (`...rest`);
//   • a tag head: arguments between the tag's name and its attributes (`<a (x, y) …>`);
//   • attributes on the close tag (`</a b=1>`);
//   • a dynamic tag, whose hole may hold braces of its own (`<{f({r: 1})}>…</{f({r: 1})}>`);
//   • a tag name that is the identifier token itself, no rule of its own.
import { token, rule, defineGrammar, left, op, seq, oneOf, range, star, plus, sep, opt, many, alt, noneOf } from '../../src/api.ts';

const letter = [range('a', 'z'), range('A', 'Z'), '_'];
const Ident = token(seq(oneOf(...letter), star(oneOf(...letter, range('0', '9')))), { identifier: true, scope: 'variable' });
const Slot = token(seq('$', plus(range('a', 'z'))));
const Num = token(plus(range('0', '9')), { scope: 'constant.numeric' });
const Str = token(seq('"', star(noneOf('"', '\n')), '"'), { string: true, scope: 'string.quoted.double' });
const Comment = token(seq('/*', star(noneOf('*')), '*/'), { skip: true, scope: 'comment.block' });
const Text = token(plus(noneOf('<', '{', '}')));
const CloseTag = token(seq('<', '/'));
const SelfClose = token(seq('/', '>'));

const Pair = rule(() => [[Ident, ':', Expr]]);
const Expr = rule(($) => [Num, Str, Ident, Element, ['(', $, ')'], ['[', opt(sep($, ',')), ']'], ['{', opt(sep(Pair, ',')), '}'], [$, op, $], [$, '.', Ident], [$, '(', opt(sep($, ',')), ')']]);
const Hole = rule(() => [['{', Expr, '}']]);
const Args = rule(() => [['(', opt(sep(Expr, ',')), ')']]);
const AttrName = rule(() => [[Ident, many(alt('-', '|'), Ident)], ['@', Ident, many('.', Ident)], ['#', Ident], Slot]);
const Value = rule(() => [Str, Num, Hole, Element, ['[', sep(Expr, ','), ']'], [Ident, many('.', Ident)]]);
const Attr = rule(() => [
  ['bind', ':', AttrName, '=', Hole],
  [AttrName, Args],
  ['...', Ident],
  [AttrName, opt('as', Ident), opt(alt('=', ':='), Value)],
  Hole,
]);
const Child = rule(() => [Element, Hole, Text]);
const Element = rule(() => [
  ['<', Ident, opt(Args), many(Attr), SelfClose],
  ['<', Ident, opt(Args), many(Attr), '>', many(Child), CloseTag, Ident, many(Attr), '>'],
  ['<', Hole, many(Attr), '>', many(Child), CloseTag, Hole, '>'],
]);
const Statement = rule(() => [['const', Ident, '=', Expr, ';'], [Element, ';']]);
const Program = rule(() => [many(Statement)]);

export default defineGrammar({
  name: 'attrdialect',
  scopeName: 'source.attrdialect',
  tokens: { Ident, Slot, Num, Str, Comment, Text, CloseTag, SelfClose },
  elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', text: 'Text', closeTag: 'CloseTag', selfClose: 'SelfClose', hole: { open: '{', close: '}' } },
  prec: [left('+')],
  scopes: { 'storage.type': ['const'], 'keyword.control.bind': ['bind'], 'keyword.operator.as': ['as'], 'keyword.operator.spread': ['...'] },
  contextualScopes: [{ token: Slot, within: AttrName, scope: 'support.variable.slot' }],
  rules: { Pair, Expr, Hole, Args, AttrName, Value, Attr, Child, Element, Statement, Program },
});
