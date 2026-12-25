import { DesignFrameSight } from "@zeros/design-runtime/agent-seen";
import path from "node:path";
import type { DesignAgentFolder } from "./agent-target";

/** Text one conversation holds on to. A frame that has to go is looked at again. */
const KEPT_CHARS = 16 * 1024 * 1024;

/** What one conversation saw of the designs it works on, for as long as it lasts. */
export class DesignAgentMemory {
  private readonly frames = new Map<string, DesignFrameSight>();

  frame(folder: DesignAgentFolder, file: string): DesignFrameSight | undefined {
    const key = path.join(folder.checkout.root, folder.directory, file);
    const sight = this.frames.get(key);
    if (sight) {
      this.frames.delete(key);
      this.frames.set(key, sight);
    }
    return sight;
  }

  /** The conversation saw this frame. What it knew of it before stays: a picture or
   * a finding does not show what else is new. */
  saw(folder: DesignAgentFolder, file: string, source: string): DesignFrameSight {
    const known = this.frame(folder, file);
    if (known) return known;
    const sight = new DesignFrameSight(source);
    this.frames.set(path.join(folder.checkout.root, folder.directory, file), sight);
    this.trim();
    return sight;
  }

  /** This frame is another one now, or none. */
  forget(folder: DesignAgentFolder, file: string): void {
    this.frames.delete(path.join(folder.checkout.root, folder.directory, file));
  }

  /** The latest frames that fit, and always the last one. */
  trim(): void {
    let size = 0;
    for (const [key, sight] of [...this.frames].reverse()) {
      sight.rest();
      size += sight.size;
      if (size > KEPT_CHARS && size > sight.size) this.frames.delete(key);
    }
  }
}
