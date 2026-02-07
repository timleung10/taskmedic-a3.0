import "./styles.css";
import { registerSW } from "virtual:pwa-register";
import {
  addChecklist,
  addProgress,
  loadDB,
  removeById,
  saveDB,
  toggleChecklist,
  type DB,
  type Item,
  updateText
} from "./store";
import { byId, fmtHM } from "./components/dom";
import { renderAddSheet, buildItemFromDraft, defaultDraft, type DraftAdd } from "./views/addSheet";
import { renderEditSheet } from "./views/editSheet";
import { renderList } from "./views/listView";
import { renderTools } from "./views/toolsView";
import { bindCardGestures } from "./ui/cards/gestures";
import { prefersReducedMotion, syncMotionPreference } from "./ui/cards/animations";
import { renderPillRow } from "./ui/cards/CardCollapsed";

registerSW({ immediate: true });

type Route = "list" | "tools";
const app = byId<HTMLElement>("app");

let db: DB;
let route: Route = "list";
let draft: DraftAdd = defaultDraft();
let editId: string | null = null;
const expandedIds = new Set<string>();
let listScrollY = 0;
let addWasOpen = false;
let editWasOpen = false;
let filtersOpen = false;
let unbindGestures: (() => void) | null = null;
let unbindShellScroll: (() => void) | null = null;
const CUSTOM_ORDER_CACHE_KEY = "taskmedic:custom-order-cache";
const SORT_CACHE_KEY = "taskmedic:sort-cache";
const CARD_EXPAND_MS = 240;
const CARD_COLLAPSE_MS = 220;
const CARD_FLIP_MS = 230;
const CARD_EASE = "cubic-bezier(0.22, 0.61, 0.36, 1)";
const cardAnimationControllers = new Map<string, AbortController>();
let cardExpansionTask: Promise<void> = Promise.resolve();
let requestedExpandedId: string | null = null;

const scribe = {
  running: false,
  startAt: undefined as number | undefined,
  elapsed: 0,
  log: [] as { t: number; text: string }[]
};

function setRoute(next: Route): void {
  route = next;
  render();
}

function openAdd(): void {
  addWasOpen = true;
  const d = byId<HTMLDialogElement>("addSheet");
  if (!d.open) d.showModal();
}

function closeAdd(): void {
  addWasOpen = false;
  const d = byId<HTMLDialogElement>("addSheet");
  if (d.open) d.close();
}

function openEdit(id: string): void {
  editId = id;
  editWasOpen = true;
  render();
  const d = byId<HTMLDialogElement>("editSheet");
  if (!d.open) d.showModal();
}

function closeEdit(): void {
  editWasOpen = false;
  const d = byId<HTMLDialogElement>("editSheet");
  if (d.open) d.close();
  editId = null;
  render();
}

async function commit(): Promise<void> {
  syncCustomOrderWithItems();
  writeCachedCustomOrder();
  writeCachedSort();
  db = { ...db, items: db.items.map((x) => x), prefs: { ...db.prefs }, customOrder: [...db.customOrder] };
  await saveDB(db);
}

function getItem(id: string): Item | null {
  return db.items.find((x) => x.id === id) ?? null;
}

function syncCustomOrderWithItems(): void {
  const ids = new Set(db.items.map((x) => x.id));
  db.customOrder = db.customOrder.filter((id) => ids.has(id));
  db.items.forEach((it) => {
    if (!db.customOrder.includes(it.id)) db.customOrder.push(it.id);
  });
}

function applyPlatformFlags(): void {
  const ua = navigator.userAgent ?? "";
  const isIOSDevice = /iPad|iPhone|iPod/.test(ua);
  const isIPadDesktopUA = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  document.documentElement.classList.toggle("platform-ios", isIOSDevice || isIPadDesktopUA);
}

