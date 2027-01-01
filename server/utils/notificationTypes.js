'use strict';

/*
 * The kinds of notification a member can set preferences for
 * (Account settings -> Notifications), in the order the card shows them.
 *
 * key        saved in member_notification_type_prefs.type. Where the app
 *            already saved a `type` on its notifications, the key is that
 *            same value.
 * group      which heading the row sits under (GROUPS below).
 * label      what the member reads.
 * audience   'manager' = only managers ever receive it, so only managers
 *            see the row. Left out = everyone.
 * canDisable false = a security alert: it has no off switch and is not
 *            stopped by "Pause all". Its delivery can still be chosen.
 * listed     false = nothing sends it today, so the card does not show a
 *            switch that would do nothing. It stays registered: the day it
 *            is sent again, pause / defaults already apply to it.
 */

const GROUPS = [
  { id: 'tasks', label: 'Tasks' },
  { id: 'projects', label: 'Projects' },
  { id: 'followups', label: 'Follow-ups' },
  { id: 'messages', label: 'Chat notifications' },
  { id: 'reminders', label: 'Reminders' },
  { id: 'security', label: 'Security' },
];

const TYPES = [
  { key: 'task_assigned', group: 'tasks', label: 'Task assigned to you' },
  { key: 'task_unassigned', group: 'tasks', label: 'Removed from a task' },
  { key: 'task_done', group: 'tasks', label: 'Your task marked Done' },
  { key: 'task_rework', group: 'tasks', label: 'Task sent back for rework' },
  { key: 'task_due_date_updated', group: 'tasks', label: 'Due date changed' },
  { key: 'task_in_review', group: 'tasks', label: 'Task submitted for review', audience: 'manager' },
  { key: 'task_request', group: 'tasks', label: 'New task request', audience: 'manager' },
  { key: 'task_request_update', group: 'tasks', label: 'Your task request approved or declined' },
  // services/overdueReasonService.js: the admin reviewed why your task is overdue.
  { key: 'overdue_decision', group: 'tasks', label: 'Your admin reviewed an overdue reason' },
  // utils/streakMilestones.js: your working-day streak reached a milestone (5, 10, 25 ...).
  { key: 'streak_milestone', group: 'tasks', label: 'Work streak milestone' },
  // utils/staleTaskNudge.js: a started task of yours had no update for a few days.
  { key: 'task_stale', group: 'reminders', label: 'Task has gone quiet' },
  // utils/staleTaskNudge.js: tasks have been waiting in In Review for a few days.
  { key: 'review_waiting', group: 'reminders', label: 'Tasks waiting for review', audience: 'manager' },

  // services/followupService.js, utils/followupReminder.js
  { key: 'followup_assigned', group: 'followups', label: 'Follow-up assigned to you' },
  { key: 'followup_done', group: 'followups', label: 'A follow-up you created was marked done', audience: 'manager' },
  { key: 'followup_extended', group: 'followups', label: 'A follow-up you created was extended', audience: 'manager' },
  { key: 'followup_approval', group: 'followups', label: 'A member completed a follow-up (needs approval)', audience: 'manager' },
  { key: 'followup_approval_update', group: 'followups', label: 'Your completed follow-up approved or sent back' },
  // services/followupRequestService.js
  { key: 'followup_request', group: 'followups', label: 'New follow-up request', audience: 'manager' },
  { key: 'followup_request_update', group: 'followups', label: 'Your follow-up request approved or declined' },
  { key: 'followup_due', group: 'followups', label: 'Follow-up due today' },
  { key: 'followup_overdue', group: 'followups', label: 'Follow-up overdue' },

  { key: 'project_member_added', group: 'projects', label: 'Added to a project' },
  { key: 'project_member_removed', group: 'projects', label: 'Removed from a project' },
  // POST /calendar/notify-guest exists, but the client never calls it.
  { key: 'calendar_invitation', group: 'projects', label: 'Calendar invitation', listed: false },

  // services/messageService.js, directMessageService.js: every message pushes
  // (one notification per chat, a new one replaces the last), and none while
  // the recipient has that conversation open.
  { key: 'message', group: 'messages', label: 'New chat message' },

  { key: 'task_due_reminder', group: 'reminders', label: 'Task due soon (tomorrow or today)' },
  { key: 'task_overdue', group: 'reminders', label: 'Task overdue' },
  // utils/loginReminder.js: 11:00 IST every working day, push only.
  { key: 'login_reminder', group: 'reminders', label: 'Daily login reminder' },
  // services/memberActivityService.js: a manager taps "Nudge" in Member Activity.
  // Always reaches the bell (no off switch, not stopped by "Pause all"): an
  // admin's direct message must not be lost. Push still follows the delivery choice.
  { key: 'admin_nudge', group: 'reminders', label: 'Reminder from your admin', canDisable: false },
  // services/overdueReasonService.js: the admin asks why a task is overdue.
  { key: 'overdue_reason_request', group: 'reminders', label: 'Admin asks why a task is overdue', canDisable: false },
  // services/accountLockService.js: 36 hours without activity, locked at 48.
  { key: 'inactivity_warning', group: 'reminders', label: 'Your account is about to be locked', canDisable: false },
  // utils/dailyReminder.js: its sends are switched off.
  { key: 'daily_digest', group: 'reminders', label: 'Daily summary', listed: false },

  { key: 'new_sign_in', group: 'security', label: 'New sign-in to your account', canDisable: false },
];

/*
 * Saved `type` values that share another type's switch: a sub task is
 * assigned / unassigned with the same switch as a main task. The value saved
 * on the notification itself is not changed.
 */
const SHARED_SWITCH = {
  subtask_assigned: 'task_assigned',
  subtask_unassigned: 'task_unassigned',
};

const DELIVERIES = ['both', 'push', 'in_app'];

const byKey = new Map(TYPES.map((type) => [type.key, type]));

// The preference key a notification's `type` is looked up under.
function prefKey(type) {
  return SHARED_SWITCH[type] || type;
}

// The registered type for a notification's `type`, or null (unknown types,
// 'general').
function findType(type) {
  return byKey.get(prefKey(type)) || null;
}

// Security alerts are always sent: no off switch, not stopped by "Pause all".
function isSecurity(type) {
  return findType(type)?.canDisable === false;
}

// The rows a member with this role sees and may save.
function typesFor(role) {
  return TYPES.filter(
    (type) =>
      type.listed !== false &&
      (type.audience !== 'manager' || role === 'manager'),
  );
}

module.exports = {
  GROUPS,
  TYPES,
  DELIVERIES,
  prefKey,
  findType,
  isSecurity,
  typesFor,
};
