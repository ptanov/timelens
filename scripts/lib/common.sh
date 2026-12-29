# shellcheck shell=bash
# Common helpers: logging, env loading, tool checks.

log()  { printf '%s [%s] %s\n' "$(date -u +%H:%M:%S)" "${LOG_TAG:-timelens}" "$*" >&2; }
die()  { log "ERROR: $*"; exit 1; }

# Load .env from the repository root if present (local runs). Variables that
# are already exported (e.g. on the command line or from GitHub secrets) win.
load_env() {
  local root="$1" saved
  [[ -f "$root/.env" ]] || return 0
  saved=$(declare -px)
  set -a
  # shellcheck disable=SC1091
  . "$root/.env"
  set +a
  # restore as globals (plain "declare" inside a function would make locals)
  eval "$(sed -E 's/^declare -([a-zA-Z]*)/declare -g\1/' <<<"$saved")" 2>/dev/null || true
}

require_tools() {
  local t missing=()
  for t in "$@"; do
    command -v "$t" >/dev/null 2>&1 || missing+=("$t")
  done
  ((${#missing[@]} == 0)) || die "missing required tools: ${missing[*]}"
}

# shellcheck disable=SC2034  # used by scripts that source this file
# Browser-like user agent; some camera hosts reject curl/ffmpeg defaults.
USER_AGENT="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
