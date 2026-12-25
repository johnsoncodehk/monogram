// A template that is looked at twice and then read. The parser keeps a failure of its hole from the second time on (candmemo.algo.ts); one it
// kept while it only looked must not answer the reading, or the error names the hole's start and not the place in it (candmemo-family.ts keepsReach).
import { altPattern, defineGrammar, left, noneOf, not, notFollowedBy, op, plus, range, rule, seq, star, token, withHoles } from '../../src/api.ts';

const Name = token(plus(range('a', 'z')), { identifier: true });
const Number = token(plus(range('0', '9')));
const Text = token(seq('`', star(altPattern(noneOf('`', '$'), seq('$', notFollowedBy('{')))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });

const Sum = rule(($) => [Number, ['(', $, ')'], [$, op, $], withHoles(Text, $)]);
const Way: ReturnType<typeof rule> = rule(() => [Name, ['(', Way, ')']]);
const Line = rule(() => [
  [not(withHoles(Text, Sum)), withHoles(Text, Way), ';'],
  [not(withHoles(Text, Sum)), withHoles(Text, Way), '+', ';'],
  [withHoles(Text, Sum), '=', Name, ';'],
]);

export default defineGrammar({
  name: 'lookedat', scopeName: 'source.lookedat', tokens: { Name, Number, Text }, prec: [left('+')], rules: { Line, Sum, Way }, entry: Line,
});
