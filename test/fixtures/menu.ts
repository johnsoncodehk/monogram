// A small menu language by indentation whose names are an identifier token: `café`, a name after a prefix (`$naïve`), a keyword
// with a character beyond ASCII. An indent grammar with an identifier token could not be emitted.
import { token, rule, defineGrammar, many, opt, seq, oneOf, noneOf, range, star, plus, never } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
const letter = oneOf(range('a', 'z'), range('A', 'Z'), '_'), nameChar = oneOf(letter, range('0', '9'));
const Note = token(seq('#', star(noneOf('\n'))), { skip: true });
const Name = token(seq(letter, star(nameChar)), { identifier: true });
const Var = token(seq('$', letter, star(nameChar)), { identifierPrefix: '$' });
const Num = token(plus(range('0', '9')));
const Str = token(seq('"', star(noneOf('"', '\\', '\n')), '"'));

const Value = rule(() => [Name, Var, Num, Str, ['[', many(Value), ']']]);
const Pair = rule(() => [[Name, '=', Value]]);
const Block = rule(() => [[Indent, Lines, Dedent]]);
const Item = rule(() => [
  ['when', Value, Block],
  ['entrée', Value, opt(Block)],
  [Var, '=', Value],
  [Name, opt('(', many(Pair), ')'), opt(':', Value), opt(Block)],
]);
const Lines = rule(() => [[Item, many(Newline, Item)]]);
const Menu = rule(() => [[opt(Lines)]]);

export default defineGrammar({
  name: 'menu', scopeName: 'source.menu',
  tokens: { Indent, Dedent, Newline, Note, Name, Var, Num, Str },
  rules: { Value, Pair, Block, Item, Lines, Menu }, entry: Menu,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['(', '['], flowClose: [')', ']'], comment: '#' },
});
