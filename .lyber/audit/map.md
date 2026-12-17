# Security audit map

Guarantees:
- Only the configured OpenRouter origin receives the API key; it is never forwarded to another origin or emitted in logs/tool errors.
- Local reads stay inside the input sandbox; secret-named files and secret-named path segments are refused; writes stay inside the output sandbox and never enter the job state directory.
- Remote media fetch allows only HTTP(S), refuses credentials, localhost, private/link-local/reserved IPv4/IPv6 forms, validates every redirect and pinned DNS answer, and caps decompressed bytes.
- Inputs are size-capped and magic-byte sniffed; undecodable images are refused before upload; paid output is never silently discarded.
- Paid calls retry only provably unsent failures; ambiguous paid/submit requests are never retried; the session budget serializes paid calls and refuses calls at/over budget.
- Async chat jobs use unguessable ids, live in the state directory, cannot be targeted by save_path, and a dead owner becomes outcome_unknown and is never rerun.
- Dotenv files may supply only the API key, default model names and log level; sandbox roots, endpoint settings and limits come from the real process environment.
- Tool inputs are zod-validated and aliases are canonicalized before handlers run.

Roles: local MCP client, maintainer running scripts/CI, untrusted model/tool output, untrusted remote media, process environment/dotenv, local filesystem.

Surfaces: ai-agents, messaging, data, infrastructure, resources, paid-ai-apis.

Families: access, money, data that leaves, dangerous calls, configuration in code.

Flows: configure -> initialize -> tools/list -> tool call; media load -> validate -> paid request -> deliver/save; paid submit -> poll -> download -> charge; start job -> poll -> cancel/complete; publish tag -> build -> publish -> release.

Baseline: `bun test test/unit` pass (159 tests, 10 files); `PYTHONPATH=python python3 -m unittest discover -s python/tests` pass (9 tests). Final audit proof run: 10 pass.

