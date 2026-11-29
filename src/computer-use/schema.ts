import { z } from "zod";
import type { ToolDefinition } from "../types.js";

export const COMPUTER_ACTIONS = [
  "list_windows",
  "capture",
  "verify_value",
  "wait",
  "restore_window",
  "click",
  "double_click",
  "right_click",
  "middle_click",
  "drag",
  "scroll",
  "type",
  "key",
  "set_value",
  "batch",
] as const;

export const BATCH_STEP_ACTIONS = [
  "click",
  "double_click",
  "right_click",
  "middle_click",
  "drag",
  "scroll",
  "type",
  "key",
  "set_value",
  "wait",
] as const;

export const OBSERVATION_ACTIONS = new Set<string>(["list_windows", "capture", "wait", "verify_value"]);

export const batchStepSchema = z.object({
  action: z.enum(BATCH_STEP_ACTIONS),
  element: z.number().int().min(0).max(1_000_000).optional(),
  to_element: z.number().int().min(0).max(1_000_000).optional(),
  x: z.number().int().min(0).max(100_000).optional(),
  y: z.number().int().min(0).max(100_000).optional(),
  to_x: z.number().int().min(0).max(100_000).optional(),
  to_y: z.number().int().min(0).max(100_000).optional(),
  text: z.string().max(16_384).optional(),
  value: z.string().max(16_384).optional(),
  keys: z.string().min(1).max(100).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().int().min(1).max(50).optional(),
  duration_ms: z.number().int().min(50).max(10_000).optional(),
  delay_after_ms: z.number().int().min(0).max(2_000).optional(),
}).strict();

export type ComputerBatchStep = z.infer<typeof batchStepSchema>;

export const computerActionSchema = z.object({
  action: z.enum(COMPUTER_ACTIONS),
  pid: z.number().int().positive().safe().optional(),
  window_id: z.union([z.number().int().positive().safe(), z.string().regex(/^[1-9]\d*$/)]).optional(),
  snapshot_id: z.string().max(160).optional(),
  element: z.number().int().min(0).max(1_000_000).optional(),
  to_element: z.number().int().min(0).max(1_000_000).optional(),
  x: z.number().int().min(0).max(100_000).optional(),
  y: z.number().int().min(0).max(100_000).optional(),
  to_x: z.number().int().min(0).max(100_000).optional(),
  to_y: z.number().int().min(0).max(100_000).optional(),
  text: z.string().max(16_384).optional(),
  value: z.string().max(16_384).optional(),
  label: z.string().min(1).max(500).optional(),
  role: z.string().min(1).max(100).optional(),
  keys: z.string().min(1).max(100).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().int().min(1).max(50).optional(),
  max_elements: z.number().int().min(1).max(500).optional(),
  include_elements: z.boolean().optional(),
  element_filter: z.string().min(1).max(100).optional(),
  duration_ms: z.number().int().min(50).max(10_000).optional(),
  auto_capture: z.boolean().optional(),
  settle_ms: z.number().int().min(0).max(3_000).optional(),
  steps: z.array(batchStepSchema).min(1).max(12).optional(),
  stop_on_error: z.boolean().optional(),
  delivery_mode: z.enum(["background", "foreground"]).optional(),
}).strict();
export type ComputerAction = z.infer<typeof computerActionSchema>;

