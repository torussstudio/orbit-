"use strict";

const db = require("../db");
const { createNotification } = require("../utils/pushNotify");
const { recordActivity } = require("../utils/workActivity");

/*
 * Project follow-ups.
 *
 * A follow-up is a reminder to chase something (a client reply, a payment,
 * a call) that belongs to a project and is assigned to one or more members.
 * It is NOT a task: separate tables, no task_id, never returned by the task
 * endpoints and never counted in task numbers.
 *
 * Who can do what (enforced here and in routes/followups.js):
 *   manager  create, edit, reassign, delete, see everything, mark done/reopen
 *   member   see only follow-ups assigned to them, mark those done / reopen
 *            them
 *
 * A follow-up can be given to ANY active member, not only to people who
 * work on the project: whoever has to chase it is often someone else.
 */

const TITLE_MAX = 255;
const NOTE_MAX = 4000;
const OUTCOME_MAX = 2000;
const MAX_ASSIGNEES = 20;
const LIST_LIMIT = 500;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
}

function cleanText(value, max, { required = false, label = "Value" } = {}) {
  const text = typeof value === "string" ? value.trim() : "";

  if (!text) {
    if (required) throw httpError(400, `${label} is required`);
    return null;
  }

  if (text.length > max) {
    throw httpError(400, `${label} must be ${max} characters or fewer`);
  }

  return text;
}

function cleanDate(value) {
  const text = typeof value === "string" ? value.trim().slice(0, 10) : "";

  if (!DATE_RE.test(text)) {
    throw httpError(400, "A valid due date is required");
  }

  const date = new Date(`${text}T00:00:00Z`);

  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw httpError(400, "A valid due date is required");
  }

  return text;
}

function cleanAssigneeIds(value) {
  if (!Array.isArray(value)) {
    throw httpError(400, "Assign at least one member");
  }

  const ids = [...new Set(value.map((id) => String(id).trim()).filter(Boolean))];

  if (ids.length === 0) throw httpError(400, "Assign at least one member");
  if (ids.length > MAX_ASSIGNEES) {
    throw httpError(400, `At most ${MAX_ASSIGNEES} members can be assigned`);
  }

  return ids;
}

// Every id must be an active member (project membership is not required).
async function assertActiveMembers(client, ids) {
  const { rows } = await client.query(
    `SELECT id::text AS id
       FROM members
      WHERE active = true
        AND id::text = ANY($1::text[])`,
    [ids],
  );

  if (rows.length !== ids.length) {
    throw httpError(400, "Assignees must be active members");
  }
}

// ----------------------------------------------------------------------
// Reading
// ----------------------------------------------------------------------

const SELECT_FOLLOWUPS = `
  SELECT
    f.id,
    f.project_id,
    p.name AS project_name,
    p.client_name,
    f.title,
    f.note,
    to_char(f.due_date, 'YYYY-MM-DD') AS due_date,
    f.status,
    f.outcome,
    f.completed_at,
    f.completed_by,
    cb.name AS completed_by_name,
    f.created_by,
    f.created_at,
    COALESCE(
      (
        SELECT json_agg(
          json_build_object('id', m.id, 'name', m.name, 'avatar_url', m.avatar_url)
          ORDER BY m.name
        )
        FROM project_followup_assignees fa
        JOIN members m ON m.id = fa.member_id
        WHERE fa.followup_id = f.id
      ),
      '[]'::json
    ) AS assignees
  FROM project_followups f
  JOIN projects p ON p.id = f.project_id
  LEFT JOIN members cb ON cb.id = f.completed_by
`;

/*
 * Follow-ups the caller may see.
 *
 * filters: projectId, memberId (managers only), status ('pending' | 'done').
 * A member always gets only their own, whatever filters are sent, and only
 * from projects they are still a member of.
 */
