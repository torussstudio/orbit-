const db = require("../db");
const { LEAF_TASK } = require("../utils/taskScope");
const liveEvents = require("./liveEvents");

/*
 * Time Log
 *
 * Source: time_entries (see db/index.js). Members add entries from their
 * own "Time Log" page: project, optional cluster, task (or a typed
 * Miscellaneous task), work date and time. A task can be logged any number
 * of times. Miscellaneous entries live only here and never create a task.
 *
 * Managers see every entry on the admin Time Log page, filtered by work
 * date (IST calendar days, stored as a DATE), and can edit or delete them.
 * Members can see their own entries from the last 30 days and change/delete
 * them for one hour. Older entries remain available to managers.
 */

const IST = "Asia/Kolkata";
const MAX_MINUTES = 24 * 60; // one entry is at most one full day
const MAX_TITLE = 500;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Today as YYYY-MM-DD in IST.
function istToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: IST,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function readWorkDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw httpError(400, "Select the date you worked on this.");
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw httpError(400, "Select a valid date.");
  }
  if (value > istToday()) {
    throw httpError(400, "The date can't be in the future.");
  }
  return value;
}

function readMinutes(value) {
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes <= 0) {
    throw httpError(400, "Enter the time taken (at least 1 minute).");
  }
  if (minutes > MAX_MINUTES) {
    throw httpError(400, "One entry can't be more than 24 hours.");
  }
  return minutes;
}

function readTitle(value) {
  const title = String(value ?? "").trim();
  if (!title) throw httpError(400, "Enter the task name.");
  if (title.length > MAX_TITLE) throw httpError(400, "The task name is too long.");
  return title;
}

const sameId = (a, b) => a !== null && a !== undefined && String(a) === String(b);

/* ------------------------------------------------------------------ */
/* Member: form options                                                */
/* ------------------------------------------------------------------ */

/*
 * Projects the member can log time on: projects they are a member of, plus
 * projects where they have an assigned task (stand-alone tasks can be given
 * to anyone). Archived and trashed projects are left out.
 *
 * Tasks: tasks and sub tasks assigned to the member that are not Done or In Review.
 * Once a task is submitted for review it no longer accepts additional time.
 *
 * Clusters: only clusters that hold at least one of those tasks. A sub task
 * belongs to its own cluster, or its main task's cluster.
 */
async function getMemberOptions(memberId) {
  const { rows: tasks } = await db.query(
    `
      SELECT
        t.id,
        t.title,
        t.stage,
        t.project_id,
        t.parent_task_id,
        pt.title AS parent_title,
        coalesce(t.cluster_id, pt.cluster_id) AS cluster_id
      FROM tasks t
      JOIN task_assignees ta ON ta.task_id = t.id AND ta.member_id::text = $1
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN tasks pt ON pt.id = t.parent_task_id
      WHERE lower(trim(coalesce(t.stage, ''))) NOT IN ('done', 'in review')
        AND ${LEAF_TASK}
        AND p.status <> 'archived'
        AND p.trashed_at IS NULL
      ORDER BY coalesce(pt.title, t.title), t.parent_task_id NULLS FIRST, t.title
    `,
    [String(memberId)],
  );

  const { rows: projects } = await db.query(
    `
      SELECT p.id, p.name, p.client_name
      FROM projects p
      WHERE p.status <> 'archived'
        AND p.trashed_at IS NULL
        AND (
          EXISTS (
            SELECT 1 FROM project_members pm
            WHERE pm.project_id = p.id AND pm.member_id::text = $1
          )
          OR EXISTS (
            SELECT 1 FROM tasks t
            JOIN task_assignees ta ON ta.task_id = t.id
            WHERE t.project_id = p.id AND ta.member_id::text = $1
          )
        )
      ORDER BY lower(p.name)
    `,
    [String(memberId)],
  );

  const clusterIds = [...new Set(tasks.map((t) => t.cluster_id).filter((id) => id != null).map(String))];
  const { rows: clusters } = clusterIds.length
    ? await db.query(
        `SELECT id, name, project_id FROM clusters WHERE id::text = ANY($1::text[]) ORDER BY lower(name)`,
        [clusterIds],
      )
    : { rows: [] };

  return { projects, clusters, tasks, today: istToday() };
}

