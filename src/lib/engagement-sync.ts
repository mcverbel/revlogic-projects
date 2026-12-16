/**
 * Connector tools for keeping an engagement's tasks in step with an outside tracker
 * (list_engagement_tasks, update_engagement_task, create_engagement_task, link_task).
 * Nothing here knows about any particular client, engagement or tracker: revlogic Projects is
 * the system of record and an integration maps its own values onto these.
 * Access: the caller must be on the engagement's People list (engagement_members).
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients, engagementMembers, engagements, phases, taskAssignees, tasks, users } from "@/db/schema";
import { CONTENT_FORMATS, PRIORITIES, TASK_STATUSES } from "@/lib/constants";
import { logActivity } from "@/lib/activity";

export class ToolError extends Error {
  constructor(public code: "not_found" | "forbidden" | "invalid_argument" | "conflict", message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

const STATUS_IDS = TASK_STATUSES.map((s) => s.id) as string[];
const PRIORITY_IDS = PRIORITIES.map((p) => p.id) as string[];
const FORMAT_IDS = CONTENT_FORMATS.map((f) => f.id) as string[];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// ---------- input helpers ----------
type Args = Record<string, unknown>;
const has = (a: Args, k: string) => Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined;
function text(a: Args, k: string, max = 500) {
  const v = a[k];
  if (typeof v !== "string") throw new ToolError("invalid_argument", `${k} must be a string`);
  if (v.length > max) throw new ToolError("invalid_argument", `${k} is longer than ${max} characters`);
  return v;
}
function day(a: Args, k: string): string | null {
  const v = text(a, k, 10).trim();
  if (v === "") return null;
  if (!DAY.test(v) || isNaN(Date.parse(`${v}T00:00:00Z`))) throw new ToolError("invalid_argument", `${k} must be YYYY-MM-DD, or "" to clear`);
  return v;
}
function bool(a: Args, k: string) {
  if (typeof a[k] !== "boolean") throw new ToolError("invalid_argument", `${k} must be true or false`);
  return a[k] as boolean;
}
function oneOf(a: Args, k: string, allowed: string[]) {
  const v = text(a, k, 50);
  if (!allowed.includes(v)) throw new ToolError("invalid_argument", `${k} must be one of: ${allowed.join(", ")}`);
  return v;
}
function time(a: Args, k: string) {
  const v = text(a, k, 40);
  const ms = Date.parse(v);
  if (isNaN(ms)) throw new ToolError("invalid_argument", `${k} must be an ISO 8601 timestamp`);
  return new Date(ms);
}
function taskId(a: Args) {
  const v = a.task_id;
  if (typeof v !== "string" || !UUID.test(v)) throw new ToolError("invalid_argument", "task_id must be a task id");
  return v;
}

// ---------- engagements and people ----------
type Eng = { id: string; name: string };
const label = (c: { name: string }, e: { name: string }) => `${c.name} · ${e.name}`;

async function isMember(userId: string, engagementId: string) {
  const m = await db.select().from(engagementMembers).where(and(eq(engagementMembers.engagementId, engagementId), eq(engagementMembers.userId, userId)));
  return m.length > 0;
}

/** An engagement by id or by (part of) its name, case-insensitive, limited to ones the caller is on. */
export async function resolveEngagement(userId: string, q: unknown): Promise<Eng> {
  if (typeof q !== "string" || !q.trim()) throw new ToolError("invalid_argument", "engagement is required (its id or name)");
  const query = q.trim();
  if (UUID.test(query)) {
    const [r] = await db.select({ e: engagements, c: clients }).from(engagements).innerJoin(clients, eq(clients.id, engagements.clientId)).where(eq(engagements.id, query));
    if (!r) throw new ToolError("not_found", `No engagement with id ${query}`);
    if (!(await isMember(userId, r.e.id))) throw new ToolError("forbidden", "You aren't on this engagement");
    return { id: r.e.id, name: label(r.c, r.e) };
  }
  const rows = await db.select({ e: engagements, c: clients }).from(engagements).innerJoin(clients, eq(clients.id, engagements.clientId)).where(isNull(engagements.archivedAt));
  const n = query.toLowerCase();
  const names = (r: (typeof rows)[number]) => [label(r.c, r.e), r.e.name, r.c.name].map((s) => s.toLowerCase());
  let hits = rows.filter((r) => names(r).includes(n));
  if (!hits.length) hits = rows.filter((r) => names(r).some((s) => s.includes(n)));
  if (!hits.length) throw new ToolError("not_found", `No engagement matches "${query}"`);
  const mine = (await db.select().from(engagementMembers).where(eq(engagementMembers.userId, userId))).map((m) => m.engagementId);
  const allowed = hits.filter((r) => mine.includes(r.e.id));
  if (!allowed.length) throw new ToolError("forbidden", `You aren't on the engagement matching "${query}"`);
  if (allowed.length > 1) throw new ToolError("invalid_argument", `"${query}" matches more than one engagement`, { matches: allowed.map((r) => ({ id: r.e.id, name: label(r.c, r.e) })) });
  return { id: allowed[0]!.e.id, name: label(allowed[0]!.c, allowed[0]!.e) };
}

