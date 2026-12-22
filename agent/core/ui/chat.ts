// SPDX-License-Identifier: AGPL-3.0-or-later
// Sourced from plugin/src/ui/chat.ts in 54yyyu/zotero-mcp. See THIRD_PARTY_NOTICES.md.
// The conversation: the transcript state, the agent session behind it, and saving. No DOM here; the panel
// renders `tr` whenever `onChange` fires.
import { HistoryWriter } from "./history-writer.ts";
import type { AgentSession, CanvasTurn, ChatEvent, ContextChip, PanelHost, PanelSettings, SavedSession } from "../types.ts";
import { cleanTitle, clip, errMessage, nextId } from "./dom.ts";
import { summary } from "./context.ts";
import { chipHash, planContext } from "./economy.ts";
import { Persister } from "./persist.ts";
import { ownProviders } from "./settings-model.ts";
import { applyEvent, emptyTranscript, promptFor, replay } from "./transcript.ts";
import type { TranscriptState } from "./transcript.ts";
import { t } from "../i18n.ts";

export interface ChatDeps {
  host: PanelHost;
  /** The transcript or the busy state changed: render (the panel batches). */
  onChange(): void;
  /** Why sending is impossible right now, or null. */
  blockReason(): string | null;
  /** A turn ended (for the screen-reader announcement). */
  turnEnded(stop: string): void;
  /** The session died or failed to start: look at the setup again. */
  setupFailed(): void;
  /** The session or its choices changed (the pickers show them). */
  sessionChanged(): void;
  /** What the agent reads for what the user typed (`/skill rest` becomes a plain instruction), in the agent's folder `cwd`. */
  expand(text: string, cwd: string): Promise<string>;
  /** Which chips count as already shown changed (a send, a new chat, a compaction): repaint the composer's chips. */
  shownChanged(): void;
}

interface FollowUp { text: string; used: ContextChip[]; target: CanvasTurn; mode?: string }
export class Chat {
  readonly queued: FollowUp[] = [];
  readonly history: HistoryWriter;
  olderCursor = 0;
  loading = false;
  active?: FollowUp;
  injecting?: FollowUp;
  lastSupplement = "";
  private cancelled = false;
  private closed = false;
  private pendingPermissions = new Set<string>();
  get needsApproval() { return this.pendingPermissions.size > 0; }
  get waiting() { return !!this.injecting; }
  tr: TranscriptState = emptyTranscript();
  session: AgentSession | null = null;
  starting: Promise<AgentSession> | null = null;
  saved: SavedSession | null = null;
  sending = false;
  /** A `/compact` the user asked for is running (sending is set too). */
  compacting = false;
  /** The chips the last message carried, marked `repeat` when only named (the context popover lists them). */
  lastContext: ContextChip[] = [];
  private resume: SavedSession | null = null;
  private unsub: (() => void) | null = null;
  private gen = 0;
  private cwd = "";
  /** Chips this agent session has already read (id -> fingerprint): unchanged ones are not sent again. */
  private sent = new Map<string, string>();
  /** Chips this chat has shown in a sent message (id -> fingerprint): the composer stops showing them (isShown). */
  private shown = new Map<string, string>();
  private persister: Persister;
  private d: ChatDeps;

  constructor(deps: ChatDeps) {
    this.d = deps;
    this.history = new HistoryWriter((session, batch) => deps.host.appendEvent(session, batch), deps.onChange);
    this.persister = new Persister((ev) => this.write(ev));
  }

  /**
   * Already shown in a message of this chat. Where the user is (the open paper, a selected item or collection) counts
   * once per item, whatever page they are on; what they point at (a selection, an area, a picture) until it changes.
   */
  isShown(c: ContextChip): boolean {
    const h = this.shown.get(c.id);
    return h !== undefined && (c.kind === "reader" || c.kind === "item" || c.kind === "collection" || h === chipHash(c));
  }

  get busy(): boolean { return this.sending || this.waiting || this.tr.running !== null; }

