# Releasing

How versions are bumped, tested, tagged, and published for **OpenRouter MCP Multimodal**.

## Distribution channels

Every release lands on **all** of these channels together (same semver):

| Channel | Package / image | Install example |
| :------ | :-------------- | :-------------- |
| **npm** | `@stabgan/openrouter-mcp-multimodal` | `bunx @stabgan/openrouter-mcp-multimodal@5.1.3` |
| **PyPI** | `mcp-server-openrouter-multimodal` | `uvx mcp-server-openrouter-multimodal` |
| **Docker Hub** | `stabgan/openrouter-mcp-multimodal` | `docker run -i stabgan/openrouter-mcp-multimodal:5.1.3` |
| **GHCR** | `ghcr.io/stabgan/openrouter-mcp-multimodal` | same tag as Docker Hub |
| **GitHub** | git tag `vX.Y.Z` + GitHub Release | source of truth for changelog |

The Python package is a **launcher only** — it runs `bunx` against the npm package and pins that package to its own version. Both must stay on the same version.

> **Important:** Pushing to `main` alone does **not** update npm or PyPI. Only a **version tag** (`v*`) triggers publishing. Docker `:latest` is also updated on tag push.

## Normal release flow (recommended)

We use [Release Please](https://github.com/googleapis/release-please) to automate version bumps and changelog entries.

```mermaid
flowchart LR
  A[Push conventional commits to main] --> B[Release Please opens Release PR]
  B --> C[Merge Release PR]
  C --> D[Release Please creates tag vX.Y.Z]
  D --> E[publish.yml publishes npm + PyPI + Docker + GitHub Release]
```

1. **Land changes on `main`** using [Conventional Commits](https://www.conventionalcommits.org/):
   - `fix:` → patch bump
   - `feat:` → minor bump
   - `feat!:` or `BREAKING CHANGE:` footer → major bump
   - `chore:`, `docs:`, `refactor:`, `test:` → grouped into the next Release PR
2. **Wait for the Release Please PR** — workflow: [`.github/workflows/release-please.yml`](../.github/workflows/release-please.yml). It bumps version files and updates [`CHANGELOG.md`](../CHANGELOG.md).
3. **Review the Release PR** — confirm version, changelog, and that CI is green.
4. **Merge the Release PR** — Release Please creates tag `vX.Y.Z`.
5. **Verify publish** — [`publish.yml`](../.github/workflows/publish.yml) runs on the tag and gates every publish job on its own `ci` job:
   ```bash
   npm view @stabgan/openrouter-mcp-multimodal@X.Y.Z version
   curl -s https://pypi.org/pypi/mcp-server-openrouter-multimodal/json | jq -r .info.version
   gh release view vX.Y.Z --json name,isLatest
   gh run list --workflow=publish.yml --limit 3
   ```
6. **Update README/llms pin examples** if the Release PR did not — `version:check` fails CI when pins drift.

### Release Please config

| File | Purpose |
| :--- | :------ |
| [`release-please-config.json`](../release-please-config.json) | Bump strategy + extra files |
| [`.release-please-manifest.json`](../.release-please-manifest.json) | Current released version tracker |

Version files bumped in a Release PR (all must match `package.json`):

- `package.json`
- `src/version.ts` (`VERSION`)
- `python/pyproject.toml`
- `python/mcp_server_openrouter_multimodal/__init__.py`
- `server.json` (top-level version, npm + pypi package versions, OCI identifier tag)
- `smithery.yaml`
- `.release-please-manifest.json`
- `CHANGELOG.md`
- `README.md` / `llms.txt` / `.env.example` / `python/README.md` pins (checked by `version:check`)

`bun.lock` does not embed the package version and needs no manual bump.

---

## Manual release (emergency or first-time)

### 1. Bump version everywhere

**Source of truth:** `package.json` → `"version"`.

All of these **must match**:

| File | What to update |
| :--- | :------------- |
| `package.json` | `"version"` |
| `src/version.ts` | `VERSION = 'X.Y.Z'` |
| `python/pyproject.toml` | `version = "X.Y.Z"` |
| `python/mcp_server_openrouter_multimodal/__init__.py` | `__version__ = "X.Y.Z"` |
| `server.json` | top-level `"version"`, each `packages[].version`, OCI identifier tag `docker.io/...:X.Y.Z` |
| `smithery.yaml` | `version:` |
| `.release-please-manifest.json` | `{ ".": "X.Y.Z" }` |
| `CHANGELOG.md` | new `## [X.Y.Z] — YYYY-MM-DD` section |
| `README.md`, `llms.txt`, `.env.example`, `python/README.md` | pinned examples (`@5.1.3`, `OPENROUTER_MCP_NPM_VERSION=5.1.3`, Docker `:5.1.3`) |

Verify:

```bash
bun run version:check
```

### 2. Test locally

```bash
bun install
bun run ci                       # lint + format:check + typecheck + version:check + build + unit tests
bun run test:smoke:npm           # build + bun pm pack + install + stdio MCP handshake
bun run test:smoke:uvx:local     # Python launcher + local tarball (needs uvx)
# Docker (build + tag + smoke):
docker build -t openrouter-mcp-multimodal:$(bun -e "console.log((await Bun.file('package.json').json()).version)")-test .
bun scripts/smoke-docker-mcp.mjs
# Python packaging:
cd python && uv build
```

### 3. Commit, tag, push

```bash
git add package.json src/version.ts python/pyproject.toml \
  python/mcp_server_openrouter_multimodal/__init__.py \
  server.json smithery.yaml CHANGELOG.md .release-please-manifest.json README.md llms.txt .env.example python/README.md
git commit -m "Release vX.Y.Z: short summary."
git tag vX.Y.Z
git push origin main
git push origin vX.Y.Z
```

The **`vX.Y.Z` tag push** triggers `publish.yml` (npm + PyPI + Docker). Do not rely on a main-only push to publish.

### 4. Confirm CI

```bash
gh run watch --exit-status
```

---

## CI workflows

| Workflow | Trigger | Purpose |
| :------- | :------ | :------ |
| [`ci.yml`](../.github/workflows/ci.yml) | PR + push to `main` | Version sync, lint, format, typecheck; Bun 1.4.0 + 1.4.5 + macOS tests; Docker build + stdio smoke |
| [`release-please.yml`](../.github/workflows/release-please.yml) | push to `main` | Open/update Release PR |
| [`publish.yml`](../.github/workflows/publish.yml) | push tag `v*` or `workflow_dispatch` | Version gate, CI, build, publish npm + PyPI + Docker + GitHub Release |

### Required GitHub secrets (publish)

| Secret | Used for |
| :----- | :------- |
| `DOCKERHUB_USERNAME` | Docker Hub push |
| `DOCKERHUB_TOKEN` | Docker Hub push |

npm publishes through **OIDC trusted publishing** (`id-token: write` on the `publish-npm` job) — no `NPMJS_TOKEN` secret. Node/npm is used only in that job because npm's provenance publishing has no Bun equivalent; the package itself is built with Bun.

PyPI uses **Trusted Publishing (OIDC)** via `pypa/gh-action-pypi-publish`; register the trusted publisher once on PyPI with owner `stabgan`, repository `openrouter-mcp-multimodal`, workflow `publish.yml`.

---

## Version sync guard

[`scripts/check-version-sync.mjs`](../scripts/check-version-sync.mjs) fails CI when any tracked file disagrees with `package.json`. Run it with `bun run version:check`.

If you add a new file that embeds the semver, update **both** the script and [`release-please-config.json`](../release-please-config.json) `extra-files`.

---

## What **not** to do

- **Do not** expect `git push origin main` to update npm/PyPI — it won't.
- **Do not** republish an existing npm version — bump patch instead.
- **Do not** tag without running `bun run version:check`.
- **Do not** bump only `package.json` — PyPI, Docker registry metadata, MCP `server.json`, and the MCP handshake version will drift.
- **Do not** auto-increment on every commit to main — Release Please groups changes intentionally.

---

## Checklist (copy for agents)

```
[ ] Conventional commits on main (or manual bump all version files)
[ ] CHANGELOG.md entry for X.Y.Z
[ ] bun run version:check
[ ] bun run ci
[ ] bun run test:smoke:npm && bun run test:smoke:uvx:local
[ ] Docker smoke (optional locally; publish.yml builds multi-arch on tag)
[ ] Merge Release PR OR commit + tag vX.Y.Z + push tag
[ ] Verify npm / PyPI / Docker tags
[ ] Update README/llms pin examples if needed
```

---

## Related docs

- [`CHANGELOG.md`](../CHANGELOG.md) — user-facing release notes
- [`AGENTS.md`](../AGENTS.md) — quick reference for AI agents in this repo
- [`README.md`](../README.md#development) — local dev and test commands
