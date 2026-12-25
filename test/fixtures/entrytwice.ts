// An entry that can match nothing and is named by a rule, twice in a row: `[a]` is two empty File nodes and `a`, each tried after reading the `a` that
// no `;` follows. So one token has two matches without a token side by side (test/kept-calls.ts: they are two nodes).
// Not one of portable-cases.ts: createParser refuses an empty entry inside a rule, which the generated parsers take.
import { alt, defineGrammar, many, plus, range, rule, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Expr: ReturnType<typeof rule> = rule(() => [[Id], ['[', alt([File, File, '.'], [File, File, Expr], Expr), ']']]);
const File: ReturnType<typeof rule> = rule(() => [[many(Expr, ';')]]);

export default defineGrammar({ name: 'entrytwice', scopeName: 'source.entrytwice', tokens: { Id }, rules: { Expr, File }, entry: File });
