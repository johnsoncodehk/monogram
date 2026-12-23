// The pinned real code the TextMate grammars are measured on (test/style-grade.ts), the official
// grammars they are measured beside and the themes that decide what a token looks like. All of it is
// DATA fetched to CACHE: nothing fetched is ever run.
//   node test/real-code.ts --fetch           everything (the readme-bench workflow; about 1 GB)
//   node test/real-code.ts --fetch=sample    the themes, the grammars HTML embeds and the gate's small sample (about 5 MB); CI's
//                                            gates job and test/check.ts do it once before the gates start
//   node test/real-code.ts --fetch --unseen  the second corpus (below), then `node test/style-grade.ts <ts|tsx|js|jsx> --unseen`
// Every source is pinned by package version or commit, so the same revision of this repository always
// measures the same files. Moving a pin moves the README's numbers: do it on its own.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE = '/tmp/monogram-real-code';
export type Lang = 'ts' | 'tsx' | 'js' | 'jsx' | 'html' | 'yaml';

/** The VS Code release whose bundled grammars are the official side. */
const VSCODE = '1.151.1';
const OFFICIAL: Record<string, string> = {
  'TypeScript': 'typescript-basics', 'TypeScriptReact': 'typescript-basics', 'JavaScript': 'javascript', 'JavaScriptReact': 'javascript',
  'html': 'html', 'xml': 'xml', 'ini': 'ini', 'css': 'css', 'yaml': 'yaml', 'yaml-1.0': 'yaml', 'yaml-1.1': 'yaml', 'yaml-1.2': 'yaml', 'yaml-1.3': 'yaml', 'yaml-embedded': 'yaml',
};
export const officialPath = (name: string): string => `${CACHE}/official-${VSCODE}/${name}.tmLanguage.json`;
/** The npm package `tm-themes`: VS Code's own themes and the popular ones, as VS Code loads them. */
const TM_THEMES = '1.12.13';
export const themePath = (name: string): string => `${CACHE}/themes-${TM_THEMES}/package/themes/${name}.json`;

const NPM: Record<string, string> = {
  'zod': '4.6.7', 'rxjs': '7.8.2', 'mobx': '7.1.8', '@tanstack/query-core': '5.108.9', 'type-fest': '6.0.3',
  '@types/node': '26.6.12', '@types/react': '19.3.4', 'viem': '2.58.15', 'drizzle-orm': '0.45.4', 'three': '0.188.0',
  'express': '5.3.0', 'lodash-es': '4.18.1', 'svelte': '5.63.0', 'eslint-plugin-react': '7.37.5', 'semantic-ui-react': '2.1.5',
};
/** repository, commit, and the files taken (sparse-checkout patterns). */
const GIT: Record<string, [repo: string, commit: string, patterns: string[]]> = {
  shadcn: ['shadcn-ui/ui', 'b37b8de86abf8da35698ac8a0249118959330ed6', ['*.tsx', '*.ts']],
  excalidraw: ['excalidraw/excalidraw', '9743fa54f920249a594305c9306e8204b6dbeaf7', ['*.tsx', '*.ts']],
  spectrum: ['adobe/react-spectrum', '881262e6fd6c425207965b4f2d5d30388049db94', ['packages/**/*.tsx', 'packages/**/*.ts']],
  mui: ['mui/material-ui', 'b38a4ad20d69ca9ab4a9f9e8630eb5fbe33000f8', ['docs/data/**/*.js', 'docs/data/**/*.tsx']],
  next: ['vercel/next.js', '40c3657a2d2dd64ab172f9f18701205d61f07220', ['examples/**/*.js', 'examples/**/*.jsx', 'examples/**/*.tsx', 'examples/**/*.ts']],
  gatsby: ['gatsbyjs/gatsby', '94a10a9a3e23fd42601f7ee39ccf06653af0628a', ['examples/**/*.js', 'examples/**/*.jsx']],
  vscode: ['microsoft/vscode', '1c91914aed890a383db08033967cda600038c34a', ['src/vs/**/*.ts']],
  typescript: ['microsoft/TypeScript', '6fbce89821d93a5b761581d9ac540455f38e9acb', ['src/**/*.ts']],
  'learning-area': ['mdn/learning-area', '21973263ba859ff3477919087b488157f9d618a6', ['*.html', '*.js']],
  'dom-examples': ['mdn/dom-examples', '142834eb2d1e0aaa9d12759382f2363298c1e5d6', ['*.html', '*.js']],
  'html5-boilerplate': ['h5bp/html5-boilerplate', '257742f715f4b495ae6547fc0be1c82233e0c64b', ['*.html']],
  kitchensink: ['cypress-io/cypress-example-kitchensink', '70e45fa3ea148e5fea47575d6d69cec43e3a529e', ['*.html', '*.yml']],
  'starter-workflows': ['actions/starter-workflows', 'e3c451d60f119b71caebf13c98ac45da6e15b4b7', ['*.yml', '*.yaml']],
  'k8s-examples': ['kubernetes/examples', '22934a040acbb0c0aa103023ccbd871507bf17f6', ['*.yml', '*.yaml']],
  'awesome-compose': ['docker/awesome-compose', '2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959', ['*.yml', '*.yaml', '*.html']],
  'ansible-examples': ['ansible/ansible-examples', 'b50586543c6c4be907fdc88f9f78a2b35d2a895f', ['*.yml', '*.yaml']],
  'kube-prometheus': ['prometheus-operator/kube-prometheus', '54a465834112664de359c82a1c5d117a580dc97e', ['*.yml', '*.yaml']],
  'home-assistant': ['home-assistant/core', 'fd00255652e17a1190f0640a37bef93029c5a75d', ['*.yaml']],
};

