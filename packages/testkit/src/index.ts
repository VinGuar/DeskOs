export { FakeChatModel, type FakeChatResponder, type FakeChatScript } from "./fake-chat-model.ts";
export {
  FAKE_CLAUDE_BIN,
  type FakeClaudeHandle,
  type FakeClaudeRecord,
  type FakeClaudeScenario,
  type FakeClaudeStep,
  fakeClaudeRecordSchema,
  fakeClaudeScenarioSchema,
  fakeClaudeScenarios,
  fakeClaudeStepSchema,
  prepareFakeClaude,
} from "./fake-claude/scenario.ts";
export { FAKE_CLOCK_EPOCH, FakeClock } from "./fake-clock.ts";
export {
  FakeConnector,
  type FakeConnectorCall,
  type FakeConnectorFault,
  type FakeConnectorOp,
  type FakeConnectorOptions,
} from "./fake-connector.ts";
export { FakeKeychain, type FakeKeychainCall } from "./fake-keychain.ts";
export {
  createFixtureLoader,
  type FixtureLoader,
  fixtures,
  normalizeLineEndings,
  TESTKIT_FIXTURES_DIR,
} from "./fixtures.ts";
export {
  INJECTION_CORPUS,
  type InjectionCase,
  type InjectionVector,
} from "./injection/corpus.ts";
export { type SpawnCaptureOptions, type SpawnCaptureResult, spawnCapture } from "./process.ts";
export { makeTempDir } from "./temp.ts";
