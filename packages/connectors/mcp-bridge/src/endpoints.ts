import type { z } from "zod";
import {
  type Page,
  type Resource,
  type ResourceContent,
  readResultSchema,
  resourcePageSchema,
  type Tool,
  type ToolResult,
  toolPageSchema,
  toolResultSchema,
} from "./schemas.ts";

/** Everything DeskOS asks of a server once it is started. */
export interface Endpoint<T> {
  readonly method: "resources/list" | "resources/read" | "tools/list" | "tools/call";
  readonly params: Readonly<Record<string, unknown>>;
  readonly schema: z.ZodType<T>;
}

/** An empty string is a cursor too; only null means the first page. */
const from = (cursor: string | null) => (cursor === null ? {} : { cursor });

export const endpoints = {
  resources: (cursor: string | null = null): Endpoint<Page<Resource>> => ({
    method: "resources/list",
    params: from(cursor),
    schema: resourcePageSchema,
  }),
  resource: (uri: string): Endpoint<ResourceContent[]> => ({
    method: "resources/read",
    params: { uri },
    schema: readResultSchema,
  }),
  tools: (cursor: string | null = null): Endpoint<Page<Tool>> => ({
    method: "tools/list",
    params: from(cursor),
    schema: toolPageSchema,
  }),
  call: (name: string, args: Readonly<Record<string, unknown>> = {}): Endpoint<ToolResult> => ({
    method: "tools/call",
    params: { name, arguments: args },
    schema: toolResultSchema,
  }),
};
