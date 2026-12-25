import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ArchiveActions } from "./archive-actions.ts";
import { batches, noPending } from "./bb-port.ts";
import type { BbPort, Thread } from "./bb-port.ts";
import { resolution, snapshot, sources } from "./board-contract.ts";
import type { ArchiveInput, Card, ProjectInput, ProjectResult, ResolveInput, ResolveResult, Snapshot, Sources, UndoInput } from "./board-contract.ts";
import { isOpenRoot } from "./eligibility.ts";
import { noWork } from "./orchestrator-port.ts";
import type { Work } from "./orchestrator-port.ts";
import { previewText } from "./preview-text.ts";
import type { orchestratorWorkReader } from "./orchestrator-active-work.ts";
import { canResolve, day, idleGrace, isCollapsed, isResolved, present, previewColumn } from "./rules.ts";
import { staleDays } from "./settings.ts";
import type { BoardStore } from "./store.ts";
import { TrackerProjects } from "./tracker-projects.ts";
import { TurnHistory } from "./turn-history.ts";

const sweep = 900_000;
const watchedSweep = 60_000;
const debounce = 2_000;
const journalDebounce = 10_000;
const firstRetry = 30_000;
const maxRetry = 300_000;
const backoff = (delay: number) => Math.min(maxRetry, delay * 2 || firstRetry);
const roleCache = z.object({
  coordinator: z.literal(true), checkedAt: z.number(), marked: z.boolean().optional(), retry: z.boolean().optional(),
});
const transition = z.object({
  idleSince: z.number(), statusAt: z.number(), active: z.boolean().nullable(), pending: z.boolean().nullable(),
  untimed: z.array(z.string()).optional(),
  closedAt: z.number().optional(), finishedAt: z.number().optional(),
  projectedStatus: z.string().optional(), projectedStatusAt: z.number().optional(),
  observedStatus: z.string().optional(),
});
const saved = z.object({
  version: z.literal(1), snapshot, roles: z.array(z.tuple([z.string(), roleCache.extend({ coordinator: z.boolean() })])),
  transitions: z.array(z.tuple([z.string(), transition])),
  names: z.array(z.tuple([z.string(), z.object({ name: z.string(), at: z.number() })])),
});
type RoleCache = z.infer<typeof roleCache>;
type Transition = z.infer<typeof transition>;
const freshness = z.object({ at: z.number(), revision: z.number() });
const issueKeys = ["threads", "metadata", "roles", "facts", "projectNames"] as const;
type IssueKey = typeof issueKeys[number];
type NameCache = { name: string; at: number };
type Verification = { threadId: string; confirmed: boolean };
const resolutionKey = (id: string) => `resolved:${id}`;
export type Signal = {
  lifecycle?: boolean; invalidatesRole?: boolean; journal?: boolean; child?: boolean;
  movementAt?: number;
  assistant?: { at: number; text: string | null };
};
type Options = {
  bb: BbPort; store: BoardStore; tracker: TrackerProjects; work: ReturnType<typeof orchestratorWorkReader>;
  now: () => number;
  notify: (revision: number, badgeChanged: boolean) => void;
  freshened?: () => void;
  failed: () => void;
};

function initial(days: number): Snapshot {
  const statuses = Object.fromEntries(Object.keys(sources.shape).map(key => [key, { status: "unread", lastSuccessAt: null }]));
  return {
    revision: 0, updatedAt: null, lastCompleteAt: null, complete: false, stale: true, sources: sources.parse(statuses),
    unclassifiedCount: 0, cards: [], projects: [], staleDays: days, waitVisibleCount: 0, waitCollapsedCount: 0, waitResolvedCount: 0,
  };
}

export class BoardService {
  private current: Snapshot;
  private readonly roles: Map<string, RoleCache>;
  private readonly transitions: Map<string, Transition>;
  private readonly names: Map<string, NameCache>;
  private readonly nameReads = new Map<string, Promise<string | undefined>>();
  private readonly history = new TurnHistory();
  private readonly archiveActions: ArchiveActions;
  private readonly signals = new Map<string, { at: number; signal: Signal }>();
  private readonly issues = new Map<string, Set<IssueKey>>();
  private readonly fullIssues = new Set<IssueKey>();
  private readonly assistants = new Map<string, { at: number; text: string | null }>();
  private readonly deadlines = new Map<string, number>();
  private readonly retries = new Map<string, { at: number; delay: number; forceRole?: boolean }>();
  private readonly ordinary = new Set<string>();
  private workers = new Map<string, string>();
  private days: number;
  private readonly options: Options;
  private stopped = false;
  private viewers = 0;
  private fullAt: number;
  private scanned = false;
  private completedFullScan = false;
  private fullFailed = false;
  private fullRetryDelay = 0;
  private fullRetryAt = Infinity;
  private roleRetryAt = Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  private refreshing?: Promise<Snapshot>;
  private changedDuringReconcile?: Set<string>;
  private diagnosing?: ReturnType<BoardService["diagnose"]>;
  private processingEvents = false;
  private readingSources?: Promise<{ orchestrator: string; work: ReturnType<Options["work"]> }>;
  private dependency?: string;
  private healthAt = -Infinity;

