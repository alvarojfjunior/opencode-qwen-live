/**
 * Resolves the Alibaba Cloud Model Studio API key for the server part.
 *
 * The key never leaves the OpenCode server process: the desktop GUI talks to
 * the realtime session only through the plugin RPC.
 *
 * With tokenPlanOnly, use only ALIYUN_TOKEN_PLAN_KEY. Otherwise, first non-empty wins:
 *   1. plugin option `apiKey`
 *   2. environment `DASHSCOPE_API_KEY`, then `QWEN_API_KEY`
 *   3. key file — option `apiKeyFile`, else `~/.config/opencode/qwen-live.key`
 *   4. macOS Keychain (generic password, service `opencode-qwen-live`)
 *   5. legacy HAPI hub settings (`~/.hapi/settings.json` → providerCredentials)
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export type CredentialSource = "option" | "env" | "file" | "keychain" | "hapi"

export interface ResolvedCredential {
  apiKey: string
  source: CredentialSource
  /** Where it came from, for status output: variable name, file path or service. */
  detail: string
}

export interface CredentialOptions {
  /** Pin the account; never fall back to a separate DashScope API key. */
  tokenPlanOnly?: boolean
  /** Key passed inline in the plugin options. Prefer env or key file. */
  apiKey?: string
  /** File holding the key (single line). Relative paths resolve against $HOME. */
  apiKeyFile?: string
  /** macOS Keychain service name. `false` disables Keychain lookup. */
  keychainService?: string | false
  /** Read the key the HAPI hub saved in ~/.hapi/settings.json. Default true. */
  legacyHapiSettings?: boolean
}

export const KEYCHAIN_SERVICE = "opencode-qwen-live"
const KEY_FILE_NAME = "qwen-live.key"
const ENV_VARS = ["DASHSCOPE_API_KEY", "QWEN_API_KEY"] as const

function clean(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  let text = value.trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim()
  }
  return text || undefined
}

/** Default key file: `$XDG_CONFIG_HOME/opencode/qwen-live.key` or `~/.config/opencode/qwen-live.key`. */
export function defaultKeyFile(env: Record<string, string | undefined> = process.env, home = os.homedir()): string {
  const base = clean(env.XDG_CONFIG_HOME) ?? path.join(home, ".config")
  return path.join(base, "opencode", KEY_FILE_NAME)
}

function resolvePath(value: string, home: string): string {
  if (value === "~") return home
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  return path.resolve(value)
}

/** Reads a single-line key file. Returns undefined when missing, unreadable or empty. */
export function readKeyFile(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8")
    const line = text.split(/\r?\n/).map(clean).find(Boolean)
    return line
  } catch {
    return undefined
  }
}

/** Reads the key from the macOS Keychain. Best-effort: returns undefined on any failure. */
export function readKeychain(service: string, account = os.userInfo().username, platform = process.platform): string | undefined {
  if (platform !== "darwin") return undefined
  try {
    const out = execFileSync("security", ["find-generic-password", "-a", account, "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    })
    return clean(out)
  } catch {
    return undefined
  }
}

/** Reads `providerCredentials.DASHSCOPE_API_KEY` from the HAPI hub settings, when present. */
export function readHapiSettings(file = path.join(os.homedir(), ".hapi", "settings.json")): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      providerCredentials?: Record<string, unknown>
    }
    const credentials = parsed?.providerCredentials
    if (!credentials || typeof credentials !== "object") return undefined
    return clean(credentials.DASHSCOPE_API_KEY) ?? clean(credentials.QWEN_API_KEY)
  } catch {
    return undefined
  }
}

/**
 * Resolve the API key and where it came from. `options` are the plugin options
 * from opencode.json(c); environment variables are read from the OpenCode
 * server process — restart the service/app after exporting a new one, or use
 * the key file / Keychain, which are read on every call.
 */
export function resolveCredential(
  options: CredentialOptions = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedCredential | undefined {
  if (options.tokenPlanOnly) {
    const apiKey = clean(env.ALIYUN_TOKEN_PLAN_KEY)
    return apiKey ? { apiKey, source: "env", detail: "ALIYUN_TOKEN_PLAN_KEY" } : undefined
  }
  const fromOption = clean(options.apiKey)
  if (fromOption) return { apiKey: fromOption, source: "option", detail: "plugin options.apiKey" }

  for (const name of ENV_VARS) {
    const value = clean(env[name])
    if (value) return { apiKey: value, source: "env", detail: name }
  }

  const home = os.homedir()
  const file = options.apiKeyFile?.trim()
    ? resolvePath(options.apiKeyFile.trim(), home)
    : defaultKeyFile(env, home)
  const fromFile = readKeyFile(file)
  if (fromFile) return { apiKey: fromFile, source: "file", detail: file }

  if (options.keychainService !== false) {
    const service = typeof options.keychainService === "string" && options.keychainService.trim()
      ? options.keychainService.trim()
      : KEYCHAIN_SERVICE
    const fromKeychain = readKeychain(service)
    if (fromKeychain) return { apiKey: fromKeychain, source: "keychain", detail: `Keychain: ${service}` }
  }

  if (options.legacyHapiSettings !== false) {
    const fromHapi = readHapiSettings()
    if (fromHapi) return { apiKey: fromHapi, source: "hapi", detail: "~/.hapi/settings.json" }
  }

  return undefined
}
