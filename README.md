# TimeLens

Archives a frame from a set of webcams every 10 minutes and plays the archive
back as a timelapse in the browser (timeline, zoom/pan, grid of all cameras,
keyboard shortcuts and touch gestures).

- **Capture**: GitHub Actions + Bash (`curl`, `ffmpeg`, `aws` CLI, `jq`)
- **Storage**: Cloudflare R2, private bucket
- **Viewer**: static HTML/JS on Cloudflare Pages on your own (sub)domain,
  only reachable with a secret-key link

Camera source URLs are **not** part of this repository. They live only in the
`TIMELENS_STREAMS` secret (GitHub) and in the local, git-ignored `.env`.

Design and roadmap: [docs/PLAN.md](docs/PLAN.md).

## Repository layout

```
.github/workflows/capture.yml     scripts/capture.sh -> R2 (started by cron/ every 10 min)
.github/workflows/compact.yml     daily: days older than 14 days -> one video per camera
.github/workflows/keepalive.yml   monthly: keeps the schedule from being auto-disabled
scripts/capture.sh                grab -> validate -> dedup -> upload -> manifest/status/index
scripts/compact.sh                frames of old days -> MP4 (AV1), then deletes the frames
scripts/export.sh                 download a period for offline use (external disk backup)
scripts/lib/                      shared helpers, storage backends (local | s3)
scripts/dev-server.py             local viewer server (viewer/public + ./data at /media/)
viewer/public/                    the viewer (index.html, app.js, style.css)
viewer/functions/_middleware.js   secret-key access check (Cloudflare Pages Function)
viewer/functions/media/[[path]].js serves /media/* from the private R2 bucket
viewer/wrangler.toml              Pages config: output dir + R2 binding
cron/worker.js                    Cloudflare Worker source: starts the workflows on time
```

---

## Setup (one time)

Order matters a little: create the storage and the secrets **before** pushing
the workflows, otherwise the first scheduled runs fail and GitHub emails you.

You need: a GitHub account, a Cloudflare account, access to the DNS of
your domain, and this repository locally with your `.env`.

### 1. Cloudflare R2 bucket

1. Log in to <https://dash.cloudflare.com> (create a free account if needed).
2. Left menu **R2 Object Storage** -> enable R2. Cloudflare may ask for a
   payment method even for the free tier; nothing is charged within the free
   limits (10 GB storage, 1M writes and 10M reads per month).
3. **Create bucket** -> name `timelens`, location *Automatic*, default storage
   class *Standard* -> **Create bucket**.
4. Leave it **private**: do *not* enable "Public access", "r2.dev subdomain"
   or a custom domain on the bucket. The viewer reads it through the Pages
   Function instead.
5. Back in **R2 Object Storage** -> **Manage API tokens** (also shown as
   *API* / *Manage R2 API Tokens*) -> **Create API token**:
   - Permissions: **Object Read & Write**
   - Specify bucket(s): **Apply to specific buckets only** -> `timelens`
   - TTL: forever
   - **Create** and copy, the secret is shown only once:
     - **Access Key ID**
     - **Secret Access Key**
     - the S3 endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` - the
       part before `.r2...` is your **Account ID**

Optional: put the three values into your local `.env` (`R2_ACCOUNT_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) so you can also run
`STORAGE_BACKEND=s3 ./scripts/capture.sh` locally (needs the `aws` CLI).

### 2. GitHub repository and secrets

1. Create an **empty public** repository `timelens` on GitHub (no README,
   no license, no .gitignore - the files are already here).
2. Add the secrets: repository **Settings -> Secrets and variables ->
   Actions -> New repository secret**:

   | Name | Value |
   |---|---|
   | `TIMELENS_STREAMS` | the camera JSON from your `.env`, **on one line** (see below) |
   | `R2_ACCOUNT_ID` | Account ID from step 1.5 |
   | `R2_ACCESS_KEY_ID` | Access Key ID from step 1.5 |
   | `R2_SECRET_ACCESS_KEY` | Secret Access Key from step 1.5 |

   To print `TIMELENS_STREAMS` as one line (one line lets GitHub mask it
   reliably in logs):

   ```bash
   cd repositories/timelens
   ( set -a; . ./.env; jq -c . <<<"$TIMELENS_STREAMS" )
   ```

   Or with the GitHub CLI (`gh auth login` first), from the repository root:

   ```bash
   ( set -a; . ./.env
     gh secret set TIMELENS_STREAMS --repo <github-user>/timelens --body "$(jq -c . <<<"$TIMELENS_STREAMS")" )
   gh secret set R2_ACCOUNT_ID        --repo <github-user>/timelens   # prompts for the value
   gh secret set R2_ACCESS_KEY_ID     --repo <github-user>/timelens
   gh secret set R2_SECRET_ACCESS_KEY --repo <github-user>/timelens
   ```

   The bucket name defaults to `timelens`; to use another name add a
   repository **variable** (not secret) `R2_BUCKET`.

