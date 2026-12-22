// The frozen lexer baseline (test/golden/lexer/, see lexer-verify.ts) as an oracle: the
// expected token stream — [type, offset, length, flags] per token — or the lex error message
// for an input the golden recorded.
import { readdirSync, readFileSync } from 'node:fs';

type Golden = { spec: { name: string | null }; types: string[]; cases: [string, number[] | string][] };
export type Stream = [string, number, number, number][] | { error: string };

const DIR = new URL('./golden/lexer/', import.meta.url);
const byName = new Map<string, Golden[]>();
// a regex, not endsWith of a string: test/gate-deps.ts reads a bare suffix as every root file that has it
for (const f of readdirSync(DIR).filter((f) => /\.json$/.test(f))) {
  const g = JSON.parse(readFileSync(new URL(f, DIR), 'utf8')) as Golden;
  const k = g.spec.name ?? '';
  byName.set(k, [...(byName.get(k) ?? []), g]);
}

export function goldenStream(grammarName: string, src: string): Stream | undefined {
  const gs = byName.get(grammarName) ?? [];
  if (gs.length !== 1) throw new Error(`expected one lexer golden for ${grammarName}, found ${gs.length}`);
  const hit = gs[0].cases.find(([s]) => s === src);
  if (!hit) return undefined;
  const want = hit[1];
  if (typeof want === 'string') return { error: want };
  const out: [string, number, number, number][] = [];
  for (let i = 0; i < want.length; i += 4) out.push([gs[0].types[want[i]], want[i + 1], want[i + 2], want[i + 3]]);
  return out;
}
