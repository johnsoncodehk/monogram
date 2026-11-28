// Exercises the [In] context parameter. In a `for (binding in iterable)` head, the binding is
// parsed with `in` cleared — `ctx({ in: false }, Expr)` — so its gated `in` led is not read
// and the `in` belongs to the for-head, not to a relational expression inside the binding.
// Outside a for-head, and inside brackets (which set `in` again), `in` binds normally.
import {
  token, rule, defineGrammar, left, op, ctx,
  seq, oneOf, range, star, many, opt,
} from '../../src/api.ts';

const idStart = oneOf(range('a', 'z'), range('A', 'Z'), '_', '$');
const idCont = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_', '$');
const Ident = token(seq(idStart, star(idCont)), { identifier: true, scope: 'variable' });
const Number_ = token(seq(range('0', '9'), star(range('0', '9'))), { scope: 'constant.numeric' });

const jsPrec = [left('||'), left('<', '>'), left('+', '-')];

const Expr = rule(($) => [
  Number_, Ident,
  ['(', ctx({ in: true }, $), ')'],
  [$, op, $],
  [$, 'in', $],
  [$, '.', Ident],
]);
// The C-style head clears `in` for an init that may be absent: when the init never starts
// (`for (; a in b)`), the word is put back with its group, so the test after `;` reads `in`.
const ForHead = rule(() => [
  ['for', '(', ctx({ in: false }, Expr), 'in', Expr, ')', Stmt],
  ['for', '(', opt(ctx({ in: false }, Expr)), ';', opt(Expr), ')', Stmt],
]);
const Stmt = rule(() => [ForHead, [Expr, ';']]);
const Program = rule(() => [many(Stmt)]);

export default defineGrammar({
  name: 'noinjs',
  scopeName: 'source.noinjs',
  tokens: { Ident, Number: Number_ },
  prec: jsPrec,
  params: { in: true },
  ledPrec: [{ connector: 'in', sameAs: '<', chainRhs: true, when: '+in' }],
  rules: { Expr, ForHead, Stmt, Program },
});
