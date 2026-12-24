// Where a recovering parser's parse reads the source text, beside its tokens' kinds, literals, line breaks and places.
//
// A total document keeps a broken text's tree over an edit inside one token (relex-family.ts relexHeld), which is right only while the parse would
// read the same. So every function that reads the text is named here with what keeps an edit from changing its answer unseen. test/text-reads.ts
// emits the parsers and fails on a read by a function that is not here, and on another number of reads in one that is (reads: how often it names the
// text in TypeScript, Go and Rust, the highest over the gate's grammars): look at the new read, make the reason true for it, then change the row.
// Its limit: one more read in a grammar whose count stays at or below that highest one is not seen, nor is a read in a grammar the gate does not emit.
export const TEXT_READS: Record<string, readonly [reads: string, why: string]> = {
  // relexHeld refuses the token
  tplCooked: ['0 0 0', 'a template piece with a backslash, before or after the edit'], tplEsc: ['1 0 1', 'as tplCooked'], enTplEsc: ['0 2 0', 'as tplCooked'],
  mkText: ['2 4 1', 'a name in a tag'], mkSame: ['1 2 1', 'a name in a tag'], mkMore: ['1 2 1', 'a name in a tag'], mkOptional: ['1 2 1', 'a name in a tag'], enMkIs: ['1 2 1', 'a name in a tag'],
  enPeekLines: ['1 2 1', 'a line feed typed or deleted inside a token, in a grammar with elements'],
  headLeafText: ['1 2 2', 'a token whose text becomes a literal, or stops being one'], opLid: ['1 0 0', 'the same; and a token of several characters of an operator is not edited inside'],
  // the document keeps no tree after a parse that asked (`stay`)
  lgSig: ['1 1 1', 'sigAsk'], slashTok: ['0 1 1', 'whether a token is a slash, read only where a form is demanded (lgPush) or lgSig asked'], slashFrom: ['1 0 0', 'slashTok, in the loop'],
  rxNone: ['1 1 1', 'a demand: lgPush drops the row table, and without one no tree is kept'], relexWin: ['3 1 0', 'as rxNone'], winLex: ['0 2 1', 'as rxNone'], kpLex: ['1 1 2', 'as rxNone'], kpOld: ['1 1 2', 'as rxNone'],
};
// Reads by the lexer (a text's tokens and errors, which the edit's relex compares) and by the writer of a message (written again after the edit).
export const OTHER_CALLS = ['lexAll', 'lexT', 'lexTot', 'lexInto', 'lexIntoAll', 'lexIntoTAll', 'lexElVoid', 'scanMetaToks', 'mendToks', 'lexError', 'rejectAt'];

/** The reads of the text in an emitted module by functions that are not in TEXT_READS, each with its line, and how often each function in it names the text. */
export function textReads(code: string, target: 'ts' | 'go' | 'rust'): { unknown: string[]; reads: Map<string, number> } {
  const name = (s: string): string => { const c = s.replace(/^_+/, '').replace(/_+(\w)/g, (_, x: string) => x.toUpperCase()); return TEXT_READS[c] === undefined ? c.replace(/W$/, '') : c; };
  const decl = { ts: /^\s*(?:export )?function\*? ([\w$]+)/, go: /^func (?:\([^)]*\) )?(\w+)/, rust: /^\s*(?:pub(?:\([a-z]+\))? )?fn (\w+)/ }[target];
  const src = { ts: '_src', go: '\\b(?:\\w+\\.)+(?:src|tx)', rust: '\\b(?:\\w+\\.)+src' }[target];
  // (set, lent to the lexer or to a function of the table, or measured: no read of its own)
  const calls = [...Object.keys(TEXT_READS), ...OTHER_CALLS].flatMap((c) => [c, c.replace(/[A-Z]/g, (x) => '_' + x.toLowerCase())]).join('|');
  const none = new RegExp(`${src}(?:, [\\w.]+)* = |let ${src}\\b|${src}(?:\\.length|\\.len\\(\\))|len\\(${src}\\)|(?<![\\w])_?(?:${calls})\\(&?${src}\\b`, 'g');
  const unknown: string[] = [], reads = new Map<string, number>(), named = new RegExp(src + (target === 'ts' ? '\\b' : '\\b(?!:)'), 'g');
  let f = '', known = '';
  for (const raw of code.split('\n')) {
    const l = raw.replace(/\/\/.*|^\s*\/\*\*.*/, ''), d = decl.exec(raw)?.[1];
    // (a function's direct and building forms, headLeafText and headLeafTextW, are one row: the higher count)
    if (d !== undefined) { f = d; known = TEXT_READS[name(f)] === undefined ? '' : f; }
    if (known !== '') reads.set(known, (reads.get(known) ?? 0) + (l.match(named)?.length ?? 0));
    else if (l.replace(none, '').search(named) >= 0) unknown.push(`${f}: ${l.trim().slice(0, 160)}`);
  }
  const rows = new Map<string, number>();
  for (const [k, n] of reads) rows.set(name(k), Math.max(n, rows.get(name(k)) ?? 0));
  return { unknown, reads: rows };
}
