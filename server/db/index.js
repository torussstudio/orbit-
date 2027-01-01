const { Pool } = require("pg");

// Kept deliberately small: Supabase's session-mode pooler on this plan
// caps total simultaneous connections at 15 — shared across this local
// dev server, production, and anything else pointed at the same
// DATABASE_URL. Leaving max low here means one crash-restart loop can't
// eat the whole budget on its own.
//
// Unused connections are kept for 5 minutes by default
// (DB_POOL_IDLE_TIMEOUT_MS). With the old 30 s, a quiet moment closed every
// connection and the next request had to open a new one through the pooler
// (about 200 ms extra).
const DEFAULT_IDLE_TIMEOUT_MS = 300000;

function readIdleTimeout() {
  const value = Number.parseInt(process.env.DB_POOL_IDLE_TIMEOUT_MS, 10);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_IDLE_TIMEOUT_MS;
}

/*
 * TLS to Postgres.
 *
 * DB_SSL=true turns TLS on. By default the server certificate is NOT
 * verified (as before, so nothing breaks), which means a man-in-the-middle
 * on the network path could read or alter queries. To verify it:
 *   - DB_SSL_CA: the provider's CA certificate (PEM text, or a path to a
 *     .pem file), or
 *   - DB_SSL_REJECT_UNAUTHORIZED=true: verify against the system CAs
 *     (works for providers with a publicly trusted certificate).
 */
function buildSslConfig() {
  if (process.env.DB_SSL !== "true") return false;

  const ca = (process.env.DB_SSL_CA || "").trim();

  if (ca) {
    const fs = require("fs");
    const pem =
      ca.includes("BEGIN CERTIFICATE") ? ca.replace(/\\n/g, "\n") : fs.readFileSync(ca, "utf8");
    return { ca: pem, rejectUnauthorized: true };
  }

  if (process.env.DB_SSL_REJECT_UNAUTHORIZED === "true") {
    return { rejectUnauthorized: true };
  }

  console.warn(
    "[db] TLS certificate is not verified. Set DB_SSL_CA or DB_SSL_REJECT_UNAUTHORIZED=true.",
  );
  return { rejectUnauthorized: false };
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: buildSslConfig(),
  max: 5,
  idleTimeoutMillis: readIdleTimeout(),
  connectionTimeoutMillis: 5000,
});

pool.on("error", (err) => {
  // A background/idle client erroring out (e.g. the pooler dropping a
  // connection) would otherwise crash the whole process — log it and
  // let the pool recover instead.
  console.error("[db] Unexpected pg pool error:", err.message);
});

// Release every connection back to Supabase on shutdown — including
// nodemon's restart signal — instead of leaving them dangling until the
// pooler's own idle-timeout eventually reaps them.
async function shutdownPool(signal) {
  try {
    await pool.end();
    console.log(`[db] Pool closed cleanly on ${signal}.`);
  } catch (err) {
    console.error(`[db] Error closing pool on ${signal}:`, err.message);
  } finally {
    process.exit(0);
  }
}
if (!process.env.VERCEL) {
  process.on("SIGINT", () => shutdownPool("SIGINT"));
  process.on("SIGTERM", () => shutdownPool("SIGTERM"));
  process.once("SIGUSR2", () => shutdownPool("SIGUSR2"));
}

// ---------------------------------------------------------------------
// Migration tracking — every one-time backfill/data-migration below is
// gated on this table so it runs exactly once, ever, instead of being
// replayed (with a full-table scan) on every single server boot.
// ---------------------------------------------------------------------
async function ensureMigrationsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY,
      run_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function hasMigrationRun(name) {
  const { rows } = await pool.query(
    `SELECT 1 FROM schema_migrations WHERE name = $1`,
    [name],
  );
  return rows.length > 0;
}

async function markMigrationRun(name) {
  await pool.query(
    `INSERT INTO schema_migrations (name, run_at) VALUES ($1, NOW())
     ON CONFLICT (name) DO NOTHING`,
    [name],
  );
}

// Run a one-time migration exactly once, tracked by name.
async function runOnce(name, fn) {
  if (await hasMigrationRun(name)) {
    return;
  }
  await fn();
  await markMigrationRun(name);
}

async function getColumnType(tableName, columnName = "id") {
  const { rows } = await pool.query(
    `
      SELECT udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = $1
        AND column_name = $2
      LIMIT 1
    `,
    [tableName, columnName],
  );

  if (!rows[0]) {
    return null;
  }

  return rows[0].udt_name === "uuid" ? "uuid" : "integer";
}

async function constraintExists(tableName, constraintName) {
  const { rows } = await pool.query(
    `
      SELECT 1
      FROM information_schema.table_constraints
      WHERE table_schema = 'public'
        AND table_name = $1
        AND constraint_name = $2
      LIMIT 1
    `,
    [tableName, constraintName],
  );

  return Boolean(rows[0]);
}

function idDefinition(idType) {
  return idType === "uuid"
    ? "UUID PRIMARY KEY DEFAULT gen_random_uuid()"
    : "INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY";
}

function refType(idType) {
  return idType === "uuid" ? "UUID" : "INTEGER";
}

function arrayType(idType) {
  return idType === "uuid" ? "UUID[]" : "INTEGER[]";
}

async function ensureColumn(tableName, columnDefinition) {
  await pool.query(
    `ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS ${columnDefinition}`,
  );
}


async function ensureConstraint(tableName, constraintName, sql) {
  if (await constraintExists(tableName, constraintName)) {
    return;
  }

  await pool.query(sql);
}