/** Per grammar, the sources and at most how many files of each (spread evenly over its sorted file list). */
const CORPUS: Record<Lang, Record<string, number>> = {
  ts: { 'npm:zod': 150, 'npm:rxjs': 300, 'npm:mobx': 100, 'npm:@tanstack/query-core': 80, 'npm:type-fest': 200, 'npm:@types/node': 100, 'npm:@types/react': 20, 'npm:viem': 400, 'npm:drizzle-orm': 150, vscode: 700, typescript: 200, spectrum: 250, excalidraw: 200 },
  tsx: { shadcn: 500, excalidraw: 250, spectrum: 500, mui: 300, next: 300 },
  js: { 'npm:three': 300, 'npm:express': 20, 'npm:lodash-es': 150, 'npm:svelte': 250, 'npm:eslint-plugin-react': 150, 'learning-area': 150, 'dom-examples': 200, mui: 200, next: 200, gatsby: 200, 'npm:semantic-ui-react': 150 },
  jsx: { mui: 400, next: 400, gatsby: 300, 'npm:semantic-ui-react': 200, 'npm:eslint-plugin-react': 20 },
  html: { 'learning-area': 500, 'dom-examples': 300, 'html5-boilerplate': 20, kitchensink: 50, 'awesome-compose': 20 },
  yaml: { 'starter-workflows': 300, 'k8s-examples': 300, 'awesome-compose': 80, 'ansible-examples': 300, 'kube-prometheus': 200, 'home-assistant': 400 },
};
/** A `.js` / `.jsx` file is JSX code when it holds an element; elsewhere every file counts. */
const EXTENSIONS: Record<Lang, string[]> = { ts: ['.ts', '.mts', '.cts'], tsx: ['.tsx'], js: ['.js', '.mjs', '.cjs'], jsx: ['.jsx', '.js'], html: ['.html', '.htm'], yaml: ['.yaml', '.yml'] };

