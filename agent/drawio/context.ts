// Live draw.io canvas context collector (selection, active page, file metadata, flat cell summary)
import type { CanvasContext, CellSummary } from "./types.ts";

const MAX_SUMMARY_CELLS = 50;

function plainLabel(graph: any, cell: any): string {
  try {
    const raw = String(graph.convertValueToString(cell) ?? "");
    // Strip simple HTML tags while preserving line breaks for readability
    const stripped = raw
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/\s+/g, " ")
      .trim();
    return stripped;
  } catch {
    return "";
  }
}

function serializeCell(graph: any, cell: any, includeDetails: boolean): CellSummary {
  const model = graph.getModel();
  const isEdge = Boolean(model.isEdge(cell));
  const parent = model.getParent(cell);
  const out: CellSummary = {
    id: String(cell.id ?? ""),
    kind: isEdge ? "edge" : "vertex",
    label: plainLabel(graph, cell),
    parent: String(parent?.id ?? "1"),
  };

  if (isEdge) {
    const src = model.getTerminal(cell, true);
    const tgt = model.getTerminal(cell, false);
    if (src?.id != null) out.source = String(src.id);
    if (tgt?.id != null) out.target = String(tgt.id);
  }

  if (includeDetails) {
    const geo = model.getGeometry(cell);
    if (geo && !isEdge) {
      out.geometry = {
        x: Math.round(geo.x ?? 0),
        y: Math.round(geo.y ?? 0),
        w: Math.round(geo.width ?? 0),
        h: Math.round(geo.height ?? 0),
      };
    }
    const style = model.getStyle(cell);
    if (typeof style === "string" && style.length > 0) {
      out.style = style;
    }
  }

  return out;
}

/** Cheap, stable file metadata. Never walk the graph to persist a message. */
export function getFileInfo(ui: any): CanvasContext["file"] {
  const f = ui.getCurrentFile?.();
  const path = f?.fileObject?.path ?? f?.path;
  const title = f?.getTitle?.() || (typeof document !== "undefined" && document.title?.replace(/\s*-\s*draw\.io$/i, "")) || "Untitled Diagram";
  return {
    title: String(title), ...(typeof path === "string" && path ? { path } : {}),
    modified: Boolean(f?.isModified?.() ?? ui.editor.modified),
  };
}

export function createContextCollector(ui: any) {
  const graph = ui.editor.graph;
  const model = graph.getModel();
  const selection = graph.getSelectionModel();
  const listeners = new Set<() => void>();
  const ids = new WeakMap<object, string>();
  const identity = (o: object) => {
    let id = ids.get(o);
    if (!id) { id = crypto.randomUUID(); ids.set(o, id); }
    return id;
  };
  // Separate unsaved documents and identically numbered pages/cells.
  const pageKey = (page = ui.currentPage) => identity(ui.getCurrentFile?.() ?? ui) + ":" + identity(page ?? model.root ?? model);
  let revision = 0;
  let timer: number | undefined;
  function notify() {
    if (timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      for (const cb of listeners) { try { cb(); } catch { /* isolate listeners */ } }
    }, 40);
  }
  let stats: { key: string; vertices: number; edges: number; sample: CellSummary[] } | undefined;
  let index: { key: string; rows: { id: string; label: string; kind: string; match: string }[] } | undefined;
  function invalidate() { stats = index = undefined; revision++; notify(); }
  const mx = window.mxEvent;
  if (mx) {
    selection.addListener(mx.CHANGE, notify);
    model.addListener(mx.CHANGE, invalidate);
    ui.editor.addListener("pageSelected", invalidate);
    ui.addListener?.("fileDescriptorChanged", invalidate);
    ui.addListener?.("pageSelected", invalidate);
  }

  function eachCell(model: any, visit: (cell: any, edge: boolean) => void) {
    const cells = model.cells ?? {};
    for (const id in cells) {
      if (!Object.hasOwn(cells, id) || id === "0" || id === "1") continue;
      const cell = cells[id];
      if (cell && (model.isVertex(cell) || model.isEdge(cell))) visit(cell, Boolean(model.isEdge(cell)));
    }
  }
  function getContext(): CanvasContext {
    const key = pageKey();
    const page = ui.currentPage;
    const pages = ui.pages ?? [];
    if (stats?.key !== key) {
      const next = { key, vertices: 0, edges: 0, sample: [] as CellSummary[] };
      eachCell(model, (cell, edge) => {
        if (edge) next.edges++; else next.vertices++;
        if (next.sample.length < MAX_SUMMARY_CELLS) next.sample.push(serializeCell(graph, cell, false));
      });
      stats = next;
    }
    const selected = (graph.getSelectionCells() ?? []).filter(Boolean).map((c: any) => serializeCell(graph, c, true));
    const totalCells = stats.vertices + stats.edges;
    return {
      file: getFileInfo(ui),
      page: {
        id: String(page?.getId?.() ?? "page-0"), name: String(page?.getName?.() ?? "Page-1"),
        index: Math.max(0, pages.indexOf(page)), totalPages: Math.max(1, pages.length),
        stats: { vertexCount: stats.vertices, edgeCount: stats.edges },
      },
      selection: { count: selected.length, cells: selected },
      summary: { truncated: totalCells > MAX_SUMMARY_CELLS, totalCells, cells: stats.sample },
    };
  }

  // Only index titles when @ is first used. Selection changes do not invalidate the index.
  function search(query: string, limit = 12) {
    const key = pageKey();
    if (index?.key !== key) {
      const rows: NonNullable<typeof index>["rows"] = [];
      eachCell(model, (c, edge) => {
        const id = String(c.id), label = plainLabel(graph, c);
        rows.push({ id, label, kind: edge ? "edge" : "vertex", match: (id + "\n" + label).toLowerCase() });
      });
      index = { key, rows };
    }
    const q = query.trim().toLowerCase();
    const hits = [];
    for (const row of index.rows) {
      if (!q || row.match.includes(q)) hits.push(row);
      if (hits.length >= limit) break;
    }
    return hits;
  }
  return {
    getContext, pageKey, search, revision: () => revision,
    findPage: (key: string) => ui.pages?.find((page: object) => pageKey(page) === key),
    summarize(otherGraph: any, info: CanvasContext): CanvasContext {
      const cells: CellSummary[] = [];
      let vertexCount = 0, edgeCount = 0;
      eachCell(otherGraph.getModel(), (cell, edge) => {
        if (edge) edgeCount++; else vertexCount++;
        if (cells.length < MAX_SUMMARY_CELLS) cells.push(serializeCell(otherGraph, cell, false));
      });
      const totalCells = vertexCount + edgeCount;
      return { ...info, page: { ...info.page, stats: { vertexCount, edgeCount } },
        summary: { cells, totalCells, truncated: totalCells > cells.length } };
    },
    onChange(cb: () => void) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    dispose() {
      window.clearTimeout(timer);
      if (mx) {
        selection.removeListener(notify);
        model.removeListener(invalidate);
        ui.editor.removeListener(invalidate);
        ui.removeListener?.(invalidate);
      }
      listeners.clear();
    },
  };
}
export type ContextCollector = ReturnType<typeof createContextCollector>;
