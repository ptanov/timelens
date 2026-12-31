#!/usr/bin/env bash
# Export a period to a folder for offline use, e.g. a yearly backup on an
# external disk. The result works without internet, server or key: open
# index.html in a browser (the viewer reads the data from the folder).
#
#   OUT/index.html, app.js, style.css     the viewer
#   OUT/media/index.json                  cameras and days of the export
#   OUT/media/manifests/<cam>/<day>.json  per day: frame times, sizes
#   OUT/media/frames/<cam>/YYYY/MM/DD/    the JPEG frames (days not compacted yet)
#   OUT/media/videos/<cam>/YYYY/MM/DD.mp4 daily timelapse videos
#   (every .json also has a .js twin: browsers only load scripts from disk)
#
# Resumable: files already in OUT are not downloaded again, so an interrupted
# export continues where it stopped when you run the same command again.
#
# Usage:
#   scripts/export.sh --from 2026-01-01 --to 2026-12-31 --out /media/hdd/timelens-2026 [--video] [--cameras a,b]
#     --from, --to  UTC days (inclusive)
#     --video       also render a daily MP4 for days that are still frames
#                   (EXPORT_CODEC=h264 by default: plays in every player)
#     --cameras     only these camera ids (comma separated)
# Storage settings come from the environment or .env, like capture.sh. A
# read-only R2 API token is enough (and recommended) for exports.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/common.sh
. "$ROOT/scripts/lib/common.sh"
# shellcheck source=scripts/lib/storage.sh
. "$ROOT/scripts/lib/storage.sh"

usage() { sed -n '/^# Usage:/,/^# Storage/p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

FROM="" TO="" OUT="" VIDEO=0 ONLY=""
while (( $# )); do
  case "$1" in
    --from) FROM="${2:-}"; shift 2 ;;
    --to) TO="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --video) VIDEO=1; shift ;;
    --cameras) ONLY="${2:-}"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done
[[ "$FROM" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && "$TO" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && -n "$OUT" ]] || usage
[[ "$FROM" > "$TO" ]] && die "--from is after --to"

load_env "$ROOT"
cd "$ROOT"
# Exports use H.264 unless EXPORT_CODEC says otherwise.
VIDEO_CODEC="${EXPORT_CODEC:-h264}"
# shellcheck source=scripts/lib/video.sh
. "$ROOT/scripts/lib/video.sh"

require_tools jq
(( VIDEO )) && require_tools ffmpeg ffprobe
storage_init

mkdir -p "$OUT/media"
OUT="$(cd "$OUT" && pwd)"
M="$OUT/media"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# JSON file plus its .js twin for the offline viewer
write_json() {  # <src.json> <path relative to media/>
  local src="$1" rel="$2"
  mkdir -p "$(dirname "$M/$rel")"
  jq -c . "$src" >"$M/$rel"
  { printf 'TIMELENS_JSONP(%s, ' "$(jq -Rn --arg p "$rel" '$p')"; cat "$M/$rel"; printf ');\n'; } >"$M/$rel.js"
}

fetch_file() {  # <key> <dest>: download unless already there
  local key="$1" dest="$2"
  [[ -s "$dest" ]] && return 0
  mkdir -p "$(dirname "$dest")"
  storage_get "$key" "$dest.part" && mv "$dest.part" "$dest"
}

storage_get index.json "$WORK/index.json" || die "cannot read index.json"

