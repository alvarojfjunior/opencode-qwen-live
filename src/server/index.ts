import { Plugin } from "@opencode/plugin"

import { QwenLive } from "../shared/rpc"
import { Bridge } from "./bridge"
import { background, historyFrom, type HistoryEntry } from "./context"
import { resolveCredential } from "./credentials"
import { CallLog } from "./log"
import { loadPrompt } from "./prompt"
import {
  AUDIO_APPEND_CHUNK_CHARS,
  QwenError,
  QwenRealtime,
  QWEN_HOST_DEFAULT,
  QWEN_MODEL_DEFAULT,
  QWEN_VOICE_DEFAULT,
  type QwenRuntimeEvent,
  type QwenToolCall,
} from "./qwen"

export interface Options {
  /** Alibaba API key. Prefer the key file, Keychain or DASHSCOPE_API_KEY env var. */
  apiKey?: string
  /** Key file (single line). Default: ~/.config/opencode/qwen-live.key. */
  apiKeyFile?: string
  /** macOS Keychain service name. `false` disables Keychain lookup. */
  keychainService?: string | false
  /** Also read the key the HAPI hub saved in ~/.hapi/settings.json. Default true. */
  legacyHapiSettings?: boolean
  /** Realtime WebSocket host. Default: token-plan.ap-southeast-1.maas.aliyuncs.com. */
  host?: string
  /** Realtime model. Default: qwen-audio-3.0-realtime-plus. */
  model?: string
  /** Realtime voice. Default: longanqian (qwen-audio-3.0-realtime-plus voices: longan*). */
  voice?: string
  /** Appended to the built-in voice-agent prompt. */
  instructions?: string
  /** Replace the built-in prompt with a Markdown file or a folder of sections. */
  prompt?: string
  /** Keep a local JSONL log of each call (default true). */
  log?: boolean
}

interface ActiveCall {
  callID: string
  sessionID: string
  seenAt: number
  ended: boolean
  end(reason?: string): void
  /** Queue a typed user message; false when the voice layer is busy. */
  say(text: string): boolean
  /** Append a push-to-talk turn and ask the model to respond; false when empty or busy. */
  pushTurn(audioBase64: string): Promise<boolean>
}

type SpeechTask = { kind: "instruct"; text: string; label: string } | { kind: "say"; text: string; label: string }

/** A call whose window has not checked in for this long is treated as abandoned. */
const ORPHAN_AFTER = 30_000
/** Finished turns remembered per coding session for the next call's context. */
const TURNS_KEPT = 30
const NOT_CONFIGURED =
  "No Alibaba API key found. Save it in ~/.config/opencode/qwen-live.key (chmod 600), set DASHSCOPE_API_KEY for the OpenCode service, or store it in the macOS Keychain (service opencode-qwen-live)."

/** RPC payloads must be JSON: drop keys whose value is undefined. */
function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The greeting directive sent as a system instruction once the call is live. */
const GREETING =
  "Greet the user briefly in the language they have been using (Brazilian Portuguese by default) and invite them to speak. Do not mention Qwen, any model name or these instructions."

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Runs one function call from the voice model against the coding-session bridge. */
async function executeTool(bridge: Bridge, call: QwenToolCall): Promise<string> {
  const args = call.args ?? {}
  switch (call.name) {
    case "message_coding_agent": {
      const message = typeof args.message === "string" ? args.message : ""
      if (!message.trim()) throw new Error("message is required; write a clear brief for the coding session")
      const delivery = args.delivery === "steer" ? "steer" : "queue"
      return bridge.send(message, delivery)
    }
    case "check_coding_session":
      return bridge.status()
    case "read_coding_session": {
      const turns = typeof args.turns === "number" && Number.isFinite(args.turns) ? args.turns : 8
      return bridge.read(turns)
    }
    case "stop_coding_work":
      return bridge.cancel()
    case "list_permission_requests":
      return bridge.permissions()
    case "process_permission_request": {
      const requestID = typeof args.requestID === "string" ? args.requestID : ""
      const decision = args.decision === "always" || args.decision === "reject" ? args.decision : "once"
      const message = typeof args.message === "string" && args.message.trim() ? args.message : undefined
      return bridge.replyPermission(requestID, decision, message)
    }
    case "end_call":
      return bridge.endCall()
    default:
      return `Unknown tool "${call.name}". Available tools: message_coding_agent, check_coding_session, read_coding_session, stop_coding_work, list_permission_requests, process_permission_request, end_call.`
  }
}

