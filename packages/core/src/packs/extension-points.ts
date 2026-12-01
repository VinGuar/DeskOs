import { z } from "zod";

const POINT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** A typed slot that packs fill. Core and later tasks define them; packs contribute to them. */
export interface ExtensionPoint<S extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly schema: S;
}

export function defineExtensionPoint<S extends z.ZodType>(
  name: string,
  schema: S,
): ExtensionPoint<S> {
  if (!POINT_NAME.test(name))
    throw new Error(`invalid extension point name: ${JSON.stringify(name)}`);
  return Object.freeze({ name, schema });
}

export interface Contribution<T = unknown> {
  /** `<pack>.<local id>`. Unique per point within a workspace. */
  readonly id: string;
  readonly pack_id: string;
  readonly feature_id: string;
  readonly value: T;
}

/** A small UI building block the shell can place. M1-T08 renders these. */
export const panelPoint = defineExtensionPoint(
  "panel",
  z.looseObject({
    title: z.string().min(1).max(80),
    /** Key of the UI component that renders it. */
    component: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/),
    description: z.string().max(400).optional(),
    size: z.enum(["small", "medium", "large"]).default("medium"),
  }),
);

/** A command palette entry. Acts inside `run` still go through the ApprovalGate. */
export const commandPoint = defineExtensionPoint(
  "command",
  z.object({
    title: z.string().min(1).max(80),
    keywords: z.array(z.string().min(1)).default([]),
    run: z.custom<(signal: AbortSignal) => Promise<void>>((v) => typeof v === "function", {
      message: "run must be a function",
    }),
  }),
);

/**
 * Contributions for one workspace, by point. Listing order is the order
 * contributions were added, which follows pack enable order.
 */
export class ExtensionRegistry {
  readonly #points = new Map<string, ExtensionPoint>();
  readonly #items = new Map<string, Map<string, Contribution>>();

  /** Validates and stores. Returns a function that removes exactly this contribution. */
  add<S extends z.ZodType>(
    point: ExtensionPoint<S>,
    contribution: Omit<Contribution<z.input<S>>, "value"> & { value: z.input<S> },
  ): () => void {
    this.#claim(point);
    const items = this.#items.get(point.name) ?? new Map<string, Contribution>();
    if (items.has(contribution.id)) {
      throw new Error(`${point.name} ${contribution.id} is already contributed`);
    }
    const stored: Contribution = Object.freeze({
      id: contribution.id,
      pack_id: contribution.pack_id,
      feature_id: contribution.feature_id,
      value: freezeData(point.schema.parse(contribution.value)),
    });
    items.set(stored.id, stored);
    this.#items.set(point.name, items);
    return () => {
      if (items.get(stored.id) === stored) items.delete(stored.id);
    };
  }

  list<S extends z.ZodType>(point: ExtensionPoint<S>): Contribution<z.output<S>>[] {
    this.#claim(point);
    return [...(this.#items.get(point.name)?.values() ?? [])] as Contribution<z.output<S>>[];
  }

  get<S extends z.ZodType>(
    point: ExtensionPoint<S>,
    id: string,
  ): Contribution<z.output<S>> | undefined {
    this.#claim(point);
    return this.#items.get(point.name)?.get(id) as Contribution<z.output<S>> | undefined;
  }

  /** Two point objects with one name would make value types meaningless. */
  #claim(point: ExtensionPoint): void {
    const known = this.#points.get(point.name);
    if (known === undefined) this.#points.set(point.name, point);
    else if (known !== point)
      throw new Error(`extension point ${point.name} is already defined elsewhere`);
  }
}

/** Freezes plain data; leaves functions and class instances alone. */
function freezeData<T>(value: T): T {
  if (Array.isArray(value) || isPlainObject(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) freezeData(child);
  }
  return value;
}

function isPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
