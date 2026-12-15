"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { tasks, taskAssignees, taskLinks, userTaskPrefs, comments, phases, engagements, users } from "@/db/schema";
import { requireUser } from "@/lib/session";
import { logActivity } from "@/lib/activity";
import { postToChannel } from "@/lib/slack";
import { notifyTask } from "@/lib/notify";
import { CONTENT_FORMATS, TASK_STATUSES } from "@/lib/constants";
import { appUrl } from "@/lib/app-url";
import { fmtDate } from "@/lib/format";
import { findMentions } from "@/lib/mentions";

type TaskPatch = Partial<{
  title: string; description: string | null; notes: string | null; ownerId: string | null; status: typeof tasks.$inferInsert.status;
  priority: typeof tasks.$inferInsert.priority; startDate: string | null; dueDate: string | null; isMilestone: boolean; phaseId: string | null; waitingOnClient: boolean;
  isContent: boolean; contentFormat: string | null;
}>;

const validFormat = (f: string | null | undefined) => (f && CONTENT_FORMATS.some((x) => x.id === f) ? f : null);

async function taskWithEngagement(taskId: string) {
  const t = await db.query.tasks.findFirst({ where: eq(tasks.id, taskId) });
  if (!t) throw new Error("Task not found");
  const e = await db.query.engagements.findFirst({ where: eq(engagements.id, t.engagementId) });
  return { t, e: e! };
}
const who = (me: { id: string; name: string }, uid: string, verb: string) => (uid === me.id ? `You ${verb} yourself` : `${me.name} ${verb} you`);
const link = (slug: string, taskId: string) => `<${appUrl()}/e/${slug}/plan?task=${taskId}|Open task>`;

export async function createTask(engagementId: string, input: {
  title: string; phaseId?: string | null; ownerId?: string | null; dueDate?: string | null; startDate?: string | null; isMilestone?: boolean;
  assigneeIds?: string[]; status?: (typeof tasks.$inferInsert)["status"]; priority?: (typeof tasks.$inferInsert)["priority"];
  notes?: string | null; waitingOnClient?: boolean; parentTaskId?: string | null; isContent?: boolean; contentFormat?: string | null;
}) {
  const me = await requireUser();
  if (!input.title.trim()) return;
  // Subtasks: one level, inside the same engagement and phase as their parent. A content parent makes content subtasks.
  const parent = input.parentTaskId ? await db.query.tasks.findFirst({ where: eq(tasks.id, input.parentTaskId) }) : null;
  if (input.parentTaskId && (!parent || parent.engagementId !== engagementId)) throw new Error("Parent task not found");
  if (parent?.parentTaskId) throw new Error("Subtasks can't have their own subtasks.");
  const isContent = !!(input.isContent ?? parent?.isContent) && !input.isMilestone;
  const [t] = await db.insert(tasks).values({
    engagementId, title: input.title.trim(), phaseId: parent ? parent.phaseId : input.phaseId || null,
    parentTaskId: parent?.id ?? null, isContent, contentFormat: isContent ? validFormat(input.contentFormat) : null, ownerId: input.ownerId || null,
    dueDate: input.dueDate || null, startDate: input.startDate || input.dueDate || null, isMilestone: !!input.isMilestone,
    status: input.status ?? "not_started", priority: input.priority ?? "medium", notes: input.notes || null,
    waitingOnClient: !!input.waitingOnClient, completedAt: input.status === "done" ? new Date() : null, createdBy: me.id,
  }).returning();
  const assignees = [...new Set(input.assigneeIds ?? [])].filter((id) => id !== t!.ownerId);
  if (assignees.length) await db.insert(taskAssignees).values(assignees.map((userId) => ({ taskId: t!.id, userId })));
  await logActivity({ engagementId, actorId: me.id, entityType: "task", entityId: t!.id, action: "created", summary: parent ? `added subtask "${t!.title}" to "${parent.title}"` : `added task "${t!.title}"` });
  if (t!.ownerId) {
    const e = await db.query.engagements.findFirst({ where: eq(engagements.id, engagementId) });
    await notifyTask({ to: t!.ownerId, by: me, kind: "owner", taskId: t!.id, title: t!.title, dueDate: t!.dueDate, engagementId });
  }
  if (assignees.length) {
    const e = await db.query.engagements.findFirst({ where: eq(engagements.id, engagementId) });
    for (const uid of assignees) await notifyTask({ to: uid, by: me, kind: "assignee", taskId: t!.id, title: t!.title, dueDate: t!.dueDate, engagementId });
  }
  revalidatePath("/", "layout");
  return t!.id;
}

