# opencode-qwen-live

**Talk to your OpenCode session out loud — inside OpenCode Desktop — with Qwen realtime voice.**

Say what you want. The Qwen voice model answers, your OpenCode coding session does the work, and you hear how it went.
You can keep typing in the session while the call is on.

[![CI](https://github.com/alvarojfjunior/opencode-qwen-live/actions/workflows/ci.yml/badge.svg)](https://github.com/alvarojfjunior/opencode-qwen-live/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> Adapted from [opencode-gpt-live](https://github.com/malhashemi/opencode-gpt-live) (MIT). Instead of GPT-Live over WebRTC with a native Rust helper, this project uses **Qwen-Audio-Realtime over a single WebSocket** and adds the **OpenCode Desktop GUI** part (composer pill, voice panel, microphone capture, playback). See [NOTICE](NOTICE).

## Features

- **Voice calls on your OpenCode session.** One click on the **🎙 Voz Qwen** pill (or `/voice`) starts a realtime call with the Qwen voice model, bound to the session you are looking at.
- **Optional hands-free conversation.** Use headphones to interrupt a streaming reply by speaking, or choose speakers to mute the mic during playback. Push-to-talk remains the default.
- **It works while you talk.** Requests go to your session's inbox; ask "how is it going?", redirect it mid-task ("steer"), or say "stop" to cancel the current work.
- **Speaks outcomes back.** When the session finishes, fails or is cancelled, the result is announced by voice.
- **Permission handling.** In push-to-talk you can answer "once", "always" or "reject" unless `voicePermissions` is disabled. Hands-free calls always leave permission decisions in OpenCode.
- **Optional call history.** Finished turns can be saved per coding session and quoted as context on the next call.
- **Your key stays on the server.** The API key lives on the OpenCode server side; the desktop window only talks RPC.
- **Qwen only, by design.** Token Plan endpoint by default (`qwen-audio-3.0-realtime-plus`, voice `longanqian`); DashScope endpoints/models can be changed in the options.

## Requirements

- **OpenCode Desktop** with GUI plugin support (contract `1.22`; tested with OpenCode `2.6.6`). The terminal-only UI is not covered — see [Limitations](#limitations).
- An **Alibaba Cloud Model Studio API key**:
  - a **Token Plan** key (`sk-sp-…`) uses the default endpoint `token-plan.ap-southeast-1.maas.aliyuncs.com`;
  - a regular **DashScope** key works with `"host": "dashscope-intl.aliyuncs.com"` (model and voice availability follow DashScope's realtime catalog).
- Microphone and speakers/headphones. **Headphones are recommended** for full duplex.

## Install

The plugin is a local package (not published on npm yet):

```bash
git clone https://github.com/alvarojfjunior/opencode-qwen-live.git
cd opencode-qwen-live
bun install
```

Register the folder in your global OpenCode config `~/.config/opencode/opencode.json` (or `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-qwen-live"]
}
```

OpenCode Desktop asks to enable **Qwen Voice** under **Settings → Extensions → Plugins**. The manifest requests `microphone` for push-to-talk, `server-rpc` for the voice session, and `process` for the optional local audio helper. Desktop asks for all three when enabling the plugin, even if you only use push-to-talk.

> Any change to the GUI files (including comments) changes the plugin's approval hash and Desktop asks again — that is the host's trust model.

## Configure the API key

If you already have `ALIYUN_TOKEN_PLAN_KEY`, set `"tokenPlanOnly": true` to use only that variable and the Singapore Token Plan host. Missing credentials fail closed. Otherwise the server resolves the key in this order (first non-empty wins):

1. plugin option `apiKey` (not recommended in shared configs),
2. environment `DASHSCOPE_API_KEY`, then `QWEN_API_KEY` (of the **OpenCode server process** — restart the service or the app after exporting one),
3. key file: option `apiKeyFile`, or **`~/.config/opencode/qwen-live.key`** (single line; read on every call, no restart needed),
4. **macOS Keychain**: generic password, service `opencode-qwen-live`,
5. legacy HAPI hub settings `~/.hapi/settings.json` (`providerCredentials.DASHSCOPE_API_KEY`).

Recommended — key file:

```bash
install -m 600 /dev/null ~/.config/opencode/qwen-live.key
printf '%s\n' 'sk-sp-your-key-here' > ~/.config/opencode/qwen-live.key
```

or macOS Keychain:

```bash
security add-generic-password -a "$USER" -s opencode-qwen-live -w 'sk-sp-your-key-here'
```

When no key is found, the voice panel shows a warning with the instructions above and a **Tentar novamente** button. You can check the state through RPC too: `qwenlive/status` returns `signedIn` and the key `source` (`option`, `env`, `file`, `keychain` or `hapi`) — never the key itself.

## Usage

1. Open the session you want to work on and click the **🎙 Voz Qwen** pill above the composer (or run `/voice`). The **Voz (Qwen)** panel opens on the right and the call starts; first comes a short spoken greeting.
2. Press **🎙 Falar**, say what you need, then press **Parar e enviar**.

   Examples:
   - "Rode os testes e me diga o que falhou."
   - "Como está indo?" · "Quanto falta?" (checks the coding session)
   - "Não foi isso, use o hook que já existe." (steers the running work)
   - "Para." (cancels the current work)
   - "Pode permitir sempre." / "Rejeita isso." (answers a permission request)
   - "Encerra a chamada." / "Tchau." (hangs up)

3. While the Qwen voice is speaking you can press **Parar áudio**, or start recording directly (playback stops first). **Encerrar** ends the call; closing the window or quitting OpenCode ends it through cleanup/heartbeat.
4. The panel shows the call state, the model/voice, what the coding session is doing, task status and the transcript (your partial transcripts update as you speak).

While a call is active the composer pill reflects its state (`conectando`, `ouvindo`, `pensando`, `falando`, `ativa`).

## Hands-free calls (experimental)

This mode needs a local OpenCode server and Python 3 with [sounddevice](https://python-sounddevice.readthedocs.io/) on Desktop's `PATH`. Check `python.exe -I -c "import sounddevice"` on Windows or `python3 -I -c "import sounddevice"` on macOS/Linux. Install `sounddevice` in that interpreter or a virtual environment on `PATH` if needed. Linux may also need PortAudio. The plugin never installs packages.

Example for Token Plan with Russian labels and replies:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "/absolute/path/to/opencode-qwen-live",
    "options": {
      "handsFree": true,
      "tokenPlanOnly": true,
      "locale": "ru",
      "history": false,
      "log": false,
      "voicePermissions": false
    }
  }]
}
```

1. Open `/voice` or click the microphone pill. With `handsFree` enabled this opens a mode picker. The microphone is still off.
2. Pick **Fones de ouvido** (Наушники) for full duplex or **Alto-falantes** (Колонки) for echo protection. **Por botão** (По кнопке) keeps the original controls and needs no Python. Wait for the microphone indicator, then speak. Continuous calls skip the greeting.
3. Try “Run the tests”, then “How is it going?” With headphones, speak over a reply to interrupt playback. The coding task keeps running until you explicitly cancel it. Permission requests need a manual decision in OpenCode.
4. End with **Encerrar** (Завершить) or `/voice`. Closing the voice tab, switching sessions, hiding the window, losing the server connection or reaching 120 seconds also ends continuous capture.

Continuous calls send microphone audio, tool results and task updates to the configured Alibaba endpoint and use your account quota. Anyone near the microphone could give the agent a task. Use a private space and review your OpenCode permissions. Tasks submitted to OpenCode remain part of its normal session history.

## Configuration reference

Pass options through the object form of the `plugins` entry:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-qwen-live",
      "options": {
        // "apiKey": "sk-sp-...",                    // prefer the key file / Keychain / env
        // "apiKeyFile": "~/secrets/qwen.key",
        // "keychainService": "opencode-qwen-live",  // or false to disable Keychain lookup
        // "legacyHapiSettings": true,               // default true
        "host": "token-plan.ap-southeast-1.maas.aliyuncs.com",
        "model": "qwen-audio-3.0-realtime-plus",
        "voice": "longanqian",
        "instructions": "Responda sempre em português do Brasil, de forma bem curta.",
        // "prompt": "~/my-voice-prompt.md",         // file or folder of .md sections
        "log": true
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `handsFree` | `false` | Offer continuous microphone modes in the panel. Each call requires a selection. |
| `locale` | `"pt"` | `"ru"` for Russian labels, greeting and voice instructions. |
| `tokenPlanOnly` | `false` | Pin credentials to `ALIYUN_TOKEN_PLAN_KEY` and the Singapore Token Plan host. Overrides `host` and all other key sources. |
| `voicePermissions` | `true` for push-to-talk | Set to `false` to leave decisions in OpenCode. Always disabled for continuous capture. |
| `history` | `true` for push-to-talk, `false` for hands-free | Load recent session context, include project name/path, enable `read_coding_session`, and save/reuse voice turns. Disabling it leaves existing records intact. |
| `apiKey` | — | Inline key. Prefer the environment or a key file: plugin options are also visible to the GUI. |
| `apiKeyFile` | `~/.config/opencode/qwen-live.key` | File with the key (single line, quotes stripped). |
| `keychainService` | `opencode-qwen-live` | macOS Keychain service name, or `false` to disable. |
| `legacyHapiSettings` | `true` | Also read the key the HAPI hub saved in `~/.hapi/settings.json`. |
| `host` | `token-plan.ap-southeast-1.maas.aliyuncs.com` | Realtime WebSocket host. Use `dashscope-intl.aliyuncs.com` for regular DashScope keys. |
| `model` | `qwen-audio-3.0-realtime-plus` | Realtime model. |
| `voice` | `longanqian` | System voice: `longanqian`, `longanlingxin`, `longanlingxi`, `longanxiaoxin`, `longanlufeng` (3.0 models). |
| `instructions` | — | Appended to the built-in voice-agent prompt. |
| `prompt` | built-in | Replace the built-in prompt with a Markdown file or a folder of sections (read at the start of every call). |
| `log` | `true` for push-to-talk, `false` for hands-free | Write a per-call JSONL log (transcripts, tasks, tool arguments, errors). Independent of `history`. |

The built-in prompt lives in [`src/server/prompts/qwen/`](src/server/prompts/qwen) and is tuned for the Qwen tool set: concise spoken answers in the user's language (Brazilian Portuguese by default), self-contained briefs, no duplicate delegation, spoken outcomes and permission handling.

## What the voice model can do

Tools exposed to the Qwen voice model (and executed on the server through the coding-session bridge):

| Tool | Purpose |
| --- | --- |
| `message_coding_agent` | Send a task/instruction brief to the coding session (`queue` after current work, or `steer` into the running work). |
| `check_coding_session` | Is the session idle or busy, what it is doing now, queued tasks, its last reply. |
| `read_coding_session` | Read recent conversation turns of the coding session, including tools used. |
| `stop_coding_work` | Cancel the current work. |
| `list_permission_requests` | List pending permission requests. |
| `process_permission_request` | Answer a pending request (`once`, `always`, `reject`, optional note). |
| `end_call` | Hang up after saying goodbye. |

Commands and UI contributions:

| Contribution | Where | What |
| --- | --- | --- |
| Composer pill **🎙 Voz Qwen** | above the composer | Starts/opens the call (reflects state while live). |
| `/voice` command | command palette / slash | Starts or ends the call for the routed session and opens the panel. |
| **Voz (Qwen)** panel | session side region | Controls, VU meter, activity, task status and transcript. |

## How it works

```text
OpenCode Desktop (GUI part: gui/init.ts)
  composer pill · /voice · Voz (Qwen) panel
  Manual: Audio.StartCaptureAsync · Audio.PlayBytesAsync
  Hands-free: supervised Python helper (16 kHz mic / 24 kHz playback)
        │  qwenlive RPC (start, pushTurn, appendAudio, say, alive, stop, status) + events
        ▼
OpenCode Server plugin (src/server/)
  index.ts      RPC handlers, speech queue, tool dispatch, call lifecycle
  qwen.ts       Qwen-Audio-Realtime WebSocket client (key never leaves the server)
  bridge.ts     coding-session bridge: inbox tasks, event stream, outcomes, permissions
  credentials.ts key resolution · prompt.ts prompt loader · log.ts JSONL call log
        │  wss://<host>/api-ws/v1/realtime?model=qwen-audio-3.0-realtime-plus
        ▼
Qwen-Audio-Realtime (Alibaba Cloud Model Studio)
  turn_detection=null or smart_turn_v2 · voice=longanqian · enabled tools
```

One push-to-talk turn:

1. **Falar** → the host records your microphone as raw PCM16 mono 16 kHz in its audio service.
2. **Parar e enviar** → the recording is base64-encoded in slices and sent with the `pushTurn` RPC.
3. The server appends it to the realtime session in ~24 KB frames, sends `input_audio_buffer.commit` and one `response.create`.
4. Qwen streams input transcription partial snapshots (`text`+`stash`), the final transcript, and either audio deltas or a function call (`message_coding_agent`, …).
5. Tool calls are executed after `response.done`; all outputs of the round are returned, then a single follow-up `response.create` makes the model acknowledge or answer by voice.
6. The coding session runs on its own; when its execution succeeds/fails/is cancelled, the bridge announces the outcome through the model, which speaks it. The GUI buffers the reply's PCM16 24 kHz deltas, wraps them in a WAV and plays via the host audio service.

More detail on the wire protocol, event handling and pitfalls (validated against the live API) is in [docs/architecture.md](docs/architecture.md).

## Privacy and cost

- **Key handling**: use an environment variable or a key file to keep credentials out of the GUI. RPC `status` returns only the source. The helper receives PCM over pipes; the three supported key variables are cleared in its environment.
- **Call logs**: when `log` is enabled, JSONL files are written under `~/.local/state/opencode-qwen-live/calls/` (Linux `$XDG_STATE_HOME`, Windows `%LOCALAPPDATA%`) with transcripts, task briefs, tool arguments/results and errors. No audio and no key. Set `"log": false` to disable.
- **Network**: audio and text go to the Alibaba endpoint you configure; the tool bridge stays on your machine. The plugin does not run a tunnel or upload anything else.
- **Billing**: voice and token usage are billed to your Alibaba Cloud account according to your plan. Keep calls focused; end them when done.

## Development

```bash
bun install
bun run check     # tsc (server + GUI) and bun test
bun test          # unit tests (protocol parser, credentials, bridge, prompt)
```

The test suite covers the pure parts: Qwen frame parsing (including the real input-transcription snapshot shape), session.update payload/tool schema, credential resolution order, task outcome logic and the prompt loader. The audio capture/playback and the full call flow depend on OpenCode Desktop and the live Qwen API; they were validated end-to-end (greeting, spoken delegation, task execution and spoken result, typed follow-up, microphone capture and playback) during development.

Layout:

```text
src/server/index.ts        plugin entry (server part): RPC + tools + speech queue
src/server/qwen.ts         Qwen-Audio-Realtime client and frame parser
src/server/bridge.ts       coding-session bridge
src/server/credentials.ts  API key lookup
src/server/prompt.ts       prompt loader (+ prompts/qwen/*.md)
src/server/context.ts      history/speakable helpers
src/server/log.ts          per-call JSONL log
src/shared/rpc.ts          RPC contract (methods + events)
gui/plugin.toml            Desktop GUI manifest (id qwen-live, contract 1.22)
gui/init.ts                microphone/playback/UI (window half)
gui/stream.ts              supervised audio helper and microphone RPC queue
gui/labels.ts              Portuguese and Russian UI strings
test/                      unit tests
```

## Limitations

- **Push-to-talk** buffers a whole turn and reply. Continuous audio uses a separate local process because GUI contract 1.22 exposes microphone bytes only after capture stops.
- **Desktop only.** There is no terminal UI part.
- **One voice catalog.** `qwen-audio-3.0-realtime-plus` on the Token Plan endpoint; other models/hosts are configurable but not tested here.
- **No acoustic echo cancellation.** Speakers mode substitutes silence during playback and for 300 ms afterwards. Use headphones for voice interruption.
- **Platforms:** original push-to-talk testing was on macOS. The hands-free protocol was tested with synthetic speech on Windows. Actual audio devices, Python environments and Desktop builds can vary. Keychain lookup only applies to macOS.

## Credits

- [opencode-gpt-live](https://github.com/malhashemi/opencode-gpt-live) by M. Adel Alhashemi (MIT): session bridge, context helpers, prompt loader and call logger pattern; this plugin started as its port to Qwen.
- [OpenCode](https://opencode.ai) plugin APIs (`@opencode/plugin`, GUI experimental contract 1.22).
- Qwen-Audio-Realtime documentation from Alibaba Cloud Model Studio.

## License

[MIT](LICENSE). See [NOTICE](NOTICE) for upstream attribution. Qwen and Alibaba Cloud are trademarks of their respective owners; this project is not affiliated with or endorsed by Alibaba Cloud, the Qwen team, or the OpenCode project.
