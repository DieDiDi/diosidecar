// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ChatEvent } from "../types.ts";

// Execution uses the original input. Bound previews before they reach IPC or history.
export function toolSummary(input: unknown): unknown {
  let left = 4096;
  function visit(value: unknown, depth: number): unknown {
    if (depth > 7 || (left -= 12) <= 0) return "…";
    if (typeof value === "string") {
      if (value.length < 16384 && /^\s*\{/.test(value)) {
        try { return visit(JSON.parse(value), depth + 1); } catch { /* plain text */ }
      }
      if (value.length > left || /data:image\/|<mx(?:file|GraphModel)\b/i.test(value)) return `[已省略 ${value.length} 字符]`;
      left -= value.length;
      return value;
    }
    if (Array.isArray(value)) {
      const result = [];
      for (const item of value) {
        if (left <= 0 || result.length >= 32) { result.push(`共 ${value.length} 项`); break; }
        result.push(visit(item, depth + 1));
      }
      return result;
    }
    if (!value || typeof value !== "object") return value;
    const fields: Record<string, unknown> = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key) || key === "__proto__") continue;
      if ((left -= key.length + 8) <= 0) { fields["…"] = "已省略其余参数"; break; }
      const item = (value as Record<string, unknown>)[key];
      if (typeof item === "string" && /^(?:xml|code|mermaid|base64|image|dataUrl|data)$/i.test(key)) {
        fields[key + "Length"] = item.length;
      } else fields[key] = visit(item, depth + 1);
    }
    return fields;
  }
  return visit(input, 0);
}

export function historyEvent(ev: ChatEvent): ChatEvent {
  if (ev.t !== "tool" && ev.t !== "permission") return ev;
  const result = { ...ev };
  if (result.title.length > 512 || /<mx(?:file|GraphModel)\b|data:image\//i.test(result.title)) {
    result.title = result.name || `${result.kind} · ${result.title.length} 字符`;
  }
  if (ev.input !== undefined) result.input = toolSummary(ev.input);
  if (result.t === "tool" && result.output) {
    const text = result.output;
    if (result.status !== "failed" && /get_diagram_summary|get_cells_detail|inspect_canvas_image/i.test(result.name ?? result.title)) {
      delete result.output;
    } else if (/data:image\/|<mx(?:file|GraphModel)\b|"(?:base64|dataUrl|xml)"\s*:/i.test(text)) {
      result.output = `[已省略 ${text.length} 字符]`;
    } else if (text.length > 2048) result.output = text.slice(0, 2048) + "…";
  }
  return result;
}

export function foldSteps(events: ChatEvent[]): ChatEvent[] {
  const result: ChatEvent[] = [];
  const positions = new Map<string, number>();
  for (const ev of events) {
    if (ev.t === "tool") {
      const key = JSON.stringify([ev.turn, ev.id]);
      const i = positions.get(key);
      if (i !== undefined) {
        result[i] = { ...(result[i] as Extract<ChatEvent, { t: "tool" }>), ...ev };
        continue;
      }
      positions.set(key, result.length);
    }
    result.push(ev);
  }
  return result;
}
