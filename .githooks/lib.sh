#!/usr/bin/env sh
# =============================================================================
# SveltyCMS Git Hooks Library — shared progress, error, and remediation helpers
# =============================================================================
# Source this file from .githooks/pre-commit and .githooks/pre-push:
#   SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
#   . "$SCRIPT_DIR/lib.sh"
#
# NOTE: Uses printf for ANSI output because POSIX echo does NOT interpret
# \033 escape sequences. printf %b does — use it for all colored output.
# =============================================================================

# ── Terminal colors ────────────────────────────────────────────────
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD='\033[1m'; DIM='\033[2m'
  GREEN='\033[32m'; YELLOW='\033[33m'
  RED='\033[31m'; CYAN='\033[36m'; MAGENTA='\033[35m'; NC='\033[0m'
else
  BOLD=''; DIM=''; GREEN=''; YELLOW=''; RED=''; CYAN=''; MAGENTA=''; NC=''
fi

# ── State ────────────────────────────────────────────────────────
STEP=0
TOTAL=0
HOOK_START=$(date +%s 2>/dev/null || echo 0)
TMPDIR="${TMPDIR:-/tmp}"
LABEL_W=40
CURRENT_CHILD_PID=""
ACTIVE_CHILD_PIDS=""

# ── Signal trapping & cleanup ─────────────────────────────────────
# On SIGINT/SIGTERM (Ctrl+C or kill), terminate every in-flight background
# child (including a whole parallel group) and remove our temp files so no
# orphaned subprocess keeps writing after the hook is gone.
cleanup_on_interrupt() {
  local pid
  for pid in $ACTIVE_CHILD_PIDS $CURRENT_CHILD_PID; do
    [ -n "$pid" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  rm -f "${TMPDIR}/svelty-hook.$$."* 2>/dev/null || true
  printf '\n%b\n' "${YELLOW}⚠ Hook aborted by user.${NC}"
  exit 130
}
trap cleanup_on_interrupt INT TERM

# ── Estimated durations for known steps (seconds) ──────────────────
# Used to show ETA when a step starts. Calibrated from real runs.
get_estimate_sec() {
  local label="$1"
  case "$label" in
    *Database*safety*)  echo 1  ;;
    *Format*|*lint*|*Quality*) echo 8 ;;
    *SBOM*)             echo 2  ;;
    *Lint-staged*)      echo 2  ;;
    *Risk*audit*)       echo 10 ;;
    *Unit*coverage*)    echo 35 ;;
    *Unit*)             echo 25 ;;
    *Component*)        echo 4  ;;
    *Secret*)           echo 3  ;;
    *Tenant*)           echo 5  ;;
    *Backdoor*|*Probe*) echo 3  ;;
    *Release*)          echo 2  ;;
    *Bundle*)           echo 2  ;;
    *Flake*)            echo 1  ;;
    *Mutation*)         echo 15 ;;
    *Marketplace*)      echo 12 ;;
    *Extension*)        echo 20 ;;
    *[Kk]ernel*)        echo 20 ;;
    *Build*|*build*)    echo 60 ;;
    *Integration*)      echo 45 ;;
    *E2E*)              echo 60 ;;
    *Parity*)           echo 120 ;;
    *)                  echo 20 ;;
  esac
}

