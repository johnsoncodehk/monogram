// node --import ./study/rt-hook.ts …: every family printFns prints is first printed as algo-TS and read
// back, and the READ-BACK Fns are what get printed (the emission then comes from the source form).
import { getParser, readSource, toSource } from './algo-src.ts';
await getParser(new URL('..', import.meta.url).pathname);
let n = 0;
(globalThis as any).__algoRoundTrip = (fns: any[], records: any[]) => { n++; return readSource(toSource(fns, records), {}, `family${n}`).fns; };
process.on('exit', () => { if (process.env.RT_VERBOSE) console.error(`algo-TS round trips: ${n}`); });
