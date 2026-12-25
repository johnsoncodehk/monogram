// What a kept call is told apart by, and what it leaves behind (src/ir/candmemo.algo.ts KEPT CALLS). A statement is read once for each way it can
// end (`;`, `!`), and behind `-` and `for` each time in another state: from another binding power, with one nesting level more, with `in` left out.
// Behind `<` a type and an expression begin at the same token, behind `%` a type is first only recognized. The operators leave a flag for the one
// around them: whether an arrow ended there, whether it is a target of `=` or `++`. The middle of `a ? b : c` takes `b : c` first, a cast, and is read again on the
// tokens before the `:`.
import { capExpr, ctx, defineGrammar, left, lhsAssignTarget, many, not, op, plus, prefix, prefixAssignTarget, range, right, rule, sep, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Type = rule(($) => [[Id], ['[', sep($, ','), ']'], ['{', Expr, '}']]);
const Expr = rule(($) => [
  [Id], ['[', '-', $, ']'], ['[', sep($, ','), ']'], ['(', ctx({ in: true }, $), ')'], [capExpr('+', Id, '=>', '{', $, '}')],
  ['<', Type, '>'], ['<', $, '|', '>'], ['%', not([Type, '|']), Type, '%'], ['%', $, '|', '%'],
  [prefix, $], [$, op, $], [$, 'in', $], [$, '.', Id], [$, ':', Type], [$, '?', $, ':', $], [$, '?', $, '|'],
]);
const Stmt = rule(() => [
  ['-', Expr, '!'], [Expr, '!'], [Expr, ';'],
  ['for', ctx({ in: false }, Expr), 'in', Expr, '!'], ['for', Expr, ';'],
]);
const File = rule(() => [[many(Stmt)]]);

export default defineGrammar({
  name: 'keptstate', scopeName: 'source.keptstate', tokens: { Id }, params: { in: true },
  prec: [right(lhsAssignTarget('=')), left('+'), left('*'), right(prefix('-'), prefixAssignTarget('++'))],
  ledPrec: [{ connector: 'in', below: '+', when: '+in' }, { connector: '?', sameAs: '=' }, { connector: ':', sameAs: '+' }],
  rules: { Type, Expr, Stmt, File }, entry: File,
});
