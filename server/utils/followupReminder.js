'use strict';

const db = require('../db');
const { createNotification } = require('./pushNotify');
const { kolkataNow } = require('./deadlineReminder');

/*
 * Reminders for project follow-ups.
 *
 * Env:
 *   FOLLOWUP_REMINDERS_ENABLED=false  turn it off (default ON: the follow-up
 *                                     tables start empty, so nothing is sent
 *                                     until someone creates a follow-up)
 *   FOLLOWUP_REMINDER_HOUR=9          hour of day, Asia/Kolkata (0-23)
 *
 * Every pending follow-up's assignees get
 *   - "Follow-up due today"   on the due date
 *   - "Follow-up overdue"     the day after (first overdue day only)
 * Nothing is sent on the days off (REMINDER_OFF_DAYS, same as the task
 * deadline reminders); the next working day sends "overdue" for anything
 * still pending whose due date has passed and that was not reminded yet.
 *
 * No duplicates: each reminder has a stable eventKey saved as the
 * notification's dedupe_key (unique per member), so the hourly run, a
 * restart or a second server never sends one twice. createNotification also
 * applies each member's own notification settings (paused, switched off).
 */

const TIME_ZONE = 'Asia/Kolkata';
const LOG = '[followupReminder]';
const DEFAULT_HOUR = 9;
const START_UP_DELAY_MS = 45_000;

function settings() {
  const hour = Number.parseInt(process.env.FOLLOWUP_REMINDER_HOUR, 10);

  return {
    enabled: process.env.FOLLOWUP_REMINDERS_ENABLED !== 'false',
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_HOUR,
  };
}

async function runFollowupReminders() {
  const now = kolkataNow();
  const { hour: reminderHour } = settings();

  if (now.offDay || now.hour < reminderHour) return { sent: 0 };

  // Due today, or already past due and still pending. The dedupe key below
  // makes "overdue" fire once per follow-up and member, not every day.
  const { rows } = await db.query(
    `SELECT f.id, f.title, f.project_id, p.name AS project_name,
            to_char(f.due_date, 'YYYY-MM-DD') AS due_day,
            fa.member_id
       FROM project_followups f
       JOIN projects p ON p.id = f.project_id
       JOIN project_followup_assignees fa ON fa.followup_id = f.id
       JOIN members m ON m.id = fa.member_id AND m.active = true
      WHERE f.status = 'pending'
        AND f.due_date <= $1::date
        -- Repeating: only the latest day reminds, not every missed one too.
        AND NOT EXISTS (
          SELECT 1 FROM project_followups newer
           WHERE newer.series_id = f.series_id
             AND newer.due_date > f.due_date
             AND newer.due_date <= $1::date
        )
        -- Completed by a member and waiting for approval: nothing left to do.
        AND NOT EXISTS (
          SELECT 1 FROM project_followups w
           WHERE w.approval_state = 'waiting'
             AND (w.id = f.id OR w.series_id = f.series_id)
        )
        AND p.status IS DISTINCT FROM 'archived'`,
    [now.day],
  );

  let sent = 0;

  for (const row of rows) {
    const today = row.due_day === now.day;
    const kind = today ? 'today' : 'overdue';

    const notification = await createNotification(
      row.member_id,
      today ? 'Follow-up due today' : 'Follow-up overdue',
      `${row.title} (${row.project_name})`,
      {
        type: today ? 'followup_due' : 'followup_overdue',
        entityId: row.id,
        entityType: 'followup',
        eventKey: `followup-reminder:${kind}:${row.id}:${row.due_day}`,
        url: '/followups',
      },
    );

    if (notification) sent += 1;
  }

  console.log(`${LOG} ${now.day}: ${sent} reminder(s) processed.`);
  return { sent };
}

let running = null;

function runOnce() {
  if (!running) {
    running = runFollowupReminders()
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

function scheduleFollowupReminders() {
  const { enabled, hour } = settings();

  if (!enabled) {
    console.log(`${LOG} Off (FOLLOWUP_REMINDERS_ENABLED=false).`);
    return null;
  }

  const cron = require('node-cron');

  // Every hour; the hour check in runFollowupReminders() and the dedupe key
  // keep it to one reminder per follow-up and member.
  const job = cron.schedule('5 * * * *', () => runOnce(), { timezone: TIME_ZONE });

  console.log(`${LOG} ✅ Scheduled hourly; reminders from ${String(hour).padStart(2, '0')}:00 IST.`);

  const timer = setTimeout(() => runOnce(), START_UP_DELAY_MS);
  timer.unref?.();

  return job;
}

module.exports = { scheduleFollowupReminders, runFollowupReminders };