pad() {
  local s="$1"; local len=${#s}
  if [ "$len" -ge "$LABEL_W" ]; then printf "%s" "$s"; return; fi
  printf "%s%*s" "$s" $(( LABEL_W - len )) ""
}

# ── Header ─────────────────────────────────────────────────────────
header() {
  local title="$1"
  local version
  version="$(git describe --tags --always 2>/dev/null || echo 'dev')"
  printf '\n%b\n%b\n' \
    "${BOLD}${MAGENTA}━━━ SveltyCMS ${title} ━━━${NC}  ${DIM}${version}${NC}" \
    ""
}

# ── Info / warning helpers ───────────────────────────────────────
# `%b` (not `%s`) for the message: callers embed ${BOLD}/${CYAN} in it, and `%s`
# prints those escapes as literal text. Message arguments are hardcoded strings plus
# validated enums, so interpreting the escapes cannot mangle caller data.
info()  { printf "  ${CYAN}ℹ${NC}  %b\n" "$1"; }
warn()  { printf "  ${YELLOW}⚠${NC}  %b\n" "$1"; }

# ── Failure diagnostics ────────────────────────────────────────────
# Print the actionable failure summary for a completed step's captured output.
# Shared by `run` and `run_parallel` so both report failures identically.
report_failure() {
  local label="$1"
  local outfile="$2"
  case "$label" in
    *lint*|*Format*)
      grep -n -E "(error|warning)" "$outfile" 2>/dev/null | head -15
      if grep -q "format" "$outfile" 2>/dev/null; then
        warn "Run ${BOLD}bun run format${NC} to auto-fix, then stage and commit again."
      fi
      ;;
    *test*|*Unit*|*Component*|*Mutation*|*Integration*|*parity*|*E2E*|*Marketplace*|*Extension*|*[Kk]ernel*)
      local fails
      fails=$(grep -E "^\(fail\)|^❯|FAIL|FAILED|✗|Uncaught Exception|Unhandled Rejection|Unhandled Errors|ReferenceError:|TypeError:|ERROR: Coverage" "$outfile" 2>/dev/null | grep -v "node_modules" | grep -v "^\(pass\)" | head -20)
      if [ -n "$fails" ]; then
        printf '%b\n' "  ${BOLD}Failing tests / unhandled errors:${NC}"
        printf '%s\n' "$fails" | while IFS= read -r line; do
          printf '%b\n' "    ${RED}✘${NC}  $line"
        done
        # Vitest prints the unhandled cause after the header; without it the
        # gate reports only "Unhandled Errors" and the failure is undebuggable.
        if printf '%s\n' "$fails" | grep -q "Unhandled Errors"; then
          printf '%b\n' "  ${BOLD}Unhandled error detail:${NC}"
          grep -A 30 "Unhandled Errors" "$outfile" 2>/dev/null | tail -n +2 | sed 's/^/    /'
        fi
      else
        tail -15 "$outfile" | sed 's/^/    /'
      fi
      info "Run ${BOLD}bun run test:unit --reporter=verbose${NC} (or ${BOLD}bun run test:unit:components${NC}) for full output."
      ;;
    *Security*)
      grep -E "\(fail\)|✗|FAIL" "$outfile" 2>/dev/null | head -15
      info "Run ${BOLD}bun run test:security${NC} to reproduce."
      ;;
    *Build*|*build*)
      grep -E "error|Error|FAIL" "$outfile" 2>/dev/null | grep -v "node_modules" | head -10
      info "Run ${BOLD}COMPILE_ALL_ADAPTERS=true bun run build${NC} to reproduce."
      ;;
    *)
      tail -10 "$outfile" | sed 's/^/    /'
      ;;
  esac
}