  /** Fold an event into the transcript, ask for a render, and save it. */
  dispatch(ev: ChatEvent, persist = true): void {
    if (ev.t === "notice" && ev.compacted) { this.sent.clear(); this.shown.clear(); this.d.shownChanged(); } // the summary may have dropped what was sent
    if (ev.t === "permission") {
      if (ev.resolved !== undefined) this.pendingPermissions.delete(ev.id);
      else this.pendingPermissions.add(ev.id);
    }
    if (ev.t === "turn_end") this.pendingPermissions.clear();
    this.tr = applyEvent(this.tr, ev);
    this.d.onChange();
    if (persist && (this.saved || ev.t === "user")) this.persister.push(ev);
  }

  private write(ev: ChatEvent): void {
    if (!this.saved) return;
    this.saved = { ...this.saved, updatedAt: Date.now(), ...(this.session ? { agentSessionId: this.session.sessionId } : {}) };
    this.history.add(this.saved, ev);
  }

  async ensureSession(): Promise<AgentSession> {
    if (this.session) return this.session;
    if (this.starting) return this.starting;
    const gen = this.gen;
    const host = this.d.host;
    const p = (async () => {
      const set = host.getSettings();
      const prep = await host.prepareSession(this.resume?.cwd);
      this.cwd = prep.cwd;
      const backend = this.saved?.backend ?? set.backend;
      const sess = await host.runtime.start({
        backend, cwd: prep.cwd, brief: prep.brief, env: prep.env,
        ...(set.model[backend] ? { model: set.model[backend] } : {}),
        ...(set.mode[backend] ? { mode: set.mode[backend] } : {}),
        ...(set.effort[backend] ? { effort: set.effort[backend] } : {}),
        ...(!ownProviders(backend) ? { auth: set.auth[backend] } : {}),
        ...(backend !== "custom" && this.resume?.agentSessionId ? { resumeSessionId: this.resume.agentSessionId } : {}),
      });
      if (gen !== this.gen) { void sess.close().catch(() => {}); throw new Error("cancelled"); }
      this.session = sess;
      this.sent.clear(); // a new or resumed session: everything goes in full once (DESIGN.md "Context budget")
      this.resume = null;
      this.unsub = sess.on((ev) => {
        if (ev.t === "session_title") this.takeAgentTitle(ev.title); // before dispatch: the persist writes the new title to the index
        this.dispatch(ev);
        if (ev.t === "turn_start") void this.supplement();
        if (ev.t === "turn_end") {
          this.d.turnEnded(ev.stop);
          this.persister.flush();
          // Electron can deliver the prompt reply before the final streamed event.
          this.advance();
        }
      });
      return sess;
    })();
    this.starting = p;
    p.then(() => {}, () => {}).finally(() => { if (this.starting === p) this.starting = null; this.d.sessionChanged(); this.d.onChange(); });
    return p;
  }

  async closeSession(): Promise<void> {
    const s = this.session;
    this.unsub?.();
    this.unsub = null;
    this.session = null;
    this.starting = null;
    this.gen++;
    if (s) await s.close().catch(() => {});
    this.d.sessionChanged();
  }

  send(text: string, used: ContextChip[]): boolean {
    if (this.closed || this.loading || this.d.blockReason()) return false;
    try {
      const target = this.d.host.captureTurn();
      const item = { text, used, target, mode: this.session?.currentMode() };
      if (this.busy || this.queued.length) {
        this.queued.push(item);
        this.d.onChange();
        if (this.queued.length === 1) void this.supplement();
        this.advance();
      } else void this.run(item);
      return true;
    } catch (e) {
      this.dispatch({ t: "notice", level: "error", message: errMessage(e) }, false);
      return false;
    }
  }

  unqueue(index: number) {
    const item = this.queued[index];
    if (!item || item === this.injecting) return;
    this.queued.splice(index, 1);
    this.d.host.releaseTurn(item.target.token);
    this.d.onChange();
    if (index === 0) void this.supplement();
  }

