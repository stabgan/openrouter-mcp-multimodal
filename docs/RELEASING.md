# Releasing

Manual, tag-driven releases. Every release lands on all channels from one commit and tag:

| Channel | Artifact | Example |
| :--- | :--- | :--- |
| **npm** | `@stabgan/openrouter-mcp-multimodal` | `bunx @stabgan/openrouter-mcp-multimodal@6.1.0` |
| **PyPI** | `mcp-server-openrouter-multimodal` | `uvx mcp-server-openrouter-multimodal` |
| **Docker Hub** | `stabgan/openrouter-mcp-multimodal` | `docker run -i stabgan/openrouter-mcp-multimodal:6.1.0` |
| **GHCR** | `ghcr.io/stabgan/openrouter-mcp-multimodal` | same tag |
| **GitHub** | tag `vX.Y.Z` + Release | notes from `CHANGELOG.md` |

Pushing to `main` runs CI only; it does **not** publish. A `v*` tag push triggers [`.github/workflows/publish.yml`](../.github/workflows/publish.yml), which verifies the tag matches `package.json`, runs `bun run ci` once, builds `dist/` once, then publishes every channel.

## Release steps

1. **Bump the version everywhere** (use `package.json` as source of truth):
   - `package.json`
   - `src/version.ts` (`VERSION`)
   - `python/pyproject.toml` and `python/mcp_server_openrouter_multimodal/__init__.py`
   - `server.json` (top-level, package versions, OCI identifier tag)
   - `CHANGELOG.md` — add a `## [X.Y.Z] — YYYY-MM-DD` section at the top
   - `README.md`, `python/README.md`, `.env.example` — pinned version examples
2. **Verify:**
   ```bash
   bun run version:check
   bun run ci
   bun run test:smoke:npm
   bun run test:smoke:uvx:local
   ```
3. **Commit and tag:**
   ```bash
   git add package.json src/version.ts python/pyproject.toml python/mcp_server_openrouter_multimodal/__init__.py \
     server.json CHANGELOG.md README.md python/README.md .env.example
   git commit -m "chore: release vX.Y.Z"
   git tag vX.Y.Z
   git push origin main
   git push origin vX.Y.Z
   ```
4. **Watch the publish workflow and verify all channels:**
   ```bash
   gh run watch --exit-status
   npm view @stabgan/openrouter-mcp-multimodal version
   curl -s https://pypi.org/pypi/mcp-server-openrouter-multimodal/json | jq -r .info.version
   gh release view vX.Y.Z --json name,isLatest,url
   ```
   Confirm Docker Hub and GHCR have the `vX.Y.Z` tag and run the Docker smoke against the published image.

## Workflows and secrets

| Workflow | Trigger | Purpose |
| :--- | :--- | :--- |
| [`ci.yml`](../.github/workflows/ci.yml) | PR + push `main` | Version sync, lint, format, typecheck, build; Linux Bun 1.4.0/1.4.5 + macOS tests; Docker build/smoke |
| [`publish.yml`](../.github/workflows/publish.yml) | tag `v*` or dispatch | Tag/version verify, full CI, npm OIDC, PyPI trusted publishing, multi-arch Docker Hub/GHCR, GitHub Release |

Repository secrets: `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN` (Docker push); npm uses GitHub OIDC trusted publishing; PyPI uses Trusted Publishing (register owner `stabgan`, repo `openrouter-mcp-multimodal`, workflow `publish.yml`). `OPENROUTER_API_KEY` is optional for manual live tests.

## Version check

`scripts/check-version-sync.mjs` fails CI if tracked version files disagree with `package.json`. Add new version-bearing files to that script when introduced.

## Rollback

Artifacts are immutable: roll back with `npm deprecate`, a GitHub Release deprecation note, and a patch release that moves Docker tags; never move an existing tag.