/* ------------------------------------------------------------------ */
/* Member: add an entry                                                */
/* ------------------------------------------------------------------ */

// Logging time on a task that is still in Todo means work has started, so
// it moves to In Progress (and its parent task too, if it has one). Any
// other stage is left alone. Runs after the entry is saved; a failure here
// must never lose the time entry.
async function startTaskIfTodo(taskId, memberId) {
  try {
    const { rows } = await db.query(
      `UPDATE tasks
          SET stage = 'In Progress', updated_at = NOW()
        WHERE id = $1 AND lower(trim(coalesce(stage, ''))) = 'todo'
        RETURNING id, project_id, parent_task_id, stage`,
      [taskId],
    );
    const task = rows[0];
    if (!task) return;

    const logStage = (id) =>
      db.query(
        `INSERT INTO task_activity(task_id, actor_id, action, meta) VALUES($1,$2,$3,$4)`,
        [id, memberId, "Stage changed", JSON.stringify({ from: "Todo", to: "In Progress" })],
      );
    await logStage(task.id);
    liveEvents.taskChanged("task.updated", {
      id: task.id,
      project_id: task.project_id,
      parent_task_id: task.parent_task_id,
    });

    if (task.parent_task_id) {
      const { rows: parents } = await db.query(
        `UPDATE tasks
            SET stage = 'In Progress', updated_at = NOW()
          WHERE id = $1 AND lower(trim(coalesce(stage, ''))) = 'todo'
          RETURNING id, project_id, parent_task_id`,
        [task.parent_task_id],
      );
      if (parents[0]) {
        await logStage(parents[0].id);
        liveEvents.taskChanged("task.updated", {
          id: parents[0].id,
          project_id: parents[0].project_id,
          parent_task_id: parents[0].parent_task_id,
        });
      }
    }
  } catch (err) {
    console.error("Could not move task to In Progress after time log:", err);
  }
}

async function createEntry(memberId, body = {}) {
  const isMisc = body.is_misc === true || body.is_misc === "true";
  const workDate = readWorkDate(body.work_date);
  const minutes = readMinutes(body.minutes);

  if (body.project_id === undefined || body.project_id === null || body.project_id === "") {
    throw httpError(400, "Select a project.");
  }

  // Same rules as the form options: never trust ids from the client.
  const options = await getMemberOptions(memberId);
  const project = options.projects.find((p) => sameId(p.id, body.project_id));
  if (!project) throw httpError(403, "You can't log time on this project.");

  let taskId = null;
  let clusterId = null;
  let title;

  if (isMisc) {
    title = readTitle(body.task_name);
  } else {
    if (body.task_id === undefined || body.task_id === null || body.task_id === "") {
      throw httpError(400, "Select a task.");
    }
    const task = options.tasks.find((t) => sameId(t.id, body.task_id));
    if (!task || !sameId(task.project_id, project.id)) {
      throw httpError(403, "This task isn't assigned to you, or is already In Review or Done.");
    }
    taskId = task.id;
    clusterId = task.cluster_id ?? null;
    title = task.title;
  }

  const { rows } = await db.query(
    `
      INSERT INTO time_entries
        (member_id, project_id, cluster_id, task_id, task_title, is_misc, minutes, work_date)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id, project_id, task_id, task_title, is_misc, minutes,
                to_char(work_date, 'YYYY-MM-DD') AS work_date, created_at
    `,
    [memberId, project.id, clusterId, taskId, title, isMisc, minutes, workDate],
  );

  if (taskId) await startTaskIfTodo(taskId, memberId);
  liveEvents.timeLogChanged(project.id, memberId);
  return rows[0];
}

/* ------------------------------------------------------------------ */
/* Admin: queries                                                      */
/* ------------------------------------------------------------------ */

// $1 = from (YYYY-MM-DD or null), $2 = to (YYYY-MM-DD or null): work dates.
const RANGE = `
  ($1::date IS NULL OR e.work_date >= $1::date)
  AND ($2::date IS NULL OR e.work_date <= $2::date)
`;

