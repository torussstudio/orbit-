'use strict';

const crypto = require('crypto');
const db = require('../db');
const liveEvents = require('./liveEvents');
const { revokeAllRefreshTokensForMember } = require('../models/refreshTokens');
const { removeAllPushSubscriptionsForMember } = require('./notificationService');
const { createNotification } = require('../utils/pushNotify');
const { createMailTransport, escapeHtml } = require('../utils/mailer');
const { workActivitySql } = require('../utils/workActivity');
const { LEAF_TASK, IN_LIVE_PROJECT } = require('../utils/taskScope');

/*
 * Inactivity lock.
 *
 * A member with an open task and no work activity (utils/workActivity.js)
 * for LOCK_HOURS is locked: signed out everywhere, no sign-in. One mailbox
 * (INACTIVITY_LOCK_EMAIL) gets an unlock link; that link is the only way back
 * in the app. scripts/account-lock.js is the emergency way, on the server.
 *
 * Rules:
 * - Members only, never managers, never members with lock_exempt.
 * - Sundays, leave days and company holidays don't count towards the hours.
 * - "Open task" = assigned leaf task in any stage except Done, in a project
 *   that is not archived or in the trash.
 * - The clock starts at the latest of: last activity, the day the oldest open
 *   task was assigned (or reopened), account created / reactivated /
 *   unlocked, and the moment automatic locking was switched on.
 * - Nobody is locked without a warning at least LOCK_HOURS - WARN_HOURS
 *   (working time) earlier.
 *
 * members.locked_at says whether an account is locked now. member_locks keeps
 * one row per lock, with the unlock token (only its hash).
 *
 * This is separate from members.active on purpose: a locked member stays in
 * every list, and a manager's Activate button does not unlock.
 */

const LOCK_HOURS = 48;
const WARN_HOURS = 36;
const LINK_DAYS = 7;
const MAIL_RETRY_MINUTES = 5;
// The job did not run for this long (switched off, server down): start over.
const RESTART_AFTER_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const IST_OFFSET_MS = 5.5 * HOUR_MS;
const LOG = '[accountLock]';

// Revoke reason of the sessions ended by a lock (authService.refreshSession).
const LOCK_REASON = 'inactivity_lock';

const LOCKED_MESSAGE =
  'Where have you been all this time? 👀 Not a peep for 48 hours, so we locked your account. Go butter up your admin and they will let you back in 😄';

const KIND_LABELS = {
  task: 'Task update',
  comment: 'Task comment',
  time_log: 'Time log',
  chat: 'Chat message',
  request: 'Task request',
  followup: 'Follow-up done',
  overdue: 'Overdue reason',
};

