import { expect, test } from "bun:test"
import { AUDIO_HELPER, MicStream } from "../gui/stream"

const pcm = "A".repeat(2560)
const frame = `m${pcm}!\r\n`

test("pipe boundaries do not affect frame ordering; backlogged RPCs are batched", async () => {
  const sent: string[] = []
  const states: boolean[] = []
  const stream = new MicStream(
    async (data) => { sent.push(data); return true },
    (playing) => states.push(playing),
    () => { throw new Error("unexpected stream failure") },
  )
  stream.receive(frame.slice(0, 31))
  expect(sent).toEqual([])
  stream.receive(frame.slice(31) + frame + `p${pcm}!` + frame + frame)
  expect(sent).toEqual([pcm])
  await Promise.resolve()
  await Promise.resolve()
  expect(sent).toEqual([pcm, pcm.repeat(3), pcm])
  expect(states).toEqual([false, false, true, false, false])
  stream.close()
  stream.receive(frame)
  expect(sent.length).toBe(3)
})

test("failed RPC, malformed input and sustained backpressure each stop capture once", async () => {
  for (const data of [frame, "x".repeat(2562), frame.repeat(14)]) {
    let failures = 0
    const stream = new MicStream(async () => false, () => {}, () => { failures++ })
    stream.receive(data)
    await Promise.resolve()
    stream.receive(frame)
    await Promise.resolve()
    expect(failures).toBe(1)
  }
})

// Substitute both audio devices. This runs the shipped code without opening a
// microphone, loading sounddevice, playing sound or using any credentials.
const python = Bun.which(process.platform === "win32" ? "python.exe" : "python3")
test.skipIf(!python)("helper plays a delta, clears the tail and gates echo only on speakers", () => {
  const harness = `
import sys, types, threading, contextlib
def stream(**opts):
    return contextlib.nullcontext()
sys.modules["sounddevice"] = types.SimpleNamespace(RawInputStream=stream, RawOutputStream=stream)
threading.Thread.start = lambda self: None
def lines():
    yield base64.b64encode(b"X" * 1920)
    out = bytearray(960)
    render(out, 480)
    assert out == b"X" * 960
    capture(b"Y" * 1920)
    assert mic.get_nowait() == (True, (b"\\0" if speakers else b"Y") * 1920)
    yield b"-"
    render(out, 480)
    assert out == bytes(960)
    time.monotonic = lambda: echo_until + 1
    capture(b"Z" * 1920)
    assert mic.get_nowait() == (False, b"Z" * 1920)
sys.stdin = types.SimpleNamespace(buffer=lines())
`
  for (const mode of ["headphones", "speakers"]) {
    const result = Bun.spawnSync([python!, "-I", "-B", "-c", harness + AUDIO_HELPER, mode])
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
  }
})
