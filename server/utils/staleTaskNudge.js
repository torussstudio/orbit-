'use strict';

const crypto = require('node:crypto');
const db = require('../db');
const { createNotification } = require('./pushNotify');
const { kolkataNow } = require('./deadlineReminder');

/*
 * Proactive nudges: Orbit tells people about work that has gone quiet.
 *
 * Env:
 *   STALE_NUDGES_ENABLED=false   turn it off (default ON)
 *   STALE_NUDGE_HOUR=10          hour of day, Asia/Kolkata (0-23)
 *   STALE_NUDGE_DAYS=3           a started task with no update, comment or
 *                                activity for this many days is "stale"
 *   REVIEW_WAIT_DAYS=2           a task waiting in In Review for this many
 *                                days is "waiting" (admins are told)
 *
 * 1. Assignees get "Task has gone quiet" for each stale task, once per quiet
 *    period. A task counts as stale when it is started (not Todo, In Review,
 *    Done or Deployed), has no sub tasks of its own, and nothing happened on
 *    it (stage change, edit, comment, activity) for STALE_NUDGE_DAYS days.
 * 2. Admins get one "Tasks waiting for review" summary, sent again only when
 *    the set of waiting tasks changes.
 *
 * No duplicates: every nudge has a stable eventKey saved as the notification's
 * dedupe_key. For a stale task the key holds the day of its last update, so a
 * task is nudged once, and again only if it moves and then goes quiet again.
 * createNotification applies each member's own notification settings.
 * Nothing is sent on days off (same days as the deadline reminders).
 */

const TIME_ZONE = 'Asia/Kolkata';
const LOG = '[staleTaskNudge]';
const START_UP_DELAY_MS = 60_000;
const MAX_PER_MEMBER = 5; // a member never gets more than 5 nudges in one run

