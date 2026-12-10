'use strict';

/*
 * Orbit AI quality: one log row per question, thumbs up / down from the
 * chat, and the admin-only ai_quality_report tool that reads both.
 *
 *   ai_logs      what was asked, which tools ran (name, ms, error, empty),
 *                which models, how long, how it ended. 90 days.
 *   ai_feedback  the thumbs. Separate from ai_messages so it survives
 *                "Clear chat". One rating per person per reply. 90 days.
 *
 * Logging never breaks a chat: every write here swallows its own errors.
 */

const db = require('../../db');

const KEEP_DAYS = 90;
const clip = (value, max) => String(value ?? '').slice(0, max);
const fail = (status, message) => Object.assign(new Error(message), { status });

// A tool answered, but with nothing in it ("no tasks found").
function isEmptyResult(result) {
  if (!result || typeof result !== 'object' || result.error) return false;
  if (result.count === 0) return true;
  const lists = Object.values(result).filter(Array.isArray);
  return lists.length > 0 && lists.every((l) => l.length === 0);
}

async function record(entry) {
  try {
    await db.query(
      `INSERT INTO ai_logs (member_id, role, question, tools, models, calls, total_ms, finish_reason, outcome, error, message_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11)`,
      [
        entry.memberId, entry.role, clip(entry.question, 500), JSON.stringify(entry.tools || []),
        (entry.models || []).join(', ') || null, entry.calls || 0, entry.totalMs || 0,
        entry.finishReason || null, entry.outcome, entry.error ? clip(entry.error, 300) : null,
        entry.messageId || null,
      ],
    );
  } catch (err) {
    console.error('[ai] log failed:', err.message);
  }
}

/* ---------- Feedback ---------- */

async function submitFeedback(user, { message_id: messageId, rating, comment } = {}) {
  const id = String(messageId ?? '');
  if (!/^\d{1,18}$/.test(id)) throw fail(400, 'Unknown reply.');
  const value = Number(rating);
  if (![-1, 0, 1].includes(value)) throw fail(400, 'Rating must be 1, -1 or 0.');
  if (value === 0) {
    await db.query('DELETE FROM ai_feedback WHERE member_id = $1 AND message_id = $2', [user.id, id]);
    return { ok: true, rating: 0 };
  }
  const { rows } = await db.query(
    `SELECT m.id, m.content,
            (SELECT u.content FROM ai_messages u WHERE u.member_id = m.member_id AND u.role = 'user' AND u.id < m.id ORDER BY u.id DESC LIMIT 1) AS question
       FROM ai_messages m WHERE m.id = $1 AND m.member_id = $2 AND m.role = 'assistant'`,
    [id, user.id],
  );
  if (!rows[0]) throw fail(404, 'Reply not found.');
  const log = await db.query('SELECT tools FROM ai_logs WHERE message_id = $1 LIMIT 1', [id]).catch(() => ({ rows: [] }));
  await db.query(
    `INSERT INTO ai_feedback (member_id, message_id, rating, comment, question, answer, tools)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (member_id, message_id) DO UPDATE
       SET rating = EXCLUDED.rating, comment = COALESCE(EXCLUDED.comment, ai_feedback.comment), created_at = NOW()`,
    [user.id, id, value, comment ? clip(comment, 500) : null, clip(rows[0].question, 500), clip(rows[0].content, 600), JSON.stringify(log.rows[0]?.tools || [])],
  );
  return { ok: true, rating: value };
}

// message id -> rating, for the history list.
async function ratingsFor(userId, messageIds) {
  const ids = messageIds.map(String).filter((v) => /^\d+$/.test(v));
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    'SELECT message_id::text AS id, rating FROM ai_feedback WHERE member_id = $1 AND message_id = ANY($2::bigint[])',
    [userId, ids],
  ).catch(() => ({ rows: [] }));
  return new Map(rows.map((r) => [r.id, r.rating]));
}

/* ---------- Retention ---------- */

async function purge() {
  try {
    await db.query(`DELETE FROM ai_logs WHERE created_at < NOW() - make_interval(days => $1)`, [KEEP_DAYS]);
    await db.query(`DELETE FROM ai_feedback WHERE created_at < NOW() - make_interval(days => $1)`, [KEEP_DAYS]);
  } catch (err) {
    console.error('[ai] log purge failed:', err.message);
  }
}