# ── Run a step ─────────────────────────────────────────────────────
run() {
  STEP=$((STEP + 1))
  local label="$1"
  shift
  local padded
  padded="$(pad "$label")"
  local outfile="${TMPDIR}/svelty-hook.$$.${STEP}"
  local start_s
  start_s=$(date +%s 2>/dev/null || echo 0)

  local estimate_s
  estimate_s=$(get_estimate_sec "$label")

  # Run in background — capture output, show live ETA on the same line
  printf "  ${padded}  ETA ~${estimate_s}s        "
  "$@" > "$outfile" 2>&1 &
  CURRENT_CHILD_PID=$!

  local ticks=0
  while kill -0 "$CURRENT_CHILD_PID" 2>/dev/null; do
    if [ "$ticks" -lt 5 ]; then
      sleep 0.2 2>/dev/null || sleep 1
      ticks=$((ticks + 1))
    else
      sleep 1
    fi
    local now
    now=$(date +%s 2>/dev/null || echo 0)
    local elapsed=$(( now - start_s ))
    printf "\r  ${padded}  ETA ~${estimate_s}s  ${elapsed}s elapsed "
  done

  wait "$CURRENT_CHILD_PID"
  local code=$?
  CURRENT_CHILD_PID=""
  local elapsed_s=$(( $(date +%s) - start_s ))
  local elapsed_str="${elapsed_s}s"
  [ "$elapsed_s" -le 1 ] && elapsed_str="<1s"
  [ "$elapsed_s" -ge 60 ] && elapsed_str="$(( elapsed_s / 60 ))m$(( elapsed_s % 60 ))s"

  # Clear the running line and print result
  printf "\r\033[K"

  if [ "$code" -eq 0 ]; then
    printf '%b\n' "  ${padded}  ${elapsed_str}  ${GREEN}✔${NC}"
    rm -f "$outfile"
    return 0
  fi

  # ── Failure only: show ✘ + error summary ───────────────────────
  printf '%b\n' "  ${padded}  ${elapsed_str}  ${RED}✘${NC}"
  report_failure "$label" "$outfile"

  rm -f "$outfile"
  return $code
}

# ── Parallel step group ────────────────────────────────────────────
# Queue a job spec for `run_parallel_queued`. Each spec is
# "GATE|LABEL|COMMAND": GATE is the gate-cache key recorded on success (may
# be empty), LABEL is the display label `run` would print, and COMMAND is a
# shell command executed through `eval` in a subshell (so lib functions such
# as `pm_run` remain available).
PARALLEL_JOB_LIST=""
queue_parallel_job() {
  if [ -z "$PARALLEL_JOB_LIST" ]; then
    PARALLEL_JOB_LIST="$1"
  else
    PARALLEL_JOB_LIST="${PARALLEL_JOB_LIST}
$1"
  fi
}

# Launch everything queued in PARALLEL_JOB_LIST in parallel. `set --` runs in
# this function's scope, so the hook's own positional parameters stay intact.
run_parallel_queued() {
  [ -n "$PARALLEL_JOB_LIST" ] || return 0
  local saved_ifs="$IFS"
  IFS='
'
  # shellcheck disable=SC2086 # newline-delimited job specs; labels keep their spaces
  set -- $PARALLEL_JOB_LIST
  IFS="$saved_ifs"
  PARALLEL_JOB_LIST=""
  run_parallel "$@"
}

