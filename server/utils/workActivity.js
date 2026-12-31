'use strict';

const db = require('../db');

/*
 * What counts as work activity.
 *
 * One rule, shared by the dashboard heatmap (services/dashboardService.js)
 * and the streak milestones (utils/streakMilestones.js), so both always show
 * the same streak:
 *
 *   task      task actions: create, stage change, ...
 *   comment   task comments
 *   time_log  time entries the member added, on the day they were ADDED (not
 *             the work date, so a back-dated entry can't repair a streak)
 *   chat      messages sent, to the admin team or to another member
 *   request   task requests sent or edited, and change requests
 *   followup  follow-ups marked done
 *   overdue   a reason / new date given for an overdue task
 *
 * Only things the member did. Reading, reactions and logging in don't count.
 *
 * request, followup and overdue are read from member_activity_events, written
 * by recordActivity() below. Their own tables keep only the latest date (an
 * edit, a reopen or a manager's approval overwrites or clears it), so a day
 * already earned would disappear from the streak later.
 *
 * A manager can add the missing time of a finished task for a member
 * (timeLogService.addUnloggedTaskEntry). Members can't log time on a task
 * that is In Review or Done, so an entry added while the task was in one of
 * those stages is the manager's work and is left out.
 */

/*
 * SQL returning one row per activity: member_id, at (timestamptz), kind.
 *
 *   member  (column) => SQL condition that picks the member(s)
 *   since   SQL timestamptz expression; older activity is left out
 *
 * Both are SQL written by the caller, never user input: pass values as
 * query parameters.
 */
function workActivitySql({ member, since }) {
  const source = (kind, table, who, at, extra = '') => `
    SELECT ${who} AS member_id, ${at} AS at, '${kind}'::text AS kind
      FROM ${table}
     WHERE ${member(who)} AND ${at} >= ${since} ${extra}`;

  return [
    source('task', 'task_activity a', 'a.actor_id', 'a.created_at'),
    source('comment', 'task_comments c', 'c.author_id', 'c.created_at'),
    source('time_log', 'time_entries e', 'e.member_id', 'e.created_at', `
       AND COALESCE((
         SELECT lower(trim(s.meta->>'to'))
           FROM task_activity s
          WHERE s.task_id = e.task_id
            AND s.meta->>'to' IS NOT NULL
            AND s.created_at <= e.created_at
          ORDER BY s.created_at DESC
          LIMIT 1
       ), '') NOT IN ('in review', 'done')`),
    source('chat', 'messages msg', 'msg.sender_id', 'msg.created_at'),
    source('chat', 'direct_messages dm', 'dm.sender_id', 'dm.created_at'),
    `
    SELECT ev.member_id, ev.created_at AS at, ev.kind
      FROM member_activity_events ev
     WHERE ${member('ev.member_id')} AND ev.created_at >= ${since}`,
  ].join('\n    UNION ALL');
}

// kind: 'request' | 'followup' | 'overdue'. Call it after the change is
// saved. Never throws: a failure here must not fail the member's action.
async function recordActivity(memberId, kind) {
  try {
    await db.query(
      'INSERT INTO member_activity_events (member_id, kind) VALUES ($1, $2)',
      [memberId, kind],
    );
  } catch (err) {
    console.error('[workActivity] saving activity failed:', err?.message);
  }
}

module.exports = { workActivitySql, recordActivity };