// Everything the admin page shows for one entry. Uses the live task title
// when the task still exists, otherwise the copy saved with the entry.
const ENTRY_COLUMNS = `
  e.id,
  e.member_id,
  m.name AS member_name,
  e.project_id,
  p.name AS project_name,
  p.client_name,
  p.status AS project_status,
  e.cluster_id,
  c.name AS cluster_name,
  e.task_id,
  coalesce(t.title, e.task_title) AS task_title,
  t.parent_task_id,
  pt.title AS parent_title,
  t.stage AS task_stage,
  (e.task_id IS NULL AND NOT e.is_misc) AS task_deleted,
  e.is_misc,
  e.minutes,
  to_char(e.work_date, 'YYYY-MM-DD') AS work_date,
  e.created_at
`;

const ENTRY_JOINS = `
  JOIN projects p ON p.id = e.project_id
  LEFT JOIN members m ON m.id = e.member_id
  LEFT JOIN clusters c ON c.id = e.cluster_id
  LEFT JOIN tasks t ON t.id = e.task_id
  LEFT JOIN tasks pt ON pt.id = t.parent_task_id
`;

// A "task" for counting: a real task id, or a Miscellaneous name.
const TASK_KEY = `
  CASE WHEN e.is_misc THEN 'misc:' || lower(e.task_title)
       WHEN e.task_id IS NOT NULL THEN 'task:' || e.task_id::text
       ELSE 'gone:' || lower(e.task_title) END
`;

const TOTALS = `
  coalesce(SUM(e.minutes), 0)::int AS total_minutes,
  coalesce(SUM(e.minutes) FILTER (WHERE e.is_misc), 0)::int AS misc_minutes,
  COUNT(*)::int AS entry_count,
  COUNT(DISTINCT ${TASK_KEY})::int AS task_count,
  to_char(MAX(e.work_date), 'YYYY-MM-DD') AS last_logged_on
`;

async function getProjects({ from, to }) {
  const { rows } = await db.query(
    `
      SELECT
        p.id, p.name, p.client_name, p.status,
        ${TOTALS},
        COUNT(DISTINCT e.member_id)::int AS member_count
      FROM time_entries e
      JOIN projects p ON p.id = e.project_id
      WHERE ${RANGE}
      GROUP BY p.id
      ORDER BY total_minutes DESC, p.name ASC
    `,
    [from, to],
  );

  return { projects: rows };
}

/*
 * Tasks sent to In Review or Done with no time entry (members can't log time
 * once a task is In Review, so both count as "not logged"). The member to
 * credit and the work date are decided here, never by the manager:
 *   member: the task's assignees; if none, the assignees of its sub tasks;
 *           if none, whoever moved the task to its current stage.
 *   date:   the day (IST) the task reached its current stage.
 * Managers only enter the time taken.
 */
