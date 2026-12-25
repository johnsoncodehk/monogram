// lookedat's template, met by the lookahead only through three rules: what it can keep is found by walking them (candmemo-family.ts keptIn).
import { altPattern, defineGrammar, left, noneOf, not, notFollowedBy, op, plus, range, rule, seq, star, token, withHoles } from '../../src/api.ts';

const Name = token(plus(range('a', 'z')), { identifier: true });
const Number = token(plus(range('0', '9')));
const Text = token(seq('`', star(altPattern(noneOf('`', '$'), seq('$', notFollowedBy('{')))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });

const Sum = rule(($) => [Number, ['(', $, ')'], [$, op, $], withHoles(Text, $)]);
const Way: ReturnType<typeof rule> = rule(() => [Name, ['(', Way, ')']]);
const Quoted = rule(() => [withHoles(Text, Sum)]);
const Inner = rule(() => [[Quoted, '>']]);
const Outer = rule(() => [['<', Inner]]);
const Line = rule(() => [
  [not(Outer), '<', withHoles(Text, Way), '>', ';'],
  [not(Outer), '<', withHoles(Text, Way), '>', '+', ';'],
  [Outer, '=', Name, ';'],
]);

export default defineGrammar({
  name: 'lookedthrough', scopeName: 'source.lookedthrough', tokens: { Name, Number, Text }, prec: [left('+')], rules: { Line, Outer, Inner, Quoted, Sum, Way }, entry: Line,
});
