// Token shapes that read BEFORE their start, for the portable lexer's matcher (src/ir/lex-family.ts):
// a line-start anchor, fixed-width lookbehinds (a literal after a negated class, a class with a
// character beyond ASCII, a negated lookbehind), and a repeat whose iterations differ in width
// and which the rest of the pattern backs up into (a quote doubled inside a quoted string). The
// parser is a stream of value tokens, so the CST is the token stream: checking it against the
// interpreter checks the lexer, in every target's string units.
import {
  token, rule, defineGrammar,
  seq, oneOf, range, star, plus, altPattern, noneOf, precededBy, notPrecededBy, lineStart, many,
} from '../../src/api.ts';

const letter = oneOf(range('a', 'z'), 'é', 'あ');
const blank = oneOf(' ', '\t', '\n', '\r');

// `%name` only at the start of a line
const Head = token(seq(lineStart(), '%', plus(letter)), { scope: 'keyword.other' });
// `#…` to the end of the line, only at the start of the text or after white space: a comment
const Note = token(seq(notPrecededBy(noneOf(blank)), '#', star(noneOf('\n'))), { skip: true, scope: 'comment.line' });
// `#name` glued to what stands before it
const Glued = token(seq('#', precededBy(seq(noneOf(blank), '#')), plus(letter)), { scope: 'entity.name.tag' });
// `@digits` right after a letter (one of them beyond ASCII, of one unit in UTF-16 and two or three in UTF-8)
const After = token(seq('@', precededBy(seq(letter, '@')), plus(range('0', '9'))), { scope: 'constant.numeric' });
const Word = token(plus(letter), { scope: 'variable.other' });
// a quote is doubled inside: the closing quote is found by backing up over iterations of two widths
const Quote = token(seq("'", star(altPattern(seq("'", "'"), noneOf("'"))), "'"), { scope: 'string.quoted.single' });

const Value = rule(() => [Head, Glued, After, Word, Quote]);
const Program = rule(() => [many(Value)]);

export default defineGrammar({
  name: 'anchortokens',
  scopeName: 'source.anchortokens',
  tokens: { Head, Note, Glued, After, Word, Quote },
  rules: { Value, Program },
});
