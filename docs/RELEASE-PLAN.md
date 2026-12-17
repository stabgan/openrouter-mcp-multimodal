# Release plan — 6.1.0

Status: performance and steering release in progress.

## Scope

This release ships the leaner stdio transport, faster startup/builds, stronger tool routing descriptions and refreshed release artifacts on top of 6.0.0.
It is a minor release: tool names and schemas stay compatible; startup and packaging improve, and the model-facing tool descriptions and server instructions are stronger.

## Pre-merge gate

- [x] Unit suite: `bun run ci` — 140 tests in 10 files, no network.
- [x] Startup: initialize + tools/list median 17 ms (was 47 ms); split bundle 56 KB entry + lazy chunks.
- [x] Python launcher tests pass.
- [x] Local package install + stdio handshake smoke test passes.
- [x] Version files at 6.1.0 and `bun run version:check` passes.
- [x] Audit proofs unmarked and passing; audit report is `SHIP · 22/22 entry points reviewed`.
- [x] Docs, live E2E script, and release metadata updated for 6.1.0.

## Merge and release

1. Commit this branch as a conventional release commit and push `perf/6.1`.
2. Open a PR against `main`, confirm CI (Linux 1.4.0/1.4.5, macOS, Docker smoke) is green,
   and merge it to `main`.
3. Tag the merged commit `v6.1.0` and push the tag. The tag push runs `publish.yml`:
   - verifies the tag matches `package.json` and all version files;
   - runs `bun run ci` once and uploads the `dist/` artifact;
   - publishes npm (`@stabgan/openrouter-mcp-multimodal@6.1.0`, OIDC provenance);
   - builds and publishes PyPI (`mcp-server-openrouter-multimodal==6.1.0`, Trusted Publishing);
   - builds and pushes multi-arch Docker Hub and GHCR images tagged `6.1.0`, `6.1`, `6`, `latest`, and sha;
   - creates the GitHub Release from the `CHANGELOG.md` section.
4. Confirm all publish jobs succeed and verify each channel resolves to 6.1.0.

## Post-release verification

- `npm view @stabgan/openrouter-mcp-multimodal version` → `6.1.0`.
- `curl https://pypi.org/pypi/mcp-server-openrouter-multimodal/json` → `6.1.0`.
- Docker Hub and GHCR `:6.1.0` tags exist; Docker MCP handshake smoke passes.
- GitHub Release `v6.1.0` exists with release notes.
- Run a minimal live smoke with a small spend cap if a funded test key is available
  (avoid routine video/image generation; use free or cheapest models).

## Remaining non-blocking lead

Paid binary/text OpenRouter responses (`/audio/speech` bytes and text-format
transcriptions) do not expose `usage.cost` in the current client path, so their cost is
not added to the in-process session budget. Documented in `.lyber/audit/findings.json`;
revisit only if OpenRouter exposes a cost header/body field for those endpoints.

## Rollback

A published release is rolled back with `npm deprecate`, a `v6.1.0` GitHub Release
deprecation note, and moving the Docker `latest` tag only via a patch release. Because the published
artifacts are immutable, prefer shipping 6.1.1 with the fix.
