// SPDX-License-Identifier: AGPL-3.0-or-later
// Based on plugin/src/zotero/store.ts in 54yyyu/zotero-mcp. See THIRD_PARTY_NOTICES.md.
import { mkdir, open, readFile, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { foldSteps, historyEvent } from "../core/agent/tool-history.ts";
import type { ChatEvent, HistoryBatch, HistoryPage, SavedSession } from "../core/types.ts";

const conflict = () => new Error("该对话已在其他窗口修改或删除，请保留未保存的消息并重新打开历史。");
const READ_BLOCK_BYTES = 64 * 1024;
// Old logs can contain complete binary tool results. Keep oversized records
// intact on disk without allocating their buffer and parsed object together.
const MAX_READ_LINE_BYTES = 16 * 1024 * 1024;

async function readAt(handle: FileHandle, start: number, size: number) {
  const bytes = Buffer.allocUnsafe(size);
  let n = 0;
  while (n < size) {
    const { bytesRead } = await handle.read(bytes, n, size - n, start + n);
    if (!bytesRead) throw conflict();
    n += bytesRead;
  }
  return bytes;
}

// Seek in bytes, decode only complete lines (including UTF-8 characters split across blocks).
async function* reverseLines(handle: FileHandle, end: number) {
  let parts: Buffer[] = [];
  let length = 0;
  const add = (part: Buffer) => {
    length += part.length;
    if (length > MAX_READ_LINE_BYTES) parts = [];
    else if (part.length) parts.push(part);
  };
  function take(start: number) {
    const line = length > MAX_READ_LINE_BYTES
      ? null
      : Buffer.concat(parts.reverse(), length).toString("utf8");
    length = 0;
    parts = [];
    return { start, line };
  }

  while (end > 0) {
    const start = Math.max(0, end - READ_BLOCK_BYTES);
    const buf = await readAt(handle, start, end - start);
    let tail = buf.length;
    for (let i = tail - 1; i >= 0; --i) {
      if (buf[i] !== 10) continue;
      add(buf.subarray(i + 1, tail));
      if (length) yield take(start + i + 1);
      tail = i;
    }
    add(buf.subarray(0, tail));
    end = start;
  }
  if (length) yield take(0);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isString = (v: unknown) => typeof v === "string";
const optionalString = (v: unknown) => v === undefined || isString(v);

// Corruption includes valid JSON with missing fields or an unknown event kind.
// Ignore those records so replay can still open the rest of the conversation.
function isChatEvent(v: unknown): v is ChatEvent {
  if (!isObject(v)) return false;
  switch (v.t) {
    case "user":
      return isString(v.id) && isString(v.text) && Array.isArray(v.chips) &&
        v.chips.every(c => isObject(c) && isString(c.id) && isString(c.kind) &&
          isString(c.label) && optionalString(c.text) && isObject(c.ref));
    case "turn_start":
      return isString(v.turn);
    case "text":
    case "thought":
      return isString(v.turn) && isString(v.delta);
    case "tool":
      return isString(v.turn) && isString(v.id) && isString(v.title) &&
        isString(v.kind) && isString(v.status) && optionalString(v.output) && optionalString(v.name);
    case "plan":
      return isString(v.turn) && Array.isArray(v.entries) &&
        v.entries.every(e => isObject(e) && isString(e.content) && isString(e.status));
    case "permission":
      return isString(v.turn) && isString(v.id) && isString(v.title) && isString(v.kind) &&
        optionalString(v.name) && optionalString(v.resolved) && Array.isArray(v.options) &&
        v.options.every(o => isObject(o) && isString(o.id) && isString(o.name) && isString(o.kind));
    case "turn_end":
      return isString(v.turn) && isString(v.stop) &&
        (v.usage === undefined || (isObject(v.usage) && Object.values(v.usage).every(n => typeof n === "number")));
    case "session_title":
      return isString(v.title);
    case "notice":
      return isString(v.level) && isString(v.message) && optionalString(v.hint);
    default:
      return false;
  }
}

export function createSessionStore(dir: string) {
  const index = join(dir, "index.json");
  const stagedIndex = index + ".tmp";
  const file = (id: string) => join(dir, id.replace(/[^A-Za-z0-9_-]/g, "_") + ".jsonl");
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }
  async function loadIndex(path: string): Promise<SavedSession[]> {
    const data = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(data?.sessions)) throw new Error("对话索引格式异常，已停止覆盖");
    return data.sessions;
  }
  async function readIndex(): Promise<SavedSession[]> {
    try {
      return await loadIndex(index);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      // If the very first atomic update was interrupted after writing a
      // complete index, recover it before the next writer can replace it.
      try {
        const sessions = await loadIndex(stagedIndex);
        await rename(stagedIndex, index);
        return sessions;
      } catch (stagedError) {
        if ((stagedError as NodeJS.ErrnoException).code !== "ENOENT" && !(stagedError instanceof SyntaxError)) throw stagedError;
        return [];
      }
    }
  }
  async function saveIndex(sessions: SavedSession[]) {
    await writeFile(stagedIndex, JSON.stringify({ sessions }), { encoding: "utf8", flush: true });
    await rename(stagedIndex, index);
  }

  async function append(session: SavedSession, batch: HistoryBatch) {
    const { id, offset } = batch;
    if (!id || !Number.isSafeInteger(offset) || offset < 0 || !batch.events.length) throw new Error("无效的对话批次");
    const all = await readIndex();
    const pos = all.findIndex(s => s.id === session.id);
    if (pos < 0 && offset !== 0) throw conflict();
    await mkdir(dir, { recursive: true });
    const events = foldSteps(batch.events.map(historyEvent));
    // Each line remains a regular ChatEvent readable by older versions. The first
    // event identifies a retry even after the app restarted or its index write failed.
    const body = events.map((ev, i) => JSON.stringify(i === 0 ? { _batch: id, ...ev } : ev)).join("\n") + "\n";
    const handle = await open(file(session.id), offset ? "r+" : "a+");
    let next: number;
    try {
      const size = (await handle.stat()).size;
      if (size < offset) throw conflict();
      const separator = offset && (await readAt(handle, offset - 1, 1))[0] !== 10 ? "\n" : "";
      const bytes = Buffer.from(separator + body);
      const existing = size - offset;
      if (existing > bytes.length || (existing && !(await readAt(handle, offset, existing)).equals(bytes.subarray(0, existing)))) {
        throw conflict();
      }
      // If only a prefix was written before ENOSPC, finish that exact batch.
      for (let n = existing; n < bytes.length;) {
        const { bytesWritten } = await handle.write(bytes, n, bytes.length - n, offset + n);
        if (!bytesWritten) throw new Error("无法写入对话历史");
        n += bytesWritten;
      }
      await handle.sync();
      next = offset + bytes.length;
    } finally { await handle.close(); }
    const prior = all[pos];
    const updated = { ...session, updatedAt: Date.now() };
    if (prior?.titleLocked) { updated.title = prior.title; updated.titleLocked = true; }
    if (pos < 0) all.push(updated);
    else all[pos] = updated;
    await saveIndex(all);
    return next;
  }

  async function loadPage(id: string, before?: number): Promise<HistoryPage> {
    const handle = await open(file(id), "r");
    try {
      const size = (await handle.stat()).size;
      const end = before ?? size;
      if (!Number.isSafeInteger(end) || end < 0 || end > size) throw conflict();
      const events = new Set<ChatEvent>();
      type ToolEvent = Extract<ChatEvent, { t: "tool" }>;
      const tools = new Map<string, ToolEvent>();
      let cursor = 0, prompts = 0, skipped = 0;
      for await (const { start, line } of reverseLines(handle, end)) {
        try {
          if (line == null) { skipped++; continue; }
          const parsed: unknown = JSON.parse(line);
          if (!isChatEvent(parsed)) { skipped++; continue; }
          const { _batch, ...ev } = parsed as ChatEvent & { _batch?: string };
          const display = historyEvent(ev);
          // Subsequent updates go at the first appearance of a tool. Merge
          // while scanning instead of holding every legacy update in memory.
          if (display.t === "tool") {
            const key = JSON.stringify([display.turn, display.id]);
            const latest = tools.get(key);
            if (latest) events.delete(latest);
            const merged = latest ? { ...display, ...latest } : display;
            tools.set(key, merged);
            events.add(merged);
          } else events.add(display);
          // Don't split an assistant response or an in-turn supplement across pages.
          if (ev.t === "user" && !ev.steered && ++prompts >= 10) { cursor = start; break; }
        } catch { skipped++; }
      }
      return { events: Array.from(events).reverse(), before: cursor, size, skipped };
    } finally { await handle.close(); }
  }

  return {
    sessions: () => serial(async () => (await readIndex()).sort((a, b) => b.updatedAt - a.updatedAt)),
    loadPage: (id: string, before?: number) => serial(() => loadPage(id, before)),
    appendBatch: (s: SavedSession, b: HistoryBatch | ChatEvent) => serial(async () => {
      if ("events" in b) return append(s, b);
      // Existing single-event hosts may still call this IPC method.
      const offset = await stat(file(s.id)).then(info => info.size, err => {
        if (err.code === "ENOENT") return 0;
        throw err;
      });
      return append(s, { offset, id: crypto.randomUUID(), events: [b] });
    }),
    clearAll: () => serial(() => rm(dir, { recursive: true, force: true })),
    deleteSession: (id: string) => serial(async () => {
      const remaining = (await readIndex()).filter(s => s.id !== id);
      await mkdir(dir, { recursive: true });
      await saveIndex(remaining);
      await rm(file(id), { force: true });
    }),
    renameSession: (id: string, title: string) => serial(async () => {
      const all = await readIndex();
      const cur = all.find(s => s.id === id);
      if (!cur) return;
      cur.title = title;
      cur.titleLocked = true;
      await saveIndex(all);
    }),
  };
}
