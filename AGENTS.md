# Agent instructions

Guidance for AI coding agents working in **openrouter-mcp-multimodal**.

## Before you ship

1. Run **`bun run ci`** before claiming work is done — lint, format check, typecheck, version sync, build, and tests.
2. Do **not** commit secrets (`.env`, API keys).
3. Keep imports at the top of files — no inline imports unless documented for circular deps.
4. Use exhaustive `switch` with `never` in the default case for TypeScript unions.

## Runtime

Bun >= 1.4 (`engines.bun`). Build emits a split Bun bundle in `dist/` (56 KB entry plus lazy chunks); `zod` is a devDependency bundled for validation. There is no Node.js requirement, MCP SDK, `sharp`, `openai` SDK or `dotenv`. `src/stdio.ts` is a minimal MCP JSON-RPC stdio transport; `scripts/generate-tool-list.ts` writes `src/tool-list.json` for fast `tools/list`/`initialize`.

## Architecture

```
src/main.ts              entry: config, stdio, signals
src/stdio.ts             minimal JSON-RPC stdio transport + server instructions; lazy runtime import
src/tool-list.json       generated tools/list schemas (never edit by hand)
src/config.ts            frozen Config; dotenv allowlist
src/errors.ts            ErrorCode, ToolError, sanitize, errorResult, stderr JSON log
src/registry.ts          Tool/ToolOutput/Services/Ctx types + defineTool()
src/server.ts            callTool validation/execution + createServices
src/results.ts           deliver/save_path policy, text cap, usageMeta
src/io/                  sandbox.ts | fetch-guard.ts (SSRF) | media.ts (sniff/load/optimize)
src/jobs/store.ts        file-per-job async chat store (leases, outcome_unknown)
src/upstream/            client.ts (retry/timeout/error policy) | catalog.ts (Map + disk cache)
src/tools/               one defineTool() spec per tool; index.ts registers all tools
src/tools/shared.ts      shared schemas, routing, responseMeta, chatComplete
```

### Tools (19 listed, 3 hidden aliases)

Chat: `chat_completion`, `start_chat_completion`, `get_chat_completion_status` · Vision: `analyze_image`, `generate_image` (alias `generate_image_dedicated`) · Audio: `analyze_audio`, `generate_audio` (alias `text_to_speech`), `speech_to_text` · Video: `analyze_video`, `generate_video` (alias `generate_video_from_image`), `get_video_status` · Catalog: `search_models`, `get_model_info`, `validate_model`, `get_generation`, `health_check` · Retrieval: `embed_text`, `rerank_documents`, `decide`.

### Key patterns

- **Tool specs:** every tool is a `defineTool({...})` with zod input, description, icon, annotations and handler. `tools/list` JSON Schema is generated from zod into `src/tool-list.json` during `bun run build`; `tools/index.ts` is the single registry.
- **Handlers** return `ToolOutput` (`text/data/blocks/meta`) or throw `ToolError`. Every error carries `_meta.code`.
- **Upstream calls** go through `OpenRouter` with class `read`/`download`/`paid`/`submit`. Only idempotent classes and provably unsent failures retry; ambiguous paid POSTs never auto-retry.
- **Catalog** is a `Map` keyed by lowercase id with disk cache + stale-while-revalidate; `:free`/`:batch` stay, routing suffixes (`:nitro`, `:floor`, `:exacto`, `:online`) strip.
- **Sandbox:** reads via `resolveInputPath`/`loadMedia`, writes via `resolveOutputPath`/`writeAtomic`; inputs are cap/sniff/decode checked; `.env*`, keys and `.git` denied. Never bypass.
- **Jobs:** async chat state lives in one JSON file per job under the state dir; dead owners become `outcome_unknown` and never re-run. `save_path` cannot target state.
- **Secrets:** the API key goes only in the Authorization header. Logs/errors use `sanitize`. Dotenv may set only API key/default models/log level; sandbox/endpoint/limits come from real process env.

## Coding style

- TypeScript strict, ESM (`"type": "module"`), `.ts` import extensions
- Prettier: single quotes, trailing commas, 100 width, semicolons
- ESLint `@typescript-eslint/recommended` + prettier
- No default exports; named exports everywhere
- Tests: `bun:test` in `test/unit/`; shared fake OpenRouter in `test/helpers.ts`

## Testing

