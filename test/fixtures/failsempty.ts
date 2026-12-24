// `many1` of what can match no token and can still fail (src/ir/parser-ir.ts plusOf): a lookahead, a `sameLine`, an `adjacent`, alone and
// with an optional behind or before it. It must match once, and a nest of them is read once a level.
import { adjacent, defineGrammar, many, many1, not, oneOf, opt, plus, range, rule, sameLine, token } from '../../src/api.ts';

const Word = token(plus(oneOf(range('a', 'z'))), { identifier: true });
const Test = rule(() => [['=', many1(not(Word)), opt(Word), '.']]);
const Line = rule(() => [['[', many1(sameLine, opt(Word)), ']']]);
const Near = rule(() => [['<', many1(adjacent), opt('#'), '>'], ['<', '<', many1(adjacent, opt('#')), '>']]);
const Before = rule(() => [['%', many1(opt('#'), not(Word)), opt(Word), '.']]);
const Nest: ReturnType<typeof rule> = rule(() => [['(', many1(not('#'), opt(Item)), ')']]);
const Item: ReturnType<typeof rule> = rule(() => [Test, Line, Near, Before, Nest, Word]);
const Program = rule(() => [many(Item, ';')]);

export default defineGrammar({ name: 'failsempty', scopeName: 'source.failsempty', tokens: { Word }, prec: [], rules: { Test, Line, Near, Before, Nest, Item, Program }, entry: Program });