const UNLOGGED_SELECT = `
  SELECT t.id, t.title, t.stage, t.project_id, p.name AS project_name, p.client_name, p.status AS project_status,
         t.parent_task_id, pt.title AS parent_title,
         coalesce(t.cluster_id, pt.cluster_id) AS cluster_id,
         COALESCE(c.name, pc.name) AS cluster_name,
         to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
         to_char((COALESCE(done_activity.completed_at, t.updated_at) AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS completed_on,
         (credit.assigned IS NOT NULL) AS has_assignees,
         CASE WHEN credit.assigned IS NOT NULL THEN 'assigned'
              WHEN credit.sub_assigned IS NOT NULL THEN 'sub_tasks'
              WHEN credit.completed_by IS NOT NULL THEN 'completed_by'
              ELSE 'none' END AS credit_source,
         COALESCE(credit.assigned, credit.sub_assigned, credit.completed_by, '[]'::json) AS assignees
  FROM tasks t
  JOIN projects p ON p.id = t.project_id
  LEFT JOIN tasks pt ON pt.id = t.parent_task_id
  LEFT JOIN clusters c ON c.id = t.cluster_id
  LEFT JOIN clusters pc ON pc.id = pt.cluster_id
  LEFT JOIN LATERAL (
    SELECT MAX(a.created_at) AS completed_at
    FROM task_activity a
    WHERE a.task_id = t.id AND lower(trim(a.meta->>'to')) = lower(trim(t.stage))
  ) done_activity ON true
  LEFT JOIN LATERAL (
    SELECT
      (SELECT json_agg(json_build_object('id', m.id, 'name', m.name) ORDER BY lower(m.name))
         FROM task_assignees ta JOIN members m ON m.id = ta.member_id
        WHERE ta.task_id = t.id) AS assigned,
      (SELECT json_agg(json_build_object('id', x.id, 'name', x.name) ORDER BY lower(x.name))
         FROM (SELECT DISTINCT m.id, m.name
                 FROM tasks s
                 JOIN task_assignees ta ON ta.task_id = s.id
                 JOIN members m ON m.id = ta.member_id
                WHERE s.parent_task_id = t.id) x) AS sub_assigned,
      (SELECT json_build_array(json_build_object('id', m.id, 'name', m.name))
         FROM task_activity a JOIN members m ON m.id = a.actor_id
        WHERE a.task_id = t.id AND lower(trim(a.meta->>'to')) = lower(trim(t.stage))
        ORDER BY a.created_at DESC LIMIT 1) AS completed_by
  ) credit ON true
  WHERE lower(trim(coalesce(t.stage, ''))) IN ('done', 'in review')
    AND p.trashed_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM time_entries e WHERE e.task_id = t.id)
    AND ${LEAF_TASK}
`;

async function getUnloggedDoneTasks({ from, to } = {}) {
  const { rows } = await db.query(
    `
      ${UNLOGGED_SELECT}
        AND (
          ($1::date IS NULL AND $2::date IS NULL)
          OR (t.due_date IS NOT NULL AND ($1::date IS NULL OR t.due_date >= $1::date) AND ($2::date IS NULL OR t.due_date <= $2::date))
          OR (p.end_date IS NOT NULL AND ($1::date IS NULL OR p.end_date >= $1::date) AND ($2::date IS NULL OR p.end_date <= $2::date))
        )
      ORDER BY lower(p.name), lower(t.title)
    `,
    [from, to],
  );

  return { tasks: rows, members: [] };
}

async function addUnloggedTaskEntry(taskId, body = {}) {
  const minutes = readMinutes(body.minutes);
  const { rows: found } = await db.query(
    `${UNLOGGED_SELECT} AND t.id::text = $1 LIMIT 1`,
    [String(taskId)],
  );
  const task = found[0];
  if (!task) {
    // Either gone, no longer Done, or someone already logged it.
    const { rows: logged } = await db.query(
      `SELECT 1 FROM time_entries WHERE task_id::text = $1 LIMIT 1`,
      [String(taskId)],
    );
    if (logged.length) throw httpError(409, 'This task already has a time entry.');
    throw httpError(404, 'This task is no longer available.');
  }

  const candidates = Array.isArray(task.assignees) ? task.assignees : [];
  if (!candidates.length) throw httpError(400, 'No member is assigned to this task, so its time can\'t be logged.');

  // Several people on the task: the manager picks one of them, nobody else.
  let member = candidates[0];
  if (candidates.length > 1) {
    member = candidates.find((m) => sameId(m.id, body.member_id));
    if (!member) throw httpError(400, 'Choose one of the members assigned to this task.');
  }

  const workDate = task.completed_on && task.completed_on <= istToday() ? task.completed_on : istToday();

  const { rows } = await db.query(
    `
      INSERT INTO time_entries
        (member_id, project_id, cluster_id, task_id, task_title, is_misc, minutes, work_date)
      VALUES ($1, $2, $3, $4, $5, false, $6, $7)
      RETURNING id, project_id, task_id, task_title, minutes, to_char(work_date, 'YYYY-MM-DD') AS work_date
    `,
    [member.id, task.project_id, task.cluster_id, task.id, task.title, minutes, workDate],
  );
  liveEvents.timeLogChanged(task.project_id, member.id);
  return rows[0];
}

