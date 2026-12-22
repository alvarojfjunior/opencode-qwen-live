import { expect, test } from "bun:test"
import plugin from "../src/server"
import { QwenLive } from "../src/shared/rpc"

type Frame = Record<string, unknown>
type Methods = typeof QwenLive.methods
type Handlers = {
  [K in keyof Methods]: (input: Methods[K]["input"]["_output"], context?: unknown) => Promise<Methods[K]["output"]["_output"]>
}

class Socket extends EventTarget {
  static OPEN = 1
  static current: Socket
  readyState = 1
  sent: Frame[] = []

  constructor() {
    super()
    Socket.current = this
    queueMicrotask(() => this.receive("session.created"))
  }

  send(data: string) {
    const frame = JSON.parse(data)
    this.sent.push(frame)
    if (frame.type === "session.update") queueMicrotask(() => this.receive("session.updated"))
  }
  receive(type: string, data: Frame = {}) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type, ...data }) }))
  }
  begin(id: string) {
    this.receive("response.created", { response: { id } })
  }
  tool(name: string, args: Frame) {
    this.receive("response.function_call_arguments.done", { name, arguments: JSON.stringify(args), call_id: "tool" })
  }
  done(id: string, status = "completed") {
    this.receive("response.done", { response: { id, status } })
  }
  close() { this.readyState = 3 }
}

/** Actual plugin RPC and WebSocket client, isolated from the network and the user's sessions. */
async function fixture() {
  const original = globalThis.WebSocket
  globalThis.WebSocket = Socket as unknown as typeof WebSocket
  let rpc!: Handlers
  const events: Frame[] = []
  const tasks: Frame[] = []
  const permissions: Frame[] = []
  let controller!: ReadableStreamDefaultController<Frame>
  const feed = new ReadableStream<Frame>({ start(c) { controller = c } })
  const options = { apiKey: "test-only", handsFree: true, history: false, log: false, locale: "ru" }
  const cleanup = await plugin.setup({
    options,
    location: { directory: "private-project" },
    session: {
      get: async () => ({ time: { busy: 10, idle: 9 } }),
      prompt: async (task: Frame) => { tasks.push(task); return { id: "inbox" } },
    },
    permission: { reply: async (answer: Frame) => { permissions.push(answer) } },
    event: { subscribe: () => feed },
    rpc: {
      register: async (_: unknown, methods: Handlers) => {
        rpc = methods
        return {
          events: { emit: async (type: string, data: Frame) => { events.push({ type, ...data }) } },
          dispose: async () => {},
        }
      },
    },
  } as never)
  return {
    options, rpc, events, tasks, permissions,
    start: (handsFree = true) => rpc.start({ sessionID: "main", handsFree }, {
      signal: new AbortController().signal,
      error: (type: string) => ({ type }),
    }),
    emit(type: string, data: Frame = {}) {
      controller.enqueue({ type, data: { sessionID: "main", ...data } })
    },
    async [Symbol.asyncDispose]() {
      globalThis.WebSocket = original
      await cleanup?.()
      controller.close()
    },
  }
}

test("streaming requires opt-in and a matching active call; manual calls keep their greeting", async () => {
  await using f = await fixture()
  f.options.handsFree = false
  expect(await f.start()).toEqual({ type: "rejected" } as never)
  const { callID } = await f.start(false)
  const socket = Socket.current
  expect(socket.sent.map((m) => m.type)).toEqual(["session.update", "conversation.item.create", "response.create"])
  expect(await f.rpc.appendAudio({ callID, audioBase64: "AAA=" })).toEqual({ sent: false })
  f.options.handsFree = true
  const call = await f.start()
  expect(socket.readyState).toBe(3)
  expect(await f.rpc.appendAudio({ callID, audioBase64: "AAA=" })).toEqual({ sent: false })
  expect(await f.rpc.appendAudio({ callID: call.callID, audioBase64: "AA==" })).toEqual({ sent: false })
  expect(await f.rpc.pushTurn({ callID: call.callID, audioBase64: "AAA=" })).toEqual({ sent: false })
  expect(await f.rpc.appendAudio({ callID: call.callID, audioBase64: "AAA=" })).toEqual({ sent: true })
  expect(Socket.current.sent.map((m) => m.type)).toEqual(["session.update", "input_audio_buffer.append"])
  expect(await f.rpc.stop({ callID: call.callID })).toEqual({ stopped: true })
  expect(Socket.current.readyState).toBe(3)
})

