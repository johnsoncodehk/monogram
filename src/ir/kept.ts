// WHAT IS KEPT, AND WHAT IT HOLDS: every result of a parse that is used again (by a later attempt of the same parse, or after an edit), with an answer
// for every input a rule can read (reads.ts Input). A result is right to use again only while everything it was computed from is the same, so a
// kept thing that does not hold an input is refused for a grammar whose rules read it there (checkKept, at the end of portableIR), and a new input does
// not compile until each of them has answered. The switches that put an input in an emitted key are these answers (inKey), not decisions beside them.
//
// Asked of what is kept, not of the rule around it: a site of the failure memo is a list of steps (readsOfBody). And asked of ALL of it: the plan's marks,
// the ones a printer makes a kept thing of (a memo site's number, a row's id, a rule with kept ends, a re-bind's literal, a shared start's length), have
// the type `Kept`, which only `keep` gives, and `keep` takes the steps. So no list of the kept things is written here, to miss one.
//
// What this cannot see: a key that is said to hold an input and compares it wrongly; a reason below that is not true; and the engine's own state, which no
// rule reads (repairs, bars and probes of the recovering parse, the tables' sizes, the builder). Kept outside the rules, so not here: the tokens an edit
// keeps (lex-family.ts LookPlan), the bracket matches and the token lists of slash forms (facts of one token list), the lexer error a run's tokens
// stop at (the text's own only while the run demands no slash form and the lexing was not cut: relex-family.ts THE CUT), the interpreter's memo
// (interpreter.ts ctxObserve: the word alone, from the grammar).
import { hasAdjacentSteps, hasCtxSteps, type ParserIR } from './parser-ir.ts';
import { readsOf, readsOfBody, type Before, type Body, type Input, type Inside, type Reads } from './reads.ts';

/** How a kept thing holds an input: `key`: compared when it is asked for, in a grammar `key` is true of (more: grammars in which that is more than its
 *  bodies read: a compare too many, never a wrong result. Without them, instructions of a parse of real TSX move by 0.02 % at most); `extent`: it lies in what the thing's parse examined, and that is unchanged; `fixed`: it cannot change while the thing is kept;
 *  `why`: it can, and that is no matter. null: not held, so a body that reads it is refused. */
export type Held = { key: (ir: ParserIR) => boolean; more?: string } | { extent: string } | { fixed: string } | { why: string } | null;
export type Answers = {
  /** Where it is made, written and asked for. */
  at: string;
  before: { [I in Before]: Held };
  inside: { [I in Inside]: Held };
};
/** The stores whose things the planner marks one by one (keep), and those that keep any rule of the plan. */
export type Marked = 'rows' | 'entry' | 'failmemo' | 'calls' | 'start' | 'rebind' | 'picks';
const ANY_RULE = ['tree', 'native', 'outcomes'] as const;
export type Store = Marked | (typeof ANY_RULE)[number];

declare const ASKED: unique symbol;
/** A mark of the plan that stands for a kept thing. */
export type Kept<T> = T & { readonly [ASKED]: true };
export type KeptBody = { store: Marked; body: Body };
/** Makes a mark, from the steps whose run the kept thing stands for. */
export type Keep = <T extends string | number>(store: Marked, mark: T, body: Body) => Kept<T>;
export function keeper(): { keep: Keep; kept: KeptBody[] } {
  const kept: KeptBody[] = [];
  return { kept, keep: (store, mark, body) => { kept.push({ store, body }); return mark as Kept<typeof mark>; } };
}
/** Another mark of the thing `of` marks: its row id beside its rule. */
export const keptAs = <T extends string | number>(_of: Kept<string>, mark: T): Kept<T> => mark as Kept<T>;
export const callOf = (name: string): Body => ({ name, steps: [{ t: 'rule', name }] });

// (parser-ir.ts imports this module: what the tables below name of it is asked in a call, never while the module loads)
const always = (): boolean => true;

