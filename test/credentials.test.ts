import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { defaultKeyFile, readHapiSettings, readKeyFile, resolveCredential } from "../src/server/credentials"

function tempFile(name: string, content: string): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "qwen-live-test-"))
  const file = path.join(dir, name)
  writeFileSync(file, content, { mode: 0o600 })
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe("credentials", () => {
  test("Token Plan mode is exclusive, even when another account is configured", () => {
    const options = { tokenPlanOnly: true, apiKey: "other" }
    const env = { DASHSCOPE_API_KEY: "paid", QWEN_API_KEY: "other" }
    expect(resolveCredential(options, env)).toBeUndefined()
    expect(resolveCredential(options, { ...env, ALIYUN_TOKEN_PLAN_KEY: " plan " })).toEqual({
      apiKey: "plan", source: "env", detail: "ALIYUN_TOKEN_PLAN_KEY",
    })
  })

  test("plugin option wins over env and file", () => {
    const key = tempFile("key", "sk-from-file\n")
    try {
      const resolved = resolveCredential(
        { apiKey: "sk-from-option", apiKeyFile: key.file, keychainService: false, legacyHapiSettings: false },
        { DASHSCOPE_API_KEY: "sk-from-env" },
      )
      expect(resolved).toEqual({ apiKey: "sk-from-option", source: "option", detail: "plugin options.apiKey" })
    } finally {
      key.cleanup()
    }
  })

  test("env is read before the key file and QWEN_API_KEY is a fallback", () => {
    const key = tempFile("key", "sk-from-file\n")
    try {
      const options = { apiKeyFile: key.file, keychainService: false as const, legacyHapiSettings: false }
      expect(resolveCredential(options, { DASHSCOPE_API_KEY: "sk-env", QWEN_API_KEY: "sk-qwen" })).toEqual({
        apiKey: "sk-env",
        source: "env",
        detail: "DASHSCOPE_API_KEY",
      })
      expect(resolveCredential(options, { QWEN_API_KEY: "sk-qwen" })).toEqual({
        apiKey: "sk-qwen",
        source: "env",
        detail: "QWEN_API_KEY",
      })
    } finally {
      key.cleanup()
    }
  })

  test("key file is trimmed, unquoted, and blank lines are skipped", () => {
    const key = tempFile("key", '\n  "sk-file-key"  \nsecond line ignored\n')
    try {
      expect(readKeyFile(key.file)).toBe("sk-file-key")
      expect(resolveCredential({ apiKeyFile: key.file, keychainService: false, legacyHapiSettings: false }, {})).toEqual({
        apiKey: "sk-file-key",
        source: "file",
        detail: key.file,
      })
    } finally {
      key.cleanup()
    }
  })

  test("returns undefined when nothing is configured", () => {
    const missing = path.join(os.tmpdir(), `qwen-live-missing-${crypto.randomUUID()}`)
    expect(resolveCredential({ apiKeyFile: missing, keychainService: false, legacyHapiSettings: false }, {})).toBeUndefined()
  })

  test("legacy HAPI settings are parsed when present", () => {
    const file = tempFile("settings.json", JSON.stringify({ providerCredentials: { DASHSCOPE_API_KEY: "sk-hapi" } }))
    try {
      expect(readHapiSettings(file.file)).toBe("sk-hapi")
    } finally {
      file.cleanup()
    }
    expect(readHapiSettings(path.join(os.tmpdir(), `missing-${crypto.randomUUID()}.json`))).toBeUndefined()
  })

  test("default key file lives under the OpenCode config directory", () => {
    expect(defaultKeyFile({}, "/home/u")).toBe(path.normalize("/home/u/.config/opencode/qwen-live.key"))
    expect(defaultKeyFile({ XDG_CONFIG_HOME: "/x/cfg" }, "/home/u")).toBe(path.normalize("/x/cfg/opencode/qwen-live.key"))
  })
})
