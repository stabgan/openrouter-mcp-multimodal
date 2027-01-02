# Releasing

Manual, tag-driven releases. Every release lands on all channels from one commit and tag:

| Channel        | Artifact                                    | Example                                                 |
| :------------- | :------------------------------------------ | :------------------------------------------------------ |
| **npm**        | `@stabgan/openrouter-mcp-multimodal`        | `bunx @stabgan/openrouter-mcp-multimodal@6.2.0`         |
| **PyPI**       | `mcp-server-openrouter-multimodal`          | `uvx mcp-server-openrouter-multimodal`                  |
| **Docker Hub** | `stabgan/openrouter-mcp-multimodal`         | `docker run -i stabgan/openrouter-mcp-multimodal:6.2.0` |
| **GHCR**       | `ghcr.io/stabgan/openrouter-mcp-multimodal` | same tag                                                |
| **GitHub**     | tag `vX.Y.Z` + Release                      | notes from `CHANGELOG.md`                               |
| **MCP Registry** | [server manifest](../server.json) | [latest public version](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.stabgan%2Fopenrouter-multimodal/versions/latest) |

After GitHub Release succeeds, [MCP Registry](../.github/workflows/mcp-registry.yml) checks that the manifest matches the latest release, waits for npm, validates the metadata, signs in with GitHub OIDC and publishes. The job then reads the public latest version back. An identical active version is safe to retry.

To repair a missing listing without rebuilding packages, run **Actions > MCP Registry > Run workflow** on `main` while its version matches the latest GitHub release. Verify the public version and all three package references before closing the issue. A registry failure leaves published packages intact. If a version already exists with different metadata, investigate before cutting a new release.

Pushing to `main` runs CI only; it does **not** publish. A `v*` tag push triggers [`.github/workflows/publish.yml`](../.github/workflows/publish.yml), which verifies the tag matches `package.json`, runs `bun run ci` once, builds `dist/` once, then publishes every channel with supply-chain attestations.

## Release steps

1. **Bump the version everywhere** (use `package.json` as source of truth):
   - `package.json`
   - `src/version.ts` (`VERSION`)
   - `python/pyproject.toml` and `python/mcp_server_openrouter_multimodal/__init__.py`
   - `server.json` (top-level, package versions, OCI identifier tag)
   - `CHANGELOG.md` — replace `## [Unreleased]` with `## [X.Y.Z] — YYYY-MM-DD` and open a fresh `## [Unreleased]` section above it
   - `README.md`, `python/README.md`, `.env.example` — pinned version examples
2. **Verify:**
   ```bash
   bun run version:check
   bun run ci          # includes unit/property, official MCP compat, benchmark guard
   bun run test:smoke:npm
   bun run test:smoke:uvx:local
   ```
   Optional live smoke (manual only, free model, max $0.02 session budget, 32 tokens):
   ```bash
   OPENROUTER_API_KEY=... OPENROUTER_SMOKE_BUDGET_USD=0.02 bun run test:live
   ```
   Or dispatch [`.github/workflows/live-smoke.yml`](../.github/workflows/live-smoke.yml) with `confirm_spend=true`.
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
   gh release view vX.Y.Z --json name,tagName,url,body
   ```
   Confirm Docker Hub and GHCR have the `vX.Y.Z` tag and run the Docker smoke against the published image.
5. **Supply-chain checks** (also attached to the Release body):
   - npm: OIDC trusted publishing with `npm publish --provenance`.
   - PyPI: Trusted Publishing with PEP 740 attestations (`attestations: true`) and wheel/sdist release assets.
   - Docker: `provenance: mode=max`, `sbom: true`, and keyless `cosign sign` on the multi-arch manifest list digest.
   - `supply-chain` job: CycloneDX SBOM (`sbom.cdx.json`) and build-provenance attestations for `dist/**` and `pypi-dist/*`.
   - The release body lists both image reference digests and the cosign verification command.

## Workflows and secrets

| Workflow                                                | Trigger                                             | Purpose                                                                                                                                                                                      |
| :------------------------------------------------------ | :-------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`ci.yml`](../.github/workflows/ci.yml)                 | PR + push `main`                                    | Version sync, lint, format, typecheck, build, official MCP compat, benchmark guard; Linux Bun 1.4.0/1.4.5 + macOS unit/property tests; Docker build/smoke                                    |
| [`publish.yml`](../.github/workflows/publish.yml)       | tag `v*` or dispatch                                | Tag/version verify, full CI, npm OIDC provenance, PyPI Trusted Publishing + PEP 740, multi-arch Docker Hub/GHCR + provenance/SBOM + cosign, build provenance, CycloneDX SBOM, GitHub Release |
| [`live-smoke.yml`](../.github/workflows/live-smoke.yml) | manual dispatch on `main` with `confirm_spend=true` | One free-model live chat call under a $0.02 session budget and 32-token cap                                                                                                                  |

Repository secrets: `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN` (Docker push); `OPENROUTER_API_KEY` for the optional live smoke only. npm uses GitHub OIDC trusted publishing; PyPI uses Trusted Publishing (register owner `stabgan`, repo `openrouter-mcp-multimodal`, workflow `publish.yml`). The live-smoke job uses the `live-smoke` GitHub environment; configure required reviewers there to gate the secret before any spend.

## Verification and published digests

The `v6.1.0` linux/amd64 + linux/arm64 image index digest is
`sha256:72f233a1cfbf0412f7fb9c972ac2f18d0b7b2ed357537149521a900301af0bf1`
on both `stabgan/openrouter-mcp-multimodal` (Docker Hub) and `ghcr.io/stabgan/openrouter-mcp-multimodal` (GHCR). New releases print fresh digests in their GitHub Release body.

```bash
# Image digest, signature, provenance and SBOM attestations
docker buildx imagetools inspect stabgan/openrouter-mcp-multimodal:6.1.0
IDENTITY='^https://github\.com/stabgan/openrouter-mcp-multimodal/\.github/workflows/publish\.yml@refs/tags/v.*$'
cosign verify --certificate-identity-regexp "$IDENTITY" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  stabgan/openrouter-mcp-multimodal@sha256:72f233a1cfbf0412f7fb9c972ac2f18d0b7b2ed357537149521a900301af0bf1
cosign verify --certificate-identity-regexp "$IDENTITY" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/stabgan/openrouter-mcp-multimodal@sha256:72f233a1cfbf0412f7fb9c972ac2f18d0b7b2ed357537149521a900301af0bf1

# Build provenance for dist and Python distributions (downloaded release artifacts)
gh attestation verify dist/index.js --repo stabgan/openrouter-mcp-multimodal
gh attestation verify mcp_server_openrouter_multimodal-*.whl --repo stabgan/openrouter-mcp-multimodal
```

Both Docker build stages pin `oven/bun:1.4-alpine` to `sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b`.

Performance guard (`scripts/bench.mjs`, part of `bun run ci`): median startup initialize + `tools/list` ≤80 ms, entry bundle ≤64 KB, total bundle ≤400 KB, build ≤3 s. Raise a bound only with a deliberate performance decision; override for local experiments with `BENCH_MAX_*` env vars.

## Version check

`scripts/check-version-sync.mjs` fails CI if tracked version files disagree with `package.json`. Add new version-bearing files to that script when introduced.

## Rollback

Artifacts are immutable: roll back with `npm deprecate`, a GitHub Release deprecation note, and a patch release that moves Docker tags; never move an existing tag.
