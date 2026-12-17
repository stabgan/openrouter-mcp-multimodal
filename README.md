<p align="center">
  <img src="assets/logo.png" alt="OpenRouter MCP Multimodal — MCP server for chat, vision, audio, and video AI tools" width="128" height="128" />
</p>

<h1 align="center">OpenRouter MCP Multimodal</h1>

<p align="center">
  <strong>The MCP server for multimodal AI agents.</strong><br/>
  One install · 19 tools · 700+ OpenRouter models · text, vision, audio &amp; video — analysis and generation.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/npm/v/@stabgan/openrouter-mcp-multimodal.svg?label=npm&color=cb3837&logo=npm" alt="npm version" /></a>
  <a href="https://pypi.org/project/mcp-server-openrouter-multimodal/"><img src="https://img.shields.io/pypi/v/mcp-server-openrouter-multimodal.svg?label=pypi&color=3775A9&logo=pypi&logoColor=white" alt="PyPI version" /></a>
  <a href="https://github.com/stabgan/openrouter-mcp-multimodal/releases"><img src="https://img.shields.io/github/v/release/stabgan/openrouter-mcp-multimodal?label=release&color=6366f1" alt="GitHub release" /></a>
  <a href="https://hub.docker.com/r/stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/docker/v/stabgan/openrouter-mcp-multimodal/latest?label=docker&color=2496ed&logo=docker&logoColor=white" alt="Docker version" /></a>
  <a href="https://github.com/stabgan/openrouter-mcp-multimodal/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/stabgan/openrouter-mcp-multimodal/ci.yml?label=ci" alt="CI status" /></a>
  <a href="https://www.apache.org/licenses/LICENSE-2.0"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="Apache 2.0 license" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A51.4-f472b6?logo=bun&logoColor=white" alt="Bun 1.4+" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#install">Install</a> ·
  <a href="#tools">Tools</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#security">Security</a> ·
  <a href="#development">Development</a> ·
  <a href="#releasing">Releasing</a>
</p>

---

## What is this?

