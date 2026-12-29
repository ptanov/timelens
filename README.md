# TimeLens

Archive frames from webcams every 10 minutes and play them back as a timelapse.

- Capture: GitHub Actions + Bash (`curl`, `ffmpeg`, `aws` CLI, `jq`)
- Storage: Cloudflare R2 (private bucket)
- Viewer: static HTML/JS on Cloudflare Pages, served at `timelens.<your-domain>`,
  access via secret-key links

Camera source URLs are not part of this repository. They are provided through
the `TIMELENS_STREAMS` secret (see `.env.example`).

See [docs/PLAN.md](docs/PLAN.md) for the design and roadmap.

## Status

Work in progress.
