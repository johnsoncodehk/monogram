// node go-ir.ts <callgrind.out> [--functions]: the Go target's instruction count of one parse from a
// Callgrind output of go-main.go's count-* modes (run with --compress-strings=no --compress-pos=no).
// Prints "ir=<total minus map lookups> total=<total> mapir=<map lookups' instructions>
// mapcalls=<calls into the map runtime>"; --functions prints every function's own instructions,
// --map-callers every function that calls into the map runtime, with its number of calls.
//
// Why the map runtime is counted: a Go map's hash seed is random per process, so the instructions
// of one lookup (its probe sequence, its false h2 matches, the key comparisons they cost) differ
// from run to run (measured: up to 0.5% of a parse of checker.ts between two runs of one binary),
// while the number of lookups does not. `mapir` is the inclusive cost of every call from outside the
// map runtime into it (a lookup switches no stack, so Callgrind's inclusive cost of that call is
// exact) and `mapcalls` the number of those calls made from the parser's own code (package parser); the profile reports `total` and requires
// mapcalls = 0 for it to repeat (the parse path of the typescript grammar reads no map).
import { readFileSync } from 'node:fs';

const [file, flag] = process.argv.slice(2);
// --memory-apart (the edit sessions, run.sh phase edit-sessions): `ir` is the total minus the own
// instructions of the Go runtime's memory management (MEMORY below: malloc's paths, the page
// allocator, spans, stack growth, the OS mappings), printed apart as `memir`. A session allocates as it
// goes (GOGC=off: nothing is reused), and how many instructions the page allocator's search takes
// depends on the address layout of the process, not on the code: measured on one binary, two runs of
// a session differed by up to 1.5% of opening a document, all of it in these functions. The
// allocations themselves are counted exactly beside it (go-edit.go: heap objects and bytes).
const MEMORY = /^runtime\.(\(\*(pageAlloc|pallocBits|pageBits|pallocData|scavengeIndex|scavChunkData|pageCache|mheap|mcache|mcentral|mspan|addrRanges|fixalloc|linearAlloc|moduledata|sysMemStat|unwinder|stackScanState|consistentHeapStats|limiterEvent|spanInlineMarkBits|spanSet|timeHistogram)\)\.|mallocgc|nextFreeFast|persistentalloc|mergeSummaries|step$|pcvalue|adjust|addrRange\.|makeAddrRange|memclrNoHeapPointers|sys[A-Z]|setVMAName|mmap|lock2|unlock2|lockWithRank|copystack|newstack|morestack|findfunc|funcInfo|gentraceback|stackalloc|stackfree|stackcache|systemstack|publicationBarrier|heapSetType|deductAssistCredit|nextSample|profilealloc|casgstatus|clone)/;
if (!file) throw new Error('usage: go-ir.ts <callgrind.out> [--functions]');
const MAP_RUNTIME = /^(internal\/runtime\/maps\.|runtime\.(mapaccess|mapassign|mapiter|memhash|strhash|aeshash|typehash)|aeshashbody)/;
const self = new Map<string, number>();
const callers = new Map<string, number>();
let fn = '', cfn = '', afterCalls = false, intoMap = false, total = NaN, mapcalls = 0, mapir = 0;
for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (line.startsWith('fn=')) { fn = line.slice(3).replace(/^\(\d+\)\s*/, ''); continue; }
  if (line.startsWith('cfn=')) { cfn = line.slice(4).replace(/^\(\d+\)\s*/, ''); continue; }
  if (line.startsWith('calls=')) {
    afterCalls = true;
    intoMap = MAP_RUNTIME.test(cfn) && !MAP_RUNTIME.test(fn);
    // Counted: calls from the parser's own code only. A call made by the runtime (another runtime
    // function reaching a map helper) is not a lookup the parser asked for, and its number can
    // depend on the hash seed (PR #146: 96,332 / 95,966 on one binary).
    if (intoMap && fn.startsWith('consumer/parser.')) {
      const n = +line.slice(6).split(/\s+/)[0]!;
      mapcalls += n;
      callers.set(fn, (callers.get(fn) ?? 0) + n);
    }
    continue;
  }
  if (line.startsWith('totals:') || line.startsWith('summary:')) { if (Number.isNaN(total)) total = +line.split(/\s+/)[1]!; continue; }
  if (/^[+-]?\d/.test(line)) {
    const ir = +line.split(/\s+/)[1]!;
    // A cost line right after calls= is the call's inclusive cost (the callee's own lines carry it).
    if (afterCalls) { afterCalls = false; if (intoMap) mapir += ir; continue; }
    if (Number.isFinite(ir)) self.set(fn, (self.get(fn) ?? 0) + ir);
  }
}
if (!Number.isFinite(total)) throw new Error('no totals in ' + file);
let sum = 0;
for (const n of self.values()) sum += n;
if (sum !== total) throw new Error(`${file}: own costs sum to ${sum}, totals say ${total}`);
if (flag === '--map-callers') for (const [f, n] of [...callers].sort((a, b) => b[1] - a[1])) console.log(n, f);
else if (flag === '--functions') for (const [f, n] of [...self].sort((a, b) => b[1] - a[1])) console.log(n, f);
else if (flag === '--memory-apart') {
  let memir = 0;
  for (const [f, n] of self) if (MEMORY.test(f.replace(/'\d+$/, ''))) memir += n;
  console.log(`ir=${total - memir} total=${total} memir=${memir} mapcalls=${mapcalls}`);
} else console.log(`ir=${total - mapir} total=${total} mapir=${mapir} mapcalls=${mapcalls}`);
