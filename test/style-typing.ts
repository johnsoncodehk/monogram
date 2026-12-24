// style-typing.ts — code while it is being typed: an unfinished line is put into a file, and the lines BELOW it,
// which nobody touched, are compared with how the same grammar drew them before. What a TextMate grammar gets
// wrong there is a region the unfinished line opens and the next lines cannot close.
// Three edits: a line keeps only its beginning (cut at a token), a fragment stands on a new line above one, and a line's
// own beginning stands on a new line above it (the next `<Field id=…` typed above a `<Field …/>`, counted apart: `begun`).
// Some change is right (a `/*` or a backtick does take the lines below), so the number means something only beside
// another grammar's, or its own of before.
import type { StateStack } from 'vscode-textmate';
import type { CodeFile, Lang } from './real-code.ts';

const JS = ['const a = "abc', "foo('abc", 'foo(', 'foo(a, ', 'const a = [', 'const a = {', 'if (a', 'if (a < b', 'for (const a of', 'const a = b /', 'const a = /ab', 'const f = (', 'const f = (a, b) =>', 'function foo(', 'class A extends', 'import {', 'import { a } from', 'export', 'a ?', 'a ? b :', 'case', 'async', 'return', 'foo(`a${', 'x = a <', 'const', 'const {', '@dec', 'throw', 'new', 'await', 'typeof', 'a.', 'a?.'];
const TYPES = ['const a: ', 'const a: Array<', 'const a: Map<string,', 'foo<', 'foo<Bar', 'foo<Bar,', 'foo<Bar>', 'type A =', 'type A<', 'type A<T', 'type A = {', 'type A = B |', 'type A = B extends C ?', 'type A = {[K in', 'interface A', 'interface A {', 'function f<T', 'function f(a: ', 'const a = b as', 'const a = <', 'abstract', 'public', 'enum A', 'declare', 'let a = b as Array<', 'const f = <T', 'const f = async <T', 'namespace', 'let a: {', 'let a: (', 'let a: typeof', 'let a: keyof', 'new Map<'];
const ELEMENTS = ['<', '<div', '<div ', '<div className', '<div className=', '<div className="a', '<div className={', '<div>', '</', '</div', '<Foo.', '<Foo bar={a', '{', '{a', '{a &&', '{a && <b>', '{/* a', '<>'];
const FRAGMENTS: Record<Lang, string[]> = {
  ts: [...JS, ...TYPES], tsx: [...JS, ...TYPES, ...ELEMENTS], js: JS, jsx: [...JS, ...ELEMENTS],
  html: ['<', '<div', '<div ', '<div class', '<div class=', '<div class="a', "<div class='a", '<div class="a"', '</', '</div', '<!-- a', '<!', '<script', '<script>', '<style', '<style>', '<div onclick="', '<div style="', '&', '&amp', '<a href=http://'],
  yaml: ['a', 'a:', 'a: "b', "a: 'b", 'a: [', 'a: {', 'a: [b,', 'a: |', 'a: >', '- ', '- a: ', '? a', '&a', '*', 'a: *', 'a: &b', '!!', 'a: !!str', '#', 'a: {b: c', '"a', "'a", '%', 'a: - '],
};
/** More than this many untouched lines drawn otherwise: the edit is counted. */
const FEW = 3;

/** How one line is drawn from a state, as text to compare, and the state after it. */
export type DrawLine = (line: string, state: StateStack) => [string, StateStack];
/** `kinds`: per fragment, and for the two edits that take a file's own line, the edits and the lines below them drawn otherwise. */
export interface Typed { edits: number; lines: number; spread: number; toEnd: number; begun: { edits: number; lines: number; spread: number }; kinds: Map<string, { edits: number; lines: number }>; groups: Map<string, { n: number; files: Set<string>; example: string }> }

/** `perFile` edits in every file: how many lines below are drawn otherwise in all, after how many edits more than FEW are, and after how many the change reaches the file's end. */
export function typing(lang: Lang, files: CodeFile[], perFile: number, initial: StateStack, draw: DrawLine): Typed {
  const out: Typed = { edits: 0, lines: 0, spread: 0, toEnd: 0, begun: { edits: 0, lines: 0, spread: 0 }, kinds: new Map(), groups: new Map() }, fragments = FRAGMENTS[lang];
  let turn = 0;
  for (const { name, text } of files) {
    const lines = text.split(/\r?\n/), states: StateStack[] = [initial], drawn: string[] = [];
    // three blank or closing lines at the end show nothing: an edit needs lines below it
    if (lines.length < 12) continue;
    for (const l of lines) { const [d, s] = draw(l, states[states.length - 1]!); drawn.push(d); states.push(s); }
    /** The lines from `from` on drawn otherwise after `typed` stood at line `at`, and the line from which on nothing is. */
    const below = (typed: string, at: number, from: number): [changed: number, stop: number] => {
      let state = draw(typed, states[at]!)[1], changed = 0, i = from;
      for (; i < lines.length && !state.equals(states[i]!); i++) {
        const [d, s] = draw(lines[i]!, state);
        if (d !== drawn[i]) changed++;
        state = s;
      }
      return [changed, i];
    };
    const count = (kind: string, changed: number): void => { let n = out.kinds.get(kind); if (!n) out.kinds.set(kind, (n = { edits: 0, lines: 0 })); n.edits++; n.lines += changed; };
    for (let k = 0; k < perFile; k++) {
      // spread evenly over the file, never twice the same place and fragment in the next one
      const at = Math.floor(((k + 0.5 + (turn % 7) / 14) * (lines.length - 8)) / perFile), line = lines[at]!;
      const cuts = [...line.matchAll(/[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$]/g)].slice(1);
      const cut = k % 3 === 2 && cuts.length > 0, fragment = fragments[turn++ % fragments.length]!;
      const typed = cut ? line.slice(0, cuts[turn % cuts.length]!.index) : line.match(/^\s*/)![0] + fragment;
      const [changed, i] = below(typed, at, cut ? at + 1 : at), key = cut ? 'a line cut short' : `«${fragment}»`;
      if (k % 3 === 0 && cuts.length) {
        const n = below(line.slice(0, cuts[(turn * 5) % cuts.length]!.index), at, at)[0];
        out.begun.edits++; out.begun.lines += n; if (n > FEW) out.begun.spread++;
        count('a line begun above itself', n);
      }
      out.edits++; out.lines += changed; count(key, changed);
      if (changed <= FEW) continue;
      out.spread++;
      if (i === lines.length) out.toEnd++;
      let g = out.groups.get(key);
      if (!g) out.groups.set(key, (g = { n: 0, files: new Set(), example: `${name}:${at + 1}: «${typed.trim().slice(-60)}» [${changed} lines below drawn otherwise]` }));
      g.n++; g.files.add(name);
    }
  }
  return out;
}

/** The kinds of edit after which `ours` changes more lines below than `theirs`: by more than half a line an edit, over 20 edits at least. */
export const behind = (ours: Typed, theirs: Typed): { kind: string; edits: number; ours: number; theirs: number }[] =>
  [...ours.kinds].map(([kind, n]) => ({ kind, edits: n.edits, ours: n.lines / n.edits, theirs: (theirs.kinds.get(kind)?.lines ?? 0) / n.edits }))
    .filter((k) => k.edits >= 20 && k.ours > k.theirs + 0.5).sort((a, b) => b.ours - b.theirs - (a.ours - a.theirs));
