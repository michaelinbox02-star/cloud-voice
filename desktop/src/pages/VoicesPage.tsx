import { useEffect, useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { Voice } from "../api";
import { createRvcVoice, createVoice, deleteVoice, listVoices, workerFetchArtifact } from "../api";
import { engineLabel, formatBytes } from "../format";
import { Badge, Icon, Modal, toast } from "../ui";
import { setTags, toggleFavourite, useVoiceMeta, voiceColour } from "../voiceMeta";

type Props = { online: boolean; onCountChange: (count: number) => void };

type Filter = "all" | "favourites" | "seed-vc" | "rvc";

const emptyDraft = { name: "", engine: "seed-vc", description: "", referencePath: "", modelPath: "", indexPath: "" };

export function VoicesPage({ online, onCountChange }: Props) {
  const meta = useVoiceMeta();
  const [voices, setVoices] = useState<Voice[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [playing, setPlaying] = useState<{ id: string; path: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState(emptyDraft);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [comparing, setComparing] = useState<{ voice: Voice; path: string | null }[] | null>(null);
  const [tagging, setTagging] = useState<{ voice: Voice; text: string } | null>(null);
  const [deleting, setDeleting] = useState<Voice | null>(null);

  const reload = async () => {
    try {
      const result = await listVoices();
      setVoices(result.voices);
      onCountChange(result.voices.length);
      setError("");
    } catch (problem) {
      setError(String(problem));
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    if (online) void reload();
    else setVoices([]);
  }, [online]);

  const pick = async (key: "referencePath" | "modelPath" | "indexPath") => {
    const filters =
      key === "referencePath"
        ? [{ name: "Audio", extensions: ["wav", "flac", "mp3", "m4a", "ogg"] }]
        : key === "modelPath"
          ? [{ name: "RVC model", extensions: ["pth"] }]
          : [{ name: "RVC index", extensions: ["index"] }];
    const selection = await open({ multiple: false, filters });
    if (typeof selection === "string") setDraft((current) => ({ ...current, [key]: selection }));
  };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (draft.engine === "rvc") {
        await createRvcVoice({ name: draft.name, engine: "rvc", description: draft.description || undefined }, draft.modelPath, draft.indexPath || undefined);
      } else {
        await createVoice({
          name: draft.name,
          engine: draft.engine,
          description: draft.description || undefined,
          referencePath: draft.referencePath || undefined,
        });
      }
      toast("good", `Added ${draft.name}`);
      setDraft({ ...emptyDraft, engine: draft.engine });
      setCreating(false);
      await reload();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  };

  const reference = async (voice: Voice) => {
    if (!voice.reference_audio) return null;
    const extension = voice.reference_audio.split(".").pop() || "wav";
    return workerFetchArtifact(`/v1/voices/${voice.id}/reference`, `${voice.id}.${extension}`);
  };

  const preview = async (voice: Voice) => {
    if (playing?.id === voice.id) {
      setPlaying(null);
      return;
    }
    try {
      const local = await reference(voice);
      if (local) setPlaying({ id: voice.id, path: local });
    } catch (problem) {
      setError(String(problem));
    }
  };

  const compare = async () => {
    const chosen = voices.filter((voice) => selected.includes(voice.id));
    setComparing(chosen.map((voice) => ({ voice, path: null })));
    const paths = await Promise.all(chosen.map((voice) => reference(voice).catch(() => null)));
    setComparing(chosen.map((voice, index) => ({ voice, path: paths[index] })));
  };

  const remove = async (voice: Voice) => {
    setBusy(true);
    try {
      await deleteVoice(voice.id);
      setDeleting(null);
      setSelected((current) => current.filter((id) => id !== voice.id));
      toast("good", `Deleted ${voice.name}`);
      await reload();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  };

  const shown = useMemo(() => {
    const text = query.trim().toLowerCase();
    return voices
      .filter((voice) => {
        if (filter === "favourites" && !meta[voice.id]?.favourite) return false;
        if ((filter === "seed-vc" || filter === "rvc") && voice.engine !== filter) return false;
        if (!text) return true;
        const haystack = [voice.name, voice.description ?? "", ...(meta[voice.id]?.tags ?? [])].join(" ").toLowerCase();
        return haystack.includes(text);
      })
      .sort((a, b) => Number(Boolean(meta[b.id]?.favourite)) - Number(Boolean(meta[a.id]?.favourite)));
  }, [voices, query, filter, meta]);

  if (!online) {
    return (
      <div className="page">
        <div className="eyebrow">Voice library</div>
        <h1>Voices</h1>
        <div className="empty">
          Connect to a GPU worker to see your voices. The library lives on the worker, and backups restore it onto a new
          machine.
        </div>
      </div>
    );
  }

  const favourites = voices.filter((voice) => meta[voice.id]?.favourite).length;

  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <div className="eyebrow">Voice library</div>
          <h1>Voices</h1>
          <p className="lede">
            A Seed-VC voice is just a reference recording: ready in seconds, no training. An RVC voice is a trained model.
            Star the ones you use most; they become realtime quick slots.
          </p>
        </div>
        <div className="actions">
          {selected.length === 2 && (
            <button className="secondary" onClick={() => void compare()}><Icon name="voices" size={15} /> Compare</button>
          )}
          <button className="primary" onClick={() => setCreating(true)}><Icon name="sparkle" size={15} /> New voice</button>
        </div>
      </div>

      <div className="row wrap" style={{ marginBottom: 16 }}>
        <div className="seg">
          {(
            [
              ["all", `All ${voices.length}`],
              ["favourites", `Starred ${favourites}`],
              ["seed-vc", "Seed-VC"],
              ["rvc", "RVC"],
            ] as [Filter, string][]
          ).map(([key, label]) => (
            <button key={key} className={filter === key ? "on" : ""} onClick={() => setFilter(key)}>{label}</button>
          ))}
        </div>
        <span className="spacer" />
        <input style={{ width: 260 }} placeholder="Search names, notes and tags" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>

      {error && <div className="result bad" style={{ marginBottom: 14 }}><span className="result-indicator" /><span>{error}</span></div>}
      {selected.length > 0 && selected.length !== 2 && (
        <p className="hint" style={{ marginTop: 0 }}>Select {selected.length === 1 ? "one more voice" : "exactly two voices"} to compare them side by side.</p>
      )}

      {shown.length === 0 ? (
        <div className="empty">
          {!loaded ? "Loading…" : voices.length === 0 ? "No voices yet. Add 5–30 seconds of clean speech to create your first." : "Nothing matches."}
        </div>
      ) : (
        <div className="voice-grid">
          {shown.map((voice, index) => {
            const info = meta[voice.id] ?? {};
            const isSelected = selected.includes(voice.id);
            return (
              <div className={`voice-card ${isSelected ? "selected" : ""}`} key={voice.id} style={{ animationDelay: `${index * 20}ms` }}>
                <div className="row" style={{ alignItems: "flex-start" }}>
                  <div className="voice-avatar" style={{ background: voiceColour(voice.id) }}>{voice.name.slice(0, 1).toUpperCase()}</div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 650, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{voice.name}</div>
                    <div className="small muted">
                      {engineLabel(voice.engine)} · {formatBytes(voice.size_bytes)} ·{" "}
                      {new Date(voice.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                    </div>
                  </div>
                  <button className={`star ${info.favourite ? "on" : ""}`} title={info.favourite ? "Unstar" : "Star"} onClick={() => toggleFavourite(voice.id)}>
                    {info.favourite ? "★" : "☆"}
                  </button>
                </div>
                {voice.description && <div className="small muted">{voice.description}</div>}
                <div className="tags">
                  <Badge tone={voice.engine === "rvc" ? "info" : "accent"}>{voice.engine === "rvc" ? "trained" : "zero-shot"}</Badge>
                  {(info.tags ?? []).map((tag) => <Badge key={tag}>{tag}</Badge>)}
                  <button className="link" style={{ fontSize: 11 }} onClick={() => setTagging({ voice, text: (info.tags ?? []).join(", ") })}>+ tag</button>
                </div>
                <div className="row" style={{ marginTop: "auto" }}>
                  {voice.reference_audio && (
                    <button className="secondary small" onClick={() => void preview(voice)}>
                      <Icon name={playing?.id === voice.id ? "stop" : "play"} size={12} /> {playing?.id === voice.id ? "Stop" : "Play"}
                    </button>
                  )}
                  <label className="checkbox small" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(event) =>
                        setSelected((current) => (event.target.checked ? [...current, voice.id].slice(-2) : current.filter((id) => id !== voice.id)))
                      }
                    />
                    compare
                  </label>
                  <span className="spacer" />
                  <button className="icon-btn" title="Delete" onClick={() => setDeleting(voice)}><Icon name="trash" size={14} /></button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {playing && (
        <div className="player" style={{ marginTop: 16 }}>
          <audio key={playing.path} src={convertFileSrc(playing.path)} controls autoPlay />
        </div>
      )}

      {creating && (
        <Modal onClose={() => setCreating(false)}>
          <h2>{draft.engine === "rvc" ? "Import an RVC voice" : "New Seed-VC voice"}</h2>
          <p className="muted small">
            {draft.engine === "rvc"
              ? "Bring a model trained here or elsewhere. Large files stay on the worker."
              : "Use 5–30 seconds of clean speech: no music, no background noise."}
          </p>
          <div className="seg" style={{ margin: "14px 0" }}>
            <button className={draft.engine !== "rvc" ? "on" : ""} onClick={() => setDraft({ ...draft, engine: "seed-vc" })}>Seed-VC · zero-shot</button>
            <button className={draft.engine === "rvc" ? "on" : ""} onClick={() => setDraft({ ...draft, engine: "rvc" })}>RVC · trained model</button>
          </div>
          <label>
            Name
            <input autoFocus value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="Narrator" />
          </label>
          <label>
            Description
            <input value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} placeholder="Optional note" />
          </label>
          {draft.engine === "rvc" ? (
            <>
              <label>
                Model (.pth)
                <div className="file-row">
                  <input value={draft.modelPath} readOnly placeholder="No model selected" />
                  <button className="secondary" onClick={() => void pick("modelPath")}>Choose…</button>
                </div>
              </label>
              <label>
                Index (.index, optional)
                <div className="file-row">
                  <input value={draft.indexPath} readOnly placeholder="No index selected" />
                  <button className="secondary" onClick={() => void pick("indexPath")}>Choose…</button>
                </div>
              </label>
            </>
          ) : (
            <label>
              Reference recording
              <div className="file-row">
                <input value={draft.referencePath} readOnly placeholder="No file selected" />
                <button className="secondary" onClick={() => void pick("referencePath")}>Choose file…</button>
              </div>
            </label>
          )}
          {error && <div className="result bad"><span className="result-indicator" /><span>{error}</span></div>}
          <div className="actions">
            <button className="ghost" onClick={() => setCreating(false)}>Cancel</button>
            <button
              className="primary"
              disabled={busy || !draft.name || (draft.engine === "rvc" ? !draft.modelPath : !draft.referencePath)}
              onClick={() => void submit()}
            >
              {busy ? <span className="spinner" /> : <Icon name="check" size={14} />} Create voice
            </button>
          </div>
        </Modal>
      )}

      {comparing && (
        <Modal wide onClose={() => setComparing(null)}>
          <h2>Compare voices</h2>
          <div className="grid-2" style={{ marginTop: 14 }}>
            {comparing.map(({ voice, path }, index) => (
              <div className="card" key={voice.id} style={{ marginBottom: 0 }}>
                <div className="row" style={{ marginBottom: 12 }}>
                  <div className="voice-avatar" style={{ background: voiceColour(voice.id) }}>{index === 0 ? "A" : "B"}</div>
                  <div>
                    <strong>{voice.name}</strong>
                    <div className="small muted">{engineLabel(voice.engine)}</div>
                  </div>
                </div>
                {path ? (
                  <audio src={convertFileSrc(path)} controls style={{ width: "100%" }} />
                ) : voice.reference_audio ? (
                  <div className="small muted"><span className="spinner" /> Fetching reference…</div>
                ) : (
                  <div className="small muted">RVC voices have no reference recording; compare them by converting the same clip in Voice to Voice.</div>
                )}
              </div>
            ))}
          </div>
          <div className="actions">
            <button className="ghost" onClick={() => setComparing(null)}>Close</button>
          </div>
        </Modal>
      )}

      {tagging && (
        <Modal onClose={() => setTagging(null)}>
          <h2>Tags for {tagging.voice.name}</h2>
          <label>
            Comma-separated, up to eight
            <input
              autoFocus
              value={tagging.text}
              placeholder="narration, warm, english"
              onChange={(event) => setTagging({ ...tagging, text: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  setTags(tagging.voice.id, tagging.text.split(","));
                  setTagging(null);
                }
              }}
            />
          </label>
          <div className="actions">
            <button className="ghost" onClick={() => setTagging(null)}>Cancel</button>
            <button
              className="primary"
              onClick={() => {
                setTags(tagging.voice.id, tagging.text.split(","));
                setTagging(null);
              }}
            >
              Save tags
            </button>
          </div>
        </Modal>
      )}

      {deleting && (
        <Modal onClose={() => setDeleting(null)}>
          <h2>Delete {deleting.name}?</h2>
          <p className="muted small">This removes the voice and its files from the worker. It cannot be undone unless you have a backup.</p>
          <div className="actions">
            <button className="ghost" onClick={() => setDeleting(null)}>Cancel</button>
            <button className="danger-btn" disabled={busy} onClick={() => void remove(deleting)}>
              {busy ? <span className="spinner" /> : <Icon name="trash" size={14} />} Delete
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
