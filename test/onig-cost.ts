// onig-cost.ts: vscode-oniguruma with a COUNT of the work it does, so that a gate can say what a TextMate grammar costs
// on a text without reading a clock. The package's own onig.wasm is loaded with one added global: every straight run of
// instructions adds its length to it as it is executed. The count is the same on every machine and in every run.
// (Local moves, constants and block markers count nothing: a compiled module has no instruction for them.)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import onig from 'vscode-oniguruma';

class Reader {
  b: Uint8Array; p: number;
  constructor(b: Uint8Array, p = 0) { this.b = b; this.p = p; }
  u8(): number { return this.b[this.p++]!; }
  /** an unsigned LEB128 number */
  u(): number { let r = 0, s = 0, x: number; do { x = this.u8(); r += (x & 127) * 2 ** s; s += 7; } while (x & 128); return r; }
  skipLeb(): void { while (this.u8() & 128); }
}
const leb = (n: number): number[] => { const o: number[] = []; do { let x = n % 128; n = Math.floor(n / 128); if (n) x |= 128; o.push(x); } while (n); return o; };
/** a small non-negative number as signed LEB128 */
const sleb = (n: number): number[] => { const o = leb(n); if (o.at(-1)! & 64) { o[o.length - 1]! |= 128; o.push(0); } return o; };

/** The module with an exported mutable i64 global `__cost`. The global is added last, so no index in the module moves. */
function counted(bytes: Uint8Array): Uint8Array {
  const r = new Reader(bytes, 8), sections: { id: number; body: Uint8Array }[] = [];
  while (r.p < bytes.length) { const id = r.u8(), len = r.u(); sections.push({ id, body: bytes.subarray(r.p, r.p + len) }); r.p += len; }
  const section = (id: number) => { const s = sections.find(x => x.id === id); if (!s) throw new Error(`onig.wasm has no section ${id}`); return s; };
  // globals: `imported` + the module's own; the new one is next
  let imported = 0;
  { const q = new Reader(section(2).body);
    const limits = () => { if (q.u() & 1) q.u(); q.u(); };
    for (let n = q.u(); n--;) {
      for (let i = 0; i < 2; i++) { const l = q.u(); q.p += l; }
      const kind = q.u8();
      if (kind === 0) q.u(); else if (kind === 1) { q.u8(); limits(); } else if (kind === 2) limits(); else { q.p += 2; imported++; }
    } }
  const globals = section(6), gq = new Reader(globals.body), own = gq.u(), index = imported + own;
  globals.body = Uint8Array.from([...leb(own + 1), ...globals.body.subarray(gq.p), 0x7e, 1, 0x42, 0, 0x0b]);   // (mut i64) = 0
  const exports = section(7), eq = new Reader(exports.body), count = eq.u(), name = [...Buffer.from('__cost')];
  exports.body = Uint8Array.from([...leb(count + 1), ...exports.body.subarray(eq.p), name.length, ...name, 3, ...leb(index)]);
  const code = section(10), cq = new Reader(code.body), functions = cq.u(), out: Uint8Array[] = [Uint8Array.from(leb(functions))];
  const get = [0x23, ...leb(index)], set = [0x24, ...leb(index)];
  const free = new Set([0x01, 0x02, 0x1a, 0x20, 0x21, 0x22, 0x41, 0x42]);           // nop block drop local.* const
  const ends = new Set([0x00, 0x03, 0x04, 0x05, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f]);     // where a run ends: control flow
  for (let f = 0; f < functions; f++) {
    const size = cq.u(), end = cq.p + size, q = new Reader(code.body, cq.p), start = q.p;
    for (let n = q.u(); n--;) { q.u(); q.u8(); }
    const parts = [code.body.subarray(start, q.p)]; let from = q.p, run = 0;
    while (q.p < end) {
      const at = q.p, op = q.u8();
      if (ends.has(op)) {
        if (op === 0x04 || op >= 0x0c) run++;   // if and the branches are work; else, end, loop and unreachable are not
        parts.push(code.body.subarray(from, at)); from = at;
        if (run) { parts.push(Uint8Array.from([...get, 0x42, ...sleb(run), 0x7c, ...set])); run = 0; }
      } else if (!free.has(op)) run++;
      // the operands, to find the next instruction
      if ((op >= 0x02 && op <= 0x04) || op === 0x0c || op === 0x0d || op === 0x10 || (op >= 0x20 && op <= 0x26) || op === 0x41 || op === 0x42 || op === 0xd2) q.skipLeb();
      else if (op === 0x0e) { for (let k = q.u() + 1; k--;) q.u(); }
      else if (op === 0x11 || (op >= 0x28 && op <= 0x3e)) { q.skipLeb(); q.skipLeb(); }
      else if (op === 0x1c) { for (let k = q.u(); k--;) q.u8(); }
      else if (op === 0x3f || op === 0x40 || op === 0xd0) q.u8();
      else if (op === 0x43) q.p += 4;
      else if (op === 0x44) q.p += 8;
      else if (op === 0xfc) { const s = q.u(); if (s >= 8) { q.u(); if (s <= 14 && s % 2 === 0) q.u(); } }
      else if (op === 0xfd) throw new Error('onig.wasm holds SIMD instructions, which onig-cost.ts does not read');
    }
    if (from < end) parts.push(code.body.subarray(from, end));
    out.push(Uint8Array.from(leb(parts.reduce((s, p) => s + p.length, 0))), ...parts);
    cq.p = end;
  }
  code.body = Buffer.concat(out);
  return Buffer.concat([bytes.subarray(0, 8), ...sections.flatMap(s => [Uint8Array.from([s.id, ...leb(s.body.length)]), s.body])]);
}

/** Loads vscode-oniguruma (once per process, in place of `loadWASM`); the returned function reads the count so far. */
export async function loadCountedOnig(): Promise<() => number> {
  const bytes = readFileSync(createRequire(import.meta.url).resolve('vscode-oniguruma/release/onig.wasm'));
  let cost: WebAssembly.Global | undefined;
  await onig.loadWASM({ instantiator: async imports => {
    const { instance, module } = await WebAssembly.instantiate(counted(bytes) as BufferSource, imports ?? {});
    cost = instance.exports.__cost as WebAssembly.Global;
    return { instance, module };
  } });
  return () => Number(cost!.value);
}
