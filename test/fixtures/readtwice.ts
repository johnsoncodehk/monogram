// Four ways to read one rule twice at one place, each inside itself: two members of an inline `alt` (`[a]` as a pair's first
// half, then alone), an optional part before the same rule, two alternatives of another rule,
// two alternatives with the rule elsewhere too, so that it is not entered at one place twice in a row. Every nested bracket is a value again.
import { alt, defineGrammar, many, opt, plus, range, rule, sep, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Pair = rule(() => [[Value, ':', Value]]);
const Assign = rule(() => [[Value, '=', Value], [Value]]);
const Value = rule(() => [[Id], ['[', sep(alt(Pair, Value), ','), ']'], ['(', opt(Value, '<'), Value, ')'], ['{', Assign, '}'], ['^', Value, ':', Value, '!'], ['^', Value, ':', Value]]);
const File = rule(() => [many(Value, ';')]);

export default defineGrammar({ name: 'readtwice', scopeName: 'source.readtwice', tokens: { Id }, rules: { Pair, Assign, Value, File }, entry: File });