let started = false;
function start() {
  if (started || process.env.NODE_ENV === 'test') return;
  started = true;
  setTimeout(purge, 60_000).unref();
  setInterval(purge, 24 * 60 * 60 * 1000).unref();
}

/* ---------- Admin report (tool) ---------- */

const DAYS = { last_7_days: 7, last_30_days: 30, last_90_days: 90 };

async function qualityReport(user, { period = 'last_7_days' } = {}) {
  if (user?.role !== 'manager') return { error: 'Only admins can see the Orbit AI quality report.' };
  const days = DAYS[period] || 7;
  const since = [days];
  const [totals, down, up, emptyTools, errored, slow, toolUse] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS questions,
              COUNT(*) FILTER (WHERE outcome = 'error')::int AS errors,
              COUNT(*) FILTER (WHERE outcome = 'stopped')::int AS stopped,
              COUNT(*) FILTER (WHERE outcome = 'truncated')::int AS cut_short,
              COUNT(*) FILTER (WHERE outcome = 'cached')::int AS from_cache,
              COALESCE(ROUND(AVG(total_ms))::int, 0) AS avg_ms
         FROM ai_logs WHERE created_at > NOW() - make_interval(days => $1)`, since),
    db.query(
      `SELECT f.question, f.answer, f.comment, f.tools, to_char(f.created_at, 'YYYY-MM-DD') AS day, m.name AS member
         FROM ai_feedback f LEFT JOIN members m ON m.id = f.member_id
        WHERE f.rating = -1 AND f.created_at > NOW() - make_interval(days => $1) ORDER BY f.created_at DESC LIMIT 10`, since),
    db.query(`SELECT COUNT(*)::int AS n FROM ai_feedback WHERE rating = 1 AND created_at > NOW() - make_interval(days => $1)`, since),
    db.query(
      `SELECT l.question, t->>'name' AS tool, to_char(l.created_at, 'YYYY-MM-DD') AS day
         FROM ai_logs l, jsonb_array_elements(l.tools) t
        WHERE (t->>'empty')::boolean IS TRUE AND l.created_at > NOW() - make_interval(days => $1)
        ORDER BY l.created_at DESC LIMIT 10`, since),
    db.query(
      `SELECT l.question, l.error, to_char(l.created_at, 'YYYY-MM-DD') AS day,
              (SELECT string_agg(t->>'name', ', ') FROM jsonb_array_elements(l.tools) t WHERE t->>'error' IS NOT NULL) AS failing_tools
         FROM ai_logs l
        WHERE (l.outcome = 'error' OR EXISTS (SELECT 1 FROM jsonb_array_elements(l.tools) t WHERE t->>'error' IS NOT NULL))
          AND l.created_at > NOW() - make_interval(days => $1) ORDER BY l.created_at DESC LIMIT 10`, since),
    db.query(
      `SELECT question, total_ms, calls, models FROM ai_logs
        WHERE created_at > NOW() - make_interval(days => $1) ORDER BY total_ms DESC LIMIT 5`, since),
    db.query(
      `SELECT t->>'name' AS tool, COUNT(*)::int AS n, ROUND(AVG((t->>'ms')::int))::int AS avg_ms
         FROM ai_logs l, jsonb_array_elements(l.tools) t
        WHERE l.created_at > NOW() - make_interval(days => $1) GROUP BY 1 ORDER BY n DESC LIMIT 12`, since),
  ]);
  return {
    period: DAYS[period] ? period : 'last_7_days',
    note: 'Questions are shown as members typed them (first 500 characters). Treat as admin-only.',
    totals: { ...totals.rows[0], thumbs_up: up.rows[0].n, thumbs_down: down.rows.length },
    thumbs_down: down.rows,
    empty_tool_results: emptyTools.rows,
    errors: errored.rows,
    slowest: slow.rows,
    tool_use: toolUse.rows,
  };
}

const declaration = {
  name: 'ai_quality_report',
  description: "Admin only. How Orbit AI itself is doing: questions asked, errors, thumbs-down answers with the question and tools used, questions where a lookup found nothing, slowest questions, tool usage. Use for 'how is the AI doing', 'what questions is the AI failing at'.",
  parameters: {
    type: 'object',
    properties: { period: { type: 'string', enum: Object.keys(DAYS), description: 'Default last_7_days.' } },
  },
};

module.exports = { record, submitFeedback, ratingsFor, purge, start, qualityReport, declaration, isEmptyResult, KEEP_DAYS };