  private async supplement() {
    const item = this.queued[0], active = this.active, session = this.session;
    if (!item || this.injecting || !active || !session?.supportsSteering || !session.steer || this.cancelled ||
        !this.tr.running || active.target.key !== item.target.key || item.mode !== session.currentMode()) return;
    this.injecting = item;
    this.d.onChange();
    let attempted = false;
    try {
      const next = new Map(this.sent);
      const plan = planContext(item.used, next);
      const ctx = this.d.host.describeContext(plan);
      if (ctx.images.length && !session.supportsImages) return;
      const said = await this.d.expand(item.text, this.cwd);
      if (this.active !== active || this.cancelled || !this.tr.running || this.injecting !== item) return;
      attempted = true;
      const accepted = await session.steer({
        text: [ctx.text, said].filter(Boolean).join("\n\n"), target: active.target,
        ...(ctx.images.length ? { images: ctx.images } : {}),
      });
      if (!accepted || this.injecting !== item) return;
      this.queued.shift();
      this.d.host.releaseTurn(item.target.token);
      this.lastSupplement = item.text;
      this.sent = next;
      this.lastContext = plan;
      this.dispatch({ t: "user", id: nextId("u") + Date.now().toString(36), text: item.text, canvasKey: active.target.key,
        chips: plan.filter(c => !c.repeat).map(summary), steered: true });
    } catch (e) {
      // An ambiguous response must not replay a potentially accepted canvas edit.
      if (attempted && this.injecting === item) {
        this.queued.shift();
        this.d.host.releaseTurn(item.target.token);
        this.dispatch({ t: "notice", level: "warn", message: "未能确认补充要求是否送达，已避免重复发送。\n" + item.text + "\n" + errMessage(e) });
      }
    } finally {
      this.injecting = undefined;
      this.d.onChange();
      if (this.queued[0] !== item) void this.supplement();
      this.advance();
    }
  }

  private advance() {
    if (this.closed || this.busy || !this.queued.length) return;
    void this.run(this.queued.shift()!);
  }

  private async run(item: FollowUp) {
    const { text, used, target } = item;
    const host = this.d.host;
    this.active = item;
    this.lastSupplement = "";
    this.cancelled = false;
    if (!this.saved) {
      const set = host.getSettings();
      // The chat's name starts on the first filled rung of its source's chain: agent summary can never be ready
      // here (it arrives during the turn), so agent falls to the focused paper, then the question. The source is
      // snapshotted onto the chat: changing the setting later never re-rules an existing conversation.
      const titleSource = set.titleSource;
      const paper = titleSource === "question" ? null : target.label;
      this.saved = { id: crypto.randomUUID(), title: paper ? clip(paper, 80) : clip(text, 60), titleSource, filePath: target.filePath, backend: set.backend, cwd: this.resume?.cwd ?? "", agentSessionId: this.resume?.agentSessionId ?? "", updatedAt: Date.now() };
    }
    this.sending = true;
    // The bubble shows what the composer showed: context already in this chat is only named to the agent, not shown again.
    const fresh = used.filter((c) => !this.isShown(c));
    for (const c of used) this.shown.set(c.id, chipHash(c));
    this.d.shownChanged();
    this.dispatch({ t: "user", id: nextId("u") + Date.now().toString(36), text, canvasKey: target.key, chips: fresh.map(summary) });
    try {
      const starting = this.ensureSession();
      // The focused paper's metadata and full-text file, prepared while the session starts (never longer than 1.5 s after).
      const paper = host.paperContext(used, starting).catch(() => [] as ContextChip[]);
      const sess = await starting;
      if (this.cancelled || this.closed) return;
      this.saved = { ...this.saved, agentSessionId: sess.sessionId, cwd: this.cwd || this.saved.cwd };
      let ctx = { text: "", images: [] as { mime: string; data: string }[] };
      const extra = await paper;
      try {
        const next = new Map(this.sent);
        const plan = planContext([...used, ...extra], next);
        ctx = host.describeContext(plan);
        this.sent = next;
        this.lastContext = plan;
      } catch { /* the question still goes */ }
      if (ctx.images.length && !sess.supportsImages) this.dispatch({ t: "notice", level: "warn", message: t("chat.noImages") });
      const said = await this.d.expand(text, this.cwd);
      if (this.cancelled || this.closed) return;
      await sess.prompt({
        target: { token: target.token, label: target.label },
        text: ["本轮画布工具绑定发送时的页面 " + target.label + "。其他页面的引用只供参考。", ctx.text, said].filter(Boolean).join("\n\n"),
        ...(sess.supportsImages && ctx.images.length ? { images: ctx.images } : {}),
      });
    } catch (e) {
      await this.fail(e);
    } finally {
      this.sending = false;
      this.active = undefined;
      host.releaseTurn(target.token);
      this.flush();
      this.d.onChange();
      this.advance();
    }
  }

