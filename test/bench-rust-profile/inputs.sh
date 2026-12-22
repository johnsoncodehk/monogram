#!/usr/bin/env bash
# The profile's inputs, everything a measured parser reads, into <out>:
#   test/bench-rust-profile/inputs.sh <harness tree> <shape tree> <out>
# <harness tree> holds the scripts that make them and its node_modules; <shape tree>'s TypeScript
# target decides the covered part of the shape row's inputs (shape-inputs.ts). emit.sh makes the
# measured ones; same-bytes.ts makes A's own beside them to compare. A covered part that could not be
# made is not fatal: <out>/FAILED.shapecov says so and the summary lists the row as NOT RUN.
set -euo pipefail
T=$1; S=$2; IN=$3
H=$T/test/bench-rust-profile
TS_REPO_SHA=${TS_REPO_SHA:-6fbce89821d93a5b761581d9ac540455f38e9acb}
mkdir -p "$IN"
cp "$T/node_modules/tsc-oracle/lib/typescript.d.ts" "$IN/typescript.d.ts"
cp "$T/node_modules/tsc-oracle/lib/typescript.js" "$IN/typescript.js"
echo "typescript npm: $(node -p 'require(process.argv[1]).version' "$T/node_modules/tsc-oracle/package.json")"
for f in checker.ts parser.ts; do
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/microsoft/TypeScript/$TS_REPO_SHA/src/compiler/$f" -o "$IN/$f"
done
# Same gen-tm.ts and typescript.ts as the benchmark (its variant B tree, 2632c2c).
git -C "$T" show 2632c2c:src/gen-tm.ts > "$IN/gen-tm.ts"
git -C "$T" show 2632c2c:typescript.ts > "$IN/typescript.ts"
node "$T/test/bench-rust-oxc/synth2mb.ts" "$IN/synth2mb.ts"
node "$H/synth-nonascii.ts" "$IN/nonascii.ts"
# Dense one-byte tokens with no trivia: one token per input byte, the most a lexer can emit.
node -e 'require("fs").writeFileSync(process.argv[1], ";".repeat(1 << 20))' "$IN/dense-semi.ts"
node -e 'require("fs").writeFileSync(process.argv[1], "a" + "+a".repeat(1 << 19) + ";")' "$IN/dense-plus.ts"
# The element inputs (TSX / JSX): the real element code of the pinned tsc corpus
# (element-inputs.ts says how they are chosen); TS_CASES is its tests/cases directory.
node "$H/element-inputs.ts" "${TS_CASES:-/tmp/ts-repo/tests/cases}" "$IN"
# TSX as people write it: whole files of real React code (real-input.ts says which).
node "$H/real-input.ts" "$IN"
# The control: gen-tm.ts (plain TypeScript, no element) through the typescriptreact parser. Against
# gen-tm.ts through the typescript one it is what the element machinery costs code outside elements.
cp "$IN/gen-tm.ts" "$IN/gen-tm.tsx"
# The HTML inputs (html-inputs.ts says where each comes from and why three): text and attributes,
# raw-text elements, small elements. They are generated from files of the locked npm packages.
node "$H/html-inputs.ts" "$IN"
# The YAML input (yaml-input.ts): read by the edit sessions alone.
node "$H/yaml-input.ts" "$IN"
# The edit sessions, resolved against these inputs.
node "$T/test/bench-targets/edit-sessions.ts" "$IN" "$IN/sessions.tsv" | tee "$IN/sessions.txt"
# The covered parts <input>.cov.ts / .cov.tsx of the shape row (run.sh, phase shape).
SHAPE_INPUTS="checker.ts parser.ts gen-tm.ts typescript.ts"
[ ! -f "$S/test/fixtures/shape-tsc-tsx.ts" ] || SHAPE_INPUTS="$SHAPE_INPUTS jsx-corpus.tsx gen-tm.tsx real.tsx"   # (a tree older than the shape of TSX)
(cd "$IN" && NODE_OPTIONS="--max-old-space-size=${PROFILE_NODE_HEAP_MB:-6144} ${NODE_OPTIONS:-}" timeout -k 10 "${PROFILE_CMD_TIMEOUT:-180}" node --stack-size=7000 "$H/shape-inputs.ts" inputs "$S" $SHAPE_INPUTS) | tee "$IN/shapecov.txt" || touch "$IN/FAILED.shapecov"
