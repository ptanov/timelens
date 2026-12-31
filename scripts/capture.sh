#!/usr/bin/env bash
# Capture one frame from every camera in TIMELENS_STREAMS and store it.
#
# Per camera: grab -> validate -> dedup (sha256) -> upload frame -> update day
# manifest -> update status. Cameras run in parallel; the index
# is updated once at the end. Exit code is non-zero only if every camera failed.
#
# Usage: scripts/capture.sh            (config from env or .env in repo root)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/common.sh
. "$ROOT/scripts/lib/common.sh"
# shellcheck source=scripts/lib/storage.sh
. "$ROOT/scripts/lib/storage.sh"
# shellcheck source=scripts/lib/daily.sh
. "$ROOT/scripts/lib/daily.sh"

load_env "$ROOT"
cd "$ROOT"

: "${TIMELENS_STREAMS:?TIMELENS_STREAMS is not set (see .env.example)}"
: "${GRAB_TIMEOUT:=60}"
: "${USAGE_INTERVAL:=3600}"       # seconds between storage usage scans
: "${STORAGE_FREE_BYTES:=10000000000}"  # R2 free tier (10 GB)
: "${THUMB_WIDTH:=640}"   # grid thumbnails; frames this narrow or smaller get none

require_tools curl jq ffmpeg ffprobe sha256sum od timeout
storage_init

jq -e 'type == "array" and length > 0 and all(.[]; .id and .type and .url and (.type != "json" or .image))' \
  <<<"$TIMELENS_STREAMS" >/dev/null || die "TIMELENS_STREAMS must be a JSON array of {id, type, url} (type json also needs image)"

# One timestamp for the whole run, so frames of all cameras line up in time.
RUN_EPOCH=$(date -u +%s)
RUN_TS=$(date -u -d "@$RUN_EPOCH" +%Y-%m-%dT%H:%M:%SZ)
RUN_DAY=$(date -u -d "@$RUN_EPOCH" +%F)
RUN_PATH=$(date -u -d "@$RUN_EPOCH" +%Y/%m/%d/%H%M%S)

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# --- frame grabbing --------------------------------------------------------

grab_jpeg() {  # <url> <referer> <out>
  local url="$1" ref="$2" out="$3"
  local args=(--fail --silent --show-error --location --max-time 30
              --retry 2 --retry-delay 3 -A "$USER_AGENT" -o "$out")
  [[ -n "$ref" ]] && args+=(-e "$ref")
  curl "${args[@]}" "$url"
}

