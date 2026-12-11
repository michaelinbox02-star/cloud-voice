"""Backup restore must merge, and archives must not escape their folder."""

from __future__ import annotations

import io
import sqlite3
import tarfile
import unittest
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory

from worker.api.app import archives, db


def make_tar(path: Path, entries: list[tarfile.TarInfo], payload: bytes = b"x") -> None:
    with tarfile.open(path, "w:gz") as bundle:
        for entry in entries:
            if entry.isfile():
                entry.size = len(payload)
                bundle.addfile(entry, io.BytesIO(payload))
            else:
                bundle.addfile(entry)


class ArchiveSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.base = Path(self.root.name)
        self.target = self.base / "stage"
        self.target.mkdir()

    def test_plain_backup_extracts(self) -> None:
        archive = self.base / "ok.tar.gz"
        make_tar(archive, [tarfile.TarInfo("voices/v1/reference.wav")])
        with tarfile.open(archive) as bundle:
            archives.extract_tar(bundle, self.target)
        self.assertTrue((self.target / "voices/v1/reference.wav").is_file())

    def test_rejects_path_escape(self) -> None:
        archive = self.base / "escape.tar.gz"
        make_tar(archive, [tarfile.TarInfo("../outside.txt")])
        with tarfile.open(archive) as bundle, self.assertRaises(ValueError):
            archives.extract_tar(bundle, self.target)
        self.assertFalse((self.base / "outside.txt").exists())

    def test_rejects_symlink_even_with_a_safe_name(self) -> None:
        link = tarfile.TarInfo("voices/v1/reference.wav")
        link.type = tarfile.SYMTYPE
        link.linkname = "/etc/passwd"
        archive = self.base / "link.tar.gz"
        make_tar(archive, [link])
        with tarfile.open(archive) as bundle, self.assertRaises(ValueError):
            archives.extract_tar(bundle, self.target)

    def test_zip_size_cap(self) -> None:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as bundle:
            bundle.writestr("a.wav", b"\0" * 4096)
        with zipfile.ZipFile(buffer) as bundle:
            archives.check_zip(bundle, self.target, max_bytes=8192)
            with self.assertRaises(ValueError):
                archives.check_zip(bundle, self.target, max_bytes=1024)

    def test_zip_path_escape(self) -> None:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as bundle:
            bundle.writestr("../../evil.wav", b"x")
        with zipfile.ZipFile(buffer) as bundle, self.assertRaises(ValueError):
            archives.check_zip(bundle, self.target)


def database(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.executescript(db.SCHEMA)
    return connection


def add_voice(connection: sqlite3.Connection, voice_id: str, name: str) -> None:
    connection.execute(
        "INSERT INTO voices (id, name, engine, created_at, updated_at) VALUES (?, ?, 'seed-vc', 't', 't')",
        (voice_id, name),
    )
    connection.commit()


class MergeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        base = Path(self.root.name)
        self.backup_path = base / "backup.sqlite3"
        self.backup = database(self.backup_path)
        self.live = database(base / "live.sqlite3")
        self.addCleanup(self.backup.close)
        self.addCleanup(self.live.close)

    def test_keeps_newer_voices_and_adds_missing_ones(self) -> None:
        add_voice(self.backup, "voice_old", "From backup")
        add_voice(self.backup, "voice_shared", "Backup copy")
        add_voice(self.live, "voice_shared", "Live copy")
        add_voice(self.live, "voice_new", "Created after backup")
        self.backup.close()

        added = archives.merge_database(self.backup_path, self.live)

        self.assertEqual(added, ["voice_old"])
        names = {row["id"]: row["name"] for row in self.live.execute("SELECT id, name FROM voices")}
        self.assertEqual(names, {"voice_old": "From backup", "voice_shared": "Live copy", "voice_new": "Created after backup"})

    def test_restored_in_flight_jobs_are_failed(self) -> None:
        self.backup.execute(
            "INSERT INTO jobs (id, kind, status, engine, created_at) VALUES ('job_1', 'convert', 'running', 'seed-vc', 't')"
        )
        self.backup.commit()
        self.backup.close()
        archives.merge_database(self.backup_path, self.live)
        status = self.live.execute("SELECT status FROM jobs WHERE id = 'job_1'").fetchone()["status"]
        self.assertEqual(status, "failed")


if __name__ == "__main__":
    unittest.main()
