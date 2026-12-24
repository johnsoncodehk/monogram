// A reading that failed is tried again from the same token in another state: under another context (the first reading of a
// statement has `p` off, the second on), and with a slash read the other way (`(a) / … /` as a regex after a cast, then as two
// divisions: token 5 of the text is another group each time). A generated parser keeps failures (src/ir/candmemo.algo.ts), and
// one kept in the first state says nothing in the second: without either part of its key, a text below is refused.
import { token, rule, defineGrammar, alt, many, many1, opt, left, op, seq, noneOf, range, plus, ctx, when } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Rx = token(seq('/', plus(noneOf('/', '\n')), '/'), { regex: true, regexContext: { divisionAfterTypes: ['Id'], divisionAfterTexts: [')'] } });

const Expr = rule(($) => [
  ['(', Id, ')', $, $, '!'],
  ['(', Id, ')'],
  // (long enough to be kept: a failure that read fewer than eight tokens is not)
  ['(', opt($), Id, Id, Id, Id, Id, Id, Id, Id, opt(when('+p', '?')), ')'],
  ['(', '(', many1(Id), ']'],
  [Rx],
  [$, op, $],
]);
const File = rule(() => [[many(alt([ctx({ p: false }, Expr), ';'], [ctx({ p: true }, Expr), '.']))]]);

export default defineGrammar({
  name: 'triedagain', scopeName: 'source.triedagain',
  tokens: { Id, Rx }, prec: [left('/')], params: { p: false },
  rules: { Expr, File }, entry: File,
});
