// SPDX-License-Identifier: AGPL-3.0-or-later
import { foldSteps, historyEvent } from "../agent/tool-history.ts";
import type { ChatEvent, HistoryBatch, PanelHost, SavedSession } from "../types.ts";

// One writer per conversation. A failed batch stays immutable until acknowledged.
// Retrying it has no route to an agent or to a canvas tool.
export class HistoryWriter {
  private pending: ChatEvent[] = [];
  private flight?: { batch: HistoryBatch; session: SavedSession };
  private draining?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private session?: SavedSession;
  private append: PanelHost["appendEvent"];
  private changed: () => void;
  private offset = 0;
  error = "";

  constructor(append: PanelHost["appendEvent"], changed: () => void) {
    this.append = append;
    this.changed = changed;
  }

  resume(size: number) { this.offset = size; }
  get dirty() { return !!(this.pending.length || this.flight); }

  add(s: SavedSession, event: ChatEvent) {
    this.session = s;
    this.pending.push(historyEvent(event));
    if (this.error || this.draining) return;
    if (event.t === "turn_end" || event.t === "user" || this.pending.length >= 64) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), event.t === "tool" ? 40 : 0);
  }

  retry() { this.error = ""; this.changed(); return this.flush(); }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.draining) return this.draining;
    if (!this.dirty || this.error) return Promise.resolve();
    this.draining = this.drain().catch(error => {
      this.error = error instanceof Error ? error.message : String(error);
      this.changed();
    }).finally(() => {
      this.draining = undefined;
      if (!this.error && this.dirty) void this.flush();
    });
    return this.draining;
  }

  private async drain() {
    while (this.dirty) {
      if (!this.flight) {
        let count = 0, chars = 0;
        for (const e of this.pending) {
          if (count >= 64 || chars >= 256_000) break;
          chars += JSON.stringify(e).length;
          count++;
        }
        const events = foldSteps(this.pending.splice(0, count));
        this.flight = { session: { ...this.session! }, batch: { id: crypto.randomUUID(), offset: this.offset, events } };
      }
      this.offset = await this.append(this.flight.session, this.flight.batch);
      this.flight = undefined;
      if (this.pending.length && this.pending.length < 64 && this.pending.every(e => e.t === "tool")) {
        await new Promise(resolve => setTimeout(resolve, 40));
      }
    }
  }
}
