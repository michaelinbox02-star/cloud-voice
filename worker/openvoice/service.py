"""OpenVoice V2 engine: fast tone-colour conversion and multilingual cloned speech.

Conversion copies the timbre of a voice's reference clip onto any recording in
a few seconds, without diffusion. Speech is MeloTTS (EN, ES, FR, ZH, JA, KO)
followed by the same conversion, so every Seed-VC voice can also speak six
languages. Watermarking is off: the user owns the voices and the output.

Upstream code is not pip-installed (its pins pull in Gradio and Whisper, which
inference does not need). The installer unpacks OpenVoice and MeloTTS into
CLOUD_VOICE_ENGINE_HOME and this service puts both on sys.path.
"""

from __future__ import annotations

import hmac
import os
import sys
import tempfile
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

ENGINE_HOME = Path(os.environ.get("CLOUD_VOICE_ENGINE_HOME", "/opt/openvoice")).resolve()
for source in (ENGINE_HOME, ENGINE_HOME / "MeloTTS"):
    if str(source) not in sys.path:
        sys.path.insert(0, str(source))

DATA_ROOT = Path(os.environ.get("CLOUD_VOICE_DATA_ROOT", "/data")).resolve()
ENGINE_TOKEN = os.environ.get("CLOUD_VOICE_ENGINE_TOKEN", "")
CHECKPOINT_REPO = "myshell-ai/OpenVoiceV2"
CHECKPOINT_REVISION = "f36e7edfe1684461a8343844af60babc2efbb727"
ALLOWED_SUFFIXES = {".wav", ".flac", ".mp3", ".m4a", ".ogg", ".opus", ".aac"}
MAX_CHARACTERS = 5000

# MeloTTS language → its speakers, each with a matching base tone colour file.
LANGUAGES: dict[str, dict[str, str]] = {
    "EN": {"EN-US": "en-us", "EN-BR": "en-br", "EN_INDIA": "en-india", "EN-AU": "en-au", "EN-Default": "en-default"},
    "ES": {"ES": "es"},
    "FR": {"FR": "fr"},
    "ZH": {"ZH": "zh"},
    "JP": {"JP": "jp"},
    "KR": {"KR": "kr"},
}


@asynccontextmanager
async def lifespan(_: FastAPI):
    threading.Thread(target=_warm_background, name="openvoice-warmup", daemon=True).start()
    yield


app = FastAPI(title="Cloud Voice Studio OpenVoice Engine", version="0.1.0", docs_url=None, redoc_url=None, lifespan=lifespan)

_lock = threading.Lock()
_state: dict[str, object] = {"status": "warming", "detail": None, "device": None}
_converter = None
_speakers: dict[str, object] = {}
_tts: dict[str, object] = {}
_target_cache: dict[tuple[str, float], object] = {}


def require_token(authorization: str | None = Header(default=None)) -> None:
    supplied = authorization.removeprefix("Bearer ") if authorization else ""
    if not ENGINE_TOKEN or not hmac.compare_digest(supplied, ENGINE_TOKEN):
        raise HTTPException(status_code=401, detail="Invalid engine credential")


def inside_data(raw: str, *, must_exist: bool, audio: bool = True) -> Path:
    path = Path(raw)
    if not path.is_absolute():
        raise HTTPException(status_code=400, detail=f"Path must be absolute: {raw}")
    resolved = path.resolve()
    if not resolved.is_relative_to(DATA_ROOT):
        raise HTTPException(status_code=400, detail=f"Path escapes the data volume: {raw}")
    if audio and resolved.suffix.lower() not in ALLOWED_SUFFIXES:
        raise HTTPException(status_code=400, detail=f"Unsupported audio extension: {resolved.suffix}")
    if must_exist and not resolved.is_file():
        raise HTTPException(status_code=404, detail=f"Audio file not found: {resolved}")
    return resolved


def checkpoint(name: str) -> str:
    from huggingface_hub import hf_hub_download

    return hf_hub_download(repo_id=CHECKPOINT_REPO, filename=name, revision=CHECKPOINT_REVISION)


def device() -> str:
    import torch

    return "cuda:0" if torch.cuda.is_available() else "cpu"


def converter():
    """Load the tone colour converter once."""
    global _converter
    if _converter is None:
        from openvoice.api import OpenVoiceBaseClass, ToneColorConverter

        class Converter(ToneColorConverter):
            # Upstream forwards enable_watermark to a base class that rejects
            # it, and without it loads the wavmark watermarker. Build the
            # converter the same way, minus the watermark.
            def __init__(self, config_path: str, device: str) -> None:
                OpenVoiceBaseClass.__init__(self, config_path, device=device)
                self.watermark_model = None
                self.version = getattr(self.hps, "_version_", "v1")

        config = checkpoint("converter/config.json")
        weights = checkpoint("converter/checkpoint.pth")
        model = Converter(config, device=device())
        model.load_ckpt(weights)
        _converter = model
        _state["device"] = model.device
    return _converter


def target_embedding(reference: Path):
    """Tone colour of a voice's reference clip, cached until the file changes."""
    key = (str(reference), reference.stat().st_mtime)
    if key not in _target_cache:
        if len(_target_cache) > 64:
            _target_cache.clear()
        _target_cache[key] = converter().extract_se([str(reference)])
    return _target_cache[key]


