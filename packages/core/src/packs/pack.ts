import { z } from "zod";
import { type Capability, capabilitySchema, connectorKindSchema } from "../capabilities.ts";
import type { FeatureContext } from "./pack-host.ts";

/** Pack and feature ids: lowercase, digits, dashes. No `_` or `.`, which the host uses as separators. */
export const PACK_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
export const FEATURE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * A pack publishes bus topics and writes audit actions under `<pack id>.`, so
 * ids that are core namespaces are taken.
 */
export const RESERVED_PACK_IDS: readonly string[] = Object.freeze([
  "act",
  "agent",
  "approval",
  "audit",
  "connector",
  "core",
  "daemon",
  "job",
  "pack",
  "scheduler",
  "system",
  "ui",
  "user",
  "vault",
  "workspace",
]);

/** Core entities a pack may relabel (SPEC 3.2), plus the workspace itself. */
export const VOCABULARY_KEYS = [
  "work_item",
  "thread",
  "artifact",
  "person",
  "event",
  "context_snapshot",
  "job",
  "sandbox",
  "workspace",
] as const;
export type VocabularyKey = (typeof VOCABULARY_KEYS)[number];

export const labelSchema = z.object({
  singular: z.string().min(1).max(40),
  plural: z.string().min(1).max(40),
});
export type Label = z.output<typeof labelSchema>;

export const DEFAULT_VOCABULARY: Readonly<Record<VocabularyKey, Label>> = Object.freeze({
  work_item: { singular: "Work item", plural: "Work items" },
  thread: { singular: "Thread", plural: "Threads" },
  artifact: { singular: "Artifact", plural: "Artifacts" },
  person: { singular: "Person", plural: "People" },
  event: { singular: "Event", plural: "Events" },
  context_snapshot: { singular: "Snapshot", plural: "Snapshots" },
  job: { singular: "Job", plural: "Jobs" },
  sandbox: { singular: "Sandbox", plural: "Sandboxes" },
  workspace: { singular: "Workspace", plural: "Workspaces" },
});

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export const packManifestSchema = z.object({
  id: z
    .string()
    .regex(PACK_ID_PATTERN)
    .refine((id) => !RESERVED_PACK_IDS.includes(id), "pack id is reserved for core"),
  version: z.string().regex(SEMVER),
  name: z.string().min(1).max(80),
  description: z.string().max(400).optional(),
  /** Connector kinds the pack is built around. Shown when setting up a workspace. */
  requires: z.array(connectorKindSchema).default([]),
  /** Kinds some features use when present. */
  optional: z.array(connectorKindSchema).default([]),
  vocabulary: z.partialRecord(z.enum(VOCABULARY_KEYS), labelSchema).default({}),
});
export type PackManifest = z.output<typeof packManifestSchema>;
export type PackManifestInput = z.input<typeof packManifestSchema>;

export const featureNeedSchema = z.object({
  connector: connectorKindSchema,
  capability: capabilitySchema,
});
export interface FeatureNeed {
  connector: string;
  capability: Capability;
}

export interface FeatureModule {
  id: string;
  /** Connector capabilities the feature cannot work without. Unmet needs leave it unavailable. */
  needs?: readonly FeatureNeed[];
  /**
   * Registers everything the feature does through ctx. Everything registered
   * this way is undone when the feature unloads.
   */
  register(ctx: FeatureContext): void | Promise<void>;
}

export interface PackInput {
  manifest: PackManifestInput;
  features: readonly FeatureModule[];
}

export interface Pack {
  readonly manifest: Readonly<PackManifest>;
  readonly features: readonly Readonly<FeatureModule>[];
}

/** Validates a pack definition and freezes it. */
export function definePack(input: PackInput): Pack {
  const manifest = packManifestSchema.parse(input.manifest);
  const declared = new Set([...manifest.requires, ...manifest.optional]);
  const seen = new Set<string>();
  const features = input.features.map((feature) => {
    if (!FEATURE_ID_PATTERN.test(feature.id)) {
      throw new Error(`invalid feature id in pack ${manifest.id}: ${JSON.stringify(feature.id)}`);
    }
    if (seen.has(feature.id))
      throw new Error(`duplicate feature ${feature.id} in pack ${manifest.id}`);
    seen.add(feature.id);
    if (typeof feature.register !== "function") {
      throw new Error(`feature ${manifest.id}/${feature.id} has no register function`);
    }
    const needs = z.array(featureNeedSchema).parse(feature.needs ?? []);
    for (const need of needs) {
      if (!declared.has(need.connector)) {
        throw new Error(
          `feature ${manifest.id}/${feature.id} needs connector kind ${need.connector}, which the manifest does not declare in requires or optional`,
        );
      }
    }
    return Object.freeze({
      id: feature.id,
      needs: Object.freeze(needs.map((n) => Object.freeze(n))),
      register: feature.register.bind(feature),
    });
  });
  return Object.freeze({
    manifest: deepFreeze(manifest),
    features: Object.freeze(features),
  });
}

/** The packs this install knows. Shared by every workspace; each workspace enables its own set. */
export class PackCatalog {
  readonly #packs = new Map<string, Pack>();

  constructor(packs: readonly Pack[] = []) {
    for (const pack of packs) this.add(pack);
  }

  add(pack: Pack): void {
    if (!Object.isFrozen(pack)) throw new Error("make packs with definePack");
    if (this.#packs.has(pack.manifest.id))
      throw new Error(`pack ${pack.manifest.id} is already in the catalog`);
    this.#packs.set(pack.manifest.id, pack);
  }

  get(id: string): Pack | undefined {
    return this.#packs.get(id);
  }

  list(): Pack[] {
    return [...this.#packs.values()];
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