  constructor(options: Options, days: number) {
    this.options = options;
    this.archiveActions = new ArchiveActions({
      bb: options.bb, now: options.now,
      stopped: () => this.stopped,
      canArchive: id => this.current.cards.some(card => card.threadId === id),
      work: async () => (await this.readSources()).work.work,
      recheck: id => this.event(id, { invalidatesRole: true }),
      archived: ids => {
        const removed = new Set(ids);
        const cards = new Map(this.current.cards.filter(card => removed.has(card.threadId)).map(card => [card.threadId, card]));
        for (const id of removed) this.clearThread(id);
        const { revision } = this.commit({ ...this.current, cards: this.current.cards.filter(card => !removed.has(card.threadId)) });
        return { revision, restored: id => {
          this.changedDuringReconcile?.add(id);
          this.clearThread(id);
          const card = cards.get(id);
          if (card && !this.current.cards.some(current => current.threadId === id)) {
            this.commit({ ...this.current, cards: [...this.current.cards, card] });
          }
        } };
      },
    });
    this.days = staleDays(days);
    const restored = options.store.get("state", saved);
    this.current = restored ? { ...restored.snapshot, stale: true, complete: false,
      cards: restored.snapshot.cards.map(card => ({ ...card, stale: true })) } : initial(this.days);
    const lastFull = options.store.get("freshness", freshness);
    if (lastFull && restored) {
      this.current.lastCompleteAt = lastFull.at;
      if (lastFull.revision === this.current.revision) this.current.updatedAt = lastFull.at;
    }
    this.roles = new Map(restored?.roles.flatMap(([id, role]) =>
      role.coordinator ? [[id, { ...role, coordinator: true }]] : []));
    this.transitions = new Map(restored?.transitions);
    this.names = new Map(restored?.names);
    this.dependency = restored?.snapshot.sources.orchestrator.status;
    this.fullAt = options.now() + debounce;
    for (const card of this.current.cards) if (card.grace) {
      const idleSince = this.transitions.get(card.threadId)?.idleSince ?? card.columnSince;
      this.deadlines.set(card.threadId, idleSince + idleGrace);
    }
  }
  start() { this.schedule(); }
  stop() { this.stopped = true; clearTimeout(this.timer); this.signals.clear(); }
  get snapshot() { return present(this.current, this.options.now(), this.days); }
  get badge() {
    const { cards, stale, updatedAt } = this.current;
    const now = this.options.now();
    const count = updatedAt === null ? null : cards.filter(card =>
      card.column === "wait" && !isResolved(card) && !isCollapsed(card, now, this.days)).length;
    return { count, stale };
  }
  get hasViewers() { return this.viewers > 0; }
  watch() {
    this.viewers++;
    void this.refresh().catch(this.options.failed);
    return () => {
      this.viewers--;
      if (!this.hasViewers) this.fullAt = this.options.now() + sweep;
      this.schedule();
    };
  }
  setDays(value: number) {
    const days = staleDays(value);
    if (this.days === days || this.stopped) return;
    this.days = days;
    void this.exclusive(async () => this.commit(this.current)).catch(this.options.failed);
  }
  event(threadId: string, signal: Signal = {}) {
    if (this.stopped) return;
    if (signal.journal) {
      if (!this.roles.has(threadId) || this.workers.has(threadId)) return;
      if (!this.hasViewers && !this.current.cards.some(card => card.threadId === threadId && card.pendingCount)) return;
    }
    const previous = this.signals.get(threadId);
    const at = this.options.now() + (signal.journal && this.hasViewers ? journalDebounce : debounce);
    const movementAt = Math.max(signal.movementAt ?? 0, previous?.signal.movementAt ?? 0);
    this.signals.set(threadId, { at: Math.min(at, previous?.at ?? Infinity), signal: { ...previous?.signal, ...signal, movementAt } });
    this.schedule();
  }
  list() {
    if (this.current.updatedAt === null) return this.refresh();
    if (this.current.stale || this.options.now() >= this.fullAt) {
      if (this.options.now() - this.current.updatedAt >= debounce) void this.refresh().catch(this.options.failed);
      else {
        this.fullAt = Math.min(this.fullAt, this.current.updatedAt + debounce);
        this.schedule();
      }
    }
    return Promise.resolve(this.snapshot);
  }
  refresh() {
    this.refreshing ??= this.exclusive(() => this.run(true)).finally(() => { this.refreshing = undefined; this.schedule(); });
    return this.refreshing;
  }
  private exclusive<T>(run: () => Promise<T>) {
    const result = this.queue.then(run, run);
    this.queue = result;
    return result;
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.stopped || this.refreshing || this.processingEvents) return;
    const fullAt = Math.min(this.fullAt, this.roleRetryAt, this.fullRetryAt);
    let at = fullAt;
    if (this.scanned) {
      for (const event of this.signals.values()) at = Math.min(at, event.at);
      for (const deadline of this.deadlines.values()) at = Math.min(at, deadline);
      for (const retry of this.retries.values()) at = Math.min(at, retry.at);
    }
    this.timer = setTimeout(() => {
      if (this.options.now() >= fullAt) void this.refresh().catch(this.options.failed);
      else {
        this.processingEvents = true;
        void this.exclusive(() => this.run(false)).catch(this.options.failed).finally(() => {
          this.processingEvents = false;
          this.schedule();
        });
      }
    }, Math.max(0, at - this.options.now()));
    this.timer.unref?.();
  }
  private async readSources() {
    this.readingSources ??= (async () => {
      const orchestrator = await this.options.bb.dependency() ?? "unavailable";
      const work = orchestrator === "ok" ? this.options.work() : { status: "unavailable" as const };
      return { orchestrator, work };
    })().finally(() => { this.readingSources = undefined; });
    return this.readingSources;
  }
  private commit(next: Snapshot, extra?: () => void) {
    if (this.stopped) return this.snapshot;
    const invalidated: string[] = [];
    const cards = next.cards.map(card => {
      if (!card.resolution || isResolved(card)) return card;
      invalidated.push(card.threadId);
      const { resolution, ...fields } = card;
      return fields;
    });
    const committed = present({ ...next, cards }, this.options.now(), this.days);
    const content = ({ sources, updatedAt, lastCompleteAt, ...rest }: Snapshot) => ({
      ...rest, statuses: Object.values(sources).map(source => source.status),
    });
    const changed = !isDeepStrictEqual(content(this.current), content(committed));
    const fullSuccess = committed.lastCompleteAt !== this.current.lastCompleteAt;
    if (changed) {
      committed.revision++;
      if (committed.updatedAt !== null) committed.updatedAt = this.options.now();
    }
    if (changed || fullSuccess || extra || invalidated.length) this.options.store.atomic(() => {
      for (const id of invalidated) this.options.store.set(resolutionKey(id), null);
      extra?.();
      if (fullSuccess) this.options.store.set("freshness", { at: committed.lastCompleteAt, revision: committed.revision });
      if (changed) this.options.store.set("state", { version: 1, snapshot: committed, roles: [...this.roles],
        transitions: [...this.transitions], names: [...this.names] });
    });
    const badgeChanged = committed.waitVisibleCount !== this.current.waitVisibleCount ||
      committed.stale !== this.current.stale || (committed.updatedAt === null) !== (this.current.updatedAt === null);
    this.current = committed;
    if (changed) this.options.notify(committed.revision, badgeChanged);
    else if (fullSuccess) this.options.freshened?.();
    return committed;
  }
  private clearThread(id: string) {
    this.roles.delete(id);
    this.transitions.delete(id);
    this.assistants.delete(id);
    this.deadlines.delete(id);
    this.issues.delete(id);
    this.retries.delete(id);
    this.ordinary.delete(id);
    this.history.invalidate(id);
  }
  private mark(id: string, key: IssueKey, failed: boolean) {
    const issues = this.issues.get(id) ?? new Set<IssueKey>();
    if (failed) issues.add(key);
    else issues.delete(key);
    if (issues.size) this.issues.set(id, issues);
    else this.issues.delete(id);
  }
  private retry(id: string, forceRole?: boolean) {
    const previous = this.retries.get(id);
    if (previous && previous.at > this.options.now()) return;
    const delay = backoff(previous?.delay ?? 0);
    this.retries.set(id, { at: this.options.now() + delay, delay, forceRole });
  }
  private async run(full: boolean, verify?: Verification): Promise<Snapshot> {
    const changed = this.changedDuringReconcile = new Set<string>();
    try { return await this.reconcile(full, changed, verify); }
    finally { this.changedDuringReconcile = undefined; }
  }
  private async reconcile(full: boolean, changed: Set<string>, verify?: Verification): Promise<Snapshot> {
    if (this.stopped) return this.snapshot;
    const unchanged = (id: string) => !changed.has(id);
    const { bb, tracker, now, store } = this.options;
    const startedAt = now();
    const events = new Map<string, Signal>();
    if (!full) for (const [id, event] of this.signals) {
      if (verify ? id !== verify.threadId : event.at > startedAt) continue;
      events.set(id, event.signal);
      this.signals.delete(id);
    }
    const due = new Set<string>();
    if (verify) due.add(verify.threadId);
    for (const [id, at] of this.deadlines) if (at <= startedAt) {
      if (verify && id !== verify.threadId) continue;
      this.deadlines.delete(id);
      due.add(id);
    }
    for (const [id, retry] of this.retries) if (retry.at <= startedAt && (!verify || id === verify.threadId)) due.add(id);
    if (!full && !events.size && !due.size) return this.snapshot;
    if (full) {
      this.fullAt = startedAt + (this.hasViewers ? watchedSweep : sweep);
      this.roleRetryAt = Infinity;
    }

    const cards = new Map(this.current.cards.map(card => [card.threadId, card]));
    const catalogRefresh = full ? tracker.refresh(startedAt >= this.fullRetryAt) : undefined;
    const found = new Map<string, Thread>();
    let listed = true;
    if (full) for (let offset = 0; ; offset += 100) {
      const page = await bb.roots(offset);
      if (this.stopped) return this.snapshot;
      if (!page) { listed = false; break; }
      for (const thread of page) if (unchanged(thread.id)) found.set(thread.id, thread);
      if (page.length < 100) break;
    }
    const ids = new Set(due);
    const failed = new Set<string>();
    if (full && listed) for (const id of new Set([...cards.keys(), ...this.roles.keys(), ...this.issues.keys()])) {
      if (!found.has(id)) ids.add(id);
    }
    const { orchestrator, work } = await this.readSources();
    if (this.stopped) return this.snapshot;
    for (const [id, event] of events) {
      if (!unchanged(id)) continue;
      const previousOwner = this.workers.get(id);
      const currentOwner = work.work?.workerThreads.get(id);
      if (previousOwner) ids.add(previousOwner);
      if (currentOwner) ids.add(currentOwner);
      if ((!previousOwner && !currentOwner) || cards.has(id) || event.invalidatesRole) ids.add(id);
      if (event.lifecycle) this.history.invalidate(id);
      if (event.assistant && this.roles.has(id)) this.assistants.set(id, event.assistant);
    }
    if (work.work) this.workers = work.work.workerThreads;
    if (this.dependency !== undefined && orchestrator !== this.dependency) {
      for (const role of this.roles.values()) role.retry = true;
      if (!full) this.fullAt = Math.min(this.fullAt, now() + debounce);
    }
    this.dependency = orchestrator;
    if (full) {
      if (listed) this.fullIssues.delete("threads");
      else this.fullIssues.add("threads");
      if (!listed) for (const id of cards.keys()) if (!found.has(id) && unchanged(id)) this.mark(id, "threads", true);
    }
    const checked = new Set(found.keys());
    for (const batch of batches([...ids].filter(id => !found.has(id) && unchanged(id)), 200)) {
      const threads = await bb.threads(batch);
      if (this.stopped) return this.snapshot;
      if (!threads) {
        for (const id of batch) {
          if (!unchanged(id)) continue;
          if (events.get(id)?.child && !cards.has(id) && !this.roles.has(id)) continue;
          if (!this.ordinary.has(id)) this.mark(id, "threads", true);
          failed.add(id);
        }
        continue;
      }
      for (const id of batch) checked.add(id);
      for (const thread of threads) found.set(thread.id, thread);
    }
    for (const id of checked) {
      if (!unchanged(id)) { found.delete(id); continue; }
      this.mark(id, "threads", false);
      const thread = found.get(id);
      if (thread && isOpenRoot(thread)) continue;
      found.delete(id);
      cards.delete(id);
      this.clearThread(id);
    }

    const marked = new Map<string, boolean>();
    const metadataIds = full ? found.keys() : [...found.keys()].filter(id =>
      id === verify?.threadId || events.has(id) || this.retries.has(id) || !this.roles.has(id));
    let metadataFailed = false;
    for (const batch of batches(metadataIds, 200)) {
      const result = await bb.metadata(batch);
      if (this.stopped) return this.snapshot;
      metadataFailed ||= !result;
      const hints = new Set(result);
      for (const id of batch) {
        if (!unchanged(id)) continue;
        if (full || result || !this.ordinary.has(id)) this.mark(id, "metadata", !result);
        if (result) marked.set(id, hints.has(id));
        else failed.add(id);
      }
    }
    if (full) {
      if (metadataFailed) this.fullIssues.add("metadata");
      else if (listed) this.fullIssues.delete("metadata");
    }

    let budget = false;

    const candidates = [...found.keys()].filter(id => marked.get(id) || this.roles.has(id) || cards.has(id));
    for (const id of found.keys()) {
      if (!unchanged(id)) continue;
      if (marked.get(id)) this.ordinary.delete(id);
      if (marked.get(id) === false && !this.roles.has(id) && !cards.has(id)) {
        this.ordinary.add(id);
        this.issues.delete(id);
      }
    }
    for (const batch of batches(candidates, 4)) {
      await Promise.all(batch.map(async id => {
        if (!unchanged(id)) return;
        const role = this.roles.get(id);
        const hint = marked.get(id);
        const retry = this.retries.get(id);
        const invalidatesRole = events.get(id)?.invalidatesRole;
        const force = invalidatesRole || retry?.forceRole || hint === false && role?.marked !== false;
        if (failed.has(id) || retry && retry.at > startedAt && this.issues.get(id)?.has("roles") && !invalidatesRole) {
          failed.add(id);
          return;
        }
        const result = orchestrator === "ok" && !budget ? await this.checkRole(id, hint, force, () => unchanged(id)) : undefined;
        if (!unchanged(id)) return;
        if (budget || result === "budget") {
          budget = true;
          if (role && force) role.retry = true;
          if (!role || !this.roleFresh(role)) this.mark(id, "roles", true);
          return;
        }
        if (result === false) {
          cards.delete(id);
          this.clearThread(id);
        } else {
          this.mark(id, "roles", result !== true);
          if (result !== true && (orchestrator === "ok" || orchestrator === "unavailable")) {
            failed.add(id);
            this.retry(id, force);
          }
        }
      }));
      if (this.stopped) return this.snapshot;
    }

    await catalogRefresh;
    if (this.stopped) return this.snapshot;
    if (full) tracker.persist(store);
    for (const batch of batches(candidates.filter(id => this.roles.has(id) || cards.has(id)), 4)) {
      await Promise.all(batch.map(async id => {
        if (!unchanged(id)) return;
        const previous = cards.get(id);
        const thread = found.get(id)!;
        const overridePrefix = store.get(`override:${id}`, z.string());
        const mark = previous ? previous.resolution : store.get(resolutionKey(id), resolution);
        const choice = await this.chooseProject(thread.projectId, overridePrefix);
        if (!unchanged(id)) return;
        const { projection, retry } = await this.projectCard(thread, previous,
          work.work && (work.work.coordinators.get(id) ?? noWork), startedAt, () => unchanged(id),
          mark?.seen);
        if (!unchanged(id)) return;
        this.mark(id, "projectNames", choice.nameUnavailable);
        this.mark(id, "facts", !projection || projection.stale);
        if (verify?.threadId === id) {
          verify.confirmed = !!projection && !retry && !failed.has(id) && !this.issues.get(id)?.has("roles");
        }
        if (choice.nameUnavailable || retry && (orchestrator === "ok" || orchestrator === "unavailable")) failed.add(id);
        if (projection) cards.set(id, { ...projection, project: choice.project, overrideUnavailable: choice.overrideUnavailable,
          ...(mark && { resolution: mark }), ...(overridePrefix && { overridePrefix }) });
      }));
      if (this.stopped) return this.snapshot;
    }

    for (const id of found.keys()) if (!failed.has(id) && unchanged(id)) this.retries.delete(id);
    for (const id of failed) if (unchanged(id)) this.retry(id, events.get(id)?.invalidatesRole || this.retries.get(id)?.forceRole);
    if (full && listed) for (const id of this.ordinary) if (!found.has(id) && !failed.has(id)) this.ordinary.delete(id);

    for (const [id, card] of cards) {
      const issues = this.issues.get(id);
      const stale = !!issues || tracker.status !== "ok" || work.status !== "ok";
      const lastMovementAt = Math.max(card.lastMovementAt, events.get(id)?.movementAt ?? 0);
      if (card.stale !== stale || lastMovementAt !== card.lastMovementAt || issues?.has("threads") && card.activeAgentCount !== null) {
        cards.set(id, { ...card, stale, lastMovementAt, activeAgentCount: issues?.has("threads") ? null : card.activeAgentCount });
      }
    }
    // Keep confirmed mutations when committing facts collected by an older sweep.
    for (const id of changed) cards.delete(id);
    if (changed.size) for (const card of this.current.cards) if (changed.has(card.threadId)) cards.set(card.threadId, card);
    const sourceState = { ...this.current.sources };
    function source(key: keyof Sources, status: string) {
      sourceState[key] = { status, lastSuccessAt: status === "ok" ? now() : sourceState[key].lastSuccessAt };
    }
    source("orchestrator", orchestrator);
    source("work", work.status);
    sourceState.tasks = { status: tracker.status, lastSuccessAt: tracker.lastSuccessAt };
    const failing = new Set(this.fullIssues);
    let unknown = 0;
    for (const [id, issues] of this.issues) {
      for (const issue of issues) failing.add(issue);
      if (!cards.has(id)) unknown++;
    }
    for (const key of issueKeys) source(key, failing.has(key) ? key === "projectNames" ? "unavailable" : "incomplete" : "ok");
    const knownEmpty = cards.size === 0 && (this.current.cards.length > 0 || this.current.lastCompleteAt !== null);
    const healthy = Object.entries(sourceState).every(([key, entry]) =>
      entry.status === "ok" || key === "work" && knownEmpty) && unknown === 0;
    if (full) this.fullFailed = this.fullIssues.size > 0;
    const complete = (full || this.scanned) && healthy && !this.fullFailed;
    const projects = new Map([...this.current.projects.filter(project => !project.prefix), ...tracker.all()]
      .map(project => [project.key, project]));
    for (const card of cards.values()) projects.set(card.project.key, card.project);
    const finishedAt = now();
    this.healthAt = finishedAt;
    if (full) {
      this.scanned = true;
      this.completedFullScan ||= complete;
      const failedScan = this.fullFailed || tracker.status !== "ok" || orchestrator === "unavailable" ||
        orchestrator === "ok" && work.status !== "ok";
      if (failedScan && !this.completedFullScan) {
        if (this.fullRetryAt === Infinity || startedAt >= this.fullRetryAt) {
          this.fullRetryDelay = backoff(this.fullRetryDelay);
          this.fullRetryAt = finishedAt + this.fullRetryDelay;
        }
      } else {
        this.fullRetryDelay = 0;
        this.fullRetryAt = Infinity;
      }
      this.fullAt = finishedAt + (this.hasViewers ? watchedSweep : sweep);
    }
    if (budget) this.roleRetryAt = Math.min(this.roleRetryAt, finishedAt + watchedSweep);
    return this.commit({ ...this.current, cards: [...cards.values()], projects: [...projects.values()],
      complete, stale: !complete, sources: sourceState, unclassifiedCount: unknown,
      updatedAt: complete && full || this.current.updatedAt === null ? finishedAt : this.current.updatedAt,
      lastCompleteAt: complete && full ? finishedAt : this.current.lastCompleteAt });
  }
  private roleFresh(role: RoleCache) {
    return !role.retry && this.options.now() - role.checkedAt < sweep;
  }
  private async checkRole(id: string, marked?: boolean, force = false, current = () => true) {
    const prev = this.roles.get(id);
    if (!force && prev && this.roleFresh(prev)) return true;
    const role = await this.options.bb.role(id);
    if (!current()) return undefined;
    if (role === true) this.roles.set(id, { coordinator: true, checkedAt: this.options.now(), marked: marked ?? prev?.marked });
    else if (role === false) this.roles.delete(id);
    else if (prev) prev.retry = true;
    return role;
  }
  private async chooseProject(projectId: string, override?: string) {
    const { now, tracker, bb } = this.options;
    const choice = tracker.pick(projectId, this.names.get(projectId)?.name, override);
    if (choice.project.prefix) return { ...choice, nameUnavailable: false };
    let name = this.names.get(projectId);
    let nameUnavailable = false;
    if (!name || now() - name.at >= day) {
      let reading = this.nameReads.get(projectId);
      if (!reading) {
        reading = bb.projectName(projectId).finally(() => { this.nameReads.delete(projectId); });
        this.nameReads.set(projectId, reading);
      }
      const read = await reading;
      if (read) { name = { name: read, at: now() }; this.names.set(projectId, name); }
      else nameUnavailable = true;
    }
    return { ...tracker.pick(projectId, name?.name, override), nameUnavailable };
  }
  private async projectCard(thread: Thread, previous: Card | undefined, work: Work | undefined, startedAt: number,
    current: () => boolean, seen = 0) {
    const { bb, now } = this.options;
    const pending = thread.hasPendingInteraction === false ? noPending : thread.hasPendingInteraction === true
      ? await bb.interactions(thread.id) : undefined;
    if (!current()) return { retry: false };
    const agents = thread.activity?.activeBackgroundAgentCount;
    const flows = thread.activity?.activeWorkflowCount;
    const bbActive = (agents ?? 0) > 0 || (flows ?? 0) > 0 ? true :
      agents === undefined || flows === undefined ? undefined : false;
    const active = work?.active || bbActive ? true : work && bbActive === false ? false : null;
    const prev = this.transitions.get(thread.id);
    const statusAt = thread.statusChangedAt;
    const time = now();
    const untimedFinished = work && prev?.untimed?.some(key => !work.untimed?.includes(key));
    let idleSince = Math.max(statusAt, work?.finishedAt ?? 0, work?.movementAt ?? 0);
    if (prev?.statusAt === statusAt) idleSince = Math.max(idleSince, prev.idleSince);
    if (untimedFinished || prev?.active && active === false && (work?.finishedAt ?? 0) <= (prev.finishedAt ?? 0)) {
      idleSince = Math.max(idleSince, time);
    }
    const closedAt = prev?.pending && pending?.count === 0 ? time : prev?.closedAt;
    if (closedAt !== undefined) idleSince = Math.max(idleSince, closedAt);
    const priorMovement = previous?.lastMovementAt ?? seen;
    const observedStatus = prev?.observedStatus ?? (prev?.projectedStatusAt === prev?.statusAt ? prev?.projectedStatus : undefined);
    const newActivity = active === true && prev?.active === false ||
      !!previous && !!pending && pending.count > previous.pendingCount ||
      observedStatus !== undefined && observedStatus !== thread.status ||
      untimedFinished;
    // Some observed transitions have no timestamp or tie with the last one.
    const movement = Math.max(idleSince, pending?.latestAt ?? 0,
      work?.latestUntimedStartAt ?? 0, priorMovement + (newActivity ? 1 : 0));
    const pause = thread.status === "idle" && pending?.count === 0 && active === false && work?.stopped
      ? await this.history.shouldPause(bb, thread, work.stopped.at) : false;
    if (!current()) return { retry: false };
    const decision = previewColumn({ now: startedAt, status: thread.status, statusAt, pending, work, bbActive, pause, idleSince });
    this.transitions.set(thread.id, {
      idleSince, statusAt, observedStatus: thread.status, active: active ?? prev?.active ?? null, pending: pending ? pending.count > 0 : prev?.pending ?? null,
      untimed: work ? work.untimed ?? [] : prev?.untimed, finishedAt: work ? work.finishedAt ?? 0 : prev?.finishedAt,
      closedAt: decision ? undefined : closedAt,
      projectedStatus: decision ? thread.status : prev?.projectedStatus,
      projectedStatusAt: decision ? statusAt : prev?.projectedStatusAt,
    });
    if (decision) {
      this.deadlines.delete(thread.id);
      if (decision.grace) this.deadlines.set(thread.id, idleSince + idleGrace);
    }
    if (!decision && !previous) return { retry: true };
    const selected = decision ?? previous!;
    let columnSince = selected.columnSince;
    if (decision && previous) {
      const knownStatusAt = prev?.projectedStatusAt ?? prev?.statusAt;
      const newStatus = knownStatusAt !== undefined && statusAt > knownStatusAt;
      if (previous.column === selected.column) {
        const missedPeriod = newStatus && (!prev?.projectedStatus || prev.projectedStatus === thread.status);
        columnSince = missedPeriod && !pending?.count ? selected.columnSince : previous.columnSince;
      } else if (selected.column === "work" && !selected.grace) {
        columnSince = closedAt !== undefined && thread.status !== "idle" ? Math.max(closedAt, statusAt)
          : thread.status === "idle" && work?.startedAt !== undefined ? work.startedAt
          : newStatus ? statusAt : closedAt ?? time;
      }
    }
    let preview = pending?.count ? pending.text : null;
    let previewStatus: Card["previewStatus"];
    let previewFailed = false;
    if (decision?.column === "wait" && pending?.count === 0) {
      const assistant = this.assistants.get(thread.id);
      if (assistant && assistant.at >= statusAt) {
        preview = assistant.text;
        if (!preview) previewStatus = "empty";
      }
      else if (this.hasViewers) {
        const output = await bb.output(thread.id);
        if (!current()) return { retry: false };
        previewFailed = output === undefined;
        preview = output ?? null;
        if (!previewFailed) this.assistants.set(thread.id, { at: statusAt, text: preview });
        if (!preview) previewStatus = previewFailed ? "unavailable" : "empty";
      } else previewStatus = "loading";
    }
    if (!decision || previewFailed && !previous?.pendingCount) {
      preview = previous?.preview ?? null;
      previewStatus ??= previous?.previewStatus;
    } else if (preview) {
      preview = previewText(preview) || null;
      if (!preview && !pending?.count) previewStatus = "empty";
    }
    const retry = !decision || agents === undefined || !work;
    return { retry, projection: {
      threadId: thread.id, bbProjectId: thread.projectId,
      title: thread.title?.trim() || thread.titleFallback?.trim() || "Чат без названия",
      column: selected.column, reason: selected.reason, grace: selected.grace,
      columnSince,
      lastMovementAt: movement, activeAgentCount: work && agents !== undefined ? work.agents + agents : null,
      pendingCount: pending?.count ?? previous?.pendingCount ?? 0, preview, ...(previewStatus && { previewStatus }),
      stale: retry || previewFailed,
    } };
  }
  archive(input: ArchiveInput) {
    return this.exclusive(() => this.archiveActions.archive(input));
  }
  undoArchive(input: UndoInput) {
    return this.archiveActions.undo(input);
  }
  resolve(input: ResolveInput): Promise<ResolveResult> {
    return this.exclusive(async () => {
      const { threadId, lastMovementAt, resolved } = input;
      const eligible = (card: Card | undefined): card is Card =>
        !!card && canResolve(card) && card.lastMovementAt === lastMovementAt;
      const find = () => this.current.cards.find(card => card.threadId === threadId);
      if (this.stopped) return { ok: false, code: "stopped" };
      if (!eligible(find())) return { ok: false, code: "chat-changed" };
      const verify = { threadId, confirmed: false };
      try { await this.run(false, verify); }
      finally { this.schedule(); }
      if (this.stopped) return { ok: false, code: "stopped" };
      const card = find();
      if (!eligible(card) || (this.signals.get(threadId)?.signal.movementAt ?? 0) > lastMovementAt) {
        return { ok: false, code: "chat-changed" };
      }
      if (resolved && !verify.confirmed) return { ok: false, code: "unavailable" };
      const mark = resolved ? card.resolution ?? { seen: lastMovementAt, at: this.options.now() } : null;
      const { resolution, ...fields } = card;
      const { revision } = this.commit({ ...this.current, cards: this.current.cards.map(entry =>
        entry === card ? { ...fields, ...(mark && { resolution: mark }) } : entry) },
        () => this.options.store.set(resolutionKey(threadId), mark));
      return { ok: true, revision, resolution: mark };
    });
  }
  project(input: ProjectInput): Promise<ProjectResult> {
    return this.exclusive(async () => {
      const { bb, tracker, store } = this.options;
      if (this.stopped) return { ok: false, code: "stopped" };
      const threads = await bb.threads([input.threadId]);
      if (!threads) return { ok: false, code: "thread-unavailable" };
      const thread = threads.find(thread => thread.id === input.threadId);
      if (!thread || !isOpenRoot(thread)) return { ok: false, code: "not-coordinator" };
      const metadata = await bb.metadata([thread.id]);
      if (!metadata) return { ok: false, code: "role-unavailable" };
      const marked = metadata.includes(thread.id);
      if (!marked && !this.roles.has(thread.id)) return { ok: false, code: "not-coordinator" };
      const role = await this.checkRole(thread.id, marked, true);
      if (role === false) return { ok: false, code: "not-coordinator" };
      if (role !== true) return { ok: false, code: "role-unavailable" };
      const automatic = input.project === "auto";
      if (!automatic) {
        await tracker.refresh();
        if (!this.stopped) tracker.persist(store);
      }
      if (!automatic && !tracker.fresh) return { ok: false, code: "catalog-unavailable" };
      const selected = automatic ? undefined : tracker.byPrefix(input.project);
      if (!automatic && !selected) return { ok: false, code: "unknown-prefix" };
      const { project, overrideUnavailable } = await this.chooseProject(thread.projectId, selected?.prefix);
      if (this.stopped) return { ok: false, code: "stopped" };
      this.commit({ ...this.current, cards: this.current.cards.map(card => {
        if (card.threadId !== thread.id) return card;
        const { overridePrefix, ...fields } = card;
        return { ...fields, project, overrideUnavailable, ...(selected?.prefix && { overridePrefix: selected.prefix }) };
      }),
        projects: [...new Map([...this.current.projects, project].map(project => [project.key, project])).values()],
      }, () => store.set(`override:${thread.id}`, selected?.prefix ?? null));
      this.event(thread.id);
      return { ok: true, project };
    });
  }
  doctor() {
    this.diagnosing ??= this.diagnose().finally(() => { this.diagnosing = undefined; });
    return this.diagnosing;
  }
  private async diagnose() {
    const first = !this.scanned;
    if (first) await this.refresh();
    return this.exclusive(async () => {
      const { bb, tracker, now } = this.options;
      const [version] = await Promise.all([bb.version(), tracker.refresh()]);
      const current = this.snapshot;
      const health = first || now() - this.healthAt < debounce ? null : await this.readSources();
      const orchestrator = health?.orchestrator ?? current.sources.orchestrator.status;
      const work = health?.work.status ?? current.sources.work.status;
      const known = current.cards[0];
      const cached = known && this.roles.get(known.threadId);
      const role = known && orchestrator === "ok"
        ? (cached && this.roleFresh(cached) ? cached.coordinator : await bb.role(known.threadId))
        : "not-tested";
      const sourceState = { ...current.sources, tasks: { status: tracker.status, lastSuccessAt: tracker.lastSuccessAt },
        orchestrator: { status: orchestrator, lastSuccessAt: orchestrator === "ok" && health ? now() : current.sources.orchestrator.lastSuccessAt },
        work: { status: work, lastSuccessAt: work === "ok" && health ? now() : current.sources.work.lastSuccessAt },
      };
      return {
        ok: current.complete && !!version && Object.values(sourceState).every(source => source.status === "ok") && role !== false &&
          role !== undefined && role !== "budget",
        sdkVersion: "0.6.255", bbVersion: version ?? null, sources: sourceState,
        role: role === true ? "ok" : role === false ? "not-coordinator" : role ?? "unavailable",
        revision: current.revision, updatedAt: current.updatedAt, lastCompleteAt: current.lastCompleteAt,
        complete: current.complete, stale: current.stale,
      };
    });
  }
}