def base_speaker(slug: str):
    if slug not in _speakers:
        import torch

        _speakers[slug] = torch.load(checkpoint(f"base_speakers/ses/{slug}.pth"), map_location=device())
    return _speakers[slug]


def melo(language: str):
    if language not in _tts:
        from melo.api import TTS

        _tts[language] = TTS(language=language, device=device())
    return _tts[language]


def warmup_engine() -> None:
    with _lock:
        if _state["status"] == "ready":
            return
        _state["status"] = "warming"
        try:
            converter()
        except Exception as error:
            _state["status"] = "unavailable"
            _state["detail"] = str(error)[:500]
            raise
        _state["status"] = "ready"
        _state["detail"] = None


def _warm_background() -> None:
    try:
        warmup_engine()
    except Exception as error:  # noqa: BLE001 - health reports the failure
        print(f"[openvoice] warmup failed: {error}", flush=True)


def audio_seconds(path: Path) -> float:
    import soundfile as sf

    info = sf.info(str(path))
    return info.frames / info.samplerate if info.samplerate else 0.0


class ConvertRequest(BaseModel):
    input_path: str
    reference_path: str
    output_path: str
    # Lower keeps more of the source speaker; higher moves further to the target.
    tau: float = Field(default=0.3, ge=0.0, le=1.0)


class SpeechRequest(BaseModel):
    text: str
    reference_path: str
    output_path: str
    language: str = Field(default="EN", pattern="^(EN|ES|FR|ZH|JP|KR)$")
    speaker: str | None = None
    speed: float = Field(default=1.0, gt=0.4, le=2.0)
    tau: float = Field(default=0.3, ge=0.0, le=1.0)


@app.get("/health", dependencies=[Depends(require_token)])
def health() -> dict:
    return {
        "status": _state["status"],
        "detail": _state["detail"],
        "device": _state["device"],
        "loaded": _converter is not None,
        "languages": {language: list(speakers) for language, speakers in LANGUAGES.items()},
        "capabilities": ["openvoice-convert", "openvoice-tts"],
    }


@app.post("/v1/warmup", dependencies=[Depends(require_token)])
def warmup() -> dict:
    warmup_engine()
    return health()


@app.post("/v1/convert", dependencies=[Depends(require_token)])
def convert(request: ConvertRequest) -> dict:
    source = inside_data(request.input_path, must_exist=True)
    reference = inside_data(request.reference_path, must_exist=True)
    output = inside_data(request.output_path, must_exist=False)
    output.parent.mkdir(parents=True, exist_ok=True)
    warmup_engine()
    with _lock:
        started = time.perf_counter()
        model = converter()
        source_se = model.extract_se([str(source)])
        model.convert(
            audio_src_path=str(source),
            src_se=source_se,
            tgt_se=target_embedding(reference),
            output_path=str(output),
            tau=request.tau,
        )
        elapsed = time.perf_counter() - started
    seconds = audio_seconds(output)
    return {
        "output_path": str(output),
        "inference_seconds": round(elapsed, 3),
        "audio_seconds": round(seconds, 3),
        "realtime_factor": round(elapsed / seconds, 3) if seconds else None,
        "sample_rate": model.hps.data.sampling_rate,
    }


@app.post("/v1/speech", dependencies=[Depends(require_token)])
def speech(request: SpeechRequest) -> dict:
    text = request.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text is empty")
    if len(text) > MAX_CHARACTERS:
        raise HTTPException(status_code=400, detail=f"Text exceeds {MAX_CHARACTERS} characters")
    speakers = LANGUAGES[request.language]
    speaker = request.speaker or next(iter(speakers))
    if speaker not in speakers:
        raise HTTPException(status_code=400, detail=f"Unknown speaker {speaker} for {request.language}")
    reference = inside_data(request.reference_path, must_exist=True)
    output = inside_data(request.output_path, must_exist=False)
    output.parent.mkdir(parents=True, exist_ok=True)
    warmup_engine()
    with _lock:
        started = time.perf_counter()
        tts = melo(request.language)
        speaker_ids = tts.hps.data.spk2id
        if speaker not in speaker_ids:
            raise HTTPException(status_code=500, detail=f"MeloTTS has no speaker {speaker}")
        with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
            base = Path(scratch) / "base.wav"
            tts.tts_to_file(text, speaker_ids[speaker], str(base), speed=request.speed, quiet=True)
            synthesis = time.perf_counter() - started
            converter().convert(
                audio_src_path=str(base),
                src_se=base_speaker(speakers[speaker]),
                tgt_se=target_embedding(reference),
                output_path=str(output),
                tau=request.tau,
            )
        elapsed = time.perf_counter() - started
    seconds = audio_seconds(output)
    return {
        "output_path": str(output),
        "synthesis_seconds": round(synthesis, 3),
        "inference_seconds": round(elapsed, 3),
        "audio_seconds": round(seconds, 3),
        "realtime_factor": round(elapsed / seconds, 3) if seconds else None,
        "characters": len(text),
        "language": request.language,
        "speaker": speaker,
    }