// A SECOND corpus, taken with `--unseen` (by the fetch and by test/style-grade.ts alike): code of projects the
// grammars were never fitted to, to see how well they do there. No gate and no published figure reads it.
// How it was chosen, before any count of it: well-known projects that are not in the corpus above and not by its
// authors, in mixed styles; each at the head of its default branch on 2026-12-22; every file of the grammar's
// extensions except trees of fixtures, dependencies, build output and generated code; the per-source limit below
// and the same rule for unreadable files. A project is not swapped for what it counts.
// Two trees are in it that the rule did not foresee: prettier's `tests/format` (its `flow` part is Flow, which is
// not JavaScript) and Node's `deps`.
const unseen = (...extensions: string[]): string[] => [...extensions,
  '!**/fixtures/**', '!**/__fixtures__/**', '!**/__testfixtures__/**', '!**/node_modules/**', '!**/dist/**', '!**/vendor/**', '!**/third_party/**',
  '!**/generated/**', '!**/__generated__/**', '!*.generated.*', '!*.gen.*'];
const UNSEEN_GIT: typeof GIT = {
  nest: ['nestjs/nest', '985066a0118ab5c31a3a23161d8e61c8afc5d249', unseen('*.ts', '*.mts', '*.cts')],
  angular: ['angular/angular', '3b25f0477cb47bb3761a291da3b57b660d377c67', unseen('*.ts', '*.mts', '*.cts')],
  typeorm: ['typeorm/typeorm', 'a68efbacdfceca3f2b76ffcbdf7de7c1ab8b09a5', unseen('*.ts', '*.mts', '*.cts')],
  effect: ['Effect-TS/effect', '9b3b23f06b895fc49b8378a97e01832ed9d41601', unseen('*.ts', '*.mts', '*.cts')],
  'fp-ts': ['gcanti/fp-ts', 'c0a6472121c67a2b083e62fcff13e7d022e39d8f', unseen('*.ts', '*.mts', '*.cts')],
  vue: ['vuejs/core', '132459294e814399d3e9e9f8f0fb8cc5bd30a4e2', unseen('*.ts', '*.mts', '*.cts')],
  vite: ['vitejs/vite', '9bf54fbb0d5b51cafc6032c589d466df2a3f1021', unseen('*.ts', '*.mts', '*.cts')],
  prisma: ['prisma/prisma', '0ff0b97e377882cdd3419a7ae04c6426dd320aa3', unseen('*.ts', '*.mts', '*.cts')],
  n8n: ['n8n-io/n8n', '0240373f1e037c6edeb7bd6624785146b40a3cd2', unseen('*.ts', '*.mts', '*.cts')],
  echarts: ['apache/echarts', '51b1f214ab522b2737f2833b43a55b42fa219dc2', unseen('*.ts', '*.mts', '*.cts')],
  rollup: ['rollup/rollup', '62e3d5909dd97aa37c9ffa0e3ad0897e39dc3057', unseen('*.ts', '*.mts', '*.cts')],
  'redux-toolkit': ['reduxjs/redux-toolkit', 'e688790c508d40c8c4699787034440dec5b9a149', unseen('*.ts', '*.mts', '*.cts')],
  'graphql-js': ['graphql/graphql-js', '8a3febf159540033a2d68fc5addfd3de20ad998b', unseen('*.ts', '*.mts', '*.cts')],
  hono: ['honojs/hono', '602ee7762c7fe2e1152a64ab963fdd38f190c0a7', unseen('*.ts', '*.mts', '*.cts')],
  'deno-std': ['denoland/std', 'e2aa1cc84730b1c855a022620521f93b663d7207', unseen('*.ts', '*.mts', '*.cts')],
  lexical: ['facebook/lexical', '9eee270ae143b107b20b0ba9f9039b383380ce86', unseen('*.ts', '*.mts', '*.cts')],
  pixijs: ['pixijs/pixijs', 'faa85b9db4656c4cfcca7ad21a2d0049b18ff85b', unseen('*.ts', '*.mts', '*.cts')],
  grafana: ['grafana/grafana', '4e701b98e3facea52fa30a0655c2c85b47d7045c', unseen('*.tsx')],
  superset: ['apache/superset', 'eb127ab94c1677c2c527e86a88f19af264aeab03', unseen('*.tsx')],
  'ant-design': ['ant-design/ant-design', '6f50aa64736908fd650db4fe1becb2236e5bbaea', unseen('*.tsx')],
  mantine: ['mantinedev/mantine', 'd0a9be1a2237bc96d855eb1cc611716b1b3415e9', unseen('*.tsx')],
  outline: ['outline/outline', 'f13e4e0d8ce420e96b98c559d3a0703ee4b212c2', unseen('*.tsx')],
  posthog: ['PostHog/posthog', '91bf421c3992a75773e7b2a5194978f76b57fa22', unseen('*.tsx')],
  calcom: ['calcom/cal.com', 'ae027bb70e694e2d2c44569f398d6cbcee0389b1', unseen('*.tsx')],
  mattermost: ['mattermost/mattermost', '0d64fc2f7d9941dca70dc8a15556f2e786e4f32b', unseen('*.tsx')],
  radix: ['radix-ui/primitives', '3d6a55007ad01f5175469a4ad462c3736f9dc069', unseen('*.tsx')],
  twenty: ['twentyhq/twenty', '78cb60459e6159690cad5bdeae93d2d36b06e2da', unseen('*.tsx')],
  jquery: ['jquery/jquery', '1bb74a971d615351d3b9af62ef8a0f0e4b1a6286', unseen('*.js', '*.mjs', '*.cjs')],
  backbone: ['jashkenas/backbone', '79ce81ea7c55ab440fc201c964fe44706e5c57ac', unseen('*.js', '*.mjs', '*.cjs')],
  underscore: ['jashkenas/underscore', '6b47c22d0271cc166391de342a71b024a609a48c', unseen('*.js', '*.mjs', '*.cjs')],
  moment: ['moment/moment', 'c2a703a4d84aa57ee2722ff8fb4a8016279fb3c4', unseen('*.js', '*.mjs', '*.cjs')],
  webpack: ['webpack/webpack', '04775da049aa24fddc5461dcb935e68b99165a90', unseen('*.js', '*.mjs', '*.cjs')],
  eslint: ['eslint/eslint', '44f76f0e43d10b77be4490a06cbd4632428d752c', unseen('*.js', '*.mjs', '*.cjs')],
  prettier: ['prettier/prettier', '089c328c7bd06ee492ee79ffbe312a3cdecce3bb', unseen('*.js', '*.mjs', '*.cjs')],
  ghost: ['TryGhost/Ghost', '038cee1b70e25553eb307fb64452d48bb0554ddb', unseen('*.js', '*.mjs', '*.cjs')],
  node: ['nodejs/node', 'bb2e11388e4b59a40f4ab31b20e8b2d197c932be', unseen('*.js', '*.mjs', '*.cjs')],
  chartjs: ['chartjs/Chart.js', 'fd8e02d0433b16609dce9af1051278b897014622', unseen('*.js', '*.mjs', '*.cjs')],
  videojs: ['videojs/video.js', '82af76f886e36ef260bfd653049060bc6fffa282', unseen('*.js', '*.mjs', '*.cjs')],
  ramda: ['ramda/ramda', '18b27a4e1a1fb22b1c243d73797e8e2cf5a7ddfa', unseen('*.js', '*.mjs', '*.cjs')],
  webtorrent: ['webtorrent/webtorrent', 'dd9f8ae030e392ee6dcd79b6f53b38d8622a647d', unseen('*.js', '*.mjs', '*.cjs')],
  pdfjs: ['mozilla/pdf.js', 'fee7cd0a70f98f3b3daed070ea6a3e16596b842d', unseen('*.js', '*.mjs', '*.cjs')],
  discourse: ['discourse/discourse', '7768fc3954ac2ddc80fc90448dda984658893ab3', unseen('*.js', '*.mjs', '*.cjs')],
  calypso: ['Automattic/wp-calypso', '3323e0f33fff586f6710e65b3e4807d5cc4d7ee7', unseen('*.jsx', '*.js')],
  gutenberg: ['WordPress/gutenberg', 'c76596ade6da259c704fdc06d528daf4989b17da', unseen('*.jsx', '*.js')],
  mastodon: ['mastodon/mastodon', '6e98c3131289330628cf8bc138580be77dadb4f1', unseen('*.jsx', '*.js')],
  forem: ['forem/forem', '4a8138dd3405be257463a0b29043a527cca776ea', unseen('*.jsx', '*.js')],
  reactstrap: ['reactstrap/reactstrap', '090bc1eeb19bcc269970151d330c6bc03f731635', unseen('*.jsx', '*.js')],
};
const UNSEEN_CORPUS: typeof CORPUS = {
  ts: { nest: 150, angular: 150, typeorm: 150, effect: 150, 'fp-ts': 150, vue: 150, vite: 150, prisma: 150, n8n: 150, echarts: 150, rollup: 150, 'redux-toolkit': 150, 'graphql-js': 150, hono: 150, 'deno-std': 150, lexical: 150, pixijs: 150 },
  tsx: { grafana: 150, superset: 150, 'ant-design': 150, mantine: 150, outline: 150, posthog: 150, calcom: 150, mattermost: 150, radix: 150, twenty: 150 },
  js: { jquery: 120, backbone: 120, underscore: 120, moment: 120, webpack: 120, eslint: 120, prettier: 120, ghost: 120, node: 120, chartjs: 120, videojs: 120, ramda: 120, webtorrent: 120, pdfjs: 120, discourse: 120 },
  jsx: { calypso: 150, gutenberg: 150, mastodon: 150, forem: 150, reactstrap: 150 },
  html: {}, yaml: {},
};
const UNSEEN = process.argv.includes('--unseen');
if (UNSEEN) Object.assign(GIT, UNSEEN_GIT);
const TAKEN = UNSEEN ? UNSEEN_CORPUS : CORPUS;

