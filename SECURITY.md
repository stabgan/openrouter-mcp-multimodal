# Security Policy

## Supported versions

| Version | Supported |
| :------ | :-------- |
| 6.1.x   | ✅ |
| 6.0.x   | ✅ |
| 5.1.x   | ✅ |
| 5.0.x   | ✅ |
| 4.8.x   | ✅ |
| 4.7.x   | ✅ |
| 4.6.x   | ✅ |
| 4.5.x   | ✅ (≥ 4.5.2 for analyze\_\* sandbox) |
| below 4.5.2 | ❌ — upgrade for analyze\_\* path sandbox ([GHSA-3q7p-736f-x44v](https://github.com/stabgan/openrouter-mcp-multimodal/security/advisories/GHSA-3q7p-736f-x44v)) |

Security fixes land on the latest patch release. Prefer **`@stabgan/openrouter-mcp-multimodal@latest`**.

## Reporting a vulnerability

**Do not open public GitHub issues for exploitable security bugs.**

1. Use [GitHub private vulnerability reporting](https://github.com/stabgan/openrouter-mcp-multimodal/security/advisories/new) (preferred), or contact the repo owner listed on [npm](https://www.npmjs.com/package/@stabgan/openrouter-mcp-multimodal).
2. Include reproduction steps, affected version, and impact.
3. Expect an initial response within **72 hours**. We will coordinate disclosure and credit where appropriate.

## Security controls

| Control | Scope |
| :------ | :---- |
| **Input path sandbox** | Local paths on `analyze_*`, reference images and video frames must resolve inside `OPENROUTER_INPUT_DIR` (fallback `OPENROUTER_OUTPUT_DIR`, then `cwd`), with symlinks resolved first. Violations return `_meta.code: UNSAFE_PATH`. |
| **Secret-file deny list** | Input basenames matching `.env*`, `.npmrc`, `.netrc`, `.pgpass`, `credentials*`, `id_rsa`/`id_ed25519` etc. and keys/certs are refused, as are paths under `.git`, `.ssh`, `.aws`, `.gnupg`, `.kube`. |
| **Input type and size caps** | Every path, URL and `data:` input is size-capped before reading and magic-byte sniffed to match the requested modality. Undecodable non-passthrough images fail with `UNSUPPORTED_FORMAT`; raw bytes are never uploaded as a fallback. |
| **Output path sandbox** | `save_path` must stay inside `OPENROUTER_OUTPUT_DIR`, cannot target the job state directory, and is written via temp file + atomic rename. Symlink escapes are blocked via `realpath`. |
| **Legacy bypass** | `OPENROUTER_ALLOW_UNSAFE_PATHS=1` disables both sandboxes (discouraged) and is honoured only from the real process environment. |
| **Dotenv policy** | Bun auto-loads `.env` from the working directory, but only `OPENROUTER_API_KEY`, default model names and `OPENROUTER_LOG_LEVEL` may come from a dotenv file. Sandbox roots, `OPENROUTER_BASE_URL`, limits and budget are ignored when set in a file, so a cloned repository cannot redirect the API key or widen access. |
| **SSRF protection** | Remote media fetches use a dedicated HTTP(S) client with DNS checked before connecting and pinned to the socket, blocking loopback, RFC1918, link-local, CGNAT, multicast, reserved, IPv6 ULA/link-local, NAT64/IPv4-translatable and documentation ranges. Every redirect hop is re-validated; bodies are byte-capped after decompression. User URLs never go through the runtime's proxy-aware fetch. |
| **Credential pinning** | The API key is attached only when the request origin equals `OPENROUTER_BASE_URL`'s origin; foreign `polling_url` values and generated-media URLs are fetched without credentials through the guarded client. |
| **No double billing** | Paid POSTs (`chat`, embeddings, images, speech, job submits) are retried only on provably unsent failures (e.g. connection refused, 429). Ambiguous timeouts/resets return `UPSTREAM_TIMEOUT` / `OUTCOME_UNKNOWN` with `outcome: "unknown"` and are never auto-retried. |
| **Durable async jobs** | Job state is one JSON file per job under the per-user state dir, written atomically with owner leases. A job whose owner died becomes `outcome_unknown` and is never silently re-run. `job_id` format is validated before any path access. |
| **Credential redaction** | API keys, Bearer tokens, `data:` URLs and long base64 blobs are redacted from logs and user-visible error messages; log context recursively scrubs secret-keyed fields. stdout is reserved for MCP. |

Configure sandboxes in [`.env.example`](./.env.example):

```bash
OPENROUTER_INPUT_DIR=./inputs    # readable local files
OPENROUTER_OUTPUT_DIR=./output   # save_path writes
```

## Advisories

| ID | Severity | Fixed in | Summary |
| :- | :- | :- | :- |
| [GHSA-3q7p-736f-x44v](https://github.com/stabgan/openrouter-mcp-multimodal/security/advisories/GHSA-3q7p-736f-x44v) | Medium | **4.5.2** | `analyze_image` / `analyze_audio` / `analyze_video` read arbitrary local files without sandbox. |
| [GHSA-cc4g-q6g3-6549](https://github.com/stabgan/openrouter-mcp-multimodal/security/advisories/GHSA-cc4g-q6g3-6549) | Medium | **4.7.0** | Malicious `job_id` could escape the jobs directory before disk read; blocked by id validation + path resolution. |
| DNS rebinding SSRF | — | **4.8.0** | Connect-time DNS re-resolution could bypass pre-flight SSRF checks; mitigated by IP-pinned HTTP(S) fetches. No public GHSA filed. |
| Secret-file upload and raw image fallback | — | **6.0.0** | Inputs are size-capped, magic-byte sniffed, secret names denied, and undecodable bytes are never sent upstream. |
| Double billing on ambiguous paid retry | — | **6.0.0** | Retries at the single HTTP client are limited to provably unsent failures. |

Post-mortem for the analyze-path issue: [`docs/solutions/security-issues/analyze-path-traversal-ghsa-3q7p-736f-x44v.md`](docs/solutions/security-issues/analyze-path-traversal-ghsa-3q7p-736f-x44v.md).
