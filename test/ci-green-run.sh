#!/usr/bin/env bash
# The CI run a push to master can rely on instead of running the gates again (ci.yml, job `reuse`):
#   test/ci-green-run.sh <commit> [<run id to leave out>]      (needs gh, a token with actions: read)
# Prints the id of a green run of ci.yml that a push started on EXACTLY this commit, whose gate
# results say that every gate of this checkout's check.ts ran and passed (`--aggregate`, as the `test`
# job reads them). A commit fixes the workflow file and all the gates read, so its gates give the same
# answer again; nothing weaker counts: not the parent's run, not an equal tree, not a pull
# request's (it checks a merge). Prints nothing, with the reason on stderr, in every other case: no
# such run, a red run of the same commit beside a green one, results expired or incomplete (a run
# that itself relied on another has none), an API error. Printing nothing means: run the gates.
set -uo pipefail
SHA=$1 SELF=${2:-0} REPO=${GITHUB_REPOSITORY:-johnsoncodehk/monogram}
no() { echo "no green run to rely on for $SHA: $*" >&2; exit 0; }
# The unfiltered list, filtered here: GitHub's own commit filter has omitted finished runs (2026-12-02).
runs=$(gh api "repos/$REPO/actions/workflows/ci.yml/runs?per_page=100" \
  -q ".workflow_runs[] | select(.head_sha == \"$SHA\" and .event == \"push\" and .head_repository.full_name == \"$REPO\" and .id != $SELF) | \"\(.id) \(.conclusion)\"") || no "the list of runs could not be read"
[ -n "$runs" ] || no "no other run on this commit"
! grep -q ' failure$' <<< "$runs" || no "a run on it failed ($(grep -m1 ' failure$' <<< "$runs"))"
id=$(grep -m1 ' success$' <<< "$runs" | cut -d' ' -f1); [ -n "$id" ] || no "none finished green ($(tr '\n' ',' <<< "$runs"))"
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
gh run download "$id" -R "$REPO" -p 'gate-output-*' -D "$d" >&2 || no "the gate results of run $id could not be fetched"
mkdir "$d/all" && cp "$d"/gate-output-*/results-*.json "$d/all/" || no "run $id has no gate results"
out=$(node test/check.ts --aggregate="$d/all") || no "the gate results of run $id are not complete and green: $(tail -3 <<< "$out")"
echo "run $id: $(tail -1 <<< "$out")" >&2
echo "$id"
