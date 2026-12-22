// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CanvasTurns } from "./canvas-turns.ts";
import type { ContextCollector } from "./context.ts";
import type { createCanvasMutator } from "./mutator.ts";
interface ToolExecutorDeps {
  ui: any;
  context: ContextCollector;
  turns: CanvasTurns;
  mutator: ReturnType<typeof createCanvasMutator>;
  onMutation: (summary: string) => void;
}
interface ToolRequest {
  callId: string; token: string; tool: string; deadline?: number; args?: Record<string, unknown>;
}

export function canvasExecutor({ ui, context, turns, mutator, onMutation }: ToolExecutorDeps) {
  function getCellsDetail(graph: any, cellIds: string[]) {
    const model = graph.getModel();
    return cellIds.map((rawId) => {
      const id = String(rawId);
      const cell = model.getCell(id);
      if (!cell) return { id, found: false };
      const isEdge = Boolean(model.isEdge(cell));
      const geo = model.getGeometry(cell);
      const parent = model.getParent(cell);
      const src = isEdge ? model.getTerminal(cell, true) : null;
      const tgt = isEdge ? model.getTerminal(cell, false) : null;
      return {
        id,
        found: true,
        kind: isEdge ? "edge" : "vertex",
        value: typeof cell.value === "string" ? cell.value : String(graph.convertValueToString(cell) ?? ""),
        style: String(model.getStyle(cell) ?? ""),
        parent: String(parent?.id ?? "1"),
        ...(geo && !isEdge
          ? {
              geometry: {
                x: Math.round(geo.x ?? 0),
                y: Math.round(geo.y ?? 0),
                w: Math.round(geo.width ?? 0),
                h: Math.round(geo.height ?? 0),
              },
            }
          : {}),
        ...(src?.id != null ? { source: String(src.id) } : {}),
        ...(tgt?.id != null ? { target: String(tgt.id) } : {}),
      };
    });
  }

  return async ({ token, tool, args = {}, deadline }: ToolRequest) => {
    const ticket = turns.request(token, deadline);
    const ids = Array.isArray(args.cellIds) ? args.cellIds.map(String) : [];
    switch (tool) {
      case "get_diagram_rect": {
        if (!turns.assertPage(ticket)) throw new Error("原页在后台，无法截取当前画面，请用图元详情核对");
        const r = ui.diagramContainer?.getBoundingClientRect();
        if (!r?.width || !r.height) throw new Error("画布暂不可见");
        return { x: r.left, y: r.top, width: r.width, height: r.height, revision: context.revision() };
      }
      case "get_diagram_summary": {
        const info = turns.onGraph(ticket, (graph, active) => active ? context.getContext() : context.summarize(graph, ticket.info));
        return { ...info, selection: ticket.info.selection };
      }
      case "get_cells_detail":
        return turns.onGraph(ticket, graph => getCellsDetail(graph, ids));
      case "select_and_focus":
        if (!turns.original(ticket)) return { ok: false, count: 0, reason: "选区已变化，保留当前视口" };
        return mutator.selectAndFocus(ids);
      case "update_cells":
      case "delete_cells":
      case "insert_mermaid":
      case "insert_xml": {
        // Parse asynchronously, then revalidate everything just before the synchronous transaction.
        const xml = tool === "insert_mermaid" ? await mutator.parseMermaid({ code: String(args.code ?? "") }) : undefined;
        const result = turns.commit(token, tool, args, deadline, xml);
        if (result.ok) onMutation(ticket.info.page.name + " · " + result.summary);
        return result;
      }
      default: throw new Error("Unsupported renderer tool " + tool);
    }
  };
}

export function attachCanvasToolExecutor(deps: ToolExecutorDeps) {
  const run = canvasExecutor(deps);
  const bridge = window.drawioAgent;
  if (!bridge) return () => {};
  const offRevoke = bridge.on("agent:tool:revoke", raw => {
    const token = (raw as { token?: unknown })?.token;
    if (typeof token === "string") deps.turns.release(token);
  });
  const offExecute = bridge.on("agent:tool:execute", async raw => {
    const req = raw as ToolRequest;
    if (!req?.callId || !req.tool) return;
    let response;
    try { response = { callId: req.callId, ok: true, result: await run(req) }; }
    catch (e) { response = { callId: req.callId, ok: false, error: e instanceof Error ? e.message : String(e) }; }
    await bridge.rpc("tool", "reply", response);
  });
  return () => { offExecute(); offRevoke(); };
}
