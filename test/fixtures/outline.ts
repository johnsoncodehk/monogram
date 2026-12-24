// A small template language by indentation, as someone would design one: lines `name.class(attr="v" b) text`, an attribute
// list in brackets that suspends the indentation, tokens of a line's head alone (`blockOnly`), and comments of which one
// form (`//!`) is a node. It has none of YAML's marks: no `-`, no `:` or `?` of its own. An indent grammar with brackets
// and no `-` could not be emitted (src/ir/indent-family.ts asked for the id of a literal the grammar does not have).
import { token, rule, defineGrammar, alt, many, many1, opt, seq, oneOf, noneOf, range, star, plus, never, adjacent } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
const letter = range('a', 'z'), nameChar = oneOf(letter, range('0', '9'), '_');
const Note = token(seq('//!', star(noneOf('\n'))));
const Quiet = token(seq('//', star(noneOf('\n'))), { skip: true });
const Class = token(seq('.', plus(nameChar)), { blockOnly: true });
const Name = token(seq(letter, star(nameChar)), { blockOnly: true });
const Text = token(plus(noneOf(' ', '\t', '\n', '\r', '(', ')', '|')), { blockOnly: true });
const Attr = token(seq(letter, star(oneOf(nameChar, '.'))));
const Str = token(seq('"', star(noneOf('"', '\\')), '"'));

const Pair = rule(() => [[Attr, opt('=', alt(Str, Attr))]]);
const Pairs = rule(() => [['(', many(Pair), ')']]);
const Words = rule(() => [[many1(alt(Text, Name, Class))]]);
const Tag = rule(() => [[Name, many(adjacent, Class), opt(adjacent, Pairs), opt(Words), opt(Indent, Lines, Dedent)]]);
const Line = rule(() => [Tag, ['|', opt(Words)], [Note]]);
const Lines = rule(() => [[Line, many(Newline, Line)]]);
const Doc = rule(() => [[opt(Lines)]]);

export default defineGrammar({
  name: 'outline', scopeName: 'source.outline',
  tokens: { Indent, Dedent, Newline, Note, Quiet, Class, Name, Text, Attr, Str },
  rules: { Pair, Pairs, Words, Tag, Line, Lines, Doc }, entry: Doc,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['('], flowClose: [')'], comment: '//', commentExcept: '!' },
});
