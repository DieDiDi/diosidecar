// SPDX-License-Identifier: AGPL-3.0-or-later
// Sourced from plugin/src/ui/index.ts in 54yyyu/zotero-mcp. See THIRD_PARTY_NOTICES.md.
// The panel: `mountPanel(root, host)` renders into a shadow root and returns its handle. This file wires
// the parts together: header, the feed and composer (the chat), and the other screens. The conversation is
// in chat.ts, setup health in health.ts, and the DOM of each part in messages / composer / views.
import type { BackendId, Catalog, MountPanel, PanelHost, ZoteroRef } from "../types.ts";
import { STYLES } from "./styles.ts";
import { Look } from "./appearance.ts";
import { clear, cleanTitle, clip, copyText, env, errMessage, h, icon, initEnv, setKids } from "./dom.ts";
import { Composer } from "./composer.ts";
import { imageChips, imageFiles } from "./images.ts";
import { chatStats, contextFill, sentLine } from "./economy.ts";
import type { Choices, SlashItem } from "./composer.ts";
import { Chat } from "./chat.ts";
import { ChipState } from "./context.ts";
import { BLOCKING, Health } from "./health.ts";
import { Feed } from "./messages.ts";
import { answerNote } from "./notes.ts";
import { answerText, promptFor } from "./transcript.ts";
import { settingsView } from "./settings.ts";
import { ownProviders } from "./settings-model.ts";
import { BACKEND_LABEL, BACKENDS, emptyState, historyView, setupCard, statusView } from "./views.ts";
import { welcomeView } from "./welcome.ts";
import { enabledSkills, invocationText, parseInvocation, pinned, skillPath } from "./skills-model.ts";
import { language, resolveLanguage, setLanguage, t } from "../i18n.ts";

const words = (zh: string, en: string) => language().startsWith("zh") ? zh : en;
interface ChatTab {
  chat: Chat; chips: ChipState; draft: string; number: number; unread: boolean;
  scroll?: ReturnType<Feed["bookmark"]>;
}
type View = "chat" | "history" | "settings" | "status" | "welcome";


export const mountPanel: MountPanel = (root, host) => {
  initEnv(root);
  return new Panel(root, host).handle;
};

class Panel {
  readonly handle: ReturnType<MountPanel>;
  private root: ShadowRoot;
  private host: PanelHost;
  private tabs: ChatTab[] = [];
  private serial = 0;
  private tabsEl!: HTMLElement;
  private earlierEl!: HTMLElement;
  private pendingEl!: HTMLElement;
  private tabKey = "";
  private pendingKey = "";
  private chat: Chat;
  private health: Health;
  private chips: ChipState;
  // Drawn by build(), and again when the interface language changes (relabel).
  private feed!: Feed;
  private composer!: Composer;
  private app!: HTMLElement;
  private chatEl!: HTMLElement;
  private viewEl!: HTMLElement;
  private setupSlot!: HTMLElement;
  private statusBtn!: HTMLButtonElement;
  private accountEl!: HTMLElement;
  private historyBtn!: HTMLButtonElement;
  /** The chat's name at the top; click to rename. Drawn by build()/render(), rebuilt by relabel(). */
  private titleBtn!: HTMLButtonElement;
  /** The inline rename input while it is open; render() must leave it alone. */
  private titleInput: HTMLInputElement | null = null;
  private look!: Look;

  private view: View = "chat";
  private activeView: { render?: () => void; refresh?: () => void } | null = null;
  private pendingRender = false;
  private emptyShown: boolean | null = null;
  private autoPicked = false;
  private disposers: (() => void)[] = [];
  private catalogs = new Map<BackendId, Catalog>();
  private seenImage: string;

  constructor(root: ShadowRoot, host: PanelHost) {
    this.root = root;
    this.host = host;
    this.seenImage = host.getSettings().appearance.image;
    this.health = new Health(host, () => this.onHealth());
    const first = this.createTab();
    this.chat = first.chat;
    this.chips = first.chips;
    const flush = () => { for (const tab of this.tabs) void tab.chat.flush(); };
    env.win.addEventListener("pagehide", flush);
    env.doc.addEventListener("visibilitychange", flush);
    this.disposers.push(() => {
      env.win.removeEventListener("pagehide", flush);
      env.doc.removeEventListener("visibilitychange", flush);
    });
    this.applyLanguage();
    this.build();

    this.disposers.push(host.onContextChange(() => this.refreshChips()), host.onThemeChange(() => { this.app.dataset.theme = host.theme(); }),
      host.onSettingsChange(() => this.onOutsideSettings()));
    this.refreshChips();
    this.onHealth();
    this.applyBehavior();
    void this.loadCatalog(false);
    this.render();
    void this.health.refresh();
    if (!host.getSettings().welcomed) this.show("welcome");

    this.handle = {
      dispose: () => this.dispose(),
      focusComposer: () => {
        const current = this.tabs.find(x => x.chat === this.chat);
        if (current) current.unread = false;
        this.show("chat"); this.render(); this.composer.focus();
      },
      runPrompt: (slot) => this.runPinned(slot),
    };
  }

