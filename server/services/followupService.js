"use strict";

const db = require("../db");
const { createNotification } = require("../utils/pushNotify");
const { recordActivity } = require("../utils/workActivity");
const { kolkataNow } = require("../utils/deadlineReminder");
const liveEvents = require("./liveEvents");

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
 *            them, and request a new one (followupRequestService.js)
 *
 * Repeating: a follow-up can have a frequency (every 1-5 days,
 * weekly, or on chosen weekdays).
 * Each date gets its own follow-up, created when that day starts whether or
 * not the earlier one is done (generateDueFollowups, run by
 * utils/followupRepeat.js). Marking one done also closes the earlier days
 * still pending, as missed (setDone).
 *
 * To people it is one follow-up: listCards returns one card for all its days
 * and listDays what happened on each. It goes on until its end date or until
 * someone completes it as a whole (finishFollowup); extendFollowup gives it
 * more time.
 *
 * Approval: when a member completes a follow-up it waits for a manager
 * (approval_state 'waiting') and only moves to Done when approved. Doing just
 * one day of a repeating one needs no approval. While waiting, no new days
 * are created and no reminders are sent. A manager's own completion is final.
 *
 * A follow-up can be given to ANY active member, not only to people who
 * work on the project: whoever has to chase it is often someone else.
 */

const TITLE_MAX = 255;
const NOTE_MAX = 4000;
const OUTCOME_MAX = 2000;
const MAX_ASSIGNEES = 20;
const LIST_LIMIT = 500;
const DAYS_LIMIT = 400;
const NEWS_DAYS = 30;
const UPCOMING_LIMIT = 31;
const FREQUENCIES = [1, 2, 3, 4, 5, 7]; // days between follow-ups; null = one time
// Most days one series catches up on in a single run (server was down).
const MAX_CATCH_UP = 31;
const DAY_MS = 86400000;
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

/*
 * How a follow-up repeats, from a request body: null (one time) or
 * { frequency, weekdays } with exactly one of the two set.
 *   frequency  days between follow-ups (FREQUENCIES)
 *   weekdays   sorted day numbers, 1 = Monday ... 7 = Sunday
 * All seven weekdays is the same as daily and is saved that way.
 */
function cleanRepeat({ frequency_days: value, weekdays } = {}) {
  if (weekdays !== undefined && weekdays !== null) {
    if (!Array.isArray(weekdays)) throw httpError(400, "Choose valid days");

    const days = [...new Set(weekdays.map(Number))].sort((a, b) => a - b);
    if (days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
      throw httpError(400, "Choose valid days");
    }
    if (days.length === 7) return { frequency: 1, weekdays: null };
    if (days.length) return { frequency: null, weekdays: days };
  }

  if (value === undefined || value === null || value === "") return null;

  const frequency = Number(value);
  if (!FREQUENCIES.includes(frequency)) throw httpError(400, "Choose a valid frequency");
  return { frequency, weekdays: null };
}

// The saved repeat of a follow-up or series row, in the same shape.
function repeatOf(row) {
  if (!row.frequency_days && !row.weekdays) return null;
  return { frequency: row.frequency_days, weekdays: row.weekdays };
}

function cleanEndDate(value) {
  return value === undefined || value === null || value === "" ? null : cleanDate(value);
}

function assertEndDate(endDate, firstDay) {
  if (endDate && endDate < firstDay) {
    throw httpError(400, `The end date can't be before ${formatDay(firstDay)}`);
  }
}

function addDays(day, count) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);
}

// `day` itself, or the first chosen weekday after it.
function onWeekday(day, weekdays) {
  let result = day;
  while (!weekdays.includes(new Date(`${result}T00:00:00Z`).getUTCDay() || 7)) {
    result = addDays(result, 1);
  }
  return result;
}

// The next date after `day`.
function stepDate(day, { frequency, weekdays }) {
  return weekdays ? onWeekday(addDays(day, 1), weekdays) : addDays(day, frequency);
}

