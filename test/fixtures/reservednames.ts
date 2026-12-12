// Rule and token names that are keywords of the emitted languages (Rust strict and reserved
// words, Go keywords, TypeScript reserved words, and the names a target uses itself). A grammar
// author names a rule after what it is (`type`, `match`, `loop`, `self`, `func`, `range`), and
// every emitted parser must still compile: the portable-targets gates run this grammar on all
// three targets.
import {
  token, rule, defineGrammar, left, op, seq, oneOf, range, star, many, opt,
} from '../../src/api.ts';

const idStart = oneOf(range('a', 'z'), range('A', 'Z'), '_');
const idPart = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_');
const type = token(seq(idStart, star(idPart)), { identifier: true, scope: 'variable' });
const self = token(seq(range('0', '9'), star(range('0', '9'))), { scope: 'constant.numeric' });

const match = rule(($) => [
  self, type,
  ['(', $, ')'],
  [$, op, $],
]);
const func = rule(() => [['go', type, '=', match, ';'], [match, ';']]);
const loop = rule(() => [['{', many(func), '}']]);
const crate = rule(() => [[loop, many(loop)]]);
const Self = rule(() => [[opt(crate), ';']]);

export default defineGrammar({
  name: 'reservednames',
  scopeName: 'source.reservednames',
  tokens: { type, self },
  prec: [left('+', '-'), left('*', '/')],
  rules: { match, func, loop, crate, Self },
});
