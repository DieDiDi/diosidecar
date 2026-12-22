// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CanvasTurn } from "../core/types.ts";
import type { ContextCollector } from "./context.ts";
import { createCanvasMutator } from "./mutator.ts";
import type { CellUpdateInput, MutationResult } from "./types.ts";

type Mutator = ReturnType<typeof createCanvasMutator>;
type Args = Record<string, unknown>;
const error = (why: string): never => { throw new Error(why); };
const dimensions = { x: "x", y: "y", w: "width", h: "height" } as const;
type Dimension = (typeof dimensions)[keyof typeof dimensions];

// mxGraph swaps values, styles and geometries on each transaction. Retain their
// references, not a fresh copy of every label, data URI, or page XML.
function fields(cell: any) {
  return { cell, parent: cell.parent, value: cell.value, style: cell.style, geometry: cell.geometry,
    source: cell.source, target: cell.target, visible: cell.visible, collapsed: cell.collapsed };
}
type CellSnapshot = ReturnType<typeof fields>;
type Fields = CellSnapshot & {
  geometryParts?: Partial<Record<Dimension, number>>;
  styleParts?: Map<string, string | undefined>;
};
function same(a: Fields, b: CellSnapshot) {
  // Whole-cell operations require an unambiguous snapshot, including style
  // or geometry that may have diverged while partial updates were merged.
  return !a.geometryParts && !a.styleParts &&
    (Object.keys(b) as (keyof CellSnapshot)[]).every(k => a[k] === b[k]);
}
function snapshot(model: any) {
  const entries = new Map<string, Fields>();
  const cells = model.cells ?? {};
  for (const id in cells) if (Object.hasOwn(cells, id) && cells[id]) entries.set(id, fields(cells[id]));
  return entries;
}

function conflict(id: string, what: string): never {
  return error(`图元 ${id} 的${what}已变化。为保留手动编辑，本批未写入，请保留建议并重新确认。`);
}

