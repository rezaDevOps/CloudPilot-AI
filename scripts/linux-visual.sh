#!/usr/bin/env bash
#
# Runs the visual suite inside the exact image CI uses.
#
#   scripts/linux-visual.sh <pnpm-filter>            verify against committed baselines
#   scripts/linux-visual.sh <pnpm-filter> --update    regenerate them
#
# Used by both `@cloudpilot/ui` (widget states) and `@cloudpilot/web` (whole
# dashboards). One script, one image, one set of rendering flags: a second
# visual-test architecture would be a second thing to keep deterministic.
#
# Baselines are per platform, and CI is the authority: the Linux set is what
# gates a merge, so it has to be produced by the same OS, the same fonts and the
# same browser build that will later compare against it. Running this on a
# developer's machine — rather than letting CI write its own baselines on first
# run — is what keeps a baseline a deliberate, reviewable artefact instead of a
# snapshot of whatever CI happened to render that day.
#
# `--platform linux/amd64` is explicit because an Apple Silicon host would
# otherwise build an arm64 container, and a baseline rendered on a different
# architecture is not the baseline CI will compare against.

set -euo pipefail

# Must match the `@playwright/test` version pinned in packages/ui/package.json.
# The image ships the browser build that version expects; a mismatch would mean
# generating baselines with one Chromium and comparing them with another.
IMAGE="mcr.microsoft.com/playwright:v1.62.1-noble"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

filter="${1:-}"
if [[ -z "${filter}" ]]; then
  echo "usage: scripts/linux-visual.sh <pnpm-filter> [--update]" >&2
  exit 2
fi

case "${filter}" in
  @cloudpilot/ui) package_dir="packages/ui" ;;
  @cloudpilot/web) package_dir="apps/web" ;;
  *)
    echo "Unknown filter: ${filter}. Add its directory to this script." >&2
    exit 2
    ;;
esac

screenshots="${repo_root}/${package_dir}/visual/__screenshots__"

mode="verify"
if [[ "${2:-}" == "--update" ]]; then
  mode="update"
fi

pinned_version="$(node -p "require('${repo_root}/${package_dir}/package.json').devDependencies['@playwright/test']")"
image_version="${IMAGE##*:v}"
image_version="${image_version%%-*}"

if [[ "${pinned_version}" != "${image_version}" ]]; then
  echo "The image (${image_version}) and the pinned @playwright/test (${pinned_version}) disagree." >&2
  echo "Update IMAGE in this script and the container: line in .github/workflows/ci.yml together." >&2
  exit 1
fi

mkdir -p "${screenshots}"

if [[ "${mode}" == "update" ]]; then
  command="pnpm --filter ${filter} test:visual:update && cp /work/${package_dir}/visual/__screenshots__/*-linux.png /out/"
else
  # CI=true makes Playwright refuse to write a missing snapshot, so an absent
  # baseline fails the run instead of silently minting one that always passes.
  command="CI=true pnpm --filter ${filter} test:visual"
fi

echo "→ ${mode} Linux baselines for ${filter} in ${IMAGE} (linux/amd64)"

# The source is streamed in as a tar rather than bind-mounted: the host
# node_modules holds darwin/arm64 binaries, and mounting them over a Linux
# container would break esbuild, rollup and the Playwright driver.
#
# COPYFILE_DISABLE stops macOS tar emitting AppleDouble `._*` sidecar files for
# extended attributes. They are binary, they land beside every source file, and
# Playwright cheerfully tries to parse `._screenshots.spec.ts` as a test.
COPYFILE_DISABLE=1 tar -cf - --no-xattrs \
  --exclude='._*' \
  --exclude='./node_modules' \
  --exclude='*/node_modules' \
  --exclude='./.git' \
  --exclude='*/dist' \
  --exclude='*/.turbo' \
  --exclude='./.turbo' \
  --exclude='*/coverage' \
  --exclude='*/test-results' \
  --exclude='*/playwright-report' \
  -C "${repo_root}" . \
| docker run --rm -i \
    --platform linux/amd64 \
    --ipc=host \
    -v "${screenshots}:/out" \
    -w /work \
    "${IMAGE}" \
    bash -euo pipefail -c "
      mkdir -p /work && tar -xf - -C /work
      corepack enable
      pnpm install --frozen-lockfile
      # Dependencies only, not the package itself. The widget catalogue's story
      # host imports source directly and needs none of this; the web application
      # imports built packages, and a container starts with no dist at all
      # because the tar deliberately excludes emitted output.
      pnpm --filter "${filter}^..." build
      ${command}
    "

echo "✔ ${mode} complete"
