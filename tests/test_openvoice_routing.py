"""OpenVoice jobs reach the OpenVoice engine, and bad requests are refused."""

from __future__ import annotations

import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from fastapi import HTTPException, UploadFile

from worker.api.app import jobs, main

SEED_VOICE = {"id": "v1", "engine": "seed-vc", "reference_audio": "/data/voices/v1/ref.wav", "model_path": None}
RVC_VOICE = {"id": "v2", "engine": "rvc", "reference_audio": None, "model_path": "/data/models/v2.pth"}


class ConversionRouting(unittest.TestCase):
    def test_conversion_job_calls_openvoice_with_the_reference(self) -> None:
        with TemporaryDirectory() as folder, \
             mock.patch.object(jobs.db, "get_voice", return_value=SEED_VOICE), \
             mock.patch.object(jobs.engines, "openvoice_convert", return_value={"audio_seconds": 2.0}) as convert:
            job = {"id": "j1", "voice_id": "v1", "engine": "openvoice", "input_path": "/data/in.wav"}
            result = jobs._run_conversion(job, {"tau": 0.5}, Path(folder))
        payload = convert.call_args.args[0]
        self.assertEqual(payload["reference_path"], SEED_VOICE["reference_audio"])
        self.assertEqual(payload["tau"], 0.5)
        self.assertEqual(result["audio_seconds"], 2.0)

    def submit(self, voice: dict, engine: str) -> dict:
        upload = UploadFile(file=io.BytesIO(b"RIFF"), filename="clip.wav")
        with mock.patch.object(main.db, "get_voice", return_value=voice), \
             mock.patch.object(main, "require_free_disk"), \
             mock.patch.object(main, "save_upload"), \
             mock.patch.object(main.db, "execute"), \
             mock.patch.object(main.jobs, "submit_conversion"), \
             mock.patch.object(main.db, "get_job", side_effect=lambda job_id: {"id": job_id}), \
             mock.patch.object(main.db, "create_job", return_value={"id": "j1"}) as create:
            main.create_conversion(voice_id=voice["id"], engine=engine, params=None, source=upload)
        return create.call_args.kwargs

    def test_openvoice_request_overrides_the_voice_engine(self) -> None:
        self.assertEqual(self.submit(SEED_VOICE, "openvoice")["engine"], "openvoice")
        self.assertEqual(self.submit(SEED_VOICE, "seed-vc")["engine"], "seed-vc")

    def test_rvc_voice_cannot_use_openvoice(self) -> None:
        with self.assertRaises(HTTPException) as caught:
            self.submit(RVC_VOICE, "openvoice")
        self.assertEqual(caught.exception.status_code, 400)


class SpeechRouting(unittest.TestCase):
    def create(self, voice: dict | None, **fields) -> dict:
        request = main.TtsRequest(text="Hola", voice_id=voice["id"] if voice else None, **fields)
        with mock.patch.object(main.db, "get_voice", return_value=voice), \
             mock.patch.object(main.jobs, "submit"), \
             mock.patch.object(main.db, "get_job", side_effect=lambda job_id: {"id": job_id}), \
             mock.patch.object(main.db, "create_job", return_value={"id": "j2"}) as create:
            main.create_tts(request)
        return create.call_args.kwargs

    def test_openvoice_speech_is_a_gpu_openvoice_job(self) -> None:
        created = self.create(SEED_VOICE, tts_engine="openvoice", language="ES")
        self.assertEqual((created["engine"], created["lane"]), ("openvoice", "gpu"))
        self.assertEqual(created["params"]["language"], "ES")

    def test_kokoro_stays_the_default(self) -> None:
        self.assertEqual(self.create(None)["engine"], "tts")

    def test_refuses_bad_requests(self) -> None:
        for voice, fields in (
            (RVC_VOICE, {"tts_engine": "openvoice"}),
            (None, {"tts_engine": "openvoice"}),
            (SEED_VOICE, {"tts_engine": "openvoice", "language": "DE"}),
            (SEED_VOICE, {"tts_engine": "other"}),
        ):
            with self.subTest(fields=fields), self.assertRaises(HTTPException) as caught:
                self.create(voice, **fields)
            self.assertEqual(caught.exception.status_code, 400)

    def test_speech_job_calls_openvoice(self) -> None:
        params = {"tts_engine": "openvoice", "voice_id": "v1", "text": "Hi", "language": "FR", "speed": 1.1}
        with TemporaryDirectory() as folder, \
             mock.patch.object(jobs.db, "get_voice", return_value=SEED_VOICE), \
             mock.patch.object(jobs.engines, "openvoice_speech", return_value={"audio_seconds": 1.5, "language": "FR"}) as speech:
            result = jobs._run_tts({"id": "j3"}, params, Path(folder))
        payload = speech.call_args.args[0]
        self.assertEqual((payload["language"], payload["speed"]), ("FR", 1.1))
        self.assertNotIn("speaker", payload)
        self.assertEqual(result["engine"], "openvoice")


if __name__ == "__main__":
    unittest.main()
