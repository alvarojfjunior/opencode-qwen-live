import { expect, test } from "bun:test"
import path from "node:path"

// Bundle the actual window entry with Desktop's two virtual modules stubbed
// locally. This keeps @opencode/plugin intact for the server tests.
async function windowEntry() {
  const bundle = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "../gui/init.ts")],
    plugins: [{
      name: "desktop",
      setup(build) {
        build.onResolve({ filter: /^@opencode\/(plugin|ui)$/ }, ({ path }) => ({ path, namespace: "desktop" }))
        build.onLoad({ filter: /.*/, namespace: "desktop" }, ({ path }) => ({
          loader: "js",
          contents: path.endsWith("/plugin")
            ? "export default { defineWindow: setup => setup }"
            : "export default { col: (_, children) => children, row: (_, children) => children, text: text => text, button: spec => spec }",
        }))
      },
    }],
  })
  const code = await bundle.outputs[0].arrayBuffer()
  return (await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))).default
}

type Scope = { server: string; directory: string }
type Button = { key: string; onPress(): void }
type Panel = { render(view: unknown, props: { sessionId: string }): Button[][] }

for (const leaveEarly of [false, true]) {
  test(`project-local RPC stays scoped when switching tabs ${leaveEarly ? "during startup" : "during capture"}`, async () => {
    const setup = await windowEntry()
    const session = { id: "one", directory: "C:\\work\\project A", serverId: "local" }
    let current = session
    const requests: Array<{ method: string; scope: Scope }> = []
    const connect = { Connect: () => ({ Disconnect() {} }) }
    let change!: (s: typeof session) => void
    let dispose!: () => void
    let output!: (stream: string, data: string) => void
    let panel!: Panel
    let killed = false
    const services = {
      App: { VisibilityChanged: connect },
      Sessions: {
        Routed: () => current,
        RoutedChanged: { Connect: (fn: typeof change) => { change = fn } },
      },
      Server: {
        Connected: connect, IsLocal: () => true, OnEvent: () => connect,
        async RpcAsync(_id: string, method: string, _input: unknown, scope: Scope) {
          requests.push({ method, scope })
          return { ok: true, json: { output: { signedIn: true, callID: "call1", handsFree: true, sent: true } } }
        },
      },
      Audio: { Stop() {} },
      Process: { Spawn: () => ({
        Output: { Connect: (fn: typeof output) => { output = fn } },
        Exited: connect, Kill: () => { killed = true },
      }) },
    }
    setup({
      options: { handsFree: true },
      GetService: (name: keyof typeof services) => services[name],
      CreateSignal: () => ({ Fire() {}, Version: () => 0 }),
      AddCommand() {}, AddComposerPill() {}, AddPanel: (value: Panel) => { panel = value },
      Disposing: { Connect: (fn: typeof dispose) => { dispose = fn } },
    })
    try {
      const view = { Memo: (_key: string, _version: string, fn: () => unknown) => fn(), Handler: (fn: unknown) => fn }
      const buttons = panel.render(view, { sessionId: session.id }).flat()
      buttons.find((button) => button?.key === "headphones")!.onPress()
      if (!leaveEarly) {
        await Bun.sleep(0)
        output("stdout", "m" + "A".repeat(2560) + "!\n")
      }
      current = { id: "two", directory: "/another/project", serverId: "other" }
      change(current)
      await Bun.sleep(0)
      const first = { server: "local", directory: session.directory }
      const calls = requests.filter(({ method }) => method !== "status")
      expect(calls.map(({ method }) => method)).toEqual(leaveEarly ? ["start", "stop"] : ["start", "appendAudio", "stop"])
      for (const request of calls) expect(request.scope).toEqual(first)
      expect(requests[0]).toEqual({ method: "status", scope: first })
      expect(requests.find((r) => r.method === "status" && r.scope.server === "other")?.scope.directory).toBe(current.directory)
      expect(killed).toBe(!leaveEarly)
    } finally {
      dispose()
    }
  })
}
