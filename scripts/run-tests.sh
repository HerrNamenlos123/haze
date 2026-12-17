#!/usr/bin/env bash
# Builds the Haze compiler distributable and runs the compiler test suite
# against it exclusively — never the dev bun CLI, never a system-installed
# haze. Every phase below (compiling the test-suite program itself, and
# every test case it drives) uses only dist/haze and dist/stdlib produced by
# `bun run build`. The stdlib path test is built by dist/haze as well, from
# the packages in stdlib/ it tests.
set -euo pipefail

# One gate at a time on this machine, from any session, checkout or worktree:
# parallel runs fight over RAM and CPU and fail each other's timing-sensitive
# tests. The script re-runs itself under flock, which holds the lock in its
# own process (-o: the tests do not inherit it), so the kernel drops it when
# the run ends in any way, crash and kill included. A second run waits.
if [ -z "${HAZE_TEST_GATE_LOCKED:-}" ]; then
  gate_lock="${XDG_RUNTIME_DIR:-/tmp}/haze-test-gate.lock"
  export HAZE_TEST_GATE_LOCKED=1
  status=0
  flock -n -o -E 75 "$gate_lock" "${BASH_SOURCE[0]}" "$@" || status=$?
  if [ "$status" -ne 75 ]; then
    exit "$status"
  fi
  echo "==> Another test gate is running on this machine ($gate_lock); waiting for it to end"
  exec flock -o "$gate_lock" "${BASH_SOURCE[0]}" "$@"
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
REPO_ROOT="$(pwd)"

# Everything this run writes is newer than this marker; the parser equivalence
# check at the end reads what the run generated, never older build output.
mkdir -p "$REPO_ROOT/__haze__"
GATE_START="$REPO_ROOT/__haze__/.gate-start"
touch "$GATE_START"

echo "==> Building the Haze compiler distributable (bun run build)"
bun run build

# The compiler's own bootstrap, checked before anything depends on it. A broken
# one used to surface only as an hour-long suite run with no error to explain
# it -- see R&D/Aliases, Anonymous Structs and Spreading.md §8.
echo "==> Checking the parser bootstrap (§8.2)"
bun test scripts/parser-bootstrap.test.ts

# What each parser accepts and builds, construct by construct, including what
# the native parser must reject even where no file in the tree spells it (the
# equivalence check below only sees the tree).
echo "==> Running the parser tests"
bun test src/Parser/Parser.test.ts src/Parser/AntlrGrammar.test.ts

# What an incremental build skips, and that the skipped work would have changed
# nothing. Builds with the dev compiler, like the bootstrap check above.
echo "==> Checking incremental builds"
bun test src/ModuleCompiler/FileStamps.test.ts src/ModuleCompiler/ModuleBuildCache.test.ts \
  scripts/incremental-build.test.ts

# A build means the same in every order the file system lists the sources
# in: the standard library and a small app, built in several orders.
echo "==> Checking that builds do not depend on directory order"
bun test scripts/directory-order.test.ts

# Which files the parser equivalence check at the end reads.
echo "==> Checking the parser equivalence file set"
bun test scripts/parser-equivalence-files.test.ts

# The task-local block's layout fingerprint follows every layout change (two
# builds of one module, so no testsuite/ case can check it).
echo "==> Checking the task-local layout fingerprint"
bun test scripts/tasklocal-fingerprint.test.ts

# haze.toml validation, which no testsuite/ case can reach: the framework
# writes every case's manifest itself, so they are well-formed by construction.
echo "==> Checking haze.toml validation"
bun test src/shared/Config.test.ts

# The language server: edit tracking, the analysis engine on a two-module
# project, and the real server process over stdio.
echo "==> Checking the language server"
bun test src/Lsp/

# Every Win32 call in the repo's own C is the UTF-16 variant; a source scan, so
# it runs on every platform.
echo "==> Checking that no ANSI Win32 call is written in the repo's C"
bun test scripts/no-ansi-win32.test.ts

export HAZE_STDLIB_DIR="$REPO_ROOT/dist/stdlib"
export HAZE_TEST_BINARY="$REPO_ROOT/dist/haze"
export HAZE_TEST_WORKDIR="$REPO_ROOT/testsuite/.work"