# JSON source: fetch a JSON document, take the image URL from it with a jq
# expression (the camera's "image" field), then download that image.
grab_json() {  # <url> <referer> <jq-expr> <out>
  local url="$1" ref="$2" expr="$3" out="$4" doc img
  doc=$(curl --fail --silent --show-error --location --max-time 30 --retry 2 --retry-delay 3 \
          -A "$USER_AGENT" ${ref:+-e "$ref"} "$url") || return 1
  img=$(jq -r "$expr | select(type == \"string\")" <<<"$doc" 2>/dev/null | head -n1)
  [[ "$img" =~ ^https?:// ]] || { echo "no image URL in JSON" >&2; return 1; }
  grab_jpeg "$img" "$ref" "$out"
}

grab_hls() {  # <url> <referer> <out>
  local url="$1" ref="$2" out="$3"
  local args=(-nostdin -hide_banner -loglevel error -rw_timeout 15000000
              -user_agent "$USER_AGENT")
  [[ -n "$ref" ]] && args+=(-headers "Referer: ${ref}"$'\r\n')
  timeout "$GRAB_TIMEOUT" ffmpeg "${args[@]}" -i "$url" \
    -frames:v 1 -q:v 2 -update 1 -y "$out"
}

is_jpeg() {  # <file>: JPEG magic bytes and a sane size
  [[ -s "$1" ]] && (( $(stat -c %s "$1") > 1024 )) &&
    [[ "$(head -c 3 "$1" | od -An -tx1 | tr -d ' \n')" == "ffd8ff" ]]
}

jpeg_complete() {  # <file>: ends with the JPEG end marker and decodes cleanly
  # (a partly downloaded image would otherwise be "repaired" by the downscale,
  # with the missing part filled in green)
  [[ "$(tail -c 2 "$1" | od -An -tx1 | tr -d ' \n')" == "ffd9" ]] || return 1
  local err
  err=$(ffmpeg -nostdin -v error -i "$1" -f null - 2>&1) && [[ -z "$err" ]]
}

image_size() {  # <file> -> "WxH"
  ffprobe -v error -select_streams v:0 -show_entries stream=width,height \
    -of csv=p=0:s=x "$1"
}

image_luma() {  # <file> -> average luma 0..255 (on a 32x32 grayscale thumbnail)
  ffmpeg -nostdin -v error -i "$1" -vf "scale=32:32,format=gray" -f rawvideo - |
    od -An -tu1 -v |
    awk '{ for (i = 1; i <= NF; i++) { s += $i; n++ } } END { printf "%d", n ? s / n : 0 }'
}

# --- per camera --------------------------------------------------------------

# Writes "<outcome>\t<detail>" to $WORK/<id>/result.
# outcome: stored | duplicate | error
capture_one() {
  local cam="$1" id type url ref image_expr max_width quality
  id=$(jq -r '.id' <<<"$cam")
  type=$(jq -r '.type' <<<"$cam")
  url=$(jq -r '.url' <<<"$cam")
  ref=$(jq -r '.referer // empty' <<<"$cam")
  image_expr=$(jq -r '.image // empty' <<<"$cam")
  max_width=$(jq -r '.max_width // empty' <<<"$cam")
  quality=$(jq -r '.quality // 4' <<<"$cam")

  local dir="$WORK/$id"
  mkdir -p "$dir"
  local frame="$dir/frame.jpg" manifest="$dir/manifest.json" status="$dir/status.json"
  local manifest_key="manifests/$id/$RUN_DAY.json" status_key="status/$id.json"
  local frame_key="frames/$id/$RUN_PATH.jpg"

  # Previous status (best effort; missing or unreadable -> start fresh)
  if ! storage_get "$status_key" "$status" 2>/dev/null; then
    jq -n --arg id "$id" '{id: $id}' >"$status"
  fi

  local outcome="" detail="" sha=""
  _capture_steps || true
  [[ -n "$outcome" ]] || { outcome=error; detail=${detail:-"unknown failure"}; }

  # Update status for every outcome
  jq --arg ts "$RUN_TS" --arg outcome "$outcome" --arg detail "$detail" \
     --arg key "$frame_key" --arg sha "${sha:-}" '
    .last_attempt = $ts
    | .last_outcome = $outcome
    | if $outcome == "error" then
        .last_error = $detail | .last_error_at = $ts
        | .consecutive_failures = ((.consecutive_failures // 0) + 1)
        | .offline_since = (.offline_since // $ts)
      else
        .last_success = $ts | .consecutive_failures = 0 | .offline_since = null
      end
    | if $outcome == "stored" then .last_frame = {t: $ts, key: $key, sha256: $sha} else . end
  ' "$status" >"$status.new" && mv "$status.new" "$status"
  storage_put "$status" "$status_key" application/json "$CACHE_NONE" ||
    log "warning: could not write $status_key"

  printf '%s\t%s\n' "$outcome" "$detail" >"$dir/result"
}

# Runs inside capture_one; sets outcome/detail/sha. Returns non-zero on error.
_grab() {
  case "$type" in
    jpeg) grab_jpeg "$url" "$ref" "$frame" 2>"$dir/grab.err" ;;
    hls)  grab_hls  "$url" "$ref" "$frame" 2>"$dir/grab.err" ;;
    json) grab_json "$url" "$ref" "$image_expr" "$frame" 2>"$dir/grab.err" ;;
    *)    false ;;
  esac
}

_capture_steps() {
  # 1. grab (once more if the image arrived incomplete)
  _grab || {
    outcome=error
    detail="grab failed ($type): $(tr '\n' ' ' <"$dir/grab.err" | sed -E "s#https?://[^ ]+#<url>#g" | cut -c1-200)"
    return 1
  }
  is_jpeg "$frame" || { outcome=error; detail="not a valid JPEG"; return 1; }
  if ! jpeg_complete "$frame"; then
    sleep 3
    if ! _grab || ! is_jpeg "$frame" || ! jpeg_complete "$frame"; then
      outcome=error; detail="incomplete JPEG (partly downloaded)"; return 1
    fi
  fi

  # 1b. optional downscale (cameras with "max_width"): smaller frames, same look.
  #     Deterministic, so identical source frames still dedup below.
  if [[ -n "$max_width" ]]; then
    local src_w
    src_w=$(image_size "$frame") || { outcome=error; detail="ffprobe failed"; return 1; }
    src_w=${src_w%x*}
    if (( src_w > max_width )); then
      if ! ffmpeg -nostdin -v error -i "$frame" -vf "scale=${max_width}:-2:flags=lanczos" \
             -q:v "$quality" -y "$dir/scaled.jpg" 2>"$dir/scale.err"; then
        outcome=error; detail="downscale failed: $(head -c 200 "$dir/scale.err")"; return 1
      fi
      mv "$dir/scaled.jpg" "$frame"
    fi
  fi

  # 2. dedup against the last stored frame
  sha=$(sha256sum "$frame" | awk '{print $1}')
  if [[ "$sha" == "$(jq -r '.last_frame.sha256 // empty' "$status")" ]]; then
    outcome=duplicate
    detail="same as $(jq -r '.last_frame.t' "$status")"
    return 0
  fi

  # 3. day manifest (must be readable - never overwrite on a read error)
  local rc=0
  storage_get "$manifest_key" "$manifest" || rc=$?
  case $rc in
    0) ;;
    1) jq -n --arg id "$id" --arg day "$RUN_DAY" '{camera: $id, date: $day, frames: []}' >"$manifest" ;;
    *) outcome=error; detail="cannot read manifest"; return 1 ;;
  esac

  # 4. image info; luma (average brightness) is stored so the viewer can
  #    tell dark frames apart
  local size w h luma
  size=$(image_size "$frame") || { outcome=error; detail="ffprobe failed"; return 1; }
  w=${size%x*}; h=${size#*x}
  luma=$(image_luma "$frame") || { outcome=error; detail="luma failed"; return 1; }

  # 5. upload frame (+ small thumbnail for the viewer's grid; optional), then manifest
  storage_put "$frame" "$frame_key" image/jpeg "$CACHE_IMMUTABLE" ||
    { outcome=error; detail="upload failed"; return 1; }
  local thumb_key=""
  if (( w > THUMB_WIDTH )) &&
     ffmpeg -nostdin -v error -i "$frame" -vf "scale=${THUMB_WIDTH}:-2:flags=lanczos" -q:v 5 -y "$dir/thumb.jpg" 2>/dev/null &&
     storage_put "$dir/thumb.jpg" "thumbs/$id/$RUN_PATH.jpg" image/jpeg "$CACHE_IMMUTABLE"; then
    thumb_key="thumbs/$id/$RUN_PATH.jpg"
  fi
  jq --arg t "$RUN_TS" --arg key "$frame_key" --arg sha "$sha" --arg thumb "$thumb_key" \
     --argjson w "$w" --argjson h "$h" --argjson luma "$luma" \
     '.frames += [{t: $t, key: $key, sha256: $sha, w: $w, h: $h, luma: $luma}
                  + (if $thumb != "" then {thumb: $thumb} else {} end)]' \
     "$manifest" >"$manifest.new" && mv "$manifest.new" "$manifest"
  storage_put "$manifest" "$manifest_key" application/json "$CACHE_NONE" ||
    { outcome=error; detail="manifest upload failed"; return 1; }

  outcome=stored
  detail="${w}x${h}, $(( $(stat -c %s "$frame") / 1024 )) KB, luma $luma"
}

