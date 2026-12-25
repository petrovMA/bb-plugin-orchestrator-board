import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { experimental_useRpcMutation } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../src/board-contract.ts";
import type { ArchiveResult, Card, Project, ProjectResult } from "../src/board-contract.ts";

type Warning = Extract<ArchiveResult, { status: "confirm" }>;
type Modal = { card: Card; warning: Warning } | { card: Card; project: string };
type Undo = Extract<ArchiveResult, { status: "archived" }> & { card: Card; deadline: number };
type Operation = "archive" | "restore" | "project" | "resolve";
type ResolutionChange = { lastMovementAt: number; resolution: Card["resolution"]; revision?: number };
export const operationText = { archive: "Архивируем…", restore: "Возвращаем…", project: undefined, resolve: undefined };

const projectError: Record<Extract<ProjectResult, { ok: false }>["code"], string> = {
  "not-coordinator": "Чат больше не является открытым чатом-координатором.",
  "role-unavailable": "Не удалось проверить роль чата.",
  "thread-unavailable": "Не удалось прочитать состояние чата.",
  "catalog-unavailable": "Каталог проектов недоступен. Назначение сохранено.",
  "unknown-prefix": "В каталоге больше нет этого проекта.",
  stopped: "Доска перезапускается. Повторите действие.",
};

