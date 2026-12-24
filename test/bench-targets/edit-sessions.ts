// node edit-sessions.ts <inputs dir> <out.tsv>: the edit sessions the profile counts in every target
// (test/bench-rust-profile/run.sh, phase edit-sessions), resolved against the profile's inputs: one line
// per session, tab-separated, `name grammar input kind at8 at16 rounds open typed` (at8: the offset in UTF-8 bytes,
// the Go and Rust documents' unit; at16: in UTF-16 units, the TypeScript one; open: the session's `open`;
// typed is last and may begin with a space).
//
// A session is what an editor does while someone types: a document (kind `doc`: the strict document,
// createDoc / NewDoc / Doc::new; kind `total`: the total document, createTotalDoc / NewTotalDoc /
// TotalDoc::new) opened on the input, then `typed` typed at `at` one character per edit and deleted
// again one character per edit, ROUNDS times. `open` is the state the session's `open` measurement opens a
// document on: the text with the first `open` characters of `typed` inserted. It is a state of the session's
// own kind: a text the strict document parses for a strict session, a broken one for a broken session (the
// total document's case); every driver refuses to measure an open of the other kind, so the share the summary
// prints (keystroke / open) is against a fresh parse of the text the session's keystrokes stand in for. Every driver (go-edit.go, edit-tail.rs, edit-session.ts)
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

export type Session = { name: string; grammar: string; input: string; kind: 'doc' | 'total'; typed: string; rounds: number; open: number;
  // Where it types, for a grammar whose two strings fit no common place: right after the first match past the middle.
  after?: RegExp };
export const SESSIONS: Session[] = [
  { name: 'ts-strict', grammar: 'typescript', input: 'typescript.ts', kind: 'doc', typed: 'helloWorldFoo', rounds: 10, open: 6 },
  { name: 'ts-broken', grammar: 'typescript', input: 'typescript.ts', kind: 'total', typed: ' if (ok) { foo(a.b); }', rounds: 1, open: 11 },
  // (each `/` after `}` is read again as a division inside brackets: how much of the text a keystroke lexes, and how often)
  { name: 'ts-slash', grammar: 'typescript', input: 'typescript.ts', kind: 'total', typed: ' y = (({} / 1) / 2);', rounds: 1, open: 12 },
  // (a token that is open on almost every keystroke: the total lexer's error, not only the parser's)
  { name: 'ts-string', grammar: 'typescript', input: 'typescript.ts', kind: 'total', typed: ' x = "abcdefgh";', rounds: 1, open: 8 },
  { name: 'ts-comment', grammar: 'typescript', input: 'typescript.ts', kind: 'total', typed: ' /* abcdefgh */', rounds: 1, open: 8 },
  { name: 'ts-template', grammar: 'typescript', input: 'typescript.ts', kind: 'total', typed: ' x = `abcdefgh`;', rounds: 1, open: 8 },
  { name: 'html-strict', grammar: 'html', input: 'html-text.html', kind: 'doc', typed: 'hello world', rounds: 16, open: 5 },
  { name: 'html-broken', grammar: 'html', input: 'html-text.html', kind: 'total', typed: '<p>hi</p>', rounds: 1, open: 7 },
  // A raw element: while it has no close tag the rest of the page is its body, and from `</` on the close tag is cut (lex-family.ts cutFns).
  { name: 'html-raw', grammar: 'html', input: 'html-text.html', kind: 'total', typed: '<textarea>ab</textarea>', rounds: 1, open: 18 },
  // A tag, an attribute, a text that begins with `(` and a close tag typed into an element's text. The strict document refuses the text
  // while the tag is unfinished. Its total twin is not counted: a keystroke in that broken text costs about 50 parses of the file, past the
  // job's time limit in all three targets (run 51203932401). It belongs here as soon as recovery from an unclosed tag is cheaper:
  // { name: 'tsx-broken', grammar: 'typescriptreact', input: 'jsx-corpus.tsx', kind: 'total', typed: '<i a="b">(c) d</i>', rounds: 1, open: 10, after: /<h1>Just/g },
  { name: 'tsx-strict', grammar: 'typescriptreact', input: 'jsx-corpus.tsx', kind: 'doc', typed: '<i a="b">(c)</i> d', rounds: 1, open: 16, after: /<h1>Just/g },
  { name: 'yaml-strict', grammar: 'yaml', input: 'services.yaml', kind: 'doc', typed: 'hello world', rounds: 10, open: 5, after: /value: fast/g },
  { name: 'yaml-broken', grammar: 'yaml', input: 'services.yaml', kind: 'total', typed: ', {a: b}', rounds: 1, open: 5, after: /ports: \[80, \d+/g },
];

// Where a session types: past the middle of the text, at a place both strings fit. Code: right after
// the `;` that ends a statement line (an identifier there is an expression statement of its own).
// Markup: inside a word of element text (not in a raw-text element), after its first character. YAML: at the end of a plain
// scalar (strict), at the end of a flow sequence's last item (broken: an unclosed flow, then an entry on the same line).
export function editOffset(text: string, grammar: string, after?: RegExp): number {
  if (after) {
    after.lastIndex = text.length >> 1;
    const m = after.exec(text);
    if (!m) throw new Error(`no ${after} past the middle of a ${grammar} text`);
    return m.index + m[0].length;
  }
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
    const at16 = editOffset(text, s.grammar, s.after);
    const at8 = Buffer.byteLength(text.slice(0, at16));
    if (!(s.open > 0 && s.open < s.typed.length)) throw new Error(`${s.name}: open is a count of typed characters inside the session`);
    if (/[^\x20-\x7e]/.test(s.typed) || s.typed.includes('\t')) throw new Error('a typed string is printable ASCII: one unit per character in every target');
    lines.push([s.name, s.grammar, s.input, s.kind, at8, at16, s.rounds, s.open, s.typed].join('\t'));
    console.log(`${s.name}: ${s.input} at ${at8} (${JSON.stringify(text.slice(at16 - 15, at16))} | ${JSON.stringify(text.slice(at16, at16 + 15))}), ${s.kind}, ${2 * s.typed.length * s.rounds} keystrokes, open on ${JSON.stringify(s.typed.slice(0, s.open))}`);
  }
  writeFileSync(out, lines.join('\n') + '\n');
}
