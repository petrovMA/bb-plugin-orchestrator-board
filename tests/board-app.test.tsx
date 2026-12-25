// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { rpcContract, sources } from "../src/board-contract.ts";
import type { Card, Snapshot } from "../src/board-contract.ts";
import { day } from "../src/rules.ts";

const app = await loadPluginApp(() => import("../app.tsx"));
const panel = app.navPanels[0]!;
const Page = panel.component;
const DEMO = { key: "DEMO", prefix: "DEMO", name: "Example project" };
const LAB = { key: "LAB", prefix: "LAB", name: "Lab project" };
const plain = { key: "bb:proj_plain", prefix: null, name: "Plain project" };
const hostile = '<img src="https://example.invalid/test.png"><script>throw new Error("example")</script>';

function card(id: string, title: string, overrides: Partial<Card> = {}): Card {
  return {
    threadId: `thr_demo_${id}`, bbProjectId: "proj_demo", project: DEMO, title, column: "wait",
    columnSince: Date.now() - 3_600_000 * 2, lastMovementAt: Date.now(), activeAgentCount: 0,
    pendingCount: 0, stale: false, grace: false, reason: null, preview: null, overrideUnavailable: false,
    ...overrides,
  };
}

function snapshot(cards: Card[] = []): Snapshot {
  const now = Date.now();
  return {
    revision: 1, updatedAt: now, lastCompleteAt: now, complete: true, stale: false,
    sources: sources.parse(Object.fromEntries(Object.keys(sources.shape).map(key => [key, { status: "ok", lastSuccessAt: now }]))),
    unclassifiedCount: 0, cards, projects: [DEMO, LAB, plain], staleDays: 3,
    waitVisibleCount: 0, waitCollapsedCount: 0, waitResolvedCount: 0,
  };
}

const sample = () => snapshot([
  card("question", "Ответить на вопрос", { pendingCount: 2, lastMovementAt: Date.now() - 7 * day, preview: hostile }),
  card("fresh", "Новая задача", { preview: "Последний ответ координатора" }),
  card("older", "Пример старого чата", { lastMovementAt: Date.now() - 4 * day }),
  card("active", "Работа в другом проекте", { project: LAB, column: "work", activeAgentCount: 2 }),
  card("paused", "Пауза вне трекера", { project: plain, column: "pause", reason: "Лимит", activeAgentCount: null, stale: true }),
]);

function show(read: () => Snapshot | Promise<Snapshot>, search = "?project=all", refresh = () => ({ revision: 2 }),
  actions: Record<string, (input: unknown) => unknown> = {}) {
  return renderSlot(panel, { subPath: "", experimental_search: search }, {
    experimental_rpcContract: rpcContract,
    rpc: { snapshot: read, refresh, badge: () => ({ count: null, stale: true }),
      project: () => ({ ok: false, code: "stopped" }), ...actions },
  });
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("registered page shows ordered columns, card details, safe text and keyboard-accessible links", async () => {
  expect(panel.path).toBe("board");
  expect(panel.title).toBe("Orchestrator Board");
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ob-clamped") && this.textContent === hostile ? 80 : 0;
  });
  const user = userEvent.setup();
  const slot = show(sample);
  const title = await slot.findByRole("link", { name: "Ответить на вопрос" });
  expect(title.getAttribute("href")).toBe("/threads/thr_demo_question");
  title.focus();
  expect(document.activeElement).toBe(title);
  const activate = vi.fn((event: Event) => event.preventDefault());
  title.addEventListener("click", activate);
  await user.keyboard("{Enter}");
  expect(activate).toHaveBeenCalledOnce();
  expect(slot.getAllByRole("heading", { level: 2 }).map(node => node.textContent)).toEqual([
    "Ждёт меня 2", "В работе 1", "На паузе 1",
  ]);
  const question = within(slot.getByRole("article", { name: "Ответить на вопрос" }));
  expect(question.getByText("2 ч")).toBeTruthy();
  expect(question.getByText("Ещё запросов: 1")).toBeTruthy();
  const trigger = question.getByRole("button", { name: /Раскрыть превью/ });
  trigger.focus();
  await user.keyboard("{Enter}");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(question.getByText(hostile).textContent).toBe(hostile);
  expect(slot.container.querySelector("script, img")).toBeNull();
  expect(title.contains(trigger)).toBe(false);
  await user.keyboard("{Enter}");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(slot.getByText("Последний ответ координатора")).toBeTruthy();
  expect(slot.queryByRole("button", { name: /Раскрыть превью · Новая задача/ })).toBeNull();
  expect(slot.getByRole("link", { name: "Пауза вне трекера" }).getAttribute("aria-describedby")?.split(" ")).toHaveLength(3);
  expect(slot.getByText("Лимит")).toBeTruthy();
  expect(slot.getByText("Агентов работает: неизвестно")).toBeTruthy();
  expect(slot.getByText("Данные устарели")).toBeTruthy();
});