// The first date of the series after `lastDay` that is not in the past, so a
// start date long ago does not create a follow-up for every missed day.
function nextSeriesDate(lastDay, repeat, today = kolkataNow().day) {
  if (repeat.weekdays) {
    return lastDay < today ? onWeekday(today, repeat.weekdays) : stepDate(lastDay, repeat);
  }
  const behind = Math.round((Date.parse(today) - Date.parse(lastDay)) / DAY_MS);
  return addDays(lastDay, Math.max(1, Math.ceil(behind / repeat.frequency)) * repeat.frequency);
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
    f.series_id,
    f.missed_with,
    (s.id IS NOT NULL AND s.ended_at IS NULL) AS repeats,
    s.frequency_days,
    s.weekdays,
    to_char(s.end_date, 'YYYY-MM-DD') AS end_date,
    -- The next day it will be created for; NULL when there is none.
    CASE WHEN s.ended_at IS NULL AND (s.end_date IS NULL OR s.next_date <= s.end_date)
         THEN to_char(s.next_date, 'YYYY-MM-DD') END AS next_date,
    s.assignee_ids AS series_assignee_ids,
    s.finished_at,
    s.finished_note,
    fb.name AS finished_by_name,
    ap.approval_state,
    ap.approval_by,
    ap.approval_by_name,
    ap.approval_note,
    ap.approval_at,
    ap.approval_feedback,
    ap.approval_handled_by_name,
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
  LEFT JOIN project_followup_series s ON s.id = f.series_id
  LEFT JOIN members fb ON fb.id = s.finished_by
  LEFT JOIN LATERAL (
    SELECT a.approval_state, a.approval_by, am.name AS approval_by_name, a.approval_note,
           a.approval_at, a.approval_feedback, hm.name AS approval_handled_by_name
      FROM project_followups a
      LEFT JOIN members am ON am.id = a.approval_by
      LEFT JOIN members hm ON hm.id = a.approval_handled_by
     WHERE a.approval_state IS NOT NULL AND (a.id = f.id OR a.series_id = f.series_id)
     LIMIT 1
  ) ap ON TRUE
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
      ORDER BY (f.status = 'done'), f.completed_at DESC NULLS LAST,
               f.due_date ASC, f.created_at DESC
      LIMIT ${LIST_LIMIT}`,
    params,
  );

  return rows;
}

async function getFollowup(id) {
  const { rows } = await db.query(`${SELECT_FOLLOWUPS} WHERE f.id::text = $1::text`, [String(id)]);
  return rows[0] || null;
}

/*
 * The page's list: one card per follow-up, however many days it repeated.
 *
 * Each card is the follow-up's current day (the latest pending one that has
 * come, else the next pending one, else the last one done) plus:
 *   open          still to do. A repeating one stays open until it is
 *                 completed as a whole, also after its end date.
 *   overdue_days  days passed and still pending, since missed_since
 *   done_days / missed_days   counts so far (missed = closed without doing)
 * Same access rule and filters as listFollowups; members only count the days
 * that are theirs.
 */
async function listCards(user, { projectId, memberId, status } = {}) {
  const person = user.role === "manager" ? memberId : user.id;
  const { rows: cards } = await db.query(
    `WITH visible AS (
       SELECT f.id, f.series_id, f.status, f.due_date, f.completed_at,
              (f.missed_with IS NOT NULL) AS missed, f.approval_state,
              COALESCE('s' || f.series_id::text, 'f' || f.id::text) AS card
         FROM project_followups f
        WHERE ($2::text IS NULL OR f.project_id::text = $2::text)
          AND ($3::text IS NULL OR EXISTS (
                SELECT 1 FROM project_followup_assignees x
                 WHERE x.followup_id = f.id AND x.member_id::text = $3::text))
     ), main AS (
       SELECT DISTINCT ON (card) *
         FROM visible
        ORDER BY card,
                 (status = 'pending' AND due_date <= $1::date) DESC,
                 (status = 'pending') DESC,
                 missed,
                 CASE WHEN status = 'pending' AND due_date > $1::date THEN due_date END,
                 due_date DESC
     ), totals AS (
       SELECT card,
              (COUNT(*) FILTER (WHERE status = 'pending'))::int AS pending_days,
              (COUNT(*) FILTER (WHERE status = 'pending' AND due_date < $1::date))::int AS overdue_days,
              to_char(MIN(due_date) FILTER (WHERE status = 'pending' AND due_date < $1::date), 'YYYY-MM-DD') AS missed_since,
              (COUNT(*) FILTER (WHERE status = 'done' AND NOT missed))::int AS done_days,
              (COUNT(*) FILTER (WHERE missed))::int AS missed_days,
              COALESCE(BOOL_OR(approval_state = 'waiting'), FALSE) AS waiting
         FROM visible GROUP BY card
     ), cards AS (
       SELECT m.id, m.due_date, COALESCE(s.finished_at, m.completed_at) AS closed_at,
              t.pending_days, t.overdue_days, t.missed_since, t.done_days, t.missed_days,
              (t.pending_days > 0 OR t.waiting OR (
                 s.id IS NOT NULL AND s.ended_at IS NULL
                 AND ($3::text IS NULL OR $3::text = ANY(s.assignee_ids))
              )) AS open
         FROM main m
         JOIN totals t ON t.card = m.card
         LEFT JOIN project_followup_series s ON s.id = m.series_id
     )
     SELECT id, pending_days, overdue_days, missed_since, done_days, missed_days, open
       FROM cards
      WHERE ($4::boolean IS NULL OR open = $4::boolean)
      ORDER BY open DESC, CASE WHEN open THEN due_date END, closed_at DESC NULLS LAST
      LIMIT ${LIST_LIMIT}`,
    [
      kolkataNow().day,
      projectId ? String(projectId) : null,
      person ? String(person) : null,
      status === "pending" ? true : status === "done" ? false : null,
    ],
  );
  if (!cards.length) return [];

  const { rows } = await db.query(`${SELECT_FOLLOWUPS} WHERE f.id::text = ANY($1::text[])`, [
    cards.map((c) => String(c.id)),
  ]);
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  return cards
    .filter((c) => byId.has(String(c.id)))
    .map((c) => ({ ...byId.get(String(c.id)), ...c }));
}

/*
 * Every day of a repeating follow-up: { days, upcoming }.
 *   days      newest first: what happened, the note and who wrote it
 *   upcoming  dates still to come (all of them up to the end date, or only
 *             the next one when there is no end date)
 * Managers, or anyone assigned to this day (they also see notes other people
 * left, so they know what was said before).
 */
async function listDays(user, id) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");
  assertCanWorkOn(user, existing);
  if (!existing.series_id) return { days: [], upcoming: [] };

  const { rows: days } = await db.query(
    `SELECT f.id, to_char(f.due_date, 'YYYY-MM-DD') AS due_date, f.outcome,
            f.completed_at, m.name AS completed_by_name,
            CASE WHEN f.missed_with IS NOT NULL THEN 'missed' ELSE f.status END AS status
       FROM project_followups f
       LEFT JOIN members m ON m.id = f.completed_by
      WHERE f.series_id = $1
      ORDER BY f.due_date DESC
      LIMIT ${DAYS_LIMIT}`,
    [existing.series_id],
  );

  const upcoming = [];
  const repeat = repeatOf(existing);
  const max = existing.end_date ? UPCOMING_LIMIT : 1;
  let day = existing.next_date;
  while (day && upcoming.length < max && (!existing.end_date || day <= existing.end_date)) {
    upcoming.push(day);
    day = stepDate(day, repeat);
  }

  return { days, upcoming };
}

/*
 * For the sidebar badge: when each follow-up (or request) last had news from
 * SOMEONE ELSE, newest first, one time per card. The browser counts those
 * after the last time the person had the page open. What a person did
 * themself is never news to them.
 *
 *   everyone   assigned to them, or a new day of it has come; done by someone
 *              else; their completion approved or sent back; their request
 *              answered
 *   managers   a completion waiting for approval, a day done, a new request
 */
async function listNews(user) {
  const { rows } = await db.query(
    `WITH mine AS (
       SELECT f.id, f.created_by, f.completed_by, f.completed_at, f.missed_with, f.status,
              f.approval_state, f.approval_by, f.approval_at, f.approval_handled_by, f.approval_handled_at,
              COALESCE('s' || f.series_id::text, 'f' || f.id::text) AS card,
              fa.member_id AS assigned, COALESCE(fa.assigned_at, f.created_at) AS assigned_at
         FROM project_followups f
         LEFT JOIN project_followup_assignees fa ON fa.followup_id = f.id AND fa.member_id::text = $1::text
        WHERE ($2::boolean OR fa.member_id IS NOT NULL)
          AND f.updated_at >= NOW() - INTERVAL '${NEWS_DAYS} days'
     ), news AS (
       SELECT card, assigned_at AS at FROM mine
        WHERE assigned IS NOT NULL AND missed_with IS NULL AND created_by::text IS DISTINCT FROM $1::text
       UNION ALL
       SELECT card, completed_at FROM mine
        WHERE status = 'done' AND missed_with IS NULL AND completed_by::text IS DISTINCT FROM $1::text
       UNION ALL
       SELECT card, approval_at FROM mine
        WHERE $2::boolean AND approval_state = 'waiting' AND approval_by::text IS DISTINCT FROM $1::text
       UNION ALL
       SELECT card, approval_handled_at FROM mine
        WHERE approval_by::text = $1::text AND approval_handled_by::text IS DISTINCT FROM $1::text
       UNION ALL
       SELECT 'r' || r.id::text, r.created_at FROM project_followup_requests r
        WHERE $2::boolean AND r.status = 'pending' AND r.requested_by::text <> $1::text
       UNION ALL
       -- Approved and given to them: the new follow-up itself is the news.
       SELECT 'r' || r.id::text, r.handled_at FROM project_followup_requests r
        WHERE r.status <> 'pending' AND r.requested_by::text = $1::text
          AND r.handled_by::text IS DISTINCT FROM $1::text
          AND NOT EXISTS (SELECT 1 FROM project_followup_assignees x
                           WHERE x.followup_id = r.followup_id AND x.member_id = r.requested_by)
     )
     SELECT MAX(at) AS at FROM news
      WHERE at >= NOW() - INTERVAL '${NEWS_DAYS} days'
      GROUP BY card
      ORDER BY 1 DESC`,
    [String(user.id), user.role === "manager"],
  );
  return rows.map((r) => r.at);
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

async function notifyCompleted(followup, actor, { whole = false } = {}) {
  if (!followup.created_by || String(followup.created_by) === String(actor.id)) return;

  await createNotification(
    followup.created_by,
    whole ? "Follow-up completed" : "Follow-up done",
    `${followup.title} (${followup.project_name}) ${whole ? "is fully completed" : "was marked done"}`,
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

async function insertFollowup(client, { projectId, title, note, dueDate, createdBy, seriesId, assigneeIds }) {
  const { rows } = await client.query(
    `INSERT INTO project_followups (project_id, title, note, due_date, created_by, series_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [projectId, title, note, dueDate, createdBy, seriesId],
  );

  await client.query(
    `INSERT INTO project_followup_assignees (followup_id, member_id)
     SELECT $1, UNNEST($2::text[])::${await memberIdCast(client)}`,
    [rows[0].id, assigneeIds],
  );

  return rows[0].id;
}

