import { homedir } from "node:os";
import path from "node:path";
import { FolderConnector } from "@deskos/connector-folder";
import {
  endpoints,
  GITHUB_ACT_TYPES,
  GitHubClient,
  GitHubConnector,
  type HttpFetch,
  MAX_REPOSITORIES,
} from "@deskos/connector-github";
import {
  CALENDAR_SCOPES,
  DRIVE_SCOPES,
  DriveConnector,
  GMAIL_ACT_TYPES,
  GMAIL_SCOPES,
  GMAIL_WRITE_SCOPES,
  GmailConnector,
  GoogleCalendarConnector,
  GoogleClient,
} from "@deskos/connector-google";
import { CalendarFeed, CalendarFile, IcsConnector } from "@deskos/connector-ics";
import { MailFilesConnector } from "@deskos/connector-mail";
import { McpBridgeConnector, McpClient, startServer } from "@deskos/connector-mcp-bridge";
import {
  GraphClient,
  OUTLOOK_CALENDAR_SCOPES,
  OUTLOOK_MAIL_ACT_TYPES,
  OUTLOOK_MAIL_SCOPES,
  OUTLOOK_MAIL_WRITE_SCOPES,
  OutlookCalendarConnector,
  OutlookConnector,
} from "@deskos/connector-msgraph";
import {
  GOOGLE,
  microsoft,
  OAuthClient,
  type OAuthProvider,
  OAuthSession,
  type SecretSlot,
} from "@deskos/connector-oauth";
import { PasteConnector } from "@deskos/connector-paste";
import {
  MAX_CHANNELS,
  SLACK_ACT_TYPES,
  SlackClient,
  SlackConnector,
} from "@deskos/connector-slack";
import {
  type Clock,
  CONNECTOR_ID_PATTERN,
  type Connector,
  type ConnectorHost,
  connectorConfigSchema,
  type SecretStore,
} from "@deskos/core";
import { z } from "zod";
import { ServerValues, serverNameSchema } from "./server-values.ts";
import type { ConnectorSignIn } from "./sign-ins.ts";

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

/**
 * `token` is one the owner pasted (or a secret address), `oauth` a browser sign-in,
 * `client-secret` belongs to the latter, `env` holds the values a local server is given.
 */
export type ConnectorSecret = "token" | "oauth" | "client-secret" | "env";

export interface ConnectorContext {
  /** This connector's own sealed values. Read on every use, so a new one works at once. */
  secret: (name: ConnectorSecret) => SecretSlot;
  /** A folder of this connector's own. Made when first written to. */
  stateDir: string;
  clock?: Clock;
}

/**
 * What the owner does to connect: paste a token, paste a secret address
 * (stored like a token), sign in through the browser, give the values its
 * server needs, or nothing.
 */
export type ConnectorAuth = "token" | "address" | "sign_in" | "env" | "none";

/** A program of its own that a connector runs on this machine. */
export interface ConnectorServer {
  /** What the owner gives it. */
  values: ServerValues;
  /** Stops it. It starts again, with the values of then, when it is needed. */
  stop(): void;
  /** Stops it for good and waits until it is gone. */
  end(): Promise<void>;
}

export interface BuiltConnector {
  connector: Connector;
  /** For connectors that sign in through the browser. */
  signIn?: ConnectorSignIn;
  /** For the others. Default: a token. */
  auth?: Exclude<ConnectorAuth, "sign_in" | "env">;
  /** For one that runs a server. Its values are what connects it, if it takes any. */
  server?: ConnectorServer;
  /** For the one the owner pastes into. */
  pastes?: PasteConnector;
}

/** Builds a connector from its config entry. Throws, with a message for the owner, when it cannot. */
export type ConnectorFactory = (entry: ConnectorEntry, ctx: ConnectorContext) => BuiltConnector;