async function getProjectDetail(projectId, { from, to }) {
  const { rows: projectRows } = await db.query(
    `SELECT id, name, client_name, status FROM projects WHERE id::text = $1 LIMIT 1`,
    [String(projectId)],
  );

  if (!projectRows[0]) throw httpError(404, "Project not found");

  const { rows: entries } = await db.query(
    `
      SELECT ${ENTRY_COLUMNS}
      FROM time_entries e
      ${ENTRY_JOINS}
      WHERE ${RANGE}
        AND e.project_id::text = $3
      ORDER BY e.work_date DESC, e.created_at DESC
    `,
    [from, to, String(projectId)],
  );

  return { project: projectRows[0], entries };
}

async function getMembers({ from, to }) {
  const { rows } = await db.query(
    `
      SELECT
        m.id, m.name, m.email, m.avatar_url, m.role, m.active,
        ${TOTALS},
        COUNT(DISTINCT e.project_id)::int AS project_count
      FROM time_entries e
      JOIN members m ON m.id = e.member_id
      WHERE ${RANGE}
      GROUP BY m.id
      ORDER BY total_minutes DESC, m.name ASC
    `,
    [from, to],
  );

  return { members: rows };
}

async function getMemberDetail(memberId, { from, to }) {
  const { rows: memberRows } = await db.query(
    `
      SELECT id, name, email, avatar_url, role, active
      FROM members
      WHERE id::text = $1
      LIMIT 1
    `,
    [String(memberId)],
  );

  if (!memberRows[0]) throw httpError(404, "Member not found");

  const { rows: entries } = await db.query(
    `
      SELECT ${ENTRY_COLUMNS}
      FROM time_entries e
      ${ENTRY_JOINS}
      WHERE ${RANGE}
        AND e.member_id::text = $3
      ORDER BY e.work_date DESC, e.created_at DESC
    `,
    [from, to, String(memberId)],
  );

  return { member: memberRows[0], entries };
}

// Members can manage only their own entries, and only during the first hour.
async function getMyEntries(memberId) {
  const { rows } = await db.query(
    `
      SELECT ${ENTRY_COLUMNS},
             (e.created_at >= NOW() - INTERVAL '1 hour') AS can_edit,
             greatest(0, 60 - floor(extract(epoch FROM (NOW() - e.created_at)) / 60))::int AS minutes_left
      FROM time_entries e
      ${ENTRY_JOINS}
      WHERE e.member_id::text = $1
        AND e.created_at >= NOW() - INTERVAL '30 days'
      ORDER BY e.work_date DESC, e.created_at DESC
    `,
    [String(memberId)],
  );
  return { entries: rows };
}

/* ------------------------------------------------------------------ */
/* Admin: edit / delete                                                */
/* ------------------------------------------------------------------ */

// Managers can change the date and time of any entry, and the task name of
// a Miscellaneous entry. Project / task stay as the member logged them.
async function updateEntry(entryId, body = {}) {
  const { rows: found } = await db.query(
    `SELECT id, is_misc, project_id, member_id FROM time_entries WHERE id::text = $1 LIMIT 1`,
    [String(entryId)],
  );
  const entry = found[0];
  if (!entry) throw httpError(404, "Entry not found");

  const workDate = readWorkDate(body.work_date);
  const minutes = readMinutes(body.minutes);
  const title = entry.is_misc && body.task_name !== undefined ? readTitle(body.task_name) : null;

  const { rows } = await db.query(
    `
      UPDATE time_entries
      SET work_date = $2,
          minutes = $3,
          task_title = coalesce($4, task_title),
          updated_at = NOW()
      WHERE id::text = $1
      RETURNING id, minutes, task_title, to_char(work_date, 'YYYY-MM-DD') AS work_date
    `,
    [String(entryId), workDate, minutes, title],
  );

  liveEvents.timeLogChanged(entry.project_id, entry.member_id);
  return rows[0];
}

