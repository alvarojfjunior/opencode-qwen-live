/**
 * Desktop 1.22 only returns microphone bytes on StopAsync. Run this fixed
 * program under the window's supervision so the devices belong to the caller.
 * Keeping it here also includes it in Desktop's GUI approval hash.
 *
 * stdin: one base64 PCM24k chunk per line, or "-" to clear the playback tail.
 * stdout: 60 ms PCM16k frames prefixed with m (mic) or p (playback), delimited
 * by "!". Pipes may split or combine frames. No network or file I/O.
 */
export const AUDIO_HELPER = `
import base64
import queue
import sys
import threading
import time
import sounddevice as sd

speakers = sys.argv[1] == "speakers"
mic = queue.Queue(maxsize=8)
output = bytearray()
lock = threading.Lock()
echo_until = 0

def render(out, frames, *_):
    global echo_until
    with lock:
        size = min(len(output), frames * 2)
        out[:size] = output[:size]
        del output[:size]
        if size:
            echo_until = time.monotonic() + 0.3
    out[size:] = bytes(frames * 2 - size)

def capture(data, *_):
    with lock:
        playing = bool(output) or time.monotonic() < echo_until
    pcm = bytes(len(data)) if speakers and playing else bytes(data)
    try:
        if mic.full():
            mic.get_nowait()
    except queue.Empty:
        pass
    mic.put_nowait((playing, pcm))

def send():
    while True:
        playing, pcm = mic.get()
        print(("p" if playing else "m") + base64.b64encode(pcm).decode("ascii") + "!", flush=True)

with sd.RawOutputStream(samplerate=24000, channels=1, dtype="int16", blocksize=480, latency="low", callback=render), \\
     sd.RawInputStream(samplerate=16000, channels=1, dtype="int16", blocksize=960, latency="low", callback=capture):
    threading.Thread(target=send, daemon=True).start()
    for line in sys.stdin.buffer:
        data = line.strip()
        if data == b"-":
            with lock:
                output.clear()
        elif data:
            pcm = base64.b64decode(data, validate=True)
            with lock:
                if len(output) + len(pcm) > 30 * 48000:
                    raise RuntimeError("Playback buffer full")
                output.extend(pcm)
`

/** Serialize RPCs. Three 60 ms frames fit in one request without base64 padding. */
export class MicStream {
  private text = ""
  private pending: string[] = []
  private closed = false
  private sending = false
  private readonly send: (audio: string) => Promise<boolean>
  private readonly onFrame: (playing: boolean) => void
  private readonly onFailure: () => void

  constructor(
    send: (audio: string) => Promise<boolean>,
    onFrame: (playing: boolean) => void,
    onFailure: () => void,
  ) {
    this.send = send
    this.onFrame = onFrame
    this.onFailure = onFailure
  }

  close() {
    this.closed = true
    this.pending = []
    this.text = ""
  }

  receive(chunk: string) {
    if (this.closed) return
    this.text += chunk.replace(/[\r\n]/g, "")
    while (!this.closed && this.text.length >= 2562) {
      const frame = this.text.slice(0, 2562)
      this.text = this.text.slice(2562)
      if (!/^[mp][A-Za-z0-9+/]+!$/.test(frame) || this.pending.length >= 12) return this.fail()
      this.onFrame(frame[0] === "p")
      this.pending.push(frame.slice(1, -1))
      if (!this.sending) void this.pump()
    }
  }

  private fail() {
    if (this.closed) return
    this.close()
    this.onFailure()
  }

  private async pump() {
    this.sending = true
    try {
      while (!this.closed && this.pending.length) {
        if (!(await this.send(this.pending.splice(0, 3).join("")))) return this.fail()
      }
    } catch {
      this.fail()
    } finally {
      this.sending = false
    }
  }
}
