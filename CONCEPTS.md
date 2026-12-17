# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning.

## Input path sandbox

Caller-supplied **local file paths** for reading (all `analyze_*` tools, `generate_image` reference images, `generate_video` frames) must resolve inside `OPENROUTER_INPUT_DIR` (fallback: `OPENROUTER_OUTPUT_DIR`, then `cwd`) via `resolveInputPath`. Traversal, symlink escapes and secret-named files (`.env*`, keys, `.git`) return `UNSAFE_PATH`. Implemented in `src/io/sandbox.ts`.

## Output path sandbox

Caller-supplied **save paths** for writing generated media must resolve inside `OPENROUTER_OUTPUT_DIR` (default `cwd`) via `resolveOutputPath`; the job state directory is refused. Writes go through a temp file and atomic rename (`writeAtomic`). Same `OPENROUTER_ALLOW_UNSAFE_PATHS=1` process-env bypass as the input sandbox.

## Media loading

`loadMedia` in `src/io/media.ts` accepts a path, `http(s)` URL or base64 `data:` URL. Every source is byte-capped before upload and magic-byte sniffed (`sniff`) to prove it matches the requested kind (`image`, `audio`, `video`). Undecodable bytes are never uploaded. `optimizeImage` resizes over-large images through `Bun.Image` and re-encodes them as JPEG; small common formats pass through unchanged.

## Binary tool result policy

When a generate tool sets **`save_path`**, the MCP response is **text-only** with the saved path — no inline base64. Without `save_path`, small images and audio are inline (default cap 1 MiB; env `OPENROUTER_MAX_INLINE_*_BYTES`). Anything over the cap, and every video, is saved under `<output root>/openrouter-output/` so paid output is never discarded. Implemented in `src/results.ts`.

## Tool registry

Each tool is a `defineTool()` spec (`src/tools/*.ts`) carrying name, hidden aliases, field aliases, title, description, zod input schema, icon, annotations and a handler. `src/server.ts` builds `tools/list` JSON Schema from the zod schema, validates input and dispatches by map lookup. Handlers return `ToolOutput` (`text`, `data`, `blocks`, `meta`) or throw `ToolError`.

## ErrorCode

Closed taxonomy in `src/errors.ts` (`INVALID_INPUT`, `UNSAFE_PATH`, `UPSTREAM_HTTP`, `OUTCOME_UNKNOWN`, `JOB_FAILED`, …). Every tool error carries `_meta.code` for agent routing, plus optional `retryable`, `retry_after_seconds`, `suggestions` and `upstream` details.

## Endpoint classes

The single upstream client (`src/upstream/client.ts`) classifies calls:

- **`read`** — idempotent GET (`/models`, `/key`, polls); retried on transient failures.
- **`download`** — idempotent binary GET; retried, byte-capped.
- **`paid`** — synchronous POST that bills on success (chat, analyze, embeddings, rerank, decisions, images, speech, transcription). Retried only when provably not accepted (e.g. connection refused, 429).
- **`submit`** — POST that starts a billed job (video). Same retry rule; an ambiguous failure returns `OUTCOME_UNKNOWN`.

## Durable async chat completion

`start_chat_completion` starts work in the background and returns a ULID-style `chat_…` `job_id` immediately. State lives in one JSON file per job under the per-user state directory (`OPENROUTER_STATE_DIR`, default `~/.local/state/openrouter-mcp/jobs`), written atomically with an owner lease. A running job whose lease expired becomes `outcome_unknown` and is **never re-run**, because the request may already have been billed. `get_chat_completion_status` polls or cancels; cancel stops waiting but upstream may still bill.

## Model catalog

In-memory `Map` keyed by lowercase model id (`src/upstream/catalog.ts`), loaded lazily from paginated `GET /models?output_modalities=all`, refreshed at most once per TTL with single-flight, and served stale (marked `_meta.catalog`) if a refresh fails. Routing suffixes (`:nitro`, `:floor`, `:exacto`, `:online`) are stripped; catalog variants such as `:free` and `:batch` are kept.

## Model suffixes

OpenRouter routing suffixes appended to model slugs: `:nitro` (fastest), `:floor` (cheapest), `:exacto` (tool accuracy), `:online` (legacy web search; use the `web_search` tool option). `:free` and `:batch` select separate catalog entries.

## Provider routing

Per-request or env-level control over which OpenRouter providers handle a call: `sort`, `only`/`ignore`, `order`, `quantizations`, `require_parameters`, `data_collection`, `allow_fallbacks`, and more. Env defaults in `src/config.ts` (`OPENROUTER_PROVIDER_*`), merged under the per-call `provider` object.

## Response caching

`cache`, `cache_ttl`, `cache_clear` parameters map to `X-OpenRouter-Cache*` HTTP headers. `OPENROUTER_CACHE_RESPONSES=true` enables caching server-wide. Cache hits cost zero tokens.

## Web search

`web_search: true` or `{ max_results, allowed_domains, excluded_domains }` on chat tools adds the `openrouter:web_search` server tool. Results are untrusted content and conversations using it are tagged `_meta.content_is_untrusted`.

## Structured output

`response_format` on `chat_completion` accepts `{ "type": "json_object" }` or a JSON schema. Tool schemas are derived from zod and advertised in `tools/list`; results can include `structuredContent`.

## Decisions (System One)

`decide` calls `POST /decisions`. Models such as `typesafe/jev-1.13` return calibrated probabilities: `noul` (yes/no), `choice` (option probabilities) or `score` (per-level probabilities). Each question carries `instructions` and optional `criteria`.

## SSRF guard

`src/io/fetch-guard.ts` blocks private/reserved IPv4/IPv6 ranges (loopback, link-local, RFC1918, CGNAT, multicast, reserved, IPv6 ULA, NAT64/embedded IPv4, documentation) using the resolved address, pins the socket to the validated IP, re-checks redirects, caps bytes after decompression, and rejects URL credentials. Used for all caller-supplied URLs and remote generated-media downloads on foreign hosts.
