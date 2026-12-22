import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { labels } from "./labels"
import { AUDIO_HELPER, MicStream } from "./stream"

declare function btoa(data: string): string
declare function atob(data: string): string

/**
 * OpenCode Desktop window half (GUI plugin, contract 1.22).
 *
 * Owns the microphone, audio playback and the call UI (composer pill, slash
 * command and side panel). The realtime session lives in the server part and
 * is reached only through the `qwenlive` RPC; the API key never reaches here.
 *
 * Hands-free: a supervised local audio helper streams PCM to appendAudio and
 * plays deltas immediately. An interrupt clears its unplayed audio.
 * Audio flow (push-to-talk):
 *   Falar → Audio.StartCaptureAsync (PCM16 mono 16 kHz)
 *         → StopAsync → rpc pushTurn
 *         ← rpc events: transcript (partial snapshots for the user, deltas for
 *           the assistant) + audio deltas (PCM16 mono 24 kHz) until final
 *         → WAV-wrap the buffered reply → Audio.PlayBytesAsync
 *
 * State is kept in plain variables; `changed` (a host signal) invalidates the
 * panel memo and re-evaluates the composer pill. Updates are coalesced on a
 * short timer so streaming never exceeds the host's per-callback budget.
 */

type Phase = "idle" | "connecting" | "live" | "recording" | "thinking" | "playing" | "error"
type Role = "user" | "assistant"
type AudioMode = "manual" | "headphones" | "speakers"

interface Line {
  role: Role
  text: string
  final: boolean
}

interface TaskView {
  id: string
  text: string
  status: string
  detail?: string
}

interface StartResult {
  callID: string
  handsFree: boolean
  model: string
  voice: string
  call: number
  previous: { role: Role; text: string }[]
  notices?: string[]
}

interface StatusResult {
  signedIn: boolean
  source?: string
}

interface BufferedEvent {
  type: string
  data: Record<string, unknown>
}

const SAMPLE_RATE_INPUT = 16_000
const SAMPLE_RATE_OUTPUT = 24_000
/** Below ~0.1 s of audio there is nothing useful to send. */
const MIN_TURN_BYTES = 3_200

/** Lets the host watchdog reset: the Rune runtime stops any synchronous script turn over 250 ms. */
function yieldToHost(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

/** Slice size for per-byte conversions: small enough that one burst stays far below the 250 ms guard. */
const BYTE_WORK_SLICE = 8_192

/**
 * Base64-encode captured PCM without a long synchronous loop. The runtime is
 * interpreted and the watchdog only resets on an await, so encode in slices and
 * yield between them.
 */
async function bytesToBase64(bytes: Uint8Array): Promise<string> {
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += BYTE_WORK_SLICE) {
    const end = Math.min(bytes.length, start + BYTE_WORK_SLICE)
    let binary = ""
    for (let i = start; i < end; i++) binary += String.fromCharCode(bytes[i]!)
    parts.push(binary)
    await yieldToHost()
  }
  return btoa(parts.join(""))
}

async function base64ToBytes(data: string): Promise<Uint8Array> {
  // atob is native; only the binary-string → byte unpacking is script work, sliced with yields.
  const binary = atob(data)
  const out = new Uint8Array(binary.length)
  for (let start = 0; start < binary.length; start += BYTE_WORK_SLICE) {
    const end = Math.min(binary.length, start + BYTE_WORK_SLICE)
    for (let i = start; i < end; i++) out[i] = binary.charCodeAt(i)
    await yieldToHost()
  }
  return out
}