/** v3: background-only native GUI control with auto_capture, batch macros, non-intrusive restore_window & live view telemetry. */
export const computerUseTool: ToolDefinition = {
  name: "computer_use",
  description:
    "Local native desktop GUI control, strictly background-only (never steals foreground mouse/focus). " +
    "When the user asks for computer_use or GUI control, execute via computer_use instead of refusing or faking with scripts. " +
    "Workflow: (1) list_windows -> if app not open, launch it via bash (`start \"\" mspaint`); " +
    "(2) if minimized:true, call action='restore_window' (non-intrusive SW_SHOWNOACTIVATE) with auto_capture:true instead of bash; " +
    "(3) pass auto_capture:true on input actions (click/drag/type/key/scroll/set_value) to receive a fresh post_capture snapshot_id in ONE turn and skip extra capture roundtrips; " +
    "(4) use action='batch' with steps:[...] (up to 12 steps) to execute multi-step sequences (e.g. select tool + color + drag, multi-stroke drawing, or form fill) in a single turn with automatic post_capture; " +
    "(5) use include_elements:false for canvas-heavy apps (e.g. Paint) or element_filter:'...' to narrow large UIA trees; " +
    "(6) when pixel coordinates are needed, inspect the captured PNG with vision_analyze(mode='locate') for fast exact WxH pixel grounding — never guess coordinates.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: [...COMPUTER_ACTIONS] },
      pid: { type: "integer", minimum: 1 },
      window_id: { type: "integer", minimum: 1 },
      snapshot_id: { type: "string" },
      element: { type: "integer", minimum: 0 },
      to_element: { type: "integer", minimum: 0 },
      x: { type: "integer", minimum: 0 },
      y: { type: "integer", minimum: 0 },
      to_x: { type: "integer", minimum: 0 },
      to_y: { type: "integer", minimum: 0 },
      text: { type: "string", maxLength: 16384 },
      value: { type: "string", maxLength: 16384 },
      label: { type: "string", minLength: 1, maxLength: 500, description: "Exact control label for verify_value; supply PID, window ID and expected value." },
      role: { type: "string", minLength: 1, maxLength: 100, description: "Optional exact control role for verify_value." },
      keys: { type: "string" },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 },
      max_elements: { type: "integer", minimum: 1, maximum: 500 },
      include_elements: { type: "boolean", description: "Set false on canvas apps (e.g. Paint) to skip slow UIA tree walks." },
      element_filter: { type: "string", minLength: 1, maxLength: 100, description: "Case-insensitive substring filter on element label/role/value." },
      duration_ms: { type: "integer", minimum: 50, maximum: 10000 },
      auto_capture: { type: "boolean", description: "Capture fresh post-action snapshot inline and return post_capture.snapshot_id in one turn." },
      settle_ms: { type: "integer", minimum: 0, maximum: 3000, description: "Delay before inline auto_capture (default 150ms)." },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 12,
        description: "Ordered background steps for action='batch' (up to 12 steps in one turn).",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            action: { type: "string", enum: [...BATCH_STEP_ACTIONS] },
            element: { type: "integer", minimum: 0 },
            to_element: { type: "integer", minimum: 0 },
            x: { type: "integer", minimum: 0 },
            y: { type: "integer", minimum: 0 },
            to_x: { type: "integer", minimum: 0 },
            to_y: { type: "integer", minimum: 0 },
            text: { type: "string", maxLength: 16384 },
            value: { type: "string", maxLength: 16384 },
            keys: { type: "string" },
            direction: { type: "string", enum: ["up", "down", "left", "right"] },
            amount: { type: "integer", minimum: 1, maximum: 50 },
            duration_ms: { type: "integer", minimum: 50, maximum: 10000 },
            delay_after_ms: { type: "integer", minimum: 0, maximum: 2000 },
          },
          required: ["action"],
        },
      },
      stop_on_error: { type: "boolean", description: "For action='batch', stop immediately if a step fails (default true)." },
      delivery_mode: { type: "string", enum: ["background"] },
    },
    required: ["action"],
  },
  readOnly: false,
  destructive: true,
  concurrencySafe: false,
  scenes: ["desktop", "computer", "ui"],
  effortHint: "high",
};

export function isComputerObservation(args: Record<string, unknown>): boolean {
  return typeof args.action === "string" && OBSERVATION_ACTIONS.has(args.action);
}

export function normalizeComputerKeys(raw: string): string[] {
  const aliases: Record<string, string> = { alt: "option", control: "ctrl", command: "cmd", meta: "win", super: "win", windows: "win", del: "delete" };
  return raw.split(/[+\-]/).map(k => k.trim().toLowerCase()).filter(Boolean).map(k => aliases[k] ?? k);
}
export function isBlockedComputerKey(keys: string[]): boolean {
  const pressed = new Set(keys);
  return [["f4", "option"], ["l", "win"], ["backspace", "cmd", "shift"], ["delete", "cmd", "shift"], ["ctrl", "delete", "option"]]
    .some(blocked => blocked.every(key => pressed.has(key)));
}
