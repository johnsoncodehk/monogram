// What a kept call leaves behind where a slash is read by the parse (src/ir/candmemo.algo.ts KEPT CALLS, the demand log): in `[(a) /b, c/, d]` the
// slash begins a regular expression only because the parser asked for one behind the cast, and the tokens after it are others than without. A list
// behind `<` is read
// once for `? >` and once for `>`, the second time from the tokens as they were: a kept list must cut them as its first reading did.
import { alt, defineGrammar, left, many, noneOf, op, plus, range, rule, sep, seq, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Rx = token(seq('/', plus(noneOf('/', '\n')), '/'), { regex: true, regexContext: { divisionAfterTypes: ['Id'], divisionAfterTexts: [')', ']'] } });
const Expr = rule(($) => [[Id], [Rx], ['[', sep($, ','), ']'], ['(', Id, ')', $, '?'], ['(', $, ')'], ['<', $, '?', '>'], ['<', $, '>'], [$, op, $]]);
const File = rule(() => [[many(alt([Expr, '!'], [Expr, ';']))]]);

export default defineGrammar({
  name: 'keptslash', scopeName: 'source.keptslash', tokens: { Id, Rx }, prec: [left('/')],
  rules: { Expr, File }, entry: File,
});
