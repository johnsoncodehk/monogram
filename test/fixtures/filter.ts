// A small filter language with regular expressions and no brackets: `name ~ /re/ and size / 2 > max`. Whether a `/` begins a
// regular expression is decided by the token before it (`regexContext`), and that rule reads the brackets of a head
// (`if (x) /re/`): a grammar without `(` could not be emitted.
import { token, rule, defineGrammar, left, op, seq, oneOf, noneOf, range, star, plus } from '../../src/api.ts';

const letter = range('a', 'z');
const Name = token(seq(letter, star(oneOf(letter, range('0', '9'), '_'))), { identifier: true });
const Num = token(plus(range('0', '9')));
const Regex = token(seq('/', plus(noneOf('/', '\n')), '/'), { regex: true, regexContext: { divisionAfterTypes: ['Name', 'Num'], regexAfterTexts: ['and', 'or'] } });

const Expr = rule(($) => [Name, Num, Regex, [$, op, $]]);

export default defineGrammar({
  name: 'filter', scopeName: 'source.filter', tokens: { Name, Num, Regex },
  prec: [left('or'), left('and'), left('~', '<', '>'), left('+', '-'), left('*', '/')], rules: { Expr }, entry: Expr,
});
