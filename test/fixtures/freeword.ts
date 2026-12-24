// Free text that can be spelled like a word of the grammar and like a sign of it. A literal that is a sign matches a sign's token
// alone, so `1 = 2` is no text of this language: the `=` there is free text. The generated lexers look a token's text up in one table
// (TypeScript) or in a table of words and one of signs (Go, Rust: `@` is in the first), so both signs are here.
import { token, rule, defineGrammar, many, alt, oneOf, range, plus } from '../../src/api.ts';

const Num = token(plus(range('0', '9')), { scope: 'constant.numeric' });
const Free = token(plus(oneOf(range('a', 'z'), '=', '@')), { scope: 'string.unquoted' });

const Line = rule(() => [
  [Num, alt('=', '@'), Num, ';'],
  ['if', Num, ';'],
  ['do', many(alt(Free, Num)), ';'],
]);
const File = rule(() => [many(Line)]);

export default defineGrammar({ name: 'freeword', scopeName: 'source.freeword', tokens: { Num, Free }, rules: { Line, File }, entry: File });
