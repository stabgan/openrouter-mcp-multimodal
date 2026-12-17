# Agent instructions

Guidance for AI coding agents (Cursor, Claude Code, Copilot, Kiro, etc.) working in **openrouter-mcp-multimodal**.

## Before you ship

1. Run **`bun run ci`** before claiming work is done — lint, format check, typecheck, version sync, build, and unit tests.
2. Do **not** commit secrets (`.env`, API keys).
3. Keep imports at the top of files — no inline imports unless documented for circular deps.
4. Use exhaustive `switch` with `never` in the default case for TypeScript unions.

## Runtime

The server requires **Bun >= 1.4** (`engines.bun`). Everything is bundled into one
`dist/` with `bun build --target=bun --splitting`; `zod` is a devDependency and ships inside the bundle; the MCP stdio
protocol is handled by a minimal JSON-RPC transport in `src/stdio.ts`. Image decoding uses built-in
`Bun.Image` — there is no `sharp`, no `openai` SDK, and no `dotenv`.

## Architecture at a glance

```
src/main.ts                ← entry: load config, start stdio server, shutdown signals
src/stdio.ts               ← minimal MCP stdio JSON-RPC transport; lazy runtime load on first tool call
src/tool-list.json         ← generated tools/list schemas (scripts/generate-tool-list.ts)
src/instructions.ts        ← model-facing server instructions for tool routing
src/config.ts              ← frozen Config from env; dotenv files may only set an allowlist
src/server.ts              ← callTool validation/execution and service wiring
src/registry.ts            ← Tool / ToolOutput / Services / Ctx types + defineTool()
src/errors.ts              ← ErrorCode taxonomy, ToolError, sanitize, errorResult
src/log.ts                 ← stderr JSON logger with secret redaction (stdout is MCP only)
src/results.ts             ← deliver() inline vs save_path policy, text cap, usageMeta
src/icons.ts               ← SVG data-URI icons
src/version.ts             ← VERSION (must match package.json)
src/io/sandbox.ts          ← resolveInputPath / resolveOutputPath / readInputFile / writeAtomic
src/io/fetch-guard.ts      ← SSRF guard: DNS pinning, private-range blocks, redirect + size caps
src/io/media.ts            ← magic-byte sniff, loadMedia, data URLs, audio/video parts, Bun.Image optimize
src/jobs/store.ts          ← file-per-job async chat store: leases, outcome_unknown, cancellation
src/upstream/client.ts     ← the one HTTP client: endpoint classes, retries, timeouts, errors, SSE
src/upstream/catalog.ts    ← model catalog Map index, single-flight refresh, stale-on-error
src/tools/*.ts             ← one defineTool() spec per tool (schema, description, handler)
```

### Tools (19 listed, 3 hidden aliases)

| Category      | Tools                                                                            |
| :------------ | :------------------------------------------------------------------------------- |
| **Chat**      | `chat_completion`, `start_chat_completion`, `get_chat_completion_status`         |
| **Vision**    | `analyze_image`, `generate_image` (alias `generate_image_dedicated`)             |
| **Audio**     | `analyze_audio`, `generate_audio` (alias `text_to_speech`), `speech_to_text`     |
| **Video**     | `analyze_video`, `generate_video` (alias `generate_video_from_image`), `get_video_status` |
| **Catalog**   | `search_models`, `get_model_info`, `validate_model`, `get_generation`, `health_check` |
| **Embedding** | `embed_text`                                                                     |
| **Ranking**   | `rerank_documents`                                                               |
| **Decisions** | `decide`                                                                         |

### Key patterns

- **One spec per tool.** A `Tool` carries name, aliases, `fieldAliases`, title,
  description, zod `input` schema, icon, annotations (`readOnly`, `writesFiles`), and a
  handler. `tools/list` JSON Schema and validation are both derived from the zod schema.
  Register new tools in `src/tools/index.ts`.
- **Handlers return `ToolOutput`** (`{ text?, data?, blocks?, meta? }`) or throw
  `ToolError`. The router turns throws into `{ isError: true, _meta: { code, … } }`.
  Every error has a stable `_meta.code` from `ErrorCode`.
- **Upstream calls go through `OpenRouter`** with an endpoint class:
  `read` / `download` are idempotent and retried; `paid` and `submit` are POSTs that
  bill and are retried **only** when the request was definitely not accepted. Never
  auto-retry an ambiguous paid POST.
- **Catalog** is a `Map` keyed by lowercase id. `:free` and `:batch` are catalog
  variants; only routing suffixes (`:nitro`, `:floor`, `:exacto`, `:online`) are stripped.
- **Path safety**: all local reads go through `resolveInputPath`/`loadMedia`; all writes
  through `resolveOutputPath` and `writeAtomic`. Inputs are size-capped and
  magic-byte sniffed; `.env*`, keys and `.git` are denied by name. Never bypass.
- **Jobs**: async chat writes one JSON file per job under `OPENROUTER_STATE_DIR`
  (default per-user state dir). A dead owner becomes `outcome_unknown` and is never
  re-run. `save_path` may not target the state directory.
- **Secrets**: the key goes only in the `Authorization` header. Logs and error messages
  pass through `sanitize`. `.env` files may only supply `OPENROUTER_API_KEY`, default
  model names and `OPENROUTER_LOG_LEVEL`; sandbox, base URL and limit flags are read
  from the real process environment only.

## Coding style

