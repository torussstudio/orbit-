// Orbit Wrapped: READ-ONLY stats export. Run from the server folder:  node scripts/wrapped-export.js
// Only aggregates are exported (no emails, passwords, comment text). Output: scripts/wrapped-data.json
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");

const TZ = "Asia/Kolkata";
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  max: 1,
});

const queries = {
  members: `SELECT id::text AS id, name, role, created_at FROM members WHERE active = true ORDER BY name`,
  tasks: `
    SELECT m.id::text AS id,
      COUNT(*) AS assigned,
      COUNT(*) FILTER (WHERE t.stage = 'Done') AS done,
      COUNT(*) FILTER (WHERE t.parent_task_id IS NULL) AS main_tasks,
      COUNT(*) FILTER (WHERE t.priority IN ('high','critical') AND t.stage = 'Done') AS big_done,
      COALESCE(SUM(t.rework_count),0) AS rework,
      COALESCE(SUM(t.time_taken),0) AS time_taken_raw,
      COUNT(*) FILTER (WHERE t.stage <> 'Done' AND t.due_date < CURRENT_DATE) AS overdue_open
    FROM members m
    JOIN task_assignees ta ON ta.member_id = m.id
    JOIN tasks t ON t.id = ta.task_id
    GROUP BY m.id`,
  comments: `
    SELECT author_id::text AS id, COUNT(*) AS comments, ROUND(AVG(char_length(content))) AS avg_len,
      MAX(char_length(content)) AS longest
    FROM task_comments GROUP BY author_id`,
  activity: `
    SELECT actor_id::text AS id, COUNT(*) AS actions,
      MIN(created_at) AS first_at, MAX(created_at) AS last_at
    FROM task_activity GROUP BY actor_id`,
  busiest_hour: `
    SELECT DISTINCT ON (actor_id) actor_id::text AS id,
      EXTRACT(HOUR FROM created_at AT TIME ZONE '${TZ}')::int AS hour, COUNT(*) AS n
    FROM task_activity WHERE actor_id IS NOT NULL
    GROUP BY actor_id, hour ORDER BY actor_id, n DESC`,
  busiest_day: `
    SELECT DISTINCT ON (actor_id) actor_id::text AS id,
      TRIM(TO_CHAR(created_at AT TIME ZONE '${TZ}', 'Day')) AS weekday, COUNT(*) AS n
    FROM task_activity WHERE actor_id IS NOT NULL
    GROUP BY actor_id, weekday ORDER BY actor_id, n DESC`,
  chat_messages: `SELECT sender_id::text AS id, COUNT(*) AS chat_msgs FROM messages WHERE deleted_at IS NULL GROUP BY sender_id`,
  team_totals: `
    SELECT (SELECT COUNT(*) FROM members WHERE active) AS members,
           (SELECT COUNT(*) FROM projects) AS projects,
           (SELECT COUNT(*) FROM tasks) AS tasks,
           (SELECT COUNT(*) FROM tasks WHERE stage='Done') AS tasks_done,
           (SELECT COUNT(*) FROM task_comments) AS comments`,
};

(async () => {
  const client = await pool.connect();
  const out = {};
  try {
    await client.query("BEGIN READ ONLY");
    for (const [k, sql] of Object.entries(queries)) {
      try { out[k] = (await client.query(sql)).rows; }
      catch (e) { out[k] = null; console.warn(`skipped ${k}: ${e.message}`); await client.query("ROLLBACK"); await client.query("BEGIN READ ONLY"); }
    }
    await client.query("ROLLBACK");
  } finally { client.release(); await pool.end(); }
  out.generated_at = new Date().toISOString();
  const file = path.join(__dirname, "wrapped-data.json");
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log("Wrote", file, "| members:", out.members?.length);
})().catch((e) => { console.error("Failed:", e.message); process.exit(1); });
