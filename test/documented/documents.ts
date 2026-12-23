// A document that is edited, and total parsing. `parser.ts`: emitParser(grammar, tsTarget, { recovery: true }) of a
// grammar with `let x = 1;` statements (test/fixtures/calc.ts). Offsets count UTF-16 units.
import { createDoc, parseTotal, cstBuilder } from './parser.ts';

const doc = createDoc('let a = 1;');
// An edit replaces [start, end) with `text`. The edits of one call apply in order, each to the text the one before left.
doc.edit([{ start: 8, end: 9, text: '2 + b' }, { start: 4, end: 5, text: 'sum' }]);
console.log(doc.text());                                   // let sum = 2 + b;
console.log(doc.root()?.end);                              // 16

doc.edit([{ start: 0, end: 0, text: ')' }]);               // now the text does not parse: no tree
console.log(doc.root(), doc.lexError());                   // null null (`parse` gives the parser's error)

const { root, errors } = parseTotal('let a = ;', cstBuilder);
console.log(root !== null, errors.length, errors[0]?.offset);   // true 1 8