- **TypeScript strict mode**, ESM (`"type": "module"`), extensions in imports (`./x.ts`)
- **Prettier**: single quotes, trailing commas, 100 char width, semicolons
- **ESLint**: `@typescript-eslint/recommended` + prettier config
- **Naming**: `defineTool` constants in camelCase; `ErrorCode.SCREAMING_SNAKE`
- **No default exports** — named exports everywhere
- **Tests**: `bun:test`, files at `test/unit/*.test.ts`, shared fake OpenRouter in
  `test/helpers.ts`. No test unless user asks.

## Testing

| Command                        | What it runs                                    | When to use                      |
| :----------------------------- | :---------------------------------------------- | :------------------------------- |
| `bun test`                     | Unit tests (`test/unit`, no network)            | After any code change            |
| `bun run test:e2e`             | Live E2E against real OpenRouter (paid possible) | Release validation              |
| `bun run test:smoke:npm`       | Build → `bun pm pack` → install → boot          | Verify npm package works         |
| `bun run test:smoke:docker`    | Docker image boot test                          | Verify Docker image              |
| `bun run test:smoke:uvx:local` | uvx/pipx launcher test                          | Verify Python launcher           |
| `bun run ci`                   | lint + format:check + typecheck + version:check + build + test | **The one command before shipping** |

Current: **10 test files, 140 tests** (all network-free; `FakeOpenRouter` fails on any
unqueued request).

## Releasing (read this before publishing)

**Full guide:** [`docs/RELEASING.md`](docs/RELEASING.md)

### Short version

| Action                                            | Updates npm/PyPI? | Updates Docker `:latest`? |
| :------------------------------------------------ | :---------------- | :------------------------ |
| Push to `main`                                    | No                | No                        |
| Merge Release Please PR → tag `vX.Y.Z`            | **Yes**           | **Yes**                   |
| Manual `git tag vX.Y.Z && git push origin vX.Y.Z` | **Yes**           | **Yes**                   |

**Normal path:** land conventional commits on `main` → merge the Release Please PR → tag is created automatically → [`publish.yml`](.github/workflows/publish.yml) publishes everywhere.

**Manual path:** bump all version files → `bun run version:check` → test → commit → `git tag vX.Y.Z` → push tag.

### Version files (must all match `package.json`)

- `package.json` / `bun.lock`
- `src/version.ts` (`VERSION`)
- `python/pyproject.toml` / `python/mcp_server_openrouter_multimodal/__init__.py`
- `server.json` (version fields + Docker OCI tag)
- `smithery.yaml` / `.release-please-manifest.json`
- `CHANGELOG.md` (release notes)

Check: **`bun run version:check`**

### Commit messages for Release Please

Use [Conventional Commits](https://www.conventionalcommits.org/):

- `fix: …` — patch release
- `feat: …` — minor release
- `feat!: …` or footer `BREAKING CHANGE:` — major release

## Repo map

| Area                      | Location                                                              |
| :------------------------ | :-------------------------------------------------------------------- |
| Entry + stdio transport   | `src/main.ts`                                                         |
| Config                    | `src/config.ts`                                                       |
| Tool registry + dispatch  | `src/registry.ts`, `src/server.ts`, `src/tools/index.ts`              |
| Tool specs                | `src/tools/*.ts`                                                      |
| OpenRouter HTTP client    | `src/upstream/client.ts`                                              |
| Model catalog             | `src/upstream/catalog.ts`                                             |
| Error taxonomy            | `src/errors.ts`                                                       |
| Path sandbox              | `src/io/sandbox.ts`                                                   |
| SSRF / fetch guards       | `src/io/fetch-guard.ts`                                               |
| Media sniff / image       | `src/io/media.ts`                                                     |
| Async job store           | `src/jobs/store.ts`                                                   |
| Result delivery + caps    | `src/results.ts`                                                      |
| Structured logger         | `src/log.ts`                                                          |
| Tool icons                | `src/icons.ts`                                                        |
| Tests                     | `test/unit/`, `test/helpers.ts`                                       |
| Python uvx launcher       | `python/mcp_server_openrouter_multimodal/`                            |
| MCP registry manifest     | `server.json`                                                         |
| Security policy           | `SECURITY.md`                                                         |
| Strategy & vision         | `STRATEGY.md`                                                         |
| Domain glossary           | `CONCEPTS.md`                                                         |
| Smoke / live scripts      | `scripts/smoke-*.mjs`, `scripts/live-*.mjs`                           |
| CI                        | `.github/workflows/ci.yml`                                            |
| Publish                   | `.github/workflows/publish.yml`                                       |
| Release automation        | `.github/workflows/release-please.yml`                                |

## Adding a new tool

1. Add a `defineTool({...})` export in `src/tools/<area>.ts` (zod input schema, bounded
   strings/arrays, description, handler).
2. Export it from `src/tools/index.ts`.
3. Use the shared schema pieces in `src/tools/shared.ts` (`modelId`, `provider`,
   `savePath`, `cacheOptions`) and `chatComplete` for chat-shaped calls.
4. Any local file input must go through `loadMedia`; any generated bytes through `deliver`.
5. Any upstream call must go through `OpenRouter` with the correct endpoint class.
6. Run `bun run ci`.

## Do not

- Push to `main` and assume npm/PyPI updated — they only publish on **version tags**.
- Bump version in only one file — CI will fail `version:check`.
- Create git commits or tags unless the user asked you to release.
- Bypass the path sandbox (`resolveInputPath` / `resolveOutputPath`) for local file access.
- Trust `.env` for security flags — the allowlist in `src/config.ts` is deliberate.
- Retry an ambiguous `paid` or `submit` request.
- Add inline imports unless there's a documented circular dependency reason.
- Remove or weaken SSRF guards in `src/io/fetch-guard.ts`.
