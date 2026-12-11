"""The installer must check out a revision that contains every worker change.

`WORKER_RELEASE` in the desktop app pins the commit rented and local workers
install. A commit that changes `worker/` or `scripts/` after that pin would
never reach a worker, so it fails here until the pin is bumped.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def git(*args: str) -> str:
    return subprocess.run(
        ["git", "-c", "safe.directory=*", *args], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()


@unittest.skipUnless(shutil.which("git") and (ROOT / ".git").exists(), "needs a git checkout")
class ReleasePinTests(unittest.TestCase):
    def test_pin_includes_every_committed_worker_change(self) -> None:
        source = (ROOT / "desktop/src-tauri/src/lib.rs").read_text(encoding="utf-8")
        match = re.search(r'WORKER_RELEASE: &str = "([0-9a-f]{40})"', source)
        self.assertIsNotNone(match, "WORKER_RELEASE not found")
        pin = match.group(1)
        try:
            git("cat-file", "-e", f"{pin}^{{commit}}")
        except subprocess.CalledProcessError:
            self.skipTest("pinned commit is not in this clone (shallow checkout)")
        later = git("log", "--format=%h %s", f"{pin}..HEAD", "--", "worker", "scripts")
        self.assertEqual(
            later,
            "",
            f"Worker changes after the pinned release {pin[:8]}; bump WORKER_RELEASE:\n{later}",
        )


if __name__ == "__main__":
    unittest.main()