test("barge-in discards stale audio, cancelled tools and late completions without stopping work", async () => {
  await using f = await fixture()
  const { callID } = await f.start()
  const s = Socket.current
  s.begin("old")
  s.receive("response.audio.delta", { delta: "AAAA" })
  s.tool("message_coding_agent", { message: "stale" })
  s.receive("input_audio_buffer.speech_started")
  expect(f.events.at(-2)).toMatchObject({ type: "interrupt", callID })
  expect(await f.rpc.appendAudio({ callID, audioBase64: "AAA=" })).toEqual({ sent: true })
  s.receive("response.audio.delta", { delta: "late" })
  s.receive("input_audio_buffer.speech_stopped")
  s.begin("new")
  s.receive("response.audio.delta", { response_id: "old", delta: "stale" })
  s.tool("message_coding_agent", { message: "new", delivery: "steer" })
  s.done("old", "cancelled")
  s.done("new", "cancelled")
  await Bun.sleep(0)
  expect(f.tasks).toBeEmpty()
  expect(f.events.filter((e) => e.type === "audio").map((e) => e.dataBase64)).toEqual(["AAAA"])
})

test("hands-free tools use the current session, speak the outcome and reject voice approvals", async () => {
  await using f = await fixture()
  await f.start()
  const s = Socket.current
  const config = JSON.stringify(s.sent[0])
  expect(config).toContain("по-русски")
  expect(config).not.toContain("private-project")
  expect(config).not.toContain("process_permission_request")
  s.begin("r")
  s.tool("check_coding_session", {})
  s.tool("process_permission_request", { requestID: "p", decision: "always" })
  s.tool("message_coding_agent", { message: "run checks", delivery: "steer" })
  s.done("r")
  await Bun.sleep(0)
  expect(f.permissions).toBeEmpty()
  expect(JSON.stringify(s.sent)).toContain("is working")
  expect(f.tasks).toHaveLength(1)
  expect(f.tasks[0]).toMatchObject({ sessionID: "main", text: "run checks", delivery: "steer" })
  expect(s.sent.filter((m) => m.type === "response.create")).toHaveLength(1)
  s.begin("ack")
  f.emit("session.inbox.delivered", { inboxID: "inbox" })
  f.emit("session.text.ended", { text: "unrelated", sessionID: "another" })
  f.emit("session.text.ended", { text: "all green" })
  f.emit("session.execution.succeeded")
  await Bun.sleep(0)
  expect(JSON.stringify(s.sent)).not.toContain("all green")
  s.done("ack")
  expect(JSON.stringify(s.sent.at(-2))).toContain("all green")
  expect(s.sent.at(-1)?.type).toBe("response.create")
  s.begin("report")
  s.tool("message_coding_agent", { message: "another task" })
  s.done("report")
  expect(f.tasks).toHaveLength(1)
})

test("an invalid smart turn releases the speech queue", async () => {
  await using f = await fixture()
  const { callID } = await f.start()
  const s = Socket.current
  s.receive("input_audio_buffer.speech_started")
  await f.rpc.say({ callID, text: "typed follow-up" })
  expect(s.sent.length).toBe(1)
  s.receive("input_audio_buffer.speech_stopped", { reason: "turn_invalid" })
  expect(s.sent.at(-1)?.type).toBe("response.create")
})

test("Token Plan can cancel before speech_started; reports wait until the new reply finishes", async () => {
  await using f = await fixture()
  const { callID } = await f.start()
  const s = Socket.current
  s.begin("interrupted")
  await f.rpc.say({ callID, text: "wait for a break" })
  s.receive("response.done", {
    response: { id: "interrupted", status: "cancelled", status_details: { reason: "turn_detected" } },
  })
  s.receive("input_audio_buffer.speech_started")
  expect(f.events.filter((event) => event.type === "interrupt")).toHaveLength(1)
  s.receive("input_audio_buffer.speech_stopped")
  s.begin("next")
  expect(s.sent).toHaveLength(1)
  s.done("next")
  expect(s.sent.at(-1)?.type).toBe("response.create")
})
