import { randomUUID } from "node:crypto";
import { batches } from "./bb-port.ts";
import type { BbPort, Thread } from "./bb-port.ts";
import type { ArchiveInput, ArchiveResult, UndoInput, UndoResult } from "./board-contract.ts";
import { isOpenRoot } from "./eligibility.ts";
import type { orchestratorWorkReader } from "./orchestrator-active-work.ts";

const undoWindow = 10_000;
const confirmationWindow = 60_000;
type Risk = { active: Set<string>; unknown: Set<string> };
type Confirmation = Risk & { token: string; expiresAt: number };
type Archived = {
  token: string; expiresAt: number; ids: string[]; restoring: boolean; restored: (id: string) => void;
};

type Options = {
  bb: BbPort;
  now: () => number;
  stopped: () => boolean;
  canArchive: (id: string) => boolean;
  work: () => Promise<ReturnType<ReturnType<typeof orchestratorWorkReader>>["work"]>;
  archived: (ids: string[]) => { revision: number; restored: (id: string) => void };
  recheck: (id: string) => void;
};

export class ArchiveActions {
  private readonly confirmations = new Map<string, Confirmation>();
  private readonly archived = new Map<string, Archived>();
  private readonly options: Options;

  constructor(options: Options) { this.options = options; }

  async archive({ threadId, confirmation }: ArchiveInput): Promise<ArchiveResult> {
    const { bb, now, stopped, canArchive, work, recheck, archived } = this.options;
    if (stopped()) return { status: "error", code: "stopped" };
    for (const [id, entry] of this.archived) if (!entry.restoring && now() >= entry.expiresAt) this.archived.delete(id);
    for (const [id, entry] of this.confirmations) if (now() >= entry.expiresAt) this.confirmations.delete(id);

    const pending = this.archived.get(threadId);
    if (pending && !pending.ids.includes(threadId)) return { status: "error", code: "restore-pending" };
    if (!canArchive(threadId) || pending) return { status: "error", code: "not-open" };
    const [cascade, knownWork] = await Promise.all([bb.archiveCascade(threadId), work()]);
    const ids = [...new Set([threadId, ...(cascade ?? [])])];
    const dtos = new Map<string, Thread>();
    const missing = new Set<string>();
    for (const group of batches(ids, 200)) {
      const current = await bb.threads(group);
      if (!current && group.includes(threadId)) return { status: "error", code: "unavailable" };
      for (const thread of current ?? []) dtos.set(thread.id, thread);
      for (const id of group) if (!dtos.has(id)) missing.add(id);
    }
    const root = dtos.get(threadId);
    if (!root || !isOpenRoot(root)) {
      recheck(threadId);
      return { status: "error", code: "not-open" };
    }

    const active = new Set<string>();
    const unknown = missing;
    if (!cascade) unknown.add("cascade");
    if (!knownWork) unknown.add("work");
    for (const id of ids) {
      const thread = dtos.get(id);
      if (!thread || thread.archivedAt !== null || thread.deletedAt != null) continue;
      const agents = thread.activity?.activeBackgroundAgentCount;
      const flows = thread.activity?.activeWorkflowCount;
      const running = ["active", "pending", "starting", "stopping"].includes(thread.status);
      if (running || (agents ?? 0) > 0 || (flows ?? 0) > 0 || knownWork?.coordinators.get(id)?.active ||
        knownWork?.activeWorkerThreads?.has(id)) active.add(id);
      if (agents === undefined || flows === undefined || !running && thread.status !== "idle" && thread.status !== "error") {
        unknown.add(id);
      }
    }

    const saved = this.confirmations.get(threadId);
    const previous = saved && saved.expiresAt > now() ? saved : undefined;
    const approved = !!previous && previous.token === confirmation;
    const grew = [...active].some(id => !previous?.active.has(id)) || [...unknown].some(id => !previous?.unknown.has(id));
    if ((active.size || unknown.size) && (!approved || grew)) {
      const next = approved || !previous || grew ? { active, unknown, token: randomUUID(), expiresAt: now() + confirmationWindow } : previous;
      this.confirmations.set(threadId, next);
      return { status: "confirm", confirmation: next.token, active: !!active.size, unknown: !!unknown.size };
    }
    if (confirmation && !approved) return { status: "error", code: "unavailable" };
    if (stopped()) return { status: "error", code: "stopped" };

    this.confirmations.delete(threadId);
    let affected = await bb.archive(threadId);
    if (stopped()) return { status: "error", code: "stopped" };
    const cascadeUncertain = !affected?.includes(threadId);
    if (!affected || cascadeUncertain) {
      const current = (await bb.threads([threadId]))?.find(thread => thread.id === threadId);
      if (stopped()) return { status: "error", code: "stopped" };
      if (current?.archivedAt == null || current.deletedAt != null) {
        recheck(threadId);
        return { status: "error", code: "archive-unverified" };
      }
      // The preflight cascade also uses postorder. Exclude chats already closed before the action.
      affected = ids.filter(id => {
        const before = dtos.get(id);
        return before?.archivedAt === null && before.deletedAt == null;
      });
    }
    const expiresAt = now() + undoWindow;
    const token = randomUUID();
    // BB 0.52 returns archive visits in postorder, including hidden dependents.
    const restoreOrder = [threadId, ...new Set([...affected].reverse().filter(id => id !== threadId))];
    const { revision, restored } = archived(affected);
    this.archived.set(threadId, { token, expiresAt, ids: restoreOrder, restoring: false, restored });
    return { status: "archived", undo: token, remainingMs: Math.max(0, expiresAt - now()), revision, cascadeUncertain };
  }

  async undo({ threadId, undo }: UndoInput): Promise<UndoResult> {
    const entry = this.archived.get(threadId);
    const { bb, now, stopped, recheck } = this.options;
    if (stopped() || !entry || entry.restoring || entry.token !== undo || now() >= entry.expiresAt) {
      return { status: "expired" };
    }
    entry.restoring = true;
    const remaining = new Set(entry.ids);
    try {
      for (const id of entry.ids) {
        if (stopped()) break;
        let restored = await bb.unarchive(id);
        if (!restored && !stopped()) {
          const current = (await bb.threads([id]))?.find(thread => thread.id === id);
          restored = current?.archivedAt === null && current.deletedAt == null;
        }
        if (stopped()) break;
        recheck(id);
        if (restored) {
          remaining.delete(id);
          entry.restored(id);
        }
      }
    } finally {
      entry.restoring = false;
      entry.ids = [...remaining];
      if (!entry.ids.length || now() >= entry.expiresAt) this.archived.delete(threadId);
    }
    return { status: "restored", failed: remaining.size,
      remainingMs: remaining.size && !stopped() ? Math.max(0, entry.expiresAt - now()) : 0 };
  }
}
