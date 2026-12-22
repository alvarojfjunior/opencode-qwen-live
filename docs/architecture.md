# Architecture and protocol notes

This document describes how `opencode-qwen-live` works internally and records
the Qwen-Audio-Realtime and OpenCode behaviours that were validated against the
live services while building it (OpenCode `2.6.6`, GUI contract `1.22`,
`qwen-audio-3.0-realtime-plus` on the Alibaba Cloud Token Plan endpoint).

## Parts

| File | Runs in | Role |
| --- | --- | --- |
| `src/server/index.ts` | OpenCode server plugin (`.` export) | Registers the `qwenlive` RPC, owns the active call, serialises speech rounds, dispatches model tool calls to the bridge. |
| `src/server/qwen.ts` | server plugin | Qwen-Audio-Realtime WebSocket client: handshake, `session.update`, audio frames, transcripts, tool calls, close/error mapping. |
| `src/server/bridge.ts` | server plugin | Connects a call to one OpenCode coding session: sends prompts to its inbox, tracks task status from the session event stream, announces outcomes, answers permissions. |
| `src/server/credentials.ts` | server plugin | API key lookup (option → env → key file → macOS Keychain → legacy HAPI settings). |
| `src/server/prompt.ts` + `prompts/qwen/*.md` | server plugin | Loads the voice-agent system prompt per call. |
| `src/server/context.ts`, `log.ts` | server plugin | Conversation context helpers and per-call JSONL logging. |
| `src/shared/rpc.ts` | shared contract | `QwenLive` RPC definition: methods and events (Zod). |
| `gui/plugin.toml`, `gui/init.ts` | OpenCode Desktop window | GUI part: composer pill, `Voz (Qwen)` panel, `/voice` command, microphone capture, WAV playback. Capabilities: `microphone`, `server-rpc`. |

The GUI sends RPC calls and receives events over the OpenCode server. Use a
server environment variable or key file, since inline options are shared with the GUI.

## RPC

Id: `qwenlive`. The window passes `{ server: session.serverId, directory:
session.directory }` as the fourth argument to `Server.RpcAsync` and retains
that scope for the whole call, including cleanup after navigation. With a
project-local installation, an unscoped request can return `rpc.unavailable`.
For direct HTTP requests, append `?location[directory]=<encoded-directory>`.

All methods use the standard OpenCode RPC envelope
(`POST /api/rpc/qwenlive/<method>` with `{ "input": … }`, response
`{ "output": … }`). The desktop `Server.RpcAsync()` returns a `ServerResponse`
whose `.json` is that envelope — the GUI unwraps the `output` property (a
`{ data: … }` fallback is harmless). Errors look like
`{ _tag: "RpcError", type, message, data }`; `type` is `not_configured`,
`busy` or `rejected` for `start`.

| Method | Input | Output | Notes |
| --- | --- | --- | --- |
| `start` | `{ sessionID, fresh?, handsFree? }` | `{ callID, handsFree, model, voice, call, previous[], notices? }` | Requires the server option for continuous input. Resolves after the Qwen session is ready. |
| `stop` | `{ callID }` | `{ stopped }` | Idempotent. |
| `status` | `{}` | `{ signedIn, handsFree, source?, host?, model?, voice?, callID?, sessionID? }` | Never returns the key. |
| `alive` | `{ callID }` | `{ active }` | Heartbeat from the owning window (GUI sends it every 5 s). Calls without a heartbeat for 30 s are reaped. |
| `say` | `{ callID, text }` | `{ sent }` | Injects a typed user message into the voice conversation (queued behind the current response). |
| `pushTurn` | `{ callID, audioBase64 }` | `{ sent }` | Base64 PCM16 mono 16 kHz; appended in ~24 KB frames with short pauses, then commit + response. Returns `false` when another round is in flight. |
| `appendAudio` | `{ callID, audioBase64 }` | `{ sent }` | Hands-free only. Short PCM16 mono 16 kHz frames, including during a reply; Qwen commits turns automatically. |

Events are emitted through the RPC registration and arrive in the GUI through
`Server.OnEvent("rpc.qwenlive.")`. Each `ServerEvent` has `type`
(`rpc.qwenlive.state`, …) and `data` (optionally wrapped in `{ data }` by the
host event bus — the GUI unwraps both).

| Event | Payload | Meaning |
| --- | --- | --- |
| `state` | `{ callID, state: connecting\|live\|closed\|error, message? }` | Call lifecycle. |
| `transcript` | `{ callID, role: user\|assistant, text, final, replace? }` | `final` lines are complete. Non-final with `replace: true` is a partial snapshot that replaces the in-progress line (user ASR); without `replace` it is a delta to append (assistant transcript). |
| `audio` | `{ callID, dataBase64, final }` | PCM16 mono 24 kHz base64. The GUI plays deltas immediately in hands-free mode or buffers them until `final` for push-to-talk. |
| `interrupt` | `{ callID }` | Discard queued playback immediately. |
| `activity` | `{ callID, scope: "voice"\|"main", busy, label? }` | Voice round activity (`greeting`, `thinking`, `speaking`) and coding-session activity (tool label, e.g. `reading files`). |
| `task` | `{ callID, taskID, text, status: queued\|running\|done\|failed\|cancelled, detail? }` | A brief handed to the coding session and its outcome. |

