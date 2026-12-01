/**
 * Throwaway pack used only in tests (M1-T11). It touches every part of the
 * pack API with vocabulary from no particular profession, which is the
 * point: if this pack needs anything from core that another kind of pack
 * would not, core has leaked assumptions.
 */
import { commandPoint, defineNoteSchema, definePack, defineTopic, panelPoint } from "@deskos/core";
import { z } from "zod";

export const greetedTopic = defineTopic(
  "hello.greeted",
  z.object({ to: z.string(), count: z.number().int() }),
);

export const greetingNoteSchema = defineNoteSchema({
  to: z.string().min(1),
  mood: z.enum(["cheerful", "calm"]).default("cheerful"),
});

/** What the "send a greeting" act would do. Approved, then run through the gate. */
export function greetingAction(to: string) {
  return { type: "greeting.send", target: `chat:${to}`, params: { text: `Hello, ${to}!` } };
}

export const helloPack = definePack({
  manifest: {
    id: "hello",
    version: "0.1.0",
    name: "Hello",
    description: "Says hello. Exists to prove the pack API.",
    optional: ["chat"],
    vocabulary: {
      work_item: { singular: "Greeting", plural: "Greetings" },
      person: { singular: "Friend", plural: "Friends" },
    },
  },
  features: [
    {
      id: "greeter",
      register(ctx) {
        let count = 0;
        ctx.registerNoteType("greeting", greetingNoteSchema);
        ctx.contribute(panelPoint, "welcome", {
          title: `${ctx.label("work_item", { plural: true })} today`,
          component: "core.text",
          description: "Nothing to greet yet.",
        });
        const greet = async (to: string) => {
          count++;
          await ctx.bus?.publish(greetedTopic, { to, count });
          await ctx.audit({ action: "hello.greeted", outcome: "ok", target: to });
        };
        ctx.contribute(commandPoint, "greet-world", {
          title: "Say hello to the world",
          keywords: ["greet"],
          run: () => greet("world"),
        });
        ctx.scheduler?.register({
          kind: "morning-greeting",
          payload: z.object({ to: z.string() }),
          run: async (run) => greet(run.payload.to),
        });
        ctx.onDispose(() => {
          count = 0;
        });
      },
    },
    {
      id: "messenger",
      needs: [{ connector: "chat", capability: "act" }],
      register(ctx) {
        ctx.contribute(commandPoint, "send-greeting", {
          title: "Send a greeting to the team chat",
          run: async () => {
            await ctx.approvals?.submit({
              title: "Send a greeting",
              summary: "Posts one friendly line.",
              action: greetingAction("team"),
            });
          },
        });
      },
    },
  ],
});
