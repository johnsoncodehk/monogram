// Alternatives told apart by their third token, in a grammar without recursion: where the parser refuses one by it, the error must still
// name the place the text got to (src/ir/place.algo.ts placeRun). `@`: both go through a rule with a second-token test of its own.
// `%`: both ask for a token first, and `;` tests its second token against the same set.
import { alt, defineGrammar, not, oneOf, plus, range, rule, token } from '../../src/api.ts';

const Word = token(plus(oneOf(range('a', 'z'))), { identifier: true });
const Minus = rule(() => [['+', '-', Word], ['+', '-', '-'], [Word, '-']]);
const Plus = rule(() => [['+', '+', Word], ['+', '+', '+']]);
const starts = (): any => not(not(alt(Word, '+')));
const Line = rule(() => [
  ['@', Minus, ';'],
  ['@', Plus, '-'],
  ['%', starts(), alt(Word, '+', '-'), '-', ';'],
  ['%', starts(), alt('+', '-'), '+', ';'],
  [';', alt(Word, '+'), '@'],
]);

export default defineGrammar({ name: 'thirdtoken', scopeName: 'source.thirdtoken', tokens: { Word }, rules: { Minus, Plus, Line }, entry: Line });
