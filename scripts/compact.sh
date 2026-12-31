#!/usr/bin/env bash
# Compaction: turn the frames of old days into one timelapse video per camera
# and UTC day, then delete those frames.
#
# For every camera and UTC day older than KEEP_FRAMES_DAYS whose manifest has
# no video yet:
#   download frames -> encode videos/<cam>/YYYY/MM/DD.mp4 -> check frame count
#   -> upload video -> update manifest (video info, frame index "vi" instead
#   of "key") -> point daily/<cam>.json at the video -> delete
#   frames/<cam>/YYYY/MM/DD/
# Frames are deleted only after the video and the new manifest are stored.
# Safe to re-run: compacted days are skipped, a failed day is retried later.
#
# Usage: scripts/compact.sh   (config from env or .env, like capture.sh)
#   KEEP_FRAMES_DAYS  days to keep as individual frames (default 14)
#   COMPACT_MAX_DAYS  camera-days per run, keeps runs short (default 30)
#   VIDEO_CODEC       av1 (default) or h264, see scripts/lib/video.sh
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
# shellcheck source=scripts/lib/video.sh
. "$ROOT/scripts/lib/video.sh"

: "${KEEP_FRAMES_DAYS:=14}"
: "${COMPACT_MAX_DAYS:=30}"

require_tools jq ffmpeg ffprobe
storage_init

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

CUTOFF=$(date -u -d "-${KEEP_FRAMES_DAYS} days" +%F)   # compact days before this
log "compacting days before $CUTOFF (codec $VIDEO_CODEC), backend ${STORAGE_BACKEND:-local}"

rc=0
storage_get index.json "$WORK/index.json" || rc=$?
(( rc == 0 )) || die "cannot read index.json"

# camera<TAB>day for every candidate, oldest first
mapfile -t TODO < <(jq -r --arg cutoff "$CUTOFF" '
  .days | to_entries[] | .key as $cam | .value[] | select(. < $cutoff) | "\(.)\t\($cam)"
' "$WORK/index.json" | sort | awk -F'\t' '{ print $2 "\t" $1 }')

compact_day() {  # <cam> <day>; returns 0 done/skipped, 1 failed
  local cam="$1" day="$2"
  local dir="$WORK/$cam-$day"
  local manifest="$dir/manifest.json" manifest_key="manifests/$cam/$day.json"
  local ymd="${day//-//}" video="$dir/video.mp4" list="$dir/frames.txt"
  local video_key="videos/$cam/${ymd}.mp4" frames_prefix="frames/$cam/${ymd}/"
  mkdir -p "$dir/frames"

  storage_get "$manifest_key" "$manifest" || { log "$cam $day: cannot read manifest"; return 1; }
  if jq -e '.video' "$manifest" >/dev/null; then return 0; fi
  if ! jq -e '.frames | length > 0' "$manifest" >/dev/null; then return 0; fi

  # download frames (one sync per day), keep the ones that arrived
  storage_sync_down "$frames_prefix" "$dir/frames" || { log "$cam $day: download failed"; return 1; }
  jq -c '.frames[]' "$manifest" | while IFS= read -r f; do
    local file
    file="$dir/frames/$(basename "$(jq -r '.key' <<<"$f")")"
    [[ -s "$file" ]] && jq -c --arg file "$file" '. + {file: $file}' <<<"$f"
  done | jq -s . >"$dir/present.json"
  local n total
  n=$(jq length "$dir/present.json")
  total=$(jq '.frames | length' "$manifest")
  (( n > 0 )) || { log "$cam $day: no frames found"; return 1; }
  (( n == total )) || log "$cam $day: $((total - n)) of $total frames missing, compacting the rest"

  # size of the video: the most common frame size of the day
  local size w h
  size=$(jq -r 'map("\(.w)x\(.h)") | group_by(.) | max_by(length)[0]' "$dir/present.json")
  w=${size%x*}; h=${size#*x}
  jq -r '.[].file' "$dir/present.json" >"$list"

  local t0=$SECONDS
  encode_video "$list" "$video" "$w" "$h" || { log "$cam $day: encode failed"; return 1; }
  local got
  got=$(video_frame_count "$video")
  [[ "$got" == "$n" ]] || { log "$cam $day: video has $got frames, expected $n"; return 1; }

  storage_put "$video" "$video_key" video/mp4 "public, max-age=86400" ||
    { log "$cam $day: video upload failed"; return 1; }
  jq --argjson present "$(jq 'map(.key)' "$dir/present.json")" \
     --arg key "$video_key" --arg codec "$VIDEO_CODEC" --argjson fps "$VIDEO_FPS" \
     --argjson w "$(( w / 2 * 2 ))" --argjson h "$(( h / 2 * 2 ))" '
    .frames |= ([.[] | select(.key as $k | $present | index($k))]
                | to_entries | map(.value + {vi: .key} | del(.key, .thumb)))
    | .video = {key: $key, codec: $codec, fps: $fps, w: $w, h: $h}
  ' "$manifest" >"$manifest.new"
  storage_put "$manifest.new" "$manifest_key" application/json "$CACHE_NONE" ||
    { log "$cam $day: manifest upload failed"; return 1; }
  # daily list: point at the video before the frames go. Twice, a few seconds
  # apart, so a capture run writing the same file meanwhile cannot undo it.
  if ! { daily_compacted "$cam" "$manifest.new" "$dir" && sleep "${DAILY_SETTLE:-5}" &&
         daily_compacted "$cam" "$manifest.new" "$dir"; }; then
    log "$cam $day: warning: could not update daily/$cam.json, keeping the frames"
    rm -rf "$dir"
    return 0
  fi
  storage_delete_prefix "$frames_prefix" || log "$cam $day: warning: could not delete frames"
  storage_delete_prefix "thumbs/$cam/${ymd}/" || log "$cam $day: warning: could not delete thumbnails"

  local before after
  before=$(du -cb "$dir/frames" | tail -1 | cut -f1)
  after=$(stat -c %s "$video")
  log "$cam $day: $n frames, $((before / 1024)) KB -> $((after / 1024)) KB ($((100 * after / before))%), $((SECONDS - t0)) s"
  rm -rf "$dir"
}

done_n=0 failed=0
for item in "${TODO[@]}"; do
  (( done_n + failed < COMPACT_MAX_DAYS )) || { log "limit of $COMPACT_MAX_DAYS reached, rest next run"; break; }
  cam=${item%%$'\t'*}; day=${item#*$'\t'}
  if compact_day "$cam" "$day"; then done_n=$((done_n + 1)); else failed=$((failed + 1)); fi
done
log "done: ${#TODO[@]} candidates, $done_n processed, $failed failed"
(( failed == 0 ))