function readCachedCustomOrder(): string[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_ORDER_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeCachedCustomOrder(): void {
  try {
    window.localStorage.setItem(CUSTOM_ORDER_CACHE_KEY, JSON.stringify(db.customOrder));
  } catch {}
}

function readCachedSort(): DB["prefs"]["sort"] | null {
  try {
    const raw = window.localStorage.getItem(SORT_CACHE_KEY);
    if (raw === "triage" || raw === "triageTime" || raw === "newest" || raw === "custom") return raw;
    return null;
  } catch {
    return null;
  }
}

function writeCachedSort(): void {
  try {
    window.localStorage.setItem(SORT_CACHE_KEY, db.prefs.sort);
  } catch {}
}

async function updateItem(id: string, fn: (it: Item) => Item): Promise<void> {
  const idx = db.items.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const it = db.items[idx];
  const next = fn({ ...it, updatedAt: Date.now() } as Item);
  db.items = [...db.items.slice(0, idx), next, ...db.items.slice(idx + 1)];
  await commit();
  render();
}

async function updateItemSilent(id: string, fn: (it: Item) => Item): Promise<void> {
  const idx = db.items.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const it = db.items[idx];
  const next = fn({ ...it, updatedAt: Date.now() } as Item);
  db.items = [...db.items.slice(0, idx), next, ...db.items.slice(idx + 1)];
  await commit();
}

async function deleteItem(id: string): Promise<void> {
  db.items = db.items.filter((x) => x.id !== id);
  db.customOrder = db.customOrder.filter((x) => x !== id);
  expandedIds.delete(id);
  await commit();
  if (editId === id) editId = null;
  render();
}

async function applyCustomOrder(orderedIds: string[]): Promise<void> {
  const known = new Set(db.items.map((x) => x.id));
  const next = orderedIds.filter((id) => known.has(id));
  db.customOrder = next;
  syncCustomOrderWithItems();
  await commit();
}

function toggleExpanded(id: string): void {
  if (expandedIds.has(id)) {
    expandedIds.delete(id);
    return;
  }
  expandedIds.clear();
  expandedIds.add(id);
}

function cssEscapeSafe(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value;
}

function raf(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function doubleRaf(): Promise<void> {
  await raf();
  await raf();
}

function getCardSurfaceById(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.tm-card-surface[data-card-id="${cssEscapeSafe(id)}"]`);
}

function getCardShellFromSurface(surface: HTMLElement): HTMLElement | null {
  return surface.closest(".tm-card-shell") as HTMLElement | null;
}

function getDetailsWrap(surface: HTMLElement): HTMLElement | null {
  return surface.querySelector<HTMLElement>(".card__detailsWrap");
}

function getDetailsInner(surface: HTMLElement): HTMLElement | null {
  return surface.querySelector<HTMLElement>(".card__detailsInner");
}

function readExpandedId(): string | null {
  for (const id of expandedIds) return id;
  return null;
}

function setExpandedDomState(surface: HTMLElement, expanded: boolean): void {
  surface.classList.toggle("is-expanded", expanded);
  surface.dataset.expanded = expanded ? "true" : "false";
  const wrap = getDetailsWrap(surface);
  if (wrap) wrap.setAttribute("aria-hidden", expanded ? "false" : "true");
}

function setCardRestState(surface: HTMLElement): void {
  const wrap = getDetailsWrap(surface);
  const inner = getDetailsInner(surface);
  const expanded = surface.classList.contains("is-expanded");
  if (!wrap) return;

  wrap.style.overflow = "hidden";
  wrap.style.marginTop = expanded ? "10px" : "0px";
  wrap.style.pointerEvents = expanded ? "auto" : "none";
  wrap.style.opacity = expanded ? "1" : "0";
  wrap.style.height = expanded ? "auto" : "0px";
  wrap.style.visibility = expanded ? "visible" : "hidden";
  if (inner) {
    inner.style.opacity = "1";
    inner.style.transform = "translateY(0)";
  }
}

function syncCardExpansionSnapshot(): void {
  document.querySelectorAll<HTMLElement>(".tm-card-surface").forEach((surface) => {
    const id = surface.dataset.cardId ?? "";
    if (!id) return;
    setExpandedDomState(surface, expandedIds.has(id));
    setCardRestState(surface);
  });
}

function cancelCardAnimation(id: string): void {
  const prev = cardAnimationControllers.get(id);
  if (prev) prev.abort();
  cardAnimationControllers.delete(id);
}

function captureShellRects(): Map<HTMLElement, DOMRect> {
  const first = new Map<HTMLElement, DOMRect>();
  document.querySelectorAll<HTMLElement>(".tm-card-shell").forEach((shell) => {
    first.set(shell, shell.getBoundingClientRect());
  });
  return first;
}

function animateShellFlip(first: Map<HTMLElement, DOMRect>, skipShell: HTMLElement | null): void {
  if (prefersReducedMotion()) return;
  document.querySelectorAll<HTMLElement>(".tm-card-shell").forEach((shell) => {
    if (shell === skipShell) return;
    const before = first.get(shell);
    if (!before) return;
    const after = shell.getBoundingClientRect();
    const dy = before.top - after.top;
    if (Math.abs(dy) < 0.5) return;
    shell.dataset.flipAnimating = "true";
    shell.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: CARD_FLIP_MS, easing: CARD_EASE, fill: "both" }
    ).finished
      .catch(() => {})
      .finally(() => {
        delete shell.dataset.flipAnimating;
      });
  });
}

async function animateCardExpand(id: string, firstRects: Map<HTMLElement, DOMRect>): Promise<void> {
  const surface = getCardSurfaceById(id);
  if (!surface) return;
  const shell = getCardShellFromSurface(surface);
  const wrap = getDetailsWrap(surface);
  const inner = getDetailsInner(surface);
  if (!wrap || !inner) return;

  cancelCardAnimation(id);
  const controller = new AbortController();
  const { signal } = controller;
  cardAnimationControllers.set(id, controller);

  setExpandedDomState(surface, true);
  wrap.style.visibility = "visible";
  wrap.style.pointerEvents = "auto";
  wrap.style.overflow = "hidden";
  wrap.style.marginTop = "10px";
  wrap.style.opacity = "1";

  const startHeight = wrap.getBoundingClientRect().height;
  wrap.style.height = `${startHeight}px`;
  await doubleRaf();
  if (signal.aborted) return;

  const targetHeight = Math.max(0, Math.ceil(inner.getBoundingClientRect().height));
  const noMotion = prefersReducedMotion();
  if (noMotion) {
    wrap.style.height = "auto";
    inner.style.opacity = "1";
    inner.style.transform = "translateY(0)";
    animateShellFlip(firstRects, shell);
    return;
  }

  const wrapAnim = wrap.animate(
    [{ height: `${startHeight}px`, opacity: 0.92 }, { height: `${targetHeight}px`, opacity: 1 }],
    { duration: CARD_EXPAND_MS, easing: CARD_EASE, fill: "both" }
  );
  const innerAnim = inner.animate(
    [{ opacity: 0.72, transform: "translateY(-2px)" }, { opacity: 1, transform: "translateY(0)" }],
    { duration: CARD_EXPAND_MS, easing: CARD_EASE, fill: "both" }
  );
  const plate = surface.querySelector<HTMLElement>(".tm-card-plate");
  const liftAnim = plate?.animate(
    [
      { transform: "translateY(0) scale(1)", boxShadow: "var(--shadow-card)" },
      { transform: "translateY(-1px) scale(1.006)", boxShadow: "var(--shadow-floating)" },
      { transform: "translateY(0) scale(1)", boxShadow: "var(--shadow-card)" }
    ],
    { duration: CARD_EXPAND_MS + 80, easing: CARD_EASE, fill: "both" }
  );

  animateShellFlip(firstRects, shell);

  try {
    await Promise.all([wrapAnim.finished, innerAnim.finished, liftAnim?.finished]);
  } catch {}
  if (signal.aborted) return;
  wrap.style.height = "auto";
  inner.style.opacity = "1";
  inner.style.transform = "translateY(0)";
  cardAnimationControllers.delete(id);
}

async function animateCardCollapse(id: string, firstRects: Map<HTMLElement, DOMRect>): Promise<void> {
  const surface = getCardSurfaceById(id);
  if (!surface) return;
  const shell = getCardShellFromSurface(surface);
  const wrap = getDetailsWrap(surface);
  const inner = getDetailsInner(surface);
  if (!wrap || !inner) return;

  cancelCardAnimation(id);
  const controller = new AbortController();
  const { signal } = controller;
  cardAnimationControllers.set(id, controller);

  wrap.style.visibility = "visible";
  wrap.style.pointerEvents = "none";
  wrap.style.overflow = "hidden";
  wrap.style.marginTop = "10px";
  wrap.style.opacity = "1";
  const startHeight = Math.max(0, wrap.getBoundingClientRect().height);
  wrap.style.height = `${startHeight}px`;
  await doubleRaf();
  if (signal.aborted) return;

  const noMotion = prefersReducedMotion();
  if (noMotion) {
    setExpandedDomState(surface, false);
    setCardRestState(surface);
    animateShellFlip(firstRects, shell);
    return;
  }

  const wrapAnim = wrap.animate(
    [{ height: `${startHeight}px`, opacity: 1 }, { height: "0px", opacity: 0 }],
    { duration: CARD_COLLAPSE_MS, easing: CARD_EASE, fill: "both" }
  );
  const innerAnim = inner.animate(
    [{ opacity: 1, transform: "translateY(0)" }, { opacity: 0.55, transform: "translateY(-2px)" }],
    { duration: CARD_COLLAPSE_MS, easing: CARD_EASE, fill: "both" }
  );

  setExpandedDomState(surface, false);
  animateShellFlip(firstRects, shell);

  try {
    await Promise.all([wrapAnim.finished, innerAnim.finished]);
  } catch {}
  if (signal.aborted) return;
  setCardRestState(surface);
  cardAnimationControllers.delete(id);
}

function enqueueExpandedState(nextId: string | null): void {
  requestedExpandedId = nextId;
  cardExpansionTask = cardExpansionTask.then(async () => {
    while (true) {
      const targetId = requestedExpandedId;
      const currentId = readExpandedId();
      if (targetId === currentId) return;

      // When switching from one expanded card to another, animate both in parallel.
      if (currentId && targetId && currentId !== targetId) {
        const first = captureShellRects();
        expandedIds.clear();
        expandedIds.add(targetId);
        await Promise.all([animateCardCollapse(currentId, first), animateCardExpand(targetId, first)]);
        if (requestedExpandedId !== targetId) continue;
        return;
      }

      if (currentId) {
        const first = captureShellRects();
        expandedIds.delete(currentId);
        await animateCardCollapse(currentId, first);
        if (requestedExpandedId !== targetId) continue;
      }

      if (targetId) {
        const first = captureShellRects();
        expandedIds.clear();
        expandedIds.add(targetId);
        await raf();
        if (requestedExpandedId !== targetId) continue;
        await animateCardExpand(targetId, first);
      }
      return;
    }
  });
}

function syncOutstandingPill(_id: string): void {
  const it = getItem(_id);
  if (!it) return;
  const safeId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(_id) : _id;
  const card = document.querySelector(`[data-card-id="${safeId}"]`);
  const row = card?.querySelector(".tm-pill-row");
  if (row) row.innerHTML = renderPillRow(it);
}

function startScribe(): void {
  if (scribe.running) return;
  scribe.running = true;
  scribe.startAt = Date.now() - scribe.elapsed;
}

function pauseScribe(): void {
  if (!scribe.running) return;
  scribe.running = false;
  if (scribe.startAt) scribe.elapsed = Date.now() - scribe.startAt;
}

function resetScribe(): void {
  scribe.running = false;
  scribe.startAt = undefined;
  scribe.elapsed = 0;
}

function tickScribe(): void {
  if (!scribe.running || !scribe.startAt) return;
  scribe.elapsed = Date.now() - scribe.startAt;
  if (route === "tools") render();
}
setInterval(tickScribe, 500);

function addScribeEntry(text: string): void {
  const mm = Math.floor(scribe.elapsed / 60000);
  const ss = Math.floor((scribe.elapsed % 60000) / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${pad(mm)}:${pad(ss)}`;
  scribe.log.unshift({ t: Date.now(), text: `${stamp} ${text}`.trim() });
}

async function wipeShift(): Promise<void> {
  db.items = [];
  expandedIds.clear();
  await commit();
  render();
}

function bindListGestures(): void {
  if (unbindGestures) {
    unbindGestures();
    unbindGestures = null;
  }

  if (route !== "list") return;
  const list = document.getElementById("list");
  if (!list) return;

  unbindGestures = bindCardGestures(list, {
    enableReorder: db.prefs.sort === "custom",
    onLongPressToggle: (id) => {
      if (!expandedIds.has(id)) {
        expandedIds.clear();
        expandedIds.add(id);
        render();
      }
    },
    onReorder: (orderedIds) => {
      void applyCustomOrder(orderedIds);
    }
  });
}

function bindShellScroll(): void {
  if (unbindShellScroll) {
    unbindShellScroll();
    unbindShellScroll = null;
  }

  const scroller = document.getElementById("contentScroll");
  if (!scroller) return;

  const onScroll = () => {
    if (route !== "list") return;
    if (addWasOpen || editWasOpen) return;
    listScrollY = scroller.scrollTop;
  };
  scroller.addEventListener("scroll", onScroll, { passive: true });
  unbindShellScroll = () => {
    scroller.removeEventListener("scroll", onScroll);
  };
}

function render(): void {
  const body = route === "list" ? renderList(db, expandedIds, filtersOpen) : renderTools(scribe);
  const addDialog = renderAddSheet(db, draft);
  const editDialog = editId
    ? (() => {
        const it = getItem(editId!);
        return it ? renderEditSheet(it) : "";
      })()
    : "";

  if (unbindGestures) {
    unbindGestures();
    unbindGestures = null;
  }

  app.innerHTML = `${body}${addDialog}${editDialog}`;

  const addD = document.getElementById("addSheet") as HTMLDialogElement | null;
  if (addWasOpen && addD && !addD.open) addD.showModal();

  const editD = document.getElementById("editSheet") as HTMLDialogElement | null;
  if (editWasOpen && editId && editD && !editD.open) editD.showModal();

  if (route === "list" && !addWasOpen && !editWasOpen) {
    requestAnimationFrame(() => {
      const scroller = document.getElementById("contentScroll");
      if (scroller) scroller.scrollTop = listScrollY;
    });
  }

  syncMotionPreference();
  bindShellScroll();
  bindListGestures();
  syncCardExpansionSnapshot();
}

function shouldIgnoreTap(btn: HTMLElement): boolean {
  const until = Number(btn.dataset.ignoreTapUntil ?? "0");
  return Number.isFinite(until) && Date.now() < until;
}

document.addEventListener("click", async (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  const btn = target.closest("[data-action]") as HTMLElement | null;
  if (!btn) return;

  const action = btn.getAttribute("data-action") ?? "";
  const tag = btn.tagName;
  const isField = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";

  if (isField) {
    const inEdit = editWasOpen && btn.closest("#editSheet");
    const inAdd = addWasOpen && btn.closest("#addSheet");
    if (inEdit || inAdd) return;
  }

  if (!isField) {
    e.preventDefault();
    e.stopPropagation();
  }

  if (action === "nav") {
    const next = (btn.getAttribute("data-route") ?? "list") as Route;
    setRoute(next);
    return;
  }

  if (action === "openAdd") {
    openAdd();
    return;
  }
  if (action === "closeAdd") {
    closeAdd();
    return;
  }

  if (action === "toggleFilters") {
    filtersOpen = !filtersOpen;
    const shell = document.querySelector(".tm-filter-shell") as HTMLElement | null;
    if (shell) {
      shell.classList.remove("is-opening", "is-closing");
      shell.classList.toggle("is-open", filtersOpen);
      shell.setAttribute("aria-hidden", filtersOpen ? "false" : "true");
    } else {
      render();
    }
    return;
  }

  if (action === "dragHandle") {
    return;
  }

  if (action === "tabJob") {
    draft = { ...draft, tab: "job" };
    render();
    openAdd();
    return;
  }
  if (action === "tabBleep") {
    draft = { ...draft, tab: "bleep" };
    render();
    openAdd();
    return;
  }

  if (action === "addDraftTask") {
    const text = draft.draftTaskText.trim();
    if (!text) return;
    draft = { ...draft, draftTasks: [...draft.draftTasks, { text }], draftTaskText: "" };
    render();
    openAdd();
    return;
  }

  if (action === "rmDraftTask") {
    const idx = Number(btn.getAttribute("data-idx") ?? "-1");
    if (idx < 0) return;
    draft = { ...draft, draftTasks: draft.draftTasks.filter((_, i) => i !== idx) };
    render();
    openAdd();
    return;
  }

  if (action === "wipeShift") {
    await wipeShift();
    return;
  }

  if (action === "toggleDraftCalledBack") {
    draft = { ...draft, calledBack: !draft.calledBack };
    render();
    openAdd();
    return;
  }

  if (action === "openEdit") {
    const id = btn.getAttribute("data-id") ?? "";
    if (id) {
      openEdit(id);
    }
    return;
  }

  if (action === "closeEdit") {
    closeEdit();
    return;
  }

  if (action === "cardTap") {
    const id = btn.getAttribute("data-id") ?? "";
    if (!id || shouldIgnoreTap(btn)) return;

    const isExpanded = expandedIds.has(id);
    const inExpandedPanel = Boolean(target.closest(".tm-card-expanded"));
    const inHeader = Boolean(target.closest(".tm-card-header"));

    if (!isExpanded) {
      enqueueExpandedState(id);
      return;
    }

    if (inHeader || !inExpandedPanel) {
      enqueueExpandedState(null);
    }
    return;
  }

  if (action === "toggleExpand") {
    const id = btn.getAttribute("data-id") ?? "";
    if (!id) return;
    enqueueExpandedState(expandedIds.has(id) ? null : id);
    return;
  }

  if (action === "toggleDone") {
    const id = btn.getAttribute("data-id") ?? "";
    if (!id) return;
    await updateItem(id, (it) => ({ ...it, done: !it.done }));
    return;
  }

  if (action === "deleteItem") {
    const id = btn.getAttribute("data-id") ?? "";
    if (!id) return;
    await deleteItem(id);
    return;
  }

  if (action === "toggleInlineCheck") {
    const id = btn.getAttribute("data-id") ?? "";
    const kind = (btn.getAttribute("data-kind") ?? "tasks") as "tasks" | "actions";
    const xid = btn.getAttribute("data-xid") ?? "";
    if (!id || !xid) return;

    const cardSurface = btn.closest(".tm-card-surface") as HTMLElement | null;
    if (cardSurface) {
      cardSurface.classList.add("suppress-press");
      window.setTimeout(() => cardSurface.classList.remove("suppress-press"), 160);
    }

    await updateItemSilent(id, (it) => {
      const arr = kind === "tasks" ? it.tasks : it.actions;
      const next = toggleChecklist(arr, xid);
      return kind === "tasks" ? ({ ...it, tasks: next }) : ({ ...it, actions: next });
    });

    const row = btn.closest(".tm-check-row");
    const nextChecked = btn.getAttribute("aria-checked") !== "true";
    btn.setAttribute("aria-checked", nextChecked ? "true" : "false");
    if (row) {
      row.classList.toggle("is-complete", nextChecked);
      row.setAttribute("data-done", nextChecked ? "true" : "false");
    }
    const timeNode = row?.querySelector<HTMLElement>(".tm-check-time");
    if (timeNode) timeNode.textContent = nextChecked ? `Completed ${fmtHM(Date.now())}` : "";
    syncOutstandingPill(id);
    return;
  }

  if (action === "addCheck") {
    const id = btn.getAttribute("data-id") ?? "";
    const kind = (btn.getAttribute("data-kind") ?? "tasks") as "tasks" | "actions";
    if (!id) return;
    const sheet = btn.closest("#editSheet") as HTMLElement | null;
    const input = sheet?.querySelector(`input[data-action="newTaskInput"][data-id="${id}"][data-kind="${kind}"]`) as HTMLInputElement | null;
    const text = input?.value.trim() ?? "";
    if (!text) return;
    await updateItem(id, (it) => {
      const arr = kind === "tasks" ? it.tasks : it.actions;
      const next = addChecklist(arr, text);
      return kind === "tasks" ? ({ ...it, tasks: next }) : ({ ...it, actions: next });
    });
    if (input) input.value = "";
    return;
  }

  if (action === "toggleCheck") {
    const id = btn.getAttribute("data-id") ?? "";
    const kind = (btn.getAttribute("data-kind") ?? "tasks") as "tasks" | "actions";
    const xid = btn.getAttribute("data-xid") ?? "";
    if (!id || !xid) return;
    await updateItemSilent(id, (it) => {
      const arr = kind === "tasks" ? it.tasks : it.actions;
      const next = toggleChecklist(arr, xid);
      return kind === "tasks" ? ({ ...it, tasks: next }) : ({ ...it, actions: next });
    });
    const nextChecked = btn.getAttribute("aria-checked") !== "true";
    btn.setAttribute("aria-checked", nextChecked ? "true" : "false");
    return;
  }

  if (action === "toggleCalledBack") {
    const id = btn.getAttribute("data-id") ?? "";
    if (!id) return;
    await updateItem(id, (it) =>
      it.type === "bleep" ? ({ ...it, calledBack: !it.calledBack } as Item) : it
    );
    return;
  }

  if (action === "rmCheck") {
    const id = btn.getAttribute("data-id") ?? "";
    const kind = (btn.getAttribute("data-kind") ?? "tasks") as "tasks" | "actions";
    const xid = btn.getAttribute("data-xid") ?? "";
    if (!id || !xid) return;
    await updateItem(id, (it) => {
      const arr = kind === "tasks" ? it.tasks : it.actions;
      const next = removeById(arr, xid);
      return kind === "tasks" ? ({ ...it, tasks: next }) : ({ ...it, actions: next });
    });
    return;
  }

  if (action === "addProgress") {
    const id = btn.getAttribute("data-id") ?? "";
    if (!id) return;
    const sheet = btn.closest("#editSheet") as HTMLElement | null;
    const input = sheet?.querySelector(`input[data-action="newProgressInput"][data-id="${id}"]`) as HTMLInputElement | null;
    const text = input?.value.trim() ?? "";
    if (!text) return;
    await updateItem(id, (it) => ({ ...it, progress: addProgress(it.progress, text) }));
    if (input) input.value = "";
    return;
  }

  if (action === "rmProgress") {
    const id = btn.getAttribute("data-id") ?? "";
    const pid = btn.getAttribute("data-pid") ?? "";
    if (!id || !pid) return;
    await updateItem(id, (it) => ({ ...it, progress: removeById(it.progress, pid) }));
    return;
  }

  if (action === "scribeStart") {
    startScribe();
    render();
    return;
  }
  if (action === "scribePause") {
    pauseScribe();
    render();
    return;
  }
  if (action === "scribeReset") {
    resetScribe();
    render();
    return;
  }

  if (action === "scribeQuick") {
    const txt = btn.getAttribute("data-text") ?? "";
    addScribeEntry(txt);
    render();
    return;
  }

  if (action === "scribeAdd") {
    const input = document.getElementById("scribeText") as HTMLInputElement | null;
    const txt = input?.value.trim() ?? "";
    if (!txt) return;
    addScribeEntry(txt);
    if (input) input.value = "";
    render();
    return;
  }

  if (action === "scribeClear") {
    scribe.log = [];
    render();
    return;
  }

  if (action === "scribeCopy") {
    const text = scribe.log
      .slice()
      .reverse()
      .map((x) => x.text)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {}
  }
});

document.addEventListener("pointerdown", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const check = target.closest('[data-action="toggleInlineCheck"]') as HTMLElement | null;
  if (!check) return;
  const cardSurface = check.closest(".tm-card-surface") as HTMLElement | null;
  if (!cardSurface) return;
  cardSurface.classList.add("suppress-press");
  check.dataset.suppressCard = "true";
});

document.addEventListener("pointerup", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const check = target.closest('[data-action="toggleInlineCheck"]') as HTMLElement | null;
  if (!check) return;
  if (check.dataset.suppressCard !== "true") return;
  const cardSurface = check.closest(".tm-card-surface") as HTMLElement | null;
  if (cardSurface) cardSurface.classList.remove("suppress-press");
  delete check.dataset.suppressCard;
});

