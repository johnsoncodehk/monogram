// The interpreter beside one without start sets, for the gate start-sets and the nightly random run (test/random-parts.ts).
import type { Grammar } from '../src/grammar/types.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { canon, errText } from './portable-harness.ts';

export type Parser = ReturnType<typeof createParser>;
/** The interpreter as it ships, and one that tries every rule and arm everywhere. */
export function withAndWithoutSets(g: Grammar): [Parser, Parser] {
  const sets = createParser(g);
  process.env.MONOGRAM_START_SETS = '0';
  try { return [sets, createParser(g)]; } finally { delete process.env.MONOGRAM_START_SETS; }
}
/** A text's tree, or the error as where the parse stopped: the place it names says how far the arms tried came, and more are tried without sets. */
export const readBy = (p: Parser, src: string, options: { goal?: string; entry?: string } = {}): string => {
  try { return canon(p.parse(src, options)); }
  catch (e) { return (e as { stopped?: string }).stopped ?? `${errText(e)} @${(e as { offset?: number }).offset}`; }
};
