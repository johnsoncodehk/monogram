// An operator whose right operand is not there, inside brackets that nest (`k=l+{k=l+{`): the loop of `l` meets the `+`, and so does the
// loop of `k=` around it. Tried in both, the work doubles with every bracket (parser-ir.ts binaryForms `once`; test/portable-work.ts counts
// it). At `=` both loops must try: around `a = b` it is no loop that ends but an expression that fails, so `a = b = !` is no Stmt.
import { token, rule, defineGrammar, left, lhsAssignTarget, many, op, plus, range, right } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Box = rule(() => [['{', Expr, '}']]);
const Expr = rule(($) => [[Id], [Box], [$, op, $]]);
const Stmt = rule(() => [[Expr, ';'], [Expr, '=', '!'], [Expr, '+', '!']]);
const File = rule(() => [[many(Stmt)]]);

export default defineGrammar({
  name: 'operandonce', scopeName: 'source.operandonce',
  tokens: { Id }, prec: [right(lhsAssignTarget('=')), left('+')],
  rules: { Box, Expr, Stmt, File }, entry: File,
});
