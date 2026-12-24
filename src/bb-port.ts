import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hasCoordinatorRole } from "./eligibility.ts";
import { roleResponse } from "./orchestrator-port.ts";

export type Thread = Awaited<ReturnType<PluginBbSdk["threads"]["list"]>>[number];
const requestText = z.object({
  questions: z.array(z.object({ prompt: z.string() })).optional(),
  title: z.string().nullish(), reason: z.string().nullish(),
});
export const clip = (value: string) => value.trim().slice(0, 4096).replace(/[\uD800-\uDBFF]$/, "");
export type Pending = { count: number; at: number; latestAt: number; text: string | null };
export const noPending: Pending = { count: 0, at: 0, latestAt: 0, text: null };
export function batches<T>(items: Iterable<T>, size: number) {
  const list = [...items];
  return Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size));
}

export class BbPort {
  private readonly sdk: PluginBbSdk;
  private readonly signal: AbortSignal;
  private reading = 0;
  private queue: (() => void)[] = [];
  private roleStarts: number[] = [];
  private readonly now: () => number;
  constructor(sdk: PluginBbSdk, signal: AbortSignal, now: () => number) {
    this.sdk = sdk;
    this.signal = signal;
    this.now = now;
  }
  private async read<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (this.reading >= 4) await new Promise<void>(resolve => this.queue.push(resolve));
    else this.reading++;
    try {
      this.signal.throwIfAborted();
      return await request(AbortSignal.any([this.signal, AbortSignal.timeout(10_000)]));
    } catch { return undefined; }
    finally {
      const next = this.queue.shift();
      if (next) next(); else this.reading--;
    }
  }
  roots(offset: number) {
    return this.read(signal => this.sdk.threads.list({ archived: false, hasParent: false, includeHidden: true, offset, limit: 100, signal }));
  }
  threads(threadIds: string[]) {
    return this.read(signal => this.sdk.threads.list({ threadIds, limit: threadIds.length, includeHidden: true, signal }));
  }
  async archiveCascade(threadId: string) {
    const result = await this.read(signal => this.sdk.threads.experimental_listCascade({ threadIds: [threadId], action: "archive", signal }));
    return result?.threads.find(entry => entry.threadId === threadId)?.cascadeThreadIds;
  }
  async archive(threadId: string) {
    const result = await this.mutate(signal => this.sdk.threads.archive({ threadId, signal }));
    return result?.ok ? result.archivedThreadIds : undefined;
  }
  async unarchive(threadId: string) {
    return !!(await this.mutate(signal => this.sdk.threads.unarchive({ threadId, signal })))?.ok;
  }
  private async mutate<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    try {
      this.signal.throwIfAborted();
      return await request(this.signal);
    } catch { return undefined; }
  }
  metadata(threadIds: string[]) {
    return this.read(async signal => (await this.sdk.threads.experimental_listPluginMetadata({
      pluginId: "orchestrator", threadIds, signal,
    })).threads.filter(entry => entry.metadata.role === "orchestrator").map(entry => entry.threadId));
  }
  dependency() {
    return this.read(async signal => {
      const { plugins } = await this.sdk.plugins.list({ signal });
      const entry = plugins.find(plugin => plugin.id === "orchestrator");
      return !entry ? "missing" : !entry.enabled ? "disabled" : entry.status === "running" ? "ok" : entry.status;
    });
  }
  role(threadId: string) {
    return this.read(async signal => {
      const now = this.now();
      this.roleStarts = this.roleStarts.filter(start => start > now - 60_000);
      if (this.roleStarts.length >= 100) return "budget" as const;
      this.roleStarts.push(now);
      const role = roleResponse.parse(await this.sdk.plugins.callRpc({
        pluginId: "orchestrator", method: "threadRole", input: { threadId }, outputSchema: roleResponse, signal,
      }));
      return hasCoordinatorRole(role);
    });
  }
  interactions(threadId: string) {
    return this.read(async signal => {
      const pending = (await this.sdk.threads.interactions.list({ threadId, signal }))
        .filter(item => item.status === "pending")
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
      const first = pending[0];
      if (!first) return noPending;
      const payload = requestText.safeParse(first.payload).data;
      const text = payload?.questions?.map(question => question.prompt).join("\n") ||
        payload?.title || payload?.reason || "Откройте чат, чтобы ответить";
      return { count: pending.length, at: first.createdAt, latestAt: pending.at(-1)!.createdAt, text: clip(text) };
    });
  }
  completions(threadId: string, beforeSeq?: number) {
    return this.read(signal => this.sdk.threads.events.list({
      threadId, beforeSeq, limit: 50, types: ["turn/completed"], order: "desc", signal,
    }));
  }
  output(threadId: string) {
    return this.read(async signal => {
      const { output } = await this.sdk.threads.output({ threadId, signal });
      return output ? clip(output) : null;
    });
  }
  projectName(projectId: string) {
    return this.read(async signal => (await this.sdk.projects.get({ projectId, signal })).name);
  }
  version() {
    return this.read(async signal => (await this.sdk.system.version({ signal })).currentVersion);
  }
}
