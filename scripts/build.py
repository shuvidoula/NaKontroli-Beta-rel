"""Build the offline application for GitHub Pages. No external dependencies."""
import hashlib
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
ASSETS = (
    "index.html", "styles.css", "manifest.webmanifest",
    "js/app.js", "js/store.js",
    "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png",
    "icons/maskable-512.png", "icons/apple-touch-icon.png",
)


def build():
    files = {}
    for name in (*ASSETS, ".nojekyll", "sw.js"):
        source = ROOT / name
        if source.resolve() != source:
            raise ValueError(f"Refusing symlink in release: {name}")
        files[name] = source.read_bytes()

    worker = files["sw.js"].decode("utf-8")
    marker = "const RELEASE = null;"
    if worker.count(marker) != 1:
        raise ValueError("Missing or duplicate service worker build marker")
    checksums = {name: hashlib.sha256(files[name]).hexdigest() for name in ASSETS}
    manifest = json.dumps(checksums, indent=2, sort_keys=True)
    # A change in client files or in the worker itself needs a separate cache.
    version = hashlib.sha256(files["sw.js"] + b"\0" + manifest.encode()).hexdigest()[:24]
    release = json.dumps({"version": version, "checksums": checksums}, indent=2, sort_keys=True)
    files["sw.js"] = worker.replace(marker, f"const RELEASE = {release};").encode("utf-8")

    if DIST.is_symlink():
        raise ValueError("dist must be a real directory")
    for path in DIST.rglob("*"):
        if path.is_symlink() or (not path.is_dir() and path.relative_to(DIST).as_posix() not in files):
            raise ValueError(f"Unexpected file in dist: {path}. Move it before building.")
    for name, data in files.items():
        target = DIST / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    print(f"Built dist/ ({version})")


if __name__ == "__main__":
    build()
