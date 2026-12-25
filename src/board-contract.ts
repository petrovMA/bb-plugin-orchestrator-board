import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const column = z.enum(["wait", "work", "pause"]);
export const prefix = z.string().regex(/^[A-Z][A-Z0-9]*$/i).max(64);
const threadId = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i).max(128);
const token = z.uuid();
const movementTime = z.number().int().nonnegative();
export const resolution = z.object({ seen: movementTime, at: movementTime });
export const projectInput = z.object({
  threadId,
  project: z.union([z.literal("auto"), prefix]),
}).strict();
export const project = z.object({ key: z.string(), prefix: z.string().nullable(), name: z.string() });
export const card = z.object({
  threadId: z.string(), bbProjectId: z.string(), project, title: z.string(), column,
  columnSince: z.number(), lastMovementAt: z.number(), activeAgentCount: z.number().nullable(),
  pendingCount: z.number(), stale: z.boolean(), grace: z.boolean(), reason: z.string().nullable(),
  preview: z.string().max(4096).nullable(), overrideUnavailable: z.boolean(),
  previewStatus: z.enum(["loading", "unavailable", "empty"]).optional(),
  overridePrefix: z.string().optional(),
  resolution: resolution.optional(),
});
const source = z.object({ status: z.string(), lastSuccessAt: z.number().nullable() });
export const sources = z.object({
  orchestrator: source, work: source, threads: source, metadata: source,
  roles: source, tasks: source, facts: source, projectNames: source,
});
export const snapshot = z.object({
  revision: z.number(), updatedAt: z.number().nullable(), lastCompleteAt: z.number().nullable(),
  complete: z.boolean(), stale: z.boolean(), sources, unclassifiedCount: z.number(),
  waitVisibleCount: z.number(), waitCollapsedCount: z.number(), cards: z.array(card),
  waitResolvedCount: z.number().default(0),
  projects: z.array(project), staleDays: z.number(),
});
export type Snapshot = z.infer<typeof snapshot>;
export type Card = z.infer<typeof card>;
export type Sources = z.infer<typeof sources>;
export type Project = z.infer<typeof project>;
export type ProjectInput = z.infer<typeof projectInput>;
export type Column = z.infer<typeof column>;
export const projectResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), project }),
  z.object({ ok: z.literal(false), code: z.enum([
    "not-coordinator", "role-unavailable", "thread-unavailable", "catalog-unavailable", "unknown-prefix", "stopped",
  ]) }),
]);
export type ProjectResult = z.infer<typeof projectResult>;
const archiveInput = z.object({ threadId, confirmation: token.optional() }).strict();
const archiveResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("confirm"), confirmation: token, active: z.boolean(), unknown: z.boolean() }),
  z.object({ status: z.literal("archived"), undo: token, remainingMs: z.number().nonnegative(),
    revision: z.number(), cascadeUncertain: z.boolean() }),
  z.object({ status: z.literal("error"), code: z.enum(["not-open", "restore-pending", "unavailable", "archive-unverified", "stopped"]) }),
]);
const undoInput = z.object({ threadId, undo: token }).strict();
const undoResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("restored"), failed: z.number().int().nonnegative(), remainingMs: z.number().nonnegative() }),
  z.object({ status: z.literal("expired") }),
]);
export type ArchiveInput = z.infer<typeof archiveInput>;
export type ArchiveResult = z.infer<typeof archiveResult>;
export type UndoInput = z.infer<typeof undoInput>;
export type UndoResult = z.infer<typeof undoResult>;
const resolveInput = z.object({ threadId, lastMovementAt: movementTime, resolved: z.boolean() }).strict();
const resolveResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), revision: z.number(), resolution: resolution.nullable() }),
  z.object({ ok: z.literal(false), code: z.enum(["chat-changed", "unavailable", "stopped"]) }),
]);
export type ResolveInput = z.infer<typeof resolveInput>;
export type ResolveResult = z.infer<typeof resolveResult>;
export const badge = z.object({ count: z.number().int().nonnegative().nullable(), stale: z.boolean() });
const empty = z.object({}).strict();
export const rpcContract = defineRpcContract({
  snapshot: { input: empty, output: snapshot, tags: () => ["board"] },
  badge: { input: empty, output: badge, tags: () => ["board-badge"] },
  refresh: { input: empty, output: z.object({ revision: z.number() }) },
  project: { input: projectInput, output: projectResult },
  archive: { input: archiveInput, output: archiveResult },
  undoArchive: { input: undoInput, output: undoResult },
  resolve: { input: resolveInput, output: resolveResult },
});