/** What the owner calls each one. By provider, or by provider and kind where a provider has several. */
const LABELS: ReadonlyMap<string, string> = new Map([
  ["folder", "Documents from a folder"],
  ["github", "GitHub"],
  ["google calendar", "Google Calendar"],
  ["google docs", "Google Docs"],
  ["google email", "Gmail"],
  ["ics", "Calendar address or file"],
  ["mail-files", "Mail from exported files"],
  ["mcp", "MCP server"],
  ["microsoft calendar", "Outlook calendar"],
  ["microsoft email", "Outlook mail"],
  ["paste chat", "Pasted chat"],
  ["paste email", "Pasted email"],
  ["slack", "Slack"],
]);

export function connectorLabel(c: { provider: string; kind: string }): string {
  return LABELS.get(`${c.provider} ${c.kind}`) ?? LABELS.get(c.provider) ?? c.provider;
}

/** By `provider`. */
export type ConnectorProviders = ReadonlyMap<string, ConnectorFactory>;

/** `strict`, so a token pasted into the config is refused, not quietly kept. */
export const githubSchema = z
  .object({
    ...commonSchema.shape,
    // Checked here, so a typo does not look like an approval that never goes through.
    act_types: z.array(z.enum(GITHUB_ACT_TYPES)).default([]),
    repositories: z
      .array(z.string().refine(isRepositoryName, "must look like owner/name"))
      .min(1)
      .max(MAX_REPOSITORIES),
  })
  .strict();

/** The number is the Google Cloud project's. */
const GOOGLE_CLIENT_ID = /^(\d+)(?:-[a-z0-9_]+)?\.apps\.googleusercontent\.com$/;

/**
 * Google's services by `kind`. Each is a connector with a sign-in of its own,
 * so it holds only the scopes it needs: those for `acts` only when the config
 * turns one on.
 */
const GOOGLE_SERVICES = {
  calendar: {
    scopes: CALENDAR_SCOPES,
    writeScopes: [],
    acts: [],
    Service: GoogleCalendarConnector,
  },
  email: {
    scopes: GMAIL_SCOPES,
    writeScopes: GMAIL_WRITE_SCOPES,
    acts: GMAIL_ACT_TYPES,
    Service: GmailConnector,
  },
  docs: { scopes: DRIVE_SCOPES, writeScopes: [], acts: [], Service: DriveConnector },
} as const;

const googleSchema = z
  .object({
    ...commonSchema.shape,
    kind: z.enum(
      ["calendar", "email", "docs"],
      'must be "calendar", "email", or "docs" for provider google',
    ),
    client_id: z
      .string()
      .max(200)
      .regex(GOOGLE_CLIENT_ID, "must look like 123-abc.apps.googleusercontent.com"),
  })
  .strict()
  .superRefine(knownActs(GOOGLE_SERVICES));

/** Microsoft's services by `kind`, each with a sign-in of its own like Google's. */
const MICROSOFT_SERVICES = {
  calendar: {
    scopes: OUTLOOK_CALENDAR_SCOPES,
    writeScopes: [],
    acts: [],
    Service: OutlookCalendarConnector,
  },
  email: {
    scopes: OUTLOOK_MAIL_SCOPES,
    writeScopes: OUTLOOK_MAIL_WRITE_SCOPES,
    acts: OUTLOOK_MAIL_ACT_TYPES,
    Service: OutlookConnector,
  },
} as const;

/** Without `tenant` any Microsoft account may sign in, as far as the app allows it. */
const microsoftSchema = z
  .object({
    ...commonSchema.shape,
    kind: z.enum(["calendar", "email"], 'must be "calendar" or "email" for provider microsoft'),
    client_id: z.guid(
      "must be the Application (client) ID, like 00000000-0000-0000-0000-000000000000",
    ),
    tenant: z
      .string()
      .refine(
        isTenant,
        'must be "common", "organizations", "consumers", or an organization\'s id or domain',
      )
      .optional(),
  })
  .strict()
  .superRefine(knownActs(MICROSOFT_SERVICES));

