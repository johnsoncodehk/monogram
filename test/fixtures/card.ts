// A small page language by indentation with template literals: `title = `Hello ${name}``, in a line's value, in brackets, over several
// lines, one inside another's hole, braces inside a hole. An indent grammar with a template token could not be emitted
// (src/ir/indent-family.ts `templates`).
import { token, rule, defineGrammar, many, opt, left, op, seq, oneOf, noneOf, range, star, plus, never, anyChar, altPattern } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
const letter = range('a', 'z');
const Note = token(seq('//', star(noneOf('\n'))), { skip: true });
const Name = token(seq(letter, star(oneOf(letter, range('0', '9'), '-'))));
const Num = token(plus(range('0', '9')));
const Template = token(seq('`', star(altPattern(noneOf('`', '\\'), seq('\\', anyChar()))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });

const Expr = rule(($) => [Name, Num, Template, ['{', many(Pair), '}'], ['(', $, ')'], [$, op, $]]);
const Pair = rule(() => [[Name, ':', Expr]]);
const Attr = rule(() => [[Name, opt('=', Expr)]]);
const Line = rule(() => [[Name, opt('(', many(Attr), ')'), opt('=', Expr), opt(Indent, Lines, Dedent)], Template]);
const Lines = rule(() => [[Line, many(Newline, Line)]]);
const Card = rule(() => [[opt(Lines)]]);

export default defineGrammar({
  name: 'card', scopeName: 'source.card',
  tokens: { Indent, Dedent, Newline, Note, Name, Num, Template },
  prec: [left('+')], rules: { Expr, Pair, Attr, Line, Lines, Card }, entry: Card, expression: Expr,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['(', '{'], flowClose: [')', '}'], comment: '//' },
});