  /** The DOM: header, feed, composer, the view host. The chat, its session and the chips live outside it. */
  private build(): void {
    const { root, host } = this;
    this.setupSlot = h("div.setupslot");
    this.accountEl = h("span.stat__t");
    this.feed = new Feed({
      open: (t) => void this.open(t),
      copy: (t) => void copyText(t),
      retry: (id) => this.chat.retry(id),
      answer: (turn, pid, oid) => this.chat.answerPermission(turn, pid, oid),
      checkSetup: () => this.show("status"),
      saveFile: (n, d, m) => host.saveFile(n, d, m),
      saveAnswer: async (id) => {
        const m = this.chat.tr.messages.find((x) => x.id === id);
        if (m?.role !== "assistant") throw new Error(t("chat.answerGone"));
        return host.saveNote(await answerNote(answerText(m), promptFor(this.chat.tr, id)?.text));
      },
      explain: () => this.send(t("answer.explainPrompt"), false), // the last answer again, the way a good teacher would start
    });
    this.composer = new Composer({
      search: (q) => host.search(q),
      chipFor: (hit) => host.chipFor(hit),
      open: (t) => void this.open(t),
      onSend: (t) => this.send(t),
      onStop: () => void this.chat.stop(),
      targetForChip: () => {
        const chips = this.chips;
        return chip => {
          chips.add(chip);
          if (chips === this.chips) this.refreshChips();
        };
      },
      onDrop: async (data) => {
        // Only the host reads a drop: Zotero's drag formats are not the UI's business.
        const chips = this.chips;
        const files = imageFiles(data);
        const dropped = await host.dropChips(data).catch(() => []);
        for (const c of dropped) chips.add(c, true);
        const pics = await imageChips(files);
        for (const c of pics) chips.add(c);
        if ((dropped.length || pics.length) && chips === this.chips) this.refreshChips();
        return dropped.length + pics.length;
      },
      onPasteImages: (files) => {
        const chips = this.chips;
        void imageChips(files).then(pics => {
          for (const c of pics) chips.add(c);
          if (pics.length && chips === this.chips) this.refreshChips();
        });
      },
      onRemoveChip: (c) => { this.chips.remove(c); this.refreshChips(); },
      onTogglePin: (c) => { this.chips.togglePin(c); this.refreshChips(); },
      onPick: (kind, id) => void this.pick(kind, id),
      loadChoices: async () => { await this.loadCatalog(true); return this.choices(); },
      switchAgent: (id) => this.switchAgent(id),
      hasMessages: () => this.chat.tr.messages.length > 0,
      onFirstFocus: () => { if (!this.chat.session && !this.chat.starting && !this.health.blockReason()) void this.chat.ensureSession().catch(() => {}); },
      checkSetup: () => this.show("status"),
      onNewChat: () => void this.newChat(),
      contextInfo: () => ({ stats: chatStats(this.chat.tr), showCost: host.getSettings().showUsage, sent: sentLine(this.chat.lastContext), canCompact: !!this.chat.session?.canCompact }),
      onCompact: () => void this.chat.compact(),
      slashItems: () => this.slashItems(),
    });

    const btn = (label: string, ic: Parameters<typeof icon>[0], onclick: () => void) =>
      h("button.iconbtn", { type: "button", "aria-label": label, title: label, onclick }, icon(ic)) as HTMLButtonElement;
    this.titleInput = null;
    this.titleBtn = h("button.hd__title", { type: "button", hidden: true, title: t("header.renameTip"), "aria-label": t("header.renameTip"), onclick: () => this.editTitle() }) as HTMLButtonElement;
    this.historyBtn = btn(t("history.title"), "history", () => this.show(this.view === "history" ? "chat" : "history"));
    this.statusBtn = h("button.stat", { type: "button", onclick: () => this.show(this.view === "status" ? "chat" : "status") }, h("span.stat__dot"), this.accountEl) as HTMLButtonElement;
    const hd = h("header.hd", null,
      btn(t("header.close"), "close", () => (root.host ?? this.app).dispatchEvent(new env.win.CustomEvent("zmc-close", { bubbles: true, composed: true }))),
      btn(t("common.newChat"), "plus", () => void this.newChat()), this.historyBtn,
      h("span.hd__fill", null, this.titleBtn), this.statusBtn,
      btn(t("settings.title"), "gear", () => this.show(this.view === "settings" ? "chat" : "settings")));
    this.tabKey = this.pendingKey = "";
    this.tabsEl = h("div.dtabs", { role: "tablist", "aria-label": words("对话", "Conversations"), hidden: true });
    this.earlierEl = h("button.lnk.earlier", { type: "button", onclick: () => void this.earlier(), hidden: true },
      words("加载更早的消息", "Load earlier messages"));
    this.pendingEl = h("div.dnotes", { hidden: true });
    this.chatEl = h("div.chat", null, this.tabsEl, this.earlierEl, this.feed.el,
      h("div.dock", null, this.setupSlot, this.pendingEl, this.composer.el));
    this.viewEl = h("div.viewhost", { hidden: true });
    this.app = h("div.zmc", { dataset: { theme: host.theme(), view: "chat" }, onkeydown: (e: KeyboardEvent) => this.onKey(e) }, hd, h("div.body", null, this.chatEl, this.viewEl));
    this.look = new Look(this.app, host);
    this.look.apply();
    root.append(h("style", { text: STYLES }), this.app);
  }