export interface CodeFile { name: string; text: string }
// Not code someone reads in an editor: minified bundles and generated data (a very long line, a very large file).
const MAX_LINE = 2000, MAX_SIZE = 300_000;
const readable = (path: string): string | undefined => {
  if (statSync(path).size > MAX_SIZE) return undefined;
  const text = readFileSync(path, 'utf8');
  return text.trim() && !text.split('\n').some((l) => l.length > MAX_LINE) ? text : undefined;
};
const sourceDir = (source: string): string => source.startsWith('npm:')
  ? `${CACHE}/npm/${source.slice(4).replace('/', '_')}-${NPM[source.slice(4)]}`
  : `${CACHE}/git/${source}-${GIT[source]![1].slice(0, 12)}`;

export function corpus(lang: Lang): CodeFile[] {
  const out: CodeFile[] = [];
  for (const [source, n] of Object.entries(TAKEN[lang])) {
    const dir = sourceDir(source), all: string[] = [];
    if (!existsSync(dir)) throw new Error(`${dir} is missing: run \`node test/real-code.ts --fetch\``);
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) { if (e.name !== '.git') walk(p); }
        else if (e.isFile() && EXTENSIONS[lang].some((x) => e.name.endsWith(x)) && !/\.min\./.test(e.name)) all.push(p);
      }
    };
    walk(dir); all.sort();
    // a third more than asked, for the files `readable` drops
    const want = Math.ceil(n * 1.3);
    const pick = all.length <= want ? all : Array.from({ length: want }, (_, i) => all[Math.floor((i * all.length) / want)]!);
    let taken = 0;
    for (const p of pick) {
      if (taken >= n) break;
      const text = readable(p);
      if (text !== undefined) { out.push({ name: source + p.slice(dir.length), text }); taken++; }
    }
  }
  return out;
}