document.addEventListener("pointercancel", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const check = target.closest('[data-action="toggleInlineCheck"]') as HTMLElement | null;
  if (!check) return;
  if (check.dataset.suppressCard !== "true") return;
  const cardSurface = check.closest(".tm-card-surface") as HTMLElement | null;
  if (cardSurface) cardSurface.classList.remove("suppress-press");
  delete check.dataset.suppressCard;
});

document.addEventListener("input", async (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;

  if (t.id === "search") {
    db.prefs.search = (t as HTMLInputElement).value;
    await commit();
    render();
    return;
  }
  if (t.id === "kind") {
    db.prefs.kind = (t as HTMLSelectElement).value as DB["prefs"]["kind"];
    await commit();
    render();
    return;
  }
  if (t.id === "filter") {
    db.prefs.filter = (t as HTMLSelectElement).value as DB["prefs"]["filter"];
    await commit();
    render();
    return;
  }
  if (t.id === "sort") {
    db.prefs.sort = (t as HTMLSelectElement).value as DB["prefs"]["sort"];
    await commit();
    render();
    return;
  }

  const form = t.closest("form");
  if (form && (form.id === "addJobForm" || form.id === "addBleepForm")) {
    const input = t as HTMLInputElement;
    const name = input.name;
    if (!name) return;
    if (input.type === "checkbox") draft = { ...draft, [name]: input.checked } as DraftAdd;
    else draft = { ...draft, [name]: input.value } as DraftAdd;
  }

  const act = t.getAttribute?.("data-action") ?? "";
  if (act === "editField") {
    const el = t as HTMLInputElement;
    const id = el.getAttribute("data-id") ?? "";
    const field = el.getAttribute("data-field") ?? "";
    if (id && field) await updateItemSilent(id, (it) => ({ ...it, [field]: el.value || undefined } as Item));
    return;
  }
  if (act === "editCheckText") {
    const el = t as HTMLInputElement;
    const id = el.getAttribute("data-id") ?? "";
    const kind = (el.getAttribute("data-kind") ?? "tasks") as "tasks" | "actions";
    const xid = el.getAttribute("data-xid") ?? "";
    if (!id || !xid) return;
    await updateItemSilent(id, (it) => {
      const arr = kind === "tasks" ? it.tasks : it.actions;
      const next = updateText(arr, xid, el.value);
      return kind === "tasks" ? ({ ...it, tasks: next }) : ({ ...it, actions: next });
    });
    return;
  }
  if (act === "editProgressText") {
    const el = t as HTMLInputElement;
    const id = el.getAttribute("data-id") ?? "";
    const pid = el.getAttribute("data-pid") ?? "";
    if (!id || !pid) return;
    await updateItemSilent(id, (it) => ({ ...it, progress: updateText(it.progress, pid, el.value) }));
  }
});

