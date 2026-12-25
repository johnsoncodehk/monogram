// object-names.ts — a grammar may name anything `constructor`, `toString` or `__proto__`: a keyword, a token, a rule.
// Every JavaScript object answers to these names, so a table written as an object literal and asked for one gives a function
// where it holds nothing (`BRACKETS['constructor']` is true). One small language is written twice, once with such names and once
// with invented ones of the same length and order; every highlighter's output must be the same but for the names.
//   node test/object-names.ts
import { invented, language, NAMES } from './fixtures/objectnames.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { generateContributes, generateTmLanguage } from '../src/editor/gen-textmate.ts';
import { generateMonarch } from '../src/editor/gen-monarch.ts';
import { generateTreeSitter } from '../src/editor/gen-tree-sitter.ts';
import { generateLanguageConfig } from '../src/editor/gen-vscode-config.ts';

const OUTPUTS: Record<string, (g: Grammar) => unknown> = { TextMate: generateTmLanguage, Monarch: generateMonarch, 'the VS Code configuration': generateLanguageConfig, 'tree-sitter': (g) => generateTreeSitter(g), 'the extension manifest': generateContributes };
/** The invented names of a text as the real ones, in every spelling a generator gives a name: as written, with a capital, in small letters, and
 *  `to_string` in tree-sitter. The key of a TextMate rule that no role names ends in four letters made of the rule's text, so they follow the
 *  words: each such ending is numbered by where it comes first. */
const SPELLINGS: ((n: string) => string)[] = [(n) => n, (n) => n[0]!.toUpperCase() + n.slice(1), (n) => n.toLowerCase(), (n) => n.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
const back = (text: string): string => {
  const endings = new Map<string, string>(), named = NAMES.reduce((t, n) => SPELLINGS.reduce((u, spell) => u.replaceAll(spell(invented(n)), spell(n)), t), text);
  return named.replace(/(?<=[a-z]-)[a-z]{4}(?=")/g, (e) => { if (!endings.has(e)) endings.set(e, `<${endings.size + 1}>`); return endings.get(e)!; });
};
const run = (make: (g: Grammar) => unknown, g: () => Grammar): string[] => { try { return back(JSON.stringify(make(g()), null, 1)).split(/\n|\\n/); } catch (e) { return [`throws ${back((e as Error).message)}`]; } };
let passed = 0, failed = 0;
for (const kind of ['keywords', 'tokens', 'rules'] as const) for (const [what, make] of Object.entries(OUTPUTS)) {
  const real = run(make, () => language((n) => n, kind)), other = run(make, () => language(invented, kind)), first = real.findIndex((l, i) => l !== other[i]), at = first < 0 ? Math.min(real.length, other.length) - 1 : first;
  if (first < 0 && real.length === other.length && !real[0]!.startsWith('throws')) { passed++; continue; }
  failed++;
  console.log(`✗ ${what}, ${kind} called constructor, toString, … (line ${at + 1} of ${real.length} and ${other.length})\n    with these names: ${(real[at] ?? 'the end').trim().slice(0, 300)}\n    with others:      ${(other[at] ?? 'the end').trim().slice(0, 300)}`);
}
console.log(`\nobject names: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