export function useBoardActions(board: RefObject<HTMLElement | null>, revision: number, refetch: () => Promise<unknown>) {
  const archive = experimental_useRpcMutation({ contract: rpcContract, method: "archive" });
  const restore = experimental_useRpcMutation({ contract: rpcContract, method: "undoArchive" });
  const project = experimental_useRpcMutation({ contract: rpcContract, method: "project" });
  const resolve = experimental_useRpcMutation({ contract: rpcContract, method: "resolve" });
  const [dialog, setDialog] = useState<Modal>();
  const [warnings, setWarnings] = useState<Modal[]>([]);
  useEffect(() => {
    if (!dialog && warnings.length) {
      setDialog(warnings[0]);
      setWarnings(items => items.slice(1));
    }
  }, [dialog, warnings]);
  const [notice, setNotice] = useState("");
  const [undos, setUndos] = useState<Undo[]>([]);
  const [removed, setRemoved] = useState<Undo[]>([]);
  const [resolutions, setResolutions] = useState(new Map<string, ResolutionChange>());
  const [busy, setBusy] = useState(new Map<string, { card: Card; operation: Operation }>());
  const inFlight = useRef(new Set<string>());
  const nextFocus = useRef<{ id: string; links?: string[]; group?: "older" | "resolved"; immediate?: boolean; resolve?: boolean }>(null);
  const hidden = useMemo(() => new Set(removed.filter(entry => entry.revision > revision)
    .map(entry => entry.card.threadId)), [removed, revision]);

  useEffect(() => {
    const pending = undos.filter(entry => !busy.has(entry.card.threadId));
    if (!pending.length) return;
    const next = Math.min(...pending.map(entry => entry.deadline));
    const timer = window.setTimeout(() => {
      const time = performance.now();
      const focused = document.activeElement?.getAttribute("data-ob-undo");
      const expired = pending.find(entry => entry.undo === focused && entry.deadline <= time);
      if (expired) nextFocus.current = { id: expired.card.threadId };
      setUndos(entries => entries.filter(entry => entry.deadline > time || inFlight.current.has(entry.card.threadId)));
    }, Math.max(0, next - performance.now()));
    return () => window.clearTimeout(timer);
  }, [undos, busy]);
  useEffect(() => setRemoved(entries => entries.some(entry => entry.revision <= revision)
    ? entries.filter(entry => entry.revision > revision) : entries), [revision, removed.length]);
  useEffect(() => setResolutions(entries => [...entries.values()].some(entry => entry.revision !== undefined && entry.revision <= revision)
    ? new Map([...entries].filter(([, entry]) => entry.revision === undefined || entry.revision > revision)) : entries),
  [revision, resolutions]);
  useLayoutEffect(() => {
    const target = nextFocus.current;
    if (!target || dialog || !target.immediate && busy.has(target.id)) return;
    nextFocus.current = null;
    const cards = [...board.current?.querySelectorAll<HTMLElement>("[data-ob-thread]") ?? []];
    const byId = (id: string) => cards.find(node => node.dataset.obThread === id);
    const node = byId(target.id);
    const action = target.links === undefined &&
      (target.resolve && node?.querySelector<HTMLElement>("[data-ob-resolve]") ||
        node?.querySelector<HTMLElement>(".ob-action-trigger"));
    const link = target.links?.map(id => byId(id)?.querySelector("a")).find(Boolean);
    const group = target.group && board.current?.querySelector<HTMLElement>(`[data-ob-group="${target.group}"]`);
    const fallback = cards[0]?.querySelector("a") ?? board.current?.querySelector<HTMLInputElement>("input[type=search]");
    (action || link || group || fallback)?.focus();
  });

  function closeDialog(card: Card) {
    setDialog(current => current?.card.threadId === card.threadId ? undefined : current);
  }

  async function perform(card: Card, operation: Operation, work: () => Promise<void>, fallback: string) {
    if (inFlight.current.has(card.threadId)) return;
    inFlight.current.add(card.threadId);
    setBusy(current => new Map(current).set(card.threadId, { card, operation }));
    setNotice("");
    try { await work(); }
    catch {
      setNotice(fallback);
      nextFocus.current = { id: card.threadId, resolve: operation === "resolve" };
      closeDialog(card);
    } finally {
      inFlight.current.delete(card.threadId);
      setBusy(current => {
        const next = new Map(current);
        next.delete(card.threadId);
        return next;
      });
    }
  }

  function archiveCard(card: Card, confirmation?: string) {
    const order = [...board.current?.querySelectorAll<HTMLElement>("[data-ob-thread]") ?? []]
      .map(node => node.dataset.obThread!);
    const index = order.indexOf(card.threadId);
    const links = [...order.slice(index + 1), ...order.slice(0, Math.max(0, index)).reverse()];
    return perform(card, "archive", async () => {
      closeDialog(card);
      const result = await archive.mutate({ threadId: card.threadId, ...(confirmation && { confirmation }) });
      if (result.status === "confirm") {
        setWarnings(items => [...items, { card, warning: result }]);
        return;
      }
      if (result.status === "archived") {
        const entry = { ...result, card, deadline: performance.now() + result.remainingMs };
        setUndos(entries => [...entries, entry]);
        setRemoved(entries => [...entries, entry]);
        setNotice(result.cascadeUncertain
          ? "Чат в архиве. BB мог также архивировать скрытые связанные чаты. «Вернуть» восстановит чаты из списка до архива."
          : "Чат отправлен в архив. Вернуть можно в течение 10 секунд.");
        nextFocus.current = { id: card.threadId, links };
      } else {
        const message = {
          "not-open": "Чат уже закрыт или недоступен на доске.",
          "restore-pending": "Возврат ещё не завершён, повторите через несколько секунд",
          unavailable: "Не удалось проверить состояние чата. Повторите действие.",
          "archive-unverified": "Не удалось подтвердить архивирование. Доска проверит состояние чата.",
          stopped: "Доска перезапускается. Повторите действие.",
        };
        setNotice(message[result.code]);
        nextFocus.current = { id: card.threadId };
      }
      void refetch().catch(() => undefined);
    }, "Не удалось подтвердить архивирование. Обновите доску и проверьте состояние чата.");
  }

  function undo(entry: Undo) {
    const focused = document.activeElement?.getAttribute("data-ob-undo") === entry.undo;
    return perform(entry.card, "restore", async () => {
      const result = await restore.mutate({ threadId: entry.card.threadId, undo: entry.undo });
      const deadline = result.status === "restored" && result.failed && result.remainingMs > 0
        ? Math.min(entry.deadline, performance.now() + result.remainingMs) : 0;
      setUndos(entries => entries.flatMap(item => item.undo !== entry.undo ? [item] :
        deadline > performance.now() ? [{ ...item, deadline }] : []));
      if (result.status === "expired") setNotice("Время для возврата истекло.");
      else setNotice(result.failed ? `Не удалось вернуть чатов: ${result.failed}.` : "Чат возвращён из архива.");
      if (focused && deadline <= performance.now()) nextFocus.current = { id: entry.card.threadId };
      void refetch().catch(() => undefined);
    }, "Не удалось вернуть чат. Проверьте его состояние в BB.");
  }

  function saveProject(card: Card, value: string) {
    return perform(card, "project", async () => {
      const result = await project.mutate({ threadId: card.threadId, project: value });
      if (result.ok) {
        setNotice(`Проект чата обновлён. ${result.project.prefix ?? result.project.name}.`);
        void refetch().catch(() => undefined);
      } else setNotice(projectError[result.code]);
      nextFocus.current = { id: card.threadId };
      closeDialog(card);
    }, "Не удалось изменить проект чата.");
  }

  function resolveCard(card: Card, resolved: boolean) {
    const { threadId, lastMovementAt } = card;
    const order = [...board.current?.querySelectorAll<HTMLElement>(".ob-wait [data-ob-thread]") ?? []]
      .filter(node => !node.closest('[data-ob-cards="resolved"]'))
      .map(node => node.dataset.obThread!);
    return perform(card, "resolve", async () => {
      const change = { lastMovementAt, resolution: resolved ? { seen: lastMovementAt, at: Date.now() } : undefined };
      nextFocus.current = resolved
        ? { id: threadId, links: order.slice(order.indexOf(threadId) + 1), group: "resolved", immediate: true }
        : { id: threadId, links: [threadId], group: "older", immediate: true };
      setResolutions(entries => new Map(entries).set(threadId, change));
      let accepted = false;
      try {
        const result = await resolve.mutate({ threadId, lastMovementAt, resolved });
        if (result.ok) {
          accepted = true;
          setResolutions(entries => new Map(entries).set(threadId,
            { ...change, resolution: result.resolution ?? undefined, revision: result.revision }));
          setNotice(resolved ? "Чат отмечен как разобранный." : "Чат возвращён в ожидание.");
        } else {
          nextFocus.current = { id: threadId, resolve: true, group: resolved ? "older" : "resolved" };
          setNotice(result.code === "chat-changed" ? "В чате появилось новое, посмотрите ещё раз"
            : "Не удалось проверить состояние чата. Повторите действие.");
        }
      } finally {
        if (!accepted) setResolutions(entries => {
          const next = new Map(entries);
          next.delete(threadId);
          return next;
        });
        void refetch().catch(() => undefined);
      }
    }, "Не удалось сохранить отметку. Повторите действие.");
  }

  return {
    busy, notice, undos, undo, dialog, setDialog, archiveCard, saveProject,
    hidden, resolutions, resolveCard,
    chooseProject: (card: Card) => setDialog({ card, project: card.overrideUnavailable ? "auto" : card.overridePrefix ?? "auto" }),
    cancel() {
      if (!dialog || inFlight.current.has(dialog.card.threadId)) return;
      nextFocus.current = { id: dialog.card.threadId };
      setDialog(undefined);
    },
  };
}

