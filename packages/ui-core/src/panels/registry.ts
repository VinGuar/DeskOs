import type { ComponentType } from "react";
import type { PanelView } from "../api/client.ts";

export interface PanelProps {
  panel: PanelView;
  workspaceId: string;
}

const COMPONENT_KEY = /^[a-z0-9][a-z0-9_.-]*$/;

/**
 * Maps a panel contribution's `component` key to the React component that
 * renders it. Packs register their components; core registers generic ones.
 */
export class PanelRegistry {
  readonly #components = new Map<string, ComponentType<PanelProps>>();

  register(key: string, component: ComponentType<PanelProps>): void {
    if (!COMPONENT_KEY.test(key))
      throw new Error(`invalid panel component key: ${JSON.stringify(key)}`);
    if (this.#components.has(key)) throw new Error(`panel component ${key} is already registered`);
    this.#components.set(key, component);
  }

  get(key: string): ComponentType<PanelProps> | undefined {
    return this.#components.get(key);
  }

  has(key: string): boolean {
    return this.#components.has(key);
  }
}
