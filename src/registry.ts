import type { z } from 'zod';
import type { Clock } from './upstream/client.ts';
import type { Config } from './config.ts';
export type IconKey =
  | 'chat'
  | 'image'
  | 'audio'
  | 'video'
  | 'search'
  | 'info'
  | 'check'
  | 'rerank'
  | 'health'
  | 'poll'
  | 'embed'
  | 'decide';
import type { NetOptions } from './io/fetch-guard.ts';
import type { JobStore } from './jobs/store.ts';
import type { Catalog } from './upstream/catalog.ts';
import type { OpenRouter } from './upstream/client.ts';

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string };

export interface CallToolResult {
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: true;
  _meta?: { code?: string; [key: string]: unknown };
}

/** What a handler returns. The server turns it into an MCP tool result. */
export interface ToolOutput {
  /** Human-readable answer. Defaults to pretty-printed `data`. */
  text?: string;
  /** Machine-readable answer, returned as `structuredContent`. */
  data?: Record<string, unknown>;
  /** Extra content blocks (inline images or audio), placed after the text. */
  blocks?: ContentBlock[];
  /** Usage, cost, model and similar, returned as `_meta`. */
  meta?: Record<string, unknown>;
}

/** The long-lived pieces every call shares. */
export interface Services {
  cfg: Config;
  or: OpenRouter;
  catalog: Catalog;
  jobs: JobStore;
  clock: Clock;
  /** Remote-fetch seams. Production leaves this empty; only tests set it. */
  net: NetOptions;
}

/** Everything a handler may touch. Handlers hold no state of their own. */
export type Ctx = Services & {
  /** Aborted when the MCP client cancels the call. */
  readonly signal: AbortSignal;
  /** Send an MCP progress notification, if the client asked for them. */
  progress(message: string, percent?: number): void;
};

export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  /** Former names. Still callable, but not listed, so they cost no context tokens. */
  aliases?: string[];
  title: string;
  description: string;
  input: S;
  /** Former argument names (old name → canonical). Accepted on input, never listed. */
  fieldAliases?: Record<string, string>;
  icon?: IconKey;
  /** MCP hints. `readOnly` tools never write files or spend credit beyond a GET. */
  readOnly?: boolean;
  /** Writes a file when `save_path` is given. */
  writesFiles?: boolean;
  handler(args: z.infer<S>, ctx: Ctx): Promise<ToolOutput>;
}

/** Identity helper that infers the handler's argument type from the schema. */
export const defineTool = <S extends z.ZodObject>(tool: Tool<S>): Tool<S> => tool;