/** A task the caller may change: it exists and the caller is on its engagement. */
async function loadTask(userId: string, id: string) {
  const t = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!t) throw new ToolError("not_found", `No task with id ${id}`);
  if (!(await isMember(userId, t.engagementId))) throw new ToolError("forbidden", "You aren't on this task's engagement");
  return t;
}

/** Emails → user ids, each of whom must be on the engagement. */
async function membersByEmail(engagementId: string, emails: string[], field: string) {
  const want = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!want.length) return [];
  const rows = await db.select({ u: users }).from(engagementMembers).innerJoin(users, eq(users.id, engagementMembers.userId)).where(eq(engagementMembers.engagementId, engagementId));
  return want.map((email) => {
    const hit = rows.find((r) => r.u.email.toLowerCase() === email);
    if (!hit) throw new ToolError("invalid_argument", `${field}: ${email} isn't on this engagement`);
    return hit.u.id;
  });
}

async function phaseFor(engagementId: string, v: unknown): Promise<string | null> {
  if (typeof v !== "string") throw new ToolError("invalid_argument", "phase must be a phase id or name, or \"\" to clear");
  const q = v.trim();
  if (!q) return null;
  const list = await db.select().from(phases).where(eq(phases.engagementId, engagementId));
  const hit = list.find((p) => p.id === q) ?? list.find((p) => p.name.toLowerCase() === q.toLowerCase());
  if (!hit) throw new ToolError("invalid_argument", `No phase "${q}" in this engagement`, { phases: list.map((p) => ({ id: p.id, name: p.name })) });
  return hit.id;
}

// ---------- output ----------
type TaskRow = typeof tasks.$inferSelect;

async function shape(rows: TaskRow[]) {
  if (!rows.length) return [];
  const ids = rows.map((t) => t.id);
  const [asg, ps] = await Promise.all([
    db.select({ taskId: taskAssignees.taskId, userId: taskAssignees.userId }).from(taskAssignees).where(inArray(taskAssignees.taskId, ids)),
    db.select().from(phases).where(inArray(phases.engagementId, [...new Set(rows.map((t) => t.engagementId))])),
  ]);
  const people = new Set<string>([...asg.map((a) => a.userId), ...rows.map((t) => t.ownerId).filter((x): x is string => !!x)]);
  const us = people.size ? await db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(inArray(users.id, [...people])) : [];
  const person = (id: string | null) => { const u = us.find((x) => x.id === id); return u ? { email: u.email, name: u.name } : null; };
  return rows.map((t) => {
    const p = ps.find((x) => x.id === t.phaseId);
    return {
      task_id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      start_date: t.startDate,
      due_date: t.dueDate,
      phase: p ? { id: p.id, name: p.name } : null,
      parent_task_id: t.parentTaskId,
      is_milestone: t.isMilestone,
      is_content: t.isContent,
      content_format: t.contentFormat,
      waiting_on_client: t.waitingOnClient,
      owner: person(t.ownerId),
      assignees: asg.filter((a) => a.taskId === t.id && a.userId !== t.ownerId).map((a) => person(a.userId)).filter(Boolean),
      external_source: t.externalSource,
      external_id: t.externalId,
      completed_at: t.completedAt?.toISOString() ?? null,
      created_at: t.createdAt.toISOString(),
      updated_at: t.updatedAt.toISOString(),
    };
  });
}
async function one(id: string) {
  const t = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  return (await shape([t!]))[0]!;
}

