"""Download self-hosted MediaPipe Pose Landmarker assets into app/vendor/mediapipe/."""

from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "app" / "vendor" / "mediapipe"
WASM_DIR = TARGET / "wasm"

NPM_META_URL = "https://registry.npmjs.org/@mediapipe/tasks-vision/latest"
MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/"
    "pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task"
)

WASM_FILES = [
    "vision_wasm_internal.js",
    "vision_wasm_internal.wasm",
]


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "WorkoutCamTracker-Downloader/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read()
    dest.write_bytes(data)
    print(f"Downloaded {dest.relative_to(ROOT)} ({len(data):,} bytes)")


def main() -> int:
    req = urllib.request.Request(NPM_META_URL, headers={"User-Agent": "WorkoutCamTracker-Downloader/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        meta = json.loads(resp.read().decode("utf-8"))
    version = meta["version"]
    print(f"Resolved @mediapipe/tasks-vision@{version}")

    cdn_base = f"https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@{version}"
    download(f"{cdn_base}/vision_bundle.mjs", TARGET / "vision_bundle.mjs")
    for fname in WASM_FILES:
        download(f"{cdn_base}/wasm/{fname}", WASM_DIR / fname)
    download(MODEL_URL, TARGET / "pose_landmarker_lite.task")

    (TARGET / "version.json").write_text(
        json.dumps({"package": "@mediapipe/tasks-vision", "version": version}, indent=2),
        encoding="utf-8",
    )
    print("Done.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