const intFrom = (value, fallback, min, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

function settings() {
  return {
    enabled: process.env.STALE_NUDGES_ENABLED !== 'false',
    hour: intFrom(process.env.STALE_NUDGE_HOUR, 10, 0, 23),
    staleDays: intFrom(process.env.STALE_NUDGE_DAYS, 3, 1, 60),
    reviewDays: intFrom(process.env.REVIEW_WAIT_DAYS, 2, 1, 60),
  };
}

// Tasks assigned to someone, started, and quiet for `days` days.
async function findStaleTasks(days) {
  const { rows } = await db.query(
    `SELECT t.id, t.title, t.project_id, p.name AS project_name, ta.member_id,
            to_char(last_touch.at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS touched_day,
            (CURRENT_DATE - (last_touch.at AT TIME ZONE 'Asia/Kolkata')::date) AS quiet_days
       FROM tasks t
       JOIN projects p ON p.id = t.project_id
       JOIN task_assignees ta ON ta.task_id = t.id
       JOIN members m ON m.id = ta.member_id AND m.active = true
       CROSS JOIN LATERAL (
         SELECT GREATEST(
           t.updated_at,
           COALESCE((SELECT MAX(c.created_at) FROM task_comments c WHERE c.task_id = t.id), t.updated_at),
           COALESCE((SELECT MAX(a.created_at) FROM task_activity a WHERE a.task_id = t.id), t.updated_at)
         ) AS at
       ) last_touch
      WHERE p.status IS DISTINCT FROM 'archived'
        AND p.trashed_at IS NULL
        AND COALESCE(t.stage, '') NOT IN ('Todo', 'In Review', 'Done', 'Deployed')
        AND NOT EXISTS (SELECT 1 FROM tasks s WHERE s.parent_task_id = t.id)
        AND last_touch.at < NOW() - make_interval(days => $1)
      ORDER BY last_touch.at ASC`,
    [days],
  );
  return rows;
}

// Tasks sitting in In Review for `days` days, with the admins to tell.
async function findReviewBacklog(days) {
  const { rows } = await db.query(
    `SELECT t.id, t.title, p.name AS project_name,
            (CURRENT_DATE - (t.updated_at AT TIME ZONE 'Asia/Kolkata')::date) AS waiting_days
       FROM tasks t
       JOIN projects p ON p.id = t.project_id
      WHERE p.status IS DISTINCT FROM 'archived'
        AND p.trashed_at IS NULL
        AND t.stage = 'In Review'
        AND NOT EXISTS (SELECT 1 FROM tasks s WHERE s.parent_task_id = t.id)
        AND t.updated_at < NOW() - make_interval(days => $1)
      ORDER BY t.updated_at ASC`,
    [days],
  );
  return rows;
}

async function activeManagers() {
  const { rows } = await db.query(`SELECT id FROM members WHERE role = 'manager' AND active = true`);
  return rows.map((r) => r.id);
}

async function runStaleTaskNudges() {
  const now = kolkataNow();
  const { hour, staleDays, reviewDays } = settings();

  if (now.offDay || now.hour < hour) return { sent: 0 };

  let sent = 0;

  // 1. Assignees: one nudge per stale task (capped per member per run).
  const perMember = new Map();
  for (const row of await findStaleTasks(staleDays)) {
    const count = perMember.get(String(row.member_id)) || 0;
    if (count >= MAX_PER_MEMBER) continue;

    const notification = await createNotification(
      row.member_id,
      'Task has gone quiet',
      `“${row.title}” (${row.project_name}) has had no update for ${row.quiet_days} days. Move it forward, or add a comment if you are blocked.`,
      {
        type: 'task_stale',
        entityId: row.id,
        entityType: 'task',
        eventKey: `stale-nudge:${row.id}:${row.member_id}:${row.touched_day}`,
        url: `/projects/${row.project_id}/tasks/${row.id}`,
      },
    );

    if (notification) {
      sent += 1;
      perMember.set(String(row.member_id), count + 1);
    }
  }

  // 2. Admins: one summary of work waiting for review.
  const backlog = await findReviewBacklog(reviewDays);
  if (backlog.length) {
    const fingerprint = crypto
      .createHash('sha1')
      .update(backlog.map((t) => t.id).sort().join(','))
      .digest('hex')
      .slice(0, 16);
    const oldest = backlog[0];
    const body = backlog.length === 1
      ? `“${oldest.title}” (${oldest.project_name}) has been waiting ${oldest.waiting_days} days.`
      : `${backlog.length} tasks are waiting in review. The oldest, “${oldest.title}” (${oldest.project_name}), has waited ${oldest.waiting_days} days.`;

    for (const managerId of await activeManagers()) {
      const notification = await createNotification(
        managerId,
        'Tasks waiting for review',
        body,
        {
          type: 'review_waiting',
          entityType: 'review',
          eventKey: `review-wait:${managerId}:${fingerprint}`,
          url: '/in-review',
        },
      );
      if (notification) sent += 1;
    }
  }

  console.log(`${LOG} ${now.day}: ${sent} nudge(s) processed.`);
  return { sent };
}

let running = null;

function runOnce() {
  if (!running) {
    running = runStaleTaskNudges()
      .catch((err) => {
        console.error(`${LOG} error:`, err.message);
        return null;
      })
      .finally(() => {
        running = null;
      });
  }

  return running;
}

function scheduleStaleTaskNudges() {
  const { enabled, hour, staleDays, reviewDays } = settings();

  if (!enabled) {
    console.log(`${LOG} Off (STALE_NUDGES_ENABLED=false).`);
    return null;
  }

  const cron = require('node-cron');

  // Hourly; the hour check and the dedupe keys keep it to one nudge each.
  const job = cron.schedule('20 * * * *', () => runOnce(), { timezone: TIME_ZONE });

  console.log(`${LOG} ✅ Scheduled hourly from ${String(hour).padStart(2, '0')}:00 IST (stale after ${staleDays}d, review wait ${reviewDays}d).`);

  const timer = setTimeout(() => runOnce(), START_UP_DELAY_MS);
  timer.unref?.();

  return job;
}

module.exports = { scheduleStaleTaskNudges, runStaleTaskNudges, findStaleTasks, findReviewBacklog, settings };
