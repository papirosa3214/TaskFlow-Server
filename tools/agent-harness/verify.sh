#!/bin/sh
# One-command self-check for the reference harness.
#
#   ./verify.sh                              check the harness itself
#   ./verify.sh --repo /path/to/repo         also benchmark a real repository
#   ./verify.sh --repo ~/proj --task auth    pick what to look for
#
# Everything runs locally on your machine. No network, no API key.

set -u

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=""
TASK=""
GLOB=""

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO=$2; shift 2 ;;
    --task) TASK=$2; shift 2 ;;
    --glob) GLOB=$2; shift 2 ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

FAILED=0
note() { printf '%s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*"; FAILED=1; }

note "============================================================"
note "1. ENVIRONMENT"
note "============================================================"
command -v python3 >/dev/null 2>&1 || fail "python3 not found"
command -v node    >/dev/null 2>&1 || fail "node not found (needed for program mode)"
note "python3 : $(python3 -V 2>&1 || echo MISSING)"
note "node    : $(node -v 2>&1 || echo MISSING)"
note "cwd     : $HERE"

note ""
note "============================================================"
note "2. HARNESS SELF-TESTS"
note "============================================================"
if command -v python3 >/dev/null 2>&1; then
  python3 "$HERE/tests/test_harness.py" || FAILED=1
  echo ""
  python3 "$HERE/tests/test_adapters.py" || FAILED=1
else
  fail "cannot run tests without python3"
fi

note ""
note "============================================================"
note "3. DEMO"
note "============================================================"
if command -v python3 >/dev/null 2>&1; then
  python3 "$HERE/demo.py" 2>&1 | sed -n '/COMPARISON/,+6p' || FAILED=1
fi

note ""
note "============================================================"
note "4. BENCHMARK ON YOUR REPOSITORY"
note "============================================================"
if [ -n "$REPO" ]; then
  if [ ! -d "$REPO" ]; then
    fail "not a directory: $REPO"
  elif ! command -v python3 >/dev/null 2>&1; then
    fail "cannot benchmark without python3"
  else
    if [ -z "$TASK" ]; then
      note "no --task given, skipping (pass e.g. --task auth_token)"
    elif [ -n "$GLOB" ]; then
      python3 "$HERE/bench.py" --repo "$REPO" --task "$TASK" --glob "$GLOB" || FAILED=1
    else
      python3 "$HERE/bench.py" --repo "$REPO" --task "$TASK" || FAILED=1
    fi
  fi
else
  note "no --repo given, skipping benchmark"
fi

note ""
note "============================================================"
note "REPORT (paste this block back to the agent)"
note "============================================================"
if [ "$FAILED" -eq 0 ]; then
  note "VERIFY_STATUS: OK"
else
  note "VERIFY_STATUS: FAILED"
fi
note "VERIFY_PYTHON: $(python3 -V 2>&1 || echo MISSING)"
note "VERIFY_NODE: $(node -v 2>&1 || echo MISSING)"
note "VERIFY_OS: $(uname -s) $(uname -m)"

if [ -n "$REPO" ] && [ -n "$TASK" ] && command -v python3 >/dev/null 2>&1 && [ -d "$REPO" ]; then
  if [ -n "$GLOB" ]; then
    BENCH=$(python3 "$HERE/bench.py" --repo "$REPO" --task "$TASK" --glob "$GLOB" 2>&1)
  else
    BENCH=$(python3 "$HERE/bench.py" --repo "$REPO" --task "$TASK" 2>&1)
  fi
  note "VERIFY_BENCH_BEGIN"
  printf '%s\n' "$BENCH"
  note "VERIFY_BENCH_END"
fi

note ""
if [ "$FAILED" -eq 0 ]; then
  note "RESULT: everything passed."
else
  note "RESULT: something failed. See the output above and paste the block above back."
fi
exit "$FAILED"
