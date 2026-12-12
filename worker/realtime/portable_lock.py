"""Exclusive advisory file locks that work on Linux and on native Windows.

The control plane and the realtime engine share one GPU and coordinate through
`gpu.lock` in the data directory. Containers and Linux hosts use flock; a native
Windows worker has no fcntl, so it locks the first byte with msvcrt instead.
Keep this file identical to worker/realtime/portable_lock.py. (Not named
filelock.py: that would shadow the filelock package huggingface_hub imports.)
"""

from __future__ import annotations

import os
import time
from typing import BinaryIO

if os.name == "nt":
    import msvcrt

    def _try(handle: BinaryIO) -> bool:
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False

    def try_lock_exclusive(handle: BinaryIO) -> bool:
        return _try(handle)

    def lock_exclusive(handle: BinaryIO) -> None:
        while not _try(handle):
            time.sleep(0.05)

    def unlock(handle: BinaryIO) -> None:
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass

else:
    import fcntl

    def try_lock_exclusive(handle: BinaryIO) -> bool:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False

    def lock_exclusive(handle: BinaryIO) -> None:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)

    def unlock(handle: BinaryIO) -> None:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
