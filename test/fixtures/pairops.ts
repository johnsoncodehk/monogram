// pairlist.ts with operators in the value: what is kept is an operator rule's outcome, asked for with a binding power.
import { token, rule, defineGrammar, alt, left, many, op, plus, prefix, range, sep } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Pair = rule(() => [[Value, ':', Value]]);
const Value = rule(($) => [[Id], ['[', sep(alt(Pair, $), ','), ']'], [prefix, $], [$, op, $], [$, '.', Id]]);
const File = rule(() => [[many(Value, ';')]]);

export default defineGrammar({
  name: 'pairops', scopeName: 'source.pairops', tokens: { Id }, prec: [left('+', '-'), left('*'), left(prefix('-'))],
  rules: { Pair, Value, File }, entry: File,
});