async function insertSeries(client, { projectId, title, note, repeat, endDate, assigneeIds, nextDate, createdBy }) {
  const { rows } = await client.query(
    `INSERT INTO project_followup_series
       (project_id, title, note, frequency_days, weekdays, assignee_ids, next_date, created_by, end_date)
     VALUES ($1, $2, $3, $4, $5::int[], $6::text[], $7, $8, $9)
     RETURNING id`,
    [projectId, title, note, repeat.frequency, repeat.weekdays, assigneeIds, nextDate, createdBy, endDate],
  );
  return rows[0].id;
}

/*
 * options.withCreate(client, followupId): extra work saved together with
 *   the follow-up (approving a request). If it throws, nothing is created.
 * options.skipNotify: member id that gets its own notification instead.
 */
async function createFollowup(user, body = {}, { withCreate, skipNotify } = {}) {
  const projectId = body.project_id;
  if (!projectId) throw httpError(400, "Project is required");

  const title = cleanText(body.title, TITLE_MAX, { required: true, label: "Title" });
  const note = cleanText(body.note, NOTE_MAX, { label: "Note" });
  const assigneeIds = cleanAssigneeIds(body.assignee_ids);
  const repeat = cleanRepeat(body);
  // With chosen weekdays the first one is the first such day from the date on.
  let dueDate = cleanDate(body.due_date);
  if (repeat?.weekdays) dueDate = onWeekday(dueDate, repeat.weekdays);
  const endDate = repeat ? cleanEndDate(body.end_date) : null;
  assertEndDate(endDate, dueDate);

  const client = await db.connect();
  let id;

  try {
    await client.query("BEGIN");

    const project = await client.query("SELECT 1 FROM projects WHERE id = $1", [projectId]);
    if (!project.rows[0]) throw httpError(404, "Project not found");

    await assertActiveMembers(client, assigneeIds);

    const common = { projectId, title, note, assigneeIds, createdBy: user.id };
    const seriesId = repeat
      ? await insertSeries(client, { ...common, repeat, endDate, nextDate: nextSeriesDate(dueDate, repeat) })
      : null;
    id = await insertFollowup(client, { ...common, dueDate, seriesId });

    if (withCreate) await withCreate(client, id);

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const created = await getFollowup(id);
  const notifyIds = assigneeIds.filter((memberId) => String(memberId) !== String(skipNotify));
  notifyAssigned(created, notifyIds, user.id).catch(() => {});
  // Started in the past: today's one may already be due.
  if (created.series_id) await generateSafely(created.series_id);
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

  // Not sent = keep the current frequency.
  const currentRepeat = existing.repeats ? repeatOf(existing) : null;
  const repeat = body.frequency_days === undefined && body.weekdays === undefined
    ? currentRepeat
    : cleanRepeat(body);
  const currentEnd = existing.repeats ? existing.end_date : null;
  const endDate = body.end_date === undefined ? currentEnd : cleanEndDate(body.end_date);

  const before = new Set(existing.assignees.map((a) => String(a.id)));
  const added = assigneeIds.filter((memberId) => !before.has(memberId));
  const assigneesChanged = added.length > 0 || before.size !== assigneeIds.length;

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

    if (existing.repeats && !repeat) {
      await endSeries(client, existing.series_id);
    } else if (existing.series_id && repeat) {
      // What was changed here also applies to the next follow-ups. Only
      // changed fields, so editing an old one never brings old text back.
      const { rows: series } = await client.query(
        "SELECT 1 FROM project_followup_series WHERE id = $1 FOR UPDATE",
        [existing.series_id],
      );
      if (!series[0]) throw httpError(409, "This follow-up just stopped repeating. Reload and try again.");

      await client.query(
        `UPDATE project_followup_series
            SET title = CASE WHEN $2 THEN $3 ELSE title END,
                note = CASE WHEN $4 THEN $5 ELSE note END,
                assignee_ids = CASE WHEN $6 THEN $7::text[] ELSE assignee_ids END,
                ended_at = NULL, finished_at = NULL, finished_by = NULL,
                finished_note = NULL, finished_day = NULL,
                end_date = $8
          WHERE id = $1`,
        [
          existing.series_id,
          // Repeating again after a stop: start from what is on this one.
          !existing.repeats || title !== existing.title, title,
          !existing.repeats || note !== existing.note, note,
          !existing.repeats || assigneesChanged, assigneeIds,
          endDate,
        ],
      );

      const lastDay = await lastSeriesDay(client, existing.series_id);
      if (endDate !== currentEnd) assertEndDate(endDate, lastDay);

      // A later end date must not fill in the days since the old one.
      if (
        JSON.stringify(repeat) !== JSON.stringify(currentRepeat) ||
        dueDate !== existing.due_date ||
        endDate !== currentEnd
      ) {
        await client.query(
          `UPDATE project_followup_series
              SET frequency_days = $2, weekdays = $3::int[], next_date = $4
            WHERE id = $1`,
          [existing.series_id, repeat.frequency, repeat.weekdays, nextSeriesDate(lastDay, repeat)],
        );
      }
    } else if (repeat) {
      assertEndDate(endDate, dueDate);
      const seriesId = await insertSeries(client, {
        projectId: existing.project_id,
        title,
        note,
        repeat,
        endDate,
        assigneeIds,
        nextDate: nextSeriesDate(dueDate, repeat),
        createdBy: user.id,
      });
      await client.query("UPDATE project_followups SET series_id = $2 WHERE id = $1", [existing.id, seriesId]);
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
  if (updated?.series_id) await generateSafely(updated.series_id);
  return updated;
}

function endSeries(runner, seriesId) {
  return runner.query(
    "UPDATE project_followup_series SET ended_at = NOW() WHERE id = $1 AND ended_at IS NULL",
    [seriesId],
  );
}

async function lastSeriesDay(runner, seriesId) {
  const { rows } = await runner.query(
    "SELECT to_char(MAX(due_date), 'YYYY-MM-DD') AS day FROM project_followups WHERE series_id = $1",
    [seriesId],
  );
  return rows[0].day;
}

// Deletes the whole follow-up: a repeating one with all its days and notes.
async function deleteFollowup(id) {
  await inTransaction(async (client) => {
    const { rows } = await client.query(
      "DELETE FROM project_followups WHERE id::text = $1::text RETURNING series_id",
      [String(id)],
    );
    if (!rows[0]) throw httpError(404, "Follow-up not found");
    if (!rows[0].series_id) return;

    await client.query("DELETE FROM project_followups WHERE series_id = $1", [rows[0].series_id]);
    await client.query("DELETE FROM project_followup_series WHERE id = $1", [rows[0].series_id]);
  });
}

async function inTransaction(work) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ----------------------------------------------------------------------
// Repeating
// ----------------------------------------------------------------------

/*
 * Creates the follow-ups whose day has come (Asia/Kolkata), for every series
 * or just one. Safe to run at any time and from several servers: the series
 * row is locked and next_date moves on in the same transaction.
 *
 * No "assigned" notification here (this runs at midnight); the morning
 * "Follow-up due today" reminder covers it. While the project is archived or
 * in the trash the dates pass without creating anything.
 */
async function generateDueFollowups(seriesId = null) {
  const today = kolkataNow().day;
  const { rows: due } = await db.query(
    `SELECT id FROM project_followup_series
      WHERE ended_at IS NULL AND next_date <= $1::date
        AND (end_date IS NULL OR next_date <= end_date) AND ($2::text IS NULL OR id::text = $2::text)
        AND NOT EXISTS (SELECT 1 FROM project_followups w
                         WHERE w.series_id = project_followup_series.id AND w.approval_state = 'waiting')`,
    [today, seriesId === null ? null : String(seriesId)],
  );

  let created = 0;

  for (const { id } of due) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");

      const { rows } = await client.query(
        `SELECT s.*, to_char(s.next_date, 'YYYY-MM-DD') AS next_day,
                to_char(s.end_date, 'YYYY-MM-DD') AS end_day,
                (p.status IS DISTINCT FROM 'archived' AND p.trashed_at IS NULL) AS project_open
           FROM project_followup_series s
           JOIN projects p ON p.id = s.project_id
          WHERE s.id = $1 AND s.ended_at IS NULL AND s.next_date <= $2::date
        AND NOT EXISTS (SELECT 1 FROM project_followups w
                         WHERE w.series_id = s.id AND w.approval_state = 'waiting')
            FOR UPDATE OF s SKIP LOCKED`,
        [id, today],
      );
      const series = rows[0];

      if (series) {
        const { rows: active } = await client.query(
          "SELECT id::text AS id FROM members WHERE active = true AND id::text = ANY($1::text[])",
          [series.assignee_ids],
        );

        let day = series.next_day;
        let added = 0;
        while (day <= today && (!series.end_day || day <= series.end_day) && added < MAX_CATCH_UP) {
          if (series.project_open) {
            await insertFollowup(client, {
              projectId: series.project_id,
              title: series.title,
              note: series.note,
              dueDate: day,
              createdBy: series.created_by,
              seriesId: series.id,
              assigneeIds: active.map((m) => m.id),
            });
            added += 1;
          }
          day = stepDate(day, repeatOf(series));
        }

        await client.query("UPDATE project_followup_series SET next_date = $2 WHERE id = $1", [id, day]);
        created += added;
      }

      await client.query("COMMIT");
      if (series) liveEvents.followupChanged(series.assignee_ids);
    } catch (err) {
      // One broken series must not stop the others.
      await client.query("ROLLBACK").catch(() => {});
      console.error("[followupRepeat] series failed:", err.message);
    } finally {
      client.release();
    }
  }

  return { created };
}

