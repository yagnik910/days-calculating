#!/usr/bin/env python3
"""Lightweight local server for Leave & Return Tracker with atomic disk persistence."""

import argparse
import json
import os
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_FILE = BASE_DIR / "data.json"
TEMP_FILE = BASE_DIR / "data.json.tmp"
DEFAULT_PORT = int(os.environ.get("PORT", "8765"))
DATA_LOCK = threading.Lock()


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def read_store() -> dict:
    with DATA_LOCK:
        if not DATA_FILE.exists():
            return {}
        try:
            with DATA_FILE.open("r", encoding="utf-8") as fh:
                parsed = json.load(fh)
                return parsed if isinstance(parsed, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}


def write_store(payload: dict) -> dict:
    with DATA_LOCK:
        current = {}
        if DATA_FILE.exists():
            try:
                with DATA_FILE.open("r", encoding="utf-8") as fh:
                    existing = json.load(fh)
                    if isinstance(existing, dict):
                        current = existing
            except (OSError, json.JSONDecodeError):
                current = {}

        if "sheet" in payload and isinstance(payload["sheet"], dict):
            current["sheet"] = payload["sheet"]
        if "passcodeHash" in payload and isinstance(payload["passcodeHash"], str):
            current["passcodeHash"] = payload["passcodeHash"]

        with TEMP_FILE.open("w", encoding="utf-8") as fh:
            json.dump(current, fh, indent=2, ensure_ascii=False)
        os.replace(TEMP_FILE, DATA_FILE)
        return current


class TrackerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _send_json(self, status: int, body: dict):
        encoded = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/data":
            self._send_json(200, read_store())
            return
        if path in ("/data.json", "/data.json.tmp", "/server.py"):
            self.send_error(403, "Forbidden")
            return
        super().do_GET()

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/api/data":
            self.send_error(404, "Not Found")
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "Invalid Content-Length"})
            return

        if length <= 0 or length > 5_000_000:
            self._send_json(400, {"error": "Invalid payload size"})
            return

        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"error": "Invalid JSON"})
            return

        if not isinstance(payload, dict):
            self._send_json(400, {"error": "JSON object required"})
            return

        write_store(payload)
        self._send_json(200, {"ok": True})


def main():
    parser = argparse.ArgumentParser(description="Leave & Return Tracker server")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Port to listen on")
    args = parser.parse_args()

    server = ReusableThreadingHTTPServer(("", args.port), TrackerHandler)
    print(f"Leave & Return Tracker server running at http://localhost:{args.port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