// Compare at millisecond precision: ISO strings carry milliseconds, the column carries microseconds.
const updatedMs = sql`date_trunc('milliseconds', ${tasks.updatedAt})`;

// ---------- Tool 1 ----------
export async function listEngagementTasks(userId: string, a: Args) {
  const eng = await resolveEngagement(userId, a.engagement);
  const where = [eq(tasks.engagementId, eng.id)];
  if (has(a, "status")) {
    const list = Array.isArray(a.status) ? a.status : [a.status];
    if (!list.length || list.some((s) => typeof s !== "string" || !STATUS_IDS.includes(s))) throw new ToolError("invalid_argument", `status must be one or more of: ${STATUS_IDS.join(", ")}`);
    where.push(inArray(tasks.status, list as TaskRow["status"][]));
  }
  if (has(a, "updated_since")) where.push(sql`${updatedMs} > ${time(a, "updated_since").toISOString()}::timestamptz`);
  if (has(a, "external_source")) where.push(eq(tasks.externalSource, text(a, "external_source", 100)));
  let limit = 200;
  if (has(a, "limit")) {
    if (typeof a.limit !== "number" || !Number.isInteger(a.limit) || a.limit < 1) throw new ToolError("invalid_argument", "limit must be a whole number from 1 to 500");
    limit = Math.min(a.limit, 500);
  }
  if (has(a, "cursor") && a.cursor !== null) {
    let at: string, id: string;
    try { [at, id] = Buffer.from(text(a, "cursor", 200), "base64url").toString().split("|") as [string, string]; } catch { at = ""; id = ""; }
    if (!at || !id || isNaN(Date.parse(at)) || !UUID.test(id)) throw new ToolError("invalid_argument", "cursor isn't valid; pass next_cursor from the previous page");
    where.push(sql`(${updatedMs}, ${tasks.id}) > (${at}::timestamptz, ${id}::uuid)`);
  }
  const rows = await db.select().from(tasks).where(and(...where)).orderBy(asc(updatedMs), asc(tasks.id)).limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    engagement: eng,
    tasks: await shape(page),
    next_cursor: rows.length > limit && last ? Buffer.from(`${last.updatedAt.toISOString()}|${last.id}`).toString("base64url") : null,
  };
}

// ---------- shared by Tools 2 and 3: the editable fields ----------
type Plan = { set: Partial<TaskRow>; ownerId?: string | null; assignees?: string[] };

