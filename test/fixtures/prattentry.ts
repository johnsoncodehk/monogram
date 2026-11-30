// A Pratt rule that is the entry and the whole scope of total parsing (no top-level element): a
// repair before its first token (an extra token before its NUD) has no caller to hold it
// (recovery-family.ts riBpIn, the NUD's extra token), as test/fixtures/wholeentry.ts's rd entry.
import { token, rule, defineGrammar, left, op, seq, range, star } from '../../src/api.ts';

const Num = token(seq(range('0', '9'), star(range('0', '9'))), { scope: 'constant.numeric' });
const Expr = rule(($) => [Num, ['(', $, ')'], [$, op, $]]);

export default defineGrammar({ name: 'prattentry', scopeName: 'source.prattentry', tokens: { Number: Num }, prec: [left('+'), left('*')], rules: { Expr } });
