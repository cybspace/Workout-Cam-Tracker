"""Automated integrity, security, blueprint compliance, and static-server verification."""

from __future__ import annotations

import json
import mimetypes
import re
import sys
import threading
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
GAS = ROOT / "apps-script" / "Code.gs"
WORKFLOW = ROOT / ".github" / "workflows" / "deploy-pages.yml"


def assert_true(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


def check_manifest() -> None:
    manifest_path = APP / "manifest.webmanifest"
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert_true(data["display"] == "standalone", "manifest display must be standalone")
    assert_true(data["start_url"] == "./", "manifest start_url must be relative './'")
    assert_true(data["scope"] == "./", "manifest scope must be relative './'")
    for icon in data["icons"]:
        icon_file = (APP / icon["src"]).resolve()
        assert_true(icon_file.exists() and icon_file.stat().st_size > 100, f"Missing icon: {icon['src']}")
    apple_icon = APP / "icons" / "apple-touch-icon.png"
    assert_true(apple_icon.exists() and apple_icon.stat().st_size > 100, "Missing icons/apple-touch-icon.png")
    print("[OK] manifest.webmanifest & icons verified")


def check_sw_precache() -> list[str]:
    sw_text = (APP / "sw.js").read_text(encoding="utf-8")
    match = re.search(r"PRECACHE_ASSETS\s*=\s*\[(.*?)\];", sw_text, re.S)
    assert_true(match is not None, "PRECACHE_ASSETS not found in sw.js")
    assets = re.findall(r"'([^']+)'", match.group(1))
    assert_true(len(assets) >= 15, f"Unexpectedly few precache assets: {len(assets)}")

    asset_set = set(assets)
    for rel in assets:
        target = APP / "index.html" if rel == "./" else (APP / rel).resolve()
        assert_true(target.exists() and target.stat().st_size > 0, f"Missing precache asset: {rel}")

    # Every .js (in app/js/) and .css (in app/css/) file must be included in PRECACHE_ASSETS
    for folder in (APP / "js", APP / "css"):
        for file_path in sorted(folder.rglob("*")):
            if file_path.suffix not in {".js", ".css"}:
                continue
            rel = "./" + file_path.relative_to(APP).as_posix()
            assert_true(rel in asset_set, f"Asset missing from sw.js PRECACHE_ASSETS: {rel}")

    for required_sw_token in ["req.method !== 'GET'", "req.mode === 'navigate'", "no-cache"]:
        assert_true(required_sw_token in sw_text, f"sw.js missing required pattern: {required_sw_token}")

    print(f"[OK] sw.js precache completeness verified ({len(assets)} assets)")
    return assets


def strip_js_comments(src: str) -> str:
    no_block = re.sub(r"/\*.*?\*/", "", src, flags=re.S)
    return re.sub(r"(?m)//.*$", "", no_block)


def check_html_and_security() -> None:
    html = (APP / "index.html").read_text(encoding="utf-8")
    assert_true(
        "telegram.org/js/telegram-web-app.js" not in html,
        "index.html must NOT load telegram-web-app.js synchronously",
    )
    assert_true(
        'src="./js/app.js"' in html,
        "index.html must load ./js/app.js as entry module",
    )

    # Pure HTTP client invariant for api.js
    api_code = strip_js_comments((APP / "js" / "api.js").read_text(encoding="utf-8"))
    assert_true("localStorage" not in api_code, "app/js/api.js must not access localStorage")
    assert_true("document." not in api_code, "app/js/api.js must not access DOM")

    # Security lint across app/ (excluding vendor/) and apps-script/Code.gs
    files_to_scan = [GAS, APP / "index.html", APP / "sw.js"] + list((APP / "js").glob("*.js"))
    real_gas_url_re = re.compile(r"script\.google\.com/macros/s/[A-Za-z0-9_-]{20,}/exec")
    query_token_re = re.compile(r"[?&]token=")

    for path in files_to_scan:
        text = path.read_text(encoding="utf-8")
        assert_true(
            "CHANGE_ME_TO_STRONG_RANDOM_TOKEN" not in text,
            f"Hardcoded default secret placeholder found in {path.name}",
        )
        assert_true(
            real_gas_url_re.search(text) is None,
            f"Hardcoded GAS deployment URL found in {path.name}",
        )
        assert_true(
            query_token_re.search(text) is None,
            f"Forbidden query-string token (?token= / &token=) found in {path.name}",
        )

    # No direct window.confirm() outside telegram.js
    for js_file in (APP / "js").glob("*.js"):
        if js_file.name == "telegram.js":
            continue
        code = strip_js_comments(js_file.read_text(encoding="utf-8"))
        assert_true(
            re.search(r"(?<![.\w])(?:window\.)?confirm\s*\(", code) is None,
            f"{js_file.name} must use confirmDialog()/telegram.confirm() instead of bare confirm()",
        )

    print("[OK] HTML, security lint & architectural boundaries verified")


def check_dom_ids() -> None:
    html = (APP / "index.html").read_text(encoding="utf-8")
    html_ids = set(re.findall(r'id="([^"]+)"', html))

    referenced_ids: set[str] = set()
    for js_file in (APP / "js").glob("*.js"):
        src = js_file.read_text(encoding="utf-8")
        referenced_ids.update(re.findall(r"getElementById\('([^']+)'\)", src))

    missing = referenced_ids - html_ids
    assert_true(not missing, f"JS modules reference missing HTML IDs: {sorted(missing)}")
    print(f"[OK] DOM IDs verified across all JS modules ({len(referenced_ids)} IDs matched)")


def check_esm_imports() -> None:
    js_files = sorted((APP / "js").glob("*.js"))
    assert_true(len(js_files) >= 10, f"Expected modular JS layout, found only {len(js_files)} files")

    exports_by_file: dict[Path, set[str]] = {}
    for js_file in js_files:
        code = strip_js_comments(js_file.read_text(encoding="utf-8"))
        names = set(re.findall(r"export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)", code))
        for block in re.findall(r"export\s*\{([^}]+)\}", code):
            for part in block.split(","):
                item = part.strip()
                if not item:
                    continue
                alias = item.split(" as ")[-1].strip()
                if alias:
                    names.add(alias)
        exports_by_file[js_file.resolve()] = names

    for js_file in js_files:
        src = strip_js_comments(js_file.read_text(encoding="utf-8"))
        for block, rel in re.findall(r"import\s*\{([^}]+)\}\s*from\s*'([^']+)'", src, re.S):
            target = (js_file.parent / rel).resolve()
            assert_true(target.exists(), f"{js_file.name}: broken static import '{rel}'")
            if target in exports_by_file:
                for part in block.split(","):
                    item = part.strip()
                    if not item:
                        continue
                    orig = item.split(" as ")[0].strip()
                    assert_true(
                        orig in exports_by_file[target],
                        f"{js_file.name}: imported symbol '{orig}' not exported by {target.name}",
                    )
        for rel in re.findall(r"from\s+'([^']+)'", src):
            target = (js_file.parent / rel).resolve()
            assert_true(target.exists(), f"{js_file.name}: broken static import '{rel}'")
        for rel in re.findall(r"import\('([^']+)'\)", src):
            target = (js_file.parent / rel).resolve()
            assert_true(target.exists(), f"{js_file.name}: broken dynamic import '{rel}'")
    print(f"[OK] ESM imports & named exports verified across {len(js_files)} modules")


def check_gas_contract() -> None:
    code = GAS.read_text(encoding="utf-8")
    assert_true("waitLock(" not in code, "Code.gs must use tryLock() instead of waitLock()")

    for required_token in [
        "Europe/Moscow",
        "validateTelegramInitData",
        "constantTimeEquals",
        "LockService.getScriptLock()",
        "tryLock(",
        "SERVER_BUSY",
        "DATA_REV",
        "knownRev",
        "syncBatch",
        "setNumberFormat",
        "createTextFinder",
        "initApiToken",
        "rotateApiToken",
        "checkTelegramConfig",
        "handlePing",
        "handleGetState",
        "handleLogSet",
        "handleDeleteSet",
        "handleSyncBatch",
        "event_id",
        "client_timestamp",
        "group",
        "circuit",
        "low_angle",
        "high_angle",
        "rest_sec",
    ]:
        assert_true(required_token in code, f"Code.gs missing expected symbol: {required_token}")
    print("[OK] apps-script/Code.gs blueprint contract & schema verified")


def check_ci_workflow() -> None:
    assert_true(WORKFLOW.exists(), "Missing .github/workflows/deploy-pages.yml")
    wf = WORKFLOW.read_text(encoding="utf-8")
    assert_true("python tests/verify_project.py" in wf, "deploy-pages.yml must run verify_project.py")
    assert_true("deploy-pages@" in wf, "deploy-pages.yml must deploy to GitHub Pages")
    print("[OK] GitHub Actions CI/CD workflow verified")


def check_http_serving(assets: list[str]) -> None:
    mimetypes.add_type("application/wasm", ".wasm")
    mimetypes.add_type("application/javascript", ".mjs")
    mimetypes.add_type("application/manifest+json", ".webmanifest")

    class QuietHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(APP), **kwargs)

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        for rel in assets:
            url_path = "" if rel == "./" else rel.lstrip("./")
            url = f"http://127.0.0.1:{port}/{url_path}"
            with opener.open(url, timeout=10) as resp:
                assert_true(resp.status == 200, f"HTTP {resp.status} for {url}")
                body = resp.read()
                assert_true(len(body) > 0, f"Empty body for {url}")
                if rel.endswith(".wasm"):
                    assert_true(body[:4] == b"\x00asm", "Invalid WASM magic header")
        print(f"[OK] Local HTTP serving verified for all {len(assets)} precached files")
    finally:
        server.shutdown()
        server.server_close()


def main() -> int:
    check_manifest()
    assets = check_sw_precache()
    check_html_and_security()
    check_dom_ids()
    check_esm_imports()
    check_gas_contract()
    check_ci_workflow()
    check_http_serving(assets)
    print("\nALL CHECKS PASSED.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
