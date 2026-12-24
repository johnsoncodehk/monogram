// An indent grammar whose lines have free text that can be spelled as a punctuation literal (`=`) and as a template's `${`: the text is
// neither, so `a = b` is no assignment (the literal-id rule, src/ir/lex-family.ts lexerLiterals). The emitted parsers took it for one.
import { token, rule, defineGrammar, many, many1, opt, alt, seq, noneOf, range, star, plus, never, anyChar, altPattern } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
const Name = token(plus(range('a', 'z')));
const Free = token(plus(noneOf(' ', '\n', '\r', '(', ')')), { blockOnly: true });
const Template = token(seq('`', star(altPattern(noneOf('`', '\\'), seq('\\', anyChar()))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });

const Expr = rule(() => [Name, Template]);
const Set = rule(() => [[Name, '=', Expr]]);
const Line = rule(() => [Set, ['if', Name], [Name, '(', many(Set), ')'], [many1(alt(Free, Template)), opt(Indent, Lines, Dedent)]]);
const Lines = rule(() => [[Line, many(Newline, Line)]]);
const File = rule(() => [[opt(Lines)]]);

export default defineGrammar({
  name: 'freetext', scopeName: 'source.freetext',
  tokens: { Indent, Dedent, Newline, Name, Free, Template },
  rules: { Expr, Set, Line, Lines, File }, entry: File, expression: Expr,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['('], flowClose: [')'] },
});