// After a save: the change itself is stored, so a problem here is only
// logged; the hourly run tries again.
async function generateSafely(seriesId) {
  await generateDueFollowups(seriesId).catch((err) => {
    console.error("[followupRepeat] failed:", err.message);
  });
}

// ----------------------------------------------------------------------
// Done / reopen (assignee or manager)
// ----------------------------------------------------------------------

function assertCanWorkOn(user, followup) {
  if (user.role === "manager") return;
  if (!followup.assignees.some((a) => String(a.id) === String(user.id))) throw httpError(403, "Forbidden");
}

// For the follow-up as a whole (complete, reopen, extend): someone who only
// had an old day of it, and is no longer on it, can't change it.
function assertCanChangeWhole(user, followup) {
  assertCanWorkOn(user, followup);
  if (user.role === "manager" || followup.status === "pending" || !followup.series_id) return;
  if (!(followup.series_assignee_ids || []).includes(String(user.id))) throw httpError(403, "Forbidden");
}

// memberId / at: who did it and when (a completion approved later keeps both).
async function closeDay(client, id, { memberId, outcome, at = null }) {
  await client.query(
    `UPDATE project_followups
        SET status = 'done', outcome = $2, completed_at = COALESCE($4::timestamptz, NOW()),
            completed_by = $3, missed_with = NULL, updated_at = NOW()
      WHERE id = $1`,
    [id, outcome, memberId, at],
  );
}