# --- main ----------------------------------------------------------------------

log "run $RUN_TS, backend ${STORAGE_BACKEND:-local}"

mapfile -t CAMERAS < <(jq -c '.[]' <<<"$TIMELENS_STREAMS")
for cam in "${CAMERAS[@]}"; do
  ( export LOG_TAG; LOG_TAG=$(jq -r '.id' <<<"$cam"); capture_one "$cam" ) &
done
wait

# Summary + collect cameras that stored a frame
stored_ids=()
failed=0
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  printf '### Capture %s\n\n| Camera | Result | Detail |\n|---|---|---|\n' "$RUN_TS" >>"$GITHUB_STEP_SUMMARY"
fi
for cam in "${CAMERAS[@]}"; do
  id=$(jq -r '.id' <<<"$cam")
  result=$(cat "$WORK/$id/result" 2>/dev/null || printf 'error\tno result')
  outcome=${result%%$'\t'*}
  printf '  %-22s %-10s %s\n' "$id" "$outcome" "${result#*$'\t'}" >&2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '| %s | %s | %s |\n' "$id" "$outcome" "${result#*$'\t'}" | tr -d '\r' >>"$GITHUB_STEP_SUMMARY"
  fi
  [[ "$outcome" == stored ]] && stored_ids+=("$id")
  [[ "$outcome" == error ]] && failed=$((failed + 1))