# Run independent read-only steps concurrently. The caller has already counted
# every queued job in TOTAL; a passing job increments OK and records its gate
# key in the parent after all jobs finish (cache writes and counters never race
# from background subshells). Returns non-zero when any step failed.
run_parallel() {
  local count=$#
  [ "$count" -gt 0 ] || return 0

  local base="${TMPDIR}/svelty-hook.$$.par"
  local group_start
  group_start=$(date +%s 2>/dev/null || echo 0)

  local i=0 spec rest gate label cmd estimate outfile pid start_s padded
  printf "  ⚡  Parallel group (%s steps):\n" "$count"
  for spec in "$@"; do
    i=$((i + 1))
    rest="${spec#*|}"
    gate="${spec%%|*}"
    label="${rest%%|*}"
    cmd="${rest#*|}"
    estimate="$(get_estimate_sec "$label")"
    padded="$(pad "$label")"
    outfile="${base}.${i}"
    start_s=$(date +%s 2>/dev/null || echo 0)
    printf "  %s  ETA ~%ss\n" "$padded" "$estimate"
    ( eval "$cmd" ) > "$outfile" 2>&1 &
    pid=$!
    ACTIVE_CHILD_PIDS="$ACTIVE_CHILD_PIDS $pid"
    eval "PAR_${i}_GATE=\$gate"
    eval "PAR_${i}_LABEL=\$label"
    eval "PAR_${i}_PID=\$pid"
    eval "PAR_${i}_OUT=\$outfile"
    eval "PAR_${i}_START=\$start_s"
    eval "PAR_${i}_CODE="
  done
  PAR_COUNT=$i

  local remaining=$count failed=0 code now elapsed elapsed_s elapsed_str
  local ticks=0 ticker_shown=false
  while [ "$remaining" -gt 0 ]; do
    i=0
    while [ "$i" -lt "$PAR_COUNT" ]; do
      i=$((i + 1))
      eval "code=\$PAR_${i}_CODE"
      if [ -z "$code" ]; then
        eval "pid=\$PAR_${i}_PID"
        if ! kill -0 "$pid" 2>/dev/null; then
          wait "$pid" 2>/dev/null
          code=$?
          eval "PAR_${i}_CODE=\$code"
          remaining=$((remaining - 1))
          if [ "$code" -ne 0 ]; then failed=$((failed + 1)); fi
          eval "label=\$PAR_${i}_LABEL"
          eval "outfile=\$PAR_${i}_OUT"
          eval "start_s=\$PAR_${i}_START"
          elapsed_s=$(( $(date +%s 2>/dev/null || echo 0) - start_s ))
          elapsed_str="${elapsed_s}s"
          [ "$elapsed_s" -le 1 ] && elapsed_str="<1s"
          [ "$elapsed_s" -ge 60 ] && elapsed_str="$(( elapsed_s / 60 ))m$(( elapsed_s % 60 ))s"
          padded="$(pad "$label")"
          if [ "$ticker_shown" = true ]; then
            printf "\r\033[K"
            ticker_shown=false
          fi
          if [ "$code" -eq 0 ]; then
            printf '%b\n' "  ${padded}  ${elapsed_str}  ${GREEN}✔${NC}"
          else
            printf '%b\n' "  ${padded}  ${elapsed_str}  ${RED}✘${NC}"
            report_failure "$label" "$outfile"
          fi
          rm -f "$outfile"
        fi
      fi
    done
    [ "$remaining" -eq 0 ] && break
    now=$(date +%s 2>/dev/null || echo 0)
    elapsed=$(( now - group_start ))
    printf "\r  ⏳  Parallel: %s/%s done — %ss elapsed " "$((count - remaining))" "$count" "$elapsed"
    ticker_shown=true
    if [ "$ticks" -lt 5 ]; then
      sleep 0.2 2>/dev/null || sleep 1
      ticks=$((ticks + 1))
    else
      sleep 1
    fi
  done
  if [ "$ticker_shown" = true ]; then printf "\r\033[K"; fi
  ACTIVE_CHILD_PIDS=""

  # Record gates and OK only after every job finished so parallel workers never
  # race the read-modify-write gate cache or the summary counters.
  i=0
  while [ "$i" -lt "$PAR_COUNT" ]; do
    i=$((i + 1))
    eval "code=\$PAR_${i}_CODE"
    if [ "$code" -eq 0 ]; then
      eval "gate=\$PAR_${i}_GATE"
      if [ -n "$gate" ]; then record_gate "$gate"; fi
      OK=$((OK + 1))
    fi
    unset "PAR_${i}_GATE" "PAR_${i}_LABEL" "PAR_${i}_PID" "PAR_${i}_OUT" "PAR_${i}_START" "PAR_${i}_CODE"
  done
  unset PAR_COUNT
  [ "$failed" -eq 0 ]
}