export async function updateTask(taskId: string, patch: TaskPatch) {
  const me = await requireUser();
  const { t: before, e } = await taskWithEngagement(taskId);
  const set: Record<string, unknown> = { ...patch, updatedAt: new Date() };
  if (patch.status) set.completedAt = patch.status === "done" ? new Date() : null;
  // A task is a regular task, a milestone or content, never two at once.
  if (patch.isMilestone) { set.isContent = false; set.contentFormat = null; }
  if (patch.isContent) set.isMilestone = false;
  if (patch.isContent === false) set.contentFormat = null;
  if (patch.contentFormat !== undefined) set.contentFormat = validFormat(patch.contentFormat);
  // Subtasks stay in their parent's phase.
  if (before.parentTaskId) delete set.phaseId;
  await db.update(tasks).set(set).where(eq(tasks.id, taskId));
  if (patch.phaseId !== undefined && !before.parentTaskId) await db.update(tasks).set({ phaseId: patch.phaseId }).where(eq(tasks.parentTaskId, taskId));
  // Marking a parent as Content marks its regular subtasks as Content too (milestones stay milestones).
  if (patch.isContent && !before.isContent && !before.parentTaskId) {
    await db.update(tasks).set({ isContent: true }).where(and(eq(tasks.parentTaskId, taskId), eq(tasks.isMilestone, false)));
  }

  if (patch.status && patch.status !== before.status) {
    const label = TASK_STATUSES.find((s) => s.id === patch.status)?.label;
    await logActivity({ engagementId: e.id, actorId: me.id, entityType: "task", entityId: taskId, action: "status_changed", summary: `marked "${before.title}" ${label}` });
    if (patch.status === "done" && before.isMilestone) await postToChannel(e.slackInternalChannelId, `:white_check_mark: Milestone done on ${e.name}: *${before.title}*`);
  } else if (patch.ownerId && patch.ownerId !== before.ownerId) {
    await logActivity({ engagementId: e.id, actorId: me.id, entityType: "task", entityId: taskId, action: "assigned", summary: `changed the owner of "${before.title}"` });
    await notifyTask({ to: patch.ownerId, by: me, kind: "owner", taskId, title: before.title, dueDate: before.dueDate, engagementId: e.id });
  } else if (patch.dueDate !== undefined || patch.startDate !== undefined) {
    await logActivity({ engagementId: e.id, actorId: me.id, entityType: "task", entityId: taskId, action: "rescheduled", summary: `rescheduled "${before.title}"` });
  }
  revalidatePath("/", "layout");
}

export async function setAssignees(taskId: string, userIds: string[]) {
  const me = await requireUser();
  const { t, e } = await taskWithEngagement(taskId);
  const current = (await db.select().from(taskAssignees).where(eq(taskAssignees.taskId, taskId))).map((a) => a.userId);
  await db.delete(taskAssignees).where(eq(taskAssignees.taskId, taskId));
  if (userIds.length) await db.insert(taskAssignees).values(userIds.map((userId) => ({ taskId, userId })));
  for (const uid of userIds.filter((u) => !current.includes(u))) {
    await notifyTask({ to: uid, by: me, kind: "assignee", taskId, title: t.title, dueDate: t.dueDate, engagementId: e.id });
  }
  revalidatePath("/", "layout");
}

export async function setMyPriority(taskId: string, myPriority: string) {
  const me = await requireUser();
  await db.insert(userTaskPrefs).values({ userId: me.id, taskId, myPriority: myPriority || null })
    .onConflictDoUpdate({ target: [userTaskPrefs.userId, userTaskPrefs.taskId], set: { myPriority: myPriority || null } });
  revalidatePath("/", "layout");
}

export async function addTaskLink(taskId: string, label: string, url: string) {
  const me = await requireUser();
  if (!url.trim()) return;
  await db.insert(taskLinks).values({ taskId, label: label.trim() || url.trim(), url: url.trim(), createdBy: me.id });
  revalidatePath("/", "layout");
}

export async function removeTaskLink(linkId: string) {
  await requireUser();
  await db.delete(taskLinks).where(eq(taskLinks.id, linkId));
  revalidatePath("/", "layout");
}

export async function addComment(taskId: string, body: string, mentionIds: string[] = []) {
  const me = await requireUser();
  if (!body.trim()) return;
  const { t, e } = await taskWithEngagement(taskId);
  const mentioned = await findMentions(body, mentionIds);
  await db.insert(comments).values({ engagementId: e.id, taskId, authorId: me.id, body: body.trim(), mentions: mentioned.map((m) => m.id) });
  await logActivity({ engagementId: e.id, actorId: me.id, entityType: "task", entityId: taskId, action: "commented", summary: `commented on "${t.title}"` });
  for (const m of mentioned) {
    await notifyTask({ to: m.id, by: me, kind: "mention", taskId, title: t.title, dueDate: t.dueDate, engagementId: e.id, comment: body.trim() });
  }
  revalidatePath("/", "layout");
}