test("project chips use the full counts and navigate through URL, local storage and Back/Forward", async () => {
  localStorage.setItem("orchestrator-board:project", "LAB");
  const user = userEvent.setup();
  const slot = show(sample, "");
  await slot.findByRole("link", { name: "Работа в другом проекте" });
  expect(slot.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "board", options: { experimental_search: "project=LAB", replace: true },
  });
  const demo = slot.getByRole("button", { name: "DEMO · Example project, 3 чата" });
  expect(demo.getAttribute("title")).toBe("Example project");
  await user.click(demo);
  expect(slot.getByRole("link", { name: "Ответить на вопрос" })).toBeTruthy();
  expect(slot.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "board", options: { experimental_search: "project=DEMO" },
  });
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=DEMO" />);
  expect(slot.getByRole("link", { name: "Ответить на вопрос" })).toBeTruthy();
  expect(localStorage.getItem("orchestrator-board:project")).toBe("DEMO");
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=LAB" />);
  expect(slot.getByRole("link", { name: "Работа в другом проекте" })).toBeTruthy();
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=DEMO" />);
  expect(slot.getByRole("link", { name: "Ответить на вопрос" })).toBeTruthy();
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=bb%3Aproj_plain" />);
  expect(slot.getByRole("button", { name: "Plain project, 1 чат" }).getAttribute("aria-pressed")).toBe("true");
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=all" />);
  expect(localStorage.getItem("orchestrator-board:project")).toBe("all");
});

test("search opens matching old chats temporarily and retains the project filter", async () => {
  const user = userEvent.setup();
  const slot = show(sample, "?project=DEMO");
  const group = await slot.findByRole("button", { name: "Давно без движения: 1" });
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByRole("link", { name: "Пример старого чата" })).toBeNull();
  const search = slot.getByRole("searchbox", { name: "Поиск по заголовку" });
  await user.type(search, "  СТАРОГО ");
  expect(group.getAttribute("aria-expanded")).toBe("true");
  expect(slot.getByRole("link", { name: "Пример старого чата" })).toBeTruthy();
  expect(slot.getByRole("heading", { name: "Ждёт меня 0" })).toBeTruthy();
  await user.clear(search);
  expect(group.getAttribute("aria-expanded")).toBe("false");
  await user.type(search, "Работа в другом");
  expect(slot.getByText("Нет чатов: DEMO · «Работа в другом»")).toBeTruthy();
});

test("valid zero-count selection persists; invalid URL waits for the catalog then uses replace", async () => {
  const partial = { ...sample(), complete: false, stale: true };
  partial.sources.tasks.status = "unavailable";
  let data = partial;
  const slot = show(() => data, "?project=UNKNOWN");
  await slot.findByText(/Данные доски неполные/);
  expect(slot.inspection.navigateCalls).toHaveLength(0);
  data = sample();
  await slot.behavior.experimental_invalidateRpc(["board"]);
  await vi.waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "board", options: { experimental_search: "project=all", replace: true },
  }));
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=LAB" />);
  data = snapshot(sample().cards.filter(card => card.project.key !== "LAB"));
  await slot.behavior.experimental_invalidateRpc(["board"]);
  await slot.findByText("Нет чатов: LAB");
  expect(slot.getByRole("button", { name: "LAB · Lab project, 0 чатов" }).getAttribute("aria-pressed")).toBe("true");
});

test("cold load, healthy empty board, first RPC failure and incomplete snapshots have distinct states", async () => {
  let finish!: (value: Snapshot) => void;
  const deferred = new Promise<Snapshot>(resolve => { finish = resolve; });
  const slot = show(() => deferred);
  expect(slot.getByText("Загрузка доски…")).toBeTruthy();
  await act(async () => finish(snapshot()));
  await slot.findByText("Открытых чатов-координаторов пока нет");
  slot.lifecycle.unmount();

  const failed = show(() => { throw new Error("example"); });
  await failed.findByText("Не удалось загрузить доску");
  expect(failed.queryByText("Пусто")).toBeNull();
  failed.lifecycle.unmount();

  const partial = snapshot();
  const incomplete = show(() => ({ ...partial, complete: false, stale: true, lastCompleteAt: null, unclassifiedCount: 1 }));
  await incomplete.findByText(/Данные доски неполные/);
  expect(incomplete.getByText(/неполный снимок от/)).toBeTruthy();
  expect(incomplete.getByText("Чатов с неопределённым состоянием: 1")).toBeTruthy();
  expect(incomplete.queryByText("Пусто")).toBeNull();
});

test.each([
  ["missing", "Плагин orchestrator не установлен"],
  ["disabled", "Плагин orchestrator выключен"],
  ["failed", "Плагин orchestrator не запущен"],
  ["unavailable", "Не удалось проверить состояние плагина orchestrator"],
])("shows the orchestrator %s state with the last known card", async (status, message) => {
  const data = { ...sample(), complete: false, stale: true };
  data.sources.orchestrator.status = status;
  const slot = show(() => data);
  await slot.findByText(message);
  expect(slot.getByRole("link", { name: "Ответить на вопрос" })).toBeTruthy();
  expect(slot.queryByText("Пусто")).toBeNull();
});

test("manual refresh invokes one server write; realtime updates the last successful time and preserves data on error", async () => {
  const refresh = vi.fn(() => ({ revision: 1 }));
  const user = userEvent.setup();
  const before = sample();
  let time = before.lastCompleteAt!;
  let fail = false;
  const slot = show(() => {
    if (fail) throw new Error("temporary");
    return { ...before, lastCompleteAt: time };
  }, "?project=all", refresh);
  const previous = await slot.findByText(/Обновляется автоматически · сверено/);
  const original = previous.textContent;
  await user.click(slot.getByRole("button", { name: "Обновить" }));
  expect(refresh).toHaveBeenCalledTimes(1);
  time += 60_000;
  await slot.behavior.experimental_invalidateRpc(["board"]);
  await vi.waitFor(() => expect(previous.textContent).not.toBe(original));
  fail = true;
  await slot.behavior.experimental_invalidateRpc(["board"]);
  await slot.findByText(/Показаны сохранённые данные/);
  expect(slot.getByRole("link", { name: "Ответить на вопрос" })).toBeTruthy();
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(slot.getByText(/Связь с BB прервана/)).toBeTruthy();
  fail = false;
  await slot.behavior.setRealtimeConnectionState("connected");
  await vi.waitFor(() => expect(slot.queryByText(/Показаны сохранённые данные/)).toBeNull());
});

