/**
 * Qwen-Audio-Realtime wire client (Alibaba Cloud Model Studio).
 *
 * One WebSocket carries control and audio:
 * - client → server: input_audio_buffer.append (base64 PCM16 16 kHz mono),
 *   commit, response.create, conversation.item.create (text, function_call_output)
 * - server → client: response.audio.delta (base64 PCM16 24 kHz mono),
 *   response.audio_transcript.*, response.function_call_arguments.done,
 *   conversation.item.input_audio_transcription.*, response.done, error
 *
 * Defaults target the Token Plan endpoint (`sk-sp-…` keys):
 *   wss://token-plan.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime
 *   ?model=qwen-audio-3.0-realtime-plus   voice=longanqian
 * A regular DashScope key works with `host: "dashscope-intl.aliyuncs.com"`.
 *
 * Protocol notes (validated against the live API — see docs in README):
 * - Wait for `session.created`, send the hub-owned `session.update`, wait for
 *   `session.updated` before declaring the session ready.
 * - `turn_detection: null` selects push-to-talk: append audio frames, commit,
 *   then `response.create` (the response cannot be created without a user
 *   message).
 * - In hands-free mode, keep appending short frames during playback. Qwen
 *   commits speech, starts responses and cancels interrupted ones itself.
 * - Tools use the nested chat shape `{type:"function", function:{…}}`.
 * - `conversation.item.create` with role `system` does not count as a user
 *   message: `response.create` is rejected ("conversation has no messages or
 *   no user message"). Direct speech is therefore injected as a `user`
 *   message with an explicit "[System instruction — not the user speaking]"
 *   prefix, which the model follows and does not treat as a user request.
 * - One response can contain several function calls. Tool outputs must be
 *   returned after `response.done`, then a single `response.create` starts the
 *   follow-up round (sending one per call triggers "Cannot create response
 *   while another response is in progress").
 * - Input transcription deltas are partial snapshots: `text` is confirmed,
 *   `stash` is provisional. The UI replaces the in-progress user line instead
 *   of appending deltas.
 */

export const QWEN_HOST_DEFAULT = "token-plan.ap-southeast-1.maas.aliyuncs.com"
export const QWEN_MODEL_DEFAULT = "qwen-audio-3.0-realtime-plus"
export const QWEN_VOICE_DEFAULT = "longanqian"
export const QWEN_INPUT_SAMPLE_RATE = 16_000
export const QWEN_OUTPUT_SAMPLE_RATE = 24_000
export const QWEN_HANDSHAKE_TIMEOUT_MS = 15_000

/** Voice ids documented for qwen-audio-3.0-realtime-plus on the Token Plan endpoint. */
export const QWEN_VOICES = ["longanqian", "longanlingxin", "longanlingxi", "longanxiaoxin", "longanlufeng"] as const

export interface JsonSchema {
  readonly [key: string]: unknown
}

export interface FunctionToolDefinition {
  type: "function"
  function: {
    name: string
    description: string
    parameters: JsonSchema
  }
}

export interface QwenToolCall {
  callID: string
  name: string
  args: Record<string, unknown>
  rawArguments: string
}

const EMPTY_PARAMETERS = { type: "object", properties: {}, additionalProperties: false }

/**
 * Tools offered to the voice model. The model talks to the coding session only
 * through these; the bridge in the server part executes them against OpenCode.
 */
