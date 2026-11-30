/**
 * A toy grammar with one rule per engine construct (test/toy-cst.ts checks the emitted
 * TypeScript CST parser's verdicts on it).
 *
 * Coverage targets: overlapping RD (Bang 2-arm, Tagged 3-arm), opt(seq), sep (zero +
 * trailing), not, star(seq(rule,lit)), Pratt call LED, sameLine, ctx, capExpr, notLeftLeaf.
 */
import {
  token, rule, defineGrammar, left, right, prefix, postfix, op,
  seq, oneOf, range, star, many, opt, sep, not, alt, sameLine, ctx,
  capExpr, notLeftLeaf,
} from '../../src/api.ts';

const digit = range('0', '9');
const identStart = oneOf(range('a', 'z'), range('A', 'Z'), '_');
const identPart = oneOf(identStart, digit);
const Ident = token(seq(identStart, star(identPart)), { identifier: true });
const Number_ = token(seq(digit, star(digit)), { scope: 'constant.numeric' });
const AtMark = token(seq('@', identStart, star(identPart)), { scope: 'meta.decorator' });

const Atom = rule(() => [Number_, Ident]);

/** FIRST overlap: arm 0 must roll back after consuming one '!'. */
const Bang = rule(() => [
  ['!', Atom],
  ['!', '!', Atom],
]);

const Expr = rule(($) => [
  Number_,
  Ident,
  ['(', $, ')'],
  [prefix, $],
  [$, op, $],
  [$, '(', sep($, ','), ')'], // call LED — accessTail
  [$, '.', Ident], // member LED — accessTail
  [$, postfix], // postfix ++
  [$, sameLine, '::', Ident], // sameLine LED guard
  [notLeftLeaf('void'), $, '##', Ident], // notLeftLeaf LED guard
  [$, '?', $, ':', $], // lbp-gated ternary
  // nudSeq: AtMark is a distinct token kind (not Ident), so atom cannot steal it
  [AtMark, Ident],
  capExpr('=', Ident, '=>', $), // nudCapped
]);

/** FIRST overlap on "tag"; single choice arm covers all three alts (multi-alt bug). */
const Tagged = rule(() => [
  ['tag', Ident, ':', Expr],
  ['tag', Ident, '=', Expr],
  ['tag', Ident],
]);

/** opt(non-rule seq) + zero-width not. */
const Guarded = rule(() => [
  ['guard', not('bad'), Ident, opt(':', Ident)],
]);

/** Failed branch consumes both a list and an opt slot before true rollback. */
const Transaction = rule(() => [
  ['txn', alt(
    [many(Ident), opt(':', Ident), alt('!', '.')],
    [many(Ident), opt(':', Ident), '?'],
  )],
]);

const LinePair = rule(() => [
  ['line', Ident, sameLine, Ident],
]);

/** ctx: parse Expr with the context parameter `tern` cleared, so its gated `?` led is not read. */
const Suppressed = rule(() => [
  ['noplus', ctx({ tern: false }, Expr)],
]);

const Repeated = rule(() => [
  ['repeat', many(alt(Ident, Number_))],
]);

const OptionalRepeated = rule(() => [
  ['maybe', opt(many(alt(Ident, Number_)))],
]);

const Separated = rule(() => [
  ['pairs', '(', sep(alt([Ident, ':', Number_], Number_), ','), ')'],
]);

const NotAny = rule(() => [
  ['notany', not(alt('bad', ['worse', Ident])), Ident],
]);

const Item = rule(() => [
  ['bang', Bang],
  Tagged,
  Guarded,
  ['args', '(', sep(Expr, ','), ')'],
  Transaction,
  LinePair,
  Suppressed,
  Repeated,
  OptionalRepeated,
  Separated,
  NotAny,
  [Expr],
]);

const Program = rule(() => [many(Item, ';')]);

export const toyGrammar = defineGrammar({
  name: 'toy',
  tokens: { Ident, Number: Number_, AtMark },
  prec: [
    right('='),
    left('+', '-'),
    left('*', '/'),
    left(prefix('-')),
    left(postfix('++')),
  ],
  params: { tern: true },
  ledPrec: [{ connector: '?', below: '=', when: '+tern' }],
  rules: {
    Atom, Bang, Expr, Tagged, Guarded, Transaction, LinePair, Suppressed,
    Repeated, OptionalRepeated, Separated, NotAny, Item, Program,
  },
  entry: Program,
});

export default toyGrammar;

/** Handwritten Pratt construct witnesses (≥3 each): each is accepted. */
export const toyPrattWitnesses: { construct: string; src: string }[] = [
  // call LED
  { construct: 'callLed', src: 'f();' },
  { construct: 'callLed', src: 'f(1);' },
  { construct: 'callLed', src: 'f(1,2);' },
  { construct: 'callLed', src: 'a(b)(c);' },
  // member LED
  { construct: 'memberLed', src: 'a.b;' },
  { construct: 'memberLed', src: 'a.b.c;' },
  { construct: 'memberLed', src: 'f().x;' },
  // sameLine LED
  { construct: 'sameLineLed', src: 'a::b;' },
  { construct: 'sameLineLed', src: 'x::y;' },
  { construct: 'sameLineLed', src: 'a::b::c;' },
  // notLeftLeaf LED (head is not "void")
  { construct: 'notLeftLeafLed', src: 'a##x;' },
  { construct: 'notLeftLeafLed', src: 'foo##bar;' },
  { construct: 'notLeftLeafLed', src: 'a##b##c;' },
  // ternary (lbp-gated)
  { construct: 'ternary', src: 'a?1:2;' },
  { construct: 'ternary', src: 'a?b:c;' },
  { construct: 'ternary', src: 'a?1:b?2:3;' },
  // nudSeq
  { construct: 'nudSeq', src: '@foo bar;' },
  { construct: 'nudSeq', src: '@a b;' },
  { construct: 'nudSeq', src: '@x y;' },
  // nudCapped
  { construct: 'nudCapped', src: 'x=>1;' },
  { construct: 'nudCapped', src: 'a=>b;' },
  { construct: 'nudCapped', src: '(x=>1);' },
  // postfix
  { construct: 'postfix', src: 'x++;' },
  { construct: 'postfix', src: 'y++;' },
  { construct: 'postfix', src: 'a++;' },
  // precedence / associativity boundaries
  { construct: 'precAssoc', src: '1+2*3;' },
  { construct: 'precAssoc', src: '1-2-3;' },
  { construct: 'precAssoc', src: '1*2+3;' },
  { construct: 'precAssoc', src: '-1+2;' },
  { construct: 'precAssoc', src: '(1+2)*3;' },
];

