// An entry rule that a rule calls (`{ Program }`), beside a rule that holds reuse sites of its own (`( many(Stmt) )`): the
// entry's repetition then runs inside a block too, where its rows end at the `}` and not at the end of the text
// (parser-ir.ts entryGroupOf gives it no entry group). `{}` is an alternative of its own: the interpreter refuses a call that
// matches nothing, where the emitted parsers take it.
// `[ many(Program ,) ]`: the entry is the one rule that may match nothing (defineGrammar), so this is the one repetition whose node may hold no
// token. It gets no row: rows that do not lie in one another start at different tokens, which siteCommit relies on.
import { token, rule, defineGrammar, many, plus, range } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Block = rule(() => [['(', many(Stmt), ')'], ['{', '}'], ['{', Program, '}'], ['[', many(Program, ','), ']']]);
const Stmt = rule(() => [[Word, ';'], Block]);
const Program = rule(() => [[many(Stmt)]]);

export default defineGrammar({ name: 'nestedprogram', scopeName: 'source.nestedprogram', tokens: { Word }, prec: [], rules: { Block, Stmt, Program } });