// ── fetching ─────────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function download(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (attempt === 5) throw new Error(`${url}: ${(e as Error).message}`);
      await sleep(attempt * 3000);
    }
  }
}
/** Makes `dest` with `make(tmp)` unless it exists; a half-made one never has the final name. */
async function once(dest: string, make: (tmp: string) => Promise<void>): Promise<void> {
  if (existsSync(dest)) return;
  const tmp = `${dest}.${process.pid}.part`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  await make(tmp);
  renameSync(tmp, dest);
}
const file = (url: string, dest: string) => once(dest, async (tmp) => writeFileSync(tmp, await download(url)));
const npm = (name: string, version: string, dest: string) => once(dest, async (tmp) => {
  mkdirSync(tmp);
  execFileSync('tar', ['xz', '-C', tmp], { input: await download(`https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`) });
});
const git = (source: string) => once(sourceDir(source), async (tmp) => {
  const [repo, commit, patterns] = GIT[source]!, run = (...args: string[]) => execFileSync('git', ['-C', tmp, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  mkdirSync(tmp);
  run('init', '-q');
  run('remote', 'add', 'origin', `https://github.com/${repo}`);
  run('config', 'core.sparseCheckout', 'true');
  run('config', 'core.symlinks', 'false');
  writeFileSync(`${tmp}/.git/info/sparse-checkout`, patterns.join('\n') + '\n');
  run('fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', commit);
  run('checkout', '-q', 'FETCH_HEAD');
});
const themes = () => npm('tm-themes', TM_THEMES, `${CACHE}/themes-${TM_THEMES}`);

const officials = async (names: string[]): Promise<void> => {
  for (const name of names) await file(`https://raw.githubusercontent.com/microsoft/vscode/${VSCODE}/extensions/${OFFICIAL[name]}/syntaxes/${name}.tmLanguage.json`, officialPath(name));
};

export async function fetchSample(): Promise<void> {
  await themes();
  await officials(['JavaScript', 'css']);   // what the HTML grammar embeds
  const files = Object.values(SAMPLE).flat();
  for (let i = 0; i < files.length; i += 8) await Promise.all(files.slice(i, i + 8).map((f) => file(sampleUrl(f), samplePath(f))));
}
async function fetchAll(): Promise<void> {
  await fetchSample();
  await officials(Object.keys(OFFICIAL));
  if (UNSEEN) { for (const source of Object.keys(UNSEEN_GIT)) await git(source); return; }
  for (const [name, version] of Object.entries(NPM)) await npm(name, version, sourceDir(`npm:${name}`));
  for (const source of Object.keys(GIT)) await git(source);
}

/** The sources of one grammar's corpus() alone: what a job that reads one language fetches. */
export async function fetchCorpus(lang: Lang): Promise<void> {
  for (const source of Object.keys(TAKEN[lang])) {
    if (source.startsWith('npm:')) await npm(source.slice(4), NPM[source.slice(4)]!, sourceDir(source));
    else await git(source);
  }
}

// ── the gate's sample: a few files per grammar, enough to notice a rise in seconds ────────────
/** Sources of the sample alone: the repository of a package CORPUS takes from npm, at the same version. */
const SAMPLE_GIT: Record<string, [repo: string, commit: string]> = { mobx: ['mobxjs/mobx', '8e70a7c8688dd2bda286833b2a1ed64bd3562a72'] };   // 7.1.8
/** `<source>/<path>` at the source's pinned commit: files spread evenly over CORPUS, and the ones where a
 *  region swallowed code (TypeScript, TSX, JavaScript, YAML) when the sample was chosen. */
const SAMPLE: Record<Lang, string[]> = {
  ts: [
    'vscode/src/vs/platform/actionWidget/test/browser/actionWidgetTestUtils.ts',
    'vscode/src/vs/platform/theme/browser/iconsStyleSheet.ts',
    'vscode/src/vs/workbench/contrib/chat/test/browser/widget/chatContentParts/chatArtifactActionContentPart.test.ts',
    'typescript/src/lib/es2015.symbol.wellknown.d.ts',
    'typescript/src/services/codefixes/fixImplicitThis.ts',
    'typescript/src/testRunner/unittests/evaluation/generator.ts',
    'spectrum/packages/@internationalized/string/src/LocalizedStringDictionary.ts',
    'spectrum/packages/dev/codemods/src/s1-to-s2/__tests__/taggroup.test.ts',
    'spectrum/packages/react-aria/src/autocomplete/useSearchAutocomplete.ts',
    'excalidraw/packages/element/src/arrowStacking.ts',
    'excalidraw/packages/excalidraw/components/App.pan.ts',
    'excalidraw/packages/excalidraw/mermaid.ts',
    'vscode/src/vs/editor/browser/editorExtensions.ts',
    'mobx/packages/mobx/src/core/atom.ts',   // class fields without a `;`, a comment between two of them
  ],
  tsx: [
    'shadcn/apps/v4/examples/aria/command-rtl.tsx',
    'shadcn/apps/v4/examples/radix/field-choice-card.tsx',
    'shadcn/apps/v4/registry/bases/base/examples/spinner-example.tsx',
    'excalidraw/packages/excalidraw/actions/actionDeleteSelected.tsx',
    'excalidraw/packages/excalidraw/components/LibraryUnit.tsx',
    'excalidraw/packages/excalidraw/components/TopPicksDnD/TopPicksTip.tsx',
    'spectrum/packages/@adobe/react-spectrum/src/calendar/Calendar.tsx',
    'spectrum/packages/@react-spectrum/ai/chromatic/Prose.stories.tsx',
    'spectrum/packages/@react-spectrum/s2/stories/RangeCalendar.stories.tsx',
    'mui/docs/data/material/components/breadcrumbs/demos/router/RouterBreadcrumbs.tsx',
    'mui/docs/data/material/components/popper/demos/positioned/PositionedPopper.tsx',
    'mui/docs/data/material/components/typography/demos/types/Types.tsx',
    'next/examples/cms-contentful/app/page.tsx',
    'next/examples/cms-sitecore-xmcloud/src/pages/500.tsx',
    'next/examples/with-mongodb-mongoose/pages/index.tsx',
    'excalidraw/packages/excalidraw/components/ConvertElementTypePopup.tsx',
    'shadcn/apps/v4/examples/aria/questionnaire-controlled.tsx',
  ],
  js: [
    'learning-area/css/css-layout/practical-positioning-examples/tabs-manual.js',
    'learning-area/javascript/apis/introduction/main.js',
    'learning-area/tools-testing/cross-browser-testing/javascript/fetch-broken/script.js',
    'dom-examples/html-in-canvas/webgl-example/webgl-demo.js',
    'dom-examples/web-crypto/encrypt-decrypt/rsa-oaep.js',
    'dom-examples/webgl-examples/tutorial/sample5/draw-scene.js',
    'mui/docs/data/material/getting-started/templates/checkout/components/Review.js',
    'mui/docs/data/material/getting-started/templates/dashboard/components/MainGrid.js',
    'mui/docs/data/material/getting-started/templates/shared-theme/customizations/navigation.js',
    'next/examples/cms-buttercms/lib/api.js',
    'next/examples/cms-graphcms/lib/graphcms.js',
    'next/examples/with-couchbase/util/couchbase.js',
    'gatsby/examples/gatsbygram/cypress/integration/home-page-spec.js',
    'gatsby/examples/using-contentful/src/layouts/index.js',
    'gatsby/examples/using-gatsby-source-graphql/gatsby-node.js',
    'mui/docs/data/experiments/renderers/renderAvatar.js',
    'mui/docs/data/material/getting-started/templates/checkout/components/Info.js',
  ],
  jsx: [
    'mui/docs/data/material/getting-started/templates/blog/components/SitemarkIcon.js',
    'mui/docs/data/material/getting-started/templates/crud-dashboard/components/PageContainer.js',
    'mui/docs/data/material/getting-started/templates/dashboard/components/SideMenuMobile.js',
    'mui/docs/data/material/getting-started/templates/sign-in-side/components/Content.js',
    'next/examples/cms-buttercms/components/landing-page-sections/testimonials.js',
    'next/examples/cms-buttercms/pages/blog/search.js',
    'next/examples/with-firebase/pages/index.js',
    'gatsby/examples/functions-google-oauth/src/pages/index.js',
    'gatsby/examples/route-api/src/pages/index.js',
    'gatsby/examples/using-faker/src/pages/index.js',
    'gatsby/examples/using-javascript-transforms/src/mainPages/index.js',
  ],
  html: [
    'learning-area/accessibility/multimedia/audio-transcript-ui/index.html',
    'learning-area/html/introduction-to-html/document_and_website_structure/index.html',
    'learning-area/javascript/apis/introduction/web-audio/index.html',
    'dom-examples/file-system-api/createwritable-mode/index.html',
    'dom-examples/resize-observer/resize-observer-border-radius.html',
    'dom-examples/web-animations-api/replace-indefinite-animations.html',
    'kitchensink/app/commands/files.html',
    'kitchensink/app/commands/spies-stubs-clocks.html',
    'kitchensink/app/index.html',
    'awesome-compose/react-express-mysql/frontend/public/index.html',
    'awesome-compose/react-nginx/public/index.html',
    'awesome-compose/wasmedge-mysql-nginx/frontend/index.html',
  ],
  yaml: [
    'starter-workflows/code-scanning/crunch42.yml',
    'starter-workflows/deployments/azure-functions-app-python.yml',
    'k8s-examples/AI/vllm-deployment/hpa/prometheus-adapter.yaml',
    'k8s-examples/_archived/sysdig-cloud/sysdig-rc.yaml',
    'awesome-compose/pihole-cloudflared-DoH/compose.yaml',
    'awesome-compose/react-express-mysql/compose.yaml',
    'ansible-examples/lamp_haproxy/rolling_update.yml',
    'ansible-examples/language_features/roletest.yml',
    'kube-prometheus/manifests/grafana-deployment.yaml',
    'kube-prometheus/manifests/prometheusOperator-clusterRole.yaml',
    'home-assistant/homeassistant/components/firefly_iii/quality_scale.yaml',
    'home-assistant/homeassistant/components/redgtech/quality_scale.yaml',
    'kube-prometheus/manifests/grafana-prometheusRule.yaml',
    'ansible-examples/mongodb/roles/mongod/tasks/shards.yml',
    'starter-workflows/deployments/google-cloudrun-docker.yml',
    'starter-workflows/deployments/azure-functions-app-container.yml',
    'home-assistant/homeassistant/components/rachio/services.yaml',
  ],
};
const sampleSource = (name: string) => GIT[name] ?? SAMPLE_GIT[name]!;
const samplePath = (f: string): string => { const i = f.indexOf('/'); return `${CACHE}/sample/${f.slice(0, i)}-${sampleSource(f.slice(0, i))[1].slice(0, 12)}${f.slice(i)}`; };
const sampleUrl = (f: string): string => { const i = f.indexOf('/'), [repo, commit] = sampleSource(f.slice(0, i)); return `https://raw.githubusercontent.com/${repo}/${commit}${f.slice(i)}`; };
export const sampleFiles = (lang: Lang): CodeFile[] => SAMPLE[lang].map((name) => {
  if (!existsSync(samplePath(name))) throw new Error(`${samplePath(name)} is missing: run \`node test/real-code.ts --fetch=sample\` (test/check.ts does it before the gates start)`);
  return { name, text: readFileSync(samplePath(name), 'utf8') };
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--fetch=sample')) await fetchSample();
  else if (process.argv.includes('--fetch')) await fetchAll();
  else { console.error('usage: node test/real-code.ts --fetch[=sample]'); process.exit(1); }
  console.log(`real code: present in ${CACHE}`);
}