async function updateMyEntry(memberId, entryId, body = {}) {
  const workDate = readWorkDate(body.work_date);
  const minutes = readMinutes(body.minutes);
  const { rows } = await db.query(
    `
      UPDATE time_entries
      SET work_date = $3, minutes = $4,
          task_title = CASE WHEN is_misc AND $5::text IS NOT NULL THEN $5 ELSE task_title END,
          updated_at = NOW()
      WHERE id::text = $1 AND member_id::text = $2
        AND created_at >= NOW() - INTERVAL '1 hour'
      RETURNING id, project_id, member_id, minutes, task_title,
                to_char(work_date, 'YYYY-MM-DD') AS work_date
    `,
    [String(entryId), String(memberId), workDate, minutes,
      body.task_name !== undefined ? readTitle(body.task_name) : null],
  );
  if (!rows[0]) await assertMyEntryEditable(memberId, entryId);
  liveEvents.timeLogChanged(rows[0].project_id, rows[0].member_id);
  return rows[0];
}

async function assertMyEntryEditable(memberId, entryId) {
  const { rows } = await db.query(
    `SELECT created_at FROM time_entries WHERE id::text = $1 AND member_id::text = $2 LIMIT 1`,
    [String(entryId), String(memberId)],
  );
  if (!rows[0]) throw httpError(404, 'Entry not found.');
  throw httpError(403, 'Time entries can only be edited or deleted within one hour of logging them.');
}

async function deleteMyEntry(memberId, entryId) {
  const { rows } = await db.query(
    `DELETE FROM time_entries
     WHERE id::text = $1 AND member_id::text = $2
       AND created_at >= NOW() - INTERVAL '1 hour'
     RETURNING project_id, member_id`,
    [String(entryId), String(memberId)],
  );
  if (!rows[0]) await assertMyEntryEditable(memberId, entryId);
  liveEvents.timeLogChanged(rows[0].project_id, rows[0].member_id);
  return { ok: true };
}

async function deleteEntry(entryId) {
  const { rows } = await db.query(
    `DELETE FROM time_entries WHERE id::text = $1 RETURNING project_id, member_id`,
    [String(entryId)],
  );
  if (!rows.length) throw httpError(404, "Entry not found");
  liveEvents.timeLogChanged(rows[0].project_id, rows[0].member_id);
  return { ok: true };
}

/*
 * Time logged on one task (for the task detail page). Covers the task and,
 * for a main task, its sub tasks. Managers see every member's entries;
 * a member sees only their own. Returns the total and a per-day breakdown.
 */
async function getTaskTimeSummary(user, taskId) {
  const { assertTaskAccess } = require("./accessControl");
  await assertTaskAccess(user, taskId);

  const isManager = user.role === "manager";
  const params = [String(taskId)];
  let own = "";
  if (!isManager) {
    params.push(String(user.id));
    own = "AND e.member_id::text = $2";
  }

  const { rows } = await db.query(
    `
    SELECT e.id, e.member_id, m.name AS member_name, e.minutes,
           to_char(e.work_date, 'YYYY-MM-DD') AS work_date,
           coalesce(t.title, e.task_title) AS task_title
    FROM time_entries e
    LEFT JOIN members m ON m.id = e.member_id
    LEFT JOIN tasks t ON t.id = e.task_id
    WHERE (e.task_id::text = $1 OR t.parent_task_id::text = $1) ${own}
    ORDER BY e.work_date DESC, e.created_at DESC
    `,
    params,
  );

  const byDay = new Map();
  let total = 0;
  for (const r of rows) {
    total += r.minutes;
    let d = byDay.get(r.work_date);
    if (!d) byDay.set(r.work_date, (d = { work_date: r.work_date, minutes: 0, entries: [] }));
    d.minutes += r.minutes;
    d.entries.push({
      id: r.id,
      member_name: r.member_name,
      task_title: r.task_title,
      minutes: r.minutes,
    });
  }

  return {
    total_minutes: total,
    entry_count: rows.length,
    own_only: !isManager,
    days: [...byDay.values()],
  };
}

module.exports = {
  getMemberOptions,
  getTaskTimeSummary,
  createEntry,
  getProjects,
  getUnloggedDoneTasks,
  addUnloggedTaskEntry,
  getProjectDetail,
  getMembers,
  getMemberDetail,
  getMyEntries,
  updateMyEntry,
  deleteMyEntry,
  updateEntry,
  deleteEntry,
};
