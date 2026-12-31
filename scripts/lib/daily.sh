# shellcheck shell=bash
# Daily list: daily/<cam>.json holds one frame per local (Sofia) day, the one
# closest to 12:00, so the viewer can play long periods (one frame per day)
# with a single request instead of one manifest per day.
#
#   {"camera": "<cam>", "days": {"YYYY-MM-DD": ENTRY, ...}}
#   ENTRY = {t, w, h, key, thumb?}      day still kept as frames
#         | {t, w, h, video, vi}        compacted day (frame vi of video)
#
# Kept up to date by capture.sh (every stored frame), rewritten by compact.sh
# (frames -> video). Needs storage.sh and common.sh.

DAILY_TZ="Europe/Sofia"

# jq definitions shared by the functions below (run jq with TZ=$DAILY_TZ)
# shellcheck disable=SC2016
DAILY_JQ='
  def lday: .t | fromdateiso8601 | strflocaltime("%Y-%m-%d");
  def noon_dist: .t | fromdateiso8601
    | ((strflocaltime("%H") | tonumber) * 3600 + (strflocaltime("%M") | tonumber) * 60
       + (strflocaltime("%S") | tonumber) - 43200) | fabs;
  def dentry: {t, w, h} + (if .key then {key} + (if .thumb then {thumb} else {} end)
                           else {video, vi} end);
  # merge candidate frames (manifest frames, + .video for compacted days)
  def merge($cands):
    reduce ($cands[] | select(.key or (.video and .vi != null))) as $f (.;
      ($f | lday) as $d
      | if (.days[$d] == null) or (($f | noon_dist) < (.days[$d] | noon_dist))
           or (.days[$d].t == $f.t)
        then .days[$d] = ($f | dentry) else . end);
  # frames of a manifest as candidates
  def cands: (.video // null) as $v | [.frames[]? | if $v then . + {video: $v} else . end];
'

# daily_update <cam> <manifest-file> <workdir> [<utc-day>...]
#   Merges the frames of <manifest-file> into daily/<cam>.json. If the daily
#   file does not exist yet it is first built from the manifests of the given
#   UTC days (the camera's days from index.json). Never overwrites a daily file
#   it could not read. Returns non-zero on failure.
daily_update() {
  local cam="$1" manifest="$2" dir="$3"; shift 3
  local key="daily/$cam.json" daily="$dir/daily.json" rc=0
  storage_get "$key" "$daily" || rc=$?
  case $rc in
    0) ;;
    1)
      (( $# > 0 )) || return 0   # no list of days to build from (index unreadable): later
      jq -n --arg cam "$cam" '{camera: $cam, days: {}}' >"$daily"
      local d m="$dir/daily-src.json"
      for d in "$@"; do
        storage_get "manifests/$cam/$d.json" "$m" || continue
        TZ=$DAILY_TZ jq --slurpfile m "$m" "$DAILY_JQ merge(\$m[0] | cands)" "$daily" >"$daily.new" &&
          mv "$daily.new" "$daily"
      done
      ;;
    *) return 1 ;;
  esac
  TZ=$DAILY_TZ jq -S --slurpfile m "$manifest" "$DAILY_JQ merge(\$m[0] | cands)" "$daily" >"$daily.new" || return 1
  if (( rc == 0 )) && cmp -s <(jq -S . "$daily") "$daily.new"; then return 0; fi
  storage_put "$daily.new" "$key" application/json "$CACHE_NONE"
}

# daily_compacted <cam> <new-manifest-file> <workdir>
#   After compaction: entries that point at frames of this manifest now point
#   at the video. Missing daily file: nothing to do (capture builds it later).
daily_compacted() {
  local cam="$1" manifest="$2" dir="$3"
  local key="daily/$cam.json" daily="$dir/daily.json" rc=0
  storage_get "$key" "$daily" || rc=$?
  (( rc == 1 )) && return 0
  (( rc == 0 )) || return 1
  jq -S --slurpfile m "$manifest" '
    ($m[0].video) as $v
    | ($m[0].frames | map({key: .t, value: .vi}) | from_entries) as $vi
    | .days |= map_values(if .key and ($vi[.t] != null)
                          then {t, w, h, video: $v, vi: $vi[.t]} else . end)
  ' "$daily" >"$daily.new" || return 1
  cmp -s <(jq -S . "$daily") "$daily.new" && return 0
  storage_put "$daily.new" "$key" application/json "$CACHE_NONE"
}