/** Without `file` it reads a web address, which is a secret: it is stored like a token, never here. */
const icsSchema = z
  .object({
    ...commonSchema.shape,
    file: z
      .string()
      .max(4096)
      .refine((file) => path.isAbsolute(file), "must be the full path of a file on this machine")
      .optional(),
  })
  .strict();

const folderSchema = z
  .object({
    ...commonSchema.shape,
    folder: z
      .string()
      .max(4096)
      .refine((it) => path.isAbsolute(it), "must be the full path of a folder on this machine"),
  })
  .strict();

const pasteSchema = z
  .object({
    ...commonSchema.shape,
    kind: z.enum(["email", "chat"], 'must be "email" or "chat" for provider paste'),
  })
  .strict();

/** Without `channels` it reads direct and group messages only. */
const slackSchema = z
  .object({
    ...commonSchema.shape,
    channels: z
      .array(z.string().regex(/^#?[^\s#]{1,80}$/, "must be a channel's name or id, without spaces"))
      .max(MAX_CHANNELS)
      .default([]),
    act_types: z.array(z.enum(SLACK_ACT_TYPES)).default([]),
  })
  .strict();

const argument = z
  .string()
  .max(4096)
  .regex(/^[^\0]*$/, "must not hold a null character");

/**
 * The servers a workspace may start are the ones its config names. `env` has
 * names only: the values are secrets, asked for by `connect`.
 */
const mcpSchema = z
  .object({
    ...commonSchema.shape,
    command: argument
      .min(1)
      .refine(
        (it) => path.isAbsolute(it) || !/[\\/]/.test(it),
        "must be a program's name or its full path, without arguments",
      ),
    args: z.array(argument).max(100).default([]),
    env: z
      .array(serverNameSchema)
      .max(20)
      // Windows does not tell them apart.
      .refine(
        (names) => new Set(names.map((name) => name.toUpperCase())).size === names.length,
        "names must be unique",
      )
      .default([]),
    tools: z
      .array(
        z
          .object({
            tool: z.string().min(1).max(200),
            args: z.record(z.string(), z.unknown()).default({}),
            title: z.string().min(1).max(200).optional(),
          })
          .strict(),
      )
      .max(50)
      .default([]),
  })
  .strict();

/** A misspelled act would otherwise just never happen. */
function knownActs<K extends string>(services: Record<K, { acts: readonly string[] }>) {
  return (entry: { kind: K; act_types: string[] }, ctx: z.RefinementCtx) => {
    const { acts } = services[entry.kind];
    if (entry.act_types.every((type) => acts.includes(type))) return;
    const message =
      acts.length === 0
        ? `must be empty for kind ${entry.kind}`
        : `can only hold ${acts.join(", ")}`;
    ctx.addIssue({ code: "custom", path: ["act_types"], message });
  };
}

/**
 * Which sign-ins end together when one is revoked: at Google, all those of one
 * Cloud project. Null where that does not happen: Microsoft has no way to
 * revoke, others have no sign-in, and a broken entry has nothing to end.
 */
export function grantOf(entry: ConnectorEntry): string | null {
  if (entry.provider !== "google" || typeof entry.client_id !== "string") return null;
  const project = GOOGLE_CLIENT_ID.exec(entry.client_id)?.[1];
  return project === undefined ? null : `google/${project}`;
}

function isRepositoryName(value: string): boolean {
  try {
    endpoints.repository(value);
    return true;
  } catch {
    return false;
  }
}

function isTenant(value: string): boolean {
  try {
    microsoft(value);
    return true;
  } catch {
    return false;
  }
}

export interface BuiltInConnectorOptions {
  fetch?: HttpFetch;
  /** The IP addresses of a host name. */
  resolve?: (host: string) => Promise<string[]>;
}

/** The connectors DeskOS ships. Tests pass `fetch` and `resolve`, so none of them reaches the network. */
export function builtInConnectors(opts: BuiltInConnectorOptions = {}): ConnectorProviders {
  /** What every connector takes, and what those that use the network take. */
  const timed = (ctx: ConnectorContext) => (ctx.clock ? { clock: ctx.clock } : {});
  const online = (ctx: ConnectorContext) => ({
    ...timed(ctx),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const browserSignIn = (
    provider: OAuthProvider,
    clientId: string,
    scopes: readonly string[],
    ctx: ConnectorContext,
  ): Omit<ConnectorSignIn, "grant"> => {
    const stored = ctx.secret("oauth");
    const clientSecret = ctx.secret("client-secret");
    const client = new OAuthClient({
      provider,
      clientId,
      clientSecret: () => clientSecret.get(),
      ...online(ctx),
    });
    const session = new OAuthSession({ client, scopes, slot: stored, ...timed(ctx) });
    return { client, scopes, session, stored, clientSecret };
  };
  const github: ConnectorFactory = (entry, ctx) => {
    const { id, repositories, capabilities, act_types } = githubSchema.parse(entry);
    const client = new GitHubClient({
      token: () => ctx.secret("token").get(),
      writes: capabilities.includes("act") && act_types.length > 0,
      ...online(ctx),
    });
    return { connector: new GitHubConnector({ id, repositories, client, ...timed(ctx) }) };
  };
  const google: ConnectorFactory = (entry, ctx) => {
    const { id, kind, client_id, capabilities, act_types } = googleSchema.parse(entry);
    const { scopes, writeScopes, Service } = GOOGLE_SERVICES[kind];
    const writes = capabilities.includes("act") && act_types.length > 0;
    // A sign-in from before the act was turned on lacks a scope: the session asks for a new one.
    const wanted = writes ? [...scopes, ...writeScopes] : scopes;
    const signIn = browserSignIn(GOOGLE, client_id, wanted, ctx);
    const client = new GoogleClient({
      token: (o) => signIn.session.token(o),
      writes,
      ...online(ctx),
    });
    return {
      connector: new Service({ id, client, ...timed(ctx) }),
      signIn: { ...signIn, grant: grantOf(entry) },
    };
  };
  const microsoftGraph: ConnectorFactory = (entry, ctx) => {
    const { id, kind, client_id, tenant, capabilities, act_types } = microsoftSchema.parse(entry);
    const { scopes, writeScopes, Service } = MICROSOFT_SERVICES[kind];
    const writes = capabilities.includes("act") && act_types.length > 0;
    const wanted = writes ? [...scopes, ...writeScopes] : scopes;
    const signIn = browserSignIn(microsoft(tenant), client_id, wanted, ctx);
    const client = new GraphClient({
      token: (o) => signIn.session.token(o),
      writes,
      ...online(ctx),
    });
    return {
      connector: new Service({ id, client, stateDir: ctx.stateDir, ...timed(ctx) }),
      signIn: { ...signIn, grant: grantOf(entry) },
    };
  };
  const ics: ConnectorFactory = (entry, ctx) => {
    const { id, file } = icsSchema.parse(entry);
    const source =
      file === undefined
        ? new CalendarFeed({
            address: () => ctx.secret("token").get(),
            ...online(ctx),
            ...(opts.resolve ? { resolve: opts.resolve } : {}),
          })
        : new CalendarFile(file);
    return {
      connector: new IcsConnector({ id, source, stateDir: ctx.stateDir, ...timed(ctx) }),
      auth: file === undefined ? "address" : "none",
    };
  };
  const folder: ConnectorFactory = (entry, ctx) => {
    const { id, folder } = folderSchema.parse(entry);
    return {
      connector: new FolderConnector({ id, folder, stateDir: ctx.stateDir, ...timed(ctx) }),
      auth: "none",
    };
  };
  const mailFiles: ConnectorFactory = (entry, ctx) => {
    const { id, folder } = folderSchema.parse(entry);
    return {
      connector: new MailFilesConnector({ id, folder, stateDir: ctx.stateDir, ...timed(ctx) }),
      auth: "none",
    };
  };
  const paste: ConnectorFactory = (entry, ctx) => {
    const { id, kind } = pasteSchema.parse(entry);
    const connector = new PasteConnector({ id, kind, stateDir: ctx.stateDir, ...timed(ctx) });
    return { connector, auth: "none", pastes: connector };
  };
  const slack: ConnectorFactory = (entry, ctx) => {
    const { id, channels, capabilities, act_types } = slackSchema.parse(entry);
    const client = new SlackClient({
      // A pasted token has no replacement: a refused one comes again, and that ends it.
      token: () => ctx.secret("token").get(),
      writes: capabilities.includes("act") && act_types.length > 0,
      ...online(ctx),
    });
    return { connector: new SlackConnector({ id, channels, client, ...timed(ctx) }) };
  };
  const mcp: ConnectorFactory = (entry, ctx) => {
    const { id, command, args, env, tools } = mcpSchema.parse(entry);
    const values = new ServerValues(env, ctx.secret("env"));
    const client = new McpClient({
      // Not in the workspace: npx would obey what a project there says about packages.
      start: async () => startServer({ command, args, env: await values.all(), cwd: homedir() }),
      tools: tools.map(({ tool }) => tool),
      ...timed(ctx),
    });
    const calls = tools.map(({ title, ...call }) =>
      title === undefined ? call : { ...call, title },
    );
    return {
      connector: new McpBridgeConnector({
        id,
        client,
        calls,
        stateDir: ctx.stateDir,
        ...timed(ctx),
      }),
      auth: "none",
      server: { values, stop: () => client.close(), end: () => client.end() },
    };
  };
  return new Map([
    ["folder", folder],
    ["github", github],
    ["google", google],
    ["ics", ics],
    ["mail-files", mailFiles],
    ["mcp", mcp],
    ["microsoft", microsoftGraph],
    ["paste", paste],
    ["slack", slack],
  ]);
}

/** The name one of a connector's sealed values is stored under. */
export function secretKey(connectorId: string, name: ConnectorSecret): string {
  return `connector/${connectorId}/${name}`;
}

/** One of a connector's sealed values. All are under `connector/<id>/`, so they can go together. */
export function secretSlot(
  secrets: SecretStore,
  connectorId: string,
  name: ConnectorSecret,
): SecretSlot {
  const key = secretKey(connectorId, name);
  return {
    get: () => secrets.get(key),
    set: (value) => secrets.set(key, value),
    delete: () => secrets.delete(key),
  };
}

/** A connector from the config that could not be set up. */
export interface ConnectorProblem {
  readonly id: string;
  readonly kind: string;
  readonly provider: string;
  readonly problem: string;
}

export type ConnectorSetup =
  | {
      readonly ok: true;
      readonly auth: ConnectorAuth;
      readonly signIn: ConnectorSignIn | null;
      readonly pastes: PasteConnector | null;
      readonly server: ConnectorServer | null;
    }
  | { readonly ok: false; readonly problem: ConnectorProblem };

/** Adds one configured connector to its workspace's host. */
export async function setUpConnector(
  entry: ConnectorEntry,
  host: ConnectorHost,
  providers: ConnectorProviders,
  ctx: ConnectorContext,
): Promise<ConnectorSetup> {
  const { id, kind, provider } = entry;
  try {
    const factory = providers.get(provider);
    if (!factory) {
      const known = [...providers.keys()].join(", ");
      throw new Error(`unknown provider ${JSON.stringify(provider)} (known: ${known})`);
    }
    const { connector, signIn, auth, pastes, server } = factory(entry, ctx);
    if (connector.kind !== kind) {
      throw new Error(`kind must be ${JSON.stringify(connector.kind)} for provider ${provider}`);
    }
    const { enabled, capabilities, act_types } = commonSchema.parse(entry);
    await host.add(connector, { enabled, capabilities, act_types });
    return {
      ok: true,
      auth: signIn ? "sign_in" : server?.values.names.length ? "env" : (auth ?? "token"),
      signIn: signIn ?? null,
      pastes: pastes ?? null,
      server: server ?? null,
    };
  } catch (err) {
    return { ok: false, problem: { id, kind, provider, problem: describe(err) } };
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
