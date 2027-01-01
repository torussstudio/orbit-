"use strict";

const db = require("../db");
const { createNotification, sendToMany } = require("../utils/pushNotify");
const { recordActivity } = require("../utils/workActivity");
const liveEvents = require("./liveEvents");
const followupService = require("./followupService");

const { httpError, cleanText, cleanDate, cleanRepeat, cleanEndDate, assertEndDate, onWeekday, TITLE_MAX, NOTE_MAX } = followupService.fields;

/*
 * Follow-up requests: a member asks for a follow-up, a manager approves it
 * (which creates the follow-up, with any changes the manager made) or
 * declines it with an optional reason.
 *
 * Kept in their own table, so an unapproved request never shows up in
 * follow-up lists, reminders or Orbit AI.
 */

const ADMIN_NOTE_MAX = 1000;
const LIST_LIMIT = 300;

const SELECT_REQUESTS = `
  SELECT r.id, r.project_id, p.name AS project_name, p.client_name,
         r.title, r.note, to_char(r.due_date, 'YYYY-MM-DD') AS due_date,
         r.frequency_days, r.weekdays,
         to_char(r.end_date, 'YYYY-MM-DD') AS end_date, r.status, r.admin_note, r.followup_id,
         r.created_at, r.handled_at,
         r.requested_by, m.name AS requested_by_name, m.avatar_url AS requested_by_avatar,
         m.active AS requested_by_active, h.name AS handled_by_name
    FROM project_followup_requests r
    JOIN projects p ON p.id = r.project_id
    JOIN members m ON m.id = r.requested_by
    LEFT JOIN members h ON h.id = r.handled_by
`;

async function getRequest(id) {
  const { rows } = await db.query(`${SELECT_REQUESTS} WHERE r.id::text = $1::text`, [String(id)]);
  return rows[0] || null;
}

// Projects the caller can ask a follow-up for. Members: the ones they are on
// or have a task in (same rule as the time log), never the whole list.
async function listRequestProjects(user) {
  const { rows } = await db.query(
    `SELECT p.id, p.name
       FROM projects p
      WHERE p.status IS DISTINCT FROM 'archived'
        AND p.trashed_at IS NULL
        AND ($2::boolean
             OR EXISTS (SELECT 1 FROM project_members pm
                         WHERE pm.project_id = p.id AND pm.member_id::text = $1::text)
             OR EXISTS (SELECT 1 FROM tasks t
                          JOIN task_assignees ta ON ta.task_id = t.id
                         WHERE t.project_id = p.id AND ta.member_id::text = $1::text))
      ORDER BY p.name`,
    [String(user.id), user.role === "manager"],
  );
  return rows;
}

// Managers: everyone's. Members: their own. Pending ones always; handled
// ones for 30 days.
async function listRequests(user, { projectId } = {}) {
  const { rows } = await db.query(
    `${SELECT_REQUESTS}
      WHERE ($1::text IS NULL OR r.requested_by::text = $1::text)
        AND ($2::text IS NULL OR r.project_id::text = $2::text)
        AND (r.status = 'pending' OR r.handled_at >= NOW() - INTERVAL '30 days')
      ORDER BY (r.status <> 'pending'), COALESCE(r.handled_at, r.created_at) DESC
      LIMIT ${LIST_LIMIT}`,
    [user.role === "manager" ? null : String(user.id), projectId ? String(projectId) : null],
  );
  return rows;
}

async function createRequest(user, body = {}) {
  if (!body.project_id) throw httpError(400, "Project is required");

  const title = cleanText(body.title, TITLE_MAX, { required: true, label: "Title" });
  const note = cleanText(body.note, NOTE_MAX, { label: "Note" });
  const dueDate = cleanDate(body.due_date);
  const repeat = cleanRepeat(body);
  const endDate = repeat ? cleanEndDate(body.end_date) : null;
  assertEndDate(endDate, repeat?.weekdays ? onWeekday(dueDate, repeat.weekdays) : dueDate);

  const projects = await listRequestProjects(user);
  const project = projects.find((p) => String(p.id) === String(body.project_id));
  if (!project) throw httpError(403, "Choose one of your projects");

  const { rows } = await db.query(
    `INSERT INTO project_followup_requests
       (project_id, title, note, due_date, frequency_days, weekdays, requested_by, end_date)
     VALUES ($1, $2, $3, $4, $5, $6::int[], $7, $8)
     RETURNING id`,
    [project.id, title, note, dueDate, repeat?.frequency ?? null, repeat?.weekdays ?? null, user.id, endDate],
  );

  await recordActivity(user.id, "request");

  const request = await getRequest(rows[0].id);
  liveEvents.followupChanged([user.id]);
  notifyManagers(request).catch((err) => {
    console.error("[followup-request] notifying managers failed:", err?.message);
  });
  return request;
}

