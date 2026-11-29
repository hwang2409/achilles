import type { RunItem } from "@fulcrum/core";

export type ToolState = "canceled" | "error" | "streaming" | "done";

/** One tool call's state, read the same way by its line and by its group's head. */
export const toolState = (item: Extract<RunItem, { type: "tool" }>): ToolState =>
  item.canceled ? "canceled" : item.is_error ? "error" : item.active ? "streaming" : "done";
