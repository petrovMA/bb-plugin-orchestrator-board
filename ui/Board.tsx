import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  experimental_useRpcMutation, experimental_useRpcQuery, useBbNavigate, useRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../src/board-contract.ts";
import type { Card, Column, Snapshot } from "../src/board-contract.ts";
import { isCollapsed, isResolved } from "../src/rules.ts";
import { ActionDialog, CardActions, operationText, useBoardActions } from "./BoardActions.tsx";
import { BoardCard } from "./BoardCard.tsx";

const projectStorageKey = "orchestrator-board:project";
const statusStorageKey = "orchestrator-board:status";
const all = "all";
const columns = [
  { id: "wait", title: "Ждёт меня", filter: "Ждут меня", hint: "Есть вопрос к вам или чат закончил ход" },
  { id: "work", title: "В работе", filter: "В работе", hint: "Идёт ход или работают агенты" },
  { id: "pause", title: "На паузе", filter: "На паузе", hint: "Ход упал или исполнитель остановился" },
] as const;
type Status = typeof all | Column;
const statuses = [{ id: all, filter: "Все" }, ...columns] as const;
const dateTime = new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const plural = new Intl.PluralRules("ru");
const chats = (count: number | null) => count === null ? "число чатов неизвестно"
  : `${count} ${({ one: "чат", few: "чата" } as Record<string, string>)[plural.select(count)] ?? "чатов"}`;

const toStatus = (value: string | null): Status => columns.find(column => column.id === value)?.id ?? all;

function saved(key: string) {
  try { return window.localStorage.getItem(key); }
  catch { return null; }
}

function listenVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}
const isVisible = () => document.visibilityState !== "hidden";

function dependencyNotice(status: string) {
  switch (status) {
    case "ok":
    case "unread": return undefined;
    case "missing": return "Плагин orchestrator не установлен";
    case "disabled": return "Плагин orchestrator выключен";
    case "unavailable": return "Не удалось проверить состояние плагина orchestrator";
    default: return "Плагин orchestrator не запущен";
  }
}