/** Wrap raw little-endian PCM16 mono parts in a RIFF/WAVE container with an explicit sample rate. */
function pcm16ToWav(parts: readonly Uint8Array[], sampleRate: number): Uint8Array {
  const dataLength = parts.reduce((sum, part) => sum + part.length, 0)
  const header = new ArrayBuffer(44)
  const view = new DataView(header)
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  write(0, "RIFF")
  view.setUint32(4, 36 + dataLength, true)
  write(8, "WAVEfmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, "data")
  view.setUint32(40, dataLength, true)
  const out = new Uint8Array(44 + dataLength)
  out.set(new Uint8Array(header), 0)
  let offset = 44
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Decode the base64 PCM deltas of one reply and wrap them as a playable WAV. */
async function replyToWav(chunks: readonly string[], sampleRate: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  for (const chunk of chunks) {
    parts.push(await base64ToBytes(chunk))
    await yieldToHost()
  }
  const wav = pcm16ToWav(parts, sampleRate)
  await yieldToHost()
  return wav
}

export default plugin.defineWindow((ctx) => {
  const App = ctx.GetService("App")
  const t = labels(ctx.options.locale === "ru")
  const offerStream = ctx.options.handsFree === true
  const activityLabels: Record<string, string> = {
    greeting: t.greeting, thinking: t.thinking, speaking: t.playing, listening: t.listening,
  }
  const Audio = ctx.GetService("Audio")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Console = ctx.GetService("Console")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()

  let disposed = false

  // ---- call state -------------------------------------------------------------------------
  let phase: Phase = "idle"
  let statusText = ""
  let callID: string | undefined
  let callSessionID: string | undefined
  let callScope: ServerRequestOptions | undefined
  let connecting = false
  let attempt = 0
  let model = ""
  let voice = ""
  let lines: Line[] = []
  let tasks: TaskView[] = []
  let pendingEvents: BufferedEvent[] = []

  // microphone
  let capture: AudioCaptureHandle | undefined
  let level = 0
  let mode: AudioMode = "manual"
  let device: ProcessHandle | undefined
  let input: MicStream | undefined
  let watchdog: ReturnType<typeof setInterval> | undefined
  let remaining = 0
  let suppressAudio = false
  let micReady = false

  // voice-layer round state (a response is being generated or its tools are running)
  let voiceBusy = false
  let activityLabel: string | undefined

  // coding-session activity (for the panel)
  let mainBusy = false
  let mainLabel: string | undefined

  // playback
  let audioChunks: string[] = []
  let playbackQueue: string[][] = []
  let playing = false
  let playbackGeneration = 0

  // key status (panel hint)
  let keyChecked = false
  let keyReady = true
  let keySource: string | undefined

  let heartbeat: ReturnType<typeof setInterval> | undefined
  let notifyTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Coalesce UI invalidation. Streaming replies produce dozens of transcript
   * and audio events per second; repainting for each one can exceed the host's
   * 250 ms per-callback budget. One repaint per ~50 ms is smooth and cheap.
   * `changed.Fire()` also re-evaluates the composer pill, so no manual
   * Contribution.Refresh is needed.
   */
  function notify() {
    if (notifyTimer !== undefined) return
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined
      if (disposed) return
      changed.Fire()
    }, 50)
  }

  function setPhase(next: Phase, status?: string) {
    phase = next
    statusText = status ?? (next === "live" ? (mode === "manual" ? t.ready : t.listening)
      : next === "error" || next === "idle" ? "" : t[next])
  }

  // ---- RPC --------------------------------------------------------------------------------
  interface RpcError extends Error {
    rpcType?: string
  }

  // Project plugins register RPCs per location. Keep using the original
  // directory and server even when a tab switch triggers cleanup.
  function scopeFor(session: Session): ServerRequestOptions {
    return { server: session.serverId, directory: session.directory }
  }

  async function rpc<T>(method: string, input: Record<string, unknown>, scope = callScope): Promise<T> {
    if (!scope?.directory) throw new Error(t.noSession)
    const res = await Server.RpcAsync("qwenlive", method, input, scope)
    const body: unknown = res.json
    if (res.ok) {
      if (body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "output")) {
        return (body as { output: T }).output
      }
      return body as T
    }
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const message =
      typeof record.message === "string"
        ? record.message
        : typeof record.error === "string"
          ? record.error
          : typeof res.error === "string" && res.error
            ? res.error
            : `Voice request failed (${res.status || "network error"})`
    const failure = new Error(record.type === "rpc.unavailable" ? t.unavailable : message) as RpcError
    if (typeof record.type === "string") failure.rpcType = record.type
    throw failure
  }

  async function refreshKeyStatus() {
    const session = Sessions.Routed()
    if (!session?.directory) return
    try {
      const status = await rpc<StatusResult>("status", {}, scopeFor(session))
      if (disposed || Sessions.Routed()?.id !== session.id) return
      keyChecked = true
      keyReady = Boolean(status.signedIn)
      keySource = typeof status.source === "string" ? status.source : undefined
      notify()
    } catch {
      keyChecked = true
    }
  }

  // ---- heartbeat / reset ------------------------------------------------------------------
  function stopHeartbeat() {
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = undefined
  }

  function startHeartbeat() {
    stopHeartbeat()
    heartbeat = setInterval(() => {
      const id = callID
      if (!id || disposed) return
      void rpc<{ active: boolean }>("alive", { callID: id })
        .then((res) => {
          if (callID === id && res && res.active === false) {
            resetCall()
            setPhase("idle", t.closed)
            notify()
          }
        })
        .catch(() => undefined)
    }, 5_000)
  }

  function cancelCapture() {
    const handle = capture
    capture = undefined
    level = 0
    if (!handle) return
    try {
      handle.Cancel()
    } catch {
      /* already stopped */
    }
  }

  function stopPlayback() {
    playbackGeneration += 1
    audioChunks = []
    playbackQueue = []
    playing = false
    try {
      Audio.Stop()
    } catch {
      /* nothing playing */
    }
  }

  /** Clears every piece of per-call state; the caller sets the next phase and status. */
  function resetCall() {
    attempt++
    if (ctx.options.history === false || (mode !== "manual" && ctx.options.history !== true)) {
      lines = []
      tasks = []
    }
    callID = undefined
    callSessionID = undefined
    callScope = undefined
    connecting = false
    pendingEvents = []
    voiceBusy = false
    activityLabel = undefined
    mainBusy = false
    mainLabel = undefined
    stopHeartbeat()
    if (watchdog !== undefined) clearInterval(watchdog)
    watchdog = undefined
    input?.close()
    input = undefined
    const child = device
    device = undefined
    mode = "manual"
    micReady = false
    suppressAudio = false
    child?.Kill()
    cancelCapture()
    stopPlayback()
  }

  // ---- continuous audio ---------------------------------------------------------------
  function streamFailed() {
    if (!callID || mode === "manual") return
    void stopCall()
    setPhase("error", t.streamError)
    notify()
    Toast.Error(t.title, t.streamError)
  }

  function openDevice(id: string) {
    const child = ctx.GetService("Process").Spawn({
      program: App.Platform === "windows" ? "python.exe" : "python3",
      args: ["-I", "-B", "-u", "-c", AUDIO_HELPER, mode],
      env: { ALIYUN_TOKEN_PLAN_KEY: "", DASHSCOPE_API_KEY: "", QWEN_API_KEY: "" },
      keepStdin: true,
      timeout: 120,
    })
    device = child
    const deadline = Date.now() + 120_000
    remaining = 120
    let lastFrame = Date.now()
    const frames = new MicStream(
      async (audioBase64) => {
        if (device !== child || callID !== id || !Server.IsLocal()) return false
        const result = await rpc<{ sent: boolean }>("appendAudio", { callID: id, audioBase64 })
        return result.sent
      },
      (active) => {
        lastFrame = Date.now()
        if (!micReady || playing !== active) {
          micReady = true
          playing = active
          setPhase(active ? "playing" : voiceBusy ? "thinking" : "live")
          notify()
        }
      },
      streamFailed,
    )
    input = frames
    child.Output.Connect((stream, data) => {
      if (device === child && stream === "stdout") frames.receive(data)
    })
    child.Exited.Connect((exit) => {
      if (child !== device) return
      if (exit.timedOut) void stopCall()
      else streamFailed()
    })
    watchdog = setInterval(() => {
      const now = Date.now()
      if (device !== child) return
      if (now >= deadline || Layout.PanelState("voice") === "closed") return void stopCall()
      if (now - lastFrame > 5000) return streamFailed()
      const seconds = Math.ceil((deadline - now) / 1000)
      if (remaining !== seconds) {
        remaining = seconds
        notify()
      }
    }, 500)
  }

  function writeAudio(value: string) {
    try {
      if (!device?.Write(`${value}\n`)) streamFailed()
    } catch {
      streamFailed()
    }
  }

  // ---- playback ---------------------------------------------------------------------------
  async function pumpPlayback() {
    if (playing || disposed) return
    const next = playbackQueue.shift()
    if (!next) {
      if (phase === "playing") {
        setPhase(voiceBusy ? "thinking" : "live")
        notify()
      }
      return
    }
    const generation = playbackGeneration
    playing = true
    setPhase("playing")
    notify()
    try {
      const wav = await replyToWav(next, SAMPLE_RATE_OUTPUT)
      if (generation !== playbackGeneration || disposed) return
      await Audio.PlayBytesAsync(wav, "audio/wav")
    } catch (error) {
      Console.Warn("Qwen Voice: playback failed", String(error))
    }
    if (generation !== playbackGeneration || disposed) return
    playing = false
    if (playbackQueue.length > 0) {
      void pumpPlayback()
      return
    }
    if (phase === "playing") {
      setPhase(voiceBusy ? "thinking" : "live")
      notify()
    }
  }

  // ---- event handlers ---------------------------------------------------------------------
  function onTranscript(role: Role, text: string, final: boolean, replace: boolean) {
    if (!text) return
    const last = lines[lines.length - 1]
    if (final) {
      if (last && last.role === role && !last.final) {
        last.text = text
        last.final = true
      } else if (last && last.role === role && last.final && last.text === text) {
        // Same completed line delivered twice: ignore.
      } else {
        lines = [...lines, { role, text, final: true }]
      }
    } else if (replace) {
      // Qwen input transcription deltas are partial snapshots of the user's line.
      if (last && last.role === role && !last.final) last.text = text
      else lines = [...lines, { role, text, final: false }]
    } else if (last && last.role === role && !last.final) {
      // Qwen audio transcript deltas are incremental fragments of the assistant's line.
      last.text += text
    } else {
      lines = [...lines, { role, text, final: false }]
    }
    if (lines.length > 100) lines = lines.slice(-100)
    notify()
  }

  function onAudioEvent(data: Record<string, unknown>) {
    if (mode !== "manual") {
      if (data.final === true) suppressAudio = false
      else if (!suppressAudio && typeof data.dataBase64 === "string" && data.dataBase64) writeAudio(data.dataBase64)
      return
    }
    if (data.final === true) {
      const chunks = audioChunks
      audioChunks = []
      if (chunks.length > 0) playbackQueue.push(chunks)
      if (!playing) void pumpPlayback()
      return
    }
    // Plain audio chunks do not change the UI; buffering them needs no repaint.
    if (typeof data.dataBase64 === "string" && data.dataBase64) audioChunks.push(data.dataBase64)
  }

  function onActivityEvent(data: Record<string, unknown>) {
    if (data.scope === "main") {
      mainBusy = Boolean(data.busy)
      mainLabel = typeof data.label === "string" ? data.label : undefined
      notify()
      return
    }
    voiceBusy = Boolean(data.busy)
    activityLabel = typeof data.label === "string" ? data.label : undefined
    if (mode !== "manual") {
      if (!playing) setPhase(voiceBusy ? "thinking" : "live", voiceBusy ? activityLabels[activityLabel ?? "thinking"] : undefined)
      notify()
      return
    }
    if (data.busy) {
      if (activityLabel && (phase === "live" || phase === "playing")) {
        statusText = activityLabels[activityLabel] ?? activityLabel
      }
      if (phase === "thinking") statusText = activityLabels[activityLabel ?? "thinking"] ?? t.thinking
    } else if (phase === "thinking") {
      setPhase(playing || playbackQueue.length > 0 ? "playing" : "live")
    }
    notify()
  }

  function onTaskEvent(data: Record<string, unknown>) {
    if (typeof data.taskID !== "string") return
    const next: TaskView = {
      id: data.taskID,
      text: typeof data.text === "string" ? data.text : "",
      status: typeof data.status === "string" ? data.status : "",
      ...(typeof data.detail === "string" ? { detail: data.detail } : {}),
    }
    const index = tasks.findIndex((task) => task.id === next.id)
    if (index >= 0) tasks = tasks.map((task, i) => (i === index ? next : task))
    else tasks = [...tasks, next].slice(-20)
    notify()
  }

  function onStateEvent(data: Record<string, unknown>) {
    const state = data.state
    const message = typeof data.message === "string" ? data.message : ""
    if (state === "live") {
      if (phase === "connecting" || phase === "idle") {
        setPhase("live")
        keyReady = true
      }
      notify()
      return
    }
    if (state === "closed") {
      resetCall()
      setPhase("idle", t.closed)
      notify()
      return
    }
    if (state === "error") {
      const text = message || t.failed
      resetCall()
      setPhase("error", text)
      notify()
      Toast.Error(t.title, text)
    }
  }

  function applyEvent(type: string, data: Record<string, unknown>) {
    if (type.endsWith(".state")) onStateEvent(data)
    else if (type.endsWith(".interrupt")) {
      if (device) writeAudio("-")
      else stopPlayback()
      suppressAudio = false
      const last = lines[lines.length - 1]
      if (last?.role === "assistant") last.final = true
    }
    else if (type.endsWith(".transcript")) {
      const role = data.role === "assistant" ? "assistant" : "user"
      onTranscript(role, typeof data.text === "string" ? data.text : "", data.final === true, data.replace === true)
    } else if (type.endsWith(".audio")) onAudioEvent(data)
    else if (type.endsWith(".activity")) onActivityEvent(data)
    else if (type.endsWith(".task")) onTaskEvent(data)
  }

  function unwrapPayload(event: unknown): Record<string, unknown> | undefined {
    const source = event as { data?: unknown } | undefined
    let payload = source?.data
    if (payload && typeof payload === "object" && !("callID" in payload)) {
      const nested = (payload as { data?: unknown }).data
      if (nested && typeof nested === "object") payload = nested
    }
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined
  }

  const events = Server.OnEvent("rpc.qwenlive.").Connect((event) => {
    const type = String((event as { type?: string } | undefined)?.type ?? "")
    const data = unwrapPayload(event)
    if (!data) return
    const id = typeof data.callID === "string" ? data.callID : undefined
    if (!id) return
    if (callID === undefined) {
      // Events emitted while the start RPC is still in flight are replayed once the callID is known.
      if (connecting) pendingEvents.push({ type, data })
      return
    }
    if (id !== callID) return
    applyEvent(type, data)
  })

  // ---- actions ----------------------------------------------------------------------------
  async function startCall(sessionID: string, selected: AudioMode = "manual") {
    if (disposed || connecting || callID) return
    const session = Sessions.Routed()
    if (!session?.directory || session.id !== sessionID) {
      Toast.Error(t.title, t.noSession)
      return
    }
    const scope = scopeFor(session)
    const handsFree = selected !== "manual"
    if (handsFree && (!offerStream || !Server.IsLocal())) {
      Toast.Error(t.title, t.localOnly)
      return
    }
    const token = ++attempt
    mode = selected
    callSessionID = sessionID
    callScope = scope
    connecting = true
    pendingEvents = []
    lines = []
    tasks = []
    audioChunks = []
    playbackQueue = []
    playing = false
    voiceBusy = false
    mainBusy = false
    setPhase("connecting")
    notify()

    try {
      const result = await rpc<StartResult>("start", { sessionID, handsFree })
      if (disposed || token !== attempt || !connecting) {
        // The window went away while the session was being set up: do not leave an orphan call.
        void rpc("stop", { callID: result.callID }, scope).catch(() => undefined)
        return
      }
      connecting = false
      callID = result.callID
      if (handsFree && (result.handsFree !== true || Sessions.Routed()?.id !== sessionID || !Server.IsLocal())) {
        return streamFailed()
      }
      model = result.model
      voice = result.voice
      lines = (result.previous ?? []).map((line) => ({ role: line.role, text: line.text, final: true }))
      setPhase("live", handsFree ? t.connecting : undefined)
      keyReady = true
      if (handsFree) openDevice(result.callID)
      startHeartbeat()
      // Replay events that arrived before the RPC returned (greeting state, activity, early audio).
      const queued = pendingEvents.splice(0)
      for (const buffered of queued) {
        if (buffered.data.callID === callID) applyEvent(buffered.type, buffered.data)
      }
      if (result.notices?.length) {
        statusText = `${statusText} ${result.notices.join(" ")}`.trim()
      }
      notify()
    } catch (error) {
      if (token !== attempt || disposed) return
      if (callID && handsFree) return streamFailed()
      connecting = false
      pendingEvents = []
      const failure = error as RpcError
      const text = failure.message || t.failed
      if (failure.rpcType === "not_configured") {
        keyReady = false
        keyChecked = true
      }
      resetCall()
      setPhase("error", text)
      notify()
      Toast.Error(t.title, text)
    }
  }

  async function stopCall() {
    const id = callID
    const scope = callScope
    resetCall()
    if (!disposed) {
      setPhase("idle", t.closed)
      notify()
    }
    if (id) await rpc("stop", { callID: id }, scope).catch(() => undefined)
  }

  async function toggleCall(sessionID: string) {
    if (callID && callSessionID === sessionID) return stopCall()
    if (callID || connecting) await stopCall()
    // Opening the picker must never enable a continuous microphone.
    if (offerStream) return
    return startCall(sessionID)
  }

  async function toggleTalk() {
    if (!callID || mode !== "manual") return
    const id = callID
    if (capture) return finishTurn()
    if (phase === "connecting" || phase === "thinking" || voiceBusy) return
    stopPlayback()
    audioChunks = []
    try {
      const handle = await Audio.StartCaptureAsync({
        format: "pcm16",
        sampleRate: SAMPLE_RATE_INPUT,
        channels: 1,
        maxSeconds: 180,
      })
      if (id !== callID || capture) {
        handle?.Cancel()
        return
      }
      if (!handle) {
        setPhase("live", t.mic)
        notify()
        return
      }
      capture = handle
      level = 0
      handle.Level.Connect((value) => {
        level = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
        notify()
      })
      setPhase("recording")
      notify()
    } catch (error) {
      if (id !== callID) return
      const message = error instanceof Error ? error.message : String(error)
      setPhase("live", `${t.mic} (${message})`)
      notify()
    }
  }

  async function finishTurn() {
    const handle = capture
    capture = undefined
    level = 0
    if (!handle || !callID) return
    const id = callID
    phase = "thinking"
    voiceBusy = true
    statusText = t.sending
    notify()
    try {
      const bytes = await handle.StopAsync()
      if (disposed || callID !== id) return
      if (!bytes || bytes.length < MIN_TURN_BYTES) {
        phase = "live"
        voiceBusy = false
        statusText = t.empty
        notify()
        return
      }
      const audioBase64 = await bytesToBase64(bytes)
      if (disposed || callID !== id) return
      const res = await rpc<{ sent: boolean }>("pushTurn", { callID: id, audioBase64 })
      if (disposed || callID !== id) return
      if (!res?.sent) {
        phase = "live"
        voiceBusy = false
        statusText = t.busy
        notify()
        return
      }
      statusText = t.thinking
      notify()
    } catch (error) {
      if (callID !== id) return
      phase = "live"
      voiceBusy = false
      statusText = error instanceof Error ? error.message : String(error)
      notify()
    }
  }

  function stopSpeaking() {
    if (device) {
      suppressAudio = voiceBusy
      writeAudio("-")
      return
    }
    stopPlayback()
    if (!callID) return
    setPhase(voiceBusy ? "thinking" : "live")
    notify()
  }

  Sessions.RoutedChanged.Connect((session) => {
    if (mode !== "manual" && callSessionID !== session?.id) void stopCall()
    keyChecked = false
    if (session) void refreshKeyStatus()
  })
  App.VisibilityChanged.Connect((visible) => {
    if (!visible && mode !== "manual") void stopCall()
  })
  Server.Connected.Connect((connected) => {
    if (!connected && mode !== "manual") void stopCall()
  })

  // ---- contributions ----------------------------------------------------------------------
  ctx.AddComposerPill({
    id: "voice",
    show(props) {
      const mine = callID !== undefined && callSessionID === props.sessionId
      if (!mine) {
        return {
          label: `🎙 ${t.title}`,
          title: offerStream ? t.choose : t.open,
        }
      }
      const label = `🎙 Qwen: ${t.phase[phase]}`
      return { label, title: t.active }
    },
    run(props) {
      Layout.OpenPanel("voice")
      if (callID && callSessionID === props.sessionId) return
      void toggleCall(props.sessionId)
    },
  })

  ctx.AddCommand({
    id: "call",
    title: t.command,
    description: t.description,
    keywords: "voice voz chamada qwen falar microfone audio call голос разговор микрофон",
    slash: { name: "voice" },
    requiresSession: true,
    run: async () => {
      const session = Sessions.Routed()
      if (!session) return false
      Layout.OpenPanel("voice")
      await toggleCall(session.id)
      return
    },
  })

  ctx.AddPanel({
    id: "voice",
    title: t.panel,
    description: t.description,
    onClose: (props) => {
      if (mode !== "manual" && callSessionID === props.sessionId) void stopCall()
    },
    render: (view, props) => {
      const version = `${props.sessionId}:${changed.Version()}`
      return view.Memo("voice-panel", version, () => {
        const live = callID !== undefined && callSessionID === props.sessionId
        const canTalk = live && (phase === "live" || phase === "playing" || phase === "recording") && !voiceBusy && !connecting
        const children: UiNode[] = []

        children.push(
          ui.row({ key: "header", w: "full", align: "center", gap: 8 }, [
            ui.text(`🎙 ${live ? `${t.active} · ${t.phase[phase]}` : connecting ? t.connecting : t.title}`, {
              weight: "semibold",
              grow: 1,
            }),
            live || connecting
              ? ui.button({
                  key: "end",
                  text: t.end,
                  variant: "danger",
                  size: "small",
                  onPress: view.Handler(() => {
                    void stopCall()
                  }),
                })
              : null,
          ]),
        )

        children.push(
          ui.text(statusText || (live ? t.ready : offerStream ? t.choose : t.instructions), {
            key: "status",
            size: 12,
            color: phase === "error" ? ("status-danger" as const) : ("text-weak" as const),
          }),
        )

        if (keyChecked && !keyReady && !live) {
          children.push(
            ui.col({ key: "key-warning", w: "full", gap: 4, pad: 8, fill: "surface-1" }, [
              ui.text(t.noKey, { weight: "semibold", size: 12 }),
              ui.text(
                ctx.options.tokenPlanOnly ? t.planKey : t.key,
                { size: 12, color: "text-weak" },
              ),
              ui.button({
                key: "retry-key",
                text: t.retry,
                size: "small",
                onPress: view.Handler(() => {
                  void refreshKeyStatus()
                }),
              }),
            ]),
          )
        }

        const controls: UiNode[] = []
        if (!live) {
          if (offerStream) {
            children.push(
              ui.text(t.notice, { key: "notice", size: 12 }),
              ui.text(t.modes, { key: "modes", size: 12, color: "text-weak" }),
              ui.text(t.permission, { key: "permission", size: 12, color: "text-weak" }),
            )
            for (const selected of ["headphones", "speakers"] as const) {
              controls.push(ui.button({
                key: selected,
                text: t[selected],
                variant: selected === "headphones" ? "primary" : "neutral",
                disabled: connecting || disposed,
                onPress: view.Handler(() => { void startCall(props.sessionId, selected) }),
              }))
            }
          }
          controls.push(
            ui.button({
              key: "start",
              text: offerStream ? t.manual : t.start,
              variant: offerStream ? "neutral" : "primary",
              disabled: connecting || disposed,
              onPress: view.Handler(() => {
                void startCall(props.sessionId)
              }),
            }),
          )
        } else if (mode === "manual") {
          controls.push(
            ui.button({
              key: "talk",
              text: phase === "recording" ? t.submit : t.talk,
              variant: phase === "recording" ? "primary" : "neutral",
              disabled: phase === "recording" ? false : !canTalk,
              onPress: view.Handler(() => {
                void toggleTalk()
              }),
            }),
          )
        } else {
          const mic = !micReady ? t.connecting : mode === "speakers" && playing ? t.micMuted : t.micOn
          children.push(ui.text(`${mic} · ${t[mode]} · ${remaining} s`, { key: "mic", size: 12, weight: "semibold" }))
        }
        if (live && phase === "playing") {
          controls.push(
            ui.button({
              key: "stop-audio",
              text: t.silence,
              onPress: view.Handler(() => {
                stopSpeaking()
              }),
            }),
          )
        }
        if (controls.length > 0) children.push(ui.row({ key: "controls", w: "full", gap: 8, wrap: true }, controls))

        if (live && phase === "recording") {
          children.push(ui.progressBar({ key: "vu", value: Math.round(level * 100), max: 100, tone: "success", h: 6 }))
        }

        if (live) {
          const info: UiNode[] = []
          const lastTask = tasks[tasks.length - 1]
          if (model) info.push(ui.text(`${model}${voice ? ` · ${voice}` : ""}`, { key: "model", size: 11, color: "text-weak" }))
          info.push(
            ui.text(
              mainBusy
                ? `${t.working}${mainLabel ? ` — ${t.activity(mainLabel)}` : ""}`
                : lastTask
                  ? `${t.last}: ${t.activity(lastTask.status)} — ${lastTask.text.slice(0, 80)}`
                  : t.idle,
              { key: "session-state", size: 11, color: "text-weak" },
            ),
          )
          children.push(ui.col({ key: "info", w: "full", gap: 2 }, info))
        }

        children.push(
          ui.col(
            { key: "transcript", w: "full", grow: 1, gap: 6, scrollY: true, stickBottom: true, py: 4 },
            lines.length > 0
              ? lines.slice(-60).map((line, index) =>
                  ui.text(`${line.role === "user" ? t.user : "Qwen"}: ${line.text}`, {
                    key: `line-${index}-${line.role}`,
                    size: 12,
                    selectable: true,
                    ...(line.role === "assistant" ? { color: "text-weak" as const } : {}),
                  }),
                )
              : [
                  ui.text(live ? t.speak : t.transcript, {
                    key: "empty",
                    size: 12,
                    color: "text-weak",
                  }),
                ],
          ),
        )

        if (live && !voiceBusy && phase === "live") {
          children.push(
            ui.text(mode === "manual" ? t.hint : t.permission, {
              key: "hint",
              size: 11,
              color: "text-weak",
            }),
          )
        }

        return ui.col({ key: "root", w: "full", h: "full", gap: 10, pad: 12 }, children)
      })
    },
  })

  ctx.Disposing.Connect(() => {
    disposed = true
    events.Disconnect()
    if (notifyTimer !== undefined) {
      clearTimeout(notifyTimer)
      notifyTimer = undefined
    }
    void stopCall()
  })

  // Check the current project's key configuration (panel hint only).
  void refreshKeyStatus()
})