async function listFollowups(user, filters = {}) {
  const where = [];
  const params = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };

  if (user.role === "manager") {
    if (filters.memberId) {
      add(
        `EXISTS (SELECT 1 FROM project_followup_assignees x
                  WHERE x.followup_id = f.id AND x.member_id::text = ?::text)`,
        String(filters.memberId),
      );
    }
  } else {
    add(
      `EXISTS (SELECT 1 FROM project_followup_assignees x
                WHERE x.followup_id = f.id AND x.member_id::text = ?::text)`,
      String(user.id),
    );
  }

  if (filters.projectId) add("f.project_id::text = ?::text", String(filters.projectId));

  if (filters.status === "pending" || filters.status === "done") {
    add("f.status = ?", filters.status);
  }

  const { rows } = await db.query(
    `${SELECT_FOLLOWUPS}
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY (f.status = 'done'), f.due_date ASC, f.created_at DESC
      LIMIT ${LIST_LIMIT}`,
    params,
  );

  return rows;
}

async function getFollowup(id) {
  const { rows } = await db.query(`${SELECT_FOLLOWUPS} WHERE f.id::text = $1::text`, [String(id)]);
  return rows[0] || null;
}

// Everyone a follow-up can be assigned to (manager's picker): all active
// members. With a project id, people already on that project come first and
// are flagged (in_project) so the picker can show them at the top.
async function listAssignableMembers(projectId) {
  const { rows } = await db.query(
    `SELECT m.id, m.name, m.avatar_url, m.role,
            ($1::text IS NOT NULL AND EXISTS (
               SELECT 1 FROM project_members pm
                WHERE pm.member_id = m.id AND pm.project_id::text = $1::text
            )) AS in_project
       FROM members m
      WHERE m.active = true
      ORDER BY in_project DESC, m.name`,
    [projectId ? String(projectId) : null],
  );

  return rows;
}

// ----------------------------------------------------------------------
// Notifications (never allowed to fail the request)
// ----------------------------------------------------------------------

