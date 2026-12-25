import type { Card, Snapshot } from "./board-contract.ts";
import type { Work } from "./orchestrator-port.ts";

export const idleGrace = 30_000;
export const day = 86_400_000;
export type Decision = Pick<Card, "column" | "columnSince" | "reason" | "grace">;

export function previewColumn(facts: {
  now: number; status: string; statusAt: number; pending: { count: number; at: number } | undefined;
  work: Work | undefined; bbActive: boolean | undefined; pause: boolean | undefined; idleSince: number;
}): Decision | undefined {
  const { now, status, statusAt, pending, work, bbActive, pause, idleSince } = facts;
  if (pending?.count) return { column: "wait", columnSince: pending.at, reason: null, grace: false };
  if (!pending || !work) return undefined;
  if (status === "error") return { column: "pause", columnSince: statusAt, reason: "Ход упал", grace: false };
  if (["active", "pending", "starting", "stopping"].includes(status)) {
    return { column: "work", columnSince: statusAt, reason: null, grace: false };
  }
  if (status !== "idle") return undefined;
  if (work.active || bbActive) return { column: "work", columnSince: statusAt, reason: null, grace: false };
  if (bbActive === undefined || pause === undefined) return undefined;
  if (pause && work.stopped) {
    return { column: "pause", columnSince: work.stopped.at, reason: work.stopped.reason, grace: false };
  }
  const grace = now - idleSince < idleGrace;
  return { column: grace ? "work" : "wait", columnSince: idleSince, reason: null, grace };
}

export function canResolve(card: Card) {
  return card.column === "wait" && card.pendingCount === 0;
}

export function isResolved(card: Card) {
  return canResolve(card) && card.resolution !== undefined && card.lastMovementAt <= card.resolution.seen;
}

export function isCollapsed(card: Card, now: number, days: number) {
  return canResolve(card) && !isResolved(card) && now - card.lastMovementAt > days * day;
}

export function present(snapshot: Snapshot, now: number, staleDays: number,
  filter: { project?: string; column?: string } = {}) {
  const cards = snapshot.cards.filter(card => (!filter.project || card.project.key.toUpperCase() === filter.project.toUpperCase()) &&
    (!filter.column || card.column === filter.column));
  cards.sort((left, right) => left.column.localeCompare(right.column) || (left.column === "wait"
    ? Number(right.pendingCount > 0) - Number(left.pendingCount > 0) || right.lastMovementAt - left.lastMovementAt
    : right.columnSince - left.columnSince) || left.threadId.localeCompare(right.threadId));
  const waiting = cards.filter(card => card.column === "wait");
  const waitResolvedCount = waiting.filter(isResolved).length;
  const waitCollapsedCount = waiting.filter(card => isCollapsed(card, now, staleDays)).length;
  return { ...snapshot, cards, staleDays, waitResolvedCount, waitCollapsedCount,
    waitVisibleCount: waiting.length - waitCollapsedCount - waitResolvedCount };
}
