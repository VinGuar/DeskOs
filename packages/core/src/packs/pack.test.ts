import { describe, expect, it } from "vitest";
import { definePack, PackCatalog, type PackInput, RESERVED_PACK_IDS } from "./pack.ts";

const noop = () => {};

function input(over: Partial<PackInput["manifest"]> = {}, features: PackInput["features"] = []) {
  return {
    manifest: { id: "garden", version: "1.0.0", name: "Garden", ...over },
    features,
  };
}

describe("definePack", () => {
  it("fills defaults and freezes the result", () => {
    const pack = definePack(
      input({ optional: ["calendar"] }, [
        { id: "watering", needs: [{ connector: "calendar", capability: "read" }], register: noop },
      ]),
    );
    expect(pack.manifest).toEqual({
      id: "garden",
      version: "1.0.0",
      name: "Garden",
      requires: [],
      optional: ["calendar"],
      vocabulary: {},
    });
    expect(Object.isFrozen(pack)).toBe(true);
    expect(Object.isFrozen(pack.manifest.optional)).toBe(true);
    expect(Object.isFrozen(pack.features[0]?.needs)).toBe(true);
    expect(pack.features[0]?.needs).toEqual([{ connector: "calendar", capability: "read" }]);
  });

  it("keeps the feature's this binding", () => {
    let seen: unknown;
    const feature = {
      id: "plot",
      marker: 42,
      register(this: { marker: number }) {
        seen = this.marker;
      },
    };
    const pack = definePack(input({}, [feature]));
    void pack.features[0]?.register({} as never);
    expect(seen).toBe(42);
  });

  it.each([
    ["an invalid id", { id: "Garden" }],
    ["an id with an underscore", { id: "my_pack" }],
    ["an id with a dot", { id: "my.pack" }],
    ["a version that is not semver", { version: "1.0" }],
    ["an empty name", { name: "" }],
    ["an unknown vocabulary key", { vocabulary: { gadget: { singular: "G", plural: "Gs" } } }],
    ["a bad connector kind", { requires: ["Calendar"] }],
  ])("rejects %s", (_name, over) => {
    expect(() => definePack(input(over as never))).toThrow();
  });

  it("rejects every reserved id", () => {
    for (const id of RESERVED_PACK_IDS) {
      expect(() => definePack(input({ id }))).toThrow(/reserved/);
    }
  });

  it("rejects bad or duplicate feature ids and missing register", () => {
    expect(() => definePack(input({}, [{ id: "a_b", register: noop }]))).toThrow(/feature id/);
    expect(() =>
      definePack(
        input({}, [
          { id: "a", register: noop },
          { id: "a", register: noop },
        ]),
      ),
    ).toThrow(/duplicate/);
    expect(() => definePack(input({}, [{ id: "a" } as never]))).toThrow(/register/);
  });

  it("requires every needed connector kind to be declared", () => {
    expect(() =>
      definePack(
        input({}, [
          { id: "a", needs: [{ connector: "email", capability: "read" }], register: noop },
        ]),
      ),
    ).toThrow(/does not declare/);
    expect(() =>
      definePack(
        input({ requires: ["email"] }, [
          { id: "a", needs: [{ connector: "email", capability: "send" as never }], register: noop },
        ]),
      ),
    ).toThrow();
  });
});

describe("PackCatalog", () => {
  it("holds packs by id and refuses duplicates and undefined packs", () => {
    const a = definePack(input());
    const b = definePack(input({ id: "kitchen" }));
    const catalog = new PackCatalog([a]);
    catalog.add(b);
    expect(catalog.get("garden")).toBe(a);
    expect(catalog.list()).toEqual([a, b]);
    expect(catalog.get("nope")).toBeUndefined();
    expect(() => catalog.add(definePack(input()))).toThrow(/already/);
    expect(() => catalog.add({ manifest: { id: "raw" }, features: [] } as never)).toThrow(
      /definePack/,
    );
  });
});
