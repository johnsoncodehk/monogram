// The state of an emitted TypeScript parser that outlives a call, and `_fresh()`, which gives all of it its first value.
//
// The parse state of an emitted module is its top-level variables. A parse that ends normally leaves them as the next one
// expects them; one that ends by an exception (a caller's builder that throws, a stack that ran out) leaves them anywhere:
// a context word set, a token list half read. So the one door of every parse (`_door`, target-ts.ts) calls `_fresh()` when an
// exception passes it.
//
// The list is not written by hand: it is every `let` and `var` the finished module declares, with the value it is declared
// with, and every `const` container it writes to. A new variable is on it by being declared. What is NOT given its first
// value is named in KEPT with the reason; a `const` that is written to and can neither be emptied nor is kept fails the emission.

import { declared, split, stripLead } from './js-unreferenced.ts';

const KEPT: { name: RegExp; why: string }[] = [
  { name: /_r\d+$/, why: 'a function\'s second and later results: its caller reads them before anything else runs' },
  { name: /^LX_/, why: 'a sticky pattern: its lastIndex is set before every match' },
  { name: /^_tab_/, why: 'a table unpacked once from the module\'s text, the same for every parse' },
  { name: /^_built$/, why: 'the observer a caller set (observeBuilt), theirs until they take it away' },
  { name: /^_?ck[A-Z]/, why: 'the state of check(), which calls nothing of a caller\'s and sets and empties it itself' },
];
const kept = (name: string): boolean => KEPT.some((k) => k.name.test(name));

/** The variables a `let` / `var` statement declares, with the text of each first value (undefined: none). */
export function declarators(statement: string): { name: string; init: string | undefined }[] {
  const s = stripLead(statement).replace(/^(?:let|var)\s+/, ''), out: { name: string; init: string | undefined }[] = [];
  let i = 0;
  for (;;) {
    const name = /^\s*([A-Za-z_$][\w$]*)/.exec(s.slice(i));
    if (name === null) throw new Error(`module state: no variable name in ${JSON.stringify(s.slice(i, i + 60))}`);
    i += name[0].length;
    let from = -1, depth = 0;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (c === '\'' || c === '"' || c === '`') { for (i++; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++; }
      else if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      // (type arguments stand right behind a name, `Map<string, number>`; a comparison or a shift has blanks round it)
      else if (c === '<' && /[\w$]/.test(s[i - 1]!)) depth++;
      else if (c === '>' && depth > 0 && s[i - 1] !== '=' && s[i - 1] !== ' ') depth--;
      else if (depth > 0) continue;
      else if (c === '=' && from < 0 && s[i + 1] !== '>') from = i + 1;
      else if (c === ',' || c === ';') break;
    }
    if (i >= s.length) throw new Error(`module state: the declaration of ${name[1]!} does not end`);
    out.push({ name: name[1]!, init: from < 0 ? undefined : s.slice(from, i).trim() });
    if (s[i++] === ';') return out;
  }
}

/** The module `src` with `_fresh()` behind it. */
export function withFresh(src: string): string {
  const byValue = new Map<string, string[]>(), rest: string[] = [], pieces = split(src);
  for (const { text } of pieces) {
    const code = stripLead(text);
    if (/^(?:let|var)\s/.test(code)) {
      // (a statement of several declarations on one line is several pieces)
      const ds = declarators(text), names = declared(text).names;
      if (ds.map((d) => d.name).join() !== names.join()) throw new Error(`module state: ${names.join(', ')} read as ${ds.map((d) => d.name).join(', ')}`);
      for (const { name, init = 'undefined' } of ds) {
        if (kept(name)) continue;
        if (/^(?:-?\w+|'')$/.test(init) && (/^-?\d/.test(init) || ['true', 'false', 'null', 'undefined', '\'\''].includes(init))) byValue.set(init, [...(byValue.get(init) ?? []), name]);
        else rest.push(`${name} = ${init};`);
      }
      continue;
    }
    const c = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)[^=]*(?:=>[^=]*)*=\s*([^\n]*)/.exec(code);
    if (c === null || kept(c[1]!) || !writes(src, c[1]!)) continue;
    const name = c[1]!, init = c[2]!;
    if (/^\[\];/.test(init)) rest.push(`${name}.length = 0;`);
    else if (/^new (?:Map|Set)\b[^(]*\(\);/.test(init)) rest.push(`${name}.clear();`);
    else if (/^new \w+Array\(\d+\);/.test(init)) rest.push(`${name}.fill(0);`);
    else throw new Error(`module state: the const ${name} is written to, and nothing says how a parse that threw gives it back: declare it with let, or name it in ts-state.ts KEPT with the reason`);
  }
  // (by value in a fixed order: with total parsing the module has more variables, and those of the default emission stay in their order)
  const groups = [...byValue].sort(([a], [b]) => (a < b ? -1 : 1));
  return `${src}
// Every variable as it was at first (_door).
function _fresh(): void {
  ${[...groups.map(([v, names]) => `${names.join(' = ')} = ${v};`), ...rest].join(' ')}
}
`;
}

// Whether the module writes to the container `name` (an element, a property, or a method that changes it).
function writes(src: string, name: string): boolean {
  const n = name.replace(/\$/g, '\\$'), at = `(?<![\\w$.])${n}`;
  return new RegExp(`${at}(?:!?\\[[^\\]\\n]*\\])+!?\\s*(?:=(?![=>])|[-+*|&^]=|\\+\\+|--)`).test(src)
    || new RegExp(`${at}\\.(?:push|pop|shift|unshift|splice|fill|set|sort|reverse|copyWithin|add|delete|clear)\\(`).test(src)
    || new RegExp(`${at}\\.\\w+\\s*(?:=(?![=>])|[-+*|&^]=|\\+\\+|--)`).test(src);
}
