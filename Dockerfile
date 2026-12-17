# Both FROM lines pin the same digest; Dependabot cannot update an ARG-defined base image.
FROM oven/bun:1.4-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY tsconfig.json ./
COPY scripts/generate-tool-list.ts ./scripts/
COPY src/ ./src/
RUN bun run build

FROM oven/bun:1.4-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
ARG IMAGE_VERSION=dev

# io.modelcontextprotocol.server.name MUST match server.json `name` for MCP Registry verification.
LABEL io.modelcontextprotocol.server.name="io.github.stabgan/openrouter-multimodal" \
      org.opencontainers.image.source="https://github.com/stabgan/openrouter-mcp-multimodal" \
      org.opencontainers.image.description="Chat with 300+ LLMs via OpenRouter. Analyze and generate images, audio, and video from MCP." \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="openrouter-mcp-multimodal" \
      org.opencontainers.image.version="${IMAGE_VERSION}"

# /app is the app user's home and the server's working directory, so generated files can be written there.
RUN addgroup -S app && adduser -S -G app -h /app app
WORKDIR /app

COPY --from=builder --chown=app:app /app/dist ./dist
COPY --chown=app:app package.json ./

USER app

ENV NODE_ENV=production
# Exec form: no shell wrapper; stdout stays clean for MCP stdio JSON-RPC.
CMD ["bun", "dist/index.js"]