# ── Final summary ──────────────────────────────────────────────────
summary() {
  local ok="$1"
  local total="$2"
  local elapsed_s=$(( $(date +%s) - HOOK_START ))
  local min=$(( elapsed_s / 60 ))
  local sec=$(( elapsed_s % 60 ))
  local time_str="${min}m${sec}s"
  [ "$min" -eq 0 ] && time_str="${sec}s"

  printf '\n'
  if [ "$ok" -eq "$total" ]; then
    printf '%b\n' "${GREEN}${BOLD}   ✅ All checks passed (${ok}/${total}) in ${time_str}${NC}"
  else
    local failed=$(( total - ok ))
    printf '%b\n' "${RED}${BOLD}   ❌ ${failed}/${total} check(s) failed in ${time_str}${NC}"
  fi
  printf '\n'
  if [ "$ok" -ne "$total" ]; then
    info "Fix the issues above, then try again."
    info "Need help? → ${CYAN}https://github.com/SveltyCMS/SveltyCMS/discussions${NC}"
    printf '\n'
    return 1
  fi
  return 0
}

# ── Release preparation (pre-push, opt-in via --release / SVELTY_RELEASE) ──
# Writes the next SemVer version into package.json (scripts/version.ts derives it
# from the Conventional Commits since the highest reachable v* tag), then commits
# the manifest with the same subject auto-release.yaml uses on its manual path.
#
# The push this hook gates already has its SHAs resolved, so the release commit
# cannot travel in it — the caller prints the push to repeat.
# Idempotent per release cycle: a second run derives the same version, finds the
# manifest already at it, writes nothing and commits nothing.
#
# Callers must treat a non-zero return as a failed gate step: a push that looks
# released but is not is worse than a blocked push.
prepare_release() {
  local kind="$1"
  printf '\n%b\n' "${BOLD}${MAGENTA}🔖 Release preparation${NC}  ${DIM}scripts/version.ts ${kind}${NC}"

  if ! pm_ts scripts/version.ts "$kind"; then
    printf '%b\n' "  ${RED}✘${NC} version.ts refused to write ${BOLD}package.json${NC} — release not prepared."
    info "The refusal above names the reason (dirty manifest, tagged version, downgrade)."
    return 1
  fi

  if [ -z "$(git status --porcelain -- package.json 2>/dev/null)" ]; then
    printf '%b\n' "  ${GREEN}✔${NC} package.json already carries the derived version — nothing committed."
    return 0
  fi

  local version
  version="$(node -p "require('./package.json').version" 2>/dev/null || echo '')"
  if [ -z "$version" ]; then
    printf '%b\n' "  ${RED}✘${NC} cannot read the version back from package.json — the write stays uncommitted."
    return 1
  fi

  # Runs the normal commit path (pre-commit checks included): a release commit
  # is never smuggled past the gate that validates it.
  if ! git add package.json sbom.json || ! git commit -m "chore(release): bump version to v${version}"; then
    printf '%b\n' "  ${RED}✘${NC} release commit failed — package.json is staged and uncommitted."
    return 1
  fi

  printf '%b\n' "  ${GREEN}✔${NC} release commit ${BOLD}chore(release): bump version to v${version}${NC}"
}

# ── Tree-scoped gate cache ────────────────────────────────────────
# `check`, coverage, components and the browser/integration gates are
# deterministic for an unchanged tree. Pre-commit records what it ran; pre-push
# skips a gate whose exact tree (and diff base, for the diff-scoped gates) has
# already passed. A dirty or untracked working tree never produces a hit.
# Cache file: .git/svelty-gate-cache.json (never committed; delete to force a
# full run). Implementation: scripts/runs/gate-cache.ts.
gate_cached() {
  pm_ts scripts/runs/gate-cache.ts hit "$1" >/dev/null 2>&1
}

record_gate() {
  pm_ts scripts/runs/gate-cache.ts record "$@" >/dev/null 2>&1 || true
}

# ── Change detection ──────────────────────────────────────────────
# pre-commit MUST inspect the staging index (the commit has not happened yet);
# pre-push compares against the branch-independent base below.
has_staged_changes() {
  local patterns="$1"
  git diff --cached --name-only --diff-filter=ACMR 2>/dev/null | grep -qE "$patterns"
}