async function editable(a: Args, engagementId: string, before: TaskRow | null): Promise<Plan> {
  const set: Partial<TaskRow> = {};
  const plan: Plan = { set };
  if (has(a, "title")) { const v = text(a, "title", 300).trim(); if (!v) throw new ToolError("invalid_argument", "title can't be empty"); set.title = v; }
  if (has(a, "status")) { set.status = oneOf(a, "status", STATUS_IDS) as TaskRow["status"]; set.completedAt = set.status === "done" ? (before?.status === "done" ? before.completedAt : new Date()) : null; }
  if (has(a, "priority")) set.priority = oneOf(a, "priority", PRIORITY_IDS) as TaskRow["priority"];
  if (has(a, "start_date")) set.startDate = day(a, "start_date");
  if (has(a, "due_date")) set.dueDate = day(a, "due_date");
  if (has(a, "waiting_on_client")) set.waitingOnClient = bool(a, "waiting_on_client");
  if (has(a, "is_milestone")) set.isMilestone = bool(a, "is_milestone");
  if (has(a, "is_content")) set.isContent = bool(a, "is_content");
  if (set.isMilestone && set.isContent) throw new ToolError("invalid_argument", "A task can be a milestone or content, not both");
  // Same rule as the app: a task is a regular task, a milestone or content, never two at once.
  if (set.isMilestone) { set.isContent = false; set.contentFormat = null; }
  if (set.isContent) set.isMilestone = false;
  if (set.isContent === false) set.contentFormat = null;
  if (has(a, "content_format")) {
    const v = text(a, "content_format", 50).trim();
    if (v && !FORMAT_IDS.includes(v)) throw new ToolError("invalid_argument", `content_format must be one of: ${FORMAT_IDS.join(", ")}, or "" to clear`);
    const content = set.isContent ?? before?.isContent ?? false;
    if (v && !content) throw new ToolError("invalid_argument", "content_format only applies to content tasks (is_content: true)");
    set.contentFormat = v || null;
  }
  // Subtasks always stay in their parent's phase, as in the app.
  if (has(a, "phase") && !before?.parentTaskId) set.phaseId = await phaseFor(engagementId, a.phase);
  if (has(a, "owner")) {
    if (a.owner === null || a.owner === "") plan.ownerId = null;
    else plan.ownerId = (await membersByEmail(engagementId, [text(a, "owner", 200)], "owner"))[0]!;
  }
  if (has(a, "assignees")) {
    if (!Array.isArray(a.assignees) || a.assignees.some((x) => typeof x !== "string")) throw new ToolError("invalid_argument", "assignees must be a list of emails");
    plan.assignees = await membersByEmail(engagementId, a.assignees as string[], "assignees");
  }
  return plan;
}

async function savePeople(taskId: string, ownerId: string | null, plan: Plan) {
  if (plan.assignees === undefined && plan.ownerId === undefined) return;
  const current = (await db.select().from(taskAssignees).where(eq(taskAssignees.taskId, taskId))).map((x) => x.userId);
  const want = (plan.assignees ?? current).filter((id) => id !== ownerId);
  const add = [...new Set(want)].filter((id) => !current.includes(id));
  const drop = current.filter((id) => !want.includes(id));
  if (drop.length) await db.delete(taskAssignees).where(and(eq(taskAssignees.taskId, taskId), inArray(taskAssignees.userId, drop)));
  if (add.length) await db.insert(taskAssignees).values(add.map((userId) => ({ taskId, userId })));
}

// ---------- Tool 2 ----------
export async function updateEngagementTask(userId: string, a: Args) {
  const before = await loadTask(userId, taskId(a));
  const plan = await editable(a, before.engagementId, before);
  const expect = has(a, "if_updated_at") ? time(a, "if_updated_at") : null;
  const set: Partial<TaskRow> = { ...plan.set, updatedAt: new Date() };
  if (plan.ownerId !== undefined) set.ownerId = plan.ownerId;
  const cond = [eq(tasks.id, before.id)];
  if (expect) cond.push(sql`${updatedMs} = ${expect.toISOString()}::timestamptz`);
  const done = await db.update(tasks).set(set).where(and(...cond)).returning({ id: tasks.id });
  if (!done.length) throw new ToolError("conflict", "The task changed since if_updated_at; nothing was changed", { task: await one(before.id) });
  await savePeople(before.id, plan.ownerId !== undefined ? plan.ownerId : before.ownerId, plan);
  // Same follow-on rules as the app: subtasks move with their parent's phase, and marking a parent as Content marks its regular subtasks.
  if (plan.set.phaseId !== undefined && !before.parentTaskId) await db.update(tasks).set({ phaseId: plan.set.phaseId }).where(eq(tasks.parentTaskId, before.id));
  if (plan.set.isContent && !before.isContent && !before.parentTaskId) await db.update(tasks).set({ isContent: true }).where(and(eq(tasks.parentTaskId, before.id), eq(tasks.isMilestone, false)));
  const st = plan.set.status && plan.set.status !== before.status ? TASK_STATUSES.find((s) => s.id === plan.set.status)?.label : null;
  await logActivity({ engagementId: before.engagementId, actorId: userId, entityType: "task", entityId: before.id, action: st ? "status_changed" : "updated", summary: st ? `marked "${before.title}" ${st} through the connector` : `updated "${before.title}" through the connector` });
  return one(before.id);
}