test("hidden tab disables the live snapshot query and visibility restores it", async () => {
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const read = vi.fn(sample);
  const slot = show(read);
  await slot.findByRole("link", { name: "Ответить на вопрос" });
  await act(async () => {
    visible.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await slot.behavior.experimental_invalidateRpc(["board"]);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => {
    visible.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

test("nav badge reads its own RPC, shows stale counts and hides confirmed zero", async () => {
  const useBadge = panel.experimental_useBadge!;
  function Probe() {
    const badge = useBadge();
    return badge && <output aria-label={badge.label}>{badge.count}</output>;
  }
  let badge = { count: 2, stale: false };
  const slot = renderSlot({ component: Probe }, {}, { rpc: { badge: () => badge } });
  await slot.findByRole("status", { name: "Ждёт меня: 2" });
  expect(slot.inspection.rpcCalls.map(call => call.method)).toEqual(["badge"]);
  badge = { count: 2, stale: true };
  await slot.behavior.experimental_invalidateRpc(["board-badge"]);
  await slot.findByRole("status", { name: /Данные устарели/ });
  badge = { count: 0, stale: false };
  await slot.behavior.experimental_invalidateRpc(["board-badge"]);
  await vi.waitFor(() => expect(slot.queryByRole("status")).toBeNull());
});

test("browser history restores projects and leaving the panel stops snapshot reads", async () => {
  const user = userEvent.setup();
  const read = vi.fn(sample);
  history.replaceState(null, "", "?project=DEMO");
  const slot = show(read, location.search);
  const applyLocation = () => slot.lifecycle.rerender(<Page subPath="" experimental_search={location.search} />);
  window.addEventListener("popstate", applyLocation);
  try {
    await slot.findByRole("link", { name: "Ответить на вопрос" });
    await user.click(slot.getByRole("button", { name: /LAB · Lab project/ }));
    const navigation = slot.inspection.navigateCalls.at(-1);
    expect(navigation?.method).toBe("toPluginPanel");
    history.pushState(null, "", "?project=LAB");
    applyLocation();
    history.back();
    await slot.findByRole("link", { name: "Ответить на вопрос" });
    history.forward();
    await slot.findByRole("link", { name: "Работа в другом проекте" });
    slot.lifecycle.rerender(<div>Другая страница</div>);
    const calls = read.mock.calls.length;
    await slot.behavior.experimental_invalidateRpc(["board"]);
    expect(read).toHaveBeenCalledTimes(calls);
  } finally {
    window.removeEventListener("popstate", applyLocation);
    history.replaceState(null, "", location.pathname);
  }
});

test("mixed search keeps fresh matches and can reveal matching older cards", async () => {
  const user = userEvent.setup();
  const slot = show(() => snapshot([
    card("fresh", "Пример свежего чата"),
    card("older", "Пример старого чата", { lastMovementAt: Date.now() - 4 * day }),
    card("other", "Другой старый чат", { lastMovementAt: Date.now() - 4 * day }),
  ]));
  await slot.findByRole("link", { name: "Пример свежего чата" });
  await user.type(slot.getByRole("searchbox"), "ПрИмЕр");
  expect(slot.getByRole("link", { name: "Пример свежего чата" })).toBeTruthy();
  await user.click(slot.getByRole("button", { name: "Давно без движения: 1" }));
  expect(slot.getByRole("link", { name: "Пример старого чата" })).toBeTruthy();
  expect(slot.queryByRole("link", { name: "Другой старый чат" })).toBeNull();
});

const undoToken = "00000000-0000-4000-8000-000000000001";
const confirmation = "00000000-0000-4000-8000-000000000002";
const increased = "00000000-0000-4000-8000-000000000003";

test("opening actions does not archive; explicit idle archive focuses the next card and offers undo", async () => {
  const user = userEvent.setup();
  const original = sample();
  const first = original.cards[0];
  let data = original;
  const archive = vi.fn(() => {
    data = { ...original, revision: 2, cards: original.cards.slice(1) };
    return { status: "archived", revision: 2, undo: undoToken, remainingMs: 10_000, cascadeUncertain: false };
  });
  const undoArchive = vi.fn(() => {
    data = { ...original, revision: 3 };
    return { status: "restored", failed: 1, remainingMs: 0 };
  });
  const slot = show(() => data, "?project=all", undefined, { archive, undoArchive });
  const title = await slot.findByRole("link", { name: first.title });
  const trigger = slot.getByLabelText(`Действия чата · ${first.title}`);
  expect(title.contains(trigger)).toBe(false);
  expect(trigger.textContent).toBe("⋯");
  trigger.focus();
  await user.keyboard("{Enter}");
  expect(document.activeElement).toBe(slot.getByRole("button", { name: "В архив" }));
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await user.click(trigger);
  expect(archive).not.toHaveBeenCalled();
  await user.click(within(slot.getByRole("article", { name: first.title })).getByRole("button", { name: "В архив" }));
  expect(archive).toHaveBeenCalledWith({ threadId: first.threadId });
  const undo = await slot.findByRole("button", { name: `Вернуть · ${first.title}` });
  expect(slot.queryByRole("link", { name: first.title })).toBeNull();
  expect(document.activeElement).toBe(slot.getByRole("link", { name: "Новая задача" }));
  await user.click(undo);
  expect(undoArchive).toHaveBeenCalledWith({ threadId: first.threadId, undo: undoToken });
  await slot.findByText("Не удалось вернуть чатов: 1.");
  await slot.findByRole("link", { name: first.title });
  expect(slot.queryByRole("button", { name: /Вернуть/ })).toBeNull();
});

test("one chat can be restored while another archives, with separate progress", async () => {
  const user = userEvent.setup();
  const original = sample();
  const [first, second] = original.cards;
  let data = original;
  let finishSecond!: (result: { status: "error"; code: "unavailable" }) => void;
  let finishUndo!: (result: { status: "restored"; failed: number; remainingMs: number }) => void;
  const pendingSecond = new Promise(resolve => { finishSecond = resolve; });
  const pendingUndo = new Promise(resolve => { finishUndo = resolve; });
  const archive = vi.fn((input: unknown) => {
    if ((input as { threadId: string }).threadId === second.threadId) return pendingSecond;
    data = { ...original, revision: 2, cards: original.cards.slice(1) };
    return { status: "archived", revision: 2, undo: undoToken, remainingMs: 10_000, cascadeUncertain: true };
  });
  const restore = vi.fn()
    .mockReturnValueOnce(pendingUndo)
    .mockImplementationOnce(() => {
      data = { ...original, revision: 3 };
      return { status: "restored", failed: 0, remainingMs: 0 };
    });
  const slot = show(() => data, "?project=all", undefined, { archive, undoArchive: restore });
  await slot.findByRole("article", { name: first.title });
  async function archiveCard(target: Card) {
    const article = within(slot.getByRole("article", { name: target.title }));
    await user.click(article.getByRole("button", { name: `Действия чата · ${target.title}` }));
    await user.click(article.getByRole("button", { name: "В архив" }));
  }
  await archiveCard(first);
  const undo = await slot.findByRole("button", { name: `Вернуть · ${first.title}` });
  await slot.findByText(/BB мог также архивировать скрытые/);
  await archiveCard(second);
  expect(within(slot.getByRole("article", { name: second.title })).getByText("Архивируем…")).toBeTruthy();
  expect(within(slot.getByRole("status")).getByText(`Архивируем… ${second.title}`)).toBeTruthy();
  expect((undo as HTMLButtonElement).disabled).toBe(false);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  await user.click(undo);
  expect(restore).toHaveBeenCalledWith({ threadId: first.threadId, undo: undoToken });
  expect(undo.textContent).toBe("Возвращаем…");
  expect(within(slot.getByRole("status")).getByText(`Возвращаем… ${first.title}`)).toBeTruthy();
  await act(async () => finishUndo({ status: "restored", failed: 1, remainingMs: 8_000 }));
  expect(undo.textContent).toBe("Вернуть");
  await user.click(undo);
  await slot.findByRole("link", { name: first.title });
  expect(slot.queryByRole("button", { name: `Вернуть · ${first.title}` })).toBeNull();
  expect(within(slot.getByRole("status")).getByText(`Архивируем… ${second.title}`)).toBeTruthy();
  await act(async () => finishSecond({ status: "error", code: "unavailable" }));
});

test("archive dialog focuses cancel, accepts Escape and shows increased risk before another confirmation", async () => {
  const user = userEvent.setup();
  const sampleData = sample();
  const target = sampleData.cards.find(card => card.column === "work")!;
  const archive = vi.fn((input: unknown) => {
    const { confirmation: accepted } = input as { confirmation?: string };
    return { status: "confirm", confirmation: accepted ? increased : confirmation, active: true, unknown: !!accepted };
  });
  const slot = show(() => sampleData, "?project=all", undefined, { archive });
  const article = await slot.findByRole("article", { name: target.title });
  const trigger = within(article).getByLabelText(`Действия чата · ${target.title}`);
  async function requestArchive() {
    await user.click(trigger);
    await user.click(within(article).getByRole("button", { name: "В архив" }));
    return slot.findByRole("alertdialog", { name: "Архивировать чат?" });
  }
  let dialog = await requestArchive();
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Отмена" }));
  await act(async () => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(slot.queryByRole("alertdialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(archive).toHaveBeenCalledTimes(1);

  dialog = await requestArchive();
  await user.click(within(dialog).getByRole("button", { name: "В архив" }));
  await slot.findByText("Не удалось проверить всю работу в чате и связанных чатах.");
  dialog = slot.getByRole("alertdialog", { name: "Архивировать чат?" });
  expect(archive).toHaveBeenLastCalledWith({ threadId: target.threadId, confirmation });
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(slot.queryByRole("button", { name: /Вернуть/ })).toBeNull();
});

test("project action offers all tracker prefixes and auto and refreshes card and chip counts", async () => {
  const user = userEvent.setup();
  const base = sample();
  const target = base.cards[0];
  let data = base;
  const project = vi.fn((input: unknown) => {
    const value = (input as { project: string }).project;
    const selected = value === "auto" ? DEMO : LAB;
    data = { ...base, revision: data.revision + 1, cards: [
      { ...target, project: selected, ...(value !== "auto" && { overridePrefix: selected.prefix! }) },
      ...base.cards.slice(1),
    ] };
    return { ok: true, project: selected };
  });
  const slot = show(() => data, "?project=all", undefined, { project });
  const article = await slot.findByRole("article", { name: target.title });
  async function choose(value: string) {
    await user.click(within(article).getByLabelText(`Действия чата · ${target.title}`));
    await user.click(within(article).getByRole("button", { name: "Проект" }));
    const dialog = await slot.findByRole("dialog", { name: "Проект чата" });
    expect(within(dialog).getByRole("option", { name: "По проекту BB" })).toBeTruthy();
    await user.selectOptions(within(dialog).getByRole("combobox"), value);
    await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  }
  await choose("LAB");
  expect(project).toHaveBeenCalledWith({ threadId: target.threadId, project: "LAB" });
  await slot.findByRole("button", { name: "LAB · Lab project, 2 чата" });
  expect(within(article).getByText("LAB")).toBeTruthy();
  await choose("auto");
  expect(project).toHaveBeenLastCalledWith({ threadId: target.threadId, project: "auto" });
  await slot.findByRole("button", { name: "DEMO · Example project, 3 чата" });
});


test("null blur preserves both menu actions", async () => {
  const user = userEvent.setup();
  const data = sample();
  const target = data.cards[0];
  const archive = vi.fn(() => ({ status: "error", code: "unavailable" }));
  const slot = show(() => data, "?project=all", undefined, { archive });
  const article = await slot.findByRole("article", { name: target.title });
  const trigger = within(article).getByLabelText(`Действия чата · ${target.title}`);
  await user.click(trigger);
  fireEvent.blur(within(article).getByRole("button", { name: "В архив" }), { relatedTarget: null });
  await user.click(within(article).getByRole("button", { name: "В архив" }));
  expect(archive).toHaveBeenCalledTimes(1);
  await slot.findByText("Не удалось проверить состояние чата. Повторите действие.");
  await user.click(trigger);
  fireEvent.blur(within(article).getByRole("button", { name: "Проект" }), { relatedTarget: null });
  await user.click(within(article).getByRole("button", { name: "Проект" }));
  await slot.findByRole("dialog", { name: "Проект чата" });
});

test("archive warning waits for an existing dialog", async () => {
  const user = userEvent.setup();
  const data = sample();
  const [first, second] = data.cards;
  let finish!: (value: unknown) => void;
  const archive = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const slot = show(() => data, "?project=all", undefined, { archive });
  const a = within(await slot.findByRole("article", { name: first.title }));
  const b = within(slot.getByRole("article", { name: second.title }));
  await user.click(a.getByLabelText(`Действия чата · ${first.title}`));
  await user.click(a.getByRole("button", { name: "В архив" }));
  await user.click(b.getByLabelText(`Действия чата · ${second.title}`));
  await user.click(b.getByRole("button", { name: "Проект" }));
  await act(async () => finish({ status: "confirm", confirmation, active: true, unknown: false }));
  const dialog = slot.getByRole("dialog", { name: "Проект чата" });
  expect(within(dialog).getByText(second.title)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(within(await slot.findByRole("alertdialog")).getByText(first.title)).toBeTruthy();
});

type Slot = ReturnType<typeof show>;
const group = (slot: Slot, name: "Статус" | "Проект") => within(slot.getByRole("group", { name }));
const buttons = (slot: Slot, name: "Статус" | "Проект") =>
  group(slot, name).getAllByRole("button").map(node => node.getAttribute("aria-label"));
const headings = (slot: Slot) => slot.queryAllByRole("heading", { level: 2 }).map(node => node.textContent);
const titles = (slot: Slot) => slot.queryAllByRole("article").map(node => node.querySelector("h3")!.textContent);
const navigation = (slot: Slot) => slot.inspection.navigateCalls.at(-1);
const open = (search: string, replace = false) => ({
  method: "toPluginPanel", path: "board", options: { experimental_search: search, ...(replace && { replace }) },
});

test("status, project and search combine, and counts stay consistent with the collapsed group", async () => {
  const user = userEvent.setup();
  const slot = show(sample);
  await slot.findByRole("link", { name: "Ответить на вопрос" });
  expect(buttons(slot, "Статус")).toEqual(["Все, 5 чатов", "Ждут меня, 2 чата", "В работе, 1 чат", "На паузе, 1 чат"]);
  expect(group(slot, "Статус").getByRole("button", { name: /^Все,/ }).getAttribute("title")).toContain("Давно без движения");
  expect(headings(slot)).toHaveLength(3);
  const chipOrder = buttons(slot, "Проект").map(name => name!.split(",")[0]);

  const wait = group(slot, "Статус").getByRole("button", { name: "Ждут меня, 2 чата" });
  wait.focus();
  await user.keyboard("{Enter}");
  expect(wait.getAttribute("aria-pressed")).toBe("true");
  expect(group(slot, "Статус").getAllByRole("button", { pressed: true })).toEqual([wait]);
  expect(headings(slot)).toEqual(["Ждёт меня 2"]);
  expect(titles(slot)).toEqual(["Ответить на вопрос", "Новая задача"]);
  expect(slot.getByRole("button", { name: "Давно без движения: 1" })).toBeTruthy();
  expect(buttons(slot, "Проект")).toEqual([
    "Все проекты, 2 чата", "DEMO · Example project, 2 чата", "LAB · Lab project, 0 чатов", "Plain project, 0 чатов",
  ]);
  expect(buttons(slot, "Проект").map(name => name!.split(",")[0])).toEqual(chipOrder);
  const empty = group(slot, "Проект").getByRole("button", { name: /LAB/ });
  expect(empty.classList.contains("ob-zero")).toBe(true);
  expect((empty as HTMLButtonElement).disabled).toBe(false);

  await user.click(empty);
  expect(buttons(slot, "Статус")).toEqual(["Все, 1 чат", "Ждут меня, 0 чатов", "В работе, 1 чат", "На паузе, 0 чатов"]);
  expect(slot.getByText("Нет чатов: Ждут меня · LAB")).toBeTruthy();
  await user.click(group(slot, "Статус").getByRole("button", { name: "В работе, 1 чат" }));
  expect(headings(slot)).toEqual(["В работе 1"]);
  expect(titles(slot)).toEqual(["Работа в другом проекте"]);
  expect(buttons(slot, "Проект")[1]).toBe("DEMO · Example project, 0 чатов");

  await user.click(group(slot, "Проект").getByRole("button", { name: /DEMO/ }));
  await user.click(group(slot, "Статус").getByRole("button", { name: "Ждут меня, 2 чата" }));
  expect(buttons(slot, "Статус")[0]).toBe("Все, 3 чата");
  await user.type(slot.getByRole("searchbox"), "старого");
  expect(titles(slot)).toEqual(["Пример старого чата"]);
  expect(headings(slot)).toEqual(["Ждёт меня 0"]);
  expect(buttons(slot, "Статус").slice(0, 2)).toEqual(["Все, 3 чата", "Ждут меня, 2 чата"]);
});

test("a project with only old waiting chats keeps its chip and shows the collapsed group", async () => {
  const user = userEvent.setup();
  const slot = show(() => snapshot([
    card("fresh", "Свежий чат"),
    card("old", "Старый чат другого проекта", { project: LAB, lastMovementAt: Date.now() - 4 * day }),
  ]), "?project=all&status=wait");
  await slot.findByRole("link", { name: "Свежий чат" });
  await user.click(group(slot, "Проект").getByRole("button", { name: "LAB · Lab project, 0 чатов" }));
  expect(headings(slot)).toEqual(["Ждёт меня 0"]);
  expect(slot.queryByText(/Нет чатов/)).toBeNull();
  await user.click(slot.getByRole("button", { name: "Давно без движения: 1" }));
  expect(slot.getByRole("link", { name: "Старый чат другого проекта" })).toBeTruthy();
});

test("columns explain their statuses and a selected status leaves one full-width column", async () => {
  const slot = show(sample);
  await slot.findByRole("link", { name: "Ответить на вопрос" });
  expect(slot.getByText("Есть вопрос к вам или чат закончил ход")).toBeTruthy();
  expect(slot.getByText("Идёт ход или работают агенты")).toBeTruthy();
  expect(slot.getByText("Ход упал или исполнитель остановился")).toBeTruthy();
  expect(slot.container.querySelector(".ob-single")).toBeNull();
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=all&status=pause" />);
  expect(headings(slot)).toEqual(["На паузе 1"]);
  expect(slot.container.querySelector(".ob-columns.ob-single")).toBeTruthy();
  expect(slot.queryByText("Идёт ход или работают агенты")).toBeNull();
});

test("status is kept in the address and storage next to the project", async () => {
  localStorage.setItem("orchestrator-board:status", "work");
  localStorage.setItem("orchestrator-board:project", "LAB");
  const user = userEvent.setup();
  const slot = show(sample, "");
  await slot.findByRole("link", { name: "Работа в другом проекте" });
  expect(headings(slot)).toEqual(["В работе 1"]);
  expect(navigation(slot)).toEqual(open("project=LAB&status=work", true));
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=LAB&status=work" />);

  await user.click(group(slot, "Проект").getByRole("button", { name: /^Все проекты/ }));
  expect(navigation(slot)).toEqual(open("project=all&status=work"));
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=all&status=work" />);
  await user.click(group(slot, "Статус").getByRole("button", { name: /^На паузе/ }));
  expect(navigation(slot)).toEqual(open("project=all&status=pause"));
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=all&status=pause" />);
  expect(localStorage.getItem("orchestrator-board:status")).toBe("pause");
  await user.click(group(slot, "Статус").getByRole("button", { name: /^Все,/ }));
  expect(navigation(slot)).toEqual(open("project=all"));
  expect(headings(slot)).toHaveLength(3);
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=all" />);
  expect(headings(slot)).toHaveLength(3);
  expect(localStorage.getItem("orchestrator-board:status")).toBe("all");
});

test("an address without parameters restores the saved status", async () => {
  const slot = show(sample, "?project=all&status=pause");
  await slot.findByRole("link", { name: "Пауза вне трекера" });
  slot.lifecycle.rerender(<Page subPath="" experimental_search="" />);
  expect(headings(slot)).toEqual(["На паузе 1"]);
  expect(navigation(slot)).toEqual(open("project=all&status=pause", true));
});

test("an address without parameters restores the saved project chosen after opening", async () => {
  const user = userEvent.setup();
  const slot = show(sample);
  await slot.findByRole("link", { name: "Работа в другом проекте" });
  await user.click(group(slot, "Проект").getByRole("button", { name: /LAB/ }));
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=LAB" />);
  await user.click(group(slot, "Статус").getByRole("button", { name: /^В работе/ }));
  slot.lifecycle.rerender(<Page subPath="" experimental_search="?project=LAB&status=work" />);
  slot.lifecycle.rerender(<Page subPath="" experimental_search="" />);
  expect(navigation(slot)).toEqual(open("project=LAB&status=work", true));
  expect(group(slot, "Проект").getByRole("button", { name: /LAB/ }).getAttribute("aria-pressed")).toBe("true");
  expect(headings(slot)).toEqual(["В работе 1"]);
  expect(localStorage.getItem("orchestrator-board:project")).toBe("LAB");
});

test.each(["nope", "all", ""])("status=%j in the address falls back to all and is removed", async value => {
  localStorage.setItem("orchestrator-board:status", "work");
  const slot = show(sample, `?project=DEMO&status=${value}`);
  await slot.findByRole("link", { name: "Ответить на вопрос" });
  expect(group(slot, "Статус").getByRole("button", { name: /^Все,/ }).getAttribute("aria-pressed")).toBe("true");
  expect(headings(slot)).toHaveLength(3);
  expect(navigation(slot)).toEqual(open("project=DEMO", true));
  expect(localStorage.getItem("orchestrator-board:status")).toBe("all");
});

test("browser history restores the status, including all", async () => {
  history.replaceState(null, "", "?project=all");
  const slot = show(sample, location.search);
  const applyLocation = () => slot.lifecycle.rerender(<Page subPath="" experimental_search={location.search} />);
  window.addEventListener("popstate", applyLocation);
  try {
    await slot.findByRole("link", { name: "Ответить на вопрос" });
    history.pushState(null, "", "?project=all&status=work");
    applyLocation();
    expect(headings(slot)).toEqual(["В работе 1"]);
    history.back();
    await vi.waitFor(() => expect(headings(slot)).toHaveLength(3));
    history.forward();
    await vi.waitFor(() => expect(headings(slot)).toEqual(["В работе 1"]));
  } finally {
    window.removeEventListener("popstate", applyLocation);
    history.replaceState(null, "", location.pathname);
  }
});

test("an empty result names the filters and resets status, project and search", async () => {
  const user = userEvent.setup();
  const slot = show(sample, "?project=LAB&status=pause");
  await slot.findByText("Нет чатов: На паузе · LAB");
  const search = slot.getByRole("searchbox") as HTMLInputElement;
  await user.type(search, "нет такого");
  expect(slot.getByText("Нет чатов: На паузе · LAB · «нет такого»")).toBeTruthy();
  await user.click(slot.getByRole("button", { name: "Сбросить фильтры" }));
  expect(search.value).toBe("");
  expect(navigation(slot)).toEqual(open("project=all"));
  expect(headings(slot)).toHaveLength(3);
  expect(slot.queryByText(/Нет чатов/)).toBeNull();
  expect(slot.queryByRole("button", { name: "Сбросить фильтры" })).toBeNull();
  expect(document.activeElement).toBe(group(slot, "Статус").getByRole("button", { name: /^Все,/ }));
});

test.each(["incomplete data", "lost connection"])("an empty filter result with %s offers a reset without claiming there are no chats", async state => {
  const user = userEvent.setup();
  const incomplete = state === "incomplete data";
  const slot = show(() => ({ ...sample(), complete: !incomplete }), "?project=LAB&status=pause");
  await slot.findByRole("group", { name: "Статус" });
  await vi.waitFor(() => expect(buttons(slot, "Статус")[0]).toBe("Все, 1 чат"));
  if (!incomplete) await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(slot.getByText("По фильтру пока ничего не найдено")).toBeTruthy();
  expect(slot.queryByText(/Нет чатов/)).toBeNull();
  await user.click(slot.getByRole("button", { name: "Сбросить фильтры" }));
  expect(navigation(slot)).toEqual(open("project=all"));
  expect(titles(slot)).toHaveLength(4);
  expect(slot.getByRole("button", { name: "Давно без движения: 1" })).toBeTruthy();
  expect(slot.queryByText("По фильтру пока ничего не найдено")).toBeNull();
  expect(slot.queryByRole("button", { name: "Сбросить фильтры" })).toBeNull();
});

test.each([
  [1, "1 чат"], [4, "4 чата"], [5, "5 чатов"], [11, "11 чатов"], [21, "21 чат"], [22, "22 чата"],
])("screen reader names count %i chats", async (count, text) => {
  const slot = show(() => snapshot(Array.from({ length: count }, (_, index) => card(`n${index}`, `Чат ${index}`))));
  await slot.findByRole("link", { name: "Чат 0" });
  expect(group(slot, "Статус").getByRole("button", { name: `Ждут меня, ${text}` })).toBeTruthy();
});

test("only waiting cards without requests offer the resolution action, including old ones", async () => {
  const user = userEvent.setup();
  const slot = show(sample);
  await slot.findByRole("link", { name: "Новая задача" });
  expect(slot.getAllByRole("button", { name: /^Разобрано · / }).map(button => button.getAttribute("aria-label")))
    .toEqual(["Разобрано · Новая задача"]);
  await user.click(slot.getByRole("button", { name: "Давно без движения: 1" }));
  expect(slot.getAllByRole("button", { name: /^Разобрано · / }).map(button => button.getAttribute("aria-label")))
    .toEqual(["Разобрано · Новая задача", "Разобрано · Пример старого чата"]);
});

test("mark moves the card before RPC replies, focuses the next card and accepts a return", async () => {
  const user = userEvent.setup();
  const first = card("review", "Просмотренный чат");
  const second = card("next", "Следующий чат");
  let data = snapshot([first, second]);
  let finish!: () => void;
  const resolve = vi.fn((raw: unknown) => {
    const { resolved } = raw as { resolved: boolean };
    const resolution = resolved ? { seen: first.lastMovementAt, at: Date.now() } : null;
    return new Promise(complete => { finish = () => {
      data = { ...data, revision: data.revision + 1, cards: [{ ...first, ...(resolution && { resolution }) }, second] };
      complete({ ok: true, revision: data.revision, resolution });
    }; });
  });
  const slot = show(() => data, "?project=all&status=wait", undefined, { resolve });
  const mark = await slot.findByRole("button", { name: "Разобрано · Просмотренный чат" });
  mark.focus();
  await user.keyboard("{Enter}");
  const groupButton = slot.getByRole("button", { name: "Разобрано: 1" });
  expect(groupButton.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByRole("link", { name: first.title })).toBeNull();
  expect(resolve).toHaveBeenLastCalledWith({ threadId: first.threadId, lastMovementAt: first.lastMovementAt, resolved: true });
  expect(headings(slot)).toEqual(["Ждёт меня 1"]);
  expect(document.activeElement).toBe(slot.getByRole("link", { name: second.title }));
  await act(async () => finish());
  expect(within(slot.getByRole("status")).getByText("Чат отмечен как разобранный.")).toBeTruthy();
  await user.click(groupButton);
  const review = within(slot.getByRole("article", { name: first.title }));
  expect(review.getByText(/^Разобрано ·/).querySelector("time")?.getAttribute("datetime")).toBeTruthy();
  await user.click(review.getByRole("button", { name: "Вернуть в ожидание · Просмотренный чат" }));
  expect(slot.queryByRole("button", { name: "Разобрано: 1" })).toBeNull();
  expect(document.activeElement).toBe(slot.getByRole("link", { name: first.title }));
  expect(resolve).toHaveBeenLastCalledWith({ threadId: first.threadId, lastMovementAt: first.lastMovementAt, resolved: false });
  await act(async () => finish());
  expect(within(slot.getByRole("status")).getByText("Чат возвращён в ожидание.")).toBeTruthy();
  expect(headings(slot)).toEqual(["Ждёт меня 2"]);
});

test.each(["conflict", "transport"])("a %s rolls back optimistic resolution and restores keyboard focus", async failure => {
  const user = userEvent.setup();
  const first = card("review", "Проверка");
  const data = snapshot([first]);
  let finish!: () => void;
  const resolve = () => new Promise((complete, reject) => {
    finish = failure === "conflict" ? () => complete({ ok: false, code: "chat-changed" }) : () => reject(new Error("offline"));
  });
  const slot = show(() => data, "?project=all&status=wait", undefined, { resolve });
  const mark = await slot.findByRole("button", { name: "Разобрано · Проверка" });
  await user.click(mark);
  expect(document.activeElement).toBe(slot.getByRole("button", { name: "Разобрано: 1" }));
  await act(async () => finish());
  expect(slot.queryByRole("button", { name: "Разобрано: 1" })).toBeNull();
  expect(headings(slot)).toEqual(["Ждёт меня 1"]);
  expect(document.activeElement).toBe(slot.getByRole("button", { name: "Разобрано · Проверка" }));
  const message = failure === "conflict" ? "В чате появилось новое, посмотрите ещё раз"
    : "Не удалось сохранить отметку. Повторите действие.";
  expect(within(slot.getByRole("status")).getByText(message)).toBeTruthy();
});

test("resolved takes priority over age, preserves a zero-count project chip and opens for a matching search", async () => {
  const user = userEvent.setup();
  const seen = Date.now() - 4 * day;
  const slot = show(() => snapshot([
    card("old", "Старый чат", { lastMovementAt: seen }),
    card("reviewed", "Чат после просмотра", { lastMovementAt: seen, project: LAB, resolution: { seen, at: Date.now() } }),
  ]), "?project=all&status=wait");
  await slot.findByRole("button", { name: "Разобрано: 1" });
  expect(headings(slot)).toEqual(["Ждёт меня 0"]);
  expect(buttons(slot, "Статус").slice(0, 2)).toEqual(["Все, 2 чата", "Ждут меня, 0 чатов"]);
  expect(buttons(slot, "Проект")).toContain("LAB · Lab project, 0 чатов");
  expect([...slot.container.querySelectorAll(".ob-group")].map(node => node.textContent)).toEqual([
    "Давно без движения: 1", "Разобрано: 1",
  ]);
  await user.click(group(slot, "Проект").getByRole("button", { name: /LAB/ }));
  expect(buttons(slot, "Статус")[0]).toBe("Все, 1 чат");
  expect(slot.queryByRole("link", { name: "Чат после просмотра" })).toBeNull();
  const search = slot.getByRole("searchbox");
  await user.type(search, "после просмотра");
  expect(slot.getByRole("link", { name: "Чат после просмотра" })).toBeTruthy();
  await user.clear(search);
  expect(slot.queryByRole("link", { name: "Чат после просмотра" })).toBeNull();
});
