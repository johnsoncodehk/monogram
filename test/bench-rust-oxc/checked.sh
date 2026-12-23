#!/usr/bin/env bash
# Parse and report the syntax errors, both sides: monogram's Rust parser and oxc's, each alone and with the pass that finds
# the early errors (a name declared twice, `1 = x`, an undeclared `#name`). Usage, from the repo root:
#   test/bench-rust-oxc/checked.sh [rounds=9]
# Four rows: E = the parser emitted from javascript.ts with `checks`, its parse alone; Ec = the same and `check`;
# C = oxc's parser; Cc = the same and oxc_semantic with syntax-error checking. E and Ec are one program, so are C and Cc.
# All read JavaScript, as a script or a module (INPUTS), and report no error on what is timed.
# Beside the errors oxc's pass builds, for later use, a table of every node with its parent and scope, and the scopes, symbols and
# resolved references; `check` keeps nothing. oxc's parser finds a part of the early errors itself, monogram's none.
# So Ec against Cc is the comparison, not the passes against each other. Neither side reads regular-expression patterns.
#   SIDES="ours"            without oxc (what a change of the checks costs)
#   BENCH_MODE              fresh | reuse | once, as in run.sh (reuse: monogram's check works in kept memory too, `check_with`; oxc's
#                           SemanticBuilder takes sizes to start from but no memory to use again)
#   COUNTS=1                also instructions and cache misses (callgrind: one call with a new builder or arena, its drop included)
#   VERDICTS=1              also the verdicts on test262, which must be at /tmp/test262 (verdicts.ts)
set -euo pipefail
ROUNDS=${1:-9}
ulimit -s 1048576   # KB: the parsers recurse per nesting level, on the main thread
REPO=$(pwd); H=$REPO/test/bench-rust-oxc
W=${BENCH_WORK:-$REPO/../bench-checked}
OXC_TARGET=${OXC_TARGET_DIR:-$W/oxc-target}
SIDES=${SIDES:-ours oxc}
export BENCH_MODE=${BENCH_MODE:-reuse}
ONCE_RUNS=11
case $BENCH_MODE in fresh|reuse|once) ;; *) echo "BENCH_MODE must be fresh, reuse or once, not $BENCH_MODE"; exit 1;; esac
rm -rf "$W"; mkdir -p "$W/inputs" "$W/logs"

echo "=== environment"
lscpu | grep -E '^(Model name|L2 cache|L3 cache)' || true
rustc -V; node --version; echo "E = $(git log -1 --format='%h %s')"; echo "mode = $BENCH_MODE"

echo "=== build (cargo --release; the same [profile.release] on both crates)"
declare -A BIN
for s in $SIDES; do
  d=$W/$s; mkdir -p "$d/src"
  if [ "$s" = ours ]; then
    node "$H/checked-emit.ts" "$REPO" "$W/parser.rs"
    sed 's/@NAME@/mono-checked/' "$H/mono-Cargo.toml" > "$d/Cargo.toml"
    cat "$W/parser.rs" "$H/mono-checked.rs" "$H/checked-main.rs" > "$d/src/main.rs"
    (cd "$d" && RUSTFLAGS="-A warnings" cargo build --release -q)
    BIN[E]=$d/target/release/mono-checked
  else
    cp -r "$REPO/test/oxc-parse-bench/." "$d"; rm -rf "$d/target"; mkdir -p "$d/src/bin"
    cat "$H/oxc-checked.rs" "$H/checked-main.rs" > "$d/src/bin/oxc-checked.rs"
    (cd "$d" && cargo build --release --locked -q --features semantic --bin oxc-checked --target-dir "$OXC_TARGET" && cargo tree --locked --depth 1 -e normal --features semantic)
    BIN[C]=$OXC_TARGET/release/oxc-checked
  fi
done
what() { case $1 in ?c) echo check;; *) echo parse;; esac; }
ROWS=(); for v in E C; do [ -n "${BIN[$v]:-}" ] && ROWS+=("$v" "${v}c"); done