// ---------- Tool 3 ----------
function link(a: Args): { source: string; id: string } | null {
  const s = has(a, "external_source") && a.external_source !== null ? text(a, "external_source", 100).trim() : "";
  const i = has(a, "external_id") && a.external_id !== null ? text(a, "external_id", 300).trim() : "";
  if (!s && !i) return null;
  if (!s || !i) throw new ToolError("invalid_argument", "Give external_source and external_id together");
  return { source: s, id: i };
}
const linkedTask = (engagementId: string, l: { source: string; id: string }) =>
  db.query.tasks.findFirst({ where: and(eq(tasks.engagementId, engagementId), eq(tasks.externalSource, l.source), eq(tasks.externalId, l.id)) });
const isUniqueViolation = (err: unknown) => (err as { code?: string; cause?: { code?: string } })?.code === "23505" || (err as { cause?: { code?: string } })?.cause?.code === "23505";

export async function createEngagementTask(userId: string, a: Args) {
  const eng = await resolveEngagement(userId, a.engagement);
  if (!has(a, "title")) throw new ToolError("invalid_argument", "title is required");
  const l = link(a);
  if (l) {
    const existing = await linkedTask(eng.id, l);
    if (existing) return { ...(await one(existing.id)), created: false };
  }
  let parent: TaskRow | null = null;
  if (has(a, "parent_task_id") && a.parent_task_id !== null && a.parent_task_id !== "") {
    const pid = a.parent_task_id;
    if (typeof pid !== "string" || !UUID.test(pid)) throw new ToolError("invalid_argument", "parent_task_id must be a task id");
    parent = (await db.query.tasks.findFirst({ where: eq(tasks.id, pid) })) ?? null;
    if (!parent || parent.engagementId !== eng.id) throw new ToolError("invalid_argument", "parent_task_id must be a task in the same engagement");
    if (parent.parentTaskId) throw new ToolError("invalid_argument", "Subtasks go one level deep: parent_task_id must be a top-level task");
  }
  const plan = await editable(a, eng.id, null);
  const ownerId = plan.ownerId !== undefined ? plan.ownerId : userId;
  const values = {
    ...plan.set,
    engagementId: eng.id, title: plan.set.title!, ownerId, createdBy: userId,
    status: plan.set.status ?? "not_started",
    phaseId: parent ? parent.phaseId : (plan.set.phaseId ?? null),
    parentTaskId: parent?.id ?? null,
    ...(parent?.isContent && !plan.set.isMilestone ? { isContent: true } : {}),
    externalSource: l?.source ?? null, externalId: l?.id ?? null,
  } as typeof tasks.$inferInsert;
  let t: TaskRow;
  try {
    [t] = (await db.insert(tasks).values(values).returning()) as [TaskRow];
  } catch (err) {
    // Another call created the same link a moment ago: hand back that task.
    if (l && isUniqueViolation(err)) { const existing = await linkedTask(eng.id, l); if (existing) return { ...(await one(existing.id)), created: false }; }
    throw err;
  }
  await savePeople(t.id, ownerId, plan);
  await logActivity({ engagementId: eng.id, actorId: userId, entityType: "task", entityId: t.id, action: "created", summary: `added task "${t.title}" through the connector` });
  return { ...(await one(t.id)), created: true };
}

