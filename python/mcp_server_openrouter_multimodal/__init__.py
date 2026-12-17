"""uvx/pip launcher for @stabgan/openrouter-mcp-multimodal."""

from mcp_server_openrouter_multimodal.launcher import NPM_PACKAGE, main

__version__ = "6.1.0"  # x-release-please-version

__all__ = ["main", "NPM_PACKAGE", "__version__"]