function WaitingGroup({ kind, label, cards, search, renderCard }: {
  kind: "older" | "resolved"; label: string; cards: Card[]; search: string; renderCard: (card: Card) => ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState<{ search: string; open: boolean }>();
  useEffect(() => {
    if (!search) setSearchOpen(undefined);
  }, [search]);
  const expanded = search ? (searchOpen?.search === search ? searchOpen.open : true) : open;
  if (!cards.length) return null;
  return <>
    <button type="button" className="ob-group" data-ob-group={kind} aria-expanded={expanded} aria-controls={id}
      onClick={() => search ? setSearchOpen({ search, open: !expanded }) : setOpen(!expanded)}>
      {label}: {cards.length}
    </button>
    <div id={id} className="ob-old" data-ob-cards={kind} hidden={!expanded}>
      {expanded && cards.map(renderCard)}
    </div>
  </>;
}

function ColumnView({ column, cards, older, resolved, showEmpty, search, now, stale, actions }: {
  column: typeof columns[number]; cards: Card[]; older?: Card[]; resolved?: Card[];
  showEmpty: boolean; search: string; now: number; stale: boolean; actions: ReturnType<typeof useBoardActions>;
}) {
  const id = useId();
  const renderCard = (card: Card) => {
    const busy = actions.busy.get(card.threadId);
    return <BoardCard key={card.threadId} card={card} now={now} stale={stale}
      resolutionBusy={!!busy} onResolve={resolved => void actions.resolveCard(card, resolved)}
      actionStatus={busy && operationText[busy.operation]} actions={<CardActions card={card} actions={actions} />} />;
  };
  return (
    <section className={`ob-column ob-${column.id}`} aria-labelledby={id} aria-describedby={`${id}-hint`}>
      <h2 id={id}><span className="ob-dot" aria-hidden="true" />{column.title}{" "}<span className="ob-count">{cards.length}</span></h2>
      <p id={`${id}-hint`} className="ob-hint">{column.hint}</p>
      <div className="ob-column-scroll">
        {cards.map(renderCard)}
        {showEmpty && !cards.length && !older?.length && !resolved?.length && <p className="ob-empty">Пусто</p>}
        {older && <WaitingGroup kind="older" label="Давно без движения" cards={older} search={search} renderCard={renderCard} />}
        {resolved && <WaitingGroup kind="resolved" label="Разобрано" cards={resolved} search={search} renderCard={renderCard} />}
      </div>
    </section>
  );
}

function useFilters(data: Snapshot | undefined, search: string | undefined) {
  const navigate = useBbNavigate();
  const savedProject = saved(projectStorageKey) || all;
  const [optimistic, setOptimistic] = useState<{ search: string | undefined; project: string; status: Status }>();
  const params = new URLSearchParams(search);
  const url = params.get("project");
  const urlStatus = params.get("status");
  const requested = url ?? savedProject;
  // «Все» не пишется в адрес: адрес с проектом без статуса означает «Все», пустой адрес — последний выбор.
  const status = toStatus(urlStatus ?? (url === null ? saved(statusStorageKey) : null));
  const catalogReady = data?.sources.tasks.status === "ok" && data.sources.projectNames.status === "ok" &&
    data.sources.threads.status === "ok" && data.unclassifiedCount === 0;
  const known = data?.projects.find(project => project.key.toUpperCase() === requested.toUpperCase());
  const canonical = requested === all ? all : known?.key ?? (catalogReady ? all : requested);
  const pending = optimistic && optimistic.search === search ? optimistic : undefined;
  const selected = { project: pending?.project ?? canonical, status: pending?.status ?? status };
  const projectResolved = canonical === all || !!known;
  function address(project: string | undefined, status: Status) {
    const next = new URLSearchParams(search);
    if (project !== undefined) next.set("project", project);
    if (status === all) next.delete("status");
    else next.set("status", status);
    return next.toString();
  }
  useEffect(() => { setOptimistic(undefined); }, [search]);
  useEffect(() => {
    if (pending) return;
    const next = address(projectResolved ? canonical : undefined, status);
    if (next !== params.toString()) navigate.toPluginPanel("board", { experimental_search: next, replace: true });
    try {
      window.localStorage.setItem(statusStorageKey, status);
      if (projectResolved) window.localStorage.setItem(projectStorageKey, canonical);
    } catch { /* Storage can be disabled. */ }
  }, [projectResolved, navigate, search, canonical, status, optimistic]);
  function select(change: { project?: string; status?: Status }) {
    const next = { ...selected, ...change };
    if (next.project === selected.project && next.status === selected.status) return;
    setOptimistic({ search, ...next });
    navigate.toPluginPanel("board", { experimental_search: address(next.project, next.status) });
  }
  return { ...selected, select };
}

export function Board({ experimental_search }: PluginNavPanelProps) {
  const visible = useSyncExternalStore(listenVisibility, isVisible, () => true);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: "snapshot", input: {}, enabled: visible });
  const refresh = experimental_useRpcMutation({ contract: rpcContract, method: "refresh" });
  const connection = useRealtimeConnectionState();
  const board = useRef<HTMLElement>(null);
  const actions = useBoardActions(board, query.data?.revision ?? 0, query.refetch);
  const { hidden, resolutions } = actions;
  const data = useMemo(() => query.data && { ...query.data,
    cards: query.data.cards.filter(card => !hidden.has(card.threadId)).map(card => {
      const change = resolutions.get(card.threadId);
      return change?.lastMovementAt === card.lastMovementAt &&
        (change.revision === undefined || change.revision > query.data!.revision)
        ? { ...card, resolution: change.resolution } : card;
    }),
  }, [query.data, hidden, resolutions]);
  const { project: selected, status, select } = useFilters(data, experimental_search);
  const allStatuses = useRef<HTMLButtonElement>(null);
  const [search, setSearch] = useState("");
  const [now, setNow] = useState(Date.now);
  const filterId = useId();
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [visible]);

  const refreshing = refresh.isPending;
  async function reload() {
    try { await refresh.mutate({}); }
    catch { /* The mutation exposes the failure to the status region. */ }
    if (!data || query.error) await query.refetch();
  }

  const term = search.trim().toLocaleLowerCase("ru");
  const { chips, statusCounts, projectTotal, groups, older, resolved, resultCount } = useMemo(() => {
    const projects = new Map<string, { key: string; label: string; name: string; count: number; open: number }>();
    for (const project of data?.projects ?? []) projects.set(project.key,
      { key: project.key, label: project.prefix ?? project.name, name: project.name, count: 0, open: 0 });
    const statusCounts: Record<Status, number> = { all: 0, wait: 0, work: 0, pause: 0 };
    let projectTotal = 0;
    const groups: Record<Column, Card[]> = { wait: [], work: [], pause: [] };
    const older: Card[] = [];
    const resolved: Card[] = [];
    let resultCount = 0;
    for (const card of data?.cards ?? []) {
      const reviewed = isResolved(card);
      const collapsed = !!data && isCollapsed(card, now, data.staleDays);
      const counted = status === all || status === card.column && !reviewed && !collapsed;
      const project = projects.get(card.project.key);
      if (project) project.open++;
      if (counted) {
        if (project) project.count++;
        projectTotal++;
      }
      const inProject = selected === all || selected === card.project.key;
      if (inProject) {
        statusCounts.all++;
        if (!reviewed && !collapsed) statusCounts[card.column]++;
      }
      if (!inProject || status !== all && status !== card.column || !card.title.toLocaleLowerCase("ru").includes(term)) continue;
      resultCount++;
      if (reviewed) resolved.push(card);
      else if (collapsed) older.push(card);
      else groups[card.column].push(card);
    }
    // Состав и порядок чипов не зависят от статуса, чтобы ряд не прыгал.
    const chips = [...projects.values()].filter(project => project.open || project.key === selected)
      .sort((a, b) => b.open - a.open || a.label.localeCompare(b.label, "ru"));
    return { chips, statusCounts, projectTotal, groups, older, resolved, resultCount };
  }, [data, selected, status, term, now]);

  const loading = !query.error && (!data || data.updatedAt === null);
  const complete = !!data?.complete && !query.error && connection === "connected";
  const dependency = dependencyNotice(data?.sources.orchestrator.status ?? "unread");
  const notice = query.error ? (data?.updatedAt != null ? "Не удалось обновить доску. Показаны сохранённые данные" : "Не удалось загрузить доску")
    : dependency ?? (loading ? "Загрузка доски…" : !complete ? "Данные доски неполные. Некоторые карточки могут быть устаревшими" : null);
  const updatedAt = data?.lastCompleteAt ?? data?.updatedAt;
  const total = data?.cards.length ?? 0;
  const counted = complete || total > 0;
  const projectLabel = selected === all ? undefined : chips.find(project => project.key === selected)?.label ?? selected;
  const filters = [status !== all && statuses.find(item => item.id === status)!.filter, projectLabel,
    term && `«${search.trim()}»`].filter(Boolean).join(" · ");
  const noMatches = total > 0 && resultCount === 0;
  // По неполным данным нельзя утверждать, что подходящих чатов нет.
  const empty = noMatches ? (complete ? `Нет чатов: ${filters}` : "По фильтру пока ничего не найдено")
    : complete && total === 0 ? "Открытых чатов-координаторов пока нет" : null;
  function reset() {
    setSearch("");
    select({ project: all, status: all });
    allStatuses.current?.focus();
  }

  return (
    <div className="ob-panel">
      <main ref={board} className="ob-shell" aria-label="Доска координаторов">
        <div className="ob-toolbar">
          <div className="ob-controls">
            <input type="search" aria-label="Поиск по заголовку" placeholder="Поиск по заголовку"
              value={search} onChange={event => setSearch(event.currentTarget.value)} />
            <button type="button" className="ob-button" onClick={() => void reload()} disabled={refreshing}>
              {refreshing ? "Обновляем…" : "Обновить"}
            </button>
            {updatedAt != null && (
              <span className="ob-updated">
                Обновляется автоматически · {data?.lastCompleteAt != null ? "сверено " : complete ? "снимок от " : "неполный снимок от "}
                <time dateTime={new Date(updatedAt).toISOString()}>{dateTime.format(updatedAt)}</time>
              </span>
            )}
          </div>
          <div className="ob-filter">
            <span id={`${filterId}-status`} className="ob-filter-label">Статус</span>
            <div className="ob-segments" role="group" aria-labelledby={`${filterId}-status`}>
              {statuses.map(item => {
                const count = counted ? statusCounts[item.id] : null;
                return (
                  <button type="button" className={`ob-segment ob-${item.id}`} key={item.id} aria-pressed={status === item.id}
                    ref={item.id === all ? allStatuses : undefined} aria-label={`${item.filter}, ${chats(count)}`}
                    title={item.id === all ? "Все открытые чаты, включая «Давно без движения» и «Разобрано»" : undefined}
                    onClick={() => select({ status: item.id })}>
                    {item.id !== all && <span className="ob-dot" aria-hidden="true" />}
                    {item.filter} <span className="ob-number">{count ?? "—"}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="ob-filter">
            <span id={`${filterId}-project`} className="ob-filter-label">Проект</span>
            <div className="ob-projects" role="group" aria-labelledby={`${filterId}-project`}>
              <button type="button" className="ob-button" aria-pressed={selected === all}
                aria-label={`Все проекты, ${chats(counted ? projectTotal : null)}`} onClick={() => select({ project: all })}>
                Все проекты <span>{counted ? projectTotal : "—"}</span>
              </button>
              {chips.map(project => (
                <button type="button" className={project.count ? "ob-button" : "ob-button ob-zero"} key={project.key}
                  aria-pressed={selected === project.key} title={project.name}
                  aria-label={`${project.label === project.name ? project.label : `${project.label} · ${project.name}`}, ${chats(project.count)}`}
                  onClick={() => select({ project: project.key })}>
                  {project.label} <span>{project.count}</span>
                </button>
              ))}
            </div>
          </div>
          <div role="status" className="ob-status">
            {connection !== "connected" && <p>Связь с BB прервана. Переподключаемся…</p>}
            {refreshing && <p>Проверяем состояние чатов…</p>}
            {refresh.error && <p>Не удалось запустить обновление</p>}
            {notice && <p>{notice}</p>}
            {!!data?.unclassifiedCount && <p>Чатов с неопределённым состоянием: {data.unclassifiedCount}</p>}
            {empty && <p>{empty}</p>}
            {[...actions.busy.values()].map(({ card, operation }) =>
              operationText[operation] && <p key={card.threadId}>{operationText[operation]} {card.title}</p>)}
            {actions.notice && <p>{actions.notice}</p>}
          </div>
          {noMatches && <div><button type="button" className="ob-button" onClick={reset}>Сбросить фильтры</button></div>}
          {!!actions.undos.length && <div className="ob-undo">
            {actions.undos.map(entry => <button key={entry.undo} type="button" className="ob-button"
              data-ob-undo={entry.undo} title={entry.card.title} aria-label={`Вернуть · ${entry.card.title}`}
              disabled={actions.busy.has(entry.card.threadId)} onClick={() => void actions.undo(entry)}>
              {actions.busy.has(entry.card.threadId) ? "Возвращаем…" : "Вернуть"}
            </button>)}
          </div>}
        </div>
        {(resultCount > 0 || complete) && (
          <div className={status === all ? "ob-columns" : "ob-columns ob-single"}>
            {columns.filter(column => status === all || column.id === status).map(column => (
              <ColumnView key={column.id} column={column} cards={groups[column.id]} now={now}
                stale={!!query.error || connection !== "connected"} showEmpty={complete && resultCount > 0} older={column.id === "wait" ? older : undefined}
                resolved={column.id === "wait" ? resolved : undefined}
                search={older.length + resolved.length === resultCount ? term : ""} actions={actions} />
            ))}
          </div>
        )}
        {actions.dialog && <ActionDialog dialog={actions.dialog} actions={actions} projects={data?.projects ?? []} />}
      </main>
    </div>
  );
}
