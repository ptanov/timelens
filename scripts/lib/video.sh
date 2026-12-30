# shellcheck shell=bash
# Encode a list of JPEG frames into one timelapse MP4 (one frame per video
# frame, VIDEO_FPS frames per second). All frames are scaled/padded to the size
# of the first one. Codec:
#   av1  (default) - about a quarter of the JPEG size; plays in current Chrome,
#                    Edge and Firefox, but Safari only on devices with AV1
#                    hardware (iPhone 15 Pro and newer, Apple M3 and newer)
#   h264           - plays everywhere, roughly twice the size of av1
: "${VIDEO_FPS:=10}"
: "${VIDEO_CODEC:=av1}"
: "${VIDEO_CRF:=}"
: "${VIDEO_GOP:=12}"   # keyframe every 12 frames: fast seeking in the viewer

# encode_video <list-file (one JPEG path per line)> <out.mp4> <width> <height>
encode_video() {
  local list="$1" out="$2" w="$3" h="$4" dur codec_args
  local concat="$out.concat.txt"
  w=$(( w / 2 * 2 )); h=$(( h / 2 * 2 ))
  dur=$(awk -v f="$VIDEO_FPS" 'BEGIN { printf "%.6f", 1 / f }')
  : >"$concat"
  while IFS= read -r f; do
    printf "file '%s'\nduration %s\n" "${f//\'/\'\\\'\'}" "$dur" >>"$concat"
  done <"$list"
  case "$VIDEO_CODEC" in
    av1)  codec_args=(-c:v libsvtav1 -preset "${VIDEO_PRESET:-6}" -crf "${VIDEO_CRF:-24}" -svtav1-params "keyint=${VIDEO_GOP}") ;;
    h264) codec_args=(-c:v libx264 -preset "${VIDEO_PRESET:-slow}" -crf "${VIDEO_CRF:-22}" -g "$VIDEO_GOP") ;;
    *)    echo "unknown VIDEO_CODEC: $VIDEO_CODEC" >&2; return 1 ;;
  esac
  ffmpeg -nostdin -v error -y -f concat -safe 0 -i "$concat" -fps_mode passthrough \
    -vf "scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p" \
    "${codec_args[@]}" -an -movflags +faststart -f mp4 "$out" 2> >(grep -v '^Svt\[' >&2)
  local rc=$?
  rm -f "$concat"
  return $rc
}

# video_frame_count <file.mp4> -> number of video frames
video_frame_count() {
  ffprobe -v error -select_streams v:0 -count_packets -show_entries stream=nb_read_packets \
    -of csv=p=0 "$1"
}