// Within one parse: one text, one goal, one token list (another one, lexed under a slash demand, has another log: `demands`).
const LIST: Held = { fixed: 'one token list' };
const RUN = { text: { fixed: 'one text' }, source: { fixed: 'one text' }, again: LIST, line: LIST, gap: LIST, flag: LIST, node: { fixed: 'made in the run itself' } } satisfies Answers['inside'];
const PARSE = { goal: { fixed: 'one parse, one goal' }, line: LIST, gap: LIST, flag: LIST, node: null, power: null } satisfies Partial<Answers['before']>;

// Between edits: a row stands while its first token and all its parse examined are the old ones (reuse-family.ts siteSeek; relex-family.ts relexAlign).
const EXT: Held = { extent: 'the tokens up to the row\'s ext and the text between them lie outside the edit' };
const ROW = {
  before: {
    goal: { fixed: 'one document, one goal' }, name: null, power: null, node: null, levels: { key: always },
    demands: { fixed: 'a parse that made one keeps no rows (siteEnd)' },
    // (what the alignment compares of the first token)
    line: { key: always }, flag: { key: always }, gap: { key: (ir) => hasAdjacentSteps(ir) },
  },
  inside: { text: EXT, source: EXT, again: EXT, line: EXT, gap: EXT, flag: EXT, node: EXT },
} satisfies { before: Omit<Answers['before'], 'word'>; inside: Answers['inside'] };

export const KEPT: Record<Store, Answers> = {
  // A document's rows for the calls in repetitions (parser-ir.ts SitePlan). (A rule that reads what is null here is no site: planSites asks unheld.)
  rows: {
    at: 'reuse-family.ts siteSeek, siteRow', inside: ROW.inside,
    before: { ...ROW.before, word: { key: (ir) => ir.sites!.word, more: 'arrowjs attrdialect card elementdialect minijs regexjs tagtokdialect templatejs textdialect: a site that reaches a Pratt rule (planSites)' } },
  },
  // ... and for the iterations of the entry repetition.
  entry: {
    at: 'reuse-family.ts siteSeek, siteRow', inside: ROW.inside, before: { ...ROW.before, word: { fixed: 'the entry rule runs under the constant 0' } },
  },
  // A broken text's whole tree (of the entry, or of an extra one) over an edit inside one token.
  tree: {
    at: 'relex-family.ts relexHeld; `stay` in the total document',
    before: { word: { fixed: 'the whole text' }, goal: { fixed: 'one document, one goal' }, name: { fixed: 'the whole text' }, power: { fixed: 'the whole text' }, levels: { fixed: 'the same tokens' }, demands: { fixed: 'a parse that made one keeps no tree' }, line: { key: always }, gap: { key: always }, flag: { key: always }, node: { fixed: 'the whole text' } },
    inside: {
      text: { why: 'relexHeld refuses the tokens whose text a parse reads (text-reads.ts: each function that does)' },
      source: { why: 'as text; and a parse that asked lgSig keeps no tree' },
      again: { fixed: 'the same tokens' }, line: { key: always }, gap: { key: always }, flag: { key: always }, node: { fixed: 'the same tokens' },
    },
  },
  // Attempts that failed (parser-ir.ts planFailMemo): an arm, a led, what is left of arms that begin alike, a template, a body inside an arm.
  failmemo: {
    at: 'candmemo.algo.ts cfmIn, cfmNo, cfmHit', inside: RUN,
    before: {
      ...PARSE, levels: { key: always }, demands: { key: (ir) => ir.slash !== undefined },
      word: { key: (ir) => hasCtxSteps(ir), more: 'card envtpl freetext stage templatejs unilits (the TypeScript target compares it in every grammar)' },
      name: { key: (ir) => ir.container !== null, more: 'javascriptreact typescriptreact tagtokdialect' },
    },
  },
  // What the counted calls came to (kept-calls.ts), in the failure memo's store: a match with its node, or a failure.
  calls: {
    at: 'candmemo.algo.ts cfmKept', inside: RUN,
    before: {
      ...PARSE, power: { key: always }, levels: { key: always }, demands: { key: (ir) => ir.slash !== undefined },
      word: { key: (ir) => hasCtxSteps(ir), more: 'the TypeScript target compares it in every grammar' }, name: { key: (ir) => ir.container !== null },
    },
  },
  // The failure of a start two leds share: the second is not tried. (Asked right after the first, which put the word, the register and the levels back.)
  start: {
    at: 'candmemo.algo.ts cfmPassed, cfmRetry', inside: RUN,
    before: { ...PARSE, word: { fixed: 'put back' }, name: { fixed: 'put back' }, levels: { fixed: 'put back' }, demands: { key: (ir) => ir.slash !== undefined } },
  },
  // The greedy operand of a re-bind, and the literal after it.
  rebind: {
    at: 'rebind.algo.ts rbLedIn', inside: RUN,
    before: {
      ...PARSE, name: null, demands: { fixed: 'another token list begins another epoch (rbmNew)' },
      word: { key: (ir) => hasCtxSteps(ir), more: 'ledstarts (Go and TypeScript compare it in every grammar)' },
      levels: { why: 'a hit counts none, so the nesting limit can lie one level further for such a text; an edited document and a fresh one agree on it (docs/CORRECTNESS.md)' },
    },
  },
  // The ends of recognized rules (ParserIR.memo).
  picks: {
    at: 'pick.algo.ts pickHit, pickKeep', inside: RUN,
    before: { ...PARSE, name: null, demands: { fixed: 'kept over one token list' }, word: { key: (ir) => hasCtxSteps(ir) }, levels: { key: always } },
  },
  // The recovering parse's native calls, and its interpreted rules.
  native: {
    at: 'recovery-family.ts riNat', inside: RUN,
    before: { ...PARSE, name: null, power: { key: always }, levels: { key: always }, demands: { key: (ir) => ir.slash !== undefined }, word: { key: always } },
  },
  outcomes: {
    at: 'recovery-family.ts riMemo', inside: RUN,
    before: { ...PARSE, name: { key: (ir) => ir.container !== null }, power: { key: always }, levels: { key: always }, demands: { key: (ir) => ir.slash !== undefined }, word: { key: always } },
  },
};