**OpenRouter MCP Multimodal** is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that connects AI coding agents (Cursor, Claude Desktop, VS Code, Windsurf, Cline, and others) to [OpenRouter](https://openrouter.ai)'s unified LLM API over stdio.

It is written in TypeScript, runs on **Bun 1.4+**, and ships as one bundled `dist/index.js`. One install covers:

| Capability    | Tools                                                                                   | Highlights |
| :------------ | :-------------------------------------------------------------------------------------- | :--------- |
| **Chat**      | `chat_completion`, `start_chat_completion`, `get_chat_completion_status`                | 700+ models, fallbacks, provider routing, web search, caching, reasoning control, tool calls, structured output, durable async jobs |
| **Vision**    | `analyze_image`, `generate_image`                                                       | Multi-image Q&A; generation via chat or the dedicated `/images` endpoint; reference images |
| **Audio**     | `analyze_audio`, `generate_audio`, `speech_to_text`                                     | Transcription, TTS (chat streaming or `/audio/speech`), STT (`/audio/transcriptions`), diarization/timestamps/keyterms |
| **Video**     | `analyze_video`, `generate_video`, `get_video_status`                                   | Clip Q&A; async text/image-to-video with progress notifications and resumable polling |
| **Embedding** | `embed_text`                                                                            | Single string or batch of up to 256 inputs, optional dimensions and `input_type` |
| **Ranking**   | `rerank_documents`                                                                      | Relevance ranking for RAG |
| **Decisions** | `decide`                                                                                | Calibrated probabilities: `noul` (yes/no), `choice`, `score` |
| **Catalog**   | `search_models`, `get_model_info`, `validate_model`, `get_generation`, `health_check`   | All modalities, pricing, expiration warnings, generation cost, key/credit/session status |

**Hidden aliases** (still callable, not listed to save context tokens): `generate_image_dedicated` → `generate_image`, `text_to_speech` → `generate_audio`, `generate_video_from_image` → `generate_video`.

**Production hardening:** path sandboxes with secret-file deny lists, magic-byte sniffing and size caps, SSRF-guarded remote fetches with pinned DNS, magic-byte-validated media, a single typed HTTP client that never auto-retries an ambiguous paid POST (no double billing), durable file-backed async jobs (`outcome_unknown` instead of silent re-runs), atomic writes, structured errors with `_meta.code`, and 140 network-free tests.

## Quick start

**1. Get an API key** (free tier works) → [openrouter.ai/keys](https://openrouter.ai/keys)

**2. Install Bun** (≥ 1.4.0) → <https://bun.sh>

**3. Run the server**

```bash
export OPENROUTER_API_KEY=sk-or-v1-...
bunx @stabgan/openrouter-mcp-multimodal
```

**4. Add to your MCP client:**

```json
{
  "mcpServers": {
    "openrouter": {
      "command": "bunx",
      "args": ["@stabgan/openrouter-mcp-multimodal"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-..."
      }
    }
  }
}
```

Pin a release: `"args": ["@stabgan/openrouter-mcp-multimodal@6.1.0"]`.

Client config locations: Cursor `.cursor/mcp.json` (project) or Settings → MCP; Claude Desktop `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows); VS Code `.vscode/mcp.json`; Windsurf Settings → MCP.

> **No credits required to start.** Free models work for chat and some vision/analysis. Audio/video generation usually needs credits.

## Install

**This server requires Bun**; there is no Node.js runtime requirement.

| Method | Runtime | Command |
| :--- | :--- | :--- |
| **bunx** (recommended) | Bun 1.4+ | `bunx @stabgan/openrouter-mcp-multimodal` (pin `@6.1.0`) |
| **bun global** | Bun 1.4+ | `bun add -g @stabgan/openrouter-mcp-multimodal`, then `openrouter-multimodal` |
| **uvx / pipx** | Python 3.10+ **and** Bun 1.4+ | `uvx mcp-server-openrouter-multimodal` — thin launcher that runs `bunx @stabgan/openrouter-mcp-multimodal@<launcher version>` |
| **Bun local clone** | Bun 1.4+ | `bun install && bun run build`, then `"command": "bun", "args": ["/path/to/dist/index.js"]` |
| **Docker Hub** | Docker | `docker run --rm -i -e OPENROUTER_API_KEY=... stabgan/openrouter-mcp-multimodal:6.1.0` |
| **GHCR** | Docker | `ghcr.io/stabgan/openrouter-mcp-multimodal:6.1.0` |
| **MCP Registry** | npm or OCI | `io.github.stabgan/openrouter-multimodal` |

### uvx / pipx details

The Python package is a launcher only. It pins the npm package to its own version and sets `OPENROUTER_OUTPUT_DIR` / `OPENROUTER_INPUT_DIR` to your caller directory when unset (bunx itself runs from a temp directory). Override with `OPENROUTER_MCP_NPM_VERSION=6.1.0` or `OPENROUTER_MCP_NPM_SPEC=/path/to/file.tgz`.

```bash
export OPENROUTER_API_KEY=sk-or-v1-...
uvx mcp-server-openrouter-multimodal
# or: pipx run mcp-server-openrouter-multimodal
```

### Docker

Use `-i` (interactive stdio). Avoid `-t` (a TTY corrupts MCP framing on some hosts). Mount a directory if you want generated files to land on your host:

```bash
docker run --rm -i -v "$PWD:/data" -e OPENROUTER_API_KEY=sk-or-v1-... \
  stabgan/openrouter-mcp-multimodal:6.1.0
```

### Claude Code CLI

```bash
claude mcp add openrouter -- bunx @stabgan/openrouter-mcp-multimodal
# project scope:
claude mcp add --scope project openrouter -- bunx @stabgan/openrouter-mcp-multimodal
```

### MCP Inspector

```bash
export OPENROUTER_API_KEY=sk-or-v1-...
bunx @modelcontextprotocol/inspector bunx @stabgan/openrouter-mcp-multimodal
```

## Tools

Every tool's JSON Schema is generated from its zod input schema, and every tool
description states what it is for and when to use another tool.

| Tool | Purpose |
| :--- | :------ |
| `chat_completion` | Sync chat: messages, model fallbacks, sampling, reasoning, tool calls, structured output, web search, provider routing, caching |
| `start_chat_completion` | Start a chat completion in the background; returns `job_id` at once |
| `get_chat_completion_status` | Poll/cancel an async chat job |
| `analyze_image` | Answer a question about one or more images (path, URL, data URL) |
| `generate_image` | Generate images from a prompt, optionally with reference images; `endpoint: auto\|chat\|images` |
| `analyze_audio` | Transcribe/question an audio clip with an audio-capable chat model |
| `generate_audio` | Text to speech via `/audio/speech` or streamed audio-output chat; alias `text_to_speech` |
| `speech_to_text` | Dedicated transcription (`/audio/transcriptions`) |
| `analyze_video` | Question/describe a video |
| `generate_video` | Async text/image-to-video; waits by default, returns `video_id` if still running |
| `get_video_status` | Check a video job and download it when complete |
| `embed_text` | Vector embeddings (single string or array; alias field `texts` → `input`) |
| `rerank_documents` | Rank documents against a query |
| `decide` | Structured decisions with calibrated probabilities |
| `search_models` | Search catalog by text, provider, input/output modalities, free tier |
| `get_model_info` | Full model record plus days until expiration |
| `validate_model` | Cheap model-id existence check |
| `get_generation` | Cost, tokens, provider and latency for a generation id |
| `health_check` | Key status/limit, remaining credit, session spend, catalog age, running jobs, runtime |

### Errors

Failures return `{ isError: true, _meta: { code, … } }` with hints such as `retryable`, `retry_after_seconds`, `suggestions`, and `upstream { status, error_type, limit_source }` when known.

| `_meta.code` | Meaning |
| :--- | :------ |
| `INVALID_INPUT` | Bad or missing arguments |
| `INVALID_CREDENTIALS` | API key rejected (401) |
| `UNSAFE_PATH` | Path outside sandbox, secret file, or blocked host |
| `UNSUPPORTED_FORMAT` | Bytes do not match the required media type |
| `RESOURCE_TOO_LARGE` | File, response or request exceeds a size cap |
| `MODEL_NOT_FOUND` | Model id absent from the catalog |
| `NOT_FOUND` | Other 404 (e.g. unknown job id) |
| `RATE_LIMITED` | Upstream 429; check `retry_after_seconds` |
| `CREDITS_EXHAUSTED` | Upstream 402 or session budget reached |
| `ZDR_INCOMPATIBLE` | Request requires zero data retention the provider cannot offer |
| `UPSTREAM_HTTP` | Other upstream HTTP/response failure |
| `UPSTREAM_TIMEOUT` | Upstream timed out or request cancelled |
| `UPSTREAM_REFUSED` | Request refused (403 / content filter / no output) |
| `OUTCOME_UNKNOWN` | A paid job submit was ambiguous or its owner died — may have been billed; never retried |
| `JOB_FAILED` | Async job or video job failed |
| `JOB_STILL_RUNNING` | Informational state for polling |
| `INTERNAL` | Unexpected local failure |

### Binary tool results

Generate tools accept `save_path`:

| Situation | Result |
| :--- | :--- |
| `save_path` set | File written inside the output sandbox; text pointer only, no inline media |
| No `save_path`, under inline cap | Inline image/audio block plus summary text |
| No `save_path`, over inline cap | Saved under `<output root>/openrouter-output/` — paid output is never dropped |
| Video | Always saved to disk, with or without `save_path` |

Inline caps default to 1 MiB for image and audio (`OPENROUTER_MAX_INLINE_IMAGE_BYTES`, `OPENROUTER_MAX_INLINE_AUDIO_BYTES`). Generated audio and video download caps default to 50 MiB and 256 MiB.

## Configuration

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `OPENROUTER_API_KEY` | **Yes** | — | OpenRouter API key |
| `OPENROUTER_DEFAULT_MODEL` | No | `openrouter/free` | Default chat/analyze model (`DEFAULT_MODEL` is an alias) |
| `OPENROUTER_OUTPUT_DIR` | No | `cwd` | Sandbox root for writes and fallback read root |
| `OPENROUTER_INPUT_DIR` | No | `OUTPUT_DIR` | Sandbox root for local file reads |
| `OPENROUTER_STATE_DIR` | No | per-user state dir | Async job state (`<state>/openrouter-mcp`) |
| `OPENROUTER_ALLOW_UNSAFE_PATHS` | No | unset | `1` disables both path sandboxes (discouraged; process env only) |
| `OPENROUTER_BASE_URL` | No | `https://openrouter.ai/api/v1` | Upstream API root (process env only) |
| `OPENROUTER_SESSION_BUDGET_USD` | No | `0` | Refuse further paid calls past this session spend (0 disables) |
| `OPENROUTER_MAX_TOKENS` | No | unset | Default `max_completion_tokens` for chat |
| `OPENROUTER_LOG_LEVEL` | No | `info` | `error` / `warn` / `info` / `debug` |

See [`.env.example`](./.env.example) for the full list: provider routing defaults,
input/download caps, image optimization, video polling, cache header default, and the
uvx launcher overrides.

**Dotenv policy:** Bun auto-loads `.env` files from the working directory. Only
`OPENROUTER_API_KEY`, default model names and `OPENROUTER_LOG_LEVEL` are accepted from
those files; sandbox, endpoint, budget and limit variables are honoured only from the
real process environment, so a cloned repository's `.env` cannot weaken the server.

## Examples

### Chat

```json
{
  "tool": "chat_completion",
  "arguments": {
    "model": "openrouter/free",
    "messages": [{ "role": "user", "content": "Summarize MCP in one sentence." }]
  }
}
```

Web search uses the OpenRouter server tool:

```json
{
  "tool": "chat_completion",
  "arguments": {
    "messages": [{ "role": "user", "content": "Latest OpenRouter model releases?" }],
    "web_search": { "max_results": 3, "excluded_domains": ["spam.example"] }
  }
}
```

Structured output:

```json
{
  "tool": "chat_completion",
  "arguments": {
    "messages": [{ "role": "user", "content": "Extract name and age from: 'Alice is 30.'" }],
    "response_format": {
      "type": "json_schema",
      "json_schema": {
        "name": "person",
        "schema": {
          "type": "object",
          "properties": { "name": { "type": "string" }, "age": { "type": "integer" } },
          "required": ["name", "age"]
        }
      }
    }
  }
}
```

### Analyze an image

```json
{
  "tool": "analyze_image",
  "arguments": {
    "image": "diagram.png",
    "question": "List every label in this diagram."
  }
}
```

`image` accepts a sandboxed path, an `http(s)` URL or a `data:` URL; `images` adds up to 8 more for comparison. `image_path` still works as an alias.

### Generate an image

```json
{
  "tool": "generate_image",
  "arguments": {
    "prompt": "A red bicycle in a snowy street, watercolor",
    "model": "google/gemini-2.5-flash-image",
    "save_path": "bicycle.png"
  }
}
```

`endpoint: "auto"` picks `/images` for image-only models and chat completions otherwise; set `"images"` or `"chat"` to force one.

### Generate video

```json
{
  "tool": "generate_video",
  "arguments": {
    "model": "google/veo-3.1",
    "prompt": "Ocean waves at sunrise, cinematic drone shot",
    "duration": 4,
    "save_path": "waves.mp4"
  }
}
```

`generate_video` waits up to `max_wait_seconds` (default 600). If the job is still running it returns `video_id`; call `get_video_status` to resume. Submission is billed whether or not the video is collected.

### Embed text

```json
{
  "tool": "embed_text",
  "arguments": {
    "input": ["What is MCP?", "Model Context Protocol enables tool use for LLMs."],
    "model": "openai/text-embedding-3-small",
    "dimensions": 1024
  }
}
```

### Structured decision

```json
{
  "tool": "decide",
  "arguments": {
    "questions": {
      "is_bug": {
        "type": "noul",
        "instructions": "Is this a bug report or a feature request?",
        "criteria": { "true": "Broken or incorrect behavior", "false": "New functionality" }
      }
    },
    "state": "The login button does not respond when clicked on Safari."
  }
}
```

## Security

- **Input sandbox** — local paths must stay inside `OPENROUTER_INPUT_DIR` (fallback `OPENROUTER_OUTPUT_DIR`, then `cwd`). Symlinks resolve before the check. Secret names (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, `credentials*`, `.git/`, `.ssh/`, and similar) are refused.
- **Type and size checks** — every image/audio/video input (path, URL or data URL) is size-capped from `stat`/header before reading and must match its modality by magic bytes. A text file renamed `.png` fails locally with `UNSUPPORTED_FORMAT`; undecodable bytes are never sent upstream.
- **Output sandbox** — `save_path` must stay inside `OPENROUTER_OUTPUT_DIR`, cannot target the job state directory, and is written via temp file + rename. A named file is never also echoed inline.
- **SSRF guard** — remote URLs use a custom HTTP(S) client with DNS resolution checked and pinned to the connection, blocking loopback, RFC1918, link-local, CGNAT, multicast, reserved, IPv6 unique-local/link-local, NAT64/embedded-IPv4 and documentation ranges. Every redirect hop is re-validated and the response is byte-capped after decompression.
- **Money safety** — paid POSTs (chat, embeddings, images, speech, job submits) are retried only when the request provably was not accepted (e.g. connection refused, 429). An ambiguous timeout/reset returns `UPSTREAM_TIMEOUT` / `OUTCOME_UNKNOWN` with `outcome: "unknown"` and is never auto-retried.
- **Durable jobs** — async chat jobs are one JSON file per job, atomically written, with owner leases. A job whose process died is reported `outcome_unknown` and never silently re-run because it may have been billed.
- **Secret redaction** — logger and error messages scrub API keys, Bearer tokens and data URLs. stdout is reserved for MCP JSON-RPC; logs go to stderr.

Report vulnerabilities privately: [SECURITY.md](./SECURITY.md).

## Development

```bash
git clone https://github.com/stabgan/openrouter-mcp-multimodal.git
cd openrouter-mcp-multimodal
bun install
cp .env.example .env   # add OPENROUTER_API_KEY for live tests
bun run build          # bun build src/main.ts --target=bun --outfile dist/index.js
bun run start
```

### Testing

| Command | What it runs |
| :--- | :------- |
| `bun test` | Unit tests (10 files, 140 tests, no network, fast) |
| `bun run test:e2e` | Live E2E smoke against real OpenRouter (`scripts/live-e2e.mjs`; may spend credit) |
| `bun run test:smoke:npm` | Build → `bun pm pack` → install → stdio boot |
| `bun run test:smoke:docker` | Docker image stdio smoke |
| `bun run test:smoke:uvx:local` | Python launcher + local tarball |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run version:check` | Version sync across all manifests |
| `bun run ci` | lint + format:check + typecheck + version:check + build + unit tests |

Tests use a `FakeOpenRouter` that fails on any unqueued request, so nothing reaches the network.

## Releasing

Published artifacts (**npm**, **PyPI/uvx**, **Docker**, **GHCR**) all ship from the **same semver** on a git tag (`vX.Y.Z`). Pushing to `main` runs tests but does **not** publish.

**Normal flow:** land conventional commits on `main` → merge the Release Please PR → tag is created → [`publish.yml`](.github/workflows/publish.yml) publishes everywhere.

**Manual flow:** bump all version files → `bun run version:check` → `bun run ci` → commit → `git tag vX.Y.Z` → `git push origin vX.Y.Z`.

- [`docs/RELEASING.md`](docs/RELEASING.md) — maintainer release guide
- [`AGENTS.md`](AGENTS.md) — instructions for AI coding agents

## Troubleshooting

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Server exits / `OPENROUTER_API_KEY is required` | Missing key | Set `OPENROUTER_API_KEY` in client `env` or shell |
| `bunx: command not found` | Bun not installed or not on PATH | Install Bun 1.4+ and reopen the client |
| `INVALID_CREDENTIALS` / 401 | Bad or revoked key | Regenerate at [openrouter.ai/keys](https://openrouter.ai/keys) |
| `MODEL_NOT_FOUND` | Typo or retired model id | Run `search_models` or `validate_model` |
| `CREDITS_EXHAUSTED` / 402 | No credit or session budget hit | Add credits or raise `OPENROUTER_SESSION_BUDGET_USD` |
| `RATE_LIMITED` / 429 | Provider rate limit | Wait `_meta.retry_after_seconds` |
| `UNSAFE_PATH` | Path outside sandbox or secret file | Put files under `OPENROUTER_INPUT_DIR`; adjust `OPENROUTER_OUTPUT_DIR` |
| `OUTCOME_UNKNOWN` | Paid submit was ambiguous, or job owner died | Check recent generations; resubmit only if you accept a possible duplicate charge |
| No inline media | `save_path` set or over inline cap | Omit `save_path` for inline under the cap, or read the saved file path |
| MCP client shows stale tools | Client cache | Restart the MCP server / reload window after updating the package pin |

## Compatibility

Works with any MCP stdio client. Protocol: MCP 2025-11-25 semantics over a minimal newline-delimited JSON-RPC
stdio transport (backwards-compatible with earlier clients). Runtime: **Bun ≥ 1.4.0**
(native image transform through `Bun.Image`).

## License

Apache 2.0 — see [LICENSE](./LICENSE).

## Contributing

Issues and PRs welcome. Before submitting, run **`bun run ci`** and use
[Conventional Commits](https://www.conventionalcommits.org/) so Release Please can cut
the next release.
