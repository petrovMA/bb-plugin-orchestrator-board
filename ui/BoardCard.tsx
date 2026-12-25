import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Card } from "../src/board-contract.ts";
import { canResolve, isResolved } from "../src/rules.ts";

const hour = 3_600_000;
const dateTime = new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

function age(since: number, now: number) {
  const hours = (now - since) / hour;
  if (hours < 1) return "только что";
  return hours < 24 ? `${Math.round(hours)} ч` : `${Math.round(hours / 24)} дн`;
}

export function BoardCard({ card, now, actions, actionStatus, stale, resolutionBusy, onResolve }: {
  card: Card; now: number; actions: ReactNode; actionStatus?: string; stale: boolean;
  resolutionBusy: boolean; onResolve: (resolved: boolean) => void;
}) {
  const navigate = useBbNavigate();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = previewRef.current;
    if (!node || expanded) return;
    const measure = () => setTruncated(node.scrollHeight > node.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [card.column, card.preview, expanded]);
  const description = [`${id}-age`, `${id}-agents`, card.column === "pause" && card.reason && `${id}-reason`]
    .filter(Boolean).join(" ");
  const resolvedAt = isResolved(card) ? card.resolution?.at : undefined;
  const resolveLabel = resolvedAt === undefined ? "Разобрано" : "Вернуть в ожидание";
  return (
    <article className="ob-card" aria-labelledby={id} data-ob-thread={card.threadId}>
      <a className="ob-card-link" href={navigate.experimental_threadHref(card.threadId)} aria-labelledby={id} aria-describedby={description}>
        <div className="ob-card-top">
          <span className="ob-prefix" title={card.project.name}>{card.project.prefix ?? card.project.name}</span>
          <time id={`${id}-age`} dateTime={new Date(card.columnSince).toISOString()} aria-label={`В этой колонке ${age(card.columnSince, now)}`}>
            {age(card.columnSince, now)}
          </time>
        </div>
        <h3 id={id}>{card.title}</h3>
        <div id={`${id}-agents`} className={card.activeAgentCount ? "ob-agents ob-positive" : "ob-agents"}>
          Агентов работает: {card.activeAgentCount ?? "неизвестно"}
        </div>
        {card.column === "pause" && card.reason && <div id={`${id}-reason`} className="ob-reason">{card.reason}</div>}
        {(card.stale || stale) && <div className="ob-muted">Данные устарели</div>}
        {card.overrideUnavailable && <div className="ob-muted">Назначенный проект недоступен</div>}
      </a>
      {actions}
      {actionStatus && <div className="ob-card-progress ob-muted">{actionStatus}</div>}
      {card.column === "wait" && (
        <div className="ob-preview">
          {card.pendingCount > 0 && <strong>Открытый запрос</strong>}
          {card.preview ? (
            <>
              <div ref={previewRef} id={`${id}-preview`} className={expanded ? "ob-preview-text" : "ob-preview-text ob-clamped"}>{card.preview}</div>
              {(expanded || truncated) && <button
                type="button"
                className="ob-text-button"
                aria-expanded={expanded}
                aria-controls={`${id}-preview`}
                aria-label={`${expanded ? "Свернуть" : "Раскрыть"} превью · ${card.title}`}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? "Свернуть" : "Раскрыть"}
              </button>}
            </>
          ) : <div className="ob-muted">{card.pendingCount ? "Откройте чат, чтобы ответить"
            : card.previewStatus === "unavailable" ? "Последний ответ недоступен"
            : card.previewStatus === "empty" ? "Последнего ответа пока нет" : "Загружаем ответ…"}</div>}
          {card.pendingCount > 1 && <div className="ob-muted">Ещё запросов: {card.pendingCount - 1}</div>}
          {canResolve(card) && <div className="ob-resolution">
            {resolvedAt !== undefined && <span className="ob-muted">Разобрано ·{" "}
              <time dateTime={new Date(resolvedAt).toISOString()}>{dateTime.format(resolvedAt)}</time>
            </span>}
            <button type="button" className="ob-button" data-ob-resolve aria-disabled={resolutionBusy}
              aria-label={`${resolveLabel} · ${card.title}`} onClick={() => { if (!resolutionBusy) onResolve(resolvedAt === undefined); }}>
              {resolveLabel}
            </button>
          </div>}
        </div>
      )}
    </article>
  );
}
