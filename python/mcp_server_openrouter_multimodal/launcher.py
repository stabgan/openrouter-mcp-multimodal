"""Exec the Bun MCP server via bunx."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from importlib import metadata

NPM_PACKAGE = "@stabgan/openrouter-mcp-multimodal"
NPM_BIN = "openrouter-multimodal"
DIST_NAME = "mcp-server-openrouter-multimodal"


def _own_version() -> str | None:
    """Version of this launcher; it is released in lockstep with the npm package."""
    try:
        return metadata.version(DIST_NAME)
    except metadata.PackageNotFoundError:
        return None


def _npm_spec() -> str:
    override = os.environ.get("OPENROUTER_MCP_NPM_SPEC", "").strip()
    if override:
        return override
    version = os.environ.get("OPENROUTER_MCP_NPM_VERSION", "").strip() or _own_version()
    if version:
        return f"{NPM_PACKAGE}@{version}"
    return NPM_PACKAGE


def _bunx_args(npm_spec: str) -> list[str]:
    """Build bunx argv for registry packages or local `bun pm pack` tarballs."""
    if npm_spec.endswith(".tgz") or npm_spec.startswith("file:"):
        return ["--package", npm_spec, NPM_BIN]
    return [npm_spec]


def _augmented_path_env() -> dict[str, str]:
    env = dict(os.environ)
    extra = (
        "/usr/local/bin",
        "/opt/homebrew/bin",
        os.path.expanduser("~/.local/bin"),
        os.path.expanduser("~/.bun/bin"),
    )
    current = env.get("PATH", "")
    prefix = os.pathsep.join(p for p in extra if p not in current.split(os.pathsep))
    if prefix:
        env["PATH"] = f"{prefix}{os.pathsep}{current}" if current else prefix
    return env


def _with_caller_dirs(env: dict[str, str], cwd: str) -> dict[str, str]:
    """bunx runs from a temp dir, so point the file sandboxes at the caller's directory."""
    for key in ("OPENROUTER_OUTPUT_DIR", "OPENROUTER_INPUT_DIR"):
        if not env.get(key, "").strip():
            env[key] = cwd
    return env


def main() -> None:
    caller_cwd = os.getcwd()
    env = _with_caller_dirs(_augmented_path_env(), caller_cwd)
    bunx = shutil.which("bunx", path=env.get("PATH", ""))
    if not bunx:
        print(
            "mcp-server-openrouter-multimodal requires Bun (bunx not found on PATH).\n"
            "Install Bun 1.4+ from https://bun.sh (curl -fsSL https://bun.sh/install | bash).\n"
            "See https://github.com/stabgan/openrouter-mcp-multimodal#install",
            file=sys.stderr,
        )
        raise SystemExit(1)

    # Windows PATHEXT can produce bunx.EXE. Bun 1.4 dispatches by the
    # case-sensitive executable name and otherwise runs the package as a script.
    if os.name == "nt" and bunx.lower().endswith(".exe"):
        bunx = bunx[:-4] + ".exe"

    # Run bunx from the system temp dir so package install/cache side effects stay out of the user's cwd.
    rc = subprocess.call(
        [bunx, *_bunx_args(_npm_spec())],
        env=env,
        cwd=tempfile.gettempdir(),
    )
    raise SystemExit(rc)