3. Push the code:

   ```bash
   cd repositories/timelens
   git remote add origin git@github.com:<github-user>/timelens.git
   git push -u origin master
   ```

### 3. First capture (test)

1. GitHub -> repository -> **Actions** -> **Capture** -> **Run workflow**.
2. Open the run. The run page shows a summary table - expect `stored` for every
   camera (a camera that is down shows `error` without failing the run).
3. Cloudflare -> R2 -> bucket `timelens` should now contain `index.json`,
   `frames/`, `manifests/`, `status/`.
4. From now on the workflow runs by itself every ~10 minutes (GitHub sometimes
   starts scheduled runs late or skips one - that is normal).
5. **Actions -> Keepalive -> Run workflow** once, to check it has the
   permissions it needs (the run should be green).

### 4. Cloudflare Pages (the viewer)

1. Cloudflare -> **Workers & Pages** -> **Create application**. The first
   screen creates a *Worker*, which is the wrong product here: Workers custom
   domains need the zone on Cloudflare, and the build fails with
   `npx wrangler deploy ... Missing entry-point`. Instead click the small
   **Looking to deploy Pages? Get started** link at the bottom ->
   **Import an existing Git repository** -> connect GitHub, select
   `timelens`. A correct Pages project has no "Deploy command" field and
   its address ends in `.pages.dev`.
2. Build settings:

   | Setting | Value |
   |---|---|
   | Project name | `timelens` (gives `<project>.pages.dev`; Cloudflare adds a suffix if the name is taken) |
   | Production branch | `master` |
   | Framework preset | None |
   | Build command | *(empty)* |
   | Build output directory | `public` |
   | Root directory (advanced) | `viewer` |

   **Save and Deploy.** The R2 binding (`BUCKET` -> `timelens`) comes from
   `viewer/wrangler.toml`, no need to add it by hand.
3. Create an access key - any random string of at least 16 characters, e.g.:

   ```bash
   openssl rand -base64 24 | tr '+/' '-_' | tr -d '='
   ```

4. Pages project -> **Settings -> Variables and Secrets -> Add**:
   type **Secret**, name `ACCESS_KEYS`, value = the key. Several keys
   (e.g. one per person) can be separated by commas.
5. Secrets apply to new deployments only: **Deployments** -> latest ->
   **...** -> **Retry deployment**.
6. Check:
   - `https://<project>.pages.dev/` -> **404 Not found** (expected, no key)
   - `https://<project>.pages.dev/?key=<your key>` -> the viewer. The key is
     stored in a cookie and removed from the address bar; bookmark the plain
     address afterwards.

### 5. Custom domain

1. Pages project -> **Custom domains** -> **Set up a custom domain** ->
   `timelens.<your-domain>` -> Continue. If the domain is not on Cloudflare,
   it shows **CNAME setup** instructions.
2. At your DNS provider add:

   | Type | Host / Name | Value / Target |
   |---|---|---|
   | CNAME | `timelens` | `<project>.pages.dev` (the exact target Cloudflare shows) |

3. Back in Cloudflare click **Check DNS records**. Activation and the HTTPS
   certificate usually take a few minutes (rarely up to 24 h).
4. Open `https://timelens.<your-domain>/?key=<your key>`.

### 6. Scheduler (Cloudflare Cron Trigger)

GitHub's own `schedule` is best effort: frequent crons are throttled to a few
runs a day. A small Worker therefore starts the workflows every 10 minutes via
the GitHub API (`workflow_dispatch`); the GitHub cron in `capture.yml` stays as
a fallback. The Worker is set up by hand in the dashboard (it can start
workflows of several repositories, so it is not deployed from this repo);
`cron/worker.js` is its source.

1. GitHub token: **Settings -> Developer settings -> Personal access tokens ->
   Fine-grained tokens -> Generate new token**:

   | Setting | Value |
   |---|---|
   | Name | `timelens-cron` |
   | Expiration | up to 1 year (set a reminder to renew it) |
   | Repository access | Only select repositories: every repo you put in `JOBS` |
   | Permissions -> Repository | **Actions: Read and write** (nothing else) |

   Every workflow in `JOBS` needs `workflow_dispatch:` under `on:` on the
   branch given as `ref`.
2. Cloudflare -> **Workers & Pages** -> **Create application** -> **Start
   with Hello World** -> name `timelens-cron` -> **Deploy**.
3. **Edit code** -> replace everything with the contents of `cron/worker.js`
   -> **Deploy**.
4. **Settings -> Triggers -> Cron Triggers -> Add**: `*/10 * * * *`.
5. **Settings -> Variables and Secrets -> Add**:
   - type **Text**, name `JOBS`, value (one entry per workflow):

     ```json
     [{"repo": "<github-user>/timelens", "workflow": "capture.yml", "ref": "master"}]
     ```
   - type **Secret**, name `GH_TOKEN`, value = the token.
