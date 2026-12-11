# OpenVoice V2 tone colour converter + MeloTTS. Upstream sources are unpacked
# at pinned commits and used from the path, not pip-installed: their own pins
# pull in Gradio and Whisper, which inference does not use.
FROM python:3.10.16-slim-bookworm
ARG TORCH_VERSION=2.4.0
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cu121

ENV PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HOME=/opt/openvoice/models \
    NLTK_DATA=/opt/openvoice/models/nltk \
    CLOUD_VOICE_ENGINE_HOME=/opt/openvoice \
    OPENVOICE_REVISION=74a1d147b17a8c3092dd5430504bd83ef6c7eb23 \
    MELOTTS_REVISION=209145371cff8fc3bd60d7be902ea69cbdb7965a

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libsndfile1 curl unzip \
    && rm -rf /var/lib/apt/lists/*

RUN python -m pip install torch==${TORCH_VERSION} torchaudio==${TORCH_VERSION} --index-url ${TORCH_INDEX_URL}
COPY requirements.txt /tmp/requirements.txt
RUN python -m pip install -r /tmp/requirements.txt

RUN mkdir -p /opt/openvoice /tmp/src \
    && curl -fsSL -o /tmp/src/openvoice.zip "https://codeload.github.com/myshell-ai/OpenVoice/zip/${OPENVOICE_REVISION}" \
    && curl -fsSL -o /tmp/src/melotts.zip "https://codeload.github.com/myshell-ai/MeloTTS/zip/${MELOTTS_REVISION}" \
    && unzip -q /tmp/src/openvoice.zip -d /tmp/src && unzip -q /tmp/src/melotts.zip -d /tmp/src \
    && cp -r /tmp/src/OpenVoice-${OPENVOICE_REVISION}/. /opt/openvoice/ \
    && cp -r /tmp/src/MeloTTS-${MELOTTS_REVISION} /opt/openvoice/MeloTTS \
    && rm -rf /tmp/src

COPY service.py /opt/openvoice/service.py

WORKDIR /opt/openvoice
EXPOSE 8794
CMD ["uvicorn", "service:app", "--host", "0.0.0.0", "--port", "8794"]
