<p align="center">
  <img src="assets/logo.png" alt="OpenRouter MCP Multimodal" width="96" height="96" />
</p>

<h1 align="center">OpenRouter MCP Multimodal</h1>

<p align="center">
  <strong>Lean MCP server on Bun for OpenRouter — 19 sandboxed tools for chat, vision, audio, video, speech, embeddings, rerank and decisions.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/npm/v/@stabgan/openrouter-mcp-multimodal.svg?label=npm&color=cb3837&logo=npm" alt="npm" /></a>
  <a href="https://pypi.org/project/mcp-server-openrouter-multimodal/"><img src="https://img.shields.io/pypi/v/mcp-server-openrouter-multimodal.svg?label=pypi&color=3775A9&logo=pypi&logoColor=white" alt="PyPI" /></a>
  <a href="https://hub.docker.com/r/stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/docker/v/stabgan/openrouter-mcp-multimodal/latest?label=docker&color=2496ed&logo=docker&logoColor=white" alt="Docker" /></a>
  <a href="https://github.com/stabgan/openrouter-mcp-multimodal/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/stabgan/openrouter-mcp-multimodal/ci.yml?label=ci" alt="CI" /></a>
  <a href="https://www.apache.org/licenses/LICENSE-2.0"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache 2.0" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A51.4-f472b6?logo=bun&logoColor=white" alt="Bun 1.4+" /></a>
</p>

<p align="center"><a href="https://github.com/stabgan/launch-video-generation">▶ Watch the 60-second launch film</a></p>

## Quick start