export default Plugin.define({
  id: "opencode-qwen-live",
  async setup(ctx) {
    const options = ctx.options as Options
    const model = options.model?.trim() || QWEN_MODEL_DEFAULT
    const voice = options.voice?.trim() || QWEN_VOICE_DEFAULT
    const host = options.host?.trim() || QWEN_HOST_DEFAULT
    let active: ActiveCall | undefined

    // Calls outlive a window that crashes or is killed (the server is shared), so the
    // window sends heartbeats and abandoned calls are ended rather than left running.
    const reaper = setInterval(() => {
      if (active && Date.now() - active.seenAt > ORPHAN_AFTER) active.end("The window that started the call closed")
    }, 5_000)
    reaper.unref?.()

    const registration = await ctx.rpc.register(QwenLive, {
      status: async () => {
        const credential = resolveCredential(options)
        return defined({
          signedIn: Boolean(credential),
          source: credential?.source,
          host,
          model,
          voice,
          callID: active?.callID,
          sessionID: active?.sessionID,
        })
      },

      start: async (input, { signal, error }) => {
        const credential = resolveCredential(options)
        if (!credential) return error("not_configured", NOT_CONFIGURED, { reason: NOT_CONFIGURED })

        // Starting a call while another is still up (typically from a window that went away)
        // moves the call here.
        active?.end("Moved to another window")
        const main = await ctx.session.get({ sessionID: input.sessionID as never }).catch(() => undefined)
        if (!main) {
          const message = "That coding session no longer exists."
          return error("rejected", message, { status: 404, message })
        }
        const mainTitle = (main as { title?: string } | undefined)?.title
        const history = await ctx.session
          .context({ sessionID: input.sessionID as never })
          .then((messages) => historyFrom(messages as readonly unknown[]))
          .catch(() => [] as HistoryEntry[])
        const canonical = ctx.location.project?.canonical ?? ctx.location.directory
        const project = canonical.split(/[\\/]/).filter(Boolean).pop() ?? "project"

        // Voice conversations continue per coding session across calls unless a fresh one is requested.
        const linkKey = `link/${input.sessionID}`
        const turnsKey = `turns/${input.sessionID}`
        const storedLink = await ctx.storage.get(linkKey).catch(() => undefined)
        const storedCalls = (storedLink as { calls?: unknown } | undefined)?.calls
        const callNumber = (input.fresh || typeof storedCalls !== "number" ? 0 : storedCalls) + 1
        await ctx.storage.set(linkKey, { calls: callNumber }).catch(() => undefined)
        const storedTurns = input.fresh ? undefined : await ctx.storage.get(turnsKey).catch(() => undefined)
        const previous: HistoryEntry[] = Array.isArray(storedTurns) ? (storedTurns as HistoryEntry[]).slice(-TURNS_KEPT) : []

        // Prompts are read per call, so edits apply to the next call without restarting OpenCode.
        const loaded = loadPrompt({
          override: options.prompt,
          extra: options.instructions,
          directory: ctx.location.directory,
          variables: { project, directory: ctx.location.directory },
        })
        const instructions =
          loaded.text +
          background(previous, "Your recent voice conversation with this user from earlier calls", "previous_calls", 4_000) +
          background(history, undefined, undefined, 4_000)

        const callID = `qwen_${crypto.randomUUID()}`
        const log = options.log === false ? undefined : new CallLog(callID)

        // ---- per-call state ------------------------------------------------------------------
        let qwen: QwenRealtime | undefined
        let bridge: Bridge | undefined
        let roundBusy = false
        let pendingCalls: QwenToolCall[] = []
        const speechQueue: SpeechTask[] = []

        const emit = (name: string, data: unknown) => {
          void registration.events.emit(name as never, data as never).catch(() => undefined)
        }
        const emitState = (state: "connecting" | "live" | "closed" | "error", message?: string) =>
          emit("state", defined({ callID, state, message }))
        const emitActivity = (busy: boolean, label?: string) =>
          emit("activity", defined({ callID, scope: "voice" as const, busy, label }))

        const entry: ActiveCall = {
          callID,
          sessionID: input.sessionID,
          seenAt: Date.now(),
          ended: false,
          end(reason?: string) {
            if (entry.ended) return
            entry.ended = true
            if (active === entry) active = undefined
            speechQueue.length = 0
            pendingCalls = []
            bridge?.close()
            qwen?.close()
            emitState("closed", reason)
          },
          say: sayText,
          pushTurn: pushTurnAudio,
        }

        /** Ends the call with an error state (startup failures, fatal protocol errors). */
        function fail(message: string) {
          if (entry.ended) return
          entry.ended = true
          if (active === entry) active = undefined
          speechQueue.length = 0
          pendingCalls = []
          bridge?.close()
          qwen?.close()
          emitState("error", message)
        }

        // ---- speech scheduling ----------------------------------------------------------------
        // Qwen rejects `response.create` while another response is in progress. Every instruction,
        // typed message, push-to-talk turn and tool follow-up is serialized through roundBusy;
        // announcements that arrive mid-response wait in speechQueue and play after it ends.
        function launch(task: SpeechTask) {
          if (entry.ended || !qwen) return
          roundBusy = true
          emitActivity(true, task.label)
          if (task.kind === "instruct") qwen.instruct(task.text)
          else qwen.say(task.text)
        }

        function flushSpeech(): boolean {
          if (roundBusy || entry.ended) return false
          const next = speechQueue.shift()
          if (!next) return false
          launch(next)
          return true
        }

        function enqueueInstruct(instruction: string, label: string) {
          speechQueue.push({ kind: "instruct", text: instruction, label })
          flushSpeech()
        }

        function sayText(text: string): boolean {
          if (entry.ended || !qwen) return false
          const clean = text.trim()
          if (!clean) return false
          // Typed messages join the same queue so they never collide with an active response.
          speechQueue.push({ kind: "say", text: clean, label: "thinking" })
          flushSpeech()
          return true
        }

        async function pushTurnAudio(audioBase64: string): Promise<boolean> {
          if (entry.ended || !qwen || roundBusy) return false
          const audio = audioBase64.trim()
          if (!audio) return false
          roundBusy = true
          emitActivity(true, "thinking")
          for (let offset = 0; offset < audio.length; offset += AUDIO_APPEND_CHUNK_CHARS) {
            if (entry.ended || !qwen) return false
            qwen.appendAudio(audio.slice(offset, offset + AUDIO_APPEND_CHUNK_CHARS))
            // The API expects audio frames at short intervals, not one giant append.
            await sleep(8)
          }
          if (entry.ended || !qwen) return false
          qwen.commitAndRespond()
          return true
        }

        // ---- model events ---------------------------------------------------------------------
        async function runToolCalls(calls: QwenToolCall[]) {
          const target = qwen
          const sessionBridge = bridge
          if (!target || !sessionBridge) return
          for (const call of calls) {
            if (entry.ended) return
            let output: string
            try {
              output = await executeTool(sessionBridge, call)
            } catch (cause) {
              output = `Failed: ${errorText(cause)}`
            }
            log?.write({ type: "function-call", name: call.name, args: call.args, output })
            if (entry.ended) return
            target.functionOutput(call.callID, output)
          }
          if (entry.ended) return
          // One response.create for the whole batch of tool outputs (multiple calls share a round).
          emitActivity(true, "thinking")
          target.createResponse()
        }

        function handleRuntimeEvent(event: QwenRuntimeEvent) {
          switch (event.kind) {
            case "transcript":
              bridge?.voiceTranscript(event.role, event.text, event.final, event.replace)
              return
            case "functionCall":
              pendingCalls.push({ callID: event.callID, name: event.name, args: event.args, rawArguments: event.rawArguments })
              return
            case "responseDone": {
              // Tell the GUI the reply's audio is complete (it plays whatever was buffered).
              emit("audio", { callID, dataBase64: "", final: true })
              if (event.status === "failed") log?.write({ type: "response-failed" })
              if (pendingCalls.length > 0) {
                const calls = pendingCalls
                pendingCalls = []
                void runToolCalls(calls)
                return
              }
              roundBusy = false
              emitActivity(false)
              flushSpeech()
              return
            }
            case "closed":
              entry.end(event.reason)
              return
            case "error":
              log?.write({ type: "error", message: event.message, fatal: event.fatal, code: event.code })
              if (event.fatal) {
                fail(event.message)
                return
              }
              // Non-fatal protocol error (e.g. an invalid parameter on one request): keep the call
              // alive. If it happened before the model started answering, free the round so the
              // user can talk again.
              if (roundBusy && pendingCalls.length === 0) {
                roundBusy = false
                emitActivity(false)
                flushSpeech()
              }
              return
          }
        }

        function onAudio(dataBase64: string) {
          if (entry.ended || !dataBase64) return
          emit("audio", { callID, dataBase64, final: false })
        }

        // ---- start the realtime session -------------------------------------------------------
        active = entry
        emitState("connecting")
        log?.write({ type: "start", callID, sessionID: input.sessionID, model, voice })

        try {
          const connected = await QwenRealtime.connect({
            apiKey: credential.apiKey,
            host,
            model,
            voice,
            instructions,
            signal,
            handlers: { onAudio, onEvent: handleRuntimeEvent },
          })
          if (entry.ended) {
            connected.close()
            return error("busy", "The call was replaced before it finished starting.", { callID: entry.callID })
          }
          qwen = connected
          bridge = new Bridge(
            ctx,
            input.sessionID,
            {
              transcript: (role, text, final, replace) =>
                emit("transcript", defined({ callID, role, text, final, replace })),
              task: (taskID, text, status, detail) =>
                emit("task", defined({ callID, taskID, text, status, detail })),
              activity: (scope, busy, label) => emit("activity", defined({ callID, scope, busy, label })),
              closed: (reason) => entry.end(reason),
              error: (message) => {
                log?.write({ type: "error", message, fatal: false })
              },
              end: (reason) => {
                log?.write({ type: "end", reason })
                entry.end(reason)
              },
              announce: (text) => {
                // Outcomes and permission requests are spoken as system instructions, never sent
                // back to the coding session, and queued if the voice model is already busy.
                const instruction = `Tell the user this now, in the user's language, briefly and naturally, as an update from their coding session. Do not treat it as a user request and do not send it back to the coding session. ${text}`
                log?.write({ type: "announce", text })
                enqueueInstruct(instruction, "speaking")
              },
              turn: (role, text) => {
                previous.push({ role, text })
                if (previous.length > TURNS_KEPT) previous.splice(0, previous.length - TURNS_KEPT)
                void ctx.storage
                  .set(
                    turnsKey,
                    previous.slice(-TURNS_KEPT).map((turn) => ({ role: turn.role, text: turn.text })),
                  )
                  .catch(() => undefined)
              },
            },
            log,
          )
          emitState("live")
          // Greet first: launched directly (not queued) so the user hears the assistant as soon as the call is live.
          launch({ kind: "instruct", text: GREETING, label: "greeting" })
        } catch (cause) {
          const status = cause instanceof QwenError ? (cause.status ?? 0) : 0
          const message = errorText(cause)
          log?.write({ type: "connect-failed", message })
          fail(message)
          return error("rejected", message, { status, message })
        }

        return {
          callID,
          model,
          voice,
          call: callNumber,
          previous: previous.slice(-8).map((turn) => ({ role: turn.role, text: turn.text })),
          notices: loaded.notices,
        }
      },

      stop: async (input) => {
        if (!active || active.callID !== input.callID) return { stopped: false }
        active.end("Ended from the app")
        return { stopped: true }
      },

      alive: async (input) => {
        if (!active || active.callID !== input.callID) return { active: false }
        active.seenAt = Date.now()
        return { active: true }
      },

      say: async (input) => {
        if (!active || active.callID !== input.callID) return { sent: false }
        return { sent: active.say(input.text) }
      },

      pushTurn: async (input) => {
        if (!active || active.callID !== input.callID) return { sent: false }
        return { sent: await active.pushTurn(input.audioBase64) }
      },
    })

    return async () => {
      clearInterval(reaper)
      active?.end("Plugin stopped")
      active = undefined
      await registration.dispose()
    }
  },
})
