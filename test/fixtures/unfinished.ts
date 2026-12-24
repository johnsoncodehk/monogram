// A grammar somebody is still writing: nothing calls Draft yet, which alone reads an adjacent bracket and a template of Words.
// Go called Word's parser and Rust, where it recovers, the adjacency test, and printed neither. And a line of the file holds a
// list only in a template's hole: an open document asked for a form of Line that keeps its parts, which no target printed.
import { token, rule, defineGrammar, alt, altPattern, adjacent, many, noneOf, notFollowedBy, plus, range, seq, star, withHoles } from '../../src/api.ts';

const Name = token(plus(range('a', 'z')), { identifier: true });
const Number = token(plus(range('0', '9')));
const Text = token(seq('`', star(altPattern(noneOf('`', '$'), seq('$', notFollowedBy('{')))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });

const Word = rule(() => [[Name], [Number]]);
const Draft = rule(() => [[Name, adjacent, '(', withHoles(Text, Word), ')']]);
const Group = rule(($) => [['(', many($), ')'], [Number]]);
const Line = rule(() => [[Name, '=', withHoles(Text, Group), ';']]);
const File = rule(() => [['file', Name, ';', many(alt(Group, Line))]]);

export default defineGrammar({
  name: 'unfinished', scopeName: 'source.unfinished',
  tokens: { Name, Number, Text }, prec: [],
  rules: { Word, Draft, Group, Line, File }, entry: File,
});