function styleEntries(css: unknown) {
  const entries = new Map<string, string>();
  for (const entry of String(css ?? "").split(";")) {
    const eq = entry.indexOf("=");
    if (eq > 0) entries.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return entries;
}

function expectedDimension(prior: Fields, key: Dimension): number | undefined {
  return prior.geometryParts?.[key] ?? prior.geometry?.[key];
}

function expectedStyle(prior: Fields, key: string, initial: Map<string, string>) {
  return prior.styleParts?.has(key) ? prior.styleParts.get(key) : initial.get(key);
}

function advanceBaseline(prior: Fields, before: CellSnapshot, after: CellSnapshot) {
  for (const key of Object.keys(after) as (keyof CellSnapshot)[]) {
    if (after[key] === before[key]) continue;
    const hasParts = (key === "geometry" && prior.geometryParts) || (key === "style" && prior.styleParts);
    if (before[key] === prior[key] && !hasParts) {
      prior[key] = after[key];
    } else if (key === "geometry" && before.geometry && after.geometry) {
      // A manual Y move can coexist with our X move. Advance X only.
      for (const axis of Object.values(dimensions)) {
        if (before.geometry[axis] !== after.geometry[axis] && before.geometry[axis] === expectedDimension(prior, axis)) {
          (prior.geometryParts ??= {})[axis] = after.geometry[axis];
        }
      }
    } else if (key === "style") {
      const oldStyle = styleEntries(prior.style);
      const start = styleEntries(before.style);
      const end = styleEntries(after.style);
      for (const styleKey of new Set([...start.keys(), ...end.keys()])) {
        if (start.get(styleKey) !== end.get(styleKey) && start.get(styleKey) === expectedStyle(prior, styleKey, oldStyle)) {
          (prior.styleParts ??= new Map()).set(styleKey, end.get(styleKey));
        }
      }
    }
  }
}

// Check the whole batch before the first change. Moving a cell while waiting
// does not conflict with a rename. Updating the same property does.
export function validateChanges(model: any, baseline: Map<string, Fields>, tool: string, args: Args) {
  const check = (id: string) => {
    const prior = baseline.get(id);
    const cell = model.getCell(id);
    if (!prior || !cell || cell !== prior.cell || cell.parent !== prior.parent) return conflict(id, "身份或所属组");
    return { prior, cell };
  };
  if (tool === "update_cells") {
    if (!Array.isArray(args.updates) || !args.updates.length) return error("缺少修改目标");
    for (const patch of args.updates as CellUpdateInput[]) {
      const id = String(patch.id);
      const { prior, cell } = check(id);
      if (typeof patch.label === "string" && cell.value !== prior.value) conflict(id, "文字");
      if (typeof patch.styleReplace === "string" && (cell.style !== prior.style || prior.styleParts)) conflict(id, "样式");
      if (patch.stylePatch && typeof patch.styleReplace !== "string") {
        const initial = styleEntries(prior.style);
        const current = styleEntries(cell.style);
        for (const key of Object.keys(patch.stylePatch)) {
          if (current.get(key) !== expectedStyle(prior, key, initial)) conflict(id, key);
        }
      }
      for (const k of Object.keys(dimensions) as (keyof typeof dimensions)[]) {
        const field = dimensions[k];
        if (patch.geometry?.[k] != null && (!cell.geometry || cell.geometry[field] !== expectedDimension(prior, field))) conflict(id, "位置或尺寸");
      }
    }
  } else if (tool === "delete_cells") {
    if (!Array.isArray(args.cellIds) || !args.cellIds.length) return error("缺少删除目标");
    const roots = new Set(args.cellIds.map((id: unknown) => check(String(id)).cell));
    const inside = (cell: any, old: boolean) => {
      for (let c = cell; c; c = old ? baseline.get(String(c.id))?.parent : c.parent) if (roots.has(c)) return true;
      return false;
    };
    // Include descendants and incident edges, including edges added while approval was pending.
    const related = (s: Fields, old: boolean) => inside(s.cell, old) || inside(s.source, old) || inside(s.target, old);
    for (const [id, prior] of baseline) {
      if (related(prior, true) && !same(prior, fields(check(id).cell))) conflict(id, "内容");
    }
    for (const c of Object.values(model.cells) as any[]) {
      if (related(fields(c), false) && !same(check(String(c.id)).prior, fields(c))) conflict(c.id, "连接");
    }
  } else if (args.replaceCurrentPage) {
    if (Object.keys(model.cells).length !== baseline.size) return error("页面的图元数量已变化，已取消整页替换");
    for (const [id, prior] of baseline) if (!same(prior, fields(check(id).cell))) conflict(id, "内容");
  }
}

// mxGraph's beginUpdate groups operations but does not roll them back on an
// exception. Discard partial changes (e.g. an invalid full-page import).
export function transaction(model: any, mutate: () => MutationResult) {
  if (model.updateLevel > 0) return error("画布正在提交其他编辑，请稍后重试");
  model.beginUpdate();
  const changes: any[] = model.currentEdit.changes;
  const first = changes.length;
  try {
    const result = mutate();
    if (!result.ok) throw new Error(result.summary);
    return { result, changes: changes.slice(first) };
  } catch (e) {
    for (let i = changes.length - 1; i >= first; --i) changes[i].execute();
    changes.splice(first);
    throw e;
  } finally { model.endUpdate(); }
}

// Offscreen changes modify the original page's cells. Replay their native
// inverses as ONE edit on the document undo stack without selecting the page.
function recordOffscreen(ui: any, page: any, root: any, changes: any[]) {
  const live = ui.editor.graph.getModel();
  const Model = live.constructor;
  for (const c of changes) c.model = null;
  let applied = true, first = true;
  live.execute({
    execute() {
      if (!first) {
        const active = ui.currentPage === page;
        const m = active ? live : new Model(root);
        if ((active ? m.root : page.root) !== root || !ui.pages.includes(page)) return;
        for (const change of (applied ? changes.slice().reverse() : changes)) {
          change.model = m;
          try { change.execute(); } finally { change.model = null; }
        }
        applied = !applied;
        if (active) ui.editor.graph.refresh();
      }
      first = false;
      page.invalidateNode();
      if (page.model && page.model !== live) page.model.rootChanged(root);
    },
  });
}

export function createCanvasTurns(ui: any, context: ContextCollector, mutator: Mutator) {
  const live = ui.editor.graph;
  const file = () => ui.getCurrentFile?.();
  function take() {
    const info = context.getContext();
    const selection = (live.getSelectionCells() ?? []).slice();
    const model = live.getModel();
    const offset = mutator.resolveInsertOffset();
    const token = crypto.randomUUID();
    const key = JSON.stringify([context.pageKey(), selection.map((c: any) => c.id), context.revision()]);
    const target: CanvasTurn = { token, key, label: info.file.title + " · " + info.page.name, filePath: info.file.path || info.file.title };
    return { target, file: file(), page: ui.currentPage, root: model.root, parent: live.getDefaultParent(), selection,
      info, baseline: snapshot(model), position: { x: offset.dx, y: offset.dy } };
  }
  type Ticket = ReturnType<typeof take>;
  const turns = new Map<string, Ticket>();
  function capture() {
    const ticket = take();
    turns.set(ticket.target.token, ticket);
    return ticket.target;
  }
  function assertPage(t: Ticket) {
    if (t.file !== file()) return error("原文档已关闭或换成其他文件，未操作当前画布");
    const shown = ui.currentPage === t.page;
    if ((!shown && !ui.pages?.includes(t.page)) || (shown ? live.getModel().root : t.page?.root) !== t.root) {
      return error("原页面已移除或替换，未操作当前画布");
    }
    return shown;
  }
  function original(t: Ticket) {
    if (!assertPage(t)) return false;
    const now = live.getSelectionCells();
    return now.length === t.selection.length && now.every((c: any, i: number) => c === t.selection[i]);
  }
  function onGraph<T>(t: Ticket, action: (graph: any, active: boolean) => T): T {
    if (assertPage(t)) return action(live, true);
    if (!ui.createTemporaryGraph || !t.page?.invalidateNode) return error("无法在后台编辑此页面，请回到原页后再应用");
    const graph = ui.createTemporaryGraph(live.getStylesheet());
    try {
      const m = graph.getModel();
      m.rootChanged(t.root);
      m.prefix = crypto.randomUUID() + "-";
      graph.defaultParent = t.parent;
      return action(graph, false);
    } finally {
      graph.destroy?.();
      graph.container?.remove();
    }
  }
  function request(token: string, deadline = Infinity) {
    const t = turns.get(token);
    if (!t || Date.now() > deadline) return error("原任务已结束或工具调用已超时");
    assertPage(t);
    return t;
  }
  return { capture, release: (token: string) => turns.delete(token), request, original, onGraph, assertPage,
    commit(token: string, tool: string, args: Args, deadline?: number, mermaidXml?: string) {
      const t = request(token, deadline);
      return onGraph(t, (graph, active) => {
        const model = graph.getModel();
        const editing = active ? graph.cellEditor?.editingCell : null;
        if (live.isEnabled?.() === false || t.file?.isEditable?.() === false) return error("当前文档只读");
        if (live.getModel().updateLevel > 0) return error("画布正在提交其他编辑，请稍后重试");
        const ops = active ? mutator : createCanvasMutator(ui, graph);
        const inserting = tool === "insert_xml" || tool === "insert_mermaid";
        const updates = (args.updates ?? []) as CellUpdateInput[];
        const deleting = tool === "delete_cells";
        const ids = inserting ? [] : deleting ? (args.cellIds as string[]).map(String) : updates.map(u => String(u.id));
        validateChanges(model, t.baseline, tool, args);
        if (inserting && (model.getCell(t.parent.id) !== t.parent || graph.getDefaultParent() !== t.parent)) {
          return error("插入图层已变更，已保留原图");
        }
        if (editing && (args.replaceCurrentPage || ids.includes(String(editing.id)) || deleting)) return error("目标正在手动编辑");
        for (const c of inserting ? [t.parent] : ids.map(id => model.getCell(id))) {
          if (!c || graph.isCellLocked?.(c)) return error("目标图层或图元已锁定");
        }
        const before = snapshot(model);
        const { result, changes } = transaction(model, () => {
          if (tool === "update_cells") return ops.updateCells(updates);
          if (deleting) return ops.deleteCells(ids, args.includeEdges !== false, !active);
          const options = { position: (args.position as { x: number; y: number }) ?? t.position, replaceCurrentPage: Boolean(args.replaceCurrentPage) };
          if (tool === "insert_mermaid" && mermaidXml) return ops.commitModelXml(mermaidXml, options);
          if (tool === "insert_xml") return ops.insertXml({ ...options, xml: String(args.xml ?? "") });
          throw new Error("无效画布操作");
        });
        if (!changes.length) return { ...result, canUndo: false };
        if (!active) recordOffscreen(ui, t.page, t.root, changes);
        // Advance only fields changed by THIS operation. An unrelated manual
        // edit must not silently become a new write grant on a subsequent call.
        const after = snapshot(model);
        for (const [id, now] of after) {
          const was = before.get(id), old = t.baseline.get(id);
          if (!was || was.cell !== now.cell) t.baseline.set(id, now);
          else if (old && old.cell === now.cell) advanceBaseline(old, was, now);
        }
        for (const id of before.keys()) if (!after.has(id)) t.baseline.delete(id);
        const { page, root, file: owner } = t;
        const cells = result.affectedIds.map(id => model.getCell(id)).filter(Boolean);
        result.canUndo = mutator.recordUndoMarker(result.affectedIds, () => {
          if (file() !== owner || !cells.length) return false;
          if (ui.currentPage !== page && page?.root === root && ui.pages?.includes(page)) ui.selectPage(page);
          const m = live.getModel();
          if (ui.currentPage !== page || m.root !== root || cells.some(c => m.getCell(c.id) !== c)) return false;
          return mutator.selectAndFocus(result.affectedIds).ok;
        });
        return result;
      });
    },
  };
}
export type CanvasTurns = ReturnType<typeof createCanvasTurns>;