document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;
  if (e.key !== "Enter") return;

  const form = t.closest("form") as HTMLFormElement | null;
  if (!form) return;

  const input = t as HTMLInputElement;
  if ((form.id === "addJobForm" || form.id === "addBleepForm") && input.name === "draftTaskText") {
    e.preventDefault();
    draft = { ...draft, draftTaskText: input.value };
    const text = draft.draftTaskText.trim();
    if (!text) return;
    draft = { ...draft, draftTasks: [...draft.draftTasks, { text }], draftTaskText: "" };
    render();
    openAdd();
  }
});

document.addEventListener("submit", async (e) => {
  const form = e.target as HTMLFormElement | null;
  if (!form) return;

  if (form.id === "addJobForm" || form.id === "addBleepForm") {
    e.preventDefault();
    const item = buildItemFromDraft(draft);
    if (!item) return;

    db.items = [...db.items, item];
    await commit();
    draft = defaultDraft();
    render();
    closeAdd();
  }
});

document.addEventListener("change", async (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;
  const act = t.getAttribute?.("data-action") ?? "";

  if (act === "editUrgency") {
    const el = t as HTMLSelectElement;
    const id = el.getAttribute("data-id") ?? "";
    if (id) await updateItemSilent(id, (it) => ({ ...it, urgency: el.value as Item["urgency"] }));
    return;
  }

  if (act === "editReviewBy") {
    const el = t as HTMLInputElement;
    const id = el.getAttribute("data-id") ?? "";
    const val = el.value;
    if (id) await updateItemSilent(id, (it) => ({ ...it, reviewBy: val ? new Date(val).getTime() : undefined }));
    return;
  }
});

const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const onMotionChange = () => syncMotionPreference();
if (typeof motionQuery.addEventListener === "function") motionQuery.addEventListener("change", onMotionChange);
else motionQuery.addListener(onMotionChange);

(async function init() {
  applyPlatformFlags();
  db = await loadDB();
  const cachedSort = readCachedSort();
  if (cachedSort) db.prefs.sort = cachedSort;
  const cached = readCachedCustomOrder();
  if (cached.length) {
    const valid = new Set(db.items.map((x) => x.id));
    db.customOrder = cached.filter((id) => valid.has(id));
    syncCustomOrderWithItems();
  }
  render();
})();
