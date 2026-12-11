// Favourites and tags for voices. They are personal organisation, not voice
// data, so they live on this PC rather than on the worker.

import { useSyncExternalStore } from "react";

type Meta = { favourite?: boolean; tags?: string[] };

const KEY = "cloud-voice-voice-meta";
const listeners = new Set<() => void>();

function load(): Record<string, Meta> {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let meta: Record<string, Meta> = load();

function save(next: Record<string, Meta>) {
  meta = next;
  localStorage.setItem(KEY, JSON.stringify(meta));
  listeners.forEach((listener) => listener());
}

export function useVoiceMeta(): Record<string, Meta> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => meta,
  );
}

export function toggleFavourite(voiceId: string) {
  const current = meta[voiceId] ?? {};
  save({ ...meta, [voiceId]: { ...current, favourite: !current.favourite } });
}

export function setTags(voiceId: string, tags: string[]) {
  const clean = [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 8);
  save({ ...meta, [voiceId]: { ...(meta[voiceId] ?? {}), tags: clean } });
}

/** A stable gradient per voice, so cards and slots are easy to tell apart. */
export function voiceColour(id: string): string {
  // FNV-1a plus a murmur3 finaliser, so ids that differ in one character
  // still land on unrelated hues.
  let hash = 2166136261;
  for (const character of id) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  const hue = (hash >>> 0) % 360;
  return `linear-gradient(135deg, hsl(${hue} 75% 62%), hsl(${(hue + 50) % 360} 70% 48%))`;
}

// Whether a realtime session is live, for the sidebar and the brand mark.
let live = false;
const liveListeners = new Set<() => void>();

export function setLive(value: boolean) {
  if (live === value) return;
  live = value;
  liveListeners.forEach((listener) => listener());
}

export function useLive(): boolean {
  return useSyncExternalStore(
    (listener) => {
      liveListeners.add(listener);
      return () => liveListeners.delete(listener);
    },
    () => live,
  );
}