// The day, and the missed days closed together with it.
async function openDay(client, id) {
  await client.query(
    `UPDATE project_followups
        SET status = 'pending', completed_at = NULL, completed_by = NULL,
            missed_with = NULL, updated_at = NOW()
      WHERE id = $1 OR missed_with = $1`,
    [id],
  );
}

/*
 * Done: this day only. Also closes the earlier days of the same series that
 * are still pending, marked as missed (missed_with), so they never have to be
 * closed one by one and the history stays honest. Members only close days
 * that are assigned to them. An upcoming one done early closes nothing else.
 *
 * Reopen: brings the day and those missed days back. When the follow-up was
 * completed as a whole, it starts repeating again too.
 *
 * A member finishing a follow-up that has no more days (one time, or no
 * longer repeating) asks for approval instead.
 */
async function setDone(user, id, { done = true, outcome } = {}) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");

  assertNotWaiting(existing);

  if (!done && existing.finished_at) {
    assertCanChangeWhole(user, existing);
    return reopenWhole(existing);
  }
  assertCanWorkOn(user, existing);

  const text = done ? cleanText(outcome, OUTCOME_MAX, { label: "Outcome" }) : null;
  const newlyDone = done && existing.status !== "done";
  if (newlyDone && !existing.repeats && user.role !== "manager") return requestApproval(user, existing, text);

  await inTransaction(async (client) => {
    await clearApproval(client, existing);
    if (!done) {
      await openDay(client, existing.id);
      return;
    }

    await closeDayAndMissed(client, user, existing, { memberId: user.id, outcome: text, newlyDone });
  });

  // One action, however many missed days it closed.
  if (newlyDone) await recordActivity(user.id, "followup");

  const updated = await getFollowup(existing.id);
  if (newlyDone) notifyCompleted(updated, user).catch(() => {});
  return updated;
}