| Command                        | What it runs                                                                                   |
| :----------------------------- | :--------------------------------------------------------------------------------------------- |
| `bun test` / `bun run test`    | Unit and property tests (`test/unit`, no network; 10 files / 159 tests)                        |
| `bun run test:compat`          | Build then official MCP client SDK + raw framing tests (`test/compat`, local mock, no network) |
| `bun run bench`                | Startup, bundle-size and build-time guard                                                      |
| `bun run test:e2e`             | Live E2E against real OpenRouter                                                               |
| `bun run test:live`            | Opt-in live smoke: free model, $0.02 session budget, 32 tokens                                 |
| `bun run test:smoke:npm`       | Build → pack → install → boot                                                                  |
| `bun run test:smoke:docker`    | Docker image boot smoke                                                                        |
| `bun run test:smoke:uvx:local` | uvx launcher smoke                                                                             |
| `bun run ci`                   | lint + format:check + typecheck + version:check + build + test + test:compat + bench           |

Current: **10 test files, 159 tests** in `test/unit` plus **4 compatibility tests** in `test/compat` (network-free; `FakeOpenRouter` fails on unqueued requests). `scripts/bench.mjs` guards startup ≤80 ms, entry ≤64 KB, total bundle ≤400 KB and build ≤3 s. `scripts/live-smoke.mjs` is manual only and capped at $0.02.

## Releasing (manual, tag-driven)

1. Bump `package.json`, `src/version.ts` (`VERSION`), `python/pyproject.toml`, `python/mcp_server_openrouter_multimodal/__init__.py`, `server.json`, `CHANGELOG.md`, and pinned docs (`README.md`, `python/README.md`, `.env.example`).
2. Run `bun run version:check` and `bun run ci`, plus smoke tests.
3. Commit and merge to `main`; tag `vX.Y.Z` and `git push origin vX.Y.Z`.
4. `.github/workflows/publish.yml` verifies the tag, runs `bun run ci` once in the `ci` job, then publishes npm (OIDC + provenance), PyPI (Trusted Publishing + PEP 740 attestations), multi-arch Docker Hub/GHCR images (provenance + SBOM attestations + keyless cosign signatures), a CycloneDX SBOM and build-provenance attestations, and the GitHub Release from `CHANGELOG.md`. Image digests are appended to the release notes and recorded in `docs/RELEASING.md`.

## Repo map

| Area                      | Location                                                                           |
| :------------------------ | :--------------------------------------------------------------------------------- |
| Entry + stdio transport   | `src/main.ts`, `src/stdio.ts`, `src/tool-list.json`                                |
| Registry + execution      | `src/registry.ts`, `src/server.ts`, `src/tools/index.ts`                           |
| Tool specs                | `src/tools/*.ts`                                                                   |
| Upstream client + catalog | `src/upstream/client.ts`, `src/upstream/catalog.ts`                                |
| Config + errors + logging | `src/config.ts`, `src/errors.ts`                                                   |
| Sandbox + SSRF + media    | `src/io/sandbox.ts`, `src/io/fetch-guard.ts`, `src/io/media.ts`                    |
| Async jobs + results      | `src/jobs/store.ts`, `src/results.ts`                                              |
| Tests                     | `test/unit/` (incl. properties), `test/compat/protocol.test.ts`, `test/helpers.ts` |
| Bench + live smoke        | `scripts/bench.mjs`, `scripts/live-smoke.mjs`, `.github/workflows/live-smoke.yml`  |
| Python uvx launcher       | `python/mcp_server_openrouter_multimodal/`                                         |
| Release/publish           | `.github/workflows/ci.yml`, `.github/workflows/publish.yml`, `docs/RELEASING.md`   |
| Docs/policy               | `README.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/RELEASING.md`                    |

## Adding a new tool

1. Add a `defineTool({...})` export in `src/tools/<area>.ts` using bounded zod inputs and the shared pieces in `src/tools/shared.ts`.
2. Export it from `src/tools/index.ts`.
3. Use `loadMedia` for local inputs and `deliver` for generated bytes; route upstream calls through `OpenRouter` with the correct endpoint class.
4. Run `bun run ci` (it regenerates `src/tool-list.json` during build).

## Do not

- Push to `main` and expect npm/PyPI/Docker to update — only version tags publish.
- Bump version in only one file — `version:check` will fail.
- Bypass path sandbox, weaken SSRF guards, or trust `.env` for security flags.
- Retry an ambiguous `paid` or `submit` request.
- Commit secrets (`.env`, API keys).
