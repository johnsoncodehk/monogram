// Gate: the generated per-arm destructurers (<grammar>.cst-match.ts) are TOTAL over
// real CSTs — for every node of every parsed input, the node's rule matcher must find
// an arm that unifies with the children EXACTLY (full consumption). A miss means the
// generator's unification semantics diverged from the engine's matcher semantics
// (greediness, sep trailing delimiters, template duals, op forms, …).
//
// The matchers read the plain-object CST, which the TS target's `parse` and the interpreter
// build alike. This gate parses with the INTERPRETER, the one producer that covers all six
// grammars; that its CST is the TS target's rests on the portable parity gates
// (emit-parity/portable-targets/*), which compare the two trees byte for byte on every accepted
// input of the parity corpus.
//
// Inputs: the deterministic generative corpus per grammar (grammar-gen), plus a TS
// conformance stride sample when the corpus is present.
//   node test/cst-match-totality.ts
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createParser, type CstNode } from '../src/interpreter/interpreter.ts';
import { generateInputs } from './grammar-gen.ts';

const GRAMMARS = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'yaml', 'html', 'xml', 'gitconfig'];

let nodes = 0;
let misses = 0;
const samples: string[] = [];

function checkTree(n: CstNode, src: string, matchers: Record<string, (n: never, src: string) => { arm: string }>, tag: string): void {
  const m = matchers[n.rule];
  if (m !== undefined) {
    nodes++;
    try {
      m(n as never, src);
    } catch (e) {
      misses++;
      if (samples.length < 10) {
        samples.push(`${tag} ${n.rule} @${n.offset}..${n.end} «${src.slice(n.offset, Math.min(n.end, n.offset + 50)).replace(/\n/g, '\\n')}» — ${(e as Error).message.slice(0, 60)}`);
      }
    }
  }
  for (const c of n.children) if ('rule' in c) checkTree(c, src, matchers, tag);
}

for (const name of GRAMMARS) {
  const grammar = (await import(`../${name}.ts`)).default;
  const matchers = (await import(`../${name}.cst-match.ts`)).MATCHERS;
  const parser = createParser(grammar);
  let parsed = 0;
  for (const input of generateInputs(grammar, { depth: 5, nestDepth: 5, cap: 7, fuzzRounds: 250, maxInputs: 1500, seed: 5 })) {
    let root: CstNode;
    try { root = parser.parse(input.text); } catch { continue; }
    checkTree(root, input.text, matchers, name);
    parsed++;
  }
  console.log(`${name.padEnd(18)} inputs parsed: ${parsed}`);

  if (name === 'typescript') {
    const corpus = '/tmp/ts-repo/tests/cases/conformance';
    if (existsSync(corpus)) {
      const files: string[] = [];
      (function walk(d: string) {
        for (const e of readdirSync(d)) {
          const p = join(d, e);
          if (statSync(p).isDirectory()) walk(p);
          else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) files.push(p);
        }
      })(corpus);
      files.sort();
      const stride = Math.max(1, Math.floor(files.length / 300));
      let parsed2 = 0;
      for (let i = 0; i < files.length; i += stride) {
        const src = readFileSync(files[i], 'utf-8');
        let root: CstNode;
        try { root = parser.parse(src); } catch { continue; }
        checkTree(root, src, matchers, 'ts-corpus:' + files[i].split('/').pop());
        parsed2++;
      }
      console.log(`${'ts-corpus'.padEnd(18)} corpus files parsed: ${parsed2}`);
    }
  }
}

console.log(`nodes matched: ${nodes}, misses: ${misses}`);
for (const s of samples) console.log('  ', s);
if (misses > 0) {
  console.error('✗ generated destructurers are not total over real CSTs');
  process.exit(1);
}
console.log('✓ every CST node destructures through its generated matcher');
