'use strict';

/*
 * More lookups for Orbit AI: leave and holidays, follow-ups, overdue
 * reasons, and the app guide (app_help). Same access rules as the app:
 *
 *   leaves           admin: every member's leave and company holidays.
 *                    member: their own leave and company holidays
 *                    (services/leaveService.js getDaysOff).
 *   followups        admin: all (filters: project, person, status).
 *                    member: only follow-ups assigned to them
 *                    (services/followupService.js listFollowups).
 *   overdue_reasons  admin: every overdue task with the assignee's reason
 *                    and the admin decision. member: their own
 *                    (services/overdueReasonService.js).
 *
 * Reads only. Nothing here changes data.
 */

const db = require('../../db');
const { LEAF_TASK, IN_LIVE_PROJECT } = require('../../utils/taskScope');
const { appGuide } = require('./appGuide');

const TODAY = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;
const isManager = (user) => user?.role === 'manager';
const text = (value, max = 80) => String(value ?? '').trim().slice(0, max);
const like = (value) => `%${text(value).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const fail = (message) => ({ error: message });

/* ---------- app_help ---------- */

function appHelp(user) {
  return { guide: appGuide(isManager(user)).filter(Boolean) };
}

/* ---------- leaves ---------- */

const LEAVE_RANGES = {
  today: [`${TODAY}`, `${TODAY}`],
  tomorrow: [`${TODAY} + 1`, `${TODAY} + 1`],
  this_week: [`date_trunc('week', ${TODAY})::date`, `(date_trunc('week', ${TODAY})::date + 6)`],
  next_week: [`(date_trunc('week', ${TODAY})::date + 7)`, `(date_trunc('week', ${TODAY})::date + 13)`],
  next_30_days: [`${TODAY}`, `${TODAY} + 30`],
};

async function leaves(user, { when = 'next_30_days', person } = {}) {
  const range = LEAVE_RANGES[when] || LEAVE_RANGES.next_30_days;
  const params = [];
  const where = [`l.leave_date >= ${range[0]}`, `l.leave_date <= ${range[1]}`];
  if (isManager(user)) {
    if (person) { params.push(like(person)); where.push(`(m.name ILIKE $${params.length} OR l.member_id IS NULL)`); }
  } else {
    params.push(String(user.id));
    where.push(`(l.member_id IS NULL OR l.member_id::text = $${params.length})`);
  }
  const { rows } = await db.query(
    `SELECT to_char(l.leave_date, 'YYYY-MM-DD') AS date, to_char(l.leave_date, 'Dy') AS weekday,
            m.name AS member, (l.member_id IS NULL) AS company_holiday, l.note
       FROM leave_days l LEFT JOIN members m ON m.id = l.member_id
      WHERE ${where.join(' AND ')}
      ORDER BY l.leave_date, m.name NULLS FIRST LIMIT 200`,
    params,
  );
  return {
    when: LEAVE_RANGES[when] ? when : 'next_30_days',
    note: 'Sundays are the weekly day off and are not listed. A person on leave is not counted as idle.',
    count: rows.length,
    leaves: rows.map((r) => ({ date: r.date, weekday: r.weekday, who: r.company_holiday ? 'Company holiday' : r.member, note: r.note || undefined })),
  };
}

/* ---------- followups ---------- */

async function followups(user, { status, project, person, limit = 30 } = {}) {
  const params = [];
  const where = [];
  if (isManager(user)) {
    if (person) {
      params.push(like(person));
      where.push(`EXISTS (SELECT 1 FROM project_followup_assignees x JOIN members xm ON xm.id = x.member_id WHERE x.followup_id = f.id AND xm.name ILIKE $${params.length})`);
    }
  } else {
    params.push(String(user.id));
    where.push(`EXISTS (SELECT 1 FROM project_followup_assignees x WHERE x.followup_id = f.id AND x.member_id::text = $${params.length})`);
  }
  if (project) {
    params.push(like(project));
    where.push(`(p.name ILIKE $${params.length} OR p.client_name ILIKE $${params.length})`);
  }
  if (status === 'pending' || status === 'done') {
    params.push(status);
    where.push(`f.status = $${params.length}`);
  }
  const cap = Math.min(Math.max(Number(limit) || 30, 1), 50);
  const { rows } = await db.query(
    `SELECT f.id, f.title, LEFT(f.note, 300) AS note, LEFT(f.outcome, 300) AS outcome,
            to_char(f.due_date, 'YYYY-MM-DD') AS due, f.status, p.name AS project, p.id AS project_id,
            (f.missed_with IS NOT NULL) AS missed,
            (f.approval_state = 'waiting') IS TRUE AS waiting_for_approval,
            (f.status = 'pending' AND f.due_date < ${TODAY}) AS overdue,
            (SELECT string_agg(m.name, ', ' ORDER BY m.name) FROM project_followup_assignees fa
               JOIN members m ON m.id = fa.member_id WHERE fa.followup_id = f.id) AS assignees
       FROM project_followups f JOIN projects p ON p.id = f.project_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY (f.status = 'done'), f.due_date ASC, f.created_at DESC
      LIMIT ${cap}`,
    params,
  );
  return { count: rows.length, followups: rows.map(({ id, project_id, ...r }) => r) };
}

/* ---------- overdue_reasons ---------- */

const REASON_LABELS = {
  client_delay: 'Waiting on the client', assets_missing: 'Content or assets not received',
  review_pending: 'Waiting for review or approval', dependency: 'Depends on another task or person',
  scope_change: 'Scope changed or extra work added', underestimated: 'Took longer than estimated',
  workload: 'Too many tasks at once', unavailable: 'Leave or not available',
  technical: 'Technical issue', other: 'Other',
};
const EXTERNAL = new Set(['client_delay', 'assets_missing', 'review_pending', 'dependency', 'scope_change']);
const TEAM = new Set(['underestimated', 'workload', 'unavailable', 'technical']);

async function overdueReasons(user, { project, person } = {}) {
  const params = [];
  const where = [];
  if (isManager(user)) {
    if (person) { params.push(like(person)); where.push(`m.name ILIKE $${params.length}`); }
  } else {
    params.push(String(user.id));
    where.push(`ta.member_id::text = $${params.length}`);
  }
  if (project) {
    params.push(like(project));
    where.push(`(p.name ILIKE $${params.length} OR p.client_name ILIKE $${params.length})`);
  }
  const { rows } = await db.query(
    `SELECT t.id, t.title, t.stage, p.name AS project, m.name AS member,
            t.due_date::date::text AS due, (${TODAY} - t.due_date::date)::int AS days_overdue,
            r.reason, LEFT(r.note, 300) AS note, r.new_due_date::text AS expected_date,
            r.decision, LEFT(r.decision_note, 300) AS decision_note
       FROM tasks t
       JOIN projects p ON p.id = t.project_id
       JOIN task_assignees ta ON ta.task_id = t.id
       JOIN members m ON m.id = ta.member_id AND m.active = true
       LEFT JOIN task_delay_reasons r ON r.task_id = t.id AND r.member_id = ta.member_id AND r.due_day = t.due_date::date
      WHERE t.due_date IS NOT NULL AND t.due_date::date < ${TODAY}
        AND lower(trim(coalesce(t.stage, ''))) NOT IN ('done', 'in review')
        AND COALESCE(p.status, '') <> 'archived'
        AND ${LEAF_TASK} AND ${IN_LIVE_PROJECT}
        ${where.length ? `AND ${where.join(' AND ')}` : ''}
      ORDER BY t.due_date, t.title, m.name LIMIT 60`,
    params,
  );
  const summary = { total: rows.length, no_reason_yet: 0, awaiting_admin_decision: 0, external: 0, team: 0 };
  for (const r of rows) {
    if (!r.reason) { summary.no_reason_yet += 1; continue; }
    if (!r.decision) summary.awaiting_admin_decision += 1;
    if (EXTERNAL.has(r.reason)) summary.external += 1;
    else if (TEAM.has(r.reason)) summary.team += 1;
  }
  return {
    summary,
    items: rows.map(({ reason, ...r }) => ({ ...r, reason: reason ? (REASON_LABELS[reason] || reason) : null })),
    tasks: rows.map((r) => ({ id: r.id, title: r.title, project: r.project, stage: r.stage, due: r.due })),
  };
}

const declarations = [
  {
    name: 'app_help',
    description: 'How the Orbit app itself works: install, notifications, messages, time log, task requests, calendar, review. Call this first for any "how do I ...", "where is ...", "is there an app" question about Orbit. Answer only from what it returns.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'leaves',
    description: "Who is on leave and the company holidays. Admins: every member. Members: only their own leave plus company holidays. Use for 'who is on leave tomorrow', 'is Friday a holiday', 'my leave'.",
    parameters: {
      type: 'object',
      properties: {
        when: { type: 'string', enum: Object.keys(LEAVE_RANGES), description: 'Default next_30_days.' },
        person: { type: 'string', description: 'Admins only: a member name (or part of it).' },
      },
    },
  },
  {
    name: 'followups',
    description: "Project follow-ups (reminders to chase a client reply, payment or call). They are not tasks. Admins: all, filter by project, person or status. Members: only the ones assigned to them.",
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'done'] },
        project: { type: 'string', description: 'Project or client name (or part of it).' },
        person: { type: 'string', description: 'Admins only: assignee name.' },
        limit: { type: 'integer', description: 'Default 30, max 50.' },
      },
    },
  },
  {
    name: 'overdue_reasons',
    description: "Overdue tasks with the reason the assignee gave (waiting on the client, underestimated ...) and the admin's decision. Admins: everyone's. Members: only their own. Use for 'why are tasks overdue', 'who has not given a reason'.",
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project or client name (or part of it).' },
        person: { type: 'string', description: 'Admins only: assignee name.' },
      },
    },
  },
];

const executors = {
  app_help: async (user) => appHelp(user),
  leaves,
  followups,
  overdue_reasons: overdueReasons,
};

module.exports = { declarations, executors, appHelp, leaves, followups, overdueReasons, fail };
