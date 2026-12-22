import { describe, expect, test } from "bun:test"

import { taskOutcomes, toolLabel } from "../src/server/bridge"
import { loadPrompt } from "../src/server/prompt"

describe("taskOutcomes", () => {
  const tasks = [
    { id: "task_1", text: "run the tests", status: "running" as const },
    { id: "task_2", text: "fix the lint", status: "queued" as const },
  ]

  test("only still-open tasks produce outcomes; queued tasks are opt-in", () => {
    const running = taskOutcomes(tasks, "done", { result: "all green" })
    expect(running).toHaveLength(1)
    expect(running[0]).toMatchObject({ id: "task_1", status: "done" })
    expect(running[0]?.spoken).toContain("all green")
    expect(taskOutcomes(tasks, "lost", { includeQueued: true })).toHaveLength(2)
  })

  test("cancellation by the user is not announced, but failures are", () => {
    expect(taskOutcomes(tasks, "cancelled", { cancelledByUser: true })[0]?.spoken).toBeUndefined()
    expect(taskOutcomes(tasks, "failed", { error: "boom" })[0]?.spoken).toContain("boom")
  })
})

describe("toolLabel", () => {
  test("maps built-in and unknown tools to readable labels", () => {
    expect(toolLabel("bash")).toBe("running a command")
    expect(toolLabel("my_custom_tool")).toBe("using my custom tool")
  })
})

describe("prompt loader", () => {
  test("loads the built-in Qwen voice prompt with tools and project variables", () => {
    const loaded = loadPrompt({ directory: "/tmp", variables: { project: "demo", directory: "/tmp/demo" } })
    expect(loaded.notices).toEqual([])
    expect(loaded.text).toContain("demo")
    expect(loaded.text).toContain("/tmp/demo")
    for (const tool of [
      "message_coding_agent",
      "check_coding_session",
      "read_coding_session",
      "stop_coding_work",
      "list_permission_requests",
      "process_permission_request",
      "end_call",
    ]) {
      expect(loaded.text).toContain(tool)
    }
  })

  test("appends extra instructions and reports an unreadable override", () => {
    const loaded = loadPrompt({
      directory: "/tmp",
      variables: { project: "demo", directory: "/tmp/demo" },
      extra: "Sempre responda em português.",
      override: "/definitely/not/here/prompt.md",
    })
    expect(loaded.text).toContain("Sempre responda em português.")
    expect(loaded.notices[0]).toContain("Could not use your Qwen voice prompt")
  })
})
