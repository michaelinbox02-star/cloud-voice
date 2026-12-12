import { useEffect, useMemo, useRef, useState } from "react";
import type { RealtimePreset, RealtimeStats, Voice } from "../api";
import {
  listVoices,
  realtimeBegin,
  realtimeEnd,
  realtimeHealth,
  realtimeOffer,
  realtimeWarmup,
  realtimeStats,
} from "../api";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Badge, Icon, Sparkline } from "../ui";
import { setLive as publishLive, useVoiceMeta, voiceColour } from "../voiceMeta";

/** `visible` is false while another page is shown: the page stays mounted so
 * a live session keeps playing into the virtual cable. */
type Props = { online: boolean; visible?: boolean };

type DeviceOption = { id: string; label: string };

type SinkElement = HTMLAudioElement & { setSinkId?: (deviceId: string) => Promise<void> };

type Transport = "auto" | "webrtc" | "tunnel";

type TunnelDiagnostics = {
  socketState: "idle" | "connecting" | "open" | "closing" | "closed";
  audioContextState: AudioContextState | "idle";
  framesSent: number;
  messagesReceived: number;
  bytesSent: number;
  bytesReceived: number;
  statsSucceeded: number;
  statsFailed: number;
  startedAt: number | null;
  lastFrameAt: number | null;
  lastMessageAt: number | null;
  lastStatsAt: number | null;
};

const TUNNEL_RATE = 48000;
const TUNNEL_FRAME = 1024; // about 21 ms, small enough to keep latency down

const emptyTunnelDiagnostics = (): TunnelDiagnostics => ({
  socketState: "idle",
  audioContextState: "idle",
  framesSent: 0,
  messagesReceived: 0,
  bytesSent: 0,
  bytesReceived: 0,
  statsSucceeded: 0,
  statsFailed: 0,
  startedAt: null,
  lastFrameAt: null,
  lastMessageAt: null,
  lastStatsAt: null,
});

const presets: { value: RealtimePreset; label: string; note: string }[] = [
  { value: "low-latency", label: "Low latency", note: "0.12 s blocks · best for conversation" },
  { value: "balanced", label: "Balanced", note: "0.24 s blocks · steady quality" },
  { value: "quality", label: "Quality", note: "0.40 s blocks · most natural, more delay" },
];

function looksLikeVirtualCable(label: string): boolean {
  const text = label.toLowerCase();
  // VB-CABLE names its playback side "CABLE Input (VB-Audio Virtual Cable)";
  // extra cables are "CABLE-A Input"; Voicemeeter uses "Voicemeeter Input".
  return (
    /\bcable[- ]?[a-d]?\s*input\b/.test(text) ||
    /voicemeeter.*input/.test(text) ||
    text.includes("virtual cable")
  );
}

async function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 15000): Promise<void> {
  if (pc.iceGatheringState === "complete") return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      pc.removeEventListener("icegatheringstatechange", onChange);
      reject(new Error("ICE candidate gathering did not finish. Use Automatic or SSH tunnel transport."));
    }, timeoutMs);
    const onChange = () => {
      if (pc.iceGatheringState !== "complete") return;
      window.clearTimeout(timeout);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

async function waitForSocketOpen(socket: WebSocket, timeoutMs = 10000): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timeout);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("The tunnelled audio WebSocket failed before it opened."));
    };
    const onClose = (event: CloseEvent) => {
      cleanup();
      reject(new Error(`The tunnelled audio WebSocket closed before it opened (${event.code}).`));
    };
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("The tunnelled audio WebSocket did not open within 10 seconds."));
    }, timeoutMs);
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}

