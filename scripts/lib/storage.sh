# shellcheck shell=bash
# Storage abstraction with two backends:
#   local - files under $LOCAL_DIR (development, no accounts needed)
#   s3    - Cloudflare R2 through the aws CLI (S3 API)
#
# storage_get <key> <dest-file>  -> 0 found, 1 not found, 2 other error
# storage_put <src-file> <key> <content-type> <cache-control>
# storage_usage                  -> prints "<bytes> <objects>" for the whole store

storage_init() {
  case "${STORAGE_BACKEND:-local}" in
    local)
      : "${LOCAL_DIR:=./data}"
      mkdir -p "$LOCAL_DIR"
      LOCAL_DIR="$(cd "$LOCAL_DIR" && pwd)"
      ;;
    s3)
      : "${R2_ACCOUNT_ID:?R2_ACCOUNT_ID is required for STORAGE_BACKEND=s3}"
      : "${R2_ACCESS_KEY_ID:?R2_ACCESS_KEY_ID is required for STORAGE_BACKEND=s3}"
      : "${R2_SECRET_ACCESS_KEY:?R2_SECRET_ACCESS_KEY is required for STORAGE_BACKEND=s3}"
      : "${R2_BUCKET:?R2_BUCKET is required for STORAGE_BACKEND=s3}"
      require_tools aws
      export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
      export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
      export AWS_DEFAULT_REGION=auto
      # R2 does not support the newer default checksum headers of aws-cli >= 2.23
      export AWS_REQUEST_CHECKSUM_CALCULATION=when_required
      export AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
      S3_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
      ;;
    *) die "unknown STORAGE_BACKEND: ${STORAGE_BACKEND}" ;;
  esac
}

storage_get() {
  local key="$1" dest="$2"
  case "${STORAGE_BACKEND:-local}" in
    local)
      [[ -f "$LOCAL_DIR/$key" ]] || return 1
      cp "$LOCAL_DIR/$key" "$dest" || return 2
      ;;
    s3)
      local err
      if err=$(aws s3api get-object --endpoint-url "$S3_ENDPOINT" \
                 --bucket "$R2_BUCKET" --key "$key" "$dest" 2>&1 >/dev/null); then
        return 0
      fi
      if grep -qE 'NoSuchKey|Not Found|404' <<<"$err"; then
        return 1
      fi
      log "storage_get $key failed: $err"
      return 2
      ;;
  esac
}

storage_put() {
  local src="$1" key="$2" ctype="$3" cache="$4"
  case "${STORAGE_BACKEND:-local}" in
    local)
      mkdir -p "$(dirname "$LOCAL_DIR/$key")"
      cp "$src" "$LOCAL_DIR/$key.part" && mv -f "$LOCAL_DIR/$key.part" "$LOCAL_DIR/$key"
      ;;
    s3)
      aws s3api put-object --endpoint-url "$S3_ENDPOINT" \
        --bucket "$R2_BUCKET" --key "$key" --body "$src" \
        --content-type "$ctype" --cache-control "$cache" >/dev/null
      ;;
  esac
}

# shellcheck disable=SC2034  # used by scripts that source this file
CACHE_IMMUTABLE="public, max-age=31536000, immutable"
# shellcheck disable=SC2034
CACHE_NONE="no-cache"

# storage_usage - total size and number of objects (one listing of the store)
storage_usage() {
  case "${STORAGE_BACKEND:-local}" in
    local)
      find "$LOCAL_DIR" -type f -printf '%s\n' 2>/dev/null | awk '{b += $1; n++} END {printf "%d %d\n", b, n}'
      ;;
    s3)
      aws s3 ls --endpoint-url "$S3_ENDPOINT" --recursive --summarize "s3://$R2_BUCKET/" \
        | awk '/Total Objects:/ {n = $3} /Total Size:/ {b = $3} END {if (b == "") exit 1; printf "%d %d\n", b, n}'
      ;;
  esac
}

# storage_delete_prefix <prefix/>  - delete every object under a prefix
storage_delete_prefix() {
  local prefix="$1"
  [[ "$prefix" == */ && "$prefix" != / ]] || { log "refusing to delete prefix '$prefix'"; return 2; }
  case "${STORAGE_BACKEND:-local}" in
    local) rm -rf "${LOCAL_DIR:?}/$prefix" ;;
    s3) aws s3 rm --endpoint-url "$S3_ENDPOINT" --recursive --only-show-errors "s3://$R2_BUCKET/$prefix" ;;
  esac
}

# storage_sync_down <prefix/> <dest-dir>  - copy every object under a prefix
# into dest-dir, skipping files that are already there (resumable)
storage_sync_down() {
  local prefix="$1" dest="$2"
  mkdir -p "$dest"
  case "${STORAGE_BACKEND:-local}" in
    local)
      [[ -d "$LOCAL_DIR/$prefix" ]] || return 0
      cp -r --update=none "$LOCAL_DIR/$prefix." "$dest/"
      ;;
    s3) aws s3 sync --endpoint-url "$S3_ENDPOINT" --only-show-errors --size-only "s3://$R2_BUCKET/$prefix" "$dest" ;;
  esac
}
