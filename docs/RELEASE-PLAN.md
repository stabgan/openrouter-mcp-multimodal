# Release plan — 6.0.0

Status: implementation complete, release in progress.

## Scope

This release ships the Bun rewrite (`feat!`) and closes the proven Lyber audit findings.
It is a major release because the runtime requirement changes to Bun ≥ 1.4, the build
becomes a single bundled `dist/index.js`, and some legacy optional parameters and result
shapes changed. Former tool names remain callable as hidden aliases:
`generate_image_dedicated`, `text_to_speech`, and `generate_video_from_image`.

## Pre-merge gate

- [x] Unit suite: `bun run ci` — 140 tests in 10 files, no network.
- [x] Python launcher tests pass.
- [x] Local package install + stdio handshake smoke test passes.
- [x] Version files at 6.0.0 and `bun run version:check` passes.
- [x] Audit proofs unmarked and passing; audit report is `SHIP · 22/22 entry points reviewed`.
- [x] Docs, live E2E script, and release metadata updated for 6.0.0.

## Merge and release

1. Commit this branch as a conventional release commit and push `feat/bun-v6`.
2. Open a PR against `main`, confirm CI (Linux 1.4.0/1.4.5, macOS, Docker smoke) is green,
   and merge it to `main`.
3. Tag the merged commit `v6.0.0` and push the tag. The tag push runs `publish.yml`:
   - verifies the tag matches `package.json` and all version files;
   - runs `bun run ci` once and uploads the single `dist/` artifact;
   - publishes npm (`@stabgan/openrouter-mcp-multimodal@6.0.0`, OIDC provenance);
   - builds and publishes PyPI (`mcp-server-openrouter-multimodal==6.0.0`, Trusted Publishing);
   - builds and pushes multi-arch Docker Hub and GHCR images tagged `6.0.0`, `6.0`, `6`, `latest`, and sha;
   - creates the GitHub Release from the `CHANGELOG.md` section.
4. Confirm all publish jobs succeed and verify each channel resolves to 6.0.0.

## Post-release verification

- `npm view @stabgan/openrouter-mcp-multimodal version` → `6.0.0`.
- `curl https://pypi.org/pypi/mcp-server-openrouter-multimodal/json` → `6.0.0`.
- Docker Hub and GHCR `:6.0.0` tags exist; Docker MCP handshake smoke passes.
- GitHub Release `v6.0.0` exists with release notes.
- Run a minimal live smoke with a small spend cap if a funded test key is available
  (avoid routine video/image generation; use free or cheapest models).

## Remaining non-blocking lead

Paid binary/text OpenRouter responses (`/audio/speech` bytes and text-format
transcriptions) do not expose `usage.cost` in the current client path, so their cost is
not added to the in-process session budget. Documented in `.lyber/audit/findings.json`;
revisit only if OpenRouter exposes a cost header/body field for those endpoints.

## Rollback

A published release is rolled back with `npm deprecate`, a `v6.0.0` GitHub Release
note, and moving the Docker `latest` tag only via a patch release. Because the published
artifacts are immutable, prefer shipping 6.0.1 with the fix.
