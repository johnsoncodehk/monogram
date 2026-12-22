#!/usr/bin/env bash
# The profile's first half: everything the measurements (run.sh) read, made before any of it is
# built. Usage (repo root, full history, npm ci done; no Rust, Go or Valgrind needed):
#   PROFILE_A=<commit> PROFILE_M=<commit> test/bench-rust-profile/emit.sh && test/bench-rust-profile/run.sh
# Under $PROFILE_WORK (default ../prof-work), which it empties first:
#   src-<v>/               the tree of variant v (A, M), its npm packages installed
#   emitted/<v>/rust/<grammar>.rs       the strict Rust parser (test/bench-rust-oxc/emit.ts)
#   emitted/<v>/targets/<grammar>/      the strict TS and Go parsers (test/bench-targets/emit.ts)
#   emitted/<v>/edit/<grammar>/         the three targets with total parsing (test/bench-targets/edit-emit.ts)
#   emitted/<v>/shape-<grammar>.rs      the typed Rust AST build of TypeScript and of TSX (shape-inputs.ts emit)
#   emitted/<v>/emit-sizes.json         test/emit-sizes.ts of that tree
#   inputs/                             inputs.sh
# These two directories are all that the measurements depend on besides the harness itself: when
# A's and M's are the same bytes, so are the binaries and every count (same-bytes.ts).
# A shape or edit build that cannot be emitted is not fatal: FAILED.<what> stands beside the files,
# and run.sh reports its rows as failed (NOT RUN in the summary). Any other failure ends this script.
set -euo pipefail
REPO=$(pwd)
W=${PROFILE_WORK:-$REPO/../prof-work}
H=$REPO/test/bench-rust-profile
rm -rf "$W"; mkdir -p "$W/out"
T0=$SECONDS
step() { echo "EMIT $1 $((SECONDS - T0)) s" | tee -a "$W/out/phases.txt"; }

git fetch -q origin master
pids=()
for v in A M; do
  sha=PROFILE_$v; git worktree add -q --detach "$W/src-$v" "$(git rev-parse "${!sha}^{commit}")"
  (cd "$W/src-$v" && npm ci --silent --no-audit --no-fund) & pids+=($!)
done
for p in "${pids[@]}"; do wait "$p"; done
step "worktrees and npm ci: done after"

"$H/inputs.sh" "$REPO" "$W/src-M" "$W/inputs"
step "inputs: done after"

# The emissions are independent processes: one per core at a time.
emit_job() { # <variant> <rust|targets|edit|shape|sizes> <grammar, or ->
  local v=$1 what=$2 g=$3 t=$W/src-$1 e=$W/emitted/$1
  case $what in
    rust) node "$REPO/test/bench-rust-oxc/emit.ts" "$t" "$e/rust/$g.rs" "$g";;
    targets) node "$REPO/test/bench-targets/emit.ts" "$t" "$e/targets/$g" "$g";;
    edit) node "$REPO/test/bench-targets/edit-emit.ts" "$t" "$e/edit/$g" "$g" || { rm -rf "$e/edit/$g"; touch "$e/FAILED.edit-$g"; };;
    # (a tree older than the shape target has no file and no failure: run.sh says so)
    shape) local d=ts x=synthesized; [ "$g" = typescript ] || { d=tsx; x=tsx; }
      [ ! -f "$t/test/fixtures/shape-tsc-$x.ts" ] || node --stack-size=7000 "$REPO/test/bench-rust-profile/shape-inputs.ts" emit "$t" "$e/shape-$g.rs" $d || { rm -f "$e/shape-$g.rs"; touch "$e/FAILED.shape-$g"; };;
    sizes) node "$REPO/test/emit-sizes.ts" "$t" > "$e/emit-sizes.json";;
  esac
}
export -f emit_job; export W REPO
mkdir -p "$W/emitted/A/rust" "$W/emitted/M/rust"
{
  # the longest first
  for v in A M; do echo "$v sizes -"; done
  for v in A M; do
    for g in $(cut -f2 "$W/inputs/sessions.tsv" | sort -u); do echo "$v edit $g"; done
    for g in typescript typescriptreact javascriptreact html; do echo "$v targets $g"; echo "$v rust $g"; done
    echo "$v shape typescript"; echo "$v shape typescriptreact"
  done
} | xargs -P "$(nproc)" -L 1 bash -c 'set -euo pipefail; emit_job "$@"' _
step "emitted: done after"
(cd "$W" && find emitted inputs -type f | sort | xargs sha256sum) | tee "$W/out/emitted.sha256"