HAZE_BIN="$REPO_ROOT/dist/haze"

# dist/haze keys its build cache on its version alone, so it would reuse what
# an earlier run built even when the compiler changed in between (and a reused
# case replays none of its warnings). Every run therefore compiles everything
# the gate builds with the compiler under test:
# - every case: its outputs and build record (case_*), and the libraries of
#   multi-module cases, whose names the cases choose (found by their records,
#   which name files in the work dir);
# - the test suite runner and the stdlib path test, with every module their
#   last build linked (named in their records): the records only, so what a
#   generator built (SDL) stays.
for record in "$REPO_ROOT"/__haze__/build-cache/*.json; do
  [ -e "$record" ] || continue
  if grep -qF "\"$HAZE_TEST_WORKDIR/" "$record"; then
    module="$(basename "$record" .json)"
    rm -rf "$REPO_ROOT/__haze__/${module%.published}" "$record"
  fi
done
rm -rf "$REPO_ROOT"/__haze__/case_* "$REPO_ROOT"/__haze__/build-cache/case_*

forget_build() {
  local record="$REPO_ROOT/__haze__/build-cache/$1.json"
  [ -e "$record" ] || return 0
  local module
  for module in $(grep -o '__haze__/[^/"]*/build/import\.hz' "$record" | cut -d/ -f2 | sort -u); do
    rm -f "$REPO_ROOT/__haze__/build-cache/$module.json"
  done
  rm -f "$record" "$REPO_ROOT/__haze__/build-cache/$1.published.json"
}
forget_build testsuite
forget_build stdlib-paths

rm -rf "$HAZE_TEST_WORKDIR"
mkdir -p "$HAZE_TEST_WORKDIR"

# The stdlib's C <-> Haze paths that run headless (SDL with the offscreen
# driver, Clay without a renderer): the Haze code C reaches runs under the
# context of the code that drove the C call. The paths that need a GPU or a
# second process: scripts/run-stdlib-path-tests.sh (opt-in).
echo "==> Checking the stdlib's C <-> Haze paths (tests/stdlib-paths/headless)"
"$HAZE_BIN" build --quiet --dir "$REPO_ROOT/tests/stdlib-paths/headless"
"$REPO_ROOT/__haze__/stdlib-paths/bin/stdlib-paths"

echo "==> Building the test suite runner (dist/haze build)"
"$HAZE_BIN" build --quiet --dir "$REPO_ROOT/testsuite"

echo "==> Running the test suite (dist/haze run)"
set +e
"$HAZE_BIN" run --quiet --dir "$REPO_ROOT/testsuite"
exit_code=$?
set -e

# ANTLR is not a compilation path, but it is the oracle the native parser is
# checked against. This proves the two still agree on every .hz file git
# tracks, and on what this run generated (the cases' sources, the interfaces
# it built), not just on whatever a compiled project happens to reach (§8.3).
echo "==> Checking parser equivalence (§8.3)"
bun run scripts/parser-equivalence.ts --fresh-since "$GATE_START"

# The profiler's trace as DevTools reads it: DevTools' own trace engine
# (@paulirish/trace_engine, pinned) parses a real profile of a program with
# tasks (docs/profiler-timelines.md). DevTools drops events that break its
# nesting without a word, so only its own parser can tell.
echo "==> Checking the profiler's trace in DevTools' trace engine"
set +e
bun test "$REPO_ROOT/scripts/profiler-trace.test.ts"
trace_exit=$?
set -e
if [ "$exit_code" -eq 0 ]; then
  exit_code=$trace_exit
fi

# hzstd's DWARF line-table reader against llvm-dwarfdump and llvm-symbolizer:
# its unit tests, its fixtures, and every ELF executable this run has built
# (the cases above included). After the suite, so they all exist.
echo "==> Checking the DWARF line-table reader (stdlib/core/src/dwarfline)"
set +e
bun "$REPO_ROOT/stdlib/core/src/dwarfline/tests/run.ts"
dwarfline_exit=$?
set -e
if [ "$exit_code" -eq 0 ]; then
  exit_code=$dwarfline_exit
fi

exit "$exit_code"
