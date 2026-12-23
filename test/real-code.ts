// The pinned real code the TextMate grammars are measured on (test/style-grade.ts), the official
// grammars they are measured beside and the themes that decide what a token looks like. All of it is
// DATA fetched to CACHE: nothing fetched is ever run.
//   node test/real-code.ts --fetch           everything (the readme-bench workflow; about 1 GB)
//   node test/real-code.ts --fetch=sample    the themes, the grammars HTML embeds and the gate's small sample (about 5 MB); CI's
//                                            gates job and test/check.ts do it once before the gates start
//   node test/real-code.ts --fetch=yaml,html these languages alone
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
// grammars were never fitted to, to see how well they do there. The README's table has a row of it for HTML and YAML; no gate reads it.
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
  // YAML
  pytorch: ['pytorch/pytorch', 'bd81eba9f6b90faa8cb87936237022e029ec2588', unseen('/.github/**/*.yaml', '/.github/**/*.yml')],
  'dotnet-runtime': ['dotnet/runtime', '09091c65dd8c7b879706b4136f539ca4269a5658', unseen('/eng/**/*.yaml', '/eng/**/*.yml')],
  gitlab: ['gitlabhq/gitlabhq', 'd7b9a6176ab4e279465ba3ee09922cde2b74de47', unseen('/.gitlab/**/*.yaml', '/.gitlab/**/*.yml', '/lib/gitlab/ci/templates/**/*.yaml', '/lib/gitlab/ci/templates/**/*.yml')],
  istio: ['istio/istio', 'ef1fd47927a2d43fe30a6eb77fec3ff44c1c83aa', unseen('*.yaml', '*.yml')],
  'argo-cd': ['argoproj/argo-cd', '55b9544d51f4390ba227c9fa39b4199d0a6b2c04', unseen('*.yaml', '*.yml')],
  cilium: ['cilium/cilium', '9680a3137339c251c38f706ded91e9ddb39a9b9c', unseen('/examples/**/*.yaml', '/examples/**/*.yml')],
  'microservices-demo': ['GoogleCloudPlatform/microservices-demo', '097f332bca595d1fa12c1550cf993467bbf5dab3', unseen('*.yaml', '*.yml')],
  'compose-examples': ['Haxxnet/Compose-Examples', 'c36339d64fb7d52d941c83c204537823c5d85a23', unseen('*.yaml', '*.yml')],
  'sentry-self-hosted': ['getsentry/self-hosted', '673924c0c0b73177bf2128aa76f912fcd904f0a8', unseen('*.yaml', '*.yml')],
  'learn-openapis': ['OAI/learn.openapis.org', 'e2a7747e4483544babff9210c1ac98e8ff667fae', unseen('*.yaml', '*.yml')],
  'digitalocean-openapi': ['digitalocean/openapi', '535aaebf08336e80169b17e3719e351cc82e1f02', unseen('*.yaml', '*.yml')],
  'mattermost-api': ['mattermost/mattermost', '0d64fc2f7d9941dca70dc8a15556f2e786e4f32b', unseen('/api/**/*.yaml', '/api/**/*.yml')],
  'ansible-for-devops': ['geerlingguy/ansible-for-devops', '86e1bf80098239cd995d54217585e8d61117d2e7', unseen('*.yaml', '*.yml')],
  debops: ['debops/debops', '70770643bab850db718446f94c06679f508d3bc9', unseen('*.yaml', '*.yml')],
  sigma: ['SigmaHQ/sigma', '7e5653f48a85fd2e12f79f2ead7451776e49dce0', unseen('*.yaml', '*.yml')],
  'semgrep-rules': ['semgrep/semgrep-rules', 'bcee624f7732fd29d7fea9a3256a4aa9d3a9bbe3', unseen('*.yaml', '*.yml')],
  'semantic-conventions': ['open-telemetry/semantic-conventions', '444f2e492be10f9b52b483a0bf68582c55a0fa9d', unseen('*.yaml', '*.yml')],
  rubocop: ['rubocop/rubocop', '653809ce3e19674a1fa62f91ae24919f476983a6', unseen('*.yaml', '*.yml')],
  'discourse-config': ['discourse/discourse', '6c43c0cfbd3604123c8b5e5c5a02bf60c3544b73', unseen('/config/**/*.yaml', '/config/**/*.yml')],
  esphome: ['esphome/esphome', '96eb5c7e2e6295ca44ce06b24deab2773bd92442', unseen('*.yaml', '*.yml')],
  'cloudformation-templates': ['aws-cloudformation/aws-cloudformation-templates', 'a0f43bc6d20813052892546f445037cf84c75b54', unseen('*.yaml', '*.yml')],
  'elasticsearch-spec': ['elastic/elasticsearch', '5275dadd870f994e2a8ff3aa3a45d88d604c47d0', unseen('/rest-api-spec/**/*.yaml', '/rest-api-spec/**/*.yml')],
  beats: ['elastic/beats', '0b6c8143081f2cfa553338b4fc0a24c5a5d9824f', unseen('*.yaml', '*.yml')],
  // HTML
  'sb-admin-2': ['StartBootstrap/startbootstrap-sb-admin-2', 'f0309881ef82794a1bd6257cd321801bc38a0f3d', unseen('*.html', '*.htm')],
  reveal: ['hakimel/reveal.js', 'e240e175232fa2de660a02bc0d7bf5f655b159bb', unseen('*.html', '*.htm')],
  impress: ['impress/impress.js', 'b44b9694b41fd2c076c3d1ad7a0c3e0cea9eb262', unseen('*.html', '*.htm')],
  'backbone-docs': ['jashkenas/backbone', '79ce81ea7c55ab440fc201c964fe44706e5c57ac', unseen('*.html', '*.htm')],
  'underscore-docs': ['jashkenas/underscore', '6b47c22d0271cc166391de342a71b024a609a48c', unseen('*.html', '*.htm')],
  'aria-practices': ['w3c/aria-practices', 'cd214bd34a458293874367971d546c7c08c0e5d7', unseen('*.html', '*.htm')],
  wcag: ['w3c/wcag', 'd319a6c62f7fd585e4bbbf549f07a15bdeadcd71', unseen('*.html', '*.htm')],
  jdk: ['openjdk/jdk', '49abe2cbdd20c708c4ef3f53880cfe0beff67328', unseen('/src/**/*.html', '/src/**/*.htm')],
  'responsive-email': ['leemunroe/responsive-html-email-template', '60b5b6ddf9600e4b7d7e1ef60e5a3a8f1e56e186', unseen('*.html', '*.htm')],
  cerberus: ['TedGoas/Cerberus', 'af3cec9dd12fbbea0c6e9a1b0bf82a0479726957', unseen('*.html', '*.htm')],
  'mailgun-templates': ['mailgun/transactional-email-templates', 'e05e59e8c1e0fa7ffbacc7a165a609fd37c590b5', unseen('*.html', '*.htm')],
  'openbsd-www': ['openbsd/www', '93220f0e2e82b4c9cec9f67acf452d09a4a825c6', unseen('*.html', '*.htm')],
  'jquery-ui': ['jquery/jquery-ui', 'dcf10556bbcfdf3e10e3ea30966482e201191411', unseen('*.html', '*.htm')],
  'three-examples': ['mrdoob/three.js', '21a2e131ee587adabae92578eedb819ff181b151', unseen('/examples/**/*.html', '/examples/**/*.htm')],
  'tfjs-examples': ['tensorflow/tfjs-examples', '51430d697acd332f9d89fefe6df2fd90537d9e96', unseen('*.html', '*.htm')],
};
const UNSEEN_CORPUS: typeof CORPUS = {
  ts: { nest: 150, angular: 150, typeorm: 150, effect: 150, 'fp-ts': 150, vue: 150, vite: 150, prisma: 150, n8n: 150, echarts: 150, rollup: 150, 'redux-toolkit': 150, 'graphql-js': 150, hono: 150, 'deno-std': 150, lexical: 150, pixijs: 150 },
  tsx: { grafana: 150, superset: 150, 'ant-design': 150, mantine: 150, outline: 150, posthog: 150, calcom: 150, mattermost: 150, radix: 150, twenty: 150 },
  js: { jquery: 120, backbone: 120, underscore: 120, moment: 120, webpack: 120, eslint: 120, prettier: 120, ghost: 120, node: 120, chartjs: 120, videojs: 120, ramda: 120, webtorrent: 120, pdfjs: 120, discourse: 120 },
  jsx: { calypso: 150, gutenberg: 150, mastodon: 150, forem: 150, reactstrap: 150 },
  html: { 'sb-admin-2': 100, reveal: 100, impress: 100, 'backbone-docs': 100, 'underscore-docs': 100, 'aria-practices': 100, wcag: 100, jdk: 100, 'responsive-email': 100, cerberus: 100, 'mailgun-templates': 100, 'openbsd-www': 100, 'jquery-ui': 100, 'three-examples': 100, 'tfjs-examples': 100 },
  yaml: { pytorch: 80, 'dotnet-runtime': 80, gitlab: 80, istio: 80, 'argo-cd': 80, cilium: 80, 'microservices-demo': 80, 'compose-examples': 80, 'sentry-self-hosted': 80, 'learn-openapis': 80, 'digitalocean-openapi': 80, 'mattermost-api': 80, 'ansible-for-devops': 80, debops: 80, sigma: 80, 'semgrep-rules': 80, 'semantic-conventions': 80, rubocop: 80, 'discourse-config': 80, esphome: 80, 'cloudformation-templates': 80, 'elasticsearch-spec': 80, beats: 80 },
};
// A THIRD sample (`--third`), chosen by the same rule on 2026-12-23 when the grammars had been corrected on the second one: no
// project or organisation of the first two (TypeScript, TSX, JavaScript and JSX by the projects' names and their number of files
// alone). It is counted once, before anyone looks at a file of it, and that count is what the documents give for code the grammars
// were never fitted to. Once its errors are worked on it is no such sample any more.
const THIRD_GIT: typeof GIT = {
  ionic: ['ionic-team/ionic-framework', '758061d1cf15e056086bcaced72f0d2e2250ce5e', unseen('*.ts', '*.mts', '*.cts')],
  directus: ['directus/directus', '7ef25318fc81c6d713b03e8ba2cc78ee1989facf', unseen('*.ts', '*.mts', '*.cts')],
  medusa: ['medusajs/medusa', '33ca9c417b793915d431f29bde82982892437473', unseen('*.ts', '*.mts', '*.cts')],
  socketio: ['socketio/socket.io', '14be6b2215da7c359cc3fd4cd7d5b8e0d1850f6f', unseen('*.ts', '*.mts', '*.cts')],
  trpc: ['trpc/trpc', 'cc244082da130563811707d8d3bd0bbfef1c99dd', unseen('*.ts', '*.mts', '*.cts')],
  babylon: ['BabylonJS/Babylon.js', '9c2c383b19d5e402310f35988ffb626594fd8d5a', unseen('*.ts', '*.mts', '*.cts')],
  jest: ['jestjs/jest', '4b85fca625bcb71a9b21d43972c3a99a0c717eee', unseen('*.ts', '*.mts', '*.cts')],
  'typescript-eslint': ['typescript-eslint/typescript-eslint', '6a7b0eaaadc98efa44f277f72b64b8263ec93d63', unseen('*.ts', '*.mts', '*.cts')],
  'apollo-client': ['apollographql/apollo-client', '20ccba6ee6c26d27f8b55257bb3216690d3ce5d3', unseen('*.ts', '*.mts', '*.cts')],
  appsmith: ['appsmithorg/appsmith', '7292fd4e4f6eecb30a21d93d3741bf09c3fbfcc1', unseen('*.ts', '*.mts', '*.cts')],
  plane: ['makeplane/plane', '2707a6bb4376a0983621a5f46a46cfabaf0c547b', unseen('*.tsx')],
  novu: ['novuhq/novu', 'a513812c37a2144154286e1491927b222102b977', unseen('*.tsx')],
  supabase: ['supabase/supabase', '1ff48067de411f3c3db58bf6a818f66ad5f34e10', unseen('*.tsx')],
  langfuse: ['langfuse/langfuse', '3ffdca491e891faa981e9f47d85cef536a2d5398', unseen('*.tsx')],
  tldraw: ['tldraw/tldraw', '4ef85f2787670b6eaaf5e4f94786dac1bac9bd93', unseen('*.tsx')],
  chakra: ['chakra-ui/chakra-ui', 'da2c1080b6d69427045446517d6a9490983b7d91', unseen('*.tsx')],
  refine: ['refinedev/refine', '2352eb5b6539e2f39ad9aef652279ad1dcf2c467', unseen('*.tsx')],
  documenso: ['documenso/documenso', '1af80278910157ec04783552cfeafd2ce017fbad', unseen('*.tsx')],
  jitsi: ['jitsi/jitsi-meet', '1990e3535d79ad3d246db0837dfdb5cb50c2c08c', unseen('*.tsx')],
  axios: ['axios/axios', 'c044b62edc4eca49a19928a12cd480d706054e9f', unseen('*.js', '*.mjs', '*.cjs')],
  leaflet: ['Leaflet/Leaflet', '56414c49f2aba2cd42231677a4a91892155d4d08', unseen('*.js', '*.mjs', '*.cjs')],
  knex: ['knex/knex', 'e25d54bcb707714a17f5a5744eba5c4246bb4d1d', unseen('*.js', '*.mjs', '*.cjs')],
  mocha: ['mochajs/mocha', '2276e75ae24b99718bf0ef639442d705f05cbbb2', unseen('*.js', '*.mjs', '*.cjs')],
  handlebars: ['handlebars-lang/handlebars.js', '13a7a679910d2adbfe7f6fad61ce8f98426b0378', unseen('*.js', '*.mjs', '*.cjs')],
  highlightjs: ['highlightjs/highlight.js', '7eefa151afd1dea4c51fe0ba534e6d3c0aa6ef94', unseen('*.js', '*.mjs', '*.cjs')],
  select2: ['select2/select2', '03c2203450021d74cc545ebc537ad50f62a00ecf', unseen('*.js', '*.mjs', '*.cjs')],
  hapi: ['hapijs/hapi', '8272e317ec86ca6ce46b2527855a719355d9f1f8', unseen('*.js', '*.mjs', '*.cjs')],
  fastify: ['fastify/fastify', 'f3bb7ac715fcf8d6c25b19a57622f2369497eedc', unseen('*.js', '*.mjs', '*.cjs')],
  marked: ['markedjs/marked', '3a833f4ea6172623349ce5514f14208b31dd29ef', unseen('*.js', '*.mjs', '*.cjs')],
  bigbluebutton: ['bigbluebutton/bigbluebutton', '58db7de36196fe4bdd0438a4f10f05198567b67e', unseen('*.jsx', '*.js')],
  'openedx-learning': ['openedx/frontend-app-learning', '48d2d200076edfa6f4c0a7641c94d10e6fd08431', unseen('*.jsx', '*.js')],
  bookshelf: ['kentcdodds/bookshelf', '32e9e87db958de863bead65761bfbe2dec0eafd4', unseen('*.jsx', '*.js')],
  realworld: ['gothinkster/react-redux-realworld-example-app', 'ee72eba4056392c95a27bc48d385d3f54ba38a18', unseen('*.jsx', '*.js')],
  'decap-cms': ['decaporg/decap-cms', '0951b4e1a4b22d4387baedc84611a377efcfceee', unseen('*.jsx', '*.js')],
  redash: ['getredash/redash', '4b6a2fad4c304960cc3a3c97d38184a86f6335fc', unseen('*.jsx', '*.js')],
  yoast: ['Yoast/wordpress-seo', '81c99ea37e75110773054a05ed4c48947c2c2682', unseen('*.jsx', '*.js')],
  keystone: ['keystonejs/keystone-classic', '6e5ba1142a0909c64a1a38e20f31fcf9bed6e4db', unseen('*.jsx', '*.js')],
  electron: ['electron/electron', '54b8578b4db6f629df14f2ee884235863ef710c8', unseen('*.yaml', '*.yml')],
  envoy: ['envoyproxy/envoy', '016f3419e6542138461f00f9b0b04a471abbf101', unseen('*.yaml', '*.yml')],
  tekton: ['tektoncd/pipeline', 'f4c3bd978b842183671ce116be3fe1a263735ad7', unseen('/examples/**/*.yaml', '/examples/**/*.yml')],
  flux2: ['fluxcd/flux2', '9cc17d9339616a8589e1e97108466bbd5dfacfd1', unseen('*.yaml', '*.yml')],
  immich: ['immich-app/immich', 'c1404a48f30751361513a640122b3201df9e4852', unseen('*.yaml', '*.yml')],
  dify: ['langgenius/dify', '8413754144dce1df7b31941ff417fbe0cb0ba71e', unseen('*.yaml', '*.yml')],
  'openapi-directory': ['APIs-guru/openapi-directory', 'f04b8d0bcd39c52e1cf3ad7a5fe744709832ae49', unseen('/APIs/n*/**/*.yaml', '/APIs/n*/**/*.yml')],
  'ansible-hardening': ['dev-sec/ansible-collection-hardening', '184fb414d836d176d2dffba6cba3d97864b407d6', unseen('*.yaml', '*.yml')],
  'nuclei-templates': ['projectdiscovery/nuclei-templates', '97a1e376a8b9c8f00146fcc76ba707e71cf4fd04', unseen('/http/**/*.yaml', '/http/**/*.yml')],
  'datadog-integrations': ['DataDog/integrations-core', 'caaaef74f2dc027eed05ba5091596773933339f3', unseen('*.yaml', '*.yml')],
  'serverless-model': ['aws/serverless-application-model', '790229def92a0f7a5c7c5e06db601f6a2858755a', unseen('*.yaml', '*.yml')],
  zephyr: ['zephyrproject-rtos/zephyr', '25a3404639c4f7c2ac669cfb57a84a9edcf64143', unseen('/dts/bindings/**/*.yaml', '/dts/bindings/**/*.yml')],
  'material-lite': ['google/material-design-lite', '85f29d30e64827d7a22d193eefe896fa952488f7', unseen('*.html', '*.htm')],
  dompurify: ['cure53/DOMPurify', 'ee0e09626b3cc0ecfec8ea426044fe8ceeb0c58f', unseen('*.html', '*.htm')],
  'ant-manual': ['apache/ant', '97c9a5c54c41b4bcb09a4ab74d071ca1ad0bc1ab', unseen('/manual/**/*.html', '/manual/**/*.htm')],
  'boost-regex': ['boostorg/regex', 'a640597d6e118bf76ca2067b629fa1336f58409a', unseen('/doc/**/*.html', '/doc/**/*.htm')],
  'postmark-templates': ['ActiveCampaign/postmark-templates', 'fa73527acb4eb59cf673a54572d213e908f1515c', unseen('*.html', '*.htm')],
  'sendgrid-templates': ['sendgrid/email-templates', '12f459a7848761c7dba024a5431c0ce468aca82d', unseen('*.html', '*.htm')],
  'closure-library': ['google/closure-library', 'b312823ec5f84239ff1db7526f4a75cba0420a33', unseen('*.html', '*.htm')],
  cesium: ['CesiumGS/cesium', 'fa905ec9dccccdf88332b4373513f503208e9e75', unseen('*.html', '*.htm')],
  'vis-network': ['visjs/vis-network', '12ff94c0962a825afa546b5d520f8fbfdb603025', unseen('*.html', '*.htm')],
  'snap-svg': ['adobe-webplatform/Snap.svg', 'c8e483c9694517e24b282f8f59f985629f4994ce', unseen('*.html', '*.htm')],
  'wpt-semantics': ['web-platform-tests/wpt', 'fd54c708796e1c4d0e49fbd9635a5e90b6bf4e59', unseen('/html/semantics/**/*.html', '/html/semantics/**/*.htm')],
};
const THIRD_CORPUS: typeof CORPUS = {
  ts: { ionic: 45, directus: 45, medusa: 45, socketio: 45, trpc: 45, babylon: 45, jest: 45, 'typescript-eslint': 45, 'apollo-client': 45, appsmith: 45 },
  tsx: { plane: 45, novu: 45, supabase: 45, langfuse: 45, tldraw: 45, chakra: 45, refine: 45, documenso: 45, jitsi: 45 },
  js: { axios: 45, leaflet: 45, knex: 45, mocha: 45, handlebars: 45, highlightjs: 45, select2: 45, hapi: 45, fastify: 45, marked: 45 },
  jsx: { bigbluebutton: 20, 'openedx-learning': 20, bookshelf: 20, realworld: 20, 'decap-cms': 20, redash: 20, yoast: 20, keystone: 20 },
  html: { 'material-lite': 22, dompurify: 22, 'ant-manual': 22, 'boost-regex': 22, 'postmark-templates': 22, 'sendgrid-templates': 22, 'closure-library': 22, cesium: 22, 'vis-network': 22, 'snap-svg': 22, 'wpt-semantics': 22 },
  yaml: { electron: 26, envoy: 26, tekton: 26, flux2: 26, immich: 26, dify: 26, 'openapi-directory': 26, 'ansible-hardening': 26, 'nuclei-templates': 26, 'datadog-integrations': 26, 'serverless-model': 26, zephyr: 26 },
};
// A FOURTH sample (`--fourth`) of TypeScript, TSX, JavaScript and JSX, chosen by the same rule on 2026-12-23 when the grammars had been
// corrected on the third one: no project or organisation of the other three, by the projects' names and their number of files alone.
const FOURTH_GIT: typeof GIT = {
  strapi: ['strapi/strapi', 'b65e2ad35730220157b8cd00591c5e1387a54c8d', unseen('*.ts', '*.mts', '*.cts')],
  payload: ['payloadcms/payload', 'c3bb921197a77055b2870b1f63206c935adb3893', unseen('*.ts', '*.mts', '*.cts')],
  astro: ['withastro/astro', '0101b4b7a77f747cfa61b72d4dcbe4b5ec2fd74d', unseen('*.ts', '*.mts', '*.cts')],
  nuxt: ['nuxt/nuxt', 'd810156f0165042d05314994ed7f3e5d8b58d275', unseen('*.ts', '*.mts', '*.cts')],
  kysely: ['kysely-org/kysely', 'ed80b2c83e179a1eed486a4a7483a5785eeff776', unseen('*.ts', '*.mts', '*.cts')],
  'date-fns': ['date-fns/date-fns', 'a9739fb3e5384a810e90d7376446f6d84ecc5029', unseen('*.ts', '*.mts', '*.cts')],
  puppeteer: ['puppeteer/puppeteer', '254b5013c8d79e08e0355d4049a234859271f524', unseen('*.ts', '*.mts', '*.cts')],
  backstage: ['backstage/backstage', '391e412c30d4768b48875c8205623ae0e800727e', unseen('*.ts', '*.mts', '*.cts')],
  'workers-sdk': ['cloudflare/workers-sdk', 'ba7384c8d0f4706e5e7ef8543994bd258884ee2f', unseen('*.ts', '*.mts', '*.cts')],
  insomnia: ['Kong/insomnia', '8278e2f0a0e4973ad3ae0011dfc51ab17a4aa16d', unseen('*.ts', '*.mts', '*.cts')],
  formbricks: ['formbricks/formbricks', 'c557eabf42723bb30fc34df720d7429bbb9c5f7f', unseen('*.tsx')],
  dub: ['dubinc/dub', 'd491d094ff6d0285916338ce9df27a21690df4e8', unseen('*.tsx')],
  affine: ['toeverything/AFFiNE', '11cdc80dfc44ebc14a9f179dadb082c9f72b6187', unseen('*.tsx')],
  'lobe-chat': ['lobehub/lobe-chat', '0fe99b5dd74322279c5a28abc74fe63f1020bed9', unseen('*.tsx')],
  rocketchat: ['RocketChat/Rocket.Chat', '14671cd005a84cbc9913b5eb268c792734948010', unseen('*.tsx')],
  signal: ['signalapp/Signal-Desktop', '2ad75a9dd52da7ff64b042232400183c406ed4a3', unseen('*.tsx')],
  'element-web': ['element-hq/element-web', 'f77f44d6c558d14652a2c9db64b40ee3e44c893a', unseen('*.tsx')],
  trigger: ['triggerdotdev/trigger.dev', '33ff850594f22d5bb0303c45cc9a5be500c6e039', unseen('*.tsx')],
  'react-hook-form': ['react-hook-form/react-hook-form', '6b71e9850b73c16c10e5fb4fc045596d7ec760dc', unseen('*.tsx')],
  koa: ['koajs/koa', '87a110705c2e108d30cc87bb8e4468eb34904e45', unseen('*.js', '*.mjs', '*.cjs')],
  jsdom: ['jsdom/jsdom', '9ee247c02ae693a29eff4ecd1f610b313d62790b', unseen('*.js', '*.mjs', '*.cjs')],
  postcss: ['postcss/postcss', 'bdfe6eb6bcfcb5903e396a0b1fc3c76b9d3ba911', unseen('*.js', '*.mjs', '*.cjs')],
  grunt: ['gruntjs/grunt', '50a8a686522b0cf1938df344b9684e843f9eae9c', unseen('*.js', '*.mjs', '*.cjs')],
  pug: ['pugjs/pug', 'c323ed3e630b931bc04790efb509d34ac5927040', unseen('*.js', '*.mjs', '*.cjs')],
  modernizr: ['Modernizr/Modernizr', '114ad55b3f70583c3dffe12fa3cff5151bc2c268', unseen('*.js', '*.mjs', '*.cjs')],
  less: ['less/less.js', '713331655e437401dfea6cd233893a69762734e1', unseen('*.js', '*.mjs', '*.cjs')],
  stylus: ['stylus/stylus', '2e11b972a56d6e41c1408254e60e3d6fb76356d8', unseen('*.js', '*.mjs', '*.cjs')],
  nightwatch: ['nightwatchjs/nightwatch', '765afc35669d24563b5ae98a84c34b6857c3fc01', unseen('*.js', '*.mjs', '*.cjs')],
  pouchdb: ['pouchdb/pouchdb', '52f0437f4cb50a0da31a8de976de709e36f1d86c', unseen('*.js', '*.mjs', '*.cjs')],
  freecodecamp: ['freeCodeCamp/freeCodeCamp', '6529c60acc55e512d011258f317354d74975c363', unseen('*.jsx', '*.js')],
  'react-virtualized': ['bvaughn/react-virtualized', '1462f85f1ac48c03f9207580931accf26c717332', unseen('*.jsx', '*.js')],
  'jira-clone': ['oldboyxx/jira_clone', '26a9e77b1789fef9cb43edb5d6018cf1663cf035', unseen('*.jsx', '*.js')],
  'antd-admin': ['zuiidea/antd-admin', '4dc473ba55635e73b642f7de71a3ac0aa58a7bd6', unseen('*.jsx', '*.js')],
  'react-dates': ['airbnb/react-dates', 'b7bad38dcff024d374ee98f972b55b3de9e61289', unseen('*.jsx', '*.js')],
  'cozy-drive': ['cozy/cozy-drive', 'fbd4e0c89e81f0f7b2ea49bdad97672f7ae0670c', unseen('*.jsx', '*.js')],
  'stripes-components': ['folio-org/stripes-components', '420d090bac39d988c34cc24991247f6b8ecc88be', unseen('*.jsx', '*.js')],
  'tasking-manager': ['hotosm/tasking-manager', 'a11b31fd0be64f35971daa60ce8a0b2f858c43e5', unseen('*.jsx', '*.js')],
};
const FOURTH_CORPUS: typeof CORPUS = {
  ts: { strapi: 45, payload: 45, astro: 45, nuxt: 45, kysely: 45, 'date-fns': 45, puppeteer: 45, backstage: 45, 'workers-sdk': 45, insomnia: 45 },
  tsx: { formbricks: 45, dub: 45, affine: 45, 'lobe-chat': 45, rocketchat: 45, signal: 45, 'element-web': 45, trigger: 45, 'react-hook-form': 45 },
  js: { koa: 45, jsdom: 45, postcss: 45, grunt: 45, pug: 45, modernizr: 45, less: 45, stylus: 45, nightwatch: 45, pouchdb: 45 },
  jsx: { freecodecamp: 20, 'react-virtualized': 20, 'jira-clone': 20, 'antd-admin': 20, 'react-dates': 20, 'cozy-drive': 20, 'stripes-components': 20, 'tasking-manager': 20 },
  html: {}, yaml: {},
};
/** The sets beside the first, each with its flag. */
const SETS: Record<string, [git: typeof GIT, files: typeof CORPUS]> = { '--unseen': [UNSEEN_GIT, UNSEEN_CORPUS], '--third': [THIRD_GIT, THIRD_CORPUS], '--fourth': [FOURTH_GIT, FOURTH_CORPUS] };
const SET = SETS[process.argv.find((a) => a in SETS) ?? ''];
/** Ends the program at an option it does not know: `--fourth` given to a revision without that set counted the first one again and said nothing. */
export function refuseUnknown(args: string[], known: string[]): void {
  const bad = args.filter((a) => a.startsWith('--') && !(a in SETS) && !known.some((k) => (k.endsWith('=') ? a.startsWith(k) : a === k)));
  if (bad.length) { console.error(`unknown option: ${bad.join(' ')} (sets: ${Object.keys(SETS).join(' ')})`); process.exit(1); }
}
if (SET) Object.assign(GIT, SET[0]);
const TAKEN = SET?.[1] ?? CORPUS;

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
  if (SET) { for (const source of Object.keys(SET[0])) await git(source); return; }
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
  const some = process.argv.find((a) => a.startsWith('--fetch='))?.slice(8).split(',') ?? [];
  refuseUnknown(process.argv.slice(2), ['--fetch', '--fetch=']);
  if (some[0] === 'sample') await fetchSample();
  else if (some.length && some.every((l) => l in CORPUS)) { await fetchSample(); await officials(Object.keys(OFFICIAL)); for (const l of some) await fetchCorpus(l as Lang); }
  else if (process.argv.includes('--fetch')) await fetchAll();
  else { console.error('usage: node test/real-code.ts --fetch[=sample|=<ts|tsx|js|jsx|html|yaml>,...] [--unseen | --third | --fourth]'); process.exit(1); }
  console.log(`real code: present in ${CACHE}`);
}
