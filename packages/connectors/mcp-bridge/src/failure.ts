import { ConnectorFailure } from "@deskos/core";

/**
 * A failed call. Messages never quote what the server said, which is
 * untrusted, nor the address or arguments asked for.
 */
export class McpFailure extends ConnectorFailure {
  /** The JSON-RPC error code, when the server answered with one. */
  readonly code: number | null;

  constructor(message: string, code: number | null = null) {
    super("error", message);
    this.name = "McpFailure";
    this.code = code;
  }
}

/** The server is gone or stuck, so there is no use in asking it for the next thing. */
export class McpServerEnded extends McpFailure {
  constructor(message: string) {
    super(message);
    this.name = "McpServerEnded";
  }
}