function formatDay(day) {
  const date = new Date(`${day}T00:00:00Z`);
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

async function notifyAssigned(followup, memberIds, actorId) {
  const targets = memberIds.filter((id) => String(id) !== String(actorId));

  await Promise.all(
    targets.map((memberId) =>
      createNotification(
        memberId,
        "New follow-up assigned",
        `${followup.title} (${followup.project_name}), due ${formatDay(followup.due_date)}`,
        {
          type: "followup_assigned",
          entityId: followup.id,
          entityType: "followup",
          url: "/followups",
        },
      ).catch(() => null),
    ),
  );
}

async function notifyCompleted(followup, actor) {
  if (!followup.created_by || String(followup.created_by) === String(actor.id)) return;

  await createNotification(
    followup.created_by,
    "Follow-up done",
    `${followup.title} (${followup.project_name}) was marked done`,
    {
      type: "followup_done",
      entityId: followup.id,
      entityType: "followup",
      url: `/projects/${followup.project_id}?tab=followups`,
    },
  ).catch(() => null);
}

// ----------------------------------------------------------------------
// Writing (managers)
// ----------------------------------------------------------------------

async function createFollowup(user, body = {}) {
  const projectId = body.project_id;
  if (!projectId) throw httpError(400, "Project is required");

  const title = cleanText(body.title, TITLE_MAX, { required: true, label: "Title" });
  const note = cleanText(body.note, NOTE_MAX, { label: "Note" });
  const dueDate = cleanDate(body.due_date);
  const assigneeIds = cleanAssigneeIds(body.assignee_ids);

  const client = await db.connect();
  let id;

  try {
    await client.query("BEGIN");

    const project = await client.query("SELECT 1 FROM projects WHERE id = $1", [projectId]);
    if (!project.rows[0]) throw httpError(404, "Project not found");

    await assertActiveMembers(client, assigneeIds);

    const { rows } = await client.query(
      `INSERT INTO project_followups (project_id, title, note, due_date, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [projectId, title, note, dueDate, user.id],
    );
    id = rows[0].id;

    await client.query(
      `INSERT INTO project_followup_assignees (followup_id, member_id)
       SELECT $1, UNNEST($2::text[])::${await memberIdCast(client)}`,
      [id, assigneeIds],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const created = await getFollowup(id);
  notifyAssigned(created, assigneeIds, user.id).catch(() => {});
  return created;
}

async function updateFollowup(user, id, body = {}) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");

  const title = cleanText(body.title ?? existing.title, TITLE_MAX, { required: true, label: "Title" });
  const note = cleanText(body.note === undefined ? existing.note : body.note, NOTE_MAX, { label: "Note" });
  const dueDate = cleanDate(body.due_date ?? existing.due_date);
  const assigneeIds = body.assignee_ids === undefined
    ? existing.assignees.map((a) => String(a.id))
    : cleanAssigneeIds(body.assignee_ids);

  const before = new Set(existing.assignees.map((a) => String(a.id)));
  const added = assigneeIds.filter((memberId) => !before.has(memberId));

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    // Only people being ADDED are checked, so an existing assignee who has
    // since been deactivated does not block an edit.
    if (added.length) await assertActiveMembers(client, added);

    await client.query(
      `UPDATE project_followups
          SET title = $2, note = $3, due_date = $4, updated_at = NOW()
        WHERE id = $1`,
      [existing.id, title, note, dueDate],
    );

    await client.query(
      `DELETE FROM project_followup_assignees
        WHERE followup_id = $1 AND NOT (member_id::text = ANY($2::text[]))`,
      [existing.id, assigneeIds],
    );

    if (added.length) {
      await client.query(
        `INSERT INTO project_followup_assignees (followup_id, member_id)
         SELECT $1, UNNEST($2::text[])::${await memberIdCast(client)}`,
        [existing.id, added],
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const updated = await getFollowup(existing.id);
  if (added.length) notifyAssigned(updated, added, user.id).catch(() => {});
  return updated;
}

async function deleteFollowup(id) {
  const { rowCount } = await db.query("DELETE FROM project_followups WHERE id::text = $1::text", [String(id)]);
  if (!rowCount) throw httpError(404, "Follow-up not found");
}

// ----------------------------------------------------------------------
// Done / reopen (assignee or manager)
// ----------------------------------------------------------------------

async function setDone(user, id, { done = true, outcome } = {}) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");

  if (user.role !== "manager") {
    const assigned = existing.assignees.some((a) => String(a.id) === String(user.id));
    if (!assigned) throw httpError(403, "Forbidden");
  }

  if (done) {
    const text = cleanText(outcome, OUTCOME_MAX, { label: "Outcome" });

    await db.query(
      `UPDATE project_followups
          SET status = 'done', outcome = $2, completed_at = NOW(),
              completed_by = $3, updated_at = NOW()
        WHERE id = $1`,
      [existing.id, text, user.id],
    );
    if (existing.status !== "done") await recordActivity(user.id, "followup");
  } else {
    await db.query(
      `UPDATE project_followups
          SET status = 'pending', completed_at = NULL, completed_by = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [existing.id],
    );
  }

  const updated = await getFollowup(existing.id);
  if (done && existing.status !== "done") notifyCompleted(updated, user).catch(() => {});
  return updated;
}

// members.id is uuid or integer depending on the database; the cast target
// for the UNNEST insert above is read from the live column.
let memberIdCastCache = null;
async function memberIdCast(client) {
  if (memberIdCastCache) return memberIdCastCache;

  const { rows } = await client.query(
    `SELECT udt_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'members' AND column_name = 'id'`,
  );

  memberIdCastCache = rows[0]?.udt_name === "uuid" ? "uuid" : "integer";
  return memberIdCastCache;
}

module.exports = {
  listFollowups,
  getFollowup,
  listAssignableMembers,
  createFollowup,
  updateFollowup,
  deleteFollowup,
  setDone,
};