export function RealtimePage({ online, visible = true }: Props) {
  const meta = useVoiceMeta();
  const [latencyHistory, setLatencyHistory] = useState<number[]>([]);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [voiceId, setVoiceId] = useState("");
  const [preset, setPreset] = useState<RealtimePreset>("balanced");
  const [inputs, setInputs] = useState<DeviceOption[]>([]);
  const [outputs, setOutputs] = useState<DeviceOption[]>([]);
  const [inputId, setInputId] = useState("");
  const [virtualId, setVirtualId] = useState("");
  const [monitorId, setMonitorId] = useState("");
  const [monitor, setMonitor] = useState(true);
  const [live, setLive] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stats, setStats] = useState<RealtimeStats | null>(null);
  const [blockSeconds, setBlockSeconds] = useState<number | null>(null);
  const [lookaheadSeconds, setLookaheadSeconds] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [micAccess, setMicAccess] = useState<"unknown" | "granted" | "denied">("unknown");
  const [linkState, setLinkState] = useState<string>("idle");
  const [transport, setTransport] = useState<Transport>("auto");
  const [inboundMedia, setInboundMedia] = useState<string>("unknown");
  const [iceServers, setIceServers] = useState<RTCIceServer[]>([]);
  const [tunnelDiagnostics, setTunnelDiagnostics] = useState<TunnelDiagnostics>(emptyTunnelDiagnostics);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef<{ id: string; token: string; voiceId: string } | null>(null);
  const pollRef = useRef<number | null>(null);
  const virtualAudioRef = useRef<HTMLAudioElement | null>(null);
  const monitorAudioRef = useRef<HTMLAudioElement | null>(null);
  const tunnelRef = useRef<{
    socket: WebSocket;
    context: AudioContext;
    input: ScriptProcessorNode;
    output: ScriptProcessorNode;
    destination: MediaStreamAudioDestinationNode;
    sink: GainNode;
  } | null>(null);
  const playBuffer = useRef<Float32Array>(new Float32Array(0));
  const tunnelDiagnosticsRef = useRef<TunnelDiagnostics>(emptyTunnelDiagnostics());
  const diagnosticsTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!online) {
      setVoices([]);
      return;
    }
    if (!visible) return;
    listVoices()
      .then((result) => {
        const seedVoices = result.voices.filter((voice) => voice.engine === "seed-vc");
        setVoices(seedVoices);
        if (seedVoices.length > 0) setVoiceId((current) => (seedVoices.some((voice) => voice.id === current) ? current : seedVoices[0].id));
      })
      .catch((problem) => setError(String(problem)));
  }, [online, visible]);

  // Tell the rest of the app (sidebar, brand mark) when a session is live.
  useEffect(() => {
    publishLive(live);
    if (live) setLatencyHistory([]);
  }, [live]);
  useEffect(() => () => publishLive(false), []);

  useEffect(() => {
    if (live && stats?.inference_ms_mean) setLatencyHistory((values) => [...values, stats.inference_ms_mean as number].slice(-90));
  }, [live, stats]);

  // Quick slots: starred voices first, then the rest, on keys 1–9.
  const slots = useMemo(
    () =>
      [...voices]
        .sort((a, b) => Number(Boolean(meta[b.id]?.favourite)) - Number(Boolean(meta[a.id]?.favourite)))
        .slice(0, 9),
    [voices, meta],
  );
  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (live || event.ctrlKey || event.altKey || event.metaKey) return;
      if (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
      const slot = Number(event.key);
      if (slot >= 1 && slot <= slots.length) setVoiceId(slots[slot - 1].id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, live, slots]);

  // Device labels are only populated once the page holds microphone permission.
  const refreshDevices = async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputList = devices
      .filter((device) => device.kind === "audioinput")
      .map((device) => ({ id: device.deviceId, label: device.label || "Microphone" }));
    const outputList = devices
      .filter((device) => device.kind === "audiooutput")
      .map((device) => ({ id: device.deviceId, label: device.label || "Output" }));
    setInputs(inputList);
    setOutputs(outputList);

    const cable = outputList.find((device) => looksLikeVirtualCable(device.label));
    setVirtualId((current) => current || cable?.id || "");
    setInputId((current) => current || inputList[0]?.id || "");
    return { inputList, outputList, cable };
  };

  useEffect(() => {
    if (!online) return;

    // Windows withholds device names until the app holds microphone permission,
    // which makes the virtual cable impossible to identify. Ask once, then
    // re-enumerate so the list is readable.
    const unlock = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        setMicAccess("granted");
      } catch {
        setMicAccess("denied");
      }
      await refreshDevices().catch(() => undefined);
    };
    void unlock();

    const onDeviceChange = () => {
      void refreshDevices().catch(() => undefined);
    };
    navigator.mediaDevices?.addEventListener("devicechange", onDeviceChange);
    return () => navigator.mediaDevices?.removeEventListener("devicechange", onDeviceChange);
  }, [online]);

  useEffect(() => {
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
      if (diagnosticsTimerRef.current) window.clearInterval(diagnosticsTimerRef.current);
    };
  }, []);

  // Ask the worker whether WebRTC media can reach it. A rented GPU behind NAT
  // cannot accept inbound UDP, so the tunnelled transport is the only one that
  // works there; the choice is made from the worker's own answer rather than a
  // guess.
  useEffect(() => {
    if (!online) return;
    realtimeHealth()
      .then((health) => {
        setInboundMedia(String(health.inbound_media ?? "unknown"));
        // The worker publishes the relays it will use, so both peers negotiate
        // with the same TURN servers instead of one side guessing.
        const servers = Array.isArray(health.ice_servers)
          ? (health.ice_servers as RTCIceServer[])
          : [];
        setIceServers(servers);
      })
      .catch(() => setInboundMedia("unknown"));
  }, [online]);

  const hasRelay = iceServers.some((server) =>
    (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) =>
      String(url).toLowerCase().startsWith("turn"),
    ),
  );

  // Send the converted stream to the virtual cable and the monitor copy to the
  // user's own headphones. setSinkId is Chromium-only, which WebView2 provides.
  useEffect(() => {
    const element = virtualAudioRef.current as SinkElement | null;
    if (element?.setSinkId && virtualId) {
      void element.setSinkId(virtualId).catch(() => undefined);
    }
  }, [virtualId, live]);

  useEffect(() => {
    const element = monitorAudioRef.current as SinkElement | null;
    if (element?.setSinkId && monitorId) {
      void element.setSinkId(monitorId).catch(() => undefined);
    }
  }, [monitorId, live, monitor]);

  /**
   * Carry audio over the SSH tunnel instead of WebRTC.
   *
   * WebRTC needs inbound UDP, which a rented GPU behind NAT cannot provide, so
   * this sends 48 kHz mono int16 frames down the tunnel the app already has and
   * receives one converted chunk per chunk sent. The converted audio is routed
   * through a media-stream destination so the existing output-device selection
   * keeps working unchanged.
   */
  const startTunnel = async (
    ticket: { session_id: string; token: string; signaling_port: number },
    stream: MediaStream,
  ) => {
    const diagnostics = emptyTunnelDiagnostics();
    diagnostics.socketState = "connecting";
    tunnelDiagnosticsRef.current = diagnostics;
    setTunnelDiagnostics({ ...diagnostics });
    if (diagnosticsTimerRef.current) window.clearInterval(diagnosticsTimerRef.current);
    diagnosticsTimerRef.current = window.setInterval(() => {
      setTunnelDiagnostics({ ...tunnelDiagnosticsRef.current });
    }, 1000);

    const context = new AudioContext({ sampleRate: TUNNEL_RATE });
    await context.resume();
    diagnostics.audioContextState = context.state;
    context.onstatechange = () => {
      tunnelDiagnosticsRef.current.audioContextState = context.state;
    };
    if (context.state !== "running") {
      const state = context.state;
      await context.close();
      throw new Error(`The microphone audio engine is ${state}; it must be running before streaming.`);
    }
    const destination = context.createMediaStreamDestination();

    // Microphone into the socket. The processor has to reach the destination or
    // the browser will not run it, so it passes through a muted gain node.
    const input = context.createScriptProcessor(TUNNEL_FRAME, 1, 1);
    const sink = context.createGain();
    sink.gain.value = 0;
    context.createMediaStreamSource(stream).connect(input);
    input.connect(sink);
    sink.connect(context.destination);

    // Converted audio goes only through the media-stream destination. The two
    // audio elements route it to the selected virtual cable and optional monitor.
    const output = context.createScriptProcessor(TUNNEL_FRAME, 1, 1);
    output.connect(destination);

    output.onaudioprocess = (event) => {
      const channel = event.outputBuffer.getChannelData(0);
      const pending = playBuffer.current;
      const take = Math.min(channel.length, pending.length);
      channel.set(pending.subarray(0, take));
      if (take < channel.length) channel.fill(0, take);
      playBuffer.current = pending.subarray(take);
    };

    const url =
      `ws://127.0.0.1:${ticket.signaling_port}/v1/stream` +
      `?session_id=${encodeURIComponent(ticket.session_id)}&token=${encodeURIComponent(ticket.token)}`;
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";

    socket.onmessage = (event) => {
      diagnostics.messagesReceived += 1;
      diagnostics.bytesReceived += event.data.byteLength;
      diagnostics.lastMessageAt = Date.now();
      const incoming = new Int16Array(event.data as ArrayBuffer);
      const floats = new Float32Array(incoming.length);
      for (let index = 0; index < incoming.length; index += 1) {
        floats[index] = incoming[index] / 32768;
      }
      const pending = playBuffer.current;
      const merged = new Float32Array(pending.length + floats.length);
      merged.set(pending);
      merged.set(floats, pending.length);
      playBuffer.current = merged;
    };

    socket.onerror = () => setError("The tunnelled audio connection encountered an error.");
    socket.onclose = (event) => {
      diagnostics.socketState = "closed";
      setLinkState("closed");
      setTunnelDiagnostics({ ...diagnostics });
      if (event.code !== 1000 && tunnelRef.current) {
        setError(`The tunnelled audio connection closed (${event.code}). ${event.reason}`);
      }
    };

    input.onaudioprocess = (event) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const samples = event.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(samples.length);
      for (let index = 0; index < samples.length; index += 1) {
        const value = Math.max(-1, Math.min(1, samples[index]));
        pcm[index] = Math.round(value * 32767);
      }
      socket.send(pcm.buffer);
      diagnostics.framesSent += 1;
      diagnostics.bytesSent += pcm.byteLength;
      diagnostics.lastFrameAt = Date.now();
    };

    tunnelRef.current = { socket, context, input, output, destination, sink };
    setLinkState("connecting");
    await waitForSocketOpen(socket);
    diagnostics.socketState = "open";
    diagnostics.startedAt = Date.now();
    setTunnelDiagnostics({ ...diagnostics });

    if (virtualAudioRef.current) {
      virtualAudioRef.current.srcObject = destination.stream;
      void virtualAudioRef.current.play().catch(() => undefined);
    }
    if (monitorAudioRef.current) {
      monitorAudioRef.current.srcObject = destination.stream;
    }

    setLinkState("tunnel");
    setLive(true);
    setStartedAt(Date.now());
    setBlockSeconds(null);

    pollRef.current = window.setInterval(async () => {
      const session = sessionRef.current;
      if (!session) return;
      try {
        setStats(await realtimeStats(session.id));
        diagnostics.statsSucceeded += 1;
        diagnostics.lastStatsAt = Date.now();
      } catch {
        diagnostics.statsFailed += 1;
      }
    }, 1500);
  };

  const stop = async (drain = false) => {
    if (drain && sessionRef.current && pcRef.current?.connectionState === "connected") {
      // Keep the WebRTC track alive with silence long enough for the final word
      // to cross the model's right context and the remote playout buffer.
      setFinishing(true);
      localRef.current?.getAudioTracks().forEach((track) => { track.enabled = false; });
      const drainMs = Math.max(700, Math.ceil(((blockSeconds ?? 0.12) + (lookaheadSeconds ?? 0.12) + 0.5) * 1000));
      await new Promise<void>((resolve) => window.setTimeout(resolve, drainMs));
    }
    if (pollRef.current) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (diagnosticsTimerRef.current) {
      window.clearInterval(diagnosticsTimerRef.current);
      diagnosticsTimerRef.current = null;
    }
    const tunnel = tunnelRef.current;
    tunnelRef.current = null;
    if (tunnel) {
      try {
        tunnelDiagnosticsRef.current.socketState = "closing";
        tunnel.context.onstatechange = null;
        tunnel.input.onaudioprocess = null;
        tunnel.output.onaudioprocess = null;
        tunnel.input.disconnect();
        tunnel.output.disconnect();
        tunnel.sink.disconnect();
        tunnel.socket.close();
        await tunnel.context.close();
        tunnelDiagnosticsRef.current.audioContextState = tunnel.context.state;
        tunnelDiagnosticsRef.current.socketState = "closed";
      } catch {
        // Teardown is best effort; the session is going away regardless.
      }
      setTunnelDiagnostics({ ...tunnelDiagnosticsRef.current });
      playBuffer.current = new Float32Array(0);
    }
    const session = sessionRef.current;
    sessionRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    localRef.current?.getTracks().forEach((track) => track.stop());
    localRef.current = null;
    setLive(false);
    setLinkState("idle");
    setStats(null);
    setBlockSeconds(null);
    setLookaheadSeconds(null);
    setStartedAt(null);
    if (session) {
      try {
        await realtimeEnd(session.id, session.voiceId);
      } catch {
        // The tunnel may already be gone; nothing useful to surface here.
      }
    }
    setFinishing(false);
  };

  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const devices = await refreshDevices();
      if (!devices.cable) {
        setError(
          "No virtual audio cable found. Install VB-CABLE (or Voicemeeter), then reopen this page and pick its input as the output device.",
        );
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: inputId ? { exact: inputId } : undefined,
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      localRef.current = stream;
      await refreshDevices();

      const ticket = await realtimeBegin(voiceId, preset);
      sessionRef.current = { id: ticket.session_id, token: ticket.token, voiceId };

      // Direct WebRTC needs a reachable UDP path. When the worker is behind NAT a
      // relay supplies one, so WebRTC still wins on a NATed host as long as TURN
      // is configured. The tunnel remains the last resort.
      const useTunnel =
        transport === "tunnel" ||
        (transport === "auto" && inboundMedia !== "direct" && !hasRelay);
      if (useTunnel) {
        // Load the model first: audio sent while it loads would queue up and
        // add its load time to the delay for the whole session. Workers
        // without the endpoint fall back to loading on connect.
        setLinkState("loading the voice model");
        await realtimeWarmup(ticket.session_id, ticket.token).catch((error) => {
          if (!String(error).includes("404")) throw error;
        });
        await startTunnel(ticket, stream);
        return;
      }

      // Chromium normally hides local addresses behind mDNS `.local` names, which
      // aiortc cannot resolve. STUN and TURN give both sides routable addresses.
      const pc = new RTCPeerConnection({
        iceServers: iceServers.length
          ? iceServers
          : [
              { urls: "stun:stun.l.google.com:19302" },
              { urls: "stun:stun1.l.google.com:19302" },
            ],
      });
      pcRef.current = pc;
      setLinkState("connecting");
      pc.onconnectionstatechange = () => {
        setLinkState(pc.connectionState);
        if (pc.connectionState === "failed") {
          setError(
            "The audio link could not be established. Your network is probably blocking the direct UDP path to the worker; try a different network or move the worker closer.",
          );
        }
      };
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      const remote = new MediaStream();
      pc.ontrack = (event) => {
        remote.addTrack(event.track);
        if (virtualAudioRef.current) {
          virtualAudioRef.current.srcObject = remote;
          void virtualAudioRef.current.play().catch(() => undefined);
        }
        if (monitorAudioRef.current) {
          monitorAudioRef.current.srcObject = remote;
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      // Signalling is non-trickle, so the SDP must contain every local ICE
      // candidate before it is sent to the worker.
      await waitForIceGathering(pc);
      const answer = await realtimeOffer(
        ticket.session_id,
        ticket.token,
        pc.localDescription?.sdp ?? offer.sdp ?? "",
        pc.localDescription?.type ?? "offer",
      );
      await pc.setRemoteDescription({ sdp: answer.sdp, type: answer.type });
      setBlockSeconds(answer.block_seconds);
      setLookaheadSeconds(answer.lookahead_seconds ?? answer.block_seconds);
      setLive(true);
      setStartedAt(Date.now());

      // If media never starts flowing, say so instead of sitting silently at
      // "live" with nothing happening.
      window.setTimeout(() => {
        if (sessionRef.current?.id !== ticket.session_id) return;
        if (pcRef.current?.connectionState !== "connected") {
          setError(
            "No audio path was established within 25 seconds. The worker is reachable for control but the media connection did not come up.",
          );
        }
      }, 25000);

      pollRef.current = window.setInterval(async () => {
        const session = sessionRef.current;
        if (!session) return;
        try {
          setStats(await realtimeStats(session.id));
        } catch {
          // Transient failures while the stream settles are not worth surfacing.
        }
      }, 1500);
    } catch (problem) {
      setError(String(problem));
      await stop();
    } finally {
      setBusy(false);
    }
  };

  const estimatedLatency = useMemo(() => {
    if (!stats?.inference_ms_mean || !blockSeconds || lookaheadSeconds === null) return null;
    // Input collection, model right context, inference, and a nominal network leg.
    return Math.round((blockSeconds + lookaheadSeconds) * 1000 + stats.inference_ms_mean + 120);
  }, [stats, blockSeconds, lookaheadSeconds]);

  const tunnelDiagnosticLog = useMemo(() => {
    const elapsed = tunnelDiagnostics.startedAt
      ? Math.max(1, (Date.now() - tunnelDiagnostics.startedAt) / 1000)
      : 0;
    const age = (timestamp: number | null) =>
      timestamp === null ? "never" : `${((Date.now() - timestamp) / 1000).toFixed(1)} s ago`;
    return [
      `socket: ${tunnelDiagnostics.socketState}`,
      `audio context: ${tunnelDiagnostics.audioContextState}`,
      `microphone frames sent: ${tunnelDiagnostics.framesSent} (${elapsed ? (tunnelDiagnostics.framesSent / elapsed).toFixed(1) : "0.0"}/s, ${tunnelDiagnostics.bytesSent} bytes)` ,
      `converted messages received: ${tunnelDiagnostics.messagesReceived} (${elapsed ? (tunnelDiagnostics.messagesReceived / elapsed).toFixed(1) : "0.0"}/s, ${tunnelDiagnostics.bytesReceived} bytes)`,
      `last microphone frame: ${age(tunnelDiagnostics.lastFrameAt)}`,
      `last converted message: ${age(tunnelDiagnostics.lastMessageAt)}`,
      `API stats polls: ${tunnelDiagnostics.statsSucceeded} succeeded, ${tunnelDiagnostics.statsFailed} failed; last success ${age(tunnelDiagnostics.lastStatsAt)}`,
    ].join("\n");
  }, [tunnelDiagnostics]);

  const uptime = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : 0;
  const labelsHidden = outputs.length > 0 && outputs.every((device) => device.label === "Output");
  const cableDetected = outputs.some((device) => looksLikeVirtualCable(device.label));

  if (!online) {
    return (
      <div className="page">
        <div className="eyebrow">LIVE</div>
        <h1>Realtime</h1>
        <div className="empty">Connect to a GPU worker to stream a voice.</div>
      </div>
    );
  }

  const liveVoice = voices.find((voice) => voice.id === voiceId);

  // The tray drives the same start and stop as the buttons. A ref keeps the
  // listeners on the latest closures without re-subscribing every render.
  const trayActions = useRef({ start, stop, live, busy, finishing, voiceId });
  trayActions.current = { start, stop, live, busy, finishing, voiceId };
  useEffect(() => {
    const subscriptions = [
      listen("tray-toggle-live", () => {
        const current = trayActions.current;
        if (current.live) {
          if (!current.finishing) void current.stop(true);
        } else if (!current.busy && current.voiceId) {
          void current.start();
        }
      }),
      listen<string>("tray-voice", (event) => {
        if (!trayActions.current.live) setVoiceId(event.payload);
      }),
    ];
    return () => subscriptions.forEach((subscription) => void subscription.then((unlisten) => unlisten()));
  }, []);
  useEffect(() => {
    invoke("tray_update", {
      voices: slots.map((voice) => ({ id: voice.id, name: voice.name })),
      selected: voiceId || null,
      live,
      liveName: live ? (liveVoice?.name ?? null) : null,
    }).catch(() => undefined);
  }, [slots, voiceId, live, liveVoice?.name]);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Live</div>
          <h1>Realtime</h1>
          <p className="lede">
            Your microphone is converted on the GPU and played into a virtual cable, so Discord, Zoom, OBS and games hear
            the new voice.
          </p>
        </div>
      </div>

      {live && (
        <div className="card glow" style={{ display: "grid", gridTemplateColumns: "auto 1fr auto", gap: 18, alignItems: "center" }}>
          <div className="voice-avatar" style={{ width: 54, height: 54, fontSize: 20, background: liveVoice ? voiceColour(liveVoice.id) : undefined }}>
            {liveVoice?.name.slice(0, 1).toUpperCase() ?? "•"}
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="live-banner" style={{ display: "inline-flex", padding: "4px 10px", marginBottom: 6 }}>
              <span className="status-dot" /> LIVE · {Math.floor(uptime / 60)}:{String(uptime % 60).padStart(2, "0")}
            </div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>{liveVoice?.name ?? "Converting"}</div>
            <div className="small muted">
              {estimatedLatency ? `≈ ${estimatedLatency} ms end to end` : "measuring latency…"} · {stats?.dropped_frames ? `${stats.dropped_frames} drops` : "no drops"} · link {linkState}
            </div>
            <div style={{ marginTop: 8, maxWidth: 420 }}>
              <Sparkline values={latencyHistory} />
              <div className="small dim">GPU inference per block (ms)</div>
            </div>
          </div>
          <button className="danger-btn big" disabled={finishing} onClick={() => void stop(true)}>
            {finishing ? <span className="spinner" /> : <Icon name="stop" size={14} />} {finishing ? "Finishing…" : "Stop"}
          </button>
        </div>
      )}

      {slots.length > 0 && (
        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="star" size={14} /></span>
            <div>
              <h2>Quick slots</h2>
              <p>Press 1–{slots.length} to pick a voice. Star voices in the library to put them first.</p>
            </div>
          </div>
          <div className="slot-grid">
            {slots.map((voice, index) => (
              <button key={voice.id} className={`slot ${voiceId === voice.id ? "on" : ""}`} disabled={live} onClick={() => setVoiceId(voice.id)}>
                <kbd>{index + 1}</kbd>
                <span className="voice-avatar" style={{ width: 24, height: 24, fontSize: 11, borderRadius: 7, background: voiceColour(voice.id) }}>
                  {voice.name.slice(0, 1).toUpperCase()}
                </span>
                <span>{voice.name}</span>
                {meta[voice.id]?.favourite && <Badge tone="warn">★</Badge>}
              </button>
            ))}
          </div>
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <span className="step">1</span>
          <div>
            <h2>Routing</h2>
            <p>Output must be the virtual cable's playback device. Pick its recording side in your call app.</p>
          </div>
          {live && <span className="pill good">Live {uptime}s</span>}
        </div>

        <label>
          Microphone
          <select value={inputId} onChange={(event) => setInputId(event.target.value)}>
            {inputs.map((device) => (
              <option key={device.id} value={device.id}>
                {device.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          Converted audio output (virtual cable)
          <select value={virtualId} onChange={(event) => setVirtualId(event.target.value)}>
            <option value="">No virtual cable detected</option>
            {outputs.map((device) => (
              <option key={device.id} value={device.id}>
                {device.label}
                {looksLikeVirtualCable(device.label) ? " — virtual cable" : ""}
              </option>
            ))}
          </select>
        </label>

        <div className="actions left">
          <button className="secondary" onClick={() => void refreshDevices()}>
            Refresh devices
          </button>
        </div>

        {micAccess === "denied" && (
          <div className="result bad">
            <span className="result-indicator" />
            <span>
              Windows is blocking microphone access, which also hides device names. Open Settings → Privacy &amp;
              security → Microphone, turn on microphone access for desktop apps, then reopen this page.
            </span>
          </div>
        )}
        {micAccess !== "denied" && labelsHidden && (
          <div className="result">
            <span className="result-indicator" />
            <span>
              Device names are hidden until microphone access is granted. Click Refresh devices; if names stay blank,
              allow microphone access for desktop apps in Windows privacy settings.
            </span>
          </div>
        )}
        {micAccess !== "denied" && !labelsHidden && !cableDetected && outputs.length > 0 && (
          <div className="result">
            <span className="result-indicator" />
            <span>
              No VB-CABLE or Voicemeeter output was found among {outputs.length} playback devices. If you just
              installed it, reboot so Windows registers the driver, then click Refresh devices.
            </span>
          </div>
        )}

        <label className="checkbox">
          <input type="checkbox" checked={monitor} onChange={(event) => setMonitor(event.target.checked)} />
          <span>Monitor the converted voice in my headphones</span>
        </label>

        <label>
          Transport
          <select
            value={transport}
            onChange={(event) => setTransport(event.target.value as Transport)}
            disabled={live}
          >
            <option value="auto">Automatic</option>
            <option value="webrtc">WebRTC — direct, lowest latency</option>
            <option value="tunnel">SSH tunnel — works behind NAT</option>
          </select>
        </label>
        {inboundMedia === "tunnel" && (
          <div className="result">
            <span className="result-indicator" />
            <span>
              {hasRelay
                ? "This worker sits behind NAT. Audio goes over WebRTC through a relay, which is lower latency than the SSH tunnel."
                : "This worker sits behind NAT and no relay is configured, so audio is carried through the SSH tunnel. Configure TURN to use WebRTC instead."}
            </span>
          </div>
        )}
        {inboundMedia === "direct" && (
          <div className="result good">
            <span className="result-indicator" />
            <span>This worker is directly reachable, so WebRTC gives the lowest latency.</span>
          </div>
        )}
        {monitor && (
          <label>
            Monitoring output
            <select value={monitorId} onChange={(event) => setMonitorId(event.target.value)}>
              <option value="">System default</option>
              {outputs
                .filter((device) => !looksLikeVirtualCable(device.label))
                .map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.label}
                  </option>
                ))}
            </select>
          </label>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="step">2</span>
          <div>
            <h2>Voice and preset</h2>
            <p>{voices.length === 0 ? "Create a Seed-VC voice first." : "Zero-shot Seed-VC runs live without training."}</p>
          </div>
        </div>
        <label>
          Voice
          <select value={voiceId} onChange={(event) => setVoiceId(event.target.value)} disabled={voices.length === 0}>
            {voices.length === 0 && <option value="">No voices</option>}
            {voices.map((voice) => (
              <option key={voice.id} value={voice.id}>
                {voice.name}
              </option>
            ))}
          </select>
        </label>
        <div className="preset-grid">
          {presets.map((option) => (
            <button
              key={option.value}
              className={`preset ${preset === option.value ? "selected" : ""}`}
              onClick={() => setPreset(option.value)}
              disabled={live}
            >
              <strong>{option.label}</strong>
              <span>{option.note}</span>
            </button>
          ))}
        </div>
        <div className="actions">
          {live ? (
            <button className="secondary" disabled={finishing} onClick={() => void stop(true)}>
              {finishing ? "Finishing last words…" : "Stop"}
            </button>
          ) : (
            <button className="primary" disabled={busy || !voiceId} onClick={() => void start()}>
              {busy ? "Preparing…" : "Go live"}
            </button>
          )}
        </div>
        {busy && (
          <div className="result">
            <span className="result-indicator" />
            <span>The worker loads the model on first use, which can take up to a minute.</span>
          </div>
        )}
      </section>

      {(error || live) && (
        <section className="panel">
          <div className="panel-head">
            <span className="step">3</span>
            <div>
              <h2>Performance</h2>
              <p>Measured on the GPU worker, not estimated from the hardware.</p>
            </div>
          </div>
          {error && (
            <div className="result bad">
              <span className="result-indicator" />
              <span>{error}</span>
            </div>
          )}
          {live && (
            <div className="stat-grid">
              <div className="stat">
                <span className="stat-label">Inference</span>
                <span className="stat-value">{stats?.inference_ms_mean ? `${stats.inference_ms_mean} ms` : "—"}</span>
                <span className="stat-note">mean per block · p95 {stats?.inference_ms_p95 ?? "—"} ms</span>
              </div>
              <div className="stat">
                <span className="stat-label">Block size</span>
                <span className="stat-value">{blockSeconds ? `${(blockSeconds * 1000).toFixed(0)} ms` : "—"}</span>
                <span className="stat-note">model keeps {lookaheadSeconds ? `${(lookaheadSeconds * 1000).toFixed(0)} ms` : "—"} of right context</span>
              </div>
              <div className="stat">
                <span className="stat-label">Estimated latency</span>
                <span className="stat-value">{estimatedLatency ? `${estimatedLatency} ms` : "—"}</span>
                <span className="stat-note">includes one network leg</span>
              </div>
              <div className="stat">
                <span className="stat-label">Stream health</span>
                <span className="stat-value">
                  {(stats?.blocks ?? 0) === 0
                    ? "Waiting for audio"
                    : stats?.dropped_frames === 0
                      ? "No drops"
                      : `${stats?.dropped_frames} drops`}
                </span>
                <span className="stat-note">
                  {stats?.blocks ?? 0} blocks · queue {stats?.queued_frames ?? 0} · link {linkState}
                  {stats?.gate_open === null || stats?.gate_open === undefined
                    ? ""
                    : ` · gate ${stats.gate_open ? "open" : "closed"}`}
                </span>
              </div>
            </div>
          )}
          {tunnelDiagnostics.socketState !== "idle" && (
            <details className="log" open={Boolean(error)}>
              <summary>Tunnel technical log</summary>
              <pre>{tunnelDiagnosticLog}</pre>
            </details>
          )}
        </section>
      )}

      <audio ref={virtualAudioRef} style={{ display: "none" }} />
      {monitor && <audio ref={monitorAudioRef} autoPlay style={{ display: "none" }} />}
    </div>
  );
}
