import type { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

/** Type-only stand-in for Rpc.define, so the GUI bundle does not pull in the schema runtime. */
function define<const D extends Rpc.PortableDefinition>(definition: D): D {
  return definition
}

/** Voices documented for qwen-audio-3.0-realtime-plus. */
export const VOICES = ["longanqian", "longanlingxin", "longanlingxi", "longanxiaoxin", "longanlufeng"] as const
export type Voice = (typeof VOICES)[number]

export const Role = z.enum(["user", "assistant"])

export const CallState = z.enum(["connecting", "live", "closed", "error"])
export type CallState = z.infer<typeof CallState>

export const TaskStatus = z.enum(["queued", "running", "done", "failed", "cancelled"])
export type TaskStatus = z.infer<typeof TaskStatus>

/**
 * Contract between the OpenCode Desktop GUI part (microphone, playback, UI)
 * and the server part (Alibaba credentials, Qwen Realtime session, OpenCode
 * coding-session bridge).
 */
export const QwenLive = define({
  id: "qwenlive",
  methods: {
    /** Start a voice call bound to a coding session. Resolves once the realtime session is ready. */
    start: {
      input: z.object({
        sessionID: z.string(),
        /** Continuous input requires explicit opt-in from both the server and the window. */
        handsFree: z.boolean().optional(),
        /** Start a new voice conversation instead of continuing the session's remembered turns. */
        fresh: z.boolean().optional(),
      }),
      output: z.object({
        callID: z.string(),
        handsFree: z.boolean(),
        model: z.string(),
        voice: z.string(),
        /** 1 for the first call in this coding session (continuing calls keep their turns). */
        call: z.number(),
        /** The last finished lines of earlier calls, for context in the UI. */
        previous: z.array(z.object({ role: Role, text: z.string() })),
        /** Non-fatal setup notes, e.g. a custom prompt file that could not be read. */
        notices: z.array(z.string()).optional(),
      }),
      errors: {
        not_configured: z.object({ reason: z.string() }),
        busy: z.object({ callID: z.string() }),
        rejected: z.object({ status: z.number(), message: z.string().optional() }),
      },
    },
    /** End a call. */
    stop: {
      input: z.object({ callID: z.string() }),
      output: z.object({ stopped: z.boolean() }),
    },
    /** Whether a usable Alibaba key is configured and which call is active, if any. */
    status: {
      input: z.object({}),
      output: z.object({
        signedIn: z.boolean(),
        handsFree: z.boolean(),
        /** Where the key came from: option, env, file, keychain or hapi. Never the key itself. */
        source: z.string().optional(),
        host: z.string().optional(),
        model: z.string().optional(),
        voice: z.string().optional(),
        callID: z.string().optional(),
        sessionID: z.string().optional(),
      }),
    },
    /** Heartbeat from the window that owns the call; calls whose window goes quiet are ended. */
    alive: {
      input: z.object({ callID: z.string() }),
      output: z.object({ active: z.boolean() }),
    },
    /** Type a message straight to the voice model (treated like something the user said). */
    say: {
      input: z.object({ callID: z.string(), text: z.string() }),
      output: z.object({ sent: z.boolean() }),
    },
    /** One short PCM16 frame. Qwen detects the end of a hands-free turn. */
    appendAudio: {
      input: z.object({ callID: z.string(), audioBase64: z.string().min(4).max(8_192) }),
      output: z.object({ sent: z.boolean() }),
    },
    /**
     * One push-to-talk turn: base64 PCM16 mono 16 kHz captured by the GUI. The
     * server appends it to the realtime session, commits and asks the model to
     * respond. Returns sent=false when the audio is empty or a response is
     * still in flight.
     */
    pushTurn: {
      input: z.object({ callID: z.string(), audioBase64: z.string() }),
      output: z.object({ sent: z.boolean() }),
    },
  },
  events: {
    /** Drop unplayed audio from the previous response immediately. */
    interrupt: {
      schema: z.object({ callID: z.string() }),
    },
    state: {
      schema: z.object({
        callID: z.string(),
        state: CallState,
        message: z.string().optional(),
      }),
    },
    /**
     * A user or assistant line. `final` lines are complete. Non-final lines
     * are partial: with `replace` the text is a snapshot that replaces the
     * in-progress line (Qwen input transcription); otherwise it is a delta to
     * append (Qwen audio transcript).
     */
    transcript: {
      schema: z.object({
        callID: z.string(),
        role: Role,
        text: z.string(),
        final: z.boolean(),
        replace: z.boolean().optional(),
      }),
    },
    task: {
      schema: z.object({
        callID: z.string(),
        taskID: z.string(),
        text: z.string(),
        status: TaskStatus,
        detail: z.string().optional(),
      }),
    },
    activity: {
      schema: z.object({
        callID: z.string(),
        scope: z.enum(["voice", "main"]),
        busy: z.boolean(),
        label: z.string().optional(),
      }),
    },
    /** One chunk of model audio (base64 PCM16 mono 24 kHz). Empty data with final=true ends the reply. */
    audio: {
      schema: z.object({
        callID: z.string(),
        dataBase64: z.string(),
        final: z.boolean(),
      }),
    },
  },
})