/** Edit your own comment. People newly @tagged get a Slack DM; people already tagged don't get another. */
export async function updateComment(commentId: string, body: string, mentionIds: string[] = []) {
  const me = await requireUser();
  if (!body.trim()) return;
  const c = await db.query.comments.findFirst({ where: eq(comments.id, commentId) });
  if (!c || (c.authorId !== me.id && me.role !== "admin")) throw new Error("You can only edit your own comments.");
  const mentioned = await findMentions(body, mentionIds);
  await db.update(comments).set({ body: body.trim(), mentions: mentioned.map((m) => m.id) }).where(eq(comments.id, commentId));
  if (c.taskId) {
    const { t, e } = await taskWithEngagement(c.taskId);
    for (const m of mentioned.filter((m) => !c.mentions.includes(m.id))) {
      await notifyTask({ to: m.id, by: me, kind: "mention", taskId: t.id, title: t.title, dueDate: t.dueDate, engagementId: e.id, comment: body.trim() });
    }
  }
  revalidatePath("/", "layout");
}

/** Delete your own comment (admins can delete any). */
export async function deleteComment(commentId: string) {
  const me = await requireUser();
  const c = await db.query.comments.findFirst({ where: eq(comments.id, commentId) });
  if (!c) return;
  if (c.authorId !== me.id && me.role !== "admin") throw new Error("You can only delete your own comments.");
  await db.delete(comments).where(eq(comments.id, commentId));
  revalidatePath("/", "layout");
}

export async function deleteTask(taskId: string) {
  const me = await requireUser();
  const { t, e } = await taskWithEngagement(taskId);
  const subs = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.parentTaskId, taskId));
  await db.delete(tasks).where(eq(tasks.id, taskId)); // its subtasks go with it (on delete cascade)
  await logActivity({ engagementId: e.id, actorId: me.id, entityType: "task", entityId: null, action: "deleted", summary: `deleted ${t.parentTaskId ? "subtask" : "task"} "${t.title}"${subs.length ? ` and its ${subs.length} subtask${subs.length === 1 ? "" : "s"}` : ""}` });
  revalidatePath("/", "layout");
}

export async function createPhase(engagementId: string, name: string) {
  await requireUser();
  if (!name.trim()) return;
  const existing = await db.select().from(phases).where(eq(phases.engagementId, engagementId));
  await db.insert(phases).values({ engagementId, name: name.trim(), sortOrder: existing.length });
  revalidatePath("/", "layout");
}

export async function renamePhase(phaseId: string, name: string) {
  await requireUser();
  await db.update(phases).set({ name }).where(eq(phases.id, phaseId));
  revalidatePath("/", "layout");
}

export async function reorderTasks(ids: string[]) {
  await requireUser();
  await Promise.all(ids.map((id, i) => db.update(tasks).set({ sortOrder: i }).where(eq(tasks.id, id))));
  revalidatePath("/", "layout");
}

export async function bulkTaskStatus(ids: string[], status: typeof tasks.$inferInsert.status) {
  await requireUser();
  if (!ids.length) return;
  await db.update(tasks).set({ status, updatedAt: new Date() }).where(and(inArray(tasks.id, ids)));
  revalidatePath("/", "layout");
}

/** Owner and assignees in one save (the task list's people dropdown). New people get the usual Slack DM. */
export async function setTaskPeople(taskId: string, ownerId: string | null, assigneeIds: string[]) {
  const me = await requireUser();
  const { t: before, e } = await taskWithEngagement(taskId);
  const others = [...new Set(assigneeIds)].filter((id) => id !== ownerId);
  if (ownerId !== before.ownerId) {
    await db.update(tasks).set({ ownerId, updatedAt: new Date() }).where(eq(tasks.id, taskId));
    if (ownerId) {
      await logActivity({ engagementId: e.id, actorId: me.id, entityType: "task", entityId: taskId, action: "assigned", summary: `changed the owner of "${before.title}"` });
      await notifyTask({ to: ownerId, by: me, kind: "owner", taskId, title: before.title, dueDate: before.dueDate, engagementId: e.id });
    }
  }
  const current = (await db.select().from(taskAssignees).where(eq(taskAssignees.taskId, taskId))).map((a) => a.userId);
  await db.delete(taskAssignees).where(eq(taskAssignees.taskId, taskId));
  if (others.length) await db.insert(taskAssignees).values(others.map((userId) => ({ taskId, userId })));
  for (const uid of others.filter((u) => !current.includes(u) && u !== before.ownerId)) {
    await notifyTask({ to: uid, by: me, kind: "assignee", taskId, title: before.title, dueDate: before.dueDate, engagementId: e.id });
  }
  revalidatePath("/", "layout");
}