// `user` decides which missed days may be closed, memberId is who did it.
async function closeDayAndMissed(client, user, existing, { memberId, outcome, at = null, newlyDone = true }) {
  await closeDay(client, existing.id, { memberId, outcome, at });

  if (newlyDone && existing.series_id && existing.due_date <= kolkataNow().day) {
    await client.query(
      `UPDATE project_followups f
          SET status = 'done', completed_at = COALESCE($6::timestamptz, NOW()), completed_by = $2,
              missed_with = $1, updated_at = NOW()
        WHERE f.series_id = $3 AND f.status = 'pending' AND f.due_date < $4::date
          AND ($5::boolean OR EXISTS (
                SELECT 1 FROM project_followup_assignees x
                 WHERE x.followup_id = f.id AND x.member_id = $2))`,
      [existing.id, memberId, existing.series_id, existing.due_date, user.role === "manager", at],
    );
  }
}

/*
 * The whole follow-up is complete: no more days are created, the current
 * pending day is done and any other pending day is closed as missed. The note
 * is kept on the follow-up and on that day. A one-time follow-up is just
 * marked done. From a member this asks for approval first.
 */
async function finishFollowup(user, id, { outcome } = {}) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");
  if (!existing.repeats) {
    if (existing.status === "done") throw httpError(409, "This follow-up is already completed.");
    return setDone(user, id, { outcome });
  }
  assertCanChangeWhole(user, existing);
  assertNotWaiting(existing);

  const text = cleanText(outcome, OUTCOME_MAX, { label: "Outcome" });
  if (user.role !== "manager") return requestApproval(user, existing, text);

  await inTransaction(async (client) => {
    await clearApproval(client, existing);
    await closeWhole(client, existing, { memberId: user.id, outcome: text });
  });

  await recordActivity(user.id, "followup");
  const updated = await getFollowup(existing.id);
  notifyCompleted(updated, user, { whole: true }).catch(() => {});
  return updated;
}

async function closeWhole(client, existing, { memberId, outcome, at = null }) {
  const { rows: series } = await client.query(
    `UPDATE project_followup_series
        SET ended_at = NOW(), finished_at = COALESCE($4::timestamptz, NOW()),
            finished_by = $2, finished_note = $3
      WHERE id = $1 AND ended_at IS NULL
      RETURNING id`,
    [existing.series_id, memberId, outcome, at],
  );
  if (!series[0]) throw httpError(409, "This follow-up is already completed.");

  const { rows } = await client.query(
    `SELECT id FROM project_followups
      WHERE series_id = $1 AND status = 'pending'
      ORDER BY (due_date <= $2::date) DESC,
               CASE WHEN due_date > $2::date THEN due_date END,
               due_date DESC
      LIMIT 1`,
    [existing.series_id, kolkataNow().day],
  );
  if (!rows[0]) return;

  await closeDay(client, rows[0].id, { memberId, outcome, at });
  await client.query(
    `UPDATE project_followups
        SET status = 'done', completed_at = COALESCE($4::timestamptz, NOW()), completed_by = $2,
            missed_with = $3, updated_at = NOW()
      WHERE series_id = $1 AND status = 'pending'`,
    [existing.series_id, memberId, rows[0].id, at],
  );
  await client.query("UPDATE project_followup_series SET finished_day = $2 WHERE id = $1", [
    existing.series_id,
    rows[0].id,
  ]);
}