export const VOICE_TOOLS: FunctionToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "message_coding_agent",
      description:
        "Send a task or message to the user's OpenCode coding session (the session the call was started from). Use this for every request, question, instruction, correction or follow-up about the project, the code or the work in progress. Write a clear, self-contained brief with the user's goal, relevant specifics and constraints; never a verbatim transcript. Send each request once, give a very brief acknowledgement and wait — the outcome is announced to you in this conversation when the work finishes. Never invent answers or progress.",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "A clear, self-contained brief of what the user wants." },
          delivery: {
            type: "string",
            enum: ["queue", "steer"],
            description: "queue (default): run after current work. steer: redirect the work already running now.",
          },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_coding_session",
      description:
        "Check what the coding session is doing right now: idle or working, the current activity, queued tasks and its last reply. Use when the user asks how it is going or whether it is done.",
      parameters: EMPTY_PARAMETERS,
    },
  },
  {
    type: "function",
    function: {
      name: "read_coding_session",
      description:
        "Read the coding session's recent conversation, including which tools it used. Use when the user asks what the agent said or did, and the outcome announcement was not enough.",
      parameters: {
        type: "object",
        properties: {
          turns: { type: "number", description: "How many recent turns to read (default 8, at most 30)." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "stop_coding_work",
      description:
        "Stop the coding session's current work now. Use when the user clearly asks to stop, cancel or abort what the agent is doing.",
      parameters: EMPTY_PARAMETERS,
    },
  },
  {
    type: "function",
    function: {
      name: "list_permission_requests",
      description: "List permission requests the coding session is currently waiting on. Use when the user asks what is blocked or pending.",
      parameters: EMPTY_PARAMETERS,
    },
  },
  {
    type: "function",
    function: {
      name: "process_permission_request",
      description:
        "Answer a pending permission request in the coding session after the user decides out loud (once, always or reject). Use the requestID from the permission announcement in this conversation.",
      parameters: {
        type: "object",
        properties: {
          requestID: { type: "string", description: "The request id from the permission announcement." },
          decision: {
            type: "string",
            enum: ["once", "always", "reject"],
            description: "once: allow this time. always: allow and remember. reject: deny.",
          },
          message: { type: "string", description: "Optional note, e.g. why it was rejected." },
        },
        required: ["requestID", "decision"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "end_call",
      description: "Hang up the voice call. Use only when the user clearly asks to end, stop or hang up the call, or says goodbye to finish.",
      parameters: EMPTY_PARAMETERS,
    },
  },
]

/** Events produced by {@link parseQwenEvent}. `ready` and `started` are consumed by the handshake. */
export type QwenEvent =
  | { kind: "ready" }
  | { kind: "started" }
  | { kind: "speechStarted" }
  | { kind: "speechStopped"; invalid: boolean }
  | { kind: "responseCreated"; id?: string }
  | { kind: "transcript"; role: "user" | "assistant"; text: string; final: boolean; replace?: boolean }
  | { kind: "functionCall"; callID: string; name: string; args: Record<string, unknown>; rawArguments: string }
  | { kind: "audio"; dataBase64: string }
  | { kind: "responseDone"; status: string; cancelled: boolean; turnDetected?: true }
  | { kind: "closed"; reason?: string }
  | { kind: "error"; message: string; fatal: boolean; code?: string }

/** Events the client forwards after the handshake. Audio deltas are delivered through `onAudio`. */
export type QwenRuntimeEvent = Exclude<QwenEvent, { kind: "ready" } | { kind: "started" } | { kind: "audio" }>

export class QwenError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = "QwenError"
  }
}

type Json = Record<string, unknown>

function record(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/**
 * Maps one upstream JSON frame to an internal event. Pure and side-effect free
 * so it can be tested against recorded payloads.
 */
export function parseQwenEvent(payload: string): QwenEvent | undefined {
  const frame = decode(payload)
  return frame && parseFrame(frame)
}

function decode(payload: string): Json | undefined {
  try {
    return record(JSON.parse(payload))
  } catch {
    return undefined
  }
}

function parseFrame(event: Json): QwenEvent | undefined {
  const type = event.type
  switch (type) {
    case "session.created":
      return { kind: "ready" }
    case "session.updated":
      return { kind: "started" }
    case "input_audio_buffer.speech_started":
      return { kind: "speechStarted" }
    case "input_audio_buffer.speech_stopped":
      return { kind: "speechStopped", invalid: event.reason === "turn_invalid" }
    case "response.created":
      return { kind: "responseCreated", id: str(record(event.response)?.id) }
    case "conversation.item.input_audio_transcription.delta": {
      // Partial snapshot: confirmed `text` plus provisional `stash`. Replace, never append.
      const text = `${str(event.text) ?? ""}${str(event.stash) ?? ""}`.trim()
      return text ? { kind: "transcript", role: "user", text, final: false, replace: true } : undefined
    }
    case "conversation.item.input_audio_transcription.completed": {
      const transcript = str(event.transcript)?.trim()
      return transcript ? { kind: "transcript", role: "user", text: transcript, final: true, replace: true } : undefined
    }
    case "conversation.item.input_audio_transcription.failed": {
      const error = record(event.error)
      const message = str(error?.message) ?? "Transcription failed"
      return { kind: "error", message: `Transcription failed: ${message}`, fatal: false, code: str(error?.code) }
    }
    case "response.audio_transcript.delta": {
      const delta = str(event.delta)
      return delta ? { kind: "transcript", role: "assistant", text: delta, final: false } : undefined
    }
    case "response.audio_transcript.done": {
      const transcript = str(event.transcript)?.trim()
      return transcript ? { kind: "transcript", role: "assistant", text: transcript, final: true } : undefined
    }
    case "response.function_call_arguments.done": {
      const callID = str(event.call_id)
      const name = str(event.name)
      if (!callID || !name) return undefined
      const rawArguments = str(event.arguments) ?? ""
      let args: Record<string, unknown> = {}
      try {
        args = record(JSON.parse(rawArguments)) ?? {}
      } catch {
        args = {}
      }
      return { kind: "functionCall", callID, name, args, rawArguments }
    }
    case "response.audio.delta": {
      const delta = str(event.delta)
      return delta ? { kind: "audio", dataBase64: delta } : undefined
    }
    case "response.done": {
      const response = record(event.response)
      const status = str(response?.status) ?? "completed"
      if (status === "cancelled" && record(response?.status_details)?.reason === "turn_detected") {
        return { kind: "responseDone", status, cancelled: true, turnDetected: true }
      }
      return { kind: "responseDone", status, cancelled: status === "cancelled" }
    }
    case "error": {
      const error = record(event.error)
      const message = str(error?.message) ?? str(event.message) ?? "Qwen Realtime error"
      const code = str(error?.code) ?? str(event.code)
      const errorType = str(error?.type)
      const lower = `${code ?? ""}`.toLowerCase()
      const fatal =
        errorType === "server_error" ||
        lower.includes("invalid_api_key") ||
        lower.includes("invalidapikey") ||
        lower.includes("authentication") ||
        lower.includes("unauthorized")
      return { kind: "error", message, fatal, ...(code ? { code } : {}) }
    }
    default:
      return undefined
  }
}

export interface SessionSettings {
  handsFree?: boolean
  voicePermissions?: boolean
  history?: boolean
}

export function canUseTool(name: string, settings: SessionSettings) {
  if (name === "process_permission_request") return !settings.handsFree && settings.voicePermissions !== false
  if (name === "read_coding_session") return settings.history !== false
  return true
}

/** The session.update the server part sends once, right after `session.created`. */
export function buildSessionUpdate(input: SessionSettings & { instructions: string; voice: string }): Json {
  return {
    type: "session.update",
    session: {
      modalities: ["text", "audio"],
      voice: input.voice,
      input_audio_format: "pcm",
      output_audio_format: "pcm",
      instructions: input.instructions,
      temperature: 0.7,
      turn_detection: input.handsFree ? { type: "smart_turn_v2" } : null,
      tools: VOICE_TOOLS.filter((tool) => canUseTool(tool.function.name, input)),
    },
  }
}

/** Prefix that marks a user-role conversation item as a system instruction, not user speech. */
export const INSTRUCTION_PREFIX = "[System instruction — not the user speaking] "
/** Prefix that marks a typed chat message injected into the voice session. */
export const TYPED_MESSAGE_PREFIX = "[The user typed this in the app instead of speaking] "

/** Base64 size per `input_audio_buffer.append` frame (24 000 raw bytes = 0.75 s of 16 kHz PCM16). */
export const AUDIO_APPEND_CHUNK_CHARS = 32_000

export interface QwenHandlers {
  /** Final or partial transcripts, tool calls, response end and errors. */
  onEvent: (event: QwenRuntimeEvent) => void
  /** One chunk of model audio (base64 PCM16, 24 kHz mono). */
  onAudio: (dataBase64: string) => void
}

export interface ConnectOptions extends SessionSettings {
  apiKey: string
  host?: string
  model?: string
  voice?: string
  instructions: string
  handlers: QwenHandlers
  signal?: AbortSignal
  timeoutMs?: number
}

/**
 * One Qwen-Audio-Realtime session. `connect()` resolves only after the
 * WebSocket is open and the hub-owned `session.update` was acknowledged with
 * `session.updated`, so callers can treat a resolved client as ready to talk.
 */
export class QwenRealtime {
  private socket: WebSocket | undefined
  private closed = false
  private ready = false
  private started = false
  private instructions: string
  private responseID?: string
  private acceptingResponse = false

  private constructor(
    private readonly apiKey: string,
    readonly host: string,
    readonly model: string,
    readonly voice: string,
    instructions: string,
    private readonly handlers: QwenHandlers,
    private readonly settings: SessionSettings,
  ) {
    this.instructions = instructions
  }

  static async connect(options: ConnectOptions): Promise<QwenRealtime> {
    const client = new QwenRealtime(
      options.apiKey.trim(),
      options.host?.trim() || QWEN_HOST_DEFAULT,
      options.model?.trim() || QWEN_MODEL_DEFAULT,
      options.voice?.trim() || QWEN_VOICE_DEFAULT,
      options.instructions,
      options.handlers,
      { handsFree: options.handsFree, voicePermissions: options.voicePermissions, history: options.history },
    )
    await client.handshake(options.timeoutMs ?? QWEN_HANDSHAKE_TIMEOUT_MS, options.signal)
    return client
  }

  /** Opens the socket and waits for `session.created` → `session.update` → `session.updated`. */
  private handshake(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const url = `wss://${this.host}/api-ws/v1/realtime?model=${encodeURIComponent(this.model)}`
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const settle = (error?: QwenError) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        if (error) {
          this.closed = true
          try {
            this.socket?.close()
          } catch {
            /* already closed */
          }
          reject(error)
        } else {
          resolve()
        }
      }
      const onAbort = () => settle(new QwenError("Call cancelled during setup"))
      if (signal?.aborted) return settle(new QwenError("Call cancelled during setup"))
      signal?.addEventListener("abort", onAbort, { once: true })
      timer = setTimeout(
        () => settle(new QwenError(`Qwen Realtime did not become ready within ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs,
      )

      // Bun's WebSocket accepts custom handshake headers (same pattern as opencode-gpt-live).
      const socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      } as unknown as string[])
      this.socket = socket

      socket.addEventListener("message", (message) => {
        if (this.closed || typeof message.data !== "string") return
        const frame = decode(message.data)
        if (!frame) return
        const event = parseFrame(frame)
        if (!event) return
        if (!this.started) {
          // Handshake phase: session.created → session.update → session.updated.
          if (event.kind === "ready") {
            if (this.ready) return
            this.ready = true
            this.send(buildSessionUpdate({ ...this.settings, instructions: this.instructions, voice: this.voice }))
            return
          }
          if (event.kind === "started") {
            this.started = true
            settle()
            return
          }
          if (event.kind === "error") return settle(new QwenError(event.message))
          if (event.kind === "closed") return settle(new QwenError(event.reason ?? "Qwen Realtime closed during setup"))
          return
        }
        // Runtime phase. session.updated acks (e.g. from instruction updates) are expected and ignored.
        if (event.kind === "ready" || event.kind === "started") return
        if (this.settings.handsFree) {
          // A cancelled response can still deliver a tail, including a tool call
          // or response.done, after the next user turn has started.
          if (event.kind === "speechStarted") this.acceptingResponse = false
          if (event.kind === "responseCreated") {
            this.acceptingResponse = true
            this.responseID = event.id
          } else if (String(frame.type).startsWith("response.")) {
            const id = str(frame.response_id) ?? str(record(frame.response)?.id)
            if (!this.acceptingResponse || (id && this.responseID && id !== this.responseID)) return
            if (event.kind === "responseDone") this.acceptingResponse = false
          }
        }
        if (event.kind === "audio") {
          this.handlers.onAudio(event.dataBase64)
          return
        }
        this.handlers.onEvent(event)
      })
      socket.addEventListener("error", () => {
        if (!this.started) {
          settle(new QwenError("Qwen Realtime handshake failed — check the API key, host and model"))
        }
      })
      socket.addEventListener("close", (event) => {
        if (!this.started) {
          const detail = event.reason ? `: ${event.reason}` : ""
          settle(new QwenError(`Qwen Realtime closed during setup (${event.code || 1006})${detail}`))
          return
        }
        if (this.closed) return
        this.closed = true
        this.handlers.onEvent({ kind: "closed", reason: event.reason || `closed (${event.code})` })
      })
    })
  }

  private send(message: Json) {
    if (this.closed) return
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  /** Append one base64 PCM16 (16 kHz mono) frame of user audio. */
  appendAudio(dataBase64: string) {
    if (dataBase64) this.send({ type: "input_audio_buffer.append", audio: dataBase64 })
  }

  /** Finish a push-to-talk turn and ask the model to respond. */
  commitAndRespond() {
    this.send({ type: "input_audio_buffer.commit" })
    this.createResponse()
  }

  /** Start a response round with the current session configuration. */
  createResponse() {
    this.send({ type: "response.create", response: { modalities: ["text", "audio"] } })
  }

  /**
   * Make the model speak now. Injected as a user-role item with an explicit
   * system-instruction prefix — the only form Qwen-Audio-Realtime accepts for a
   * response that is not preceded by user audio or text.
   */
  instruct(instruction: string) {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${INSTRUCTION_PREFIX}${instruction}` }],
      },
    })
    this.createResponse()
  }

  /** Deliver a message the user typed in the app instead of speaking. */
  say(text: string) {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${TYPED_MESSAGE_PREFIX}${text}` }],
      },
    })
    this.createResponse()
  }

  /** Return a tool result. The caller sends one `createResponse()` after all outputs of the round. */
  functionOutput(callID: string, output: string) {
    this.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callID, output },
    })
  }

  /** Silent context update: replaces instructions without triggering speech. */
  updateInstructions(instructions: string) {
    this.instructions = instructions
    this.send({ type: "session.update", session: { instructions } })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.socket?.close(1000, "call ended")
    } catch {
      /* already closed */
    }
    this.socket = undefined
  }
}