  /** The setting, else Zotero's language; true when it changed. */
  private applyLanguage(): boolean { return setLanguage(resolveLanguage(this.host.getSettings().uiLanguage, this.host.locale())); }

  /** The interface language changed: everything is drawn again in it. The chat, its session, the chips and the draft stay. */
  private relabel(): void {
    const draft = this.composer.ta.value;
    const scroll = this.feed.bookmark();
    const view = this.view;
    this.composer.dispose();
    this.feed.dispose();
    clear(this.root);
    this.emptyShown = null;
    this.build();
    this.composer.setText(draft);
    this.refreshChips();
    this.applyBehavior();
    this.render();
    this.show(view, view === "settings" ? "#look" : undefined);
    if (view === "chat") this.feed.restore(scroll);
  }

  // ───────────────────────────── screens ─────────────────────────────

  /** `at`: a card to scroll to (the empty state's Edit opens Settings at Skills and prompts). */
  private show(v: View, at?: string): void {
    // Until the welcome is finished or skipped it stands in for the chat.
    if (v === "chat" && !this.host.getSettings().welcomed) v = "welcome";
    if (this.view === "chat" && v !== "chat") {
      const open = this.tabs.find(x => x.chat === this.chat);
      if (open) open.scroll = this.feed.bookmark();
    }
    const returning = this.view !== "chat" && v === "chat";
    this.view = v;
    this.app.dataset.view = v;
    this.chatEl.hidden = v !== "chat";
    this.viewEl.hidden = v === "chat";
    this.historyBtn.setAttribute("aria-pressed", String(v === "history"));
    this.statusBtn.setAttribute("aria-pressed", String(v === "status"));
    this.activeView = null;
    clear(this.viewEl);
    if (v === "chat") {
      const current = this.tabs.find(x => x.chat === this.chat);
      if (current) current.unread = false;
      this.composer.focus();
      if (returning) { this.render(); this.feed.restore(current?.scroll); }
      return;
    }
    const back = () => this.show("chat");
    const host = this.host;
    const screen =
      v === "history" ? historyView(this.checkedHistoryHost(), { current: () => this.chat.saved?.id ?? null, back,
        resume: s => void this.openSaved(s), deleted: () => {}, renamed: s => this.tabs.forEach(x => x.chat.adoptRename(s.id, s.title)) })
      : v === "welcome" ? welcomeView(host, this.health, { done: () => void this.finishWelcome(), recheck: () => void this.health.refresh(), changed: () => this.onSettings(), openSettings: () => this.show("settings") })
      : v === "status" ? statusView(host, { back, initial: this.health.checks, openSettings: () => this.show("settings"), changed: (c) => this.health.set(c) })
      : settingsView(this.checkedHistoryHost(), { back, statuses: () => this.health.statuses, refreshStatuses: () => void this.health.refreshStatuses().then(() => this.activeView?.render?.()), changed: () => this.onSettings(), look: this.look,
        createSkill: () => void this.newChat().then(() => { this.composer.setText("/create-skill "); this.composer.focus(); }) });
    this.activeView = screen;
    this.viewEl.append(screen.el);
    this.activeView.refresh?.();
    (this.viewEl.querySelector(".vw__head button, .wcard--on") as HTMLElement | null)?.focus();
    if (at) this.viewEl.querySelector(at)?.scrollIntoView({ block: "start" });
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key !== "Escape" || this.view === "chat" || this.view === "welcome" || e.defaultPrevented || (e.target as HTMLElement | null)?.tagName === "SELECT") return;
    e.preventDefault();
    this.show("chat");
  }

  /** Rename the open chat: an inline input in the header. Enter saves (and locks), Esc and a click away cancel, an empty change does nothing. */
  private editTitle(): void {
    const saved = this.chat.saved;
    if (!saved || this.titleInput) return;
    const wrap = this.titleBtn.parentElement;
    if (!wrap) return;
    const input = h("input.input.hd__title-input", { type: "text", value: saved.title, maxlength: "120", "aria-label": t("header.renameTip") }) as HTMLInputElement;
    let closed = false;
    const done = (save: boolean) => {
      if (closed) return;
      closed = true;
      const name = cleanTitle(input.value);
      input.remove();
      this.titleInput = null;
      this.titleBtn.hidden = false;
      if (save && name && name !== saved.title) void this.chat.rename(name).catch((e) => this.warn(t("header.renameFailed", { error: errMessage(e) })));
      else this.render();
    };
    input.addEventListener("keydown", (e) => {
      // An Enter or Esc that belongs to an IME (Chinese, Japanese, Korean: picking a candidate) is not ours; keyCode 229 is WebKit's older way to say so.
      if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
      if (e.key === "Enter") { e.preventDefault(); done(true); }
      else if (e.key === "Escape") { e.preventDefault(); done(false); }
      e.stopPropagation(); // the panel's own Escape handler closes views; this Esc only closes the edit
    });
    input.addEventListener("blur", () => done(false));
    this.titleBtn.hidden = true;
    this.titleInput = input;
    wrap.append(input);
    input.focus();
    input.select();
  }

  /** A notice in the chat that is not saved with it. */
  private warn(message: string): void { this.chat.dispatch({ t: "notice", level: "warn", message }, false); }

  private async finishWelcome(): Promise<void> {
    await this.host.setSettings({ welcomed: true });
    this.show("chat");
    if (!env.win.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      this.chatEl.animate?.([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], { duration: 360, easing: "ease-out" });
      this.root.querySelector(".empty .mark")?.classList.add("mark--hello");
    }
  }

  private async open(target: string | ZoteroRef): Promise<void> {
    try { await this.host.open(target); } catch (e) { this.warn(t("chat.openFailed", { error: errMessage(e) })); }
  }

  private createTab() {
    let tab: ChatTab;
    const chat: Chat = new Chat({
      host: this.host,
      onChange: () => this.scheduleRender(),
      blockReason: () => chat.session || chat.saved ? null : this.health.blockReason(),
      turnEnded: stop => {
        if (this.chat !== chat || this.view !== "chat" || !this.app.getClientRects().length) tab.unread = true;
        else this.feed.announce(stop === "end_turn" ? t("chat.answerFinished") : t("chat.turnEnded"));
      },
      setupFailed: () => void this.health.refresh(),
      sessionChanged: () => { if (this.chat === chat) this.syncPickers(); },
      shownChanged: () => { if (this.chat === chat) this.refreshChips(); },
      expand: (text, cwd) => this.expand(text, cwd),
    });
    tab = { chat, chips: new ChipState(this.host), draft: "", unread: false, number: ++this.serial };
    this.tabs.push(tab);
    return tab;
  }

  private selectTab(tab: ChatTab) {
    const old = this.tabs.find(x => x.chat === this.chat);
    if (old?.chat !== tab.chat) {
      if (old) {
        old.draft = this.composer.ta.value;
        if (this.view === "chat" && this.app.getClientRects().length) old.scroll = this.feed.bookmark();
      }
      this.titleInput?.blur();
      this.chat = tab.chat;
      this.chips = tab.chips;
      this.feed.clear();
      this.emptyShown = null;
      this.composer.switchDraft(tab.draft);
      this.refreshChips();
      this.syncPickers();
      this.composer.setBlocked(this.chat.saved ? null : this.health.blockReason());
    }
    tab.unread = false;
    this.show("chat");
    this.render();
    if (old !== tab) this.feed.restore(tab.scroll);
    this.tabsEl.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  private async newChat() { this.selectTab(this.createTab()); }

  private async closeTab(tab: ChatTab, deleted = false) {
    if (!deleted) {
      if (tab.chat.busy || tab.chat.loading || tab.chat.queued.length) return;
      await tab.chat.flush();
      if (tab.chat.history.error || tab.chat.busy || tab.chat.history.dirty) { this.selectTab(tab); return; }
    }
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (this.chat === tab.chat) this.selectTab(this.tabs[Math.min(this.tabs.length - 1, index)] ?? this.createTab());
    void tab.chat.dispose();
    this.render();
  }

  private async openSaved(s: Parameters<Chat["load"]>[0]) {
    const open = this.tabs.find(tab => tab.chat.saved?.id === s.id);
    if (open) { this.selectTab(open); return; }
    const tab = this.createTab();
    const ready = tab.chat.load(s);
    this.selectTab(tab);
    await ready;
    if (tab.chat === this.chat) { this.syncPickers(); this.render(); this.feed.toBottom(false); }
  }

  private async earlier() {
    const chat = this.chat;
    const position = this.feed.bookmark(true);
    await chat.older();
    if (chat !== this.chat) return;
    this.render();
    this.feed.restore({ ...position, follow: false });
  }

  private checkedHistoryHost(): PanelHost {
    const host = this.host;
    const check = (tab: ChatTab) => {
      if (tab.chat.busy || tab.chat.loading || tab.chat.queued.length || tab.chat.history.dirty) {
        throw new Error(words("对话仍在运行或等待保存", "A conversation is running or awaiting save"));
      }
    };
    return {
      ...host,
      deleteSession: async id => {
        const tab = this.tabs.find(x => x.chat.saved?.id === id);
        if (tab) check(tab);
        await host.deleteSession(id);
        if (tab) await this.closeTab(tab, true);
      },
      clearHistory: async () => {
        const tabs = this.tabs.filter(tab => tab.chat.saved);
        tabs.forEach(check);
        await host.clearHistory();
        for (const tab of tabs) await this.closeTab(tab, true);
      },
    };
  }

  private paintTabs() {
    const parts = this.tabs.map(tab => {
      const c = tab.chat;
      const status = c.history.error ? "failed" : c.needsApproval ? "approval" : c.busy ? "running" : tab.unread ? "unread" : "idle";
      const label = c.saved?.title || t("common.newChat") + " " + tab.number;
      return { tab, status, label, selected: c === this.chat, close: !c.busy && !c.loading && !c.queued.length && !c.history.error };
    });
    const signature = JSON.stringify(parts.map(p => [p.tab.number, p.label, p.selected, p.status, p.close]));
    if (this.tabKey === signature) return;
    this.tabKey = signature;
    this.tabsEl.hidden = parts.length <= 1;
    const statusText: Record<string, string> = {
      failed: words("历史未保存", "History unsaved"), approval: words("待审批", "Approval needed"),
      running: words("回复中", "Responding"), unread: words("新回复", "New reply"), idle: "",
    };
    const scroll = this.tabsEl.scrollLeft;
    setKids(this.tabsEl, parts.map(({ tab, status, label, selected, close }) => {
      const title = [label, statusText[status]].filter(Boolean).join(" · ");
      return h("div.dtab", { dataset: { state: status, selected: String(selected) } },
        h("button.dtab__select", { type: "button", role: "tab", "aria-selected": String(selected), title, "aria-label": title,
          onclick: () => this.selectTab(tab) }, h("span.dtab__dot"), h("span.dtab__name", null, label)),
        close ? h("button.dtab__close", { type: "button", title: words("关闭对话标签", "Close tab"),
          "aria-label": words("关闭", "Close ") + label, onclick: () => void this.closeTab(tab) }, icon("close")) : null);
    }));
    this.tabsEl.scrollLeft = scroll;
  }

  private async copyUnsaved(chat: Chat) {
    const text = chat.tr.messages.flatMap(message => {
      if (message.role === "user") return [words("用户", "User") + "\n" + message.text];
      if (message.role === "assistant") return [words("助手", "Assistant") + "\n" + answerText(message)];
      return [message.message];
    }).join("\n\n");
    if (await copyText(text)) this.feed.announce(words("当前对话已复制", "Conversation copied"));
  }

  private paintPending() {
    const chat = this.chat;
    this.earlierEl.hidden = !chat.olderCursor;
    const key = JSON.stringify([chat.history.error, chat.active?.target.token, chat.lastSupplement, chat.injecting?.target.token,
      chat.queued.map(item => item.target.token), chat.loading, chat.needsApproval]);
    if (this.pendingKey === key) return;
    this.pendingKey = key;
    const rows: HTMLElement[] = [];
    if (chat.history.error) {
      rows.push(h("div.dnote.dnote--error", { role: "alert" },
        h("span", { title: chat.history.error }, words("历史未保存 · ", "Unsaved history · ") + chat.history.error),
        h("button.lnk", { type: "button", onclick: () => void chat.history.retry() }, words("重试保存", "Retry save")),
        h("button.lnk", { type: "button", onclick: () => void this.copyUnsaved(chat) }, words("复制对话", "Copy chat"))));
    }
    if (chat.active) {
      const label = chat.needsApproval ? words("待审批", "Approval needed") :
        chat.lastSupplement ? words("已补充到本轮", "Added to turn") : words("处理中", "Working on");
      rows.push(h("div.dnote", { role: "status" }, h("i.dtab__dot"), h("span", { title: chat.active.target.label }, label + " · " + chat.active.target.label)));
    }
    if (chat.loading) rows.push(h("div.dnote", null, words("正在读取历史…", "Loading…")));
    chat.queued.forEach((item, i) => {
      const label = chat.injecting === item ? words("发送中", "Sending") : words("待发送", "Queued");
      rows.push(h("div.dnote", null, h("span", { title: item.target.label + "\n" + item.text }, label + " · " + item.target.label + " · " + item.text),
        chat.injecting === item ? null : h("button.dtab__close", { type: "button", title: words("取消这条追问", "Remove follow-up"),
          "aria-label": words("取消这条追问", "Remove follow-up"), onclick: () => chat.unqueue(i) }, icon("close"))));
    });
    this.pendingEl.hidden = !rows.length;
    setKids(this.pendingEl, rows);
  }

  // ───────────────────────────── health and settings ─────────────────────────────

  /** The doctor or the backend list changed: the dot, the label, the empty state and whether Send works. */
  private onHealth(): void {
    const s = this.host.getSettings();
    const st = this.health.backend();
    this.statusBtn.dataset.state = this.health.state;
    // Say plainly who pays: a subscription's account name, or "API key". pi and OpenCode have neither: they use the providers set up in them.
    const label = s.backend === "custom" ? s.customAgent?.label || t("agent.custom.label") : ownProviders(s.backend) ? BACKEND_LABEL[s.backend] : s.auth[s.backend] === "api-key" ? t("header.apiKey", { agent: BACKEND_LABEL[s.backend] }) : st?.account || t("header.subscription", { agent: BACKEND_LABEL[s.backend] });
    this.accountEl.textContent = label;
    const bad = this.health.failing;
    const tip = { ok: t("status.allSet"), checking: t("common.checking"), unknown: t("header.statusUnknown"), warn: "", bad: "" }[this.health.state] || bad.map((c) => c.label).join(", ");
    this.statusBtn.title = t("header.statusTip", { status: tip });
    this.statusBtn.setAttribute("aria-label", t("header.statusLabel", { account: label, status: tip }));
    this.composer.setBlocked(this.chat.session || this.chat.saved ? null : this.health.blockReason());
    this.syncPickers(); // the agents' status dots
    this.paintEmpty();
    if (this.view === "welcome") {
      this.autoPick();
      this.activeView?.render?.();
    }
  }

  /** On the welcome, once the agents are known: if the chosen one is not usable and another is, start with that one. */
  private autoPick(): void {
    const st = this.health.statuses;
    if (this.autoPicked || !st) return;
    this.autoPicked = true;
    const chosen = this.host.getSettings().backend;
    const alt = st.find((b) => b.available);
    if (st.find((b) => b.id === chosen)?.available || !alt) return;
    void this.host.setSettings({ backend: alt.id }).then(() => { this.onSettings(); void this.health.refresh(); });
  }

  private onSettings(): void {
    if (this.applyLanguage()) this.relabel();
    this.catalogs.delete("custom");
    this.onHealth();
    this.applyBehavior();
    // An empty chat has no history to protect: let a changed backend take effect on the next send.
    if (!this.chat.tr.messages.length && this.chat.session && !this.chat.sending) void this.chat.closeSession();
    void this.loadCatalog(false);
    void this.health.refreshStatuses();
  }

  /** Saved elsewhere (Zotero's Settings pane, another window): the look, the behaviour, the pickers and an open settings screen follow. */
  private onOutsideSettings(): void {
    const image = this.host.getSettings().appearance.image;
    if (image !== this.seenImage) { this.seenImage = image; this.look.setImage(null); } else this.look.apply(); // a new picture is read again
    this.onSettings();
    if (this.view === "settings") this.activeView?.render?.();
  }

  /** What the composer's pickers show: the live session's values, else the saved choice over the backend's catalog. */
  private choices(): Choices {
    const s = this.host.getSettings();
    const sess = this.chat.session;
    const b = sess?.backend ?? this.chat.saved?.backend ?? s.backend;
    const cat = this.catalogs.get(b);
    const saved = (k: "model" | "mode" | "effort") => s[k][b] || cat?.[k];
    // The agent's own default: what this session started on by itself, else what a probe session started on.
    const defaultModel = (sess?.backend === b ? sess.defaultModel() : undefined) ?? cat?.model;
    return {
      backend: sess?.backend ?? b,
      agents: BACKENDS.map((id) => {
        const st = this.health.statuses?.find((x) => x.id === id);
        return { id, label: BACKEND_LABEL[id], available: st?.available, reason: st?.reason };
      }),
      defaultEffort: this.catalogs.get(sess?.backend ?? b)?.effort,
      models: sess?.models() ?? cat?.models ?? [], model: sess ? sess.currentModel() : saved("model"), defaultModel,
      efforts: sess?.efforts() ?? cat?.efforts ?? [], effort: sess ? sess.currentEffort() : saved("effort"),
      modes: sess?.modes() ?? cat?.modes ?? [], mode: sess ? sess.currentMode() : saved("mode"),
    };
  }

  private syncPickers(): void { this.composer.setChoices(this.choices()); }

  /** The chosen backend's models, modes and efforts. `strict`: let a failure reach the caller (a picker menu shows it). */
  private async loadCatalog(strict: boolean): Promise<void> {
    const b = this.host.getSettings().backend;
    if (b === "custom" && !strict) return this.syncPickers();
    if (this.catalogs.has(b) || this.chat.session?.backend === b) return this.syncPickers();
    const source = JSON.stringify(this.host.getSettings().customAgent);
    try {
      const catalog = await this.host.runtime.catalog(b);
      if (b !== "custom" || source === JSON.stringify(this.host.getSettings().customAgent)) this.catalogs.set(b, catalog);
    } catch (e) {
      if (strict) throw e;
    }
    this.syncPickers();
  }

  /** The composer's agent switch: new chats use `id`, and a chat with messages is replaced by a new one. */
  private async switchAgent(id: BackendId): Promise<void> {
    if (id === (this.chat.session?.backend ?? this.chat.saved?.backend ?? this.host.getSettings().backend)) return;
    await this.host.setSettings({ backend: id });
    if (this.chat.tr.messages.length) await this.newChat();
    this.onSettings();
  }

  /** A choice from the pickers; the model "" is the agent's own default (the saved choice is cleared). */
  private async pick(kind: "model" | "effort" | "mode", id: string): Promise<void> {
    try { await this.chat.pick(kind, id, kind === "model" && !id ? this.choices().defaultModel : id); } catch (e) { this.warn(t(kind === "model" ? "chat.switchModelFailed" : kind === "effort" ? "chat.switchEffortFailed" : "chat.switchModeFailed", { error: errMessage(e) })); }
    this.syncPickers();
  }

  /** The chat settings that this layer applies (the host applies the context ones). */
  private applyBehavior(): void {
    const s = this.host.getSettings();
    this.composer.setEnterToSend(s.enterToSend);
    this.feed.setOptions({ showThinking: s.showThinking, expandTools: s.expandTools, showUsage: s.showUsage });
  }

  // ───────────────────────────── the chat ─────────────────────────────

  /** The next message’s canvas stays visible even while a different page is being edited. */
  private refreshChips(): void { if (this.chat) this.composer.setChips(this.chips.current()); }

  private paintEmpty(): void {
    const s = this.host.getSettings();
    const first = this.health.first();
    const handlers = { recheck: () => void this.health.refresh(), openStatus: () => this.show("status"), openSettings: () => this.show("settings") };
    const card = () => (first ? setupCard(first, Math.max(0, this.health.failing.length - 1), handlers) : null);
    // A repaint (health, settings) keeps a keyboard user on the pinned row they were on.
    const slot = (this.root.activeElement as HTMLElement | null)?.closest?.(".pin")?.getAttribute("data-slot");
    this.feed.setEmpty(h("div.emptywrap", null, card(),
      emptyState({ pins: pinned(s), ready: !this.health.blockReason(), run: (n) => this.runPinned(n), edit: () => this.show("settings", "#skills") })));
    if (slot) (this.root.querySelector(`.pin[data-slot="${slot}"]`) as HTMLElement | null)?.focus();
    // Mid-conversation only a problem that stops chatting gets a card, above the composer.
    const mid = this.chat.tr.messages.length > 0 && first && (BLOCKING.has(first.id) || first.id === "backend");
    setKids(this.setupSlot, mid ? card() : null);
  }

  private send(text: string, fromDraft = true): void {
    if (!this.chat.session && !this.chat.saved && this.health.blockReason()) { this.show("status"); return; }
    const used = this.chips.current();
    if (!this.chat.send(text, used)) return;
    if (fromDraft) this.composer.clearDraft();
    this.chips.clearAdded();
    this.refreshChips();
    this.render();
    // Off: a reader asking from higher up keeps their place — and the follow state machine (follow.ts) keeps
    // holding it while the answer streams, since they already let go by scrolling up.
    if (this.host.getSettings().scrollOnSend) this.feed.toBottom(false);
  }

  /** A pinned item (the empty state's list, or its shortcut): a prompt sends its text, a skill runs on what is open. */
  private runPinned(slot: number): void {
    const p = pinned(this.host.getSettings()).find((x) => x.slot === slot);
    if (p) void (p.kind === "prompt" ? this.runText(p.prompt.text) : this.runSkill(p.name));
  }

  private runText(text: string): void {
    this.show("chat");
    if (this.view === "welcome") return;
    if (this.chat.busy || this.health.blockReason()) { this.composer.setText(text); this.composer.focus(); return; }
    this.send(text, false);
  }

  /** A pinned skill runs on what is open, as `/name` would. */
  private async runSkill(name: string): Promise<void> {
    if (!(await this.host.skills.list().catch(() => [])).some((k) => k.name === name)) { this.show("chat"); this.warn(t("chat.skillGone", { name })); return; }
    this.runText(`/${name}`);
  }

  /** What the `/` menu lists: skills and prompts that are on, and Summarise now where the agent has a verified /compact. */
  private async slashItems(): Promise<SlashItem[]> {
    const s = this.host.getSettings();
    const items: SlashItem[] = enabledSkills(s, await this.host.skills.list()).map((k) => ({ group: "Skills", id: k.name, label: `/${k.name}`, detail: k.description, insert: `/${k.name} ` }));
    for (const p of s.prompts) if (!p.off && (p.title || p.text)) items.push({ group: "Prompts", id: p.id, label: p.title || clip(p.text, 60), detail: p.title ? p.text : "", insert: p.text });
    if (this.chat.tr.messages.length && this.chat.session?.canCompact && !this.chat.busy) items.push({ group: "Agent", id: "compact", label: t("ring.compact"), detail: t("slash.compactDetail"), run: () => void this.chat.compact() });
    return items;
  }

  /** `/name rest` for a skill that is on: the skill is put in the agent's folder and the agent is told to read and follow it. */
  private async expand(text: string, cwd: string): Promise<string> {
    const inv = parseInvocation(text);
    if (!inv || this.host.getSettings().skills?.[inv.name]?.off) return text;
    if (!(await this.host.skills.list().catch(() => [])).some((k) => k.name === inv.name)) return text;
    const path = await this.host.skills.use(inv.name, cwd).catch(() => skillPath(inv.name));
    return invocationText(inv.name, inv.rest, path);
  }

  /** Batch renders: one per frame (a timer too, since a hidden window never gets a frame). */
  private scheduleRender(): void {
    if (this.pendingRender) return;
    this.pendingRender = true;
    const run = () => { if (this.pendingRender) { this.pendingRender = false; this.render(); } };
    env.win.requestAnimationFrame(run);
    env.win.setTimeout(run, 120);
  }

  private render(): void {
    const c = this.chat;
    this.paintTabs();
    this.paintPending();
    const empty = c.tr.messages.length === 0;
    if (this.emptyShown !== empty) { this.emptyShown = empty; this.paintEmpty(); }
    if (!this.titleInput) { // an open rename edit is not clobbered by a repaint
      const title = c.saved?.title ?? "";
      this.titleBtn.textContent = title;
      this.titleBtn.hidden = !title;
    }
    this.feed.update(c.tr, !c.busy);
    this.composer.setBusy(c.busy);
    this.composer.setContextFill(contextFill(c.tr));
    this.feed.setPending(c.sending && c.tr.running === null ? (c.compacting ? t("work.summarising") : c.starting ? t("work.starting", { agent: BACKEND_LABEL[this.host.getSettings().backend] }) : t("work.sending")) : null);
  }

  private dispose(): void {
    this.feed.dispose();
    for (const d of this.disposers.splice(0)) { try { d(); } catch { /* ignore */ } }
    this.composer.dispose();
    this.pendingRender = false;
    for (const tab of this.tabs.splice(0)) void tab.chat.dispose();
    clear(this.root);
  }
}