6. **Settings -> Domains & Routes**: disable the `workers.dev` route and
   Preview URLs (the Worker only needs the cron trigger).
7. Check after ~10 minutes: the Actions tab shows runs with event
   **workflow_dispatch**, and Worker -> **Logs** shows `dispatched ...` lines.
   `FAILED ... HTTP 401/403` = wrong or expired token or missing permission;
   `HTTP 404` = wrong repo/workflow name or no `workflow_dispatch:` in it;
   `HTTP 422` = wrong `ref`.

To change the code later, paste the new `cron/worker.js` in **Edit code**; to
change what runs, edit `JOBS`.

---

## Sharing and revoking access

- Share a link: `https://timelens.<your-domain>/?key=<key>` (you can append a view,
  e.g. `#mode=grid`). Without a valid key every page and image is 404.
- Give each person their own key so you can revoke one without the others.
- Revoke: remove the key from `ACCESS_KEYS` and retry the latest deployment;
  cookies holding that key stop working immediately.
- Pages also serves the site on `<project>.pages.dev` - same key check.

## Adding or removing a camera

Edit the JSON in the `TIMELENS_STREAMS` secret (and in your `.env`). Each entry:

```json
{"id": "camera-id", "label": "Shown in viewer", "group": "Vitosha", "type": "jpeg|hls|json", "url": "...", "referer": "optional"}
```

- `group` (optional) groups cameras in the viewer, e.g. by mountain.
- `type: json` reads a JSON document and takes the image URL from it with the
  jq expression in `image`, e.g. `".cameras[] | select(.id == 7) | .image"`.
- `max_width` / `quality` (optional) downscale large frames before storing,
  e.g. `"max_width": 2560, "quality": 6` turns a 4K frame of ~1.5 MB into
  ~0.5 MB with little visible loss. See `.env.example`.

`id` must be lowercase letters, digits and `-` (it is used in storage paths).
Removing a camera keeps its archived frames; it just disappears from the
camera list.

## Export a period (offline backup)

`scripts/export.sh` copies a period from R2 into a folder, e.g. on an external
disk. The folder contains the viewer too: double-click `index.html` and it
works offline, with the same grid, timeline and zoom.

```bash
# on your machine: needs aws, jq (+ ffmpeg for --video)
STORAGE_BACKEND=s3 R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
  ./scripts/export.sh --from 2026-01-01 --to 2026-12-31 --out /media/hdd/timelens-2026 --video
```

- Days are UTC days, both ends included. `--cameras a,b` limits the cameras.
- `--video` also renders a daily H.264 MP4 for days that are still frames
  (compacted days are already a video and are copied as they are).
- Run the same command again to resume or to update an existing export; files
  already there are not downloaded again.
- Use a separate **read-only** R2 token for exports (R2 -> Manage API tokens ->
  "Object Read only", bucket `timelens`), so a backup machine can never
  change or delete the archive.

## Local development

```bash
# capture into ./data (no accounts needed); requires curl, jq, ffmpeg
./scripts/capture.sh

# viewer on http://localhost:8080/ (no key check locally)
./scripts/dev-server.py --port 8080
```

## Limits and costs (free tiers)

- R2: 10 GB storage free, then about US$0.015 per GB-month; no egress fees.
  Five cameras at full resolution are roughly 40 MB/day on a foggy day, more
  on clear days; the four Kopitoto cameras (2560x1440) add ~300 MB/day.
  The daily Compact workflow turns days older than 14 days into AV1 videos
  at roughly 10-30% of the size (see docs/PLAN.md).
  The viewer shows the current usage next to the Live button (and in the
  help panel). Capture lists the bucket once an hour to measure it
  (`USAGE_INTERVAL`, seconds); the free amount shown comes from
  `STORAGE_FREE_BYTES` (default 10 GB). Both can be set as repository
  variables.
- Pages Functions: 100,000 requests/day free (every frame view is one request).
- GitHub Actions: free for public repositories. Scheduled workflows are
  best effort (frequent crons run only a few times a day), hence the
  Cloudflare scheduler; the Keepalive workflow prevents the 60-day
  auto-disable of the fallback cron.
- Workers (scheduler): 100,000 requests/day and 10 ms CPU per invocation free;
  the scheduler uses 144 invocations a day and well under 1 ms CPU each.

## Troubleshooting

- **Viewer shows 404 even with the key**: `ACCESS_KEYS` not set, key shorter
  than 16 characters, or the deployment was not retried after adding it.
- **Viewer loads but shows no cameras / "No frames for this day"**: no capture
  has run yet, or the R2 binding is missing (Pages -> Settings -> Bindings
  should list `BUCKET`).
- **Capture run fails**: open the run - the summary table shows the error per
  camera. `all cameras failed` usually means wrong R2 secrets or a missing
  `TIMELENS_STREAMS`.