export function CardActions({ card, actions }: { card: Card; actions: ReturnType<typeof useBoardActions> }) {
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const label = `Действия чата · ${card.title}`;
  const busy = actions.busy.has(card.threadId);
  const nativePopover = typeof HTMLElement.prototype.showPopover === "function";
  useLayoutEffect(() => {
    if (!open) return;
    const node = menu.current!;
    const trigger = button.current!;
    node.showPopover?.();
    function place() {
      const rect = trigger.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = node;
      const gap = 4;
      const edge = 8;
      const below = rect.bottom + gap;
      const above = rect.top - gap - height;
      const spaceBelow = window.innerHeight - below - edge;
      const spaceAbove = rect.top - gap - edge;
      const top = spaceBelow >= height || spaceBelow >= spaceAbove ? below : above;
      node.style.left = `${Math.max(edge, Math.min(rect.right - width, window.innerWidth - width - edge))}px`;
      node.style.top = `${Math.max(edge, Math.min(top, window.innerHeight - height - edge))}px`;
    }
    function dismiss(event: PointerEvent) {
      if (!group.current?.contains(event.target as Node)) setOpen(false);
    }
    place();
    node.querySelector("button")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  function close() {
    button.current?.focus({ preventScroll: true });
    setOpen(false);
  }

  return (
    <div ref={group} className="ob-action-menu"
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={event => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      <button ref={button} type="button" className="ob-action-trigger" aria-label={label}
        aria-expanded={open} aria-controls={open ? id : undefined} aria-disabled={busy}
        onClick={() => { if (!busy) setOpen(value => !value); }}>⋯</button>
      {open && <div ref={menu} id={id} role="group" aria-label={label}
        popover={nativePopover ? "manual" : undefined} className="ob-menu-items">
        <button type="button" className="ob-button" disabled={busy}
          onClick={() => { close(); void actions.archiveCard(card); }}>В архив</button>
        <button type="button" className="ob-button" disabled={busy}
          onClick={() => { close(); actions.chooseProject(card); }}>Проект</button>
      </div>}
    </div>
  );
}

export function ActionDialog({ dialog, actions, projects }: {
  dialog: Modal; actions: ReturnType<typeof useBoardActions>; projects: Project[];
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  const warning = "warning" in dialog ? dialog.warning : undefined;
  const busy = actions.busy.get(dialog.card.threadId);
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  useLayoutEffect(() => { if (!busy) cancel.current?.focus(); }, [warning, busy]);
  const prefixes = projects.filter(project => project.prefix).sort((a, b) => a.key.localeCompare(b.key));

  return (
    <dialog ref={ref} className="ob-dialog" role={warning ? "alertdialog" : undefined} aria-modal="true"
      aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}
      onCancel={event => { event.preventDefault(); actions.cancel(); }}>
      <form onSubmit={event => {
        event.preventDefault();
        if (warning) void actions.archiveCard(dialog.card, warning.confirmation);
        else if ("project" in dialog) void actions.saveProject(dialog.card, dialog.project);
      }}>
        <h2 id={`${id}-title`}>{warning ? "Архивировать чат?" : "Проект чата"}</h2>
        <div id={`${id}-description`}>
          <p>{dialog.card.title}</p>
          {warning && <>
            {warning.active && <p>В чате или связанных чатах идёт работа.</p>}
            {warning.unknown && <p>Не удалось проверить всю работу в чате и связанных чатах.</p>}
            <p>Архив может остановить работу и затронуть скрытые зависимые чаты.</p>
          </>}
        </div>
        {"project" in dialog && <label className="ob-project-select">
          Проект на доске
          <select value={dialog.project} disabled={!!busy}
            onChange={event => actions.setDialog({ ...dialog, project: event.currentTarget.value })}>
            <option value="auto">По проекту BB</option>
            {prefixes.map(project => <option key={project.key} value={project.prefix!}>{project.prefix} · {project.name}</option>)}
          </select>
        </label>}
        <div className="ob-dialog-buttons">
          <button ref={cancel} type="button" className="ob-button" disabled={!!busy} onClick={actions.cancel}>Отмена</button>
          <button type="submit" className="ob-button" disabled={!!busy}>
            {busy ? "Выполняем…" : warning ? "В архив" : "Сохранить"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
