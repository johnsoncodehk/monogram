// Pairs of leds that begin with one literal (parser-ir.ts ledStarts). Where the two begin with the same steps, the
// second is not tried if the first failed inside them; where they only look alike, it must be:
//   `<`: the same start, `a<b, c>(d)` and `a<b, c>`: shared;
//   `[`: the same rule in another context word, `a[b]!` without `in` and `a[b in c]` with it: NOT shared
//        (`a[b in c]` fails at `in` in the first and is the second);
//   `{`: another rule at the same place, `a{b}?` (a Name) and `a{b + c}` (an Expr): NOT shared.
import { token, rule, defineGrammar, left, op, ctx, seq, oneOf, range, star, many, sep } from '../../src/api.ts';

const idStart = oneOf(range('a', 'z'), range('A', 'Z'));
const Ident = token(seq(idStart, star(idStart)), { identifier: true, scope: 'variable' });

const Name = rule(() => [[Ident]]);
const Type = rule(($) => [[Ident], ['{', '[', Expr, ']', '}'], [$, '|', $]]);
const Expr = rule(($) => [
  Ident,
  ['(', ctx({ in: true }, $), ')'],
  ['{', '[', $, ']', '}'],
  [$, op, $],
  [$, 'in', $],
  [$, '<', sep(Type, ','), '>', '(', $, ')'],
  [$, '<', sep(Type, ','), '>', ';'],
  [$, '[', ctx({ in: false }, $), ']', '!'],
  [$, '[', $, ']'],
  [$, '{', Name, '}', '?'],
  [$, '{', $, '}'],
]);
const Stmt = rule(() => [[Expr, ';']]);
const Program = rule(() => [many(Stmt)]);

export default defineGrammar({
  name: 'ledstarts',
  scopeName: 'source.ledstarts',
  tokens: { Ident },
  prec: [left('<', '>'), left('+', '-')],
  params: { in: true },
  ledPrec: [{ connector: 'in', sameAs: '<', chainRhs: true, when: '+in' }],
  rules: { Name, Type, Expr, Stmt, Program },
});
