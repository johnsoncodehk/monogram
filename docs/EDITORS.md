# Using the highlighters in an editor or a web page

You get a TextMate grammar and a VS Code language configuration for TypeScript, JavaScript,
JSX, TSX, HTML and YAML, and the same for a grammar file of your own. **None of them is
recommended for daily use yet**; how each compares with the official grammar is in the table
under [Conformance](RESULTS.md#conformance).

Generating needs Node 24+ and a clone of this repository (no `npm install`).

## In VS Code, in place of the built-in grammar

```bash
git clone https://github.com/johnsoncodehk/monogram && cd monogram
node src/cli.ts typescript.ts typescriptreact.ts javascript.ts javascriptreact.ts html.ts xml.ts yaml.ts gitconfig.ts \
  --vscode ~/.vscode/extensions/monogram-syntax
```

Restart VS Code. Name only the grammar files you want to replace; the folder's name is the
extension's name. On Windows the extensions folder is `%USERPROFILE%\.vscode\extensions`. If
the extension does not show up in the Extensions view, package it and install the package
instead:

```bash
node src/cli.ts typescript.ts --vscode /tmp/monogram-syntax     # any folder of its own
cd /tmp/monogram-syntax && npx @vscode/vsce package             # asks about the missing LICENSE and repository
code --install-extension monogram-syntax-0.0.1.vsix
```

*Developer: Inspect Editor Tokens and Scopes* shows which grammar colours a file. To go back,
uninstall the extension or delete its folder.

The folder's files are checked on every CI run; loading it in a real VS Code has not been
tested. What to expect:

- A built-in language is replaced by **scope name** (`source.ts`, `source.tsx`, `source.js`,
  `source.js.jsx`, `text.html.basic`, `text.xml`, `source.yaml`): VS Code uses an installed extension's
  grammar over its own for the same scope. So it also applies wherever that scope is embedded
  (code fences in Markdown, `<script>` in HTML), and replacing `source.yaml` affects every
  language that uses it.
- `gitconfig.ts` replaces no scope: VS Code opens git's files as *Properties*, with its ini grammar.
  The extension adds a language *Git Config* for `.gitconfig`, `.gitmodules` and `.git/config`; if a file
  still opens as Properties, choose *Git Config* once in the language picker.
- With semantic highlighting on, a language service paints over the grammar. Set
  `"editor.semanticHighlighting.enabled": false` to see the grammar alone.
- The extension also brings a language configuration (comments, brackets, words, indentation,
  Enter rules), generated from the grammar. It replaces VS Code's own key by key; what it does not
  name (YAML's indentation rules, for one) stays VS Code's. To keep all of VS Code's, delete
  `contributes.languages` from the folder's `package.json`.

## With Shiki or any vscode-textmate host

```bash
npm install github:johnsoncodehk/monogram
```

The installed package gives you the grammar files: `monogram/grammars/<name>.tmLanguage.json` and the language
configurations. Its code (the combinators, the generators, the parsers, `defineShape`) is TypeScript: bundlers, bun and tsx run
it from the installed package, Node alone does not (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). With Node, depend on a clone
of this repository ([how](PARSER.md#getting-it)).

The grammars are `monogram/grammars/<name>.tmLanguage.json` (or copy the files of the same
name from the root of this repository). With [Shiki](https://shiki.style):

```js
import { createHighlighter } from 'shiki';
import typescript from 'monogram/grammars/typescript.tmLanguage.json' with { type: 'json' };

const highlighter = await createHighlighter({ themes: ['dark-plus'], langs: [typescript] });
const html = highlighter.codeToHtml('const x: Array<number> = []', { lang: 'typescript', theme: 'dark-plus' });
```

With `vscode-textmate`:

```js
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import textmate from 'vscode-textmate';
import oniguruma from 'vscode-oniguruma';
import typescript from 'monogram/grammars/typescript.tmLanguage.json' with { type: 'json' };

const require = createRequire(import.meta.url);
await oniguruma.loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')));
const registry = new textmate.Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
    createOnigString: (text) => new oniguruma.OnigString(text),
  }),
  loadGrammar: async (scopeName) => (scopeName === 'source.ts' ? typescript : null),
});
const grammar = await registry.loadGrammar('source.ts');
const { tokens } = grammar.tokenizeLine('const x: Array<number> = []', textmate.INITIAL);
```

The HTML grammar includes `source.js` and `source.css`: give the host grammars for both
(in Shiki, `langs: ['javascript', 'css', html]`). Shiki's default Oniguruma engine is what has
been tried here; its JavaScript regex engine only on a one-line smoke input.

## From your own grammar file

Declare the file extensions VS Code should use for it, in `defineGrammar`:

```ts
  manifest: { extensions: ['.mini'] },
```

```bash
node src/cli.ts mini.ts --vscode ~/.vscode/extensions/mini-syntax   # a VS Code extension
node src/cli.ts mini.ts                                             # or only the files, next to mini.ts
```

`mini.ts` is the grammar of [Quick start](../README.md#a-language-of-your-own). The grammar file stands in a clone and imports the
combinators from it (`./src/api.ts`). `--publisher <id>` sets
the manifest's `publisher` (default `local`). Other `manifest` fields VS Code reads:
[`ContributesManifest`](../src/grammar/types.ts).