  /** The agent named the conversation (ACP `session_info_update`): it replaces the fallback name whenever it arrives — unless the chat runs under another naming source, or the user has named it themselves. */
  private takeAgentTitle(title: string): void {
    const s = this.saved;
    const name = cleanTitle(title); // agent text: control characters and length are ours to bound (it renders as text, never markup)
    if (!s || !name || s.titleLocked || (s.titleSource === "paper" || s.titleSource === "question")) return;
    this.saved = { ...s, title: name };
  }

  /** A user rename, from the chat header or the history list: it wins over every automatic source, permanently. Empty changes nothing. */
  async rename(title: string): Promise<void> {
    const s = this.saved;
    const name = cleanTitle(title);
    if (!s || !name || (s.title === name && s.titleLocked)) return;
    // Take it in memory first: the transcript saver rewrites this chat's index entry from `this.saved` while the
    // answer streams, and a write queued behind the rename must not put the old title (and no lock) back.
    this.saved = { ...s, title: name, titleLocked: true };
    this.d.onChange();
    try { await this.d.host.renameSession(s.id, name); }
    catch (e) { if (this.saved?.id === s.id) this.saved = s; this.d.onChange(); throw e; }
  }

  /** A rename done elsewhere (the history list): when it is this open chat's, mirror it, so the header stays in step. */
  adoptRename(id: string, title: string): void {
    const s = this.saved;
    if (!s || s.id !== id) return;
    this.saved = { ...s, title, titleLocked: true };
    this.d.onChange();
  }

  /** Summarise the conversation now (the bridge's own /compact, when it has a verified one); a notice tells the result. */
  async compact(): Promise<void> {
    const s = this.session;
    if (!s?.canCompact || this.busy) return;
    this.sending = this.compacting = true;
    this.d.onChange();
    try {
      await s.compact();
    } catch (e) {
      await this.fail(e);
    } finally {
      this.sending = this.compacting = false;
      this.flush();
      this.d.onChange();
      this.advance();
    }
  }

  private async fail(e: unknown): Promise<void> {
    const msg = errMessage(e);
    if (msg === "cancelled") return;
    const running = this.tr.running;
    if (running) this.dispatch({ t: "turn_end", turn: running, stop: "error" });
    this.dispatch({ t: "notice", level: "error", message: this.session ? t("chat.stopped", { error: msg }) : t("chat.startFailed", { error: msg }), hint: t("chat.checkStatus") });
    // A rejected prompt means the bridge is gone: the next send starts a fresh one and resumes this chat.
    if (this.session) this.resume = this.saved;
    await this.closeSession();
    this.d.setupFailed();
  }

  async stop(): Promise<void> {
    this.cancelled = true;
    if (this.active) this.d.host.releaseTurn(this.active.target.token);
    const s = this.session;
    if (!s) return;
    // A question nobody answered is cancelled with the turn.
    const live = this.tr.messages.find((m) => m.role === "assistant" && m.id === this.tr.running);
    if (live && live.role === "assistant") for (const b of live.blocks) if (b.type === "permission" && b.resolved === undefined) s.respondPermission(b.id, null);
    try { await s.cancel(); } catch { /* the turn_end tells the story */ }
  }