function httpError(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

const unlockEmail = () => String(process.env.INACTIVITY_LOCK_EMAIL || '').trim();

// Off unless exactly "true", and never without an address for the unlock link.
const autoLockEnabled = () =>
  process.env.INACTIVITY_LOCK_ENABLED === 'true' && Boolean(unlockEmail());

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/* ------------------------------------------------------------------ */
/* The clock                                                            */
/* ------------------------------------------------------------------ */

/*
 * Milliseconds from `from` to `to`, leaving out Sundays and the days in
 * `daysOff` (Set of YYYY-MM-DD). Days are IST calendar days.
 */
function workingMs(from, to, daysOff = new Set()) {
  const end = new Date(to).getTime() + IST_OFFSET_MS;
  let at = new Date(from).getTime() + IST_OFFSET_MS;
  let total = 0;

  while (at < end) {
    const dayStart = Math.floor(at / DAY_MS) * DAY_MS;
    const next = Math.min(dayStart + DAY_MS, end);
    const day = new Date(dayStart);
    if (day.getUTCDay() !== 0 && !daysOff.has(day.toISOString().slice(0, 10))) {
      total += next - at;
    }
    at = next;
  }

  return total;
}

const latest = (...dates) =>
  new Date(Math.max(...dates.filter(Boolean).map((d) => new Date(d).getTime())));

/*
 * Every unlocked member with their clock: { id, name, email, lock_exempt,
 * has_open_task, last_activity_at, last_activity_kind, since, hours,
 * warned_at, daysOff }. `enabledAt`: when automatic locking was switched on.
 */
async function readClocks({ now = new Date(), enabledAt = null } = {}) {
  const { rows: members } = await db.query(
    `SELECT m.id, m.name, m.email, m.created_at, m.lock_exempt,
            m.inactivity_reset_at, m.inactivity_warned_at,
            (SELECT MIN(GREATEST(ta.assigned_at, (
                      SELECT MAX(a.created_at)
                        FROM task_activity a
                       WHERE a.task_id = t.id AND a.meta->>'from' = 'Done')))
               FROM task_assignees ta
               JOIN tasks t ON t.id = ta.task_id
              WHERE ta.member_id = m.id
                AND lower(trim(coalesce(t.stage, ''))) <> 'done'
                AND ${LEAF_TASK}
                AND ${IN_LIVE_PROJECT}
                AND NOT EXISTS (SELECT 1 FROM projects ap
                                 WHERE ap.id = t.project_id AND ap.status = 'archived')
            ) AS open_since
       FROM members m
      WHERE m.active = true AND m.role = 'member' AND m.locked_at IS NULL
      ORDER BY m.name`,
  );
  if (!members.length) return [];

  const [{ rows: activity }, { rows: leaves }] = await Promise.all([
    db.query(
      `SELECT DISTINCT ON (x.member_id) x.member_id, x.at, x.kind
         FROM (${workActivitySql({
           member: (col) => `${col} IN (SELECT id FROM members WHERE active = true AND role = 'member' AND locked_at IS NULL)`,
           since: "NOW() - INTERVAL '90 days'",
         })}) x
        ORDER BY x.member_id, x.at DESC`,
    ),
    db.query(
      `SELECT member_id, to_char(leave_date, 'YYYY-MM-DD') AS day
         FROM leave_days
        WHERE leave_date >= (NOW() - INTERVAL '120 days')::date`,
    ),
  ]);

  const lastBy = new Map(activity.map((r) => [String(r.member_id), r]));

  return members.map((m) => {
    const last = lastBy.get(String(m.id));
    const daysOff = new Set(
      leaves
        .filter((l) => l.member_id == null || String(l.member_id) === String(m.id))
        .map((l) => l.day),
    );
    const since = latest(m.created_at, m.inactivity_reset_at, m.open_since, last?.at, enabledAt);
    return {
      id: m.id,
      name: m.name,
      email: m.email,
      lock_exempt: m.lock_exempt,
      has_open_task: Boolean(m.open_since),
      last_activity_at: last?.at || null,
      last_activity_kind: last?.kind || null,
      since,
      hours: workingMs(since, now, daysOff) / HOUR_MS,
      warned_at: m.inactivity_warned_at,
      daysOff,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Lock / unlock                                                        */
/* ------------------------------------------------------------------ */

async function endAccess(memberId) {
  await revokeAllRefreshTokensForMember(memberId, LOCK_REASON);
  await removeAllPushSubscriptionsForMember(memberId);
  liveEvents.accessChanged(memberId, 'locked');
}

/*
 * Locks one member. The unlock mail is not sent here: sendPendingMails()
 * picks up the new row within a minute and retries until it is delivered.
 * Returns false when the member can't be locked (locked already, a manager,
 * inactive).
 */
async function lockMember(memberId, { source, lastActivityAt = null, lastActivityKind = null }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE members SET locked_at = NOW()
        WHERE id = $1 AND locked_at IS NULL AND active = true AND role = 'member'
        RETURNING id`,
      [memberId],
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO member_locks (member_id, source, last_activity_at, last_activity_kind)
       VALUES ($1, $2, $3, $4)`,
      [memberId, source, lastActivityAt, lastActivityKind],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  await endAccess(memberId);
  liveEvents.memberChanged(memberId);
  console.log(`${LOG} member ${memberId} locked (${source}).`);
  return true;
}

// Clears the lock inside the caller's transaction; the 48 hours start again.
async function clearLock(client, memberId, via) {
  await client.query(
    `UPDATE member_locks
        SET unlocked_at = NOW(), unlocked_via = $2, token_hash = NULL
      WHERE member_id = $1 AND unlocked_at IS NULL`,
    [memberId, via],
  );
  const { rowCount } = await client.query(
    `UPDATE members
        SET locked_at = NULL, inactivity_reset_at = NOW(), inactivity_warned_at = NULL
      WHERE id = $1 AND locked_at IS NOT NULL`,
    [memberId],
  );
  return rowCount > 0;
}

// Emergency unlock (scripts/account-lock.js).
async function unlockMember(memberId, via = 'server') {
  const client = await db.connect();
  let unlocked = false;
  try {
    await client.query('BEGIN');
    unlocked = await clearLock(client, memberId, via);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  liveEvents.memberChanged(memberId);
  return unlocked;
}

/* ------------------------------------------------------------------ */
/* The unlock link                                                      */
/* ------------------------------------------------------------------ */

const INVALID_LINK = 'This unlock link is not valid any more. Use the link in the latest email.';

async function findByToken(token, queryable = db, lock = '') {
  if (typeof token !== 'string' || token.length < 30 || token.length > 100) {
    throw httpError(404, INVALID_LINK);
  }
  const { rows } = await queryable.query(
    `SELECT l.id, l.member_id, l.locked_at, l.last_activity_at, l.last_activity_kind,
            (l.token_expires_at <= NOW()) AS expired, m.name, m.email
       FROM member_locks l
       JOIN members m ON m.id = l.member_id
      WHERE l.token_hash = $1 AND l.unlocked_at IS NULL ${lock}`,
    [hashToken(token)],
  );
  if (!rows[0]) throw httpError(410, INVALID_LINK);
  return rows[0];
}

async function getLockInfo(token) {
  const row = await findByToken(token);
  return {
    name: row.name,
    email: row.email,
    locked_at: row.locked_at,
    last_activity_at: row.last_activity_at,
    last_activity: KIND_LABELS[row.last_activity_kind] || null,
    expired: row.expired,
  };
}

async function unlockByToken(token) {
  const client = await db.connect();
  let row;
  try {
    await client.query('BEGIN');
    row = await findByToken(token, client, 'FOR UPDATE OF l');
    if (row.expired) throw httpError(410, 'This unlock link has expired. Request a new one.');
    await clearLock(client, row.member_id, 'email');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  liveEvents.memberChanged(row.member_id);
  console.log(`${LOG} member ${row.member_id} unlocked (email link).`);
  return { success: true, name: row.name };
}

// Expired link: a new one goes to the same mailbox, never anywhere else.
async function requestNewLink(token) {
  const row = await findByToken(token);
  if (!row.expired) throw httpError(409, 'This link still works. Use it to unlock the account.');
  await db.query(
    'UPDATE member_locks SET mail_sent_at = NULL, mail_attempt_at = NULL WHERE id = $1 AND unlocked_at IS NULL',
    [row.id],
  );
  return { success: true };
}

/* ------------------------------------------------------------------ */
/* Mail                                                                 */
/* ------------------------------------------------------------------ */

function istTime(value) {
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value))} IST`;
}

// On an object so tests can swap it.
const delivery = {
  async sendUnlockMail(to, lock, url) {
    const mail = createMailTransport();
    if (!mail) throw new Error('MAIL_PASS is not set');

    const last = lock.last_activity_at
      ? `${KIND_LABELS[lock.last_activity_kind] || 'Activity'}, ${istTime(lock.last_activity_at)}`
      : 'None in the last 90 days';
    // One line only: a line break in a member's name could add lines (or a
    // link) of their own to this mail, or break the subject header.
    const name = String(lock.name || 'A member').replace(/\s+/g, ' ');
    const lines = [
      ['Member', `${name} (${lock.email})`],
      ['Last activity', last],
      ['Locked', istTime(lock.locked_at)],
    ];

    await mail.transport.sendMail({
      from: `Orbit <${mail.from}>`,
      to,
      subject: `Orbit account locked: ${name}`,
      text:
        `An Orbit account was locked because of inactivity.\n\n` +
        `${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n` +
        `Unlock it here: ${url}\n\n` +
        `The link works for ${LINK_DAYS} days. Anyone with this link can unlock the account, so don't forward it.`,
      html:
        `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172554;max-width:560px;margin:auto">` +
        `<h2>Account locked</h2>` +
        `<p>An Orbit account was locked because of inactivity.</p>` +
        `<table style="border-collapse:collapse">${lines
          .map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#64748b">${k}</td><td style="padding:4px 0"><b>${escapeHtml(v)}</b></td></tr>`)
          .join('')}</table>` +
        `<p><a href="${url}" style="display:inline-block;background:#625df5;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Unlock account</a></p>` +
        `<p style="color:#64748b;font-size:13px">The link works for ${LINK_DAYS} days. Anyone with this link can unlock the account, so don't forward it.</p>` +
        `</div>`,
    });
  },
};

