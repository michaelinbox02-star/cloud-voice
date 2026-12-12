"""The native (no Docker) runtime: build choice, layout and file locks."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


install = load("native_install", ROOT / "worker" / "native" / "install.py")
filelock = load("worker_filelock", ROOT / "worker" / "api" / "app" / "portable_lock.py")


class TorchChoice(unittest.TestCase):
    def test_gpu_engines_follow_the_cuda_variant(self) -> None:
        self.assertEqual(install.torch_spec("seed", "cu121")[1], "https://download.pytorch.org/whl/cu121")
        self.assertEqual(install.torch_spec("realtime", "cu128")[0], ["torch==2.7.1", "torchaudio==2.7.1"])
        self.assertTrue(install.torch_spec("rvc", "cu121")[1].endswith("/cu118"))
        self.assertTrue(install.torch_spec("rvc", "cu128")[1].endswith("/cu128"))

    def test_tts_always_uses_cpu_torch_and_api_none(self) -> None:
        self.assertTrue(install.torch_spec("tts", "cu128")[1].endswith("/cpu"))
        self.assertIsNone(install.torch_spec("api", "cu121"))

    def test_every_engine_has_a_python_and_port(self) -> None:
        self.assertEqual(set(install.PYTHON), set(install.PORTS))
        self.assertEqual(sorted(install.ENGINE_ORDER), sorted(install.PORTS))


class Layout(unittest.TestCase):
    def test_engine_definitions_keep_everything_under_root(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for engine in install.ENGINE_ORDER:
                spec = install.engine_definition(root, engine, {"variant": "cu121"})
                self.assertEqual(spec["port"], install.PORTS[engine])
                self.assertIn("127.0.0.1", spec["args"])
                for key in ("CLOUD_VOICE_ENGINE_HOME", "HF_HOME", "TORCH_HOME"):
                    self.assertTrue(Path(spec["env"][key]).is_relative_to(root), (engine, key))

    def test_env_file_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "worker.env"
            install.write_env(path, {"A": "1", "B": "x=y"})
            self.assertEqual(install.read_env(path), {"A": "1", "B": "x=y"})

    def test_requirement_files_exist(self) -> None:
        for engine in install.ENGINE_ORDER:
            for variant in ("cu121", "cu128"):
                for path in install.requirement_files(engine, variant):
                    self.assertTrue(path.is_file(), path)


class Locks(unittest.TestCase):
    def test_second_holder_is_refused_until_release(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "gpu.lock"
            path.touch()
            with path.open("r+b") as first:
                self.assertTrue(filelock.try_lock_exclusive(first))
                probe = (
                    "import importlib.util,sys;"
                    f"s=importlib.util.spec_from_file_location('f',r'{ROOT / 'worker' / 'api' / 'app' / 'portable_lock.py'}');"
                    "m=importlib.util.module_from_spec(s);s.loader.exec_module(m);"
                    f"h=open(r'{path}','r+b');print(m.try_lock_exclusive(h))"
                )
                held = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, check=True)
                self.assertEqual(held.stdout.strip(), "False")
                filelock.unlock(first)
            free = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, check=True)
            self.assertEqual(free.stdout.strip(), "True")

    def test_realtime_copy_matches(self) -> None:
        self.assertEqual(
            (ROOT / "worker" / "api" / "app" / "portable_lock.py").read_bytes(),
            (ROOT / "worker" / "realtime" / "portable_lock.py").read_bytes(),
        )


    def test_no_engine_module_shadows_a_dependency(self) -> None:
        # Engine folders are on sys.path, so a file named like a package in
        # that engine's requirements replaces it (filelock.py once broke
        # huggingface_hub in the realtime engine).
        import re
        # Direct requirements list few transitive packages; the OpenVoice lock
        # lists everything, and these are pulled in by torch and Hugging Face.
        packages = {
            "filelock", "requests", "packaging", "tqdm", "yaml", "typing_extensions", "numpy",
            "scipy", "regex", "safetensors", "tokenizers", "jinja2", "sympy", "networkx", "fsspec",
            "urllib3", "certifi", "idna", "attrs", "six", "click", "platformdirs", "torch",
            "torchaudio", "transformers", "huggingface_hub", "soundfile", "librosa", "av", "aiortc",
        }
        for requirements in (ROOT / "worker").glob("*/requirements*.txt"):
            packages |= {
                re.split(r"[=<>\[; ]", line.strip(), maxsplit=1)[0].lower().replace("-", "_")
                for line in requirements.read_text(encoding="utf-8").splitlines()
                if line.strip() and not line.lstrip().startswith(("#", "-"))
            }
        for folder in ("realtime", "seed", "rvc", "tts", "openvoice", "api", "api/app"):
            directory = ROOT / "worker" / folder
            for module in directory.glob("*.py"):
                self.assertNotIn(module.stem.lower(), packages, f"{module} shadows the {module.stem} package")


    def test_update_removes_retired_service_files(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder)
            (target / "filelock.py").write_text("stale")  # from an old install
            (target / "upstream_module.py").write_text("upstream")
            (target / "gone.py").write_text("old service file")
            (target / install.SERVICE_MANIFEST).write_text("gone.py\nservice.py\n")
            install.copy_service_files("realtime", target)
            self.assertFalse((target / "filelock.py").exists())
            self.assertFalse((target / "gone.py").exists())
            self.assertTrue((target / "upstream_module.py").exists())
            self.assertTrue((target / "portable_lock.py").exists())
            self.assertIn("service.py", (target / install.SERVICE_MANIFEST).read_text().split())

if __name__ == "__main__":
    unittest.main()