# Branch-independent diff base. `origin/next` is the dev trunk, so `next` and
# `main` compute the same changed-path set for the same tree — the release bump
# (package.json + sbom.json) is the only difference between them. Fall back to
# the upstream merge-base, then the previous commit.
push_diff_base() {
  local base
  base="$(git merge-base HEAD origin/next 2>/dev/null || true)"
  [ -n "$base" ] || base="$(git merge-base HEAD @{upstream} 2>/dev/null || true)"
  [ -n "$base" ] || base="HEAD~1"
  printf '%s\n' "$base"
}

has_push_changes() {
  local patterns="$1"
  local base
  base="$(push_diff_base)"
  git diff --name-only "$base" -- 2>/dev/null | grep -qE "$patterns"
}

# ── Detect package manager (bun, pnpm, yarn, npm) ─────────────────
# `PM_BIN` holds the binary only; `pm_run` passes args as an array so no
# word-splitting (the old `$RUN_CMD ...`) can mangle flags or paths.
PM_BIN="bun"

detect_pm() {
  if command -v bun >/dev/null 2>&1; then
    PM_BIN="bun"
  elif command -v pnpm >/dev/null 2>&1; then
    PM_BIN="pnpm"
  elif command -v yarn >/dev/null 2>&1; then
    PM_BIN="yarn"
  elif command -v npm >/dev/null 2>&1 || command -v npx >/dev/null 2>&1; then
    PM_BIN="npm"
  else
    printf '%b\n' "${RED}❌ No JavaScript package manager found (bun, pnpm, yarn, npm)${NC}"
    exit 1
  fi
}

pm_run() {
  local script="$1"
  shift
  case "$PM_BIN" in
    npm)
      if [ "$#" -gt 0 ]; then
        npm run "$script" -- "$@"
      else
        npm run "$script"
      fi
      ;;
    *)
      "$PM_BIN" run "$script" "$@"
      ;;
  esac
}

# Run a TypeScript script directly: prefers `bun run`, falls back to Node's
# native TypeScript execution (Node 24+/26+) when pnpm/yarn/npm is active.
pm_ts() {
  if [ "$PM_BIN" = "bun" ]; then
    bun run "$@"
  else
    node "$@"
  fi
}

# Run a local node_modules/.bin binary across bun, pnpm, yarn, or npm.
pm_exec() {
  case "$PM_BIN" in
    bun)  bun x "$@" ;;
    pnpm) pnpm exec "$@" ;;
    yarn) yarn exec "$@" ;;
    npm)  npx --no-install "$@" ;;
  esac
}

# Verify frozen lockfile parity using the active package manager.
pm_check_lockfile() {
  case "$PM_BIN" in
    bun)
      bun install --frozen-lockfile --dry-run
      ;;
    pnpm)
      if [ -f pnpm-lock.yaml ]; then
        pnpm install --frozen-lockfile --lockfile-only
      else
        info "pnpm active without pnpm-lock.yaml — skipping Bun lockfile dry-run"
        return 0
      fi
      ;;
    yarn)
      if [ -f yarn.lock ]; then
        yarn install --immutable
      else
        info "yarn active without yarn.lock — skipping Bun lockfile dry-run"
        return 0
      fi
      ;;
    npm)
      if [ -f package-lock.json ]; then
        npm ci --dry-run
      else
        info "npm active without package-lock.json — skipping Bun lockfile dry-run"
        return 0
      fi
      ;;
  esac
}

pm_audit() {
  case "$PM_BIN" in
    yarn) yarn npm audit --severity high 2>&1 || true ;;
    *)    "$PM_BIN" audit --audit-level=high 2>&1 || true ;;
  esac
}

pm_bench() {
  if [ "$PM_BIN" = "bun" ]; then
    bun test "$@"
  else
    pm_exec vitest run "$@"
  fi
}

require_bun() {
  detect_pm
}