const initDB = async () => {
  await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
  await ensureMigrationsTable();

  // id-type detection — still runs each boot (cheap, indexed lookups),
  // but only until every table has a resolvable id type; once
  // getColumnType stops returning null for these, this is effectively
  // free (single-row indexed reads against information_schema).
  const defaultIdType =
    (await getColumnType("members")) ||
    (await getColumnType("projects")) ||
    "uuid";
  const memberIdType = (await getColumnType("members")) || defaultIdType;
  const projectIdType = (await getColumnType("projects")) || defaultIdType;
  const taskIdType = (await getColumnType("tasks")) || defaultIdType;
  const clusterIdType = (await getColumnType("clusters")) || defaultIdType;
  const credentialClusterIdType =
    (await getColumnType("credential_clusters")) || defaultIdType;
  const knowledgeFolderIdType =
    (await getColumnType("knowledge_folders")) || defaultIdType;
  const calendarEventIdType =
    (await getColumnType("calendar_events")) || defaultIdType;
  const followupIdType =
    (await getColumnType("project_followups")) || defaultIdType;
  const leaveDayIdType =
    (await getColumnType("leave_days")) || defaultIdType;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS members (
      id ${idDefinition(memberIdType)},
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL CHECK (role IN ('manager', 'member')),
      birthday DATE,
      skills TEXT[],
      active BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Profile columns — added progressively, safe to re-run
  await ensureColumn("members", "phone VARCHAR(50)");
  await ensureColumn("members", "location VARCHAR(255)");
  await ensureColumn("members", "bio TEXT");
  // Chat "last seen" (services/presence.js).
  await ensureColumn("members", "last_seen_at TIMESTAMPTZ");
  await ensureColumn("members", "avatar_url TEXT");
  await ensureColumn("members", "onboarding_pending BOOLEAN NOT NULL DEFAULT false");
  // Inactivity lock (services/accountLockService.js).
  await ensureColumn("members", "locked_at TIMESTAMPTZ");
  await ensureColumn("members", "lock_exempt BOOLEAN NOT NULL DEFAULT false");
  await ensureColumn("members", "inactivity_reset_at TIMESTAMPTZ");
  await ensureColumn("members", "inactivity_warned_at TIMESTAMPTZ");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_locks (
      id BIGSERIAL PRIMARY KEY,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      source VARCHAR(20) NOT NULL,
      locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_activity_at TIMESTAMPTZ,
      last_activity_kind TEXT,
      token_hash CHAR(64) UNIQUE,
      token_expires_at TIMESTAMPTZ,
      mail_attempt_at TIMESTAMPTZ,
      mail_sent_at TIMESTAMPTZ,
      unlocked_at TIMESTAMPTZ,
      unlocked_via VARCHAR(20)
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS member_locks_one_open
    ON member_locks (member_id) WHERE unlocked_at IS NULL
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inactivity_lock_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled_at TIMESTAMPTZ NOT NULL,
      last_run_at TIMESTAMPTZ NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_invitations (
      id ${idDefinition(memberIdType)},
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL CHECK (role IN ('manager', 'member')),
      birthday DATE,
      skills TEXT[],
      token_hash CHAR(64) UNIQUE NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'approved', 'rejected', 'expired')),
      created_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      accepted_at TIMESTAMPTZ,
      decided_at TIMESTAMPTZ,
      decided_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_member_invitations_status ON member_invitations(status, created_at DESC)`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_member_invitations_open_email ON member_invitations(LOWER(email)) WHERE status IN ('pending','accepted')`);

  await pool.query(`
  CREATE TABLE IF NOT EXISTS refresh_tokens (
    id ${idDefinition(defaultIdType)},
    member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
    session_id UUID,
    jti TEXT UNIQUE NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    replaced_by TEXT,
    revoke_reason TEXT,
    user_agent TEXT,
    ip_address TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )
`);

  await ensureColumn("refresh_tokens", "session_id UUID");
  // Used for "first seen" / "last active" in the Active sessions list.
  // Already in the CREATE TABLE above; this only covers a table that was
  // created before the column was there. No-op otherwise.
  await ensureColumn("refresh_tokens", "created_at TIMESTAMPTZ DEFAULT NOW()");

  // Forgot password codes (services/passwordResetService.js). Only an HMAC of
  // the 6-digit code is kept. used_at is set when the code is used or closed
  // (a newer code was sent / the password was changed). Rows older than a day
  // are deleted when the next code is requested.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      id ${idDefinition(defaultIdType)},
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      code_hash CHAR(64) NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used_at TIMESTAMPTZ,
      requested_ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_password_reset_codes_member ON password_reset_codes(member_id, created_at DESC)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS projects (
      id ${idDefinition(projectIdType)},
      name VARCHAR(255) NOT NULL,
      client_name VARCHAR(255),
      description TEXT,
      status VARCHAR(30) DEFAULT 'active' CHECK (status IN ('active', 'on_hold', 'completed', 'archived')),
      start_date DATE,
      end_date DATE,
      custom_stages JSONB DEFAULT '["Todo","In Progress","In Review","Done"]',
      created_by ${refType(memberIdType)} REFERENCES members(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_members (
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
      PRIMARY KEY (project_id, member_id)
    )
  `);

  // Drag-and-drop project ordering. Backfill gives every existing
  // project a stable initial position (newest first, matching the old
  // created_at DESC sort) so the very first render after this migration
  // looks identical to before — nothing visibly jumps around.
  // Tracked in schema_migrations so this full-table window-function
  // scan runs exactly once, not on every boot.
  await ensureColumn("projects", "sort_order INTEGER");
  await runOnce("backfill_projects_sort_order", async () => {
    await pool.query(`
      UPDATE projects SET sort_order = ranked.rn
      FROM (
        SELECT id, ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rn
        FROM projects
      ) ranked
      WHERE projects.id = ranked.id AND projects.sort_order IS NULL
    `);
  });

  // Optional external links shown as buttons on the project card/details page.
  // Nullable and idempotent (ADD COLUMN IF NOT EXISTS), so safe on every boot
  // and on fresh databases.
  await ensureColumn("projects", "milanote_url TEXT");
  await ensureColumn("projects", "docs_url TEXT");

  // Trash: set when a project is moved to trash, cleared on restore.
  // Projects trashed more than 7 days ago are purged by projectService.
  await ensureColumn("projects", "trashed_at TIMESTAMPTZ");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_projects_trashed_at
    ON projects (trashed_at) WHERE trashed_at IS NOT NULL
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS clusters (
      id ${idDefinition(clusterIdType)},
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      description TEXT,
      status VARCHAR(30) DEFAULT 'draft' CHECK (status IN ('draft','in_review','approved','needs_rework','completed')),
      rework_count INTEGER DEFAULT 0,
      target_date DATE,
      created_by ${refType(memberIdType)} REFERENCES members(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await ensureColumn("clusters", "description TEXT");
  await ensureColumn("clusters", "target_date DATE");
  await ensureColumn("clusters", `created_by ${refType(memberIdType)}`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id ${idDefinition(taskIdType)},
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      cluster_id ${refType(clusterIdType)} REFERENCES clusters(id) ON DELETE CASCADE,
      title VARCHAR(500) NOT NULL,
      description TEXT,
      assignee_id ${refType(memberIdType)} REFERENCES members(id),
      priority VARCHAR(20) DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
      stage VARCHAR(100) DEFAULT 'Todo',
      due_date DATE,
      created_by ${refType(memberIdType)} REFERENCES members(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await ensureColumn(
    "tasks",
    `parent_task_id ${refType(taskIdType)} REFERENCES tasks(id) ON DELETE CASCADE`,
  );

  // Multi-assignee support: a task/subtask can now have several people
  // assigned. tasks.assignee_id is kept around (unused going forward) so
  // nothing that reads it directly breaks; this table is the source of
  // truth from here on.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_assignees (
      task_id ${refType(taskIdType)} REFERENCES tasks(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, member_id)
    )
  `);

  // When the member got the task. Rows from before this column get the time
  // it was added (the real date was never saved).
  await ensureColumn("task_assignees", "assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()");

  // One-time backfill: carry every existing single-assignee task over into
  // the new table. Tracked so it runs once instead of scanning `tasks`
  // (with an ON CONFLICT no-op per row) on every boot.
  await runOnce("backfill_task_assignees", async () => {
    await pool.query(`
      INSERT INTO task_assignees (task_id, member_id)
      SELECT id, assignee_id FROM tasks WHERE assignee_id IS NOT NULL
      ON CONFLICT DO NOTHING
    `);
  });

  // Used by every task update (time tracking + rework counter) but never
  // created here, so a fresh database couldn't update tasks. No-op on
  // databases that already have them.
  await ensureColumn("tasks", "time_taken INTEGER");
  await ensureColumn("tasks", "rework_count INTEGER DEFAULT 0");

  // Drag-and-drop task ordering within a board column (and moving a card
  // between columns). Backfill preserves the current created_at DESC
  // order per (project, stage) column so nothing visibly reshuffles the
  // first time this runs. Tracked — this is a per-partition window-
  // function scan over all tasks, too expensive to repeat every boot.
  await ensureColumn("tasks", "sort_order INTEGER");
  await runOnce("backfill_tasks_sort_order", async () => {
    await pool.query(`
      UPDATE tasks SET sort_order = ranked.rn
      FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id, stage ORDER BY created_at DESC) AS rn
        FROM tasks
      ) ranked
      WHERE tasks.id = ranked.id AND tasks.sort_order IS NULL
    `);
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_comments (
      id ${idDefinition(defaultIdType)},
      task_id ${refType(taskIdType)} REFERENCES tasks(id) ON DELETE CASCADE,
      author_id ${refType(memberIdType)} REFERENCES members(id),
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_activity (
      id ${idDefinition(defaultIdType)},
      task_id ${refType(taskIdType)} REFERENCES tasks(id) ON DELETE CASCADE,
      actor_id ${refType(memberIdType)} REFERENCES members(id),
      action VARCHAR(255),
      meta JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS cluster_reviews (
      id ${idDefinition(defaultIdType)},
      cluster_id ${refType(clusterIdType)} REFERENCES clusters(id) ON DELETE CASCADE,
      reviewer_id ${refType(memberIdType)} REFERENCES members(id),
      decision VARCHAR(20) CHECK (decision IN ('approved','needs_rework')),
      notes TEXT,
      rework_task_ids ${arrayType(taskIdType)},
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_clusters (
      id ${idDefinition(credentialClusterIdType)},
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      visibility VARCHAR(10) DEFAULT 'private' CHECK (visibility IN ('private','public')),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_entries (
      id ${idDefinition(defaultIdType)},
      cluster_id ${refType(credentialClusterIdType)} REFERENCES credential_clusters(id) ON DELETE CASCADE,
      label VARCHAR(255) NOT NULL,
      value TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS knowledge_folders (
      id ${idDefinition(knowledgeFolderIdType)},
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      parent_id ${refType(knowledgeFolderIdType)} REFERENCES knowledge_folders(id),
      name VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS knowledge_files (
      id ${idDefinition(defaultIdType)},
      folder_id ${refType(knowledgeFolderIdType)} REFERENCES knowledge_folders(id) ON DELETE CASCADE,
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      name VARCHAR(500) NOT NULL,
      file_url TEXT NOT NULL,
      file_size INTEGER,
      mime_type VARCHAR(100),
      uploaded_by ${refType(memberIdType)} REFERENCES members(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS knowledge_notes (
      id ${idDefinition(defaultIdType)},
      folder_id ${refType(knowledgeFolderIdType)} REFERENCES knowledge_folders(id) ON DELETE CASCADE,
      project_id ${refType(projectIdType)} REFERENCES projects(id) ON DELETE CASCADE,
      title VARCHAR(500) NOT NULL,
      content TEXT,
      created_by ${refType(memberIdType)} REFERENCES members(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Project follow-ups: separate from tasks (no task link). Created by a
  // manager and assigned to one or more active members (any member, not only
  // people on the project). services/followupService.js
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_followups (
      id ${idDefinition(followupIdType)},
      project_id ${refType(projectIdType)} NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      note TEXT,
      due_date DATE NOT NULL,
      status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
      outcome TEXT,
      completed_at TIMESTAMPTZ,
      completed_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      created_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_followup_assignees (
      followup_id ${refType(followupIdType)} REFERENCES project_followups(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
      PRIMARY KEY (followup_id, member_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_project_followups_project
    ON project_followups (project_id, status, due_date)
  `);
  // When someone was added (sidebar badge). Added without the default first,
  // so rows from before stay empty instead of looking newly assigned.
  await ensureColumn("project_followup_assignees", "assigned_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE project_followup_assignees ALTER COLUMN assigned_at SET DEFAULT NOW()");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_project_followup_assignees_member
    ON project_followup_assignees (member_id)
  `);

  // Repeating follow-ups. The series holds what the next one will look like;
  // every date creates its own row in project_followups, so each day keeps
  // its own done mark and note. next_date is the next day to create.
  // ended_at: repeating was stopped. The row stays, so the follow-ups already
  // created keep their shared history.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_followup_series (
      id ${idDefinition(followupIdType)},
      project_id ${refType(projectIdType)} NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      note TEXT,
      frequency_days INTEGER CHECK (frequency_days IN (1, 2, 3, 4, 5, 7)),
      assignee_ids TEXT[] NOT NULL,
      next_date DATE NOT NULL,
      created_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  // Repeats either every frequency_days days or on chosen weekdays
  // (1 = Monday ... 7 = Sunday); the other one is NULL.
  await ensureColumn("project_followup_series", "weekdays INTEGER[]");
  await ensureColumn("project_followup_series", "ended_at TIMESTAMPTZ");
  // Last day it may repeat on (NULL = until completed).
  await ensureColumn("project_followup_series", "end_date DATE");
  // Completed as a whole: when, by whom, with which note, and the day that
  // was closed with it (so reopening can bring that day back).
  await ensureColumn("project_followup_series", "finished_at TIMESTAMPTZ");
  await ensureColumn(
    "project_followup_series",
    `finished_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL`,
  );
  await ensureColumn("project_followup_series", "finished_note TEXT");
  await ensureColumn("project_followup_series", `finished_day ${refType(followupIdType)}`);
  await pool.query("ALTER TABLE project_followup_series ALTER COLUMN frequency_days DROP NOT NULL");
  await ensureColumn(
    "project_followups",
    `series_id ${refType(followupIdType)} REFERENCES project_followup_series(id) ON DELETE SET NULL`,
  );
  // Set on a missed day closed when a later day of the series was marked
  // done: the id of that later follow-up. NULL = not missed.
  await ensureColumn("project_followups", `missed_with ${refType(followupIdType)}`);
  // A member's completion needs an admin's approval. Kept on the day it was
  // asked from; state: waiting / returned / approved.
  await ensureColumn("project_followups", "approval_state VARCHAR(16)");
  await ensureColumn("project_followups", "approval_note TEXT");
  await ensureColumn("project_followups", "approval_at TIMESTAMPTZ");
  await ensureColumn("project_followups", "approval_feedback TEXT");
  await ensureColumn("project_followups", "approval_handled_at TIMESTAMPTZ");
  await ensureColumn(
    "project_followups",
    `approval_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL`,
  );
  await ensureColumn(
    "project_followups",
    `approval_handled_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL`,
  );
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_project_followups_series
    ON project_followups (series_id) WHERE series_id IS NOT NULL
  `);

  // Follow-ups members ask for; a manager approves (which creates the
  // follow-up) or declines them. services/followupRequestService.js
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_followup_requests (
      id ${idDefinition(followupIdType)},
      project_id ${refType(projectIdType)} NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      note TEXT,
      due_date DATE NOT NULL,
      frequency_days INTEGER CHECK (frequency_days IN (1, 2, 3, 4, 5, 7)),
      requested_by ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
      handled_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      handled_at TIMESTAMPTZ,
      admin_note TEXT,
      followup_id ${refType(followupIdType)} REFERENCES project_followups(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    ALTER TABLE project_followup_requests ADD COLUMN IF NOT EXISTS weekdays INTEGER[]
  `);
  await ensureColumn("project_followup_requests", "end_date DATE");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_project_followup_requests_status
    ON project_followup_requests (status, created_at DESC)
  `);

  // Days off. member_id NULL = a company holiday for everyone. A leave or
  // holiday day never breaks a work streak and never adds to one.
  // services/leaveService.js
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leave_days (
      id ${idDefinition(leaveDayIdType)},
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
      leave_date DATE NOT NULL,
      note VARCHAR(200),
      created_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS leave_days_unique
    ON leave_days (leave_date, COALESCE(member_id::text, ''))
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_leave_days_member
    ON leave_days (member_id, leave_date)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS calendar_events (
      id ${idDefinition(calendarEventIdType)},
      title VARCHAR(500) NOT NULL,
      description TEXT,
      start_date TIMESTAMPTZ NOT NULL,
      end_date TIMESTAMPTZ NOT NULL,
      type VARCHAR(50) DEFAULT 'event' CHECK (type IN ('event', 'task', 'deadline', 'birthday')),
      created_by ${refType(memberIdType)} REFERENCES members(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await ensureColumn("calendar_events", "updated_at TIMESTAMPTZ DEFAULT NOW()");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS calendar_attendees (
      event_id ${refType(calendarEventIdType)} REFERENCES calendar_events(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (event_id, member_id)
    )
  `);

  await ensureColumn(
    "calendar_attendees",
    "created_at TIMESTAMPTZ DEFAULT NOW()",
  );
  await ensureConstraint(
    "calendar_attendees",
    "calendar_attendees_pkey",
    "ALTER TABLE calendar_attendees ADD CONSTRAINT calendar_attendees_pkey PRIMARY KEY (event_id, member_id)",
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id ${idDefinition(defaultIdType)},
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
      message TEXT NOT NULL,
      type VARCHAR(50) DEFAULT 'general',
      title VARCHAR(255),
      body TEXT,
      related_entity_id TEXT,
      related_entity_type VARCHAR(50),
      metadata JSONB DEFAULT '{}'::jsonb,
      dedupe_key TEXT,
      read BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await ensureColumn("notifications", "type VARCHAR(50) DEFAULT 'general'");
  await ensureColumn("notifications", "title VARCHAR(255)");
  await ensureColumn("notifications", "body TEXT");
  await ensureColumn("notifications", "related_entity_id TEXT");
  await ensureColumn("notifications", "related_entity_type VARCHAR(50)");
  await ensureColumn("notifications", "metadata JSONB DEFAULT '{}'::jsonb");
  await ensureColumn("notifications", "dedupe_key TEXT");
  // false = sent as a push only: the row is kept (it carries the dedupe key)
  // but is not shown in the bell list or counted as unread. Every row saved
  // before this column existed reads true, so nothing changes for them.
  await ensureColumn("notifications", "in_app BOOLEAN NOT NULL DEFAULT true");

  await pool.query(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id         ${idDefinition(defaultIdType)},
    member_id  ${refType(memberIdType)} REFERENCES members(id) ON DELETE CASCADE,
    endpoint   TEXT UNIQUE NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )
`);

  // The session (browser tab) that saved the subscription, so it can be
  // removed when that session is revoked. Nullable: rows saved before this
  // column existed have none.
  await ensureColumn("push_subscriptions", "session_id UUID");

  // -------------------------------------------------------------------
  // Notification preferences (Account settings -> Notifications).
  //
  // A member with no row in either table gets exactly the behaviour from
  // before these tables existed: every type on, push + in-app, reminders at
  // DEADLINE_REMINDER_HOUR, weekends included. A row is only written when
  // the member saves the card.
  //
  // member_notification_prefs: one row per member.
  //   reminder_hour NULL = use DEADLINE_REMINDER_HOUR.
  // member_notification_type_prefs: one row per member and type key
  //   (server/utils/notificationTypes.js).
  //   delivery: 'both' | 'push' | 'in_app'.
  // -------------------------------------------------------------------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_notification_prefs (
      member_id ${refType(memberIdType)} PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
      pause_all BOOLEAN NOT NULL DEFAULT false,
      reminder_hour SMALLINT CHECK (reminder_hour BETWEEN 0 AND 23),
      skip_weekends BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_notification_type_prefs (
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT true,
      delivery TEXT NOT NULL DEFAULT 'both' CHECK (delivery IN ('both', 'push', 'in_app')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (member_id, type)
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_member_dedupe
    ON notifications (member_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_notifications_member_created
    ON notifications (member_id, created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_member
    ON push_subscriptions (member_id)
  `);

  // One-time migration: remove 'Deployed' from existing projects'
  // custom_stages. Tracked — the untracked version re-scanned every
  // project row's JSONB array on every single boot forever.
  await runOnce("remove_deployed_stage", async () => {
    await pool.query(`
      UPDATE projects
      SET custom_stages = (
        SELECT jsonb_agg(stage)
        FROM jsonb_array_elements_text(custom_stages) AS stage
        WHERE stage != 'Deployed'
      )
      WHERE custom_stages @> '["Deployed"]'::jsonb
    `);
  });

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_member_id
    ON refresh_tokens (member_id)
  `);
  await pool.query(`
  CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session_id
  ON refresh_tokens (session_id)
`);

  await pool.query(`
  CREATE INDEX IF NOT EXISTS idx_refresh_tokens_member_session
  ON refresh_tokens (member_id, session_id)
`);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_jti
    ON refresh_tokens (jti)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires_at
    ON refresh_tokens (expires_at)
  `);

  // Sessions: the Active sessions list, the session check in the auth
  // middleware, and the daily cleanup of old rows. A live session has
  // exactly one row that is not revoked, so the two "revoked_at IS NULL"
  // indexes stay tiny however many old rows a session leaves behind.
  // Additive and idempotent.
  const sessionIndexes = [
    // auth middleware: is this session still active?
    ["idx_refresh_tokens_active_session", "refresh_tokens (session_id) WHERE revoked_at IS NULL"],
    // sessions list, "sign out other devices", log out everywhere
    ["idx_refresh_tokens_member_active", "refresh_tokens (member_id) WHERE revoked_at IS NULL"],
    // cleanup: rows revoked longer ago than the retention window
    // (rows expired that long ago use idx_refresh_tokens_expires_at)
    ["idx_refresh_tokens_revoked_at", "refresh_tokens (revoked_at) WHERE revoked_at IS NOT NULL"],
    // removing a revoked session's push subscriptions
    ["idx_push_subscriptions_session", "push_subscriptions (session_id) WHERE session_id IS NOT NULL"],
  ];
  for (const [name, definition] of sessionIndexes) {
    await pool.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
  }
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_project_id
    ON tasks (project_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_project_sort
    ON tasks (project_id, sort_order, created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_due_date
    ON tasks (due_date)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_task_assignees_member_id
    ON task_assignees (member_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_task_comments_task_created
    ON task_comments (task_id, created_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_task_activity_task_created
    ON task_activity (task_id, created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_calendar_attendees_member_id
    ON calendar_attendees (member_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_projects_sort_order
    ON projects (sort_order, created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_project_members_member
    ON project_members (member_id)
  `);

  // Previously missing FK-lookup indexes — added to cover common
  // project-scoped queries against these tables.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_knowledge_files_project_id
    ON knowledge_files (project_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_knowledge_notes_project_id
    ON knowledge_notes (project_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_credential_entries_cluster_id
    ON credential_entries (cluster_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_cluster_reviews_cluster_id
    ON cluster_reviews (cluster_id)
  `);

  // Hot lookups that were doing sequential scans: sub task lists and
  // parent stage/due-date recomputes (parent_task_id), cluster task
  // lists, the In Review queue, per-project clusters / credentials /
  // knowledge folders, folder file lists, and the unread badge count.
  // Additive and idempotent.
  const extraIndexes = [
    ["idx_tasks_parent_task_id", "tasks (parent_task_id)"],
    ["idx_tasks_cluster_id", "tasks (cluster_id)"],
    ["idx_tasks_stage_updated", "tasks (stage, updated_at DESC)"],
    ["idx_clusters_project_id", "clusters (project_id)"],
    ["idx_credential_clusters_project_id", "credential_clusters (project_id)"],
    ["idx_knowledge_folders_project_id", "knowledge_folders (project_id)"],
    ["idx_knowledge_files_folder_id", "knowledge_files (folder_id)"],
    ["idx_notifications_member_unread", "notifications (member_id) WHERE read = false"],
    ["idx_calendar_events_start_date", "calendar_events (start_date)"],
    // Member Activity report: stage-change / create rows per actor and day.
    ["idx_task_activity_actor_created", "task_activity (actor_id, created_at DESC)"],
  ];
  for (const [name, definition] of extraIndexes) {
    await pool.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
  }

  // Task requests: members ask for a task, managers approve or decline them
  // on the "Requested Tasks" page, and members follow them on "My requests".
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_requests (
      id ${idDefinition(defaultIdType)},
      title VARCHAR(500) NOT NULL,
      project_name VARCHAR(255) NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      due_date DATE,
      requested_by ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS task_requests_created_at_idx
    ON task_requests (created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_task_requests_requested_by
    ON task_requests (requested_by)
  `);

  // Request status, so members can follow their own requests.
  //   status      'pending' | 'approved' | 'declined' (rows from before
  //               this change become 'pending')
  //   handled_by  the manager who approved / declined it
  //   admin_note  optional note to the member (the reason for a decline)
  //   task_id     the task created from the request, when there is one
  // Additive and idempotent.
  await ensureColumn("task_requests", "status VARCHAR(20) NOT NULL DEFAULT 'pending'");
  await ensureColumn(
    "task_requests",
    `handled_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL`,
  );
  await ensureColumn("task_requests", "handled_at TIMESTAMPTZ");
  await ensureColumn("task_requests", "admin_note TEXT");
  await ensureColumn(
    "task_requests",
    `task_id ${refType(taskIdType)} REFERENCES tasks(id) ON DELETE SET NULL`,
  );
  // Editing after sending: pending_change holds the member's proposed new
  // values for an approved request until a manager approves or rejects it.
  await ensureColumn("task_requests", "pending_change JSONB");
  await ensureColumn("task_requests", "pending_change_at TIMESTAMPTZ");
  await ensureColumn("task_requests", "edited_at TIMESTAMPTZ");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_task_requests_status
    ON task_requests (status, created_at DESC)
  `);

  // Why an overdue task is late. The assignee gives a reason, the manager
  // answers it (services/overdueReasonService.js). One row per task, assignee
  // and due day, so a task that goes overdue again after a new due date is
  // asked again. Additive and idempotent.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_delay_reasons (
      id ${idDefinition(defaultIdType)},
      task_id ${refType(taskIdType)} NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      due_day DATE NOT NULL,
      reason VARCHAR(40) NOT NULL,
      note TEXT,
      new_due_date DATE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      decision VARCHAR(20),
      decision_note TEXT,
      decided_by ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ,
      UNIQUE (task_id, member_id, due_day)
    )
  `);

  // Work activity whose own table keeps only the latest date: task requests
  // (sent / edited), follow-ups marked done and overdue reasons. One row per
  // action, for the work streak (utils/workActivity.js). Additive.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_activity_events (
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_member_activity_events_member_created
    ON member_activity_events (member_id, created_at)
  `);
  // Past activity, as far as the dates still exist. edited_at of an approved
  // request is skipped: a manager's approval sets it too.
  await runOnce("backfill_member_activity_events_v1", async () => {
    await pool.query(`
      INSERT INTO member_activity_events (member_id, kind, created_at)
      SELECT requested_by, 'request', created_at FROM task_requests
       WHERE created_at IS NOT NULL
      UNION ALL
      SELECT requested_by, 'request', edited_at FROM task_requests
       WHERE edited_at IS NOT NULL AND status <> 'approved'
      UNION ALL
      SELECT requested_by, 'request', pending_change_at FROM task_requests
       WHERE pending_change_at IS NOT NULL
      UNION ALL
      SELECT completed_by, 'followup', completed_at FROM project_followups
       WHERE completed_by IS NOT NULL AND completed_at IS NOT NULL
      UNION ALL
      SELECT member_id, 'overdue', created_at FROM task_delay_reasons
       WHERE created_at IS NOT NULL
      UNION ALL
      SELECT member_id, 'overdue', updated_at FROM task_delay_reasons
       WHERE updated_at > created_at
    `);
  });

  // -------------------------------------------------------------------
  // Messages: members <-> admin team (shared inbox).
  //
  // conversations: one per member (UNIQUE member_id). Every active manager
  //   sees every conversation; a member only their own (checked in
  //   services/messageService.js).
  // messages: the text, oldest to newest. sender_id is the member or the
  //   manager who wrote it (kept as NULL if that account is deleted).
  // conversation_reads: how far each person has read each conversation.
  //   Per person, so one manager reading does not clear it for the others.
  // Additive and idempotent.
  // -------------------------------------------------------------------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversations (
      id ${idDefinition(defaultIdType)},
      member_id ${refType(memberIdType)} NOT NULL UNIQUE REFERENCES members(id) ON DELETE CASCADE,
      last_message_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id ${idDefinition(defaultIdType)},
      conversation_id ${refType(defaultIdType)} NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ensureColumn("messages", `attachments JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await ensureColumn("messages", `reply_to_message_id ${refType(defaultIdType)}`);
  await ensureColumn("messages", `forwarded_from_id ${refType(defaultIdType)}`);
  await ensureColumn("messages", `hidden_by JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await ensureColumn("messages", `deleted_at TIMESTAMPTZ`);
  // Chat extras: reactions as { "<memberId>": "👍" } (one per person) and
  // the time a message was last edited.
  await ensureColumn("messages", `reactions JSONB NOT NULL DEFAULT '{}'::jsonb`);
  await ensureColumn("messages", `edited_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_body_check`);
  await ensureConstraint("messages", "messages_body_or_attachment_check", `ALTER TABLE messages ADD CONSTRAINT messages_body_or_attachment_check CHECK (char_length(body) BETWEEN 0 AND 4000 AND (char_length(body) > 0 OR jsonb_array_length(attachments) > 0))`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversation_reads (
      conversation_id ${refType(defaultIdType)} NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (conversation_id, member_id)
    )
  `);
  // "Delivered" (grey double tick): the latest time each person's Orbit got
  // this conversation's messages. Kept apart from reads so it never marks
  // anything as read. See services/chatDelivery.js.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversation_deliveries (
      conversation_id ${refType(defaultIdType)} NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      last_delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (conversation_id, member_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
    ON messages (conversation_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_messages_sender_created
    ON messages (sender_id, created_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_conversations_last_message
    ON conversations (last_message_at DESC NULLS LAST)
  `);

  // Private one-to-one member conversations. Only the two participants are
  // included in their inbox, read state, live events and message API access.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_conversations (
      id ${idDefinition(defaultIdType)},
      member_one_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      member_two_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      last_message_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT direct_conversations_distinct_members CHECK (member_one_id <> member_two_id),
      UNIQUE (member_one_id, member_two_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_messages (
      id ${idDefinition(defaultIdType)},
      direct_conversation_id ${refType(defaultIdType)} NOT NULL REFERENCES direct_conversations(id) ON DELETE CASCADE,
      sender_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      body TEXT NOT NULL DEFAULT '' CHECK (char_length(body) <= 4000),
      attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ensureColumn("direct_messages", `reply_to_message_id ${refType(defaultIdType)}`);
  await ensureColumn("direct_messages", `forwarded_from_id ${refType(defaultIdType)}`);
  await ensureColumn("direct_messages", `hidden_by JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await ensureColumn("direct_messages", `deleted_at TIMESTAMPTZ`);
  await ensureColumn("direct_messages", `reactions JSONB NOT NULL DEFAULT '{}'::jsonb`);
  await ensureColumn("direct_messages", `edited_at TIMESTAMPTZ`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_conversation_reads (
      direct_conversation_id ${refType(defaultIdType)} NOT NULL REFERENCES direct_conversations(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (direct_conversation_id, member_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_conversation_deliveries (
      direct_conversation_id ${refType(defaultIdType)} NOT NULL REFERENCES direct_conversations(id) ON DELETE CASCADE,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      last_delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (direct_conversation_id, member_id)
    )
  `);

  // Orbit AI (services/ai): each person's assistant conversation, the
  // cached morning briefing and daily usage (free-tier limits).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_messages (
      id BIGSERIAL PRIMARY KEY,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      cards JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_ai_messages_member_created
    ON ai_messages (member_id, created_at DESC)
  `);
  // Shared Orbit AI answers learned from reusable, non-personal Q&A. These
  // are read across members; live work facts stay in the permission-checked tools.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_shared_answers (
      id BIGSERIAL PRIMARY KEY,
      question_key TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      role_scope TEXT NOT NULL CHECK (role_scope IN ('shared', 'member', 'manager')),
      uses INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (question_key, role_scope)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_ai_shared_answers_updated
    ON ai_shared_answers (updated_at DESC)
  `);
  // Which version of the app guide an answer was saved under: answers from
  // an older guide are not reused (assistantService.js). Rows saved before
  // this column existed can never match, so they are removed.
  await ensureColumn("ai_shared_answers", "guide_version TEXT");
  await pool.query("DELETE FROM ai_shared_answers WHERE guide_version IS NULL");
  // Ids of the actions (ai_actions) a reply prepared.
  await ensureColumn("ai_messages", `actions JSONB NOT NULL DEFAULT '[]'::jsonb`);
  // Changes Orbit AI prepared; nothing runs until the person confirms.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_actions (
      id TEXT PRIMARY KEY,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      payload JSONB NOT NULL,
      preview JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      done_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_ai_actions_member
    ON ai_actions (member_id, created_at DESC)
  `);
  // One row per question: tools used (name, ms, error, empty), models, time, outcome.
  // Feedback is kept apart from ai_messages so it survives "Clear chat".
  // Both are purged after 90 days (services/ai/assistantLogs.js).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_logs (
      id BIGSERIAL PRIMARY KEY,
      member_id ${refType(memberIdType)} REFERENCES members(id) ON DELETE SET NULL,
      role TEXT,
      question TEXT,
      tools JSONB NOT NULL DEFAULT '[]'::jsonb,
      models TEXT,
      calls INTEGER NOT NULL DEFAULT 0,
      total_ms INTEGER NOT NULL DEFAULT 0,
      finish_reason TEXT,
      outcome TEXT NOT NULL,
      error TEXT,
      message_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_ai_logs_created ON ai_logs (created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_ai_logs_message ON ai_logs (message_id)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_feedback (
      id BIGSERIAL PRIMARY KEY,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      message_id BIGINT NOT NULL,
      rating SMALLINT NOT NULL CHECK (rating IN (-1, 1)),
      comment TEXT,
      question TEXT,
      answer TEXT,
      tools JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (member_id, message_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_briefings (
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      text TEXT NOT NULL,
      cards JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (member_id, day)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_usage (
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      questions INTEGER NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (member_id, day)
    )
  `);

  // Orbit AI: text pulled out of Knowledge board files (PDF / TXT / MD) so
  // the assistant can search and read them (services/ai/knowledgeIndex.js).
  // file_id / project_id are TEXT (work with integer and uuid ids); a row
  // whose file was deleted is ignored by the joins and costs nothing.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_knowledge_text (
      file_id TEXT PRIMARY KEY,
      project_id TEXT,
      status TEXT NOT NULL DEFAULT 'ok',
      content TEXT,
      chars INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      extracted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Images and scanned PDFs are read by the AI model (knowledgeIndex.js);
  // how many times that was tried, and when, so a file that keeps failing
  // is not retried forever.
  await ensureColumn("ai_knowledge_text", "vision_tries INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("ai_knowledge_text", "vision_at TIMESTAMPTZ");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_upload_intents (
      public_id TEXT PRIMARY KEY,
      member_id ${refType(memberIdType)} NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL,
      file_size BIGINT NOT NULL,
      resource_type TEXT NOT NULL CHECK (resource_type IN ('image', 'raw')),
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_direct_messages_sender_created
    ON direct_messages (sender_id, created_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_direct_messages_conversation_created
    ON direct_messages (direct_conversation_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_direct_conversations_last_message
    ON direct_conversations (last_message_at DESC NULLS LAST)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_direct_upload_intents_expiry
    ON direct_upload_intents (expires_at)
  `);

  // -------------------------------------------------------------------
  // Dashboard activity log.
  //
  // One row per event the dashboard "Activity" chart counts. Rows are
  // written by database triggers (below), so every code path that creates
  // a task / comment / project or moves a task between stages is captured
  // without touching the services. entity_id is TEXT so it works for both
  // integer and uuid ids.
  //
  // event_type values:
  //   task_created, task_completed, task_in_progress, task_in_review,
  //   task_rework, comment_added,
  //   project_created, project_updated, project_archived
  // -------------------------------------------------------------------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_log (
      id BIGSERIAL PRIMARY KEY,
      event_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      meta JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_activity_log_created_type
    ON activity_log (created_at, event_type)
  `);

  // One-time backfill of the last 60 days so the chart is not empty on
  // day one. Created / comments / projects are exact. "Completed" is an
  // approximation (tasks currently Done, dated by updated_at), because
  // the old schema never recorded when a task was completed.
  await runOnce("backfill_activity_log_v1", async () => {
    await pool.query(`
      INSERT INTO activity_log (event_type, entity_type, entity_id, created_at)
      SELECT 'task_created', 'task', id::text, created_at
      FROM tasks WHERE created_at >= NOW() - INTERVAL '60 days'
    `);
    await pool.query(`
      INSERT INTO activity_log (event_type, entity_type, entity_id, created_at)
      SELECT 'comment_added', 'task', task_id::text, created_at
      FROM task_comments WHERE created_at >= NOW() - INTERVAL '60 days'
    `);
    await pool.query(`
      INSERT INTO activity_log (event_type, entity_type, entity_id, created_at)
      SELECT 'project_created', 'project', id::text, created_at
      FROM projects WHERE created_at >= NOW() - INTERVAL '60 days'
    `);
    await pool.query(`
      INSERT INTO activity_log (event_type, entity_type, entity_id, created_at)
      SELECT 'task_completed', 'task', id::text, updated_at
      FROM tasks
      WHERE stage = 'Done' AND updated_at >= NOW() - INTERVAL '60 days'
    `);
  });

  // Triggers that keep activity_log up to date. Versioned name: bump the
  // suffix if you ever change the functions below.
  await runOnce("activity_log_triggers_v1", async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION log_task_activity() RETURNS trigger AS $$
      DECLARE
        v_event TEXT;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO activity_log (event_type, entity_type, entity_id, meta)
          VALUES ('task_created', 'task', NEW.id::text,
                  jsonb_build_object('project_id', NEW.project_id::text));
          RETURN NEW;
        END IF;

        IF NEW.stage IS DISTINCT FROM OLD.stage THEN
          v_event := CASE NEW.stage
            WHEN 'Done' THEN 'task_completed'
            WHEN 'In Progress' THEN 'task_in_progress'
            WHEN 'In Review' THEN 'task_in_review'
            ELSE NULL
          END;
          IF v_event IS NOT NULL THEN
            INSERT INTO activity_log (event_type, entity_type, entity_id, meta)
            VALUES (v_event, 'task', NEW.id::text,
                    jsonb_build_object('from', OLD.stage, 'to', NEW.stage));
          END IF;
        END IF;

        IF COALESCE(NEW.rework_count, 0) > COALESCE(OLD.rework_count, 0) THEN
          INSERT INTO activity_log (event_type, entity_type, entity_id)
          VALUES ('task_rework', 'task', NEW.id::text);
        END IF;

        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await pool.query(`DROP TRIGGER IF EXISTS trg_task_activity ON tasks`);
    await pool.query(`
      CREATE TRIGGER trg_task_activity
      AFTER INSERT OR UPDATE OF stage, rework_count ON tasks
      FOR EACH ROW EXECUTE FUNCTION log_task_activity()
    `);

    await pool.query(`
      CREATE OR REPLACE FUNCTION log_comment_activity() RETURNS trigger AS $$
      BEGIN
        INSERT INTO activity_log (event_type, entity_type, entity_id)
        VALUES ('comment_added', 'task', NEW.task_id::text);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await pool.query(`DROP TRIGGER IF EXISTS trg_comment_activity ON task_comments`);
    await pool.query(`
      CREATE TRIGGER trg_comment_activity
      AFTER INSERT ON task_comments
      FOR EACH ROW EXECUTE FUNCTION log_comment_activity()
    `);

    // Projects: created, or meaningfully edited (drag-reorder via
    // sort_order is deliberately NOT counted).
    await pool.query(`
      CREATE OR REPLACE FUNCTION log_project_activity() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO activity_log (event_type, entity_type, entity_id)
          VALUES ('project_created', 'project', NEW.id::text);
          RETURN NEW;
        END IF;

        IF NEW.status = 'archived' AND OLD.status IS DISTINCT FROM 'archived' THEN
          INSERT INTO activity_log (event_type, entity_type, entity_id)
          VALUES ('project_archived', 'project', NEW.id::text);
        ELSIF NEW.name IS DISTINCT FROM OLD.name
           OR NEW.client_name IS DISTINCT FROM OLD.client_name
           OR NEW.description IS DISTINCT FROM OLD.description
           OR NEW.status IS DISTINCT FROM OLD.status
           OR NEW.start_date IS DISTINCT FROM OLD.start_date
           OR NEW.end_date IS DISTINCT FROM OLD.end_date
           OR NEW.milanote_url IS DISTINCT FROM OLD.milanote_url
           OR NEW.docs_url IS DISTINCT FROM OLD.docs_url THEN
          INSERT INTO activity_log (event_type, entity_type, entity_id)
          VALUES ('project_updated', 'project', NEW.id::text);
        END IF;

        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await pool.query(`DROP TRIGGER IF EXISTS trg_project_activity ON projects`);
    await pool.query(`
      CREATE TRIGGER trg_project_activity
      AFTER INSERT OR UPDATE ON projects
      FOR EACH ROW EXECUTE FUNCTION log_project_activity()
    `);
  });

  console.log("Database schema ready");
};

// ---------------------------------------------------------------------
// activity_log retention. The dashboard chart only reads the last 14 days
// and the backfill covers 60, so 90 days is a safe default. Override with
// ACTIVITY_LOG_RETENTION_DAYS (kept at 15 or more so the 14-day chart
// never loses data).
// ---------------------------------------------------------------------
const ACTIVITY_RETENTION_DAYS = Math.max(
  15,
  Number.parseInt(process.env.ACTIVITY_LOG_RETENTION_DAYS, 10) || 90,
);
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function cleanupActivityLog() {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM activity_log
       WHERE created_at < NOW() - make_interval(days => $1)`,
      [ACTIVITY_RETENTION_DAYS],
    );
    if (rowCount) {
      console.log(
        `[db] activity_log cleanup: removed ${rowCount} rows older than ${ACTIVITY_RETENTION_DAYS} days.`,
      );
    }
  } catch (err) {
    // Never let a cleanup failure affect the app.
    console.error("[db] activity_log cleanup failed:", err.message);
  }
}

// The app always prepares the schema when this module is first loaded.
// One-off scripts in server/scripts/ that only need the pool set
// DB_SKIP_INIT=true before requiring it, so they send nothing but their
// own statements.
if (process.env.DB_SKIP_INIT !== "true") {
  initDB()
    .then(() => {
      // Once at boot, then daily on a long-running server.
      cleanupActivityLog();
      if (!process.env.VERCEL) {
        // unref() so this timer never keeps the process alive on shutdown.
        setInterval(cleanupActivityLog, CLEANUP_INTERVAL_MS).unref();
      }
    })
    .catch(console.error);
}

// Exposed so a cron route or script can trigger the cleanup.
pool.cleanupActivityLog = cleanupActivityLog;

module.exports = pool;