// Marks a pending request as handled. Guarded, so two managers can't both
// handle it. `runner` is the pool or a transaction client.
async function claim(runner, id, user, { status, note = null, followupId = null }) {
  const { rows } = await runner.query(
    `UPDATE project_followup_requests
        SET status = $2, handled_by = $3, handled_at = NOW(), admin_note = $4, followup_id = $5
      WHERE id = $1 AND status = 'pending'
      RETURNING id`,
    [id, status, user.id, note, followupId],
  );
  if (!rows[0]) throw httpError(409, "This request was already handled.");
}

async function getPending(id) {
  const request = await getRequest(id);
  if (!request) throw httpError(404, "This request no longer exists.");
  if (request.status !== "pending") throw httpError(409, `This request was already ${request.status}.`);
  return request;
}

// body: the follow-up as the manager wants it (same fields as creating one).
async function approveRequest(user, id, body = {}) {
  const request = await getPending(id);

  await followupService.createFollowup(user, body, {
    skipNotify: request.requested_by, // gets "request approved" instead
    withCreate: (client, followupId) =>
      claim(client, request.id, user, { status: "approved", followupId }),
  });

  return afterHandled(request.id, user);
}

async function declineRequest(user, id, note) {
  const reason = cleanText(note, ADMIN_NOTE_MAX, { label: "Reason" });
  const request = await getPending(id);
  await claim(db, request.id, user, { status: "declined", note: reason });
  return afterHandled(request.id, user);
}

// The person who asked withdraws a pending request.
async function cancelRequest(user, id) {
  const { rowCount } = await db.query(
    `DELETE FROM project_followup_requests
      WHERE id::text = $1::text AND requested_by::text = $2::text AND status = 'pending'`,
    [String(id), String(user.id)],
  );
  if (rowCount) {
    liveEvents.followupChanged([user.id]);
    return;
  }

  const request = await getRequest(id);
  if (!request || String(request.requested_by) !== String(user.id)) {
    throw httpError(404, "This request no longer exists.");
  }
  throw httpError(409, `This request was already ${request.status}.`);
}

// ----------------------------------------------------------------------
// Notifications (never allowed to fail the request)
// ----------------------------------------------------------------------

async function notifyManagers(request) {
  const { rows } = await db.query(
    "SELECT id FROM members WHERE role = 'manager' AND active = true AND id <> $1",
    [request.requested_by],
  );

  await sendToMany(
    rows.map((m) => m.id),
    "New follow-up request",
    `${request.requested_by_name} requested "${request.title}" (${request.project_name})`,
    {
      type: "followup_request",
      entityId: request.id,
      entityType: "followup_request",
      url: "/followups?tab=requests",
      eventKey: `followup_request:${request.id}`,
    },
  );
}

async function afterHandled(id, user) {
  const request = await getRequest(id);
  liveEvents.followupChanged(request ? [request.requested_by] : []);

  if (request && String(request.requested_by) !== String(user.id)) {
    const approved = request.status === "approved";
    const reason = request.admin_note ? `. Reason: ${request.admin_note.slice(0, 200)}` : "";

    createNotification(
      request.requested_by,
      approved ? "Follow-up request approved" : "Follow-up request declined",
      `${request.title} (${request.project_name})${reason}`,
      {
        type: "followup_request_update",
        entityId: request.id,
        entityType: "followup_request",
        url: "/followups?tab=requests",
        eventKey: `followup_request_update:${request.id}`,
      },
    ).catch(() => null);
  }

  return request;
}

module.exports = {
  listRequestProjects,
  listRequests,
  createRequest,
  approveRequest,
  declineRequest,
  cancelRequest,
};
