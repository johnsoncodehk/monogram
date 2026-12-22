// node yaml-input.ts <out dir>: the profile's YAML input, services.yaml, for the edit sessions
// (test/bench-targets/edit-sessions.ts). Generated text, not a real file: the locked npm packages hold no YAML document of this
// size. 350 entries (103 KB) of the shapes a configuration file has: nested block mappings, a sequence of mappings, flow
// collections, quoted and plain scalars, a trailing comment, a block scalar. The interpreter (yaml.ts) must accept it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createParser } from '../../src/interpreter/interpreter.ts';
import grammar from '../../yaml.ts';

const ENTRIES = 350;
const words = ['alpha', 'beta', 'gamma', 'delta', 'release', 'worker', 'cache', 'metrics', 'gateway', 'billing'];
let text = '# services\n';
for (let i = 0; i < ENTRIES; i++) {
  const a = words[i % 10], b = words[(i * 7 + 3) % 10];
  text += `${a}-${i}:\n  name: "${a} ${b}"\n  image: registry.example.com/${b}/${a}:1.${i % 17}.${i % 5}\n  ports: [80, ${8000 + i}]\n  labels: { tier: ${b}, owner: 'team-${i % 9}' }\n`
    + `  env:\n    - name: MODE_${i}\n      value: fast and ${b}\n    - name: LEVEL\n      value: ${i % 4} # default\n  script: |\n    run --id ${i}\n    echo ${a}\n\n`;
}
const dir = process.argv[2];
if (!dir) throw new Error('usage: yaml-input.ts <out dir>');
createParser(grammar).parse(text);
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/services.yaml`, text);
console.log(`services.yaml: ${Buffer.byteLength(text)} bytes`);
