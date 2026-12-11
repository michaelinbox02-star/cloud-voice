import { useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { Job, Voice } from "../api";
import { KOKORO_VOICES, OPENVOICE_LANGUAGES, listVoices, startTts, workerDownload, workerFetchArtifact, workerSystem } from "../api";
import { trackJob, useJobs } from "../jobStore";
import { Waveform } from "../components/Waveform";
import { engineLabel, formatSeconds, statusLabel } from "../format";

type Props = { online: boolean };

export function TtsPage({ online }: Props) {
  const [voices, setVoices] = useState<Voice[]>([]);
  const [text, setText] = useState("");
  const [ttsVoice, setTtsVoice] = useState("af_heart");
  const [reader, setReader] = useState<"kokoro" | "openvoice">("kokoro");
  const [language, setLanguage] = useState("EN");
  const [accent, setAccent] = useState("EN-US");
  const [openVoiceStatus, setOpenVoiceStatus] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1);
  const [targetVoice, setTargetVoice] = useState("");
  const [format, setFormat] = useState<"wav" | "mp3" | "flac">("wav");
  const [artifact, setArtifact] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const artifacts = useRef<Record<string, string>>({});

  useEffect(() => {
    if (!online) {
      setVoices([]);
      return;
    }
    listVoices()
      .then((result) => setVoices(result.voices))
      .catch((problem) => setError(String(problem)));
    workerSystem()
      .then((info) => setOpenVoiceStatus(info.engines?.openvoice?.status ?? null))
      .catch(() => setOpenVoiceStatus(null));
  }, [online]);

  // OpenVoice clones onto a reference recording, so it needs a Seed-VC voice.
  const cloneable = voices.filter((voice) => voice.engine !== "rvc" && voice.reference_audio);
  useEffect(() => {
    if (reader === "openvoice" && !cloneable.some((voice) => voice.id === targetVoice)) {
      setTargetVoice(cloneable[0]?.id ?? "");
    }
  }, [reader, voices]);

  const jobs = useJobs();
  const job = jobs.find((entry) => entry.kind === "tts");

  useEffect(() => {
    if (!job || job.status !== "succeeded") {
      if (job?.status === "failed") setError(job.error ?? "Synthesis failed.");
      setArtifact(null);
      return;
    }
    const cached = artifacts.current[job.id];
    if (cached) {
      setArtifact(cached);
      return;
    }
    const extension = String(job.metrics?.output_format ?? "wav");
    let cancelled = false;
    workerFetchArtifact(`/v1/jobs/${job.id}/audio`, `${job.id}.${extension}`)
      .then((path) => {
        if (cancelled) return;
        artifacts.current[job.id] = path;
        setArtifact(path);
      })
      .catch((problem) => {
        if (!cancelled) setError(String(problem));
      });
    return () => {
      cancelled = true;
    };
  }, [job?.id, job?.status]);

  const generate = async () => {
    setBusy(true);
    setError("");
    setArtifact(null);
    try {
      const created = await startTts(
        reader === "openvoice"
          ? {
              text,
              voice_id: targetVoice,
              tts_engine: "openvoice",
              language,
              speaker: language === "EN" ? accent : undefined,
              speed,
              output_format: format,
            }
          : { text, voice_id: targetVoice || null, tts_voice: ttsVoice, speed, output_format: format },
      );
      trackJob(created);
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  };

  const saveCopy = async () => {
    if (!job) return;
    const extension = String(job.metrics?.output_format ?? "wav");
    const destination = await save({
      defaultPath: `speech-${job.id.slice(-6)}.${extension}`,
      filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
    });
    if (typeof destination !== "string") return;
    try {
      await workerDownload(`/v1/jobs/${job.id}/audio`, destination);
      setError("");
    } catch (problem) {
      setError(String(problem));
    }
  };

  if (!online) {
    return (
      <div className="page">
        <div className="eyebrow">STUDIO</div>
        <h1>Text to speech</h1>
        <div className="empty">Connect to a GPU worker to synthesise speech.</div>
      </div>
    );
  }

  const running = job?.status === "queued" || job?.status === "running";

  return (
    <div className="page">
      <div className="eyebrow">STUDIO</div>
      <h1>Text to speech</h1>
      <p className="lede">
        Kokoro reads English and more, and can pass the result through any of your voices. OpenVoice speaks six
        languages directly in a cloned voice.
      </p>
      <div className="seg" style={{ marginBottom: 18 }}>
        <button className={reader === "kokoro" ? "on" : ""} onClick={() => setReader("kokoro")}>Kokoro reader</button>
        <button
          className={reader === "openvoice" ? "on" : ""}
          disabled={openVoiceStatus === "unavailable"}
          title={openVoiceStatus === "unavailable" ? "OpenVoice is not installed or not running on this worker" : undefined}
          onClick={() => setReader("openvoice")}
        >
          OpenVoice · cloned, 6 languages
        </button>
      </div>

      <div className="columns">
        <section className="panel">
          <div className="panel-head">
            <span className="step">1</span>
            <div>
              <h2>Script</h2>
              <p>{text.trim().length} characters · up to 5000</p>
            </div>
          </div>
          <label>
            Text
            <textarea
              className="script"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="Type or paste the words to speak."
              rows={9}
            />
          </label>
          <div className="inline-row">
            {reader === "openvoice" ? (
              <>
                <label>
                  Language
                  <select value={language} onChange={(event) => setLanguage(event.target.value)}>
                    {OPENVOICE_LANGUAGES.map((entry) => (
                      <option key={entry.id} value={entry.id}>{entry.label}</option>
                    ))}
                  </select>
                </label>
                {language === "EN" && (
                  <label>
                    Accent
                    <select value={accent} onChange={(event) => setAccent(event.target.value)}>
                      {OPENVOICE_LANGUAGES[0].speakers.map((entry) => (
                        <option key={entry.id} value={entry.id}>{entry.label}</option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            ) : (
              <label>
                Reader voice
                <select value={ttsVoice} onChange={(event) => setTtsVoice(event.target.value)}>
                  {KOKORO_VOICES.map((voice) => (
                    <option key={voice.id} value={voice.id}>
                      {voice.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Speed
              <input
                type="number"
                min={0.5}
                max={2}
                step={0.05}
                value={speed}
                onChange={(event) => setSpeed(Number(event.target.value))}
              />
            </label>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <span className="step">2</span>
            <div>
              <h2>Voice</h2>
              <p>{reader === "openvoice" ? "Whose voice speaks the text. Uses its reference recording." : "Skip this to keep the plain Kokoro reader."}</p>
            </div>
          </div>
          <label>
            {reader === "openvoice" ? "Speak as" : "Convert through"}
            <select value={targetVoice} onChange={(event) => setTargetVoice(event.target.value)}>
              {reader === "kokoro" && <option value="">None · base speech</option>}
              {reader === "openvoice" && cloneable.length === 0 && <option value="">Add a Seed-VC voice first</option>}
              {(reader === "openvoice" ? cloneable : voices).map((voice) => (
                <option key={voice.id} value={voice.id}>
                  {voice.name} · {engineLabel(voice.engine)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Export format
            <select value={format} onChange={(event) => setFormat(event.target.value as typeof format)}>
              <option value="wav">WAV</option>
              <option value="mp3">MP3</option>
              <option value="flac">FLAC</option>
            </select>
          </label>
          <div className="actions">
            <button
              className="primary"
              disabled={busy || running || !text.trim() || (reader === "openvoice" && !targetVoice)}
              onClick={() => void generate()}
            >
              {running ? "Generating…" : busy ? "Starting…" : "Generate speech"}
            </button>
          </div>

          {job && (
            <>
              <div className="job-status">
                <span className={`pill ${job.status}`}>{statusLabel[job.status] ?? job.status}</span>
                <span className="muted">
                  {job.metrics?.characters ? `${job.metrics.characters} chars · ` : ""}
                  {formatSeconds(job.metrics?.audio_seconds)}
                </span>
              </div>
              <div className="progress">
                <div style={{ width: `${Math.round((job.progress ?? 0) * 100)}%` }} />
              </div>
            </>
          )}

          {artifact && (
            <>
              <Waveform path={artifact} />
              <audio className="inline-audio" src={convertFileSrc(artifact)} controls autoPlay />
              <div className="actions">
                <button className="secondary" onClick={() => void saveCopy()}>
                  Save a copy…
                </button>
              </div>
            </>
          )}

          {error && (
            <div className="result bad">
              <span className="result-indicator" />
              <span>{error}</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