  /** Ask again: the same text and chips as the message an answer replies to. */
  retry(assistantId: string): void {
    const u = promptFor(this.tr, assistantId);
    if (!u || this.busy) return;
    const { token, key } = this.d.host.captureTurn();
    this.d.host.releaseTurn(token);
    if (u.canvasKey !== key) {
      this.dispatch({ t: "notice", level: "warn", message: "原消息的画布或选区已有变化，请确认目标后重新发送。" }, false);
      return;
    }
    void this.send(u.text, u.chips.map(c => ({ ...c, auto: false, pinned: false })));
  }

  answerPermission(turn: string, permId: string, optionId: string): void {
    const m = this.tr.messages.find((x) => x.role === "assistant" && x.id === turn);
    const b = m && m.role === "assistant" ? m.blocks.find((x) => x.type === "permission" && x.id === permId) : undefined;
    if (!b || b.type !== "permission") return;
    this.session?.respondPermission(permId, optionId);
    this.dispatch({ t: "permission", turn, id: b.id, title: b.title, kind: b.kind, ...(b.input !== undefined ? { input: b.input } : {}), options: b.options, resolved: optionId, ...(b.name ? { name: b.name } : {}) });
  }

  /** Change the model, effort or permission mode: save `id` as that backend's choice ("" = the agent's default) and apply `apply` to the live session, unless it is already on it. */
  async pick(kind: "model" | "effort" | "mode", id: string, apply: string | undefined = id): Promise<void> {
    const s = this.d.host.getSettings();
    const backend = this.session?.backend ?? s.backend;
    const live = this.session;
    const now = kind === "model" ? live?.currentModel() : kind === "effort" ? live?.currentEffort() : live?.currentMode();
    if (live && apply && apply !== now) await (kind === "model" ? live.setModel(apply) : kind === "effort" ? live.setEffort(apply) : live.setMode(apply));
    await this.d.host.setSettings({ [kind]: { ...s[kind], [backend]: id } } as Partial<PanelSettings>);
  }

  async dispose() {
    this.closed = true;
    this.injecting = undefined;
    for (const item of this.queued.splice(0)) this.d.host.releaseTurn(item.target.token);
    if (this.busy) await this.stop();
    this.flush();
    await this.closeSession();
  }

  async load(s: SavedSession) {
    this.saved = this.resume = s;
    this.loading = true;
    try {
      const page = await this.d.host.loadPage(s.id);
      this.history.resume(page.size);
      this.olderCursor = page.before;
      this.tr = replay(page.events);
      if (this.tr.running) this.tr = applyEvent(this.tr, { t: "turn_end", turn: this.tr.running, stop: "cancelled" });
      if (page.skipped) this.dispatch({ t: "notice", level: "warn", message: "有 " + page.skipped + " 条历史记录无法显示，原文件已保留。" }, false);
    } catch (e) {
      this.tr = replay([{ t: "notice", level: "error", message: t("chat.loadFailed", { error: errMessage(e) }) }]);
    } finally { this.loading = false; this.d.onChange(); }
  }

  async older() {
    if (!this.saved || this.loading || !this.olderCursor) return;
    this.loading = true;
    const cursor = this.olderCursor;
    try {
      const page = await this.d.host.loadPage(this.saved.id, cursor);
      this.olderCursor = page.before;
      if (page.skipped) this.dispatch({ t: "notice", level: "warn", message: "有 " + page.skipped + " 条历史记录无法显示，原文件已保留。" }, false);
      const prior = replay(page.events).messages.map(m => m.role === "notice" ? { ...m, id: cursor + "-" + m.id } : m);
      this.tr = { ...this.tr, messages: [...prior, ...this.tr.messages] };
    } catch (e) {
      this.dispatch({ t: "notice", level: "error", message: errMessage(e) }, false);
    } finally { this.loading = false; this.d.onChange(); }
  }

  flush() { this.persister.flush(); return this.history.flush(); }
}
