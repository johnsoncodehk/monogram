// Which of test262's syntax tests each side of checked.sh judges right.
//   node verdicts.ts write <runs>                         every run of the pinned corpus (test/test262-corpus.ts), as checked-main.rs reads them
//   node verdicts.ts table <side>=<verdict file>...       the table, and the tests a side gets wrong
// A test is right when it is in every run test262 prescribes for it (sloppy, strict: `"use strict";` stands before the text).
import { readFileSync, writeFileSync } from 'node:fs';
import { tests } from '../test262-corpus.ts';

const [what, ...args] = process.argv.slice(2);
const runs = tests.flatMap((t) => t.runs);
if (what === 'write') {
  writeFileSync(args[0]!, Buffer.concat(runs.flatMap((r) => { const b = Buffer.from(r.text); return [Buffer.from(`${r.goal} ${b.length}\n`), b, Buffer.from('\n')]; })));
  console.log(`${tests.length} tests, ${runs.length} runs`);
} else {
  const count = (x: string): number => tests.filter((t) => t.expect === x).length;
  console.log(`| | valid tests accepted (of ${count('accept')}) | invalid tests rejected (of ${count('reject')}) | right (of ${tests.length}) |\n|---|--:|--:|--:|`);
  const wrong: string[] = [];
  for (const a of args) {
    const [side, file] = a.split('='), [head, ...lines] = readFileSync(file!, 'utf8').trimEnd().split('\n');
    if (lines.length !== runs.length) throw new Error(`${side}: ${lines.length} verdicts for ${runs.length} runs (the driver died?)`);
    head!.split(' ').forEach((name, k) => {
      let i = 0;
      const right = tests.map((t) => t.runs.map(() => lines[i++]![k]).every((v) => v === (t.expect === 'accept' ? 'a' : 'r')));
      const n = (x: string): number => tests.filter((t, j) => t.expect === x && right[j]).length;
      console.log(`| ${side}, ${name} | ${n('accept')} | ${n('reject')} | ${n('accept') + n('reject')} |`);
      if (name !== 'parse') tests.forEach((t, j) => { if (!right[j]) wrong.push(`WRONG ${side},${name} ${t.expect === 'accept' ? 'rejects' : 'accepts'} ${t.path}`); });
    });
  }
  console.log(`\n${wrong.join('\n')}`);
}
