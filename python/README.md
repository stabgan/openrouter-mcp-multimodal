# mcp-server-openrouter-multimodal

<!-- mcp-name: io.github.stabgan/openrouter-multimodal -->

Python **uvx / pip** launcher for the Bun-based MCP server [`@stabgan/openrouter-mcp-multimodal`](https://www.npmjs.com/package/@stabgan/openrouter-mcp-multimodal).

This package does not reimplement the server. It execs `bunx @stabgan/openrouter-mcp-multimodal@<launcher version>`, so Python-first workflows can use the same `uvx` pattern as native Python MCP servers. **[Bun](https://bun.sh) 1.4+** (with `bunx` on `PATH`) is required; Node.js is not.

## Run

```bash
export OPENROUTER_API_KEY=sk-or-v1-...
uvx mcp-server-openrouter-multimodal
```

The launcher pins the npm release to its own version, so `uvx mcp-server-openrouter-multimodal==5.1.3` runs server 5.1.3. Override it:

```bash
export OPENROUTER_MCP_NPM_VERSION=5.1.3   # a different npm release
export OPENROUTER_MCP_NPM_SPEC=./stabgan-openrouter-mcp-multimodal-5.1.3.tgz   # a local `bun pm pack` tarball (dev/testing)
```

`OPENROUTER_MCP_NPM_SPEC` wins over `OPENROUTER_MCP_NPM_VERSION`.

### Working directory

`bunx` runs from the system temp directory so its install cache stays out of your project. Because of that, the launcher sets `OPENROUTER_OUTPUT_DIR` and `OPENROUTER_INPUT_DIR` to the directory you started it in, unless you already set them. Relative `save_path` and input paths therefore resolve where you are.

### stdio / first-run note

`bunx` downloads the npm package on first run. Install progress goes to **stderr**, not stdout; the MCP JSON-RPC stream uses the child process stdout. If your client misroutes stderr into the protocol stream, run `bunx` once by hand to warm the cache.

## MCP client config

```json
{
  "mcpServers": {
    "openrouter": {
      "command": "uvx",
      "args": ["mcp-server-openrouter-multimodal"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-..."
      }
    }
  }
}
```

**pipx equivalent:** `pipx run mcp-server-openrouter-multimodal`
