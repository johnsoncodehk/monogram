// node time.ts <ts.mts> <mode> <file>: one emitted TS-target parser timed in a
// fresh process (no JIT state carried between measurements), as go-main.go times the Go target:
// 3 warm-up parses, then parses until at least 1 s and 5 parses; prints "<ms per parse> <parses>".
// Modes: parse = parse(src); parseWith = parseWith(src, cstBuilder); check-ts = one parse, prints
// ACCEPT or REJECT. edit (a markup grammar's input) = the incremental document (createDoc): one
// character typed into a text run and deleted again, ms per edit (the text run: the first Text token
// at or after the middle of the file that starts with three word characters after blanks; the
// character goes after the first of them: go-main.go's rule too). edit-counts = that edit once,
// validated: prints its tokens, tokens relexed, nodes reused, and whether tokens and tree equal a
// fresh document's.
import { readFileSync } from 'node:fs';
const [mod, mode, file] = process.argv.slice(2);
const m = await import(mod!);
const src = readFileSync(file!, 'utf8');
let sink: unknown;
const editDoc = (validate: boolean) => {
  const t = (m.tokenize(src) as { kind: string; text: string; off: number }[]).find((t) => t.off >= src.length / 2 && t.kind === 'Text' && /^[ \t\r\n]*\w\w\w/.test(t.text));
  if (!t) throw new Error('edit: no Text token that starts with three word characters at or after the middle of ' + file);
  const p = t.off + t.text.search(/\w/) + 1;
  const d = m.createDoc(src, { validate });
  return { d, ins: [{ start: p, end: p, text: 'x' }], del: [{ start: p, end: p + 1, text: '' }] };
};
if (mode === 'edit-counts') {
  const { d, ins } = editDoc(true);
  d.edit(ins);
  const a = d.align();
  console.log(`tokens=${a.newN} relexed=${a.relexed} reused=${a.reused} streamEq=${a.streamEq} treeEq=${a.treeEq}`);
  process.exit(0);
}
const ed = mode === 'edit' ? editDoc(false) : null;
const once = (): boolean => {
  let r: unknown;
  if (ed) { ed.d.edit(ed.ins); r = ed.d.root(); ed.d.edit(ed.del); }
  else if (mode === 'parse' || mode === 'check-ts') r = m.parse(src);
  else if (mode === 'parseWith') r = m.parseWith(src, m.cstBuilder);
  else throw new Error('unknown mode ' + mode);
  sink = r;
  return r !== null && r !== undefined;
};
if (mode!.startsWith('check')) {
  let ok = false;
  try { ok = once(); } catch { ok = false; }
  console.log(ok ? 'ACCEPT' : 'REJECT');
} else {
  for (let i = 0; i < 3; i++) once();
  let n = 0;
  const t0 = performance.now();
  for (;;) {
    once();
    n++;
    if (n >= 5 && performance.now() - t0 >= 1000) break;
  }
  // an edit round is two edits (the character typed, then deleted)
  console.log(`${((performance.now() - t0) / n / (ed ? 2 : 1)).toFixed(3)} ${n}`);
}
void sink;
