// Sub-coder spawn/dispatch tools removed. This file only keeps the helper
// that bg-shell / deep-research / plan-mode import; no tools are registered.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function currentModelId(ctx: any): string | undefined {
  const m = ctx?.model;
  if (!m || typeof m.id !== "string") return undefined;
  return m.provider ? `${m.provider}/${m.id}` : m.id;
}

export default function (_pi: ExtensionAPI) {}