## Speech serialisation

Qwen rejects `response.create` while another response is in progress
(`invalid_request_error`: "Cannot create response while another response is in
progress."). Every request for speech is therefore serialised in the server
part:

- `roundBusy` is set when a response is requested (greeting, typed `say`,
  `pushTurn`, an announcement, or a tool follow-up).
- Announcements that arrive while busy (permission requests, outcomes,
  interrupts) are queued in `speechQueue` and flushed when the current round
  finishes (after tool follow-ups, if any).
- `pushTurn` and `say` join the same queue; `pushTurn` returns `sent: false` if a
  round is already running.
- `response.done` ends the round for the GUI (audio `final`), emits
  `activity busy=false` unless a tool follow-up is still being prepared, then
  flushes the next queued item.

This ordering was verified end to end: greeting → spoken delegation → task runs
in the OpenCode session → outcome is announced and spoken after the existing
round finished.

## Qwen-Audio-Realtime wire notes

Defaults: `wss://token-plan.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.0-realtime-plus`,
`Authorization: Bearer <key>`, voice `longanqian`, input PCM 16 kHz mono,
output PCM 24 kHz mono.

### Handshake

1. Connect. Upstream sends `session.created`.
2. Client sends one hub-owned `session.update` with `modalities:["text","audio"]`,
   `voice`, formats, `instructions`, `temperature: 0.7`, `turn_detection: null`
   (push-to-talk) or `{type: "smart_turn_v2"}` (hands-free) and the enabled tools.
3. Upstream replies `session.updated`; `QwenRealtime.connect()` resolves only
   then (15 s timeout). Any `error` during the handshake rejects the call.

### Continuous audio

After the user selects a device mode and `start` confirms hands-free, the
window spawns a fixed Python program from `gui/stream.ts` with isolated imports.
The host supervises it and limits it to 120 s. The server has an independent
deadline. The helper uses only stdin/stdout and the default sound devices.
It emits 60 ms frames (1,920 bytes, no base64 padding) and renders 20 ms at
a time. The GUI sends one RPC at a time and combines up to three pending frames.
It stops on sustained backpressure, a stalled microphone or a rejected frame.

Qwen owns turn detection. On `input_audio_buffer.speech_started`, clear queued
playback and pending function calls. Ignore old response frames until the next
`response.created`, then check response IDs. A `turn_invalid` stop releases the
speech queue without waiting for a response. Tools run only on completed rounds.
A new user turn invalidates an in-flight tool's follow-up; work already sent to
OpenCode continues. System announcements cannot dispatch new tool calls.

### Tools

Tools must use the nested chat schema:

```json
{ "type": "function", "function": { "name": "message_coding_agent", "description": "…", "parameters": { "type": "object", … } } }
```

(A flat `{type,name,parameters}` shape was also accepted by the model during
testing, but the nested form is what the Qwen-Audio-Realtime documentation
specifies and is what this plugin sends.)

Tool results are returned with `conversation.item.create` of type
`function_call_output` (`call_id`, `output`), followed by one `response.create`
per round. The server collects all `response.function_call_arguments.done`
events until `response.done`, executes the tool(s), returns every output of the
batch, and only then sends a single `response.create` for the follow-up round.
This avoids the "response in progress" error for multi-call replies.

### Turning tool arguments into OpenCode actions

`executeTool` maps the model call to `Bridge`:

| Voice tool | Bridge call |
| --- | --- |
| `message_coding_agent {message, delivery?}` | `ctx.session.prompt({ sessionID, text: message, delivery: "queue"\|"steer" })`; the returned inbox item id links the task to `session.inbox.delivered` / `session.execution.*` events. |
| `check_coding_session` | `bridge.status()` — busy/idle, current tool label, queued tasks, last reply |
| `read_coding_session {turns?}` | `ctx.session.context()` formatted into user/assistant/tool lines |
| `stop_coding_work` | `ctx.session.interrupt({ sessionID, resume: false })` |
| `list_permission_requests` | `ctx.permission.list({ sessionID })` |
| `process_permission_request {requestID, decision, message?}` | `ctx.permission.reply({ sessionID, requestID, decision })` |
| `end_call` | schedules call end in 4.5 s so the goodbye can be spoken |

The bridge listens to the coding session's event stream
(`ctx.event.subscribe`) for `session.inbox.delivered`, `session.inbox.cancelled`,
`session.execution.started|succeeded|failed|interrupted`,
`session.tool.input.started`, `session.text.ended` and `permission.asked`.
Outcomes are produced by the pure `taskOutcomes()` function and spoken via
`events.announce()`, which enqueues an instruction for the voice model.

### Making the model speak without user audio

`conversation.item.create` with `role: "system"` is accepted as an item, but
`response.create` then fails with
`invalid_request_error: Cannot create response: conversation has no messages or
no user message.` The plugin therefore injects direct speech as a **user-role
text message** with an explicit system-instruction prefix
(`[System instruction — not the user speaking] …`) followed by
`response.create`. The model treats it as an instruction, not as a user
request (validated for the greeting, permission announcements and outcomes).
Typed user messages use the same mechanism with
`[The user typed this in the app instead of speaking] …`.

### Transcript events (actual shape)

- User partial: `conversation.item.input_audio_transcription.delta` has
  **`text`** (confirmed) and **`stash`** (provisional) — not a `delta` field.
  Each event is a snapshot: the UI replaces the in-progress user line.
  Final: `conversation.item.input_audio_transcription.completed` with
  `transcript`.
- Assistant partial: `response.audio_transcript.delta` carries incremental
  `delta` fragments to append; final:
  `response.audio_transcript.done` with `transcript`.
- Audio: `response.audio.delta` carries base64 PCM16 fragments; there is no
  `response.audio.done`-based aggregation need — `response.done` marks the end
  of the round (the plugin emits `audio.final` then).

### Errors

`error` frames carry `{ type, code, message, param? }`. Client errors
(`invalid_request_error`) keep the connection open; server errors
(`server_error`) and authentication codes are treated as fatal. Non-fatal
errors are logged and, if no response was in flight, release the round so the
user can talk again.

## Desktop GUI details (contract 1.22)

- **Composer pill**: `ctx.AddComposerPill({ id, show(props), run(props) })`.
  `show` reads plain state and returns `{ label, title }`; `changed.Fire()`
  re-evaluates it (no manual `Contribution.Refresh` is needed). The pill starts
  the call when idle and opens the panel when the call for that session is
  already live.
- **Panel**: `ctx.AddPanel({ id, title, render(view, props) })`, wrapped in
  `view.Memo(key, version, build)`. `version` includes `changed.Version()`.
- **Command**: `/voice` (`ctx.AddCommand`, `requiresSession: true`) toggles the
  call for `Sessions.Routed()` and opens the panel.
- **Audio capture**: `Audio.StartCaptureAsync({ format: "pcm16", sampleRate:
  16000, channels: 1, maxSeconds: 180 })`; `handle.StopAsync()` returns the
  recorded `Uint8Array`; `handle.Level` is a `Signal<[number]>` (the callback
  receives a single number). The handle is cancelled when the call ends or
  the plugin unloads.
- **Playback**: `Audio.PlayBytesAsync(wavBytes, "audio/wav")`; the reply's
  base64 PCM16 24 kHz deltas are decoded, concatenated and wrapped in a RIFF
  header before playback. A playback queue plays replies in order.
- **Repaint budget**: the Rune runtime that hosts GUI plugins stops any script
  turn that runs longer than 250 ms without awaiting (`Stopped drawing: The
  program ran longer than 250 ms without awaiting.`). Two consequences shaped
  this plugin:
  1. state updates are coalesced (`notify()` fires `changed.Fire()` at most once
     per 50 ms) so streaming transcripts don't trigger a repaint per delta;
  2. per-byte work on audio is sliced into 8 KB pieces with `await
     yieldToHost()` (a `setTimeout(0)` promise) between slices — base64
     decode/encode and WAV assembly never run as one long synchronous loop.
     Audio chunks themselves are not UI notifications.
- **Heartbeat / cleanup**: `alive` every 5 s keeps a live call owned; the server
  reaps calls silent for 30 s. `ctx.Disposing.Connect` disconnects events,
  cancels capture, stops playback and asks the server to stop the call.
- **User feedback**: status text, VU meter (`progressBar` from the level
  signal), model/voice line, coding-session activity and task status in the
  panel; RPC errors surface as a toast and in the panel (for a missing key, the
  panel explains where to store it and offers **Tentar novamente**).

## Window-close and orphan semantics

Calls belong to the server, not to a window. If the window crashes or is
closed without cleanup, the heartbeat stops and the reaper ends the call after
30 s, closing the Qwen socket and the bridge event subscription. Starting a new
call from another window ends the previous call ("Moved to another window").

## Verified flows (manual/e2e during development)

- RPC `start` → state `live` → greeting transcript and audio → state idle.
- `pushTurn` with synthesized Portuguese speech → user transcript → task queued
  → `session.execution.started` → tool `read` → `session.execution.succeeded`
  → task `done` → second tool round → assistant final outcome; all audio
  durations non-trivial.
- Typed `say` while idle → assistant transcript and audio; typed message during
  an active round queues behind it.
- GUI pill click starts a call and opens the panel; greeting plays; typed `say`
  appears in the panel; **Falar** captures the microphone and **Parar e enviar**
  sends the turn; **Encerrar** stops the call (`callID` cleared); heartbeat keeps
  the call alive past the 30 s reaper window; no draw watchdog errors while
  streaming and playing audio.
- Token Plan key returns 401 on `dashscope-intl`/`dashscope` hosts; host
  override is required for DashScope keys.
