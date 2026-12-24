# Recorder: what does a kept result really read?

A tool to run by hand, on this branch only; it is not a gate and is not meant to land.
It rewrites an emitted TypeScript parser with recovery so that every read of an engine variable or a token is recorded while a result is made that a store keeps (rows, repair outcomes, native answers, failure memo, recognize picks).
Check 1: each input read is in the store's key or extent (`KEPT` in check.ts). Check 2: what was read has the same value when the result is served. Check 3: no call reads a variable that an earlier call left behind.
Every tree is compared with the untouched parser's. It sees only what a text reaches, and only TypeScript; it depends on the printed form of the parser, so a new form may need a line in rewrite.ts.
Run it when a store is added or a key changes: `mkdir -p /tmp/r/rec && node recorder/emit.ts /tmp/r html.ts && node recorder/rewrite.ts /tmp/r/html.ts /tmp/r/rec/html.ts none`,
then `node --stack-size=3900 recorder/run.ts /tmp/r/rec/html.ts /tmp/r/html.ts html --cpu=20 --out=/tmp/r/html.txt --json=/tmp/r/html.json && node recorder/check.ts /tmp/r/html.json`. `--deep` adds texts nested to the limit.
To see it fail, replace `none` with `extent` or `word-code`, or give check.ts `--without=<store>:<input>`.
Last full run, master of 2026-12-24: 44 grammars, 213,602 texts, 853,940 edits; checked again with the exceptions below, the only alarms are `picks _bud` (yaml, nestedentry), a real fault.
The 29 exceptions of except.json (an input with + is the engine's own, not the grammar's):

| store | input | functions | why it is no alarm |
|---|---|---|---|
| outcomes | +count | all | Counters of work and of repairs, compared only with their own value before the run (a replay raises _rm[12] itself). Nothing decides by the absolute number but the limit of attempts, which is +bars. |
| outcomes | +store | all | The native answers have a key of their own; what an answer's run read is added to the run that is served it, so it is checked there. |
| rows | source | kpLex, relexWin, rxNone | A parse that lexed again behind a slash gives its rows to nobody (_mt !== null: st.tb = null). Checked: check 2, lexed again. |
| rows | lexer | all | As rows, source: with an empty log there is nothing to read in it. Checked: check 2, lexed again. |
| rows | +mode | rxNone | As rows, source. |
| door | _cfb | all | The buckets are cleared by cfmDrop at the start of a run, record by record up to cfmN. |
| door | _cfr | all | As _cfb: cfmDrop reads the records it clears. |
| door | cfmN | all | As _cfb: the number of records to clear. |
| door | _gid | all | A number that only grows: two demands of one parse get different ones wherever it starts. |
| door | _gm | all | relexCarried copies a token before it changes it where this is not null: a copy more, never another value. (A total document lexes before its door.) |
| door | _hs | all | A buffer used again; a slot is written before it is read. Checked: filled with other values between two calls. |
| door | _sp | all | As _hs. |
| door | _sIv | all | As _hs. |
| outcomes | +bars | all | (check 2 only) Kept across attempts: riMoBarsSame compares the bars the run could see, not their number. The recorder does not repeat that comparison. |
| door | _bm | all | bmOpen sets back every cell its log names. Checked: between two calls no other cell is set. |
| door | _bmLog | all | As _bm: the list of cells to set back. |
| door | rbmEpoch | all | The generation: only grows, 0 again at 2^31 with the cells cleared. |
| door | _tq | all | Read with _tf, which a run starts at -1; written with it. |
| door | _mm | all | As _rbm, with _pkEpoch. |
| door | _pkEpoch | all | As rbmEpoch. |
| outcomes | node | riNud | _finOff, read for the place of the repair made right before. Checked by reading: riNud reads it after riErrTok, and uses it only where riErrTok has just written it (oke). |
| outcomes | +cut | riNudArm | _rm[13]. Saved and put back around a cut arm (recovery-family.ts, cuts: cf0); the arm's own value is set before it is used. So its value at the start decides nothing. |
| outcomes | +before | enPeekWide | riKidBefore reads the kinds of tokens before the start. The outcomes are of one parse of one token list: the key holds the place and the list's length, and a changed list drops them (ME_MK, enGen). lane/recovery-one-token keeps a tree across edits: it needs its own answer. |
| * | builder | all | One builder for a parse and for a document. Checked: check 2 compares the variable at every serving. |
| * | order | all | The number of nodes, rows and marks before the run: the run puts its own on top of them, and rows count from their first. Checked: every tree equals the untouched parser's. |
| * | +mode | all | Which forms run (recording, re-bind, recovering). Checked: check 2 compares each of them at every serving. |
| * | source | all | The text is the same for the life of an entry. Checked: check 2, otherText. |
| * | goal | all | One goal for a parse and for a document. Checked: check 2 compares the variable at every serving. |
| * | +fail | tplCooked | tplCooked reads the farthest refused piece only to raise it. Read by rejectOf after a strict run, which starts it at -1; a row whose run could decide it is not kept (_site: _tf + 1 < ext). |
