// Whether every cycle of an emitted TypeScript parser's functions passes a call counted for the nesting limit, read from the emitted text and
// not from the plan (parser-ir.ts depthPlan). The nesting limit rests on it, and that no nesting doubles the work: only the counted calls keep
// what they came to (kept-calls.ts), so a cycle past them reads its text again at every level with every tree right.
//
// Three ways back are no nesting: an operator's operand at a higher power than its own (OP_ROW: at most as deep as there are powers), a token
// read once more with its slash taken the other way, and a target inside a target read again as a pattern (_twinForm: inside what a counted call
// has just read, so no deeper than that went).
const COUNTED = /\((?:\(--_bud >= 0 \|\| _deep\(1\)\) && |--_bud >= 0 \? )_lv\(/g;
/** The cycles found, and how many calls are counted. */
export function uncountedCycles(ts: string): { cycles: string[]; counted: number } {
  const body = new Map<string, string>();
  for (const m of ts.matchAll(/^(?:export )?function (\w+)[^\n]*\{\n([\s\S]*?)^\}/gm)) body.set(m[1]!, m[2]!);
  for (const m of ts.matchAll(/^function (\w+)[^\n]*?\{(.*)\}$/gm)) if (!body.has(m[1]!)) body.set(m[1]!, m[2]!);
  for (const m of ts.matchAll(/^const (\w+) = \([^\n]*=> (.*)$/gm)) if (!body.has(m[1]!)) body.set(m[1]!, m[2]!);
  // The lexer calls itself for a template's hole, and no rule; a kept call is made by callRun, for a counted one.
  for (const n of [...body.keys()]) if (/^(re)?lex|^scan|^windowRelex|^undo$|^ended$/i.test(n) || n === 'callRun' || n === '_twinForm') body.delete(n);
  let counted = 0;
  const calls = new Map<string, Set<string>>();
  for (const [n, text] of body) {
    let b = text.replace(/\/\/[^\n]*/g, '').replace(/'(?:[^'\\]|\\.)*'/g, "''"), out = '', from = 0;
    for (const m of b.matchAll(COUNTED)) {
      let k = m.index + m[0].length;
      for (let d = 1; d > 0; k++) d += b[k] === '(' ? 1 : b[k] === ')' ? -1 : 0;
      out += b.slice(from, m.index); from = k; counted++;
    }
    b = (out + b.slice(from)).replace(/\b\w+_bp\w*\(info >>> \d+ & \d+\)/g, '').replace(/demand\(1\)\) return \w+_nudW\(\w*\)/g, '');
    calls.set(n, new Set([...b.matchAll(/\b\w+(?=\()|\b\w+\b(?=[,)])/g)].map((m) => m[0]).filter((x) => body.has(x))));
  }
  const cycles: string[] = [], state = new Map<string, 1 | 2>(), path: string[] = [];
  const go = (n: string): void => {
    state.set(n, 1); path.push(n);
    for (const x of calls.get(n)!) if (state.get(x) === 1) cycles.push([...path.slice(path.indexOf(x)), x].join(' > ')); else if (!state.has(x)) go(x);
    state.set(n, 2); path.pop();
  };
  for (const n of body.keys()) if (/^parse\w*W$/.test(n) && !state.has(n)) go(n);
  return { cycles, counted };
}
/** The parser with one counted call (the n-th) made without counting: what the check must find. */
export const uncount = (ts: string, n = 0): string => { let i = 0; return ts.replace(COUNTED, (m) => (i++ === n ? '(true && (' : m)); };
