#!/usr/bin/env bash
# Generate Sift's Bloodshot launch video (1080p60 MP4 + poster still) and attach it
# to a GitHub Release without committing binary video files to git.
#
# Usage:
#   ./video/render-and-release.sh [--tag video-v1] [--repo casassg/sift] [--no-release]
#
# Environment overrides:
#   BLOODSHOT_DIR    Path to an anomalyco/bloodshot checkout (default: "$HOME/bloodshot")
#   RENDER_SCALE     Render pixel scale: 2 = 1920x1080 (default), 1 = 960x540 preview
#   SHUTTER_SAMPLES  Motion blur samples: auto (default) or 1..16
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BLOODSHOT_DIR="${BLOODSHOT_DIR:-$HOME/bloodshot}"
RENDER_SCALE="${RENDER_SCALE:-2}"
SHUTTER_SAMPLES="${SHUTTER_SAMPLES:-auto}"
RELEASE_TAG="video-v1"
RELEASE_TITLE="Sift Launch Video"
GH_REPO="casassg/sift"
DO_RELEASE=1
OUT_DIR="$REPO_ROOT/.build/video"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag) RELEASE_TAG="$2"; shift 2 ;;
    --title) RELEASE_TITLE="$2"; shift 2 ;;
    --repo) GH_REPO="$2"; shift 2 ;;
    --bloodshot-dir) BLOODSHOT_DIR="$2"; shift 2 ;;
    --scale) RENDER_SCALE="$2"; shift 2 ;;
    --shutter-samples) SHUTTER_SAMPLES="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --no-release) DO_RELEASE=0; shift ;;
    -h|--help)
      sed -n '2,13p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "$OUT_DIR"

# Clone Bloodshot if not already present locally
if [[ ! -x "$BLOODSHOT_DIR/scripts/bloodshot" ]]; then
  echo "Cloning anomalyco/bloodshot into $BLOODSHOT_DIR..."
  git clone --depth 1 https://github.com/anomalyco/bloodshot.git "$BLOODSHOT_DIR"
fi

if [[ ! -d "$BLOODSHOT_DIR/pkg" || ! -d "$BLOODSHOT_DIR/.toolchain" ]]; then
  echo "==> Installing Bloodshot pinned Blood toolchain and workspace packages..."
  (cd "$BLOODSHOT_DIR" && bash scripts/install-toolchain.sh)
fi

# Auto-detect Linux Clang 19 + FFmpeg 8 local prefix if installed under ~/.local
if [[ "$(uname -s)" == "Linux" ]]; then
  if [[ -d "$HOME/.local/opt/ffmpeg-8" ]]; then
    export PATH="$HOME/.local/bin:$HOME/.local/opt/ffmpeg-8/bin:$PATH"
    export PKG_CONFIG_PATH="$HOME/.local/opt/ffmpeg-8/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
    export LD_LIBRARY_PATH="$HOME/.local/opt/ffmpeg-8/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
  if [[ -x "$HOME/.local/bin/clang-bloodshot" && -z "${BLOODSHOT_CC:-}" ]]; then
    export BLOODSHOT_CC="$HOME/.local/bin/clang-bloodshot"
  fi
fi

# Stage Sift film source and brand icon inside Bloodshot
cp "$REPO_ROOT/video/sift_promo.blood" "$BLOODSHOT_DIR/src/examples/flagship/sift_promo.blood"
mkdir -p "$BLOODSHOT_DIR/target"
cp "$REPO_ROOT/web/icon-512.png" "$BLOODSHOT_DIR/target/sift_icon.png"
export SIFT_ICON_PATH="$BLOODSHOT_DIR/target/sift_icon.png"

OUT_MP4="$OUT_DIR/sift-promo.mp4"
OUT_POSTER="$OUT_DIR/sift-promo-poster.png"

(
  cd "$BLOODSHOT_DIR"
  echo "==> Verifying sift_promo across all 480 frames..."
  ./scripts/bloodshot verify sift_promo

  echo "==> Rendering poster frame (f180)..."
  ./target/sift_promo --still "$OUT_POSTER" --at f180

  echo "==> Rendering video to $OUT_MP4 (scale=${RENDER_SCALE}x, shutter=${SHUTTER_SAMPLES})..."
  RENDER_ARGS=(--shutter-samples "$SHUTTER_SAMPLES")
  if [[ "$SHUTTER_SAMPLES" == "auto" ]]; then
    # Bloodshot's pre-render verify clamps --shutter-samples auto to 1x, causing a false
    # blur_strobe_risk warning; full 16x verify already ran cleanly above.
    RENDER_ARGS+=(--no-verify)
  fi
  if [[ "$RENDER_SCALE" == "1" ]]; then
    ./scripts/bloodshot render sift_promo "$OUT_MP4" --size 960x540 --scale 1 "${RENDER_ARGS[@]}"
  else
    ./scripts/bloodshot render sift_promo "$OUT_MP4" "${RENDER_ARGS[@]}"
  fi
)

ls -lh "$OUT_MP4" "$OUT_POSTER"

if [[ "$DO_RELEASE" == "1" ]]; then
  echo "==> Publishing video assets to GitHub Release $RELEASE_TAG ($GH_REPO)..."
  NOTES=$(cat <<'EOF'
Sift launch video rendered in Blood with [Bloodshot](https://github.com/anomalyco/bloodshot) from [`video/sift_promo.blood`](https://github.com/casassg/sift/blob/main/video/sift_promo.blood).

- **Live app:** https://gerard.space/sift/
- **Source & build script:** `video/sift_promo.blood` and `video/render-and-release.sh`
EOF
)
  if gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1; then
    gh release upload "$RELEASE_TAG" "$OUT_MP4" "$OUT_POSTER" -R "$GH_REPO" --clobber
  else
    gh release create "$RELEASE_TAG" "$OUT_MP4" "$OUT_POSTER" \
      -R "$GH_REPO" \
      --title "$RELEASE_TITLE" \
      --notes "$NOTES"
  fi
  echo "==> Published: https://github.com/$GH_REPO/releases/tag/$RELEASE_TAG"
fi
