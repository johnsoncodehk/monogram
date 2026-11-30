// A token-stream grammar with yaml's flow-sequence shape and no Pratt rule: an entry is a node or
// a `key: value` pair, and both candidates begin with the same bracketed sequence, which they
// enter at one position (grammar-analysis.ts reenteredSites marks Entry's pair on Seq; parser-ir.ts
// markPicks). Building or interpreting both at every nesting level doubles the work per level;
// recognize-then-build (native) and measure-then-build (total parsing, recovery-family.ts riRdIn)
// keep it linear.
import { token, rule, defineGrammar, many, opt, plus, range } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Seq = rule(() => [['[', opt(Entry, many(',', Entry)), ']']]);
const Node = rule(() => [Seq, Word]);
const Key = rule(() => [Seq, Word]);
const Entry = rule(() => [[Key, ':', opt(Node)], Node]);
const Doc = rule(() => [[Node, many(';', Node)]]);

export default defineGrammar({ name: 'nestedentry', scopeName: 'source.nestedentry', tokens: { Word }, prec: [], rules: { Seq, Node, Key, Entry, Doc } });
