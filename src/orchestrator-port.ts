import { z } from "zod";

export const roleResponse = z.object({
  role: z.string(), source: z.string().nullable(), base: z.string().optional(),
});
export const workerActive = ["dispatching", "running"];
export const releaseActive = ["auditing", "publishing"];
export const stopReason = new Map([
  ["quota", "Лимит"], ["stalled", "Нет прогресса"], ["failed", "Сбой исполнителя"],
]);
export const row = z.object({
  id: z.number().int(), coordinator_thread_id: z.string().min(1), status: z.string(),
  created_at: z.number(), updated_at: z.number(),
});
export const worker = row.extend({ thread_id: z.string().nullable() });
export const untimedStart = row.pick({ coordinator_thread_id: true, created_at: true });
export const delegation = worker.extend({
  finished_at: z.number().nullable(), reissue_of: z.number().int().nullable(),
});
export type Work = {
  active: boolean; agents: number; movementAt: number;
  startedAt?: number; finishedAt?: number; untimed?: string[]; latestUntimedStartAt?: number;
  stopped?: { id: number; at: number; reason: string };
};
export const noWork: Work = { active: false, agents: 0, movementAt: 0 };
export type WorkSnapshot = {
  coordinators: Map<string, Work>; workerThreads: Map<string, string>;
  activeWorkerThreads?: Set<string>;
};

export function groupWork(delegations: z.infer<typeof delegation>[], helpers: z.infer<typeof worker>[],
  releases: z.infer<typeof row>[], untimedStarts: z.infer<typeof untimedStart>[]): WorkSnapshot {
  const coordinators = new Map<string, Work>();
  const workerThreads = new Map<string, string>();
  const activeWorkerThreads = new Set<string>();
  const agents = new Map<string, Set<string>>();
  const latest = new Map<string, z.infer<typeof delegation>>();
  const reissued = new Set(delegations.map(record => record.reissue_of));
  const time = (record: z.infer<typeof delegation>) => record.finished_at ?? record.updated_at;
  function workFor(id: string) {
    let work = coordinators.get(id);
    if (!work) coordinators.set(id, work = { ...noWork });
    return work;
  }
  for (const record of delegations) {
    const id = record.coordinator_thread_id;
    const prev = latest.get(id);
    if (!prev || time(record) > time(prev) || time(record) === time(prev) && record.id > prev.id) latest.set(id, record);
    const work = workFor(id);
    work.movementAt = Math.max(work.movementAt, record.created_at, record.finished_at ?? 0);
    if (!workerActive.includes(record.status) && record.finished_at !== null) {
      work.finishedAt = Math.max(work.finishedAt ?? 0, record.finished_at);
    }
    if (record.thread_id) workerThreads.set(record.thread_id, id);
  }
  for (const [id, record] of latest) {
    const reason = stopReason.get(record.status);
    if (reason && !reissued.has(record.id)) workFor(id).stopped = { id: record.id, at: time(record), reason };
  }
  function start(record: z.infer<typeof row>, untimed?: string) {
    const work = workFor(record.coordinator_thread_id);
    work.active = true;
    work.startedAt = Math.min(work.startedAt ?? Infinity, record.created_at);
    work.movementAt = Math.max(work.movementAt, record.created_at);
    if (untimed) (work.untimed ??= []).push(untimed);
  }
  for (const [kind, records] of [["delegation", delegations], ["helper", helpers]] as const) {
    for (const record of records) {
      if (!workerActive.includes(record.status)) continue;
      const id = record.coordinator_thread_id;
      let keys = agents.get(id);
      if (!keys) agents.set(id, keys = new Set());
      keys.add(record.thread_id ? `thread:${record.thread_id}` : `${kind}:${record.id}`);
      if (record.thread_id) {
        workerThreads.set(record.thread_id, id);
        activeWorkerThreads.add(record.thread_id);
      }
      start(record, kind === "helper" ? `helper:${record.id}` : undefined);
    }
  }
  for (const [id, keys] of agents) Object.assign(workFor(id), { active: true, agents: keys.size });
  for (const record of releases) start(record, `release:${record.id}`);
  for (const { coordinator_thread_id, created_at } of untimedStarts) {
    workFor(coordinator_thread_id).latestUntimedStartAt = created_at;
  }
  return { coordinators, workerThreads, activeWorkerThreads };
}