done

# Index: camera list (id + label only, never URLs) and available days
index="$WORK/index.json"
rc=0
storage_get index.json "$index" || rc=$?
if (( rc == 2 )); then
  log "warning: cannot read index.json, not updating it"
else
  (( rc == 1 )) && echo '{"cameras": [], "days": {}}' >"$index"
  stored_json=$(printf '%s\n' "${stored_ids[@]+"${stored_ids[@]}"}" | jq -R 'select(length > 0)' | jq -s .)
  jq -S --argjson streams "$TIMELENS_STREAMS" --argjson stored "$stored_json" --arg day "$RUN_DAY" '
    .cameras = [$streams[] | {id, label: (.label // .id)} + (if .group then {group} else {} end)]
    | reduce $stored[] as $id (.; .days[$id] = ((.days[$id] // []) + [$day] | unique))
  ' "$index" >"$index.new"
  # storage usage: one bucket listing at most every USAGE_INTERVAL seconds
  now=$(date -u +%s)
  last=$(jq -r '.usage.updated // empty' "$index" | { read -r d && date -u -d "$d" +%s || echo 0; })
  if (( now - last >= USAGE_INTERVAL )); then
    if usage=$(storage_usage); then
      read -r ubytes uobjects <<<"$usage"
      jq -S --argjson b "$ubytes" --argjson n "$uobjects" --argjson free "$STORAGE_FREE_BYTES" \
        --arg ts "$(date -u -d "@$now" +%FT%TZ)" \
        '.usage = {bytes: $b, objects: $n, free_bytes: $free, updated: $ts}' "$index.new" >"$index.tmp" \
        && mv "$index.tmp" "$index.new"
      log "storage: $ubytes bytes in $uobjects objects"
    else
      log "warning: storage usage scan failed"
    fi
  fi
  if ! cmp -s <(jq -S . "$index") "$index.new" || (( rc == 1 )); then
    storage_put "$index.new" index.json application/json "$CACHE_NONE" || log "warning: index upload failed"
  fi
fi

# Daily list (one frame per day, for long periods in the viewer)
for id in "${stored_ids[@]+"${stored_ids[@]}"}"; do
  days=()
  [[ -s "$index.new" ]] && mapfile -t days < <(jq -r --arg id "$id" '.days[$id][]?' "$index.new")
  daily_update "$id" "$WORK/$id/manifest.json" "$WORK/$id" "${days[@]+"${days[@]}"}" ||
    log "warning: could not update daily/$id.json"
done

if (( failed == ${#CAMERAS[@]} )); then
  die "all cameras failed"
fi
log "done: ${#stored_ids[@]} stored, $failed failed"
