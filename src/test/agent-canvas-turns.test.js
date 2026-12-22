import assert from "node:assert/strict";
import { test } from "node:test";
import { createCanvasTurns } from "../../agent/drawio/canvas-turns.ts";
import { createCanvasMutator } from "../../agent/drawio/mutator.ts";

class Model {
  updateLevel = 0;
  currentEdit = { changes: [] };

  constructor(root) { this.rootChanged(root); }
  rootChanged(root) { this.root = root; this.cells = root.cells; }
  getCell(id) { return this.cells[id]; }
  getGeometry(cell) { return cell.geometry; }
  beginUpdate() { ++this.updateLevel; }
  endUpdate() {
    if (--this.updateLevel !== 0) return;
    if (this.currentEdit.changes.length) this.record?.(this.currentEdit);
    this.currentEdit = { changes: [] };
  }
  execute(change) {
    this.beginUpdate();
    change.execute();
    this.currentEdit.changes.push(change);
    this.endUpdate();
  }
  set(cell, key, value) {
    this.execute({
      execute() { [cell[key], value] = [value, cell[key]]; },
    });
  }
  setGeometry(cell, value) { this.set(cell, "geometry", value); }
  setStyle(cell, value) { this.set(cell, "style", value); }
}

function page(name) {
  const root = { id: "root" };
  const layer = { id: "layer", parent: root };
  const node = {
    id: "node", parent: layer, value: name, style: "fillColor=blue;strokeColor=gray;",
    geometry: { x: 10, y: 20, width: 60, height: 40, clone() { return { ...this }; } },
  };
  root.cells = { root, layer, node, edge: { id: "edge", parent: layer, source: node } };
  return { name, root, invalidateNode() {} };
}

function fixture() {
  const a = page("A"), b = page("B");
  const model = new Model(a.root);
  const undoManager = { history: [], indexOfNextAdd: 0, canUndo() { return this.indexOfNextAdd > 0; } };
  model.record = edit => {
    undoManager.history.push(edit);
    undoManager.indexOfNextAdd++;
  };
  let temporaryGraphs = 0, validatedViews = 0;
  function graphFor(m) {
    let validated = false;
    return {
      getModel: () => m,
      getSelectionCells: () => [],
      getDefaultParent() { return this.defaultParent ?? m.cells.layer; },
      getStylesheet: () => ({}),
      isEnabled: () => true,
      view: { validate() { validated = true; validatedViews++; } },
      setCellStyles(key, value, cells) {
        for (const cell of cells) {
          const other = cell.style.split(";").filter(part => part && !part.startsWith(key + "="));
          if (value != null) other.push(key + "=" + value);
          m.setStyle(cell, other.join(";") + ";");
        }
      },
      // Match native removeCells' decision to include incident edges without view state.
      removeCells(cells, includeEdges) {
        for (const cell of cells) {
          const edge = m.cells.edge;
          if (edge?.source === cell) {
            if (includeEdges || !validated) m.set(m.cells, "edge", undefined);
            else m.set(edge, "source", null);
          }
          m.set(m.cells, cell.id, undefined);
        }
      },
    };
  }
  const graph = graphFor(model);
  const file = {};
  const ui = {
    editor: { graph, undoManager },
    currentPage: a,
    pages: [a, b],
    getCurrentFile: () => file,
    createTemporaryGraph() { temporaryGraphs++; return graphFor(new Model(b.root)); },
  };
  const context = {
    getContext: () => ({ file: { title: "fixture" }, page: { name: ui.currentPage.name } }),
    pageKey: () => ui.currentPage.name,
    revision: () => 0,
  };
  const turns = createCanvasTurns(ui, context, createCanvasMutator(ui));
  const switchToB = () => { ui.currentPage = b; model.rootChanged(b.root); };
  return { a, b, model, turns, switchToB, undoManager,
    get temporaryGraphs() { return temporaryGraphs; }, get validatedViews() { return validatedViews; } };
}

test("independent geometry edits survive multiple agent writes without accepting the manual axis", () => {
  const { model, turns } = fixture();
  const turn = turns.capture();
  const cell = model.getCell("node");
  model.setGeometry(cell, { ...cell.geometry, y: 52 });
  const update = geometry => turns.commit(turn.token, "update_cells", { updates: [{ id: "node", geometry }] });
  assert.equal(update({ x: 28 }).ok, true);
  assert.equal(update({ x: 31 }).ok, true);
  assert.throws(() => update({ y: 61 }), /位置或尺寸/);
  assert.deepEqual([cell.geometry.x, cell.geometry.y], [31, 52]);
});

test("manual style keys remain protected while an agent updates and removes another key", () => {
  const { model, turns } = fixture();
  const turn = turns.capture();
  const cell = model.getCell("node");
  model.setStyle(cell, "fillColor=blue;strokeColor=magenta;");
  const update = stylePatch => turns.commit(turn.token, "update_cells", { updates: [{ id: "node", stylePatch }] });
  assert.equal(update({ fillColor: "green" }).ok, true);
  assert.equal(update({ fillColor: null }).ok, true);
  assert.equal(update({ fillColor: "yellow" }).ok, true);
  assert.throws(() => update({ strokeColor: "orange" }), /strokeColor/);
  assert.throws(() => turns.commit(turn.token, "update_cells", {
    updates: [{ id: "node", styleReplace: "fillColor=red;" }],
  }), /样式/);
  assert.match(cell.style, /strokeColor=magenta/);
  assert.match(cell.style, /fillColor=yellow/);
});

test("offscreen deletion keeps incident edges when requested and creates one undo entry", () => {
  const t = fixture();
  const turn = t.turns.capture();
  t.switchToB();
  const { a, b, undoManager } = t;
  assert.equal(t.turns.commit(turn.token, "delete_cells", { cellIds: ["node"], includeEdges: false }).ok, true);
  assert.equal(t.validatedViews, 1);
  assert.equal(a.root.cells.node, undefined);
  assert.equal(a.root.cells.edge.source, null);
  assert.equal(b.root.cells.edge.source, b.root.cells.node);
  assert.equal(undoManager.history.length, 1);
  undoManager.history[0].changes[0].execute();
  assert.equal(a.root.cells.node.value, "A");
  assert.equal(a.root.cells.edge.source, a.root.cells.node);
});

test("background edits refuse to join an ongoing foreground undo transaction", () => {
  const t = fixture();
  const turn = t.turns.capture();
  t.switchToB();
  t.model.beginUpdate();
  assert.throws(() => t.turns.commit(turn.token, "delete_cells", { cellIds: ["node"] }), /正在提交其他编辑/);
  t.model.endUpdate();
  assert.equal(t.undoManager.history.length, 0);
  assert.equal(t.a.root.cells.node.value, "A");
});
