#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { ICONS, SERVER_ICON } from '../src/icons.ts';
import { tools } from '../src/tools/index.ts';
import { VERSION } from '../src/version.ts';

const listed = tools.map((tool) => ({
  name: tool.name,
  title: tool.title,
  description: tool.description,
  inputSchema: z.toJSONSchema(tool.input, { io: 'input' }),
  annotations: {
    title: tool.title,
    readOnlyHint: tool.readOnly === true,
    destructiveHint: tool.writesFiles === true,
    openWorldHint: true,
  },
  ...(tool.icon && { icons: ICONS[tool.icon] }),
}));

const data = {
  serverInfo: {
    name: 'openrouter-multimodal-server',
    version: VERSION,
    title: 'OpenRouter MCP Multimodal',
    websiteUrl: 'https://github.com/stabgan/openrouter-mcp-multimodal',
    icons: SERVER_ICON,
  },
  tools: listed,
};
writeFileSync(new URL('../src/tool-list.json', import.meta.url), JSON.stringify(data));
console.log(`Generated src/tool-list.json (${listed.length} tools)`);
