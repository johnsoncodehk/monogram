// PROBE (reading aid): do the EMITTED parsers (portable IR) take the probe grammar, as the interpreter does?
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
const g = (await import('./vue-template.grammar.ts')).default;
try { const out = emitParser(g, tsTarget); console.log('emitted', typeof out === 'string' ? out.length : Object.keys(out as object)); }
catch (e) { console.log('REFUSED:', (e as Error).message.slice(0, 400)); }
