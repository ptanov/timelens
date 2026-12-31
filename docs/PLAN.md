# TimeLens - plan

## Goal

Capture a frame from several webcams every 10 minutes, keep an archive, and
play it back as a timelapse in a browser with timeline navigation and
security-camera style zoom/pan. Target cost: $0 (free tiers, one account per
provider).

## Architecture

```
GitHub (public repo, code only)            Cloudflare (one account)
+-----------------------------+            +--------------------------------------+
| Actions: capture every 10m  |--S3 API--> | R2 bucket "timelens" (private)       |
| Actions: nightly compaction |--S3 API--> |   frames/ manifests/ videos/ status/ |
| Secret: TIMELENS_STREAMS    |            |                ^ binding             |
+-----------------------------+            | Pages: viewer + /media/* Function    |
                                           | Access: secret-key links             |
                                           +--------------------------------------+
                                  timelens.<your-domain> (CNAME -> <project>.pages.dev)
```

- The R2 bucket is never public. The viewer reads objects through a Pages
  Function on the same origin (no CORS, no public bucket).
- Camera source URLs exist only in the `TIMELENS_STREAMS` secret / local `.env`.

## Cameras

Defined in `TIMELENS_STREAMS` (JSON array of `{id, label, group?, type, url, referer?}`).

- `type: jpeg` - direct snapshot URL, downloaded with `curl`, stored as-is.
- `type: hls`  - `.m3u8` stream, one frame grabbed with `ffmpeg`, stored as
  JPEG at full resolution (no scaling).
- `type: json` - a JSON document that holds the current image URL (selected
  with the jq expression in `image`), then downloaded like `jpeg`.
- Optional `max_width` + `quality` downscale very large frames (e.g. 4K ->
  2560x1440 at JPEG q6: ~37% of the size, hard to tell apart).
- Optional `referer` is sent as an HTTP header (only with the owner's consent).
- A camera that is down is skipped and recorded in its status; it is picked up
  again automatically when it comes back.

## Storage layout (R2, UTC)

```
frames/<cam>/YYYY/MM/DD/HHMMSS.jpg      full-resolution frames (last ~14 days)
thumbs/<cam>/YYYY/MM/DD/HHMMSS.jpg      640 px grid thumbnails (same lifetime)
manifests/<cam>/YYYY-MM-DD.json         [{t, key, sha256, w, h, luma}] per day;
                                        after compaction {video, frames: [{t, vi, ...}]}
videos/<cam>/YYYY/MM/DD.mp4             compacted older days (one frame per capture)
daily/<cam>.json                        one frame per local day (closest to noon),
                                        for playing long periods; kept by capture,
                                        repointed to the video by compaction
status/<cam>.json                       last success, last error, offline since
index.json                              cameras (id, label, group) + available days
                                        + storage usage (refreshed hourly)
```

## Capture (`scripts/capture.sh`, every 10 minutes)

Per camera, in parallel:

1. Grab the frame (`curl` for jpeg, `ffmpeg -frames:v 1` for hls); validate
   HTTP status, content type and image header.
2. Deduplicate: compare SHA-256 with the last stored frame of the camera;
   skip if identical.
3. Record size and average luma (brightness) of the frame. Frames are kept
   day and night (every 10 minutes); dark frames are small and compress well
   in the daily video, and night frames still show e.g. snowfall under lights.
   The viewer can use luma to skip dark frames during playback.
4. Upload the frame, then update the day manifest, `index.json` (new day only)
   and `status/<cam>.json`.

- Storage backends: `s3` (R2 via `aws s3 --endpoint-url`) and `local`
  (directory, for development without any accounts).
- The run fails only if every camera fails.
- Workflow `concurrency` group prevents overlapping runs updating manifests.
- Approx. R2 operations: ~55k Class A / month (free: 1M).

## Compaction (`scripts/compact.sh`, nightly)

For every day older than ~14 days and every camera:

1. Download the day's frames.
2. Encode one MP4 at the frames' resolution, one video frame per capture.
   Default codec AV1 (`VIDEO_CODEC=av1`, CRF 24): measured at 9-27% of the
   JPEG size with little visible loss. AV1 plays in current Chrome, Edge and
   Firefox; Safari only with AV1 hardware (iPhone 15 Pro+, Apple M3+).
   `VIDEO_CODEC=h264` plays everywhere at roughly twice the size.
3. Verify the frame count, upload the video, then rewrite the manifest: each
   frame gets its index in the video (`vi`) instead of a JPEG `key`.
4. Only then delete the day's frames.

Idempotent: compacted days are skipped, failed days are retried next run.
The workflow runs daily; `KEEP_FRAMES_DAYS` and `VIDEO_CODEC` can be set as
repository variables.

## Viewer (`viewer/public/`, plain HTML/JS/CSS, no build step)

- Camera picker and a synchronized grid (all cameras at the same moment).
- Timeline: calendar of days with data, hour strip with frame density.
  Times shown in Europe/Sofia.
- Playback: play/pause, reverse, frame step, speed, slider, keyboard
  shortcuts, preloading of upcoming frames.
- Zoom/pan: wheel zoom around the cursor, drag to pan, pinch and one-finger
  pan on touch, double-click to reset; zoom stays while playing.
- Live mode: periodic refresh, "camera offline since ..." badge.
- Compacted days play from the daily MP4 with the same controls.
- Shareable URL state (camera, time, zoom).

## Access control

- A Pages Function middleware (`viewer/functions/_middleware.js`) checks a
  secret key (`?key=...` on first visit, then a cookie). Without a valid key
  every path returns 404. `/media/*` is served from R2 by
  `viewer/functions/media/[[path]].js`, allowing only the known key layout.
- Keys are stored in the `ACCESS_KEYS` Pages secret, never in the repository;
  several keys can exist and each can be revoked.
- Later: per-camera public flag for cameras whose owners agree.

## Free tier limits to watch

- R2 storage 10 GB (compaction keeps us under it; usage printed in the log).
- Pages Functions 100k requests/day.
- GitHub scheduled workflows can be delayed or skipped; they are disabled
  after 60 days without repository activity (nightly job keeps the repo active).
- R2 may require a payment method on file even on the free tier.

## Roadmap

1. Repository skeleton, `.env.example`, this plan.
2. `capture.sh` with the local backend, tested against the real cameras.
3. Viewer v1 locally on the captured frames.
4. Cloud setup (GitHub repo, R2 bucket + token, Pages project, CNAME,
   access keys), `s3` backend, capture workflow.
5. Viewer v2: full timeline, grid, zoom/pan, live mode.
6. Nightly compaction to MP4. (done)
7. Camera groups (mountains), Kopitoto cameras, export of a period. (done)
8. Later: offline alerts, per-camera public access.
