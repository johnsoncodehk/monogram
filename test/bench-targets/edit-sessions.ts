// node edit-sessions.ts <inputs dir> <out.tsv>: the edit sessions the profile counts in every target
// (test/bench-rust-profile/run.sh, phase edit-sessions), resolved against the profile's inputs: one line
// per session, tab-separated, `name grammar input kind at8 at16 rounds typed` (at8: the offset in UTF-8 bytes,
// the Go and Rust documents' unit; at16: in UTF-16 units, the TypeScript one; typed is last and may
// begin with a space).
//
// A session is what an editor does while someone types: a document (kind `doc`: the strict document,
// createDoc / NewDoc / Doc::new; kind `total`: the total document, createTotalDoc / NewTotalDoc /
// TotalDoc::new) opened on the input, then `typed` typed at `at` one character per edit and deleted
// again one character per edit, ROUNDS times. Every driver (go-edit.go, edit-tail.rs, edit-session.ts)
// replays exactly these edits, so the three targets count the same keystrokes. Two kinds of text per
// grammar: a string that keeps the text parsing at every keystroke (the strict document's normal
// case) and one that leaves it broken on almost every keystroke (the total document's: relex,
// recovery, reuse in a broken text).
//
// ROUNDS is chosen so that each session includes at least one arena compaction in Go and Rust (the
// reclaim rule, `shouldReclaim`: an arena more than 4x its live tree), which a keystroke pays only
// when it fires; the counts per session are in docs/MEASUREMENT.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Session = { name: string; grammar: string; input: string; kind: 'doc' | 'total'; typed: string; rounds: number };
export const SESSIONS: Session[] = [
  { name: 'ts-strict', grammar: 'typescript', input: 'typescript.ts', kind: 'doc', typed: 'helloWorldFoo', rounds: 10 },
  { name: 'ts-broken', grammar: 'typescript', input: 'typescript.ts', kind: 'total', typed: ' if (ok) { foo(a.b); }', rounds: 1 },
  { name: 'html-strict', grammar: 'html', input: 'html-text.html', kind: 'doc', typed: 'hello world', rounds: 16 },
  { name: 'html-broken', grammar: 'html', input: 'html-text.html', kind: 'total', typed: '<p>hi</p>', rounds: 1 },
];

// Where a session types: past the middle of the text, at a place both strings fit. Code: right after
// the `;` that ends a statement line (an identifier there is an expression statement of its own).
// Markup: inside a word of element text (not in a raw-text element), after its first character.
export function editOffset(text: string, grammar: string): number {
  const re = grammar === 'html' ? /[^=]>[ \t\n]*[A-Za-z]{3}/g : /;\r?\n[ \t]*[a-z]/g;
  re.lastIndex = text.length >> 1;
  for (let m; (m = re.exec(text));) {
    if (grammar !== 'html') return m.index + 1;
    const before = text.slice(0, m.index + 1);
    if (Math.max(before.lastIndexOf('<script'), before.lastIndexOf('<style')) > Math.max(before.lastIndexOf('</script'), before.lastIndexOf('</style'))) continue;
    return m.index + m[0].length - 2;
  }
  throw new Error(`no edit position past the middle of a ${grammar} text`);
}

if (import.meta.main) {
  const [dir, out] = process.argv.slice(2);
  if (!dir || !out) throw new Error('usage: edit-sessions.ts <inputs dir> <out.tsv>');
  const lines: string[] = [];
  for (const s of SESSIONS) {
    const text = readFileSync(join(dir, s.input), 'utf8');
    const at16 = editOffset(text, s.grammar);
    const at8 = Buffer.byteLength(text.slice(0, at16));
    if (/[^\x20-\x7e]/.test(s.typed) || s.typed.includes('\t')) throw new Error('a typed string is printable ASCII: one unit per character in every target');
    lines.push([s.name, s.grammar, s.input, s.kind, at8, at16, s.rounds, s.typed].join('\t'));
    console.log(`${s.name}: ${s.input} at ${at8} (${JSON.stringify(text.slice(at16 - 15, at16))} | ${JSON.stringify(text.slice(at16, at16 + 15))}), ${s.kind}, ${2 * s.typed.length * s.rounds} keystrokes`);
  }
  writeFileSync(out, lines.join('\n') + '\n');
}
