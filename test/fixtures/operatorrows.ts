// Reuse sites below an operator rule (parser-ir.ts SitePlan.records): the places where the rule's recording form takes back the rows of
// what it undoes. A `#`, `%` or `&` statement goes on over any tokens where an expression fails, so the text is accepted, and a row that
// was not taken back stays in the document's table (portable-edits.ts has a text for each place).
// Val fails clean: its callers take no mark, so it takes its own rows back. Expr does not (`++` refuses its operand): its callers
// do (parser-ir.ts cleanRules), and only what it undoes and goes on from is its own.
import { token, rule, defineGrammar, many, alt, plus, range, op, prefix, cut, left, right, prefixAssignTarget } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Block = rule(() => [['{', many(Stmt), '}']]);
const Val = rule(($) => [
  Word, Block,
  ['(', $, ')'], ['(', $, ')', '!'],            // candidates, the second one longer
  ['[', $, ']'],                                // alone at its token
  ['@', Block, cut('.'), '.', '!'], ['@', $],   // a commit point
  [$, op, $], [$, ':', $, ':'],
]);
const Expr = rule(($) => [
  Word, Block,
  ['(', $, ')'], ['(', $, ')', '!'],
  ['-', Block],                                 // a candidate beaten by the prefix operator
  [prefix, $], [$, op, $],
  [$, ':', $, ':'],
]);
const Any = alt(Word, '{', '}', '(', ')', '[', ']', '@', '.', ':', '!', '+', '-', '++');
const Stmt = rule(() => [Word, Block, ['#', many(alt(Val, Any)), ';'], ['%', many(alt(Expr, Any)), ';'], ['&', many(Expr), many(Any), ';']]);
const Doc = rule(() => [[many(alt(Stmt, '~'))]]);

export default defineGrammar({
  name: 'operatorrows', scopeName: 'source.operatorrows', tokens: { Word },
  prec: [left('+'), right(prefix('-'), prefixAssignTarget('++'))],
  rules: { Block, Val, Expr, Stmt, Doc },
});