Requires [Bun](https://bun.sh) 1.4+ and an OpenRouter API key ([free tier works](https://openrouter.ai/keys)).

```bash
export OPENROUTER_API_KEY=sk-or-v1-...
bunx @stabgan/openrouter-mcp-multimodal
```

Add it to an MCP client:

```json
{
  "mcpServers": {
    "openrouter": {
      "command": "bunx",
      "args": ["@stabgan/openrouter-mcp-multimodal"],
      "env": { "OPENROUTER_API_KEY": "sk-or-v1-..." }
    }
  }
}
```

Pin a release with `@stabgan/openrouter-mcp-multimodal@6.2.0`. Client config paths: Cursor `.cursor/mcp.json` or Settings → MCP; Claude Desktop `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows); VS Code `.vscode/mcp.json`; Windsurf Settings → MCP.

## Install

| Method                 | Requirements              | Command                                                                                     |
| :--------------------- | :------------------------ | :------------------------------------------------------------------------------------------ |
| **bunx** (recommended) | Bun 1.4+                  | `bunx @stabgan/openrouter-mcp-multimodal` (pin `@6.2.0`)                                    |
| **bun global**         | Bun 1.4+                  | `bun add -g @stabgan/openrouter-mcp-multimodal`, then `openrouter-multimodal`               |
| **uvx / pipx**         | Python 3.10+ and Bun 1.4+ | `uvx mcp-server-openrouter-multimodal` (pin `OPENROUTER_MCP_NPM_VERSION=6.2.0`)             |
| **Docker Hub**         | Docker                    | `docker run --rm -i -e OPENROUTER_API_KEY=... stabgan/openrouter-mcp-multimodal:6.2.0`      |
| **GHCR**               | Docker                    | `ghcr.io/stabgan/openrouter-mcp-multimodal:6.2.0`                                           |
| **Local clone**        | Bun 1.4+                  | `bun install && bun run build`, then `"command": "bun", "args": ["/path/to/dist/index.js"]` |
| **MCP Registry**       | npm or OCI                | `io.github.stabgan/openrouter-multimodal`                                                   |

The uvx launcher pins the npm package to its own version and sets `OPENROUTER_OUTPUT_DIR` / `OPENROUTER_INPUT_DIR` to the caller directory when unset. For Docker, keep `-i` (interactive stdio) and avoid `-t` (a TTY can corrupt MCP framing).

## Tools (19 listed + 3 hidden aliases)

| Category      | Tools                                                                                 |
| :------------ | :------------------------------------------------------------------------------------ |
| **Chat**      | `chat_completion`, `start_chat_completion`, `get_chat_completion_status`              |
| **Vision**    | `analyze_image`, `generate_image`                                                     |
| **Audio**     | `analyze_audio`, `generate_audio`, `speech_to_text`                                   |
| **Video**     | `analyze_video`, `generate_video`, `get_video_status`                                 |
| **Catalog**   | `search_models`, `get_model_info`, `validate_model`, `get_generation`, `health_check` |
| **Retrieval** | `embed_text`, `rerank_documents`, `decide`                                            |

Hidden aliases stay callable without using context tokens: `generate_image_dedicated` → `generate_image`, `text_to_speech` → `generate_audio`, `generate_video_from_image` → `generate_video`. Every tool accepts a JSON Schema derived from its zod input, with bounded strings and arrays. Images, audio and video accept sandboxed paths, URLs or data URLs; generated media uses `save_path`.

Failures return `{ isError: true, _meta: { code, … } }` with hints such as `retryable`, `retry_after_seconds`, `suggestions` and upstream details. Codes: `INVALID_INPUT`, `INVALID_CREDENTIALS`, `UNSAFE_PATH`, `UNSUPPORTED_FORMAT`, `RESOURCE_TOO_LARGE`, `MODEL_NOT_FOUND`, `NOT_FOUND`, `RATE_LIMITED`, `CREDITS_EXHAUSTED`, `ZDR_INCOMPATIBLE`, `UPSTREAM_HTTP`, `UPSTREAM_TIMEOUT`, `UPSTREAM_REFUSED`, `OUTCOME_UNKNOWN`, `JOB_FAILED`, `JOB_STILL_RUNNING`, `INTERNAL`.

### Highlights

- **Chat:** 700+ models, fallbacks, provider routing, web search (`openrouter:web_search`), caching, reasoning effort, tool calls, structured JSON, durable async jobs.
- **Media:** image analysis/generation (chat or `/images`, reference images), audio analysis/TTS/STT (diarization, timestamps, keyterms), video analysis and async text/image-to-video.
- **Retrieval & decisions:** embeddings, reranking, calibrated `noul`/`choice`/`score` decisions.
- **Agent steering:** `initialize` returns routing instructions and every tool description names its use case, defaults and alternatives.
- **Defaults:** TTS uses `hexgrad/kokoro-82m` + `af_alloy` + PCM (returned as WAV); TTS defaults are overridable. Set `save_path` for large outputs; inline media caps are 1 MiB for image/audio.

## Configuration

| Variable                        | Default                        | Purpose                                                |
| :------------------------------ | :----------------------------- | :----------------------------------------------------- |
| `OPENROUTER_API_KEY`            | required                       | OpenRouter API key                                     |
| `OPENROUTER_DEFAULT_MODEL`      | `openrouter/free`              | Default chat/analyze model (`DEFAULT_MODEL` alias)     |
| `OPENROUTER_OUTPUT_DIR`         | `cwd`                          | Sandbox root for writes and fallback reads             |
| `OPENROUTER_INPUT_DIR`          | `OUTPUT_DIR`                   | Sandbox root for local file reads                      |
| `OPENROUTER_STATE_DIR`          | per-user state dir             | Async job state                                        |
| `OPENROUTER_ALLOW_UNSAFE_PATHS` | unset                          | `1` disables path sandboxes (process env only)         |
| `OPENROUTER_BASE_URL`           | `https://openrouter.ai/api/v1` | Upstream API root (process env only)                   |
| `OPENROUTER_SESSION_BUDGET_USD` | `0`                            | Refuse paid calls past this session spend (0 disables) |
| `OPENROUTER_MAX_TOKENS`         | unset                          | Default chat completion token cap                      |
| `OPENROUTER_LOG_LEVEL`          | `info`                         | `error`, `warn`, `info`, `debug`                       |

Use `search_models` with `{"min_context_length":128000,"supported_parameters":["tools","structured_outputs"],"is_open_weight":true}` to filter the catalog before calling a model. Check the selected endpoint for availability.

Both chat tools accept `parallel_tool_calls`, `service_tier`, `cache_control`, `prompt_cache_key` and `prompt_cache_options`. [Prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching) reuses input work. The existing `cache` option reuses whole responses. Premium tiers and longer cache writes may cost more. All new controls are opt-in.

For [web search](https://openrouter.ai/docs/guides/features/server-tools/web-search), try `"web_search":{"engine":"exa","max_uses":2,"max_total_results":6,"max_characters":1500}`. Native search engines may ignore limits. These settings cannot guarantee a spending ceiling.

For [encrypted inference](https://openrouter.ai/blog/announcements/tee-encrypted-inference/), use a chat model such as `z-ai/glm-5.3-flash:tee` or set `"provider": {"tee": true}`. OpenRouter sees the request before encrypting it for the provider's enclave. Lookup prefers an exact variant and falls back to the base catalog record when needed. The request can fail if no eligible endpoint is available.

See [`.env.example`](./.env.example) for input/output caps, image quality, video polling, provider routing defaults and uvx overrides. Bun auto-loads `.env`, but only `OPENROUTER_API_KEY`, default model names and `OPENROUTER_LOG_LEVEL` may come from a dotenv file; sandbox roots, endpoint settings and limits are read only from the real process environment.

## Security

- **Path sandbox:** local reads must stay inside `OPENROUTER_INPUT_DIR`; writes inside `OPENROUTER_OUTPUT_DIR`; secret-named files (`.env*`, keys, `.git`, `.ssh`, …) are refused and symlinks are resolved first. `save_path` cannot target the job state directory.
- **Media validation:** every input is size-capped and magic-byte sniffed; undecodable images are rejected locally and never uploaded.
- **SSRF guard:** remote media fetches use pinned DNS, block private/loopback/link-local/multicast/reserved ranges, re-check redirects and cap decompressed bytes. The API key is only sent to the configured OpenRouter origin.
- **Money safety:** paid POSTs are retried only on provably unsent failures (e.g. connection refused, 429); ambiguous timeouts return `UPSTREAM_TIMEOUT`/`OUTCOME_UNKNOWN` and are never auto-retried. Session budgets serialize paid calls so concurrent requests cannot overshoot.
- **Jobs & secrets:** async jobs are atomic file-per-job records with owner leases and `outcome_unknown` recovery; `.env` allowlist and log/error redaction keep secrets local. stdout is reserved for MCP; logs go to stderr.

Published advisories: [GHSA-3q7p-736f-x44v](https://github.com/stabgan/openrouter-mcp-multimodal/security/advisories/GHSA-3q7p-736f-x44v) (fixed in 4.5.2) and [GHSA-cc4g-q6g3-6549](https://github.com/stabgan/openrouter-mcp-multimodal/security/advisories/GHSA-cc4g-q6g3-6549) (fixed in 4.7.0). Report privately via [SECURITY.md](./SECURITY.md).

## Supply chain

- **npm:** OIDC trusted publishing with `--provenance` attestations.
- **PyPI:** Trusted Publishing with PEP 740 attestations and attached wheel/sdist in the GitHub Release.
- **Docker:** build provenance and SBOM attestations, plus keyless cosign signatures on the multi-arch index.
- **Release assets:** build provenance attestations for `dist/` and Python distributions, and a CycloneDX repository SBOM (`sbom.cdx.json`).
- **v6.1.0 image digest (Docker Hub and GHCR, linux/amd64 + linux/arm64):** `sha256:72f233a1cfbf0412f7fb9c972ac2f18d0b7b2ed357537149521a900301af0bf1`.

```bash
cosign verify stabgan/openrouter-mcp-multimodal@sha256:72f233a1cfbf0412f7fb9c972ac2f18d0b7b2ed357537149521a900301af0bf1
gh attestation verify dist/index.js --repo stabgan/openrouter-mcp-multimodal
```

Release workflow: [`publish.yml`](.github/workflows/publish.yml); details: [`docs/RELEASING.md`](docs/RELEASING.md). Optional live smoke: [`.github/workflows/live-smoke.yml`](.github/workflows/live-smoke.yml) (manual dispatch, free model only, $0.02 cap, 32 tokens).

## Performance & design

- **~17 ms** median initialize + `tools/list` (from ~47 ms before 6.1): minimal newline-delimited JSON-RPC stdio transport, schema list precomputed at build time, and lazy loading of tools and runtime on the first tool call.
- **Split Bun bundle**: 56 KB entry plus lazy chunks, no runtime dependencies; `bun run build` takes ~11 ms. Docker uses `oven/bun:1.4-alpine`, non-root.
- **Catalog**: disk-backed model cache with stale-while-revalidate loads in ~1 ms warm instead of a network `/models` round trip.
- **Verification**: 159 network-free unit/property tests in 10 files, 4 official MCP client compatibility tests, a benchmark guard, smoke tests and an opt-in live smoke.

## Adoption

<p align="center">
  <a href="https://www.npmjs.com/package/@stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fstabgan%2Fopenrouter-mcp-multimodal%2Fmetrics%2Fmetrics%2Fbadges%2Fnpm.json" alt="npm all-time downloads" /></a>
  <a href="https://pypi.org/project/mcp-server-openrouter-multimodal/"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fstabgan%2Fopenrouter-mcp-multimodal%2Fmetrics%2Fmetrics%2Fbadges%2Fpypi.json" alt="PyPI all-time downloads" /></a>
  <a href="https://hub.docker.com/r/stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/docker/pulls/stabgan/openrouter-mcp-multimodal.svg?label=docker%20pulls%20%C2%B7%20all-time&color=2496ed&logo=docker&logoColor=white" alt="Docker Hub all-time pulls" /></a>
  <a href="https://hub.docker.com/r/stabgan/openrouter-mcp-multimodal"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fstabgan%2Fopenrouter-mcp-multimodal%2Fmetrics%2Fmetrics%2Fbadges%2Ftotal.json" alt="total downloads" /></a>
</p>

Live counters from the [`metrics` branch](https://github.com/stabgan/openrouter-mcp-multimodal/tree/metrics/metrics), snapshot **2026-12-17**:

| Channel             |   All-time |           Last 30 days |
| :------------------ | ---------: | ---------------------: |
| npm                 |     23,726 |                  2,395 |
| PyPI                |      8,990 |                    476 |
| Docker Hub pulls    |     33,404 |                      — |
| **Total downloads** | **66,120** | **2,871** (npm + PyPI) |

**105 stars · 30 forks · 124 Docker tags · 31 npm versions · latest 6.1.0.** Daily collection is automated by [`.github/workflows/metrics.yml`](.github/workflows/metrics.yml); npm + PyPI daily series over the last 90 complete days (Sep 18–Dec 16) total **11,825** downloads.

## Development

```bash
git clone https://github.com/stabgan/openrouter-mcp-multimodal.git
cd openrouter-mcp-multimodal
bun install
cp .env.example .env       # add OPENROUTER_API_KEY for live checks
bun run build
```

| Command                        | What it runs                                                                                                      |
| :----------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| `bun run ci`                   | lint, format check, typecheck, version sync, build, unit/property tests, MCP compatibility tests, benchmark guard |
| `bun test`                     | Unit tests only (fast, no network)                                                                                |
| `bun run typecheck`            | `tsc --noEmit`                                                                                                    |
| `bun run version:check`        | Version sync across manifests and pinned docs                                                                     |
| `bun run test:smoke:npm`       | Build → `bun pm pack` → install → stdio smoke                                                                     |
| `bun run test:smoke:docker`    | Docker image stdio smoke                                                                                          |
| `bun run test:smoke:uvx:local` | Python launcher + local tarball                                                                                   |
| `bun run test:compat`          | Build then official MCP client + raw framing compatibility tests (local mock, no network)                         |
| `bun run bench`                | Startup, bundle-size and build-time regression guard                                                              |
| `bun run test:e2e`             | Live E2E against OpenRouter (may spend credit)                                                                    |
| `bun run test:live`            | Opt-in one-call live smoke: free model, max $0.02 session budget, 32 output tokens                                |

## Releasing

Releases are manual and tag-driven. Land conventional commits on `main`, bump all version files, run `bun run version:check` and `bun run ci`, then push a signed-off tag `vX.Y.Z`; [`publish.yml`](.github/workflows/publish.yml) verifies the tag, builds once, publishes npm (OIDC), PyPI (Trusted Publishing), Docker Hub/GHCR multi-arch images and the GitHub Release, and GitHub Release notes come from [`CHANGELOG.md`](./CHANGELOG.md). See [`docs/RELEASING.md`](./docs/RELEASING.md).

## License

Apache 2.0 — see [LICENSE](./LICENSE). Contributions welcome; run `bun run ci` before opening a PR.
