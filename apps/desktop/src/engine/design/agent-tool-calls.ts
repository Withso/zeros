import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DESIGN_TOOL_INPUTS, type DesignToolInput, type DesignToolName } from "@zeros/design-runtime/agent-tools";
import type { DesignAgentConversation } from "./agent-save";
import type { DesignAgentCaller, DesignAgentService } from "./agent-service";
import { DesignAgentToolError } from "./agent-target";

/** Faults of an input that one answer names. */
const NAMED_FAULTS = 5;

export const isDesignAgentTool = (name: string): name is DesignToolName => Object.hasOwn(DESIGN_TOOL_INPUTS, name);

/** Runs one tool for an agent, and answers in the form that its connection sends: words, and beside them each picture as a PNG. */
export async function callDesignAgentTool(service: DesignAgentService, name: DesignToolName, raw: unknown,
  caller: DesignAgentCaller & Pick<DesignAgentConversation, "turn" | "assertCurrent">, signal?: AbortSignal): Promise<CallToolResult> {
  try {
    switch (name) {
      case "design_look":
        return { content: [text(await service.look(read(name, raw), caller, signal))] };
      case "design_picture": {
        const { answer, png } = await service.picture(read(name, raw), caller, signal);
        return { content: [text(answer), image(png)] };
      }
      case "design_check":
        return { content: [text(await service.check(read(name, raw), caller, signal))] };
      case "design_change": {
        const { answer, pngs } = await service.change(read(name, raw), caller, signal);
        return { content: [text(answer), ...pngs.map(image)] };
      }
    }
  } catch (error) {
    if (!(error instanceof DesignAgentToolError)) throw error;
    const { code, message, target, more } = error;
    return { isError: true, content: [text({ code, message, target, ...more })] };
  }
}

function read<Name extends DesignToolName>(name: Name, raw: unknown): DesignToolInput<Name> {
  const input = DESIGN_TOOL_INPUTS[name].safeParse(raw);
  if (input.success) return input.data as DesignToolInput<Name>;
  const faults = input.error.issues.slice(0, NAMED_FAULTS).map(({ path, message }) => {
    const place = path.map((part, index) => (typeof part === "number" ? `[${part}]` : `${index ? "." : ""}${String(part)}`)).join("");
    return place ? `${place}: ${message}` : message;
  });
  throw new DesignAgentToolError("invalid", undefined, faults.join("\n"));
}

const text = (value: unknown) => ({ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) });
const image = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