// ----------------------------------------------------------------------
// Approval of a member's completion
// ----------------------------------------------------------------------

function assertNotWaiting(followup) {
  if (followup.approval_state === "waiting") {
    throw httpError(409, "This follow-up is waiting for an admin's approval.");
  }
}

// One approval per follow-up, whichever of its days it was asked from.
async function clearApproval(client, { id, series_id: seriesId }) {
  await client.query(
    `UPDATE project_followups
        SET approval_state = NULL, approval_by = NULL, approval_note = NULL, approval_at = NULL,
            approval_feedback = NULL, approval_handled_by = NULL, approval_handled_at = NULL
      WHERE approval_state IS NOT NULL AND (id = $1 OR series_id = $2)`,
    [id, seriesId],
  );
}

async function requestApproval(user, existing, note) {
  await inTransaction(async (client) => {
    // Two people completing it at once: the second one sees the first.
    await client.query(
      existing.series_id
        ? "SELECT 1 FROM project_followup_series WHERE id = $1 FOR UPDATE"
        : "SELECT 1 FROM project_followups WHERE id = $1 FOR UPDATE",
      [existing.series_id || existing.id],
    );
    const { rows } = await client.query(
      `SELECT 1 FROM project_followups
        WHERE approval_state = 'waiting' AND (id = $1 OR series_id = $2)`,
      [existing.id, existing.series_id],
    );
    if (rows[0]) throw httpError(409, "This follow-up is already waiting for an admin's approval.");

    await clearApproval(client, existing);
    await client.query(
      `UPDATE project_followups
          SET approval_state = 'waiting', approval_by = $2, approval_note = $3,
              approval_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [existing.id, user.id, note],
    );
  });

  await recordActivity(user.id, "followup");
  const updated = await getFollowup(existing.id);
  notifyApprovalNeeded(updated).catch(() => {});
  return updated;
}

// Takes the waiting approval, so it can only be handled once.
async function claimApproval(client, existing, { state, handledBy = null, feedback = null }) {
  const { rowCount } = await client.query(
    `UPDATE project_followups
        SET approval_state = $3, approval_handled_by = $4, approval_feedback = $5,
            approval_handled_at = NOW(), updated_at = NOW()
      WHERE approval_state = 'waiting' AND (id = $1 OR series_id = $2)`,
    [existing.id, existing.series_id, state, handledBy, feedback],
  );
  if (!rowCount) throw httpError(409, "This follow-up is no longer waiting for approval.");
}

// The follow-up, read from the day the approval was asked from.
async function getWaiting(id) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");
  const { rows } = await db.query(
    `SELECT id FROM project_followups
      WHERE approval_state = 'waiting' AND (id = $1 OR series_id = $2)`,
    [existing.id, existing.series_id],
  );
  if (!rows[0]) throw httpError(409, "This follow-up is no longer waiting for approval.");
  return getFollowup(rows[0].id);
}

// Manager: done, in the name of the member and at the time they completed it.
async function approveCompletion(user, id) {
  const existing = await getWaiting(id);
  const how = { memberId: existing.approval_by, outcome: existing.approval_note, at: existing.approval_at };

  await inTransaction(async (client) => {
    await claimApproval(client, existing, { state: "approved", handledBy: user.id });
    if (existing.repeats) await closeWhole(client, existing, how);
    else if (existing.status === "pending") await closeDayAndMissed(client, user, existing, how);
  });

  const updated = await getFollowup(existing.id);
  notifyApprovalHandled(updated, user).catch(() => {});
  return updated;
}

// Manager: not complete yet; it goes on as before.
async function returnCompletion(user, id, { note } = {}) {
  const existing = await getWaiting(id);
  const feedback = cleanText(note, OUTCOME_MAX, { label: "Reason" });

  await inTransaction(async (client) => {
    await claimApproval(client, existing, { state: "returned", handledBy: user.id, feedback });
    await resumeAfterWaiting(client, existing);
  });
  if (existing.repeats) await generateSafely(existing.series_id);

  const updated = await getFollowup(existing.id);
  notifyApprovalHandled(updated, user).catch(() => {});
  return updated;
}

// The member who completed it takes it back.
async function withdrawCompletion(user, id) {
  const existing = await getWaiting(id);
  if (String(existing.approval_by) !== String(user.id)) throw httpError(403, "Forbidden");

  await inTransaction(async (client) => {
    await claimApproval(client, existing, { state: "returned" });
    await clearApproval(client, existing);
    await resumeAfterWaiting(client, existing);
  });
  if (existing.repeats) await generateSafely(existing.series_id);
  return getFollowup(existing.id);
}

// Days that passed while it was waiting are not created afterwards.
async function resumeAfterWaiting(client, existing) {
  if (!existing.repeats) return;
  await client.query("UPDATE project_followup_series SET next_date = $2 WHERE id = $1", [
    existing.series_id,
    nextSeriesDate(await lastSeriesDay(client, existing.series_id), repeatOf(existing)),
  ]);
}

async function notifyApprovalNeeded(followup) {
  const { rows: managers } = await db.query(
    "SELECT id FROM members WHERE role = 'manager' AND active = true",
  );
  await Promise.all(
    managers.map(({ id }) =>
      createNotification(
        id,
        "Follow-up waiting for approval",
        `${followup.approval_by_name} completed ${followup.title} (${followup.project_name})`,
        { type: "followup_approval", entityId: followup.id, entityType: "followup", url: "/followups" },
      ).catch(() => null),
    ),
  );
}

async function notifyApprovalHandled(followup, actor) {
  if (!followup.approval_by || String(followup.approval_by) === String(actor.id)) return;
  const approved = followup.approval_state === "approved";

  await createNotification(
    followup.approval_by,
    approved ? "Follow-up approved" : "Follow-up sent back",
    approved
      ? `${followup.title} (${followup.project_name}) is complete`
      : `${followup.title} (${followup.project_name}) is not complete yet${
          followup.approval_feedback ? `: ${followup.approval_feedback}` : ""
        }`,
    { type: "followup_approval_update", entityId: followup.id, entityType: "followup", url: "/followups" },
  ).catch(() => null);
}

async function reopenWhole(existing) {
  await inTransaction(async (client) => {
    const { rows } = await client.query(
      "SELECT finished_day FROM project_followup_series WHERE id = $1 AND finished_at IS NOT NULL FOR UPDATE",
      [existing.series_id],
    );
    if (!rows[0]) throw httpError(409, "This follow-up is already open.");
    await clearApproval(client, existing);
    if (rows[0].finished_day) await openDay(client, rows[0].finished_day);

    // Days while it was completed are not created afterwards.
    await client.query(
      `UPDATE project_followup_series
          SET ended_at = NULL, finished_at = NULL, finished_by = NULL,
              finished_note = NULL, finished_day = NULL, next_date = $2
        WHERE id = $1`,
      [existing.series_id, nextSeriesDate(await lastSeriesDay(client, existing.series_id), repeatOf(existing))],
    );
  });

  await generateSafely(existing.series_id);
  return getFollowup(existing.id);
}

/*
 * More time for a follow-up that is not complete yet (assignee or manager).
 * Repeating: new end date, and it goes on from today; days since the old end
 * date are not created. One time: new due date.
 */
async function extendFollowup(user, id, { until } = {}) {
  const existing = await getFollowup(id);
  if (!existing) throw httpError(404, "Follow-up not found");
  assertCanChangeWhole(user, existing);
  assertNotWaiting(existing);

  const date = cleanDate(until);
  if (date < kolkataNow().day) throw httpError(400, "Choose today or a later date");

  if (existing.repeats) {
    if (!existing.end_date) throw httpError(400, "This follow-up has no end date, so it already goes on.");
    if (date <= existing.end_date) throw httpError(400, `Choose a date after ${formatDay(existing.end_date)}`);

    const nextDate = nextSeriesDate(await lastSeriesDay(db, existing.series_id), repeatOf(existing));
    if (nextDate > date) {
      throw httpError(400, `The next repeat day is ${formatDay(nextDate)}. Choose that date or later.`);
    }
    await db.query(
      "UPDATE project_followup_series SET end_date = $2, next_date = $3 WHERE id = $1 AND ended_at IS NULL",
      [existing.series_id, date, nextDate],
    );
    await generateSafely(existing.series_id);
  } else {
    if (existing.status === "done") throw httpError(409, "This follow-up is already completed.");
    if (date <= existing.due_date) throw httpError(400, `Choose a date after ${formatDay(existing.due_date)}`);
    await db.query("UPDATE project_followups SET due_date = $2, updated_at = NOW() WHERE id = $1", [existing.id, date]);
  }

  const updated = await getFollowup(existing.id);
  notifyExtended(updated, user, date).catch(() => {});
  return updated;
}

// The admin who created it knows when someone else gave it more time.
async function notifyExtended(followup, actor, date) {
  if (!followup.created_by || String(followup.created_by) === String(actor.id)) return;

  await createNotification(
    followup.created_by,
    "Follow-up extended",
    `${followup.title} (${followup.project_name}) now runs until ${formatDay(date)}`,
    {
      type: "followup_extended",
      entityId: followup.id,
      entityType: "followup",
      url: `/projects/${followup.project_id}?tab=followups`,
    },
  ).catch(() => null);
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

// Open pages and badges refresh after the change is saved. `idOf` finds the
// follow-up in the arguments, for changes that can also take people off it.
function announced(change, idOf = () => null) {
  return async (...args) => {
    const before = await liveEvents.followupAudience(idOf(...args));
    const result = await change(...args);
    liveEvents
      .followupAudience(result?.id)
      .then((after) => liveEvents.followupChanged([...before, ...after]));
    return result;
  };
}

module.exports = {
  listFollowups,
  getFollowup,
  listCards,
  listDays,
  listNews,
  finishFollowup: announced(finishFollowup),
  extendFollowup: announced(extendFollowup),
  approveCompletion: announced(approveCompletion),
  returnCompletion: announced(returnCompletion),
  withdrawCompletion: announced(withdrawCompletion),
  listAssignableMembers,
  createFollowup: announced(createFollowup),
  updateFollowup: announced(updateFollowup, (user, id) => id),
  deleteFollowup: announced(deleteFollowup, (id) => id),
  setDone: announced(setDone),
  generateDueFollowups,
  nextSeriesDate,
  // Shared with followupRequestService.js
  fields: { httpError, cleanText, cleanDate, cleanRepeat, cleanEndDate, assertEndDate, onWeekday, TITLE_MAX, NOTE_MAX },
};
