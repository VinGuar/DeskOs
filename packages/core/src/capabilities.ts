import { z } from "zod";

/** SPEC 9.1 capability tiers. `act` always goes through the ApprovalGate. */
export const CAPABILITIES = ["read", "draft", "act"] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const capabilitySchema = z.enum(CAPABILITIES);

/** Connector kinds are an open registry of lowercase dashed names (SPEC 3.1). */
export const CONNECTOR_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
export const connectorKindSchema = z.string().regex(CONNECTOR_KIND_PATTERN);
