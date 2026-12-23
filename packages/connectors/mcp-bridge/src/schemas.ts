import { z } from "zod";

/** Only the fields DeskOS uses. All of it is the server's word: untrusted text. */

/** `null` counts as left out. An empty cursor is a real one. */
const optionalText = z
  .string()
  .nullish()
  .transform((v) => v ?? undefined);

const resourceSchema = z.object({
  uri: z.string().min(1),
  name: z.string(),
  title: optionalText,
  description: optionalText,
  mimeType: optionalText,
  size: z.number().optional().catch(undefined),
  /** Hints. A broken one does not make the resource unreadable. */
  annotations: z.object({ lastModified: z.string().optional() }).optional().catch(undefined),
});
export type Resource = z.output<typeof resourceSchema>;

const resourceContentSchema = z.object({
  uri: z.string(),
  mimeType: optionalText,
  text: z.string().optional(),
  /** Base64. */
  blob: z.string().optional(),
});
export type ResourceContent = z.output<typeof resourceContentSchema>;

const toolSchema = z.object({
  name: z.string().min(1),
  title: optionalText,
  description: optionalText,
  /** The server's own claim. It decides nothing here. */
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional().catch(undefined),
});
export type Tool = z.output<typeof toolSchema>;

export interface Page<T> {
  readonly items: readonly T[];
  /** Pass it to get the next page. Null at the end. */
  readonly next: string | null;
}

export const resourcePageSchema = z
  .object({ resources: z.array(resourceSchema), nextCursor: optionalText })
  .transform((v): Page<Resource> => ({ items: v.resources, next: v.nextCursor ?? null }));

export const toolPageSchema = z
  .object({ tools: z.array(toolSchema), nextCursor: optionalText })
  .transform((v): Page<Tool> => ({ items: v.tools, next: v.nextCursor ?? null }));

export const readResultSchema = z
  .object({ contents: z.array(resourceContentSchema) })
  .transform((v) => v.contents);

export const toolResultSchema = z.object({
  /** Text, pictures, sound, links, and whole resources. */
  content: z
    .array(
      z.object({
        type: z.string(),
        /** Of a `text` part. */
        text: z.string().optional(),
        /** Of a `resource` part. */
        resource: resourceContentSchema.optional().catch(undefined),
      }),
    )
    .default([]),
  structuredContent: z.unknown().optional(),
  /** The tool ran and says it failed. */
  isError: z.boolean().default(false),
});
export type ToolResult = z.output<typeof toolResultSchema>;

const capabilitiesSchema = z.object({
  resources: z.unknown().optional(),
  tools: z.unknown().optional(),
});
export type ServerCapabilities = z.output<typeof capabilitiesSchema>;

export const discoverSchema = z.object({
  supportedVersions: z.array(z.string()),
  capabilities: capabilitiesSchema,
});

export const initializeSchema = z.object({
  protocolVersion: z.string(),
  capabilities: capabilitiesSchema,
});

export const unsupportedVersionSchema = z.object({ supported: z.array(z.string()) });

/** One JSON-RPC message from the server: an answer, a request, or a notification. */
export const messageSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).nullish(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), data: z.unknown().optional() }).optional(),
});
export type Message = z.output<typeof messageSchema>;
