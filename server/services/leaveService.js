const db = require("../db");

/*
 * Leave days and company holidays.
 *
 * leave_days: one row per member per day. member_id NULL is a company
 * holiday that counts for everyone. Managers mark and remove them (Member
 * activity -> Leave). A leave or holiday day never breaks a work streak and
 * never adds to one (see ActivityHeatmap.jsx and utils/streakMilestones.js),
 * and a member on leave is not listed as idle.
 *
 * Sundays are the weekly day off already, so ranges skip them.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 93;
const NOTE_MAX = 200;
const MAX_MEMBERS = 100;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function readDay(value, label) {
  const text = String(value ?? "");
  const date = new Date(`${text}T00:00:00Z`);
  if (!DATE_RE.test(text) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw httpError(400, `${label} is not a valid date.`);
  }
  return text;
}

// Every non-Sunday day from..to inclusive.
function expandDays(from, to) {
  const out = [];
  const end = new Date(`${to}T00:00:00Z`);
  for (let d = new Date(`${from}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const COLUMNS = `
  l.id, l.member_id, m.name AS member_name,
  to_char(l.leave_date, 'YYYY-MM-DD') AS leave_date,
  l.note, l.created_at,
  (l.member_id IS NULL) AS is_holiday
`;

// Manager list. from / to are optional YYYY-MM-DD limits.
async function listLeaves({ from = null, to = null } = {}) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS}
       FROM leave_days l
       LEFT JOIN members m ON m.id = l.member_id
      WHERE ($1::date IS NULL OR l.leave_date >= $1::date)
        AND ($2::date IS NULL OR l.leave_date <= $2::date)
      ORDER BY l.leave_date, m.name NULLS FIRST
      LIMIT 3000`,
    [from, to],
  );
  return { leaves: rows };
}

/*
 * body: { from, to?, member_ids?: [], holiday?: true, note? }
 * holiday=true adds a company holiday; otherwise member_ids are required.
 */
async function addLeave(user, body = {}) {
  const from = readDay(body.from, "Start date");
  const to = body.to ? readDay(body.to, "End date") : from;
  if (to < from) throw httpError(400, "The end date is before the start date.");

  const days = expandDays(from, to);
  if (!days.length) throw httpError(400, "Those days are all Sundays, which are already off.");
  if (days.length > MAX_RANGE_DAYS) throw httpError(400, `Choose at most ${MAX_RANGE_DAYS} days at a time.`);

  const note = String(body.note ?? "").trim();
  if (note.length > NOTE_MAX) throw httpError(400, `Keep the note under ${NOTE_MAX} characters.`);

  const holiday = body.holiday === true;
  const memberIds = holiday
    ? []
    : [...new Set((Array.isArray(body.member_ids) ? body.member_ids : []).map(String))];

  if (!holiday) {
    if (!memberIds.length) throw httpError(400, "Choose at least one member.");
    if (memberIds.length > MAX_MEMBERS) throw httpError(400, "Too many members selected.");
  }

  const client = await db.connect();
  let added = 0;
  try {
    await client.query("BEGIN");

    if (holiday) {
      const r = await client.query(
        `INSERT INTO leave_days (member_id, leave_date, note, created_by)
         SELECT NULL, d::date, $2, $3 FROM UNNEST($1::text[]) AS d
         ON CONFLICT (leave_date, COALESCE(member_id::text, '')) DO NOTHING`,
        [days, note || null, user.id],
      );
      added = r.rowCount;
    } else {
      const { rows: found } = await client.query(
        `SELECT id FROM members WHERE id::text = ANY($1::text[]) AND active = true`,
        [memberIds],
      );
      if (found.length !== memberIds.length) {
        throw httpError(400, "One of the selected members is not active.");
      }
      const r = await client.query(
        `INSERT INTO leave_days (member_id, leave_date, note, created_by)
         SELECT m.id, d::date, $2, $3
           FROM members m
           CROSS JOIN UNNEST($1::text[]) AS d
          WHERE m.id::text = ANY($4::text[])
         ON CONFLICT (leave_date, COALESCE(member_id::text, '')) DO NOTHING`,
        [days, note || null, user.id, memberIds],
      );
      added = r.rowCount;
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return { added, skipped: days.length * (holiday ? 1 : memberIds.length) - added };
}

async function removeLeaves(ids) {
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean).slice(0, 500);
  if (!list.length) throw httpError(400, "Nothing to remove.");
  const r = await db.query(`DELETE FROM leave_days WHERE id::text = ANY($1::text[])`, [list]);
  return { removed: r.rowCount };
}

// The member's own days off plus company holidays, for the heatmap.
async function getDaysOff(memberId, from, to) {
  const { rows } = await db.query(
    `SELECT to_char(l.leave_date, 'YYYY-MM-DD') AS day,
            (l.member_id IS NULL) AS is_holiday,
            l.note
       FROM leave_days l
      WHERE (l.member_id IS NULL OR l.member_id::text = $1::text)
        AND l.leave_date >= $2::date
        AND l.leave_date <= $3::date
      ORDER BY l.leave_date`,
    [String(memberId), from, to],
  );
  return rows;
}

module.exports = { listLeaves, addLeave, removeLeaves, getDaysOff };
