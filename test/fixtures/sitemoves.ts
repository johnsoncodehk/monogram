// Reuse sites (parser-ir.ts SitePlan) under longest match: a candidate that holds site rows is
// beaten by a later, longer one, so the winner's children move down over the beaten candidate's
// on the child stack and the row table must follow (TS: `_rowsDown`).
// Par / ParT: two alternatives with different first steps, candidates of the rule's longest match
// (`_keep`). Box / BoxT: a common prefix with a rule call in it, so the suffixes of a shared prefix
// (StepLowering.longest). `(a : b c)` is the first alternative alone; `(a : b c)!` matches both, the
// second longer. In Par and Box both candidates hold rows (`a`, `b`, `c` against `b`, `c`); in ParT
// and BoxT the winner holds none (its words are tokens), so every row the frame made is dead.
// Par's third alternative (`(: a b)!!`) only makes the second one a candidate after which another is
// tried: a target that prints such a winner apart from a list's last one (Rust's `cand!` forms) moves
// rows there too.
// The two candidates enter Node at different places of their sequences (no pick, no measure memo),
// and the entry's repetition holds a literal beside the rule (no top-level plan).
import { token, rule, defineGrammar, many, opt, alt, plus, range } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Tag = rule(() => [[Word]]);
const Par = rule(() => [[opt('#'), '(', many(alt(Node, ':')), ')'], ['(', Word, ':', many(Node), ')', '!'], ['(', ':', Word, many(Node), ')', '!', '!']]);
const ParT = rule(() => [[opt('#'), '{', many(alt(Node, ':')), '}'], ['{', Word, ':', many(Word), '}', '!']]);
const Box = rule(() => [['[', Tag, many(alt(Node, ':')), ']'], ['[', Tag, Word, ':', many(Node), ']', '!']]);
const BoxT = rule(() => [['<', Tag, many(alt(Node, ':')), '>'], ['<', Tag, Word, ':', many(Word), '>', '!']]);
const Node = rule(() => [Par, ParT, Box, BoxT, Word]);
const Doc = rule(() => [[many(alt(Node, ';'))]]);

export default defineGrammar({ name: 'sitemoves', scopeName: 'source.sitemoves', tokens: { Word }, prec: [], rules: { Tag, Par, ParT, Box, BoxT, Node, Doc } });
