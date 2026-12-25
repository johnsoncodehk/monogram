// A list whose items are pairs or single values, where a value is a list again: `[a : b, [c]]`. Both readings of an item begin with a value and
// both match it, so without its outcome kept a value is parsed twice at every nesting level (test/portable-work.ts counts it).
import { token, rule, defineGrammar, alt, many, plus, range, sep } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Pair = rule(() => [[Value, ':', Value]]);
const Value = rule(() => [[Id], ['[', sep(alt(Pair, Value), ','), ']']]);
const File = rule(() => [[many(Value, ';')]]);

export default defineGrammar({ name: 'pairlist', scopeName: 'source.pairlist', tokens: { Id }, rules: { Pair, Value, File }, entry: File });