/*
 * Sends the unlock mail of every open lock that has not been delivered yet.
 * Each row is claimed first, so two server processes can't both send it; a
 * failed one is tried again after MAIL_RETRY_MINUTES.
 */
async function sendPendingMails() {
  const to = unlockEmail();
  if (!to) return { sent: 0, failed: 0 };

  const { rows: claimed } = await db.query(
    `UPDATE member_locks l
        SET mail_attempt_at = NOW()
       FROM members m
      WHERE m.id = l.member_id
        AND l.unlocked_at IS NULL
        AND l.mail_sent_at IS NULL
        AND (l.mail_attempt_at IS NULL
             OR l.mail_attempt_at < NOW() - INTERVAL '${MAIL_RETRY_MINUTES} minutes')
      RETURNING l.id, l.locked_at, l.last_activity_at, l.last_activity_kind, m.name, m.email`,
  );

  const baseUrl = (process.env.APP_PUBLIC_URL || process.env.FRONTEND_URL || 'https://orbit.toruss.agency').replace(/\/$/, '');
  let sent = 0;

  for (const lock of claimed) {
    try {
      const token = crypto.randomBytes(32).toString('base64url');
      await db.query(
        `UPDATE member_locks
            SET token_hash = $2, token_expires_at = NOW() + INTERVAL '${LINK_DAYS} days'
          WHERE id = $1 AND unlocked_at IS NULL`,
        [lock.id, hashToken(token)],
      );
      // After "#": the browser never sends it to a server, so it is in no log.
      await delivery.sendUnlockMail(to, lock, `${baseUrl}/unlock#${token}`);
      await db.query('UPDATE member_locks SET mail_sent_at = NOW() WHERE id = $1', [lock.id]);
      sent += 1;
    } catch (err) {
      console.error(`${LOG} unlock mail for lock ${lock.id} failed, trying again in ${MAIL_RETRY_MINUTES} minutes:`, err.message);
    }
  }

  return { sent, failed: claimed.length - sent };
}