| Entry point | Who may call it | Touches | Enforced by | Status |
| --- | --- | --- | --- | --- |
| `stdio initialize/tools/list/ping` | local MCP client | `src/main.ts`, `src/stdio.ts`, generated tool list | local process stdio; no auth boundary | sound: minimal JSON-RPC framing at src/stdio.ts:114 |
| `stdio tools/call` dispatch | local MCP client | `src/stdio.ts`, `src/server.ts`, tool handlers | zod parse in `callTool`; tool lookup | sound: tool lookup and zod validation at src/stdio.ts:80, src/server.ts:75 |
| `env: process environment + dotenv` | process owner / cloned repository | `src/config.ts` | dotenv allowlist in `withoutDotenvSecrets` | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `chat_completion` | local MCP client | `src/tools/chat.ts`, `src/tools/shared.ts`, `src/upstream/client.ts`, `src/results.ts` | zod input/refine; `OpenRouter` origin check; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `start_chat_completion` | local MCP client | `src/tools/chat.ts`, `src/jobs/store.ts`, `src/upstream/client.ts` | zod input; `JobStore` lease/id checks; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `get_chat_completion_status` | local MCP client | `src/tools/chat.ts`, `src/jobs/store.ts` | job id regex; state-dir containment; random job id | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `analyze_image` | local MCP client | `src/tools/image.ts`, `src/io/media.ts`, `src/io/sandbox.ts`, `src/io/fetch-guard.ts`, `src/tools/shared.ts` | media cap/sniff/decode; sandbox; SSRF guard | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `generate_image` (`generate_image_dedicated`) | local MCP client | `src/tools/image.ts`, `src/io/media.ts`, `src/io/sandbox.ts`, `src/io/fetch-guard.ts`, `src/results.ts` | sandbox path; image decode; SSRF guard; budget gate; output cap | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `analyze_audio` | local MCP client | `src/tools/audio.ts`, `src/io/media.ts`, `src/io/sandbox.ts`, `src/io/fetch-guard.ts` | media cap/sniff; sandbox; SSRF guard | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `generate_audio` (`text_to_speech`) | local MCP client | `src/tools/audio.ts`, `src/io/media.ts`, `src/results.ts`, `src/upstream/client.ts` | sandbox path; output caps; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `speech_to_text` | local MCP client | `src/tools/audio.ts`, `src/io/media.ts`, `src/upstream/client.ts` | media cap/sniff; sandbox; SSRF guard; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `analyze_video` | local MCP client | `src/tools/video.ts`, `src/io/media.ts`, `src/io/sandbox.ts`, `src/io/fetch-guard.ts` | media cap/sniff; sandbox; SSRF guard | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `generate_video` (`generate_video_from_image`) | local MCP client | `src/tools/video.ts`, `src/io/media.ts`, `src/results.ts`, `src/upstream/client.ts` | sandbox path; image decode; budget gate; same-origin poll | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `get_video_status` | local MCP client | `src/tools/video.ts`, `src/results.ts`, `src/upstream/client.ts` | video id regex; same-origin poll; output path check | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `search_models` | local MCP client | `src/tools/catalog.ts`, `src/upstream/catalog.ts` | bounded zod search; catalog map | sound: bounded query and Map catalog at src/tools/catalog.ts:47-71 |
| MCP tool `get_model_info` | local MCP client | `src/tools/catalog.ts`, `src/upstream/catalog.ts` | modelId schema; catalog lookup | sound: modelId cap and Map lookup at src/tools/catalog.ts:82-96 |
| MCP tool `validate_model` | local MCP client | `src/tools/catalog.ts`, `src/upstream/catalog.ts` | modelId schema; catalog lookup | sound: modelId cap and Map lookup at src/tools/catalog.ts:106-120 |
| MCP tool `get_generation` | local MCP client | `src/tools/catalog.ts`, `src/upstream/client.ts` | id length cap; origin check; read endpoint | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `health_check` | local MCP client | `src/tools/catalog.ts`, `src/upstream/client.ts`, `src/jobs/store.ts` | read `/key`; sanitized fields; no prompt data | sound: read /key and selected numeric fields at src/tools/catalog.ts:131-157 |
| MCP tool `embed_text` | local MCP client | `src/tools/embed.ts`, `src/upstream/client.ts` | bounded input; vector validation; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `rerank_documents` | local MCP client | `src/tools/rank.ts`, `src/upstream/client.ts` | bounded input; result index validation; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| MCP tool `decide` | local MCP client | `src/tools/rank.ts`, `src/upstream/client.ts` | bounded input; prototype-key scan; budget gate | sound: fixed, verified by test/unit/audit.security.test.ts:1 |
| Python launcher `python -m mcp_server_openrouter_multimodal` | local user / uvx | `python/mcp_server_openrouter_multimodal/launcher.py` | argv exec, no shell; pinned own version | sound: argv exec without shell at python/mcp_server_openrouter_multimodal/launcher.py:35-39,79-83 |
| CLI `scripts/live-smoke.mjs` | maintainer (manual workflow) | `scripts/live-smoke.mjs`, built server, OpenRouter | manual dispatch + environment; $0.02 budget cap | sound: manual confirm, environment and $0.02 budget at .github/workflows/live-smoke.yml:20-36 and scripts/live-smoke.mjs:20-24 |
| CLI `scripts/live-e2e.mjs` | maintainer | `scripts/live-e2e.mjs`, built server, OpenRouter | explicit opt-in script; live spend warning | sound: default session budget fallback at scripts/live-e2e.mjs:110 |
| CLI `scripts/bench.mjs` | maintainer / CI | `scripts/bench.mjs`, build, child server | CI job; local build only | sound: env bounds at scripts/bench.mjs:17-28; local build only |
| CLI `scripts/smoke-npm-mcp.mjs` | maintainer / CI | local tarball, install, child server | local repo tarball; no live call unless env | lead: tarball path interpolated into execSync at scripts/smoke-npm-mcp.mjs:37; local maintainer script |
| CLI `scripts/smoke-docker-mcp.mjs` | maintainer / CI | local Docker image, child server | local image; no live call | lead: real API key appears in docker run argv at scripts/smoke-docker-mcp.mjs:14-19; local maintainer script |
| CLI `scripts/smoke-uvx-mcp.mjs` | maintainer / CI | Python package build, uvx launch | local package; no live call | lead: default unpinned PyPI/git package with caller env at scripts/smoke-uvx-mcp.mjs:39-64; manual script |
| CLI `scripts/generate-tool-list.ts` | build pipeline | source tools, `src/tool-list.json` | build-time generator; no external input | sound: build-time source generator only at scripts/generate-tool-list.ts:87 |
| CLI `scripts/check-version-sync.mjs` | CI / maintainer | version manifests and pinned docs | comparison only; exits nonzero on mismatch | sound: read-only manifest checks; no external input at scripts/check-version-sync.mjs:1-93 |
| CLI `scripts/changelog-section.mjs` | release workflow | `CHANGELOG.md` | version argument validated against headings | sound: version compared to CHANGELOG headings at scripts/changelog-section.mjs:15-24 |
| CLI `scripts/make-tiny-mp4.mjs` | maintainer | output path, filesystem | developer script writes chosen path | sound: developer-only path write at scripts/make-tiny-mp4.mjs:41-43; no lower-trust caller |
| Workflow `ci.yml` | PR/push main | checkout, Bun, build, tests, Docker | `permissions: contents: read`; no push secrets | sound: contents: read and no publish secrets at .github/workflows/ci.yml:8-10; tests use no real network |
| Workflow `publish.yml` | tag `v*` / dispatch | checkout, build, npm, PyPI, Docker, cosign, release | tag/version verify; OIDC; environment secrets; attestations | lead: tag pusher can publish without protected environment; mutable action/tool tags at .github/workflows/publish.yml:6,24,68,99 |
| Workflow `live-smoke.yml` | manual dispatch on main + confirm | checkout, build, live smoke | confirm input; `live-smoke` environment; $0.02 cap | sound: manual confirm input and live-smoke environment at .github/workflows/live-smoke.yml:12-36; secret gated by repo environment |
| Workflow `metrics.yml` | daily cron + dispatch | metrics branch checkout, harvester, commit/push metrics | contents write; separate metrics branch; public APIs | lead: mutable metrics branch script runs with contents: write and METRICS_TOKEN at .github/workflows/metrics.yml:15-30 |
| Container entry `Dockerfile` | container runtime | `dist/index.js`, env | pinned base digest; non-root app user; read-only root? | sound: nothing to protect, pinned base digest and non-root user in a build-only container |
| Metrics CLI `scripts/harvest-metrics.mjs` (metrics branch) | metrics workflow | public npm/PyPI/Docker/GitHub APIs; metrics files | GH token only for GitHub reads; no shell | sound: nothing to protect, metrics branch script runs outside this checkout; data-only writes |
