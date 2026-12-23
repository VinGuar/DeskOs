import {
  endpoints,
  GitHubClient,
  GitHubConnector,
  type HttpFetch,
  MAX_REPOSITORIES,
} from "@deskos/connector-github";
import {
  type Clock,
  CONNECTOR_ID_PATTERN,
  type Connector,
  type ConnectorHost,
  connectorConfigSchema,
} from "@deskos/core";
import { z } from "zod";

/**
 * One entry of `connectors` in a workspace's config (SPEC 4.7). Only what is
 * needed to name it is checked here. The rest is checked when it is set up,
 * so a mistake in one entry turns off that connector and nothing else.
 */
export const connectorEntrySchema = z.looseObject({
  id: z.string().regex(CONNECTOR_ID_PATTERN),
  kind: z.string().min(1).max(100),
  provider: z.string().min(1).max(100),
});
export type ConnectorEntry = z.output<typeof connectorEntrySchema>;

const commonSchema = connectorEntrySchema.extend(connectorConfigSchema.shape);

export interface ConnectorContext {
  /** Asked on every use, so a new token works at once. Only this connector's own. */
  token: () => Promise<string | null>;
  clock?: Clock;
}

/** Builds a connector from its config entry. Throws, with a message for the owner, when it cannot. */
export type ConnectorFactory = (entry: ConnectorEntry, ctx: ConnectorContext) => Connector;

/** By `provider`. */
export type ConnectorProviders = ReadonlyMap<string, ConnectorFactory>;

/** `strict`, so a token pasted into the config is refused, not quietly kept. */
const githubSchema = z
  .object({
    ...commonSchema.shape,
    repositories: z
      .array(z.string().refine(isRepositoryName, "must look like owner/name"))
      .min(1)
      .max(MAX_REPOSITORIES),
  })
  .strict();

function isRepositoryName(value: string): boolean {
  try {
    endpoints.repository(value);
    return true;
  } catch {
    return false;
  }
}

/** The connectors DeskOS ships. Tests pass `fetch`, so none of them reaches the network. */
export function builtInConnectors(opts: { fetch?: HttpFetch } = {}): ConnectorProviders {
  const github: ConnectorFactory = (entry, ctx) => {
    const { id, repositories } = githubSchema.parse(entry);
    const clock = ctx.clock ? { clock: ctx.clock } : {};
    const client = new GitHubClient({
      token: ctx.token,
      ...clock,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    return new GitHubConnector({ id, repositories, client, ...clock });
  };
  return new Map([["github", github]]);
}

export function tokenName(connectorId: string): string {
  return `connector/${connectorId}/token`;
}

/** A connector from the config that could not be set up. */
export interface ConnectorProblem {
  readonly id: string;
  readonly kind: string;
  readonly provider: string;
  readonly problem: string;
}

/** Adds one configured connector to its workspace's host. Null when it worked. */
export async function setUpConnector(
  entry: ConnectorEntry,
  host: ConnectorHost,
  providers: ConnectorProviders,
  ctx: ConnectorContext,
): Promise<ConnectorProblem | null> {
  const { id, kind, provider } = entry;
  try {
    const factory = providers.get(provider);
    if (!factory) {
      const known = [...providers.keys()].join(", ");
      throw new Error(`unknown provider ${JSON.stringify(provider)} (known: ${known})`);
    }
    const connector = factory(entry, ctx);
    if (connector.kind !== kind) {
      throw new Error(`kind must be ${JSON.stringify(connector.kind)} for provider ${provider}`);
    }
    const { enabled, capabilities, act_types } = commonSchema.parse(entry);
    await host.add(connector, { enabled, capabilities, act_types });
    return null;
  } catch (err) {
    return { id, kind, provider, problem: describe(err) };
  }
}

/** Zod's messages name the field and the rule, never the value. */
function describe(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .map((i) => (i.path.length === 0 ? i.message : `${i.path.join(".")}: ${i.message}`))
      .join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}
