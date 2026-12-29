#!/usr/bin/env python3
"""Local development server for the viewer.

Serves viewer/public/ at / and the local storage directory (default ./data) at
/media/, the same paths the Cloudflare Pages Function uses in production.

Usage: scripts/dev-server.py [--port 8080] [--data ./data]
"""
import argparse
import functools
import http.server
import os
import posixpath
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, viewer_dir, data_dir, **kwargs):
        self.viewer_dir = viewer_dir
        self.data_dir = data_dir
        super().__init__(*args, directory=viewer_dir, **kwargs)

    def translate_path(self, path):
        path = urllib.parse.urlsplit(path).path
        path = posixpath.normpath(urllib.parse.unquote(path))
        base = self.viewer_dir
        if path == "/media" or path.startswith("/media/"):
            base = self.data_dir
            path = path[len("/media"):]
        parts = [p for p in path.split("/") if p and p not in (".", "..")]
        return os.path.join(base, *parts)

    def end_headers(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/media/frames/"):
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--bind", default="0.0.0.0")
    ap.add_argument("--data", default=os.path.join(ROOT, "data"))
    args = ap.parse_args()
    handler = functools.partial(
        Handler,
        viewer_dir=os.path.join(ROOT, "viewer", "public"),
        data_dir=os.path.abspath(args.data),
    )
    server = http.server.ThreadingHTTPServer((args.bind, args.port), handler)
    print(f"TimeLens dev server on http://{args.bind}:{args.port}/ (data: {args.data})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
