// A commit point that tests nothing (`cut()`): after `(a) =` the arm is the choice, though `=` is an operator too.
import { arm, capExpr, cut, defineGrammar, left, many, op, plus, range, right, rule, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Expr = rule(($) => [[Id], ['(', $, ')'], arm('named', capExpr('?', '(', Id, ')', '=', cut(), Id, '!')), [$, op, $]]);
const File = rule(() => [[many(Expr, ';')]]);

export default defineGrammar({
  name: 'commitpoint', scopeName: 'source.commitpoint',
  tokens: { Id }, prec: [right('?'), right('='), left('+')],
  rules: { Expr, File }, entry: File,
});
