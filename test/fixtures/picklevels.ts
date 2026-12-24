// A kept end that stands for more nesting levels than the winner of its frame uses (src/ir/pick.algo.ts "The levels"),
// inside a reuse row. The losing candidate must read past the shared rule deeper than the winner reads it: Entry's
// first pair begins with D1, which reads Seq and on through `?` Entry, and fails for want of a `:`; the second reads
// the same brackets flat (Flat) and wins. Frame does the same around the rows (Fd / Rows), so the row `Row` is made
// under a live pick frame, where Seq's end comes from the memo. Its reach must count the levels of that end: an edit
// that puts `(`s before the row takes it over only where a fresh parse stays within the limit (test/portable-edits.ts
// LEVEL_EDITS). yaml has the same frames, and texts that show it: broken ones of about 510 characters near the limit.
import { token, rule, defineGrammar, many, opt, alt, plus, range } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Seq = rule(() => [['[', opt(Entry), ']']]);
const D1 = rule(() => [[Seq, opt('?', Entry)]]);
const Flat = rule(() => [[alt('[', ']', Word)]]);
const Entry = rule(() => [[D1, ':', Word], [Seq, opt('?', many(Flat))], Word]);
const Row = rule(() => [[Entry, '.'], Group]);
const Rows = rule(() => [['|', many(Row), '|']]);
const Fd = rule(() => [[Rows, opt('=', Word)]]);
const Frame = rule(() => [[Fd, ':', Word], Rows]);
const Group = rule(() => [['(', Group], ['{', Rows, '}'], ['<', Frame, '}']]);
const Doc = rule(() => [[many(Group)]]);

export default defineGrammar({ name: 'picklevels', scopeName: 'source.picklevels', tokens: { Word }, prec: [], rules: { Seq, D1, Flat, Entry, Row, Rows, Fd, Frame, Group, Doc }, entry: Doc });
