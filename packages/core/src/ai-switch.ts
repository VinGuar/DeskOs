/**
 * The workspace's AI switch is off (SPEC 9.8): nothing from it may be sent
 * to a model. Thrown before any model call or agent start.
 */
export class AiDisabledError extends Error {
  readonly code = "ai_disabled";
  constructor(feature: string) {
    super(
      `AI is off for this workspace, so ${feature} sends nothing to a model. Turn AI on for this workspace to use it.`,
    );
    this.name = "AiDisabledError";
  }
}
