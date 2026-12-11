"""Safe archive extraction and backup merging.

Kept free of FastAPI so the rules can be unit tested on their own. Callers
turn `ValueError` into an HTTP 400.
"""

from __future__ import annotations

import sqlite3
import tarfile
import zipfile
from pathlib import Path

# A training dataset is speech, typically well under a gigabyte. The cap stops
# a small zip that expands to fill the disk.
MAX_DATASET_BYTES = 8 * 1024 * 1024 * 1024
MAX_DATASET_FILES = 20_000


def _inside(target: Path, name: str) -> bool:
    return (target / name).resolve().is_relative_to(target.resolve())


def check_zip(bundle: zipfile.ZipFile, target: Path, max_bytes: int = MAX_DATASET_BYTES) -> None:
    members = bundle.infolist()
    if len(members) > MAX_DATASET_FILES:
        raise ValueError(f"Archive has more than {MAX_DATASET_FILES} files.")
    total = 0
    for member in members:
        if not _inside(target, member.filename):
            raise ValueError("Archive contains an unsafe path.")
        total += member.file_size
        if total > max_bytes:
            raise ValueError(f"Archive expands beyond {max_bytes // (1024 ** 3)} GiB.")


def check_tar(bundle: tarfile.TarFile, target: Path) -> None:
    for member in bundle.getmembers():
        if not _inside(target, member.name):
            raise ValueError("Backup contains an unsafe path.")
        # A link can point anywhere once extracted, whatever its own name says.
        if member.issym() or member.islnk() or member.isdev():
            raise ValueError("Backup contains a link or device entry, which a backup never needs.")


def extract_tar(bundle: tarfile.TarFile, target: Path) -> None:
    check_tar(bundle, target)
    try:
        # Python 3.12 adds a second, standard-library line of defence.
        bundle.extractall(target, filter="data")
    except TypeError:
        bundle.extractall(target)


def merge_database(source: Path, database: sqlite3.Connection) -> list[str]:
    """Copy voices and jobs from a backup database into the live one.

    Rows already present are kept as they are, so restoring an older backup
    never erases voices or jobs created since. Returns the ids of voices added.
    """
    added: list[str] = []
    backup = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
    backup.row_factory = sqlite3.Row
    try:
        for table in ("voices", "jobs"):
            live_columns = [row[1] for row in database.execute(f"PRAGMA table_info({table})")]
            backup_columns = {row[1] for row in backup.execute(f"PRAGMA table_info({table})")}
            columns = [column for column in live_columns if column in backup_columns]
            if "id" not in columns:
                continue
            existing = {row[0] for row in database.execute(f"SELECT id FROM {table}")}
            placeholders = ", ".join("?" for _ in columns)
            names = ", ".join(columns)
            for row in backup.execute(f"SELECT {names} FROM {table}"):
                if row["id"] in existing:
                    continue
                database.execute(f"INSERT INTO {table} ({names}) VALUES ({placeholders})", tuple(row))
                if table == "voices":
                    added.append(row["id"])
                elif "status" in columns and row["status"] in ("queued", "running"):
                    # Nothing on this worker is running it; never show it as live.
                    database.execute(
                        "UPDATE jobs SET status = 'failed', error = ? WHERE id = ?",
                        ("Restored from a backup taken while this job was in progress.", row["id"]),
                    )
        database.commit()
    finally:
        backup.close()
    return added
