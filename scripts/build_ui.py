#!/usr/bin/env python3
"""Bundle the reader UI into ./public (single CSS + single JS, no build server).

Why a build step at all? The Worker serves the SPA statically through the
ASSETS binding, and a single bundled app.js keeps the iOS service-worker cache
simple. esbuild does the bundling; everything here is a thin wrapper.

`--app` builds the same shell into ./dist/app for the Capacitor iOS app,
defining `LIBRARY_APP=true` for the local SQLite data seam and copying the
committed webfonts alongside the assets. It never touches ./public.

Usage:
    python3 scripts/build_ui.py            # build web UI into ./public
    python3 scripts/build_ui.py --app      # build app UI into ./dist/app
    python3 scripts/build_ui.py --check    # verify ./public is current (CI)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UI = ROOT / "src" / "ui"
OUT = ROOT / "public"
APP_OUT = ROOT / "dist" / "app"
COMMITTED_FONTS = ROOT / "public" / "fonts"
MANIFEST = OUT / "build-manifest.json"

STATIC_FILES = {
    "manifest.webmanifest": "manifest.webmanifest",
    "sw.js": "sw.js",
    "favicon.svg": "favicon.svg",
}

# OS file-manager droppings (Finder writes .DS_Store into any folder it opens).
# They are gitignored, so recording one in the manifest makes the committed
# build unverifiable on a clean checkout — check:ui fails in CI and the deploy
# never runs. Same set as scripts/lib/discovery.py IGNORE_NAMES.
IGNORED_NAMES = {".DS_Store", "Thumbs.db", "desktop.ini"}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def run_esbuild(entry: Path, outfile: Path, *, minify: bool, define_app: bool = False) -> None:
    exe = ROOT / "node_modules" / ".bin" / "esbuild"
    if not exe.exists():
        sys.exit("esbuild not found; run `npm install` first.")
    cmd = [
        str(exe),
        str(entry),
        "--bundle",
        "--format=esm",
        "--target=safari15,chrome100,firefox100",
        "--platform=browser",
        f"--outfile={outfile}",
        "--log-level=warning",
    ]
    if define_app:
        cmd.append("--define:LIBRARY_APP=true")
    if minify:
        cmd.append("--minify")
    subprocess.run(cmd, check=True, cwd=ROOT)


def source_hashes() -> dict:
    return {
        str(p.relative_to(UI)): sha256_bytes(p.read_bytes())
        for p in sorted(UI.rglob("*"))
        if p.is_file() and p.name not in IGNORED_NAMES
    }


def copy_tree(src: Path, dst: Path) -> None:
    """Replace dst with a copy of src's files (ignoring OS droppings)."""
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True)
    if not src.is_dir():
        return
    for path in sorted(src.rglob("*")):
        if not path.is_file() or path.name in IGNORED_NAMES:
            continue
        target = dst / path.relative_to(src)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)


def build(*, app: bool = False) -> dict:
    out = APP_OUT if app else OUT
    if app and out.exists():
        # dist/app is entirely generated (including copied fonts), so start
        # clean; a stale sw.js or old asset must not survive an app rebuild.
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)
    assets = out / "assets"
    if assets.exists():
        shutil.rmtree(assets)
    assets.mkdir(parents=True)
    icons_out = out / "icons"
    if icons_out.exists():
        shutil.rmtree(icons_out)
    icons_out.mkdir(parents=True)

    run_esbuild(UI / "app.js", assets / "app.js", minify=True, define_app=app)
    shutil.copy2(UI / "app.css", assets / "app.css")

    for src_name, dst_name in STATIC_FILES.items():
        if src_name == "sw.js":
            continue  # written below with a content-derived cache version
        shutil.copy2(UI / src_name, out / dst_name)

    for icon in sorted((UI / "icons").glob("*.png")):
        shutil.copy2(icon, icons_out / icon.name)

    if app:
        # The native shell has no Worker serving public/fonts; ship the
        # committed faces with the bundle so the self-hosted CSS resolves.
        copy_tree(COMMITTED_FONTS, out / "fonts")

    # index.html with content-hashed asset references.
    js_hash = sha256_bytes((assets / "app.js").read_bytes())[:10]
    css_hash = sha256_bytes((assets / "app.css").read_bytes())[:10]

    index = (UI / "index.html").read_text(encoding="utf-8")
    index = index.replace("/assets/app.css", f"/assets/app.css?v={css_hash}")
    index = index.replace("/assets/app.js", f"/assets/app.js?v={js_hash}")
    (out / "index.html").write_text(index, encoding="utf-8")

    if not app:
        # Service-worker cache name changes whenever the shell changes, so clients
        # drop stale CSS/JS after a deploy. The font cache name follows the hosted
        # woff2 bytes: regenerating a subset must not leave old faces cached
        # forever, and an unchanged subset must not be re-downloaded on deploy.
        # The Capacitor shell has no service worker, so --app omits sw.js.
        sw = (UI / "sw.js").read_text(encoding="utf-8")
        sw = sw.replace('const VERSION = "v1";', f'const VERSION = "v{js_hash}{css_hash[:4]}";')
        fonts = sorted((out / "fonts").glob("*.woff2"))
        fonts_sig = (
            sha256_bytes(b"".join(f.read_bytes() for f in fonts))[:8] if fonts else "none"
        )
        sw = sw.replace('const FONT_CACHE = "library-fonts";', f'const FONT_CACHE = "library-fonts-{fonts_sig}";')
        (out / "sw.js").write_text(sw, encoding="utf-8")

    manifest_path = out / MANIFEST.name
    manifest = {
        "js": js_hash,
        "css": css_hash,
        "sources": source_hashes(),
        "files": sorted(
            str(p.relative_to(out))
            for p in out.rglob("*")
            if p.is_file() and p.name != manifest_path.name and p.name not in IGNORED_NAMES
        ),
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def check() -> int:
    if not MANIFEST.exists():
        print("public/build-manifest.json missing — run: npm run build:ui", file=sys.stderr)
        return 1
    recorded = json.loads(MANIFEST.read_text(encoding="utf-8"))
    current_js = sha256_bytes((OUT / "assets" / "app.js").read_bytes())[:10] if (OUT / "assets" / "app.js").exists() else ""
    current_css = sha256_bytes((OUT / "assets" / "app.css").read_bytes())[:10] if (OUT / "assets" / "app.css").exists() else ""
    if recorded.get("js") != current_js or recorded.get("css") != current_css:
        print("public/ is stale — run: npm run build:ui", file=sys.stderr)
        return 1
    if recorded.get("sources") != source_hashes():
        print("src/ui changed since the last build — run: npm run build:ui", file=sys.stderr)
        return 1
    for rel in recorded.get("files", []):
        if not (OUT / rel).exists():
            print(f"public/{rel} missing — run: npm run build:ui", file=sys.stderr)
            return 1
    print("public/ is up to date")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="verify the built assets are current")
    mode.add_argument("--app", action="store_true", help="build the Capacitor app bundle into dist/app")
    args = ap.parse_args()
    if args.check:
        return check()
    manifest = build(app=args.app)
    label = "dist/app" if args.app else "public/"
    print(f"built {label} (js {manifest['js']}, css {manifest['css']}, {len(manifest['files'])} files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