echo "=== inputs (files npm ci puts there: package-lock.json pins them)"
N=$REPO/node_modules
INPUTS="typescript.js:script acorn.js:script acorn.mjs:module web-tree-sitter.js:module tree-sitter-wasm.js:script factory.generated.js:module"
cp "$N/tsc-oracle/lib/typescript.js" "$N/acorn/dist/acorn.js" "$N/acorn/dist/acorn.mjs" "$N/web-tree-sitter/web-tree-sitter.js" "$N/typescript/dist/ast/factory.generated.js" "$W/inputs/"
cp "$N/@vscode/tree-sitter-wasm/wasm/tree-sitter.js" "$W/inputs/tree-sitter-wasm.js"
cd "$W/inputs"; wc -c ./*; sha256sum ./*
# An input a side finds an error in is not timed (one side would stop early), and the script fails at its end.
TIMED=""; BAD=""
for i in $INPUTS; do
  ok=1
  for v in "${!BIN[@]}"; do
    line=$("${BIN[$v]}" --accept "${i%:*}" "${i#*:}"); echo "$v $line"
    case $line in *"parse=true check=true") ;; *) ok=0; BAD="$BAD $v:$i";; esac
  done
  [ $ok = 1 ] && TIMED="$TIMED $i"
done
INPUTS=$TIMED

echo "=== timing: $ROUNDS rounds; within a round each input runs every row back to back, the order rotated"
timed() { # <row> <file> <goal>: the driver's line; in mode once the median of ONCE_RUNS processes
  local i n=1 out=""; [ "$BENCH_MODE" = once ] && n=$ONCE_RUNS
  for i in $(seq "$n"); do out+=$("${BIN[${1%c}]}" "$2" "$3" "$(what "$1")")$'\n'; done
  sort -k3,3n <<< "${out%$'\n'}" | sed -n "$(((n + 1) / 2))p"
}
NV=${#ROWS[@]}
for r in $(seq 1 "$ROUNDS"); do for i in $INPUTS; do for k in $(seq 0 $((NV - 1))); do
  v=${ROWS[$(((k + r) % NV))]}
  echo "ROW $r $v ${i%:*} $(timed "$v" "${i%:*}" "${i#*:}" | awk '{print $3, $5, $7, $8}')"
done; done; done | tee "$W/logs/rows.txt"

echo "=== summary"
node "$H/summarize.ts" "$W/logs/rows.txt"
echo; echo "### page faults per call, medians (where a time differs and the instructions do not, look here and at the cache misses)"
for i in $INPUTS; do
  cells=""
  for v in "${ROWS[@]}"; do cells="$cells $v=$(awk -v v="$v" -v f="${i%:*}" '$3 == v && $4 == f { sub("faults=", "", $8); print $8 }' "$W/logs/rows.txt" | sort -n | sed -n "$(((ROUNDS + 1) / 2))p")"; done
  echo "FAULTS ${i%:*}$cells"
done

if [ -n "${COUNTS:-}" ]; then
  echo; echo "### instructions / misses of the first cache / misses of the last (millions; callgrind with 32 KB and 32 MB, one call with a new builder or arena, its drop included)"
  for i in $INPUTS; do
    cells=""
    for v in "${ROWS[@]}"; do
      valgrind --tool=callgrind --cache-sim=yes --D1=32768,8,64 --LL=33554432,16,64 --collect-atstart=no --toggle-collect=counted --callgrind-out-file="$W/logs/cg" "${BIN[${v%c}]}" --count "${i%:*}" "${i#*:}" "$(what "$v")" > /dev/null 2> "$W/logs/cg.err" || { tail -5 "$W/logs/cg.err"; exit 1; }
      cells="$cells $v=$(awk '/^(summary|totals):/ { n = $2; a = $6 + $7; b = $9 + $10 } END { if (n + 0 == 0) exit 1; printf "%.1f/%.3f/%.3f", n / 1e6, a / 1e6, b / 1e6 }' "$W/logs/cg")"
    done
    echo "COUNT ${i%:*}$cells"
  done
fi

if [ -n "${VERDICTS:-}" ]; then
  echo; echo "### test262 (a test is right when it is in each of its runs)"
  node "$H/verdicts.ts" write "$W/runs"
  FILES=""
  for v in "${!BIN[@]}"; do
    "${BIN[$v]}" --verdicts "$W/runs" > "$W/logs/verdicts-$v.txt"
    case $v in E) s=monogram;; *) s=oxc;; esac; FILES="$FILES $s=$W/logs/verdicts-$v.txt"
  done
  node "$H/verdicts.ts" table $FILES
fi
[ -z "$BAD" ] || { echo "✗ an error found in an input of real code:$BAD"; exit 1; }
