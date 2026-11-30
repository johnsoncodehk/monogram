// An entry rule with several alternatives, one of which can match the empty input: the empty
// input is an entry node with no children, and with tokens an alternative must advance (longest
// match never takes one that advances nothing).
import { token, rule, defineGrammar, many, seq, range, star } from '../../src/api.ts';

const Num = token(seq(range('0', '9'), star(range('0', '9'))), { scope: 'constant.numeric' });
const Program = rule(() => [[Num, ';'], [many(Num)]]);

export default defineGrammar({ name: 'emptyentry', scopeName: 'source.emptyentry', tokens: { Number: Num }, prec: [], rules: { Program } });