// ---------- Tool 4 ----------
export async function linkTask(userId: string, a: Args) {
  const t = await loadTask(userId, taskId(a));
  if (!has(a, "external_source") || !has(a, "external_id")) throw new ToolError("invalid_argument", "external_source and external_id are required (null for both clears the link)");
  const l = link(a);
  if (l) {
    const other = await linkedTask(t.engagementId, l);
    if (other && other.id !== t.id) throw new ToolError("conflict", `Task ${other.id} in this engagement already has that link`, { task_id: other.id });
  }
  try {
    await db.update(tasks).set({ externalSource: l?.source ?? null, externalId: l?.id ?? null, updatedAt: new Date() }).where(eq(tasks.id, t.id));
  } catch (err) {
    if (l && isUniqueViolation(err)) { const other = await linkedTask(t.engagementId, l); throw new ToolError("conflict", "Another task in this engagement already has that link", { task_id: other?.id }); }
    throw err;
  }
  return one(t.id);
}

// ---------- definitions for tools/list ----------
const PERSON_NOTE = "Email of someone on the engagement";
const EDITABLE = {
  title: { type: "string" },
  status: { type: "string", enum: STATUS_IDS },
  priority: { type: "string", enum: PRIORITY_IDS },
  start_date: { type: "string", description: "YYYY-MM-DD, or \"\" to clear" },
  due_date: { type: "string", description: "YYYY-MM-DD, or \"\" to clear" },
  phase: { type: "string", description: "Phase id or name in this engagement, or \"\" for no phase. Subtasks always follow their parent's phase." },
  is_milestone: { type: "boolean" },
  is_content: { type: "boolean" },
  content_format: { type: "string", enum: ["", ...FORMAT_IDS], description: "Only for content tasks" },
  waiting_on_client: { type: "boolean" },
  owner: { type: "string", description: PERSON_NOTE },
  assignees: { type: "array", items: { type: "string" }, description: "Emails of people on the engagement besides the owner. Replaces the current list." },
};

export const SYNC_TOOLS = [
  {
    name: "list_engagement_tasks",
    description: "List every task in one engagement (any owner, any status), with IDs, owners, dates, external links and last-changed times. Use updated_since to fetch only what changed.",
    inputSchema: {
      type: "object", required: ["engagement"], properties: {
        engagement: { type: "string", description: "Engagement id or name (a unique part of the name works)" },
        status: { oneOf: [{ type: "string", enum: STATUS_IDS }, { type: "array", items: { type: "string", enum: STATUS_IDS } }] },
        updated_since: { type: "string", description: "ISO 8601 time; only tasks changed after it" },
        external_source: { type: "string", description: "Only tasks linked to this outside tracker" },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
        cursor: { type: "string", description: "next_cursor from the previous page" },
      },
    },
  },
  {
    name: "update_engagement_task",
    description: "Update any task in an engagement you belong to: title, status, dates or owner. Pass if_updated_at to avoid overwriting someone else's newer change.",
    inputSchema: { type: "object", required: ["task_id"], properties: { task_id: { type: "string" }, ...EDITABLE, if_updated_at: { type: "string", description: "The task's updated_at as you last saw it; if it has changed since, nothing is changed and you get conflict" } } },
  },
  {
    name: "create_engagement_task",
    description: "Add a task to an engagement you belong to, with any of its fields and an optional link to an outside tracker. If a task in that engagement already has the same external_source and external_id, returns it with created: false instead of adding another.",
    inputSchema: {
      type: "object", required: ["engagement", "title"], properties: {
        engagement: { type: "string", description: "Engagement id or name" }, ...EDITABLE,
        owner: { type: "string", description: `${PERSON_NOTE}. Defaults to you.` },
        parent_task_id: { type: "string", description: "Make it a subtask of this top-level task" },
        external_source: { type: "string" }, external_id: { type: "string" },
      },
    },
  },
  {
    name: "link_task",
    description: "Link an existing task to its ID in an outside tracker, or clear the link.",
    inputSchema: { type: "object", required: ["task_id", "external_source", "external_id"], properties: { task_id: { type: "string" }, external_source: { type: ["string", "null"], description: "null clears the link" }, external_id: { type: ["string", "null"], description: "null clears the link" } } },
  },
];
