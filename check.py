#!/usr/bin/env python3
"""Run syntax checks and offline tests for docker-pages-mirror."""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NODE = shutil.which("node")
MAX_WORKER_LINES = 450


def run(command: list[str]) -> int:
    print(f"$ {' '.join(command)}", flush=True)
    completed = subprocess.run(command, cwd=ROOT)
    return completed.returncode


def main() -> int:
    if not NODE:
        print("ERROR: node executable not found in PATH", file=sys.stderr)
        return 1
    worker = ROOT / "public" / "_worker.js"
    tests = ROOT / "tests" / "test_worker.mjs"
    for required in (worker, tests, ROOT / "wrangler.toml", ROOT / "README.md"):
        if not required.is_file():
            print(f"ERROR: missing required file: {required.relative_to(ROOT)}", file=sys.stderr)
            return 1

    worker_lines = len(worker.read_text(encoding="utf-8").splitlines())
    print(f"[check] public/_worker.js lines: {worker_lines} (limit {MAX_WORKER_LINES})")
    if worker_lines > MAX_WORKER_LINES:
        print(f"ERROR: _worker.js is too long: {worker_lines} > {MAX_WORKER_LINES}", file=sys.stderr)
        return 1

    if run([NODE, "--check", str(worker.relative_to(ROOT))]) != 0:
        print("ERROR: syntax check failed", file=sys.stderr)
        return 1
    print("[check] syntax: ok")

    status = run([NODE, str(tests.relative_to(ROOT))])
    if status != 0:
        print(f"ERROR: tests failed with exit code {status}", file=sys.stderr)
        return status

    print("DOCKER_MIRROR_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