const SAYS: Record<Input, string> = {
  word: 'the context word', goal: 'the goal', name: 'the inherited element-name register', demands: 'the slash forms demanded before it', power: 'the binding power asked for', levels: 'the levels left of the nesting limit',
  line: 'the line break before a token', gap: 'the space before a token', flag: 'the comment marks before a token', node: 'the form of the node before it', text: 'a token\'s text', source: 'the source text', again: 'tokens parsed again',
  unknown: 'something reads.ts does not know',
};
/** The first input `r` reads that a kept thing does not hold, with the way to it; none: null. Without `ir` (sites are being planned) a key counts as holding. */
export function unheld(k: Answers, r: Reads, ir?: ParserIR): { input: Input; what: string; way: string } | null {
  for (const [at, answers] of [[r.before, k.before], [r.inside, k.inside]] as [Map<Input, string>, Partial<Record<Input, Held>>][]) for (const [input, way] of at) {
    const a = answers[input] ?? null;
    if (a === null || ('key' in a && ir !== undefined && !a.key(ir))) return { input, what: SAYS[input], way };
  }
  return null;
}
/** Refuses a plan in which something is kept that reads what it does not hold. */
export function checkKept(ir: ParserIR, table: Record<Store, Answers> = KEPT): void {
  const rules = readsOf(ir), any = ir.rules.map((r) => callOf(r.name));
  for (const { store, body: b } of [...ir.kept, ...ANY_RULE.flatMap((store) => any.map((body) => ({ store, body })))]) {
    const k = table[store], no = unheld(k, readsOfBody(ir, rules, b), ir);
    if (no !== null) throw new Error(`portable: ${store} (${k.at}) keeps ${b.name}, which reads ${no.what} (${no.way}), and does not hold it: such a parser could give a wrong tree. The generator lacks this, the grammar is not at fault (src/ir/kept.ts)`);
  }
}
/** Whether the emitted key of a kept thing holds an input. */
export const inKey = (ir: ParserIR, store: Store, input: Before): boolean => { const a = KEPT[store].before[input]; return a !== null && 'key' in a && a.key(ir); };
