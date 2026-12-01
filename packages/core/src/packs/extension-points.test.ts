import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  commandPoint,
  defineExtensionPoint,
  ExtensionRegistry,
  panelPoint,
} from "./extension-points.ts";

const who = { pack_id: "garden", feature_id: "plot" };

describe("ExtensionRegistry", () => {
  it("validates, stores, and lists contributions in insertion order", () => {
    const reg = new ExtensionRegistry();
    reg.add(panelPoint, { ...who, id: "garden.b", value: { title: "B", component: "list" } });
    reg.add(panelPoint, { ...who, id: "garden.a", value: { title: "A", component: "list" } });
    expect(reg.list(panelPoint).map((c) => c.id)).toEqual(["garden.b", "garden.a"]);
    expect(reg.get(panelPoint, "garden.a")).toEqual({
      ...who,
      id: "garden.a",
      value: { title: "A", component: "list", size: "medium" },
    });
    expect(reg.list(commandPoint)).toEqual([]);
  });

  it("refuses invalid values and duplicate ids", () => {
    const reg = new ExtensionRegistry();
    expect(() =>
      reg.add(panelPoint, { ...who, id: "garden.x", value: { title: "", component: "list" } }),
    ).toThrow();
    reg.add(panelPoint, { ...who, id: "garden.x", value: { title: "X", component: "list" } });
    expect(() =>
      reg.add(panelPoint, { ...who, id: "garden.x", value: { title: "Y", component: "list" } }),
    ).toThrow(/already/);
    expect(() =>
      reg.add(commandPoint, { ...who, id: "garden.c", value: { title: "C", run: "no" as never } }),
    ).toThrow();
  });

  it("the remover removes only its own contribution, once", () => {
    const reg = new ExtensionRegistry();
    const remove = reg.add(panelPoint, {
      ...who,
      id: "garden.x",
      value: { title: "X", component: "list" },
    });
    remove();
    reg.add(panelPoint, { ...who, id: "garden.x", value: { title: "X2", component: "list" } });
    remove();
    expect(reg.get(panelPoint, "garden.x")?.value.title).toBe("X2");
  });

  it("freezes data but keeps functions callable", async () => {
    const reg = new ExtensionRegistry();
    let ran = false;
    reg.add(commandPoint, {
      ...who,
      id: "garden.c",
      value: {
        title: "Water",
        keywords: ["plants"],
        run: async () => {
          ran = true;
        },
      },
    });
    const c = reg.get(commandPoint, "garden.c");
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c?.value.keywords)).toBe(true);
    await c?.value.run(new AbortController().signal);
    expect(ran).toBe(true);
  });

  it("refuses a second point object with the same name", () => {
    const reg = new ExtensionRegistry();
    reg.list(panelPoint);
    const impostor = defineExtensionPoint("panel", z.object({}));
    expect(() => reg.list(impostor)).toThrow(/defined elsewhere/);
  });

  it("validates point names", () => {
    expect(() => defineExtensionPoint("Bad Name", z.object({}))).toThrow();
    expect(Object.isFrozen(defineExtensionPoint("ok-name", z.object({})))).toBe(true);
  });
});
