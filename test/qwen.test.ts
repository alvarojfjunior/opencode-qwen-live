import { describe, expect, test } from "bun:test"

import { buildSessionUpdate, parseQwenEvent, VOICE_TOOLS } from "../src/server/qwen"

const json = (value: unknown) => JSON.stringify(value)

describe("parseQwenEvent", () => {
  test("maps the session lifecycle", () => {
    expect(parseQwenEvent(json({ type: "session.created", session: { id: "s1" } }))).toEqual({ kind: "ready" })
    expect(parseQwenEvent(json({ type: "session.updated", session: { id: "s1" } }))).toEqual({ kind: "started" })
  })

  test("user transcription deltas are partial snapshots and replace the line", () => {
    // Recorded shape: text is confirmed, stash is provisional (no delta field).
    expect(
      parseQwenEvent(json({ type: "conversation.item.input_audio_transcription.delta", text: "", stash: "quual" })),
    ).toEqual({ kind: "transcript", role: "user", text: "quual", final: false, replace: true })
    expect(
      parseQwenEvent(
        json({
          type: "conversation.item.input_audio_transcription.delta",
          text: "",
          stash: "Qual é o status do Git",
        }),
      ),
    ).toEqual({ kind: "transcript", role: "user", text: "Qual é o status do Git", final: false, replace: true })
    expect(
      parseQwenEvent(
        json({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "item_1",
          transcript: "Qual é o status do Git do meu projeto? ",
        }),
      ),
    ).toEqual({ kind: "transcript", role: "user", text: "Qual é o status do Git do meu projeto?", final: true, replace: true })
    expect(parseQwenEvent(json({ type: "conversation.item.input_audio_transcription.delta", text: "", stash: "" }))).toBeUndefined()
  })

  test("assistant transcript deltas append and done completes", () => {
    expect(parseQwenEvent(json({ type: "response.audio_transcript.delta", delta: "Olá" }))).toEqual({
      kind: "transcript",
      role: "assistant",
      text: "Olá",
      final: false,
    })
    expect(parseQwenEvent(json({ type: "response.audio_transcript.done", transcript: "Olá! Pode falar." }))).toEqual({
      kind: "transcript",
      role: "assistant",
      text: "Olá! Pode falar.",
      final: true,
    })
  })

  test("maps function calls, audio, response end and errors", () => {
    expect(
      parseQwenEvent(
        json({
          type: "response.function_call_arguments.done",
          call_id: "call_1",
          name: "message_coding_agent",
          arguments: json({ message: "roda os testes", delivery: "steer" }),
        }),
      ),
    ).toEqual({
      kind: "functionCall",
      callID: "call_1",
      name: "message_coding_agent",
      args: { message: "roda os testes", delivery: "steer" },
      rawArguments: json({ message: "roda os testes", delivery: "steer" }),
    })
    expect(parseQwenEvent(json({ type: "response.function_call_arguments.done", call_id: "c", name: "end_call", arguments: "not json" }))).toEqual({
      kind: "functionCall",
      callID: "c",
      name: "end_call",
      args: {},
      rawArguments: "not json",
    })
    expect(parseQwenEvent(json({ type: "response.audio.delta", delta: "AAAA" }))).toEqual({
      kind: "audio",
      dataBase64: "AAAA",
    })
    expect(parseQwenEvent(json({ type: "response.done", response: { status: "completed" } }))).toEqual({
      kind: "responseDone",
      status: "completed",
      cancelled: false,
    })
    expect(parseQwenEvent(json({ type: "response.done", response: { status: "cancelled" } }))).toEqual({
      kind: "responseDone",
      status: "cancelled",
      cancelled: true,
    })
    expect(
      parseQwenEvent(json({ type: "error", error: { type: "invalid_request_error", code: "invalid_value", message: "Unsupported voice" } })),
    ).toEqual({ kind: "error", message: "Unsupported voice", fatal: false, code: "invalid_value" })
    expect(parseQwenEvent(json({ type: "error", error: { type: "server_error", code: "internal", message: "boom" } }))).toEqual({
      kind: "error",
      message: "boom",
      fatal: true,
      code: "internal",
    })
  })

  test("ignores unknown and malformed frames", () => {
    expect(parseQwenEvent("not json")).toBeUndefined()
    expect(parseQwenEvent(json({ type: "response.created", response: { id: "resp_1" } }))).toBeUndefined()
    expect(parseQwenEvent(json({ type: "rate_limits.updated" }))).toBeUndefined()
    expect(parseQwenEvent(json({ type: "response.audio.delta" }))).toBeUndefined()
  })
})

describe("buildSessionUpdate", () => {
  test("locks voice, PCM formats, push-to-talk and the nested tool schema", () => {
    const update = buildSessionUpdate({ instructions: "Seja breve.", voice: "longanqian" })
    expect(update.type).toBe("session.update")
    const session = update.session as Record<string, unknown>
    expect(session.voice).toBe("longanqian")
    expect(session.input_audio_format).toBe("pcm")
    expect(session.output_audio_format).toBe("pcm")
    expect(session.turn_detection).toBeNull()
    expect(session.modalities).toEqual(["text", "audio"])
    const tools = session.tools as { type: string; function: { name: string; parameters: unknown } }[]
    expect(tools.map((tool) => tool.function.name)).toEqual([
      "message_coding_agent",
      "check_coding_session",
      "read_coding_session",
      "stop_coding_work",
      "list_permission_requests",
      "process_permission_request",
      "end_call",
    ])
    // Qwen-Audio-Realtime documents the nested {type, function:{name, …}} shape.
    for (const tool of tools) {
      expect(tool.type).toBe("function")
      expect(typeof tool.function.name).toBe("string")
      expect((tool.function as { description?: string }).description?.length).toBeGreaterThan(10)
    }
  })

  test("tool parameters are valid JSON schemas with object roots", () => {
    for (const tool of VOICE_TOOLS) {
      const parameters = tool.function.parameters as { type?: string; properties?: unknown }
      expect(parameters.type).toBe("object")
      expect(typeof parameters.properties).toBe("object")
    }
  })
})