// A sign-in that was already running while the account was locked.
async function endLeftoverSessions() {
  const { rows } = await db.query(
    `SELECT DISTINCT r.member_id
       FROM refresh_tokens r
       JOIN members m ON m.id = r.member_id
      WHERE m.locked_at IS NOT NULL AND r.revoked_at IS NULL AND r.expires_at > NOW()`,
  );
  for (const row of rows) await endAccess(row.member_id);
}

/* ------------------------------------------------------------------ */
/* Automatic warning and lock                                           */
/* ------------------------------------------------------------------ */

// When automatic locking was switched on. A long gap starts it over.
async function touchEnabledAt() {
  const { rows } = await db.query(
    `INSERT INTO inactivity_lock_state (id, enabled_at, last_run_at) VALUES (1, NOW(), NOW())
     ON CONFLICT (id) DO UPDATE
        SET enabled_at = CASE
              WHEN inactivity_lock_state.last_run_at < NOW() - INTERVAL '${RESTART_AFTER_HOURS} hours'
              THEN NOW() ELSE inactivity_lock_state.enabled_at END,
            last_run_at = NOW()
     RETURNING enabled_at`,
  );
  return rows[0].enabled_at;
}

// options.now: Date used as "now" (tests).
async function runInactivityCheck(options = {}) {
  if (!autoLockEnabled()) return { warned: 0, locked: 0, skipped: 'off' };

  const now = options.now || new Date();
  const enabledAt = await touchEnabledAt();
  const clocks = await readClocks({ now, enabledAt });
  let warned = 0;
  let locked = 0;

  for (const m of clocks) {
    if (m.lock_exempt || !m.has_open_task || m.hours < WARN_HOURS) continue;

    try {
      const warnedAt = m.warned_at && new Date(m.warned_at) >= m.since ? m.warned_at : null;

      if (!warnedAt) {
        await db.query('UPDATE members SET inactivity_warned_at = $2 WHERE id = $1', [m.id, now]);
        await createNotification(
          m.id,
          '🛰️ Your Orbit signal is fading',
          `No activity for ${WARN_HOURS} hours. Update a task, log your time or send a message within ${LOCK_HOURS - WARN_HOURS} hours, or your account goes into sleep mode.`,
          {
            type: 'inactivity_warning',
            url: '/',
            eventKey: `inactivity-warning:${m.since.getTime()}`,
            tag: 'orbit-inactivity',
          },
          { push: { ttl: 12 * 60 * 60, urgency: 'high', topic: 'orbitinactivity' } },
        );
        warned += 1;
        continue;
      }

      if (
        m.hours >= LOCK_HOURS &&
        workingMs(warnedAt, now, m.daysOff) >= (LOCK_HOURS - WARN_HOURS) * HOUR_MS
      ) {
        const done = await lockMember(m.id, {
          source: 'auto',
          lastActivityAt: m.last_activity_at,
          lastActivityKind: m.last_activity_kind,
        });
        if (done) locked += 1;
      }
    } catch (err) {
      // One member's failure must not stop the others.
      console.error(`${LOG} check of member ${m.id} failed:`, err.message);
    }
  }

  if (warned || locked) console.log(`${LOG} ${warned} warned, ${locked} locked.`);
  return { warned, locked };
}

module.exports = {
  LOCK_REASON,
  LOCKED_MESSAGE,
  LOCK_HOURS,
  unlockEmail,
  autoLockEnabled,
  workingMs,
  readClocks,
  lockMember,
  unlockMember,
  getLockInfo,
  unlockByToken,
  requestNewLink,
  sendPendingMails,
  endLeftoverSessions,
  runInactivityCheck,
  delivery,
};
