#!/usr/bin/env bash
# Copy a published multi-arch image to another registry without rebuilding it.
# :latest is copied only when the source's :latest is the same image, so
# mirroring an old release never moves it.
#
#   SOURCE_IMAGE=ghcr.io/ceneka/lazybackup TARGET_IMAGE=docker.io/ceneka/lazybackup \
#     scripts/mirror-image.sh v0.11.0
set -euo pipefail

TAG="${1:-}"
: "${SOURCE_IMAGE:?set SOURCE_IMAGE}" "${TARGET_IMAGE:?set TARGET_IMAGE}"

if ! [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  echo "error: expected a release tag such as v1.2.3, got '$TAG'" >&2
  exit 1
fi

# The digest is the SHA-256 of the raw manifest. Some buildx versions print the
# whole description for --format '{{.Manifest.Digest}}', so compute it.
digest() {
  docker buildx imagetools inspect --raw "$1" | sha256sum | sed 's/^/sha256:/; s/ .*//'
}

source_digest="$(digest "$SOURCE_IMAGE:$TAG")"
latest_digest="$(digest "$SOURCE_IMAGE:latest")"

tags=("$TAG")
if [ "$source_digest" = "$latest_digest" ]; then
  tags+=(latest)
else
  echo "$TAG is not the current latest release: leaving :latest alone"
fi

args=()
for tag in "${tags[@]}"; do args+=(-t "$TARGET_IMAGE:$tag"); done
# By digest: the tag cannot move between the check above and the copy.
docker buildx imagetools create "${args[@]}" "$SOURCE_IMAGE@$source_digest"

for tag in "${tags[@]}"; do
  copied="$(digest "$TARGET_IMAGE:$tag")"
  if [ "$copied" != "$source_digest" ]; then
    echo "error: $TARGET_IMAGE:$tag is $copied, expected $source_digest" >&2
    exit 1
  fi
  echo "$TARGET_IMAGE:$tag $copied"
done