# camera<TAB>day pairs in the period
mapfile -t TODO < <(jq -r --arg from "$FROM" --arg to "$TO" --arg only "$ONLY" '
  ($only | split(",") | map(select(length > 0))) as $only
  | .days | to_entries[]
  | select(($only | length) == 0 or (.key as $k | $only | index($k)))
  | .key as $cam | .value[] | select(. >= $from and . <= $to) | "\($cam)\t\(.)"
' "$WORK/index.json")
(( ${#TODO[@]} )) || die "nothing to export between $FROM and $TO"
log "exporting ${#TODO[@]} camera-days ($FROM .. $TO) to $OUT"

# viewer
cp "$ROOT"/viewer/public/* "$OUT/"

i=0 failed=0
for item in "${TODO[@]}"; do
  i=$((i + 1))
  cam=${item%%$'\t'*}; day=${item#*$'\t'}; ymd=${day//-//}
  mf="$WORK/manifest.json"
  if ! storage_get "manifests/$cam/$day.json" "$mf"; then
    log "[$i/${#TODO[@]}] $cam $day: cannot read manifest"; failed=$((failed + 1)); continue
  fi

  if jq -e '.video' "$mf" >/dev/null; then
    # compacted day: the video is the archive
    if ! fetch_file "$(jq -r '.video.key' "$mf")" "$M/$(jq -r '.video.key' "$mf")"; then
      log "[$i/${#TODO[@]}] $cam $day: video download failed"; failed=$((failed + 1)); continue
    fi
    write_json "$mf" "manifests/$cam/$day.json"
    log "[$i/${#TODO[@]}] $cam $day: video"
    continue
  fi

  dir="$M/frames/$cam/$ymd"
  if ! storage_sync_down "frames/$cam/$ymd/" "$dir"; then
    log "[$i/${#TODO[@]}] $cam $day: frame download failed"; failed=$((failed + 1)); continue
  fi
  # frames that are present locally, in manifest order
  jq -r '.frames[].key' "$mf" | while IFS= read -r key; do
    [[ -s "$M/$key" ]] && printf '%s\n' "$key"
  done >"$WORK/present.txt"
  n=$(wc -l <"$WORK/present.txt")
  note="$n frames"

  if (( VIDEO && n > 0 )); then
    vkey="videos/$cam/$ymd.mp4"
    size=$(jq -r '[.frames[] | "\(.w)x\(.h)"] | group_by(.) | max_by(length)[0]' "$mf")
    if [[ ! -s "$M/$vkey" ]]; then
      mkdir -p "$(dirname "$M/$vkey")"
      sed "s#^#$M/#" "$WORK/present.txt" >"$WORK/list.txt"
      if encode_video "$WORK/list.txt" "$M/$vkey.part" "${size%x*}" "${size#*x}" &&
         [[ "$(video_frame_count "$M/$vkey.part")" == "$n" ]]; then
        mv "$M/$vkey.part" "$M/$vkey"
      else
        rm -f "$M/$vkey.part"
        log "[$i/${#TODO[@]}] $cam $day: video encode failed"; failed=$((failed + 1))
      fi
    fi
    if [[ -s "$M/$vkey" ]]; then
      # keep the JPEG keys (the viewer prefers them) and add the video index
      jq --arg key "$vkey" --arg codec "$VIDEO_CODEC" --argjson fps "$VIDEO_FPS" \
         --argjson present "$(jq -R . "$WORK/present.txt" | jq -s .)" '
        .video = {key: $key, codec: $codec, fps: $fps}
        | .frames |= (reduce .[] as $f ({i: 0, out: []};
            if ($present | index($f.key)) then .out += [$f + {vi: .i}] | .i += 1
            else .out += [$f] end) | .out)
      ' "$mf" >"$mf.new" && mv "$mf.new" "$mf"
      note="$note + video"
    fi
  fi
  write_json "$mf" "manifests/$cam/$day.json"
  log "[$i/${#TODO[@]}] $cam $day: $note"
done

# index of the export: its cameras and only the exported days
jq --arg from "$FROM" --arg to "$TO" --arg only "$ONLY" '
  ($only | split(",") | map(select(length > 0))) as $only
  | .days |= (with_entries(select(($only | length) == 0 or (.key as $k | $only | index($k))))
              | map_values(map(select(. >= $from and . <= $to))) | with_entries(select(.value | length > 0)))
  | .days as $d | .cameras |= map(select($d[.id]))
  | del(.usage)
' "$WORK/index.json" >"$WORK/index.out.json"
write_json "$WORK/index.out.json" index.json

cat >"$OUT/README.txt" <<EOF
TimeLens export, UTC days $FROM .. $TO (created $(date -u +%FT%TZ))

Open index.html in a web browser (double-click). No internet needed.
  media/frames/<camera>/YYYY/MM/DD/HHMMSS.jpg   frames (UTC time in the name)
  media/videos/<camera>/YYYY/MM/DD.mp4          daily timelapse videos
  media/manifests/<camera>/YYYY-MM-DD.json      exact time and size of each frame
Videos in AV1 need a recent browser or player (VLC, mpv, Chrome, Firefox).
EOF

log "done: ${#TODO[@]} camera-days, $failed failed, $(du -sh "$OUT" | cut -f1) in $OUT"
(( failed == 0 ))
