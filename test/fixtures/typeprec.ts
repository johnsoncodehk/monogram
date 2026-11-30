// A rule that states its OWN precedence ladder (api.ts RuleOptions.prec; grammar-analysis.ts
// buildRuleLadder): a type rule in the shape of TypeScript's, whose operators are its arms'
// connectors, loosest first: the conditional `extends ? :`, union `|`, intersection `&`, the type
// operator `keyof`. The expression rule keeps the grammar's ladder, which spells `|` and `&` too at
// other levels: the two do not meet. A LED on a level binds only below it, and its trailing operand
// is read at the level (`A | B | C` is `(A | B) | C`, `A & B | C & D` is `(A & B) | (C & D)`); a NUD
// on a level reads its operand there (`keyof A | B` is `(keyof A) | B`, a leading `| A & B` is
// `| (A & B)`); a continuation on no level (`[]`, `[K]`) binds at every level (`keyof A[]` is
// `keyof (A[])`).
import {
  token, rule, defineGrammar, left, right, op,
  seq, oneOf, range, star, many,
} from '../../src/api.ts';

const idStart = oneOf(range('a', 'z'), range('A', 'Z'), '_');
const idCont = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_');
const Ident = token(seq(idStart, star(idCont)), { identifier: true, scope: 'variable' });

const Type = rule(($) => [
  Ident,
  ['(', $, ')'],
  ['keyof', $],
  ['|', $],                                  // leading `|`: its operand is an intersection or tighter
  ['&', $],
  [$, '|', $],
  [$, '&', $],
  [$, 'extends', $, '?', $, ':', $],
  [$, '[', ']'],
  [$, '[', $, ']'],
], { prec: [right('extends'), left('|'), left('&'), right('keyof')] });

const Expr = rule(($) => [Ident, ['(', $, ')'], [$, op, $], [$, 'as', Type]]);

const Stmt = rule(() => [['type', Ident, '=', Type, ';'], [Expr, ';']]);
const Program = rule(() => [many(Stmt)]);

export default defineGrammar({
  name: 'typeprec',
  scopeName: 'source.typeprec',
  tokens: { Ident },
  prec: [left('|'), left('&'), left('+')],
  ledPrec: [{ connector: 'as', sameAs: '+' }],
  rules: { Type, Expr, Stmt, Program },
});
