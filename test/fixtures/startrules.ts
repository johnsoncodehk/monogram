import { defineGrammar, left, many, op, plus, range, rule, token, when } from '../../src/api.ts';
// A grammar whose rules are parsed on their own too (EmitOptions.entries): a rule nothing reaches from the entry (Query),
// one with operators (Expr), and a goal that changes what a rule reads.
const Word = token(plus(range('a', 'z')), { identifier: true });
const Num = token(plus(range('0', '9')));

const Expr = rule(($) => [Word, Num, [$, op, $], ['(', $, ')'], ['?', when('+query', Word)]]);
const Item = rule(() => [[Word, '=', Expr, ';']]);
const Query = rule(() => [[many(Item), 'where', Expr], ['where', '!', Word]]);
const File = rule(() => [many(Item)]);

export default defineGrammar({
  name: 'startrules', scopeName: 'source.startrules',
  tokens: { Word, Num }, prec: [left('+'), left('*')],
  params: { query: false }, goals: { query: { query: true } },
  rules: { Expr, Item, Query, File }, entry: File,
});
