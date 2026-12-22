// The derived tree-sitter grammar of gitconfig.ts, built from tree-sitter/gitconfig, against the parser on the rows of
// test/gitconfig-cases.ts: every accepted text parses without an ERROR or MISSING node, and of the refused ones exactly
// LOOSE are accepted, where tree-sitter has no form for what the grammar says (a token next to the one before it, what a
// name must be followed by, git's own white space, that a lone `\` ends the file).
//   cd tree-sitter/gitconfig && npx tree-sitter generate && npx tree-sitter build --wasm . ; node test/gitconfig-tree-sitter.ts
import { existsSync } from 'node:fs';
import { Language, Parser } from 'web-tree-sitter';
import { GITCONFIG_ACCEPTED, GITCONFIG_REJECTED } from './gitconfig-cases.ts';

const LOOSE: string[] = [
  '[ a]c=1', '[a ]c=1', '[a"x"]c=1', '["x"]c=1', '[a "x" ]c=1', '[a\n"x"]c=1', 'x[a]\nb=1',
  '[a]\nb # x', '[a]\nb c', '[a]\n\x0bb=1',
  '[a]\nb = x\\q', '[a]\nb = C:\\dir', '[a]\nb = x\\ y',
];
const WASM = 'tree-sitter/gitconfig/tree-sitter-gitconfig.wasm';
if (!existsSync(WASM)) { console.error(`${WASM} is not built (see the head of this file)`); process.exit(1); }
await Parser.init();
const parser = new Parser(); parser.setLanguage(await Language.load(WASM));
const accepts = (text: string) => !parser.parse(text)!.rootNode.hasError;
const bad = [
  ...GITCONFIG_ACCEPTED.filter(([t]) => !accepts(t)).map(([t, why]) => `refused: ${JSON.stringify(t)} (${why})`),
  ...GITCONFIG_REJECTED.filter(([t]) => accepts(t) !== LOOSE.includes(t)).map(([t, why]) => `${accepts(t) ? 'accepted' : 'no longer accepted'}: ${JSON.stringify(t)} (${why})`),
];
for (const b of bad) console.log(`  ${b}`);
if (bad.length) process.exit(1);
console.log(`gitconfig tree-sitter: ${GITCONFIG_ACCEPTED.length} accepted, ${GITCONFIG_REJECTED.length - LOOSE.length} of ${GITCONFIG_REJECTED.length} refused, ok`);
