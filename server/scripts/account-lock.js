// scripts/account-lock.js
//
// Inactivity lock, from the server (services/accountLockService.js).
//
//   node scripts/account-lock.js status             everyone's clock
//   node scripts/account-lock.js lock <email>       lock now (test)
//   node scripts/account-lock.js unlock <email>     emergency unlock
//   node scripts/account-lock.js exempt <email>     never lock this member
//   node scripts/account-lock.js unexempt <email>   back to the normal rule
//
// The unlock mail of `lock` is sent by the running server, within a minute.

require("dotenv").config();
// Only the pool: the running server prepares the schema.
process.env.DB_SKIP_INIT = "true";

const db = require("../db");
const lockService = require("../services/accountLockService");
const { normalizeEmail } = require("../utils/accountRules");

const fail = (message) => {
  throw Object.assign(new Error(message), { friendly: true });
};

async function findMember(rawEmail) {
  if (!rawEmail) fail("Add the member's email address.");
  const { rows } = await db.query(
    "SELECT id, name, email, role, active, locked_at FROM members WHERE LOWER(BTRIM(email)) = $1",
    [normalizeEmail(rawEmail)],
  );
  if (!rows[0]) fail(`No member with the email ${rawEmail}.`);
  return rows[0];
}

async function status() {
  console.log(`Automatic lock: ${lockService.autoLockEnabled() ? "ON" : "OFF"}. Unlock mail goes to: ${lockService.unlockEmail() || "(INACTIVITY_LOCK_EMAIL not set)"}`);
  const { rows: state } = await db.query("SELECT enabled_at FROM inactivity_lock_state WHERE id = 1");
  const clocks = await lockService.readClocks({ enabledAt: state[0]?.enabled_at });
  console.table(clocks.map((m) => ({
    email: m.email,
    "hours without activity": Number(m.hours.toFixed(1)),
    "last activity": m.last_activity_at ? `${m.last_activity_kind} ${new Date(m.last_activity_at).toISOString()}` : "-",
    "can be locked": m.lock_exempt ? "no (exempt)" : m.has_open_task ? "yes" : "no (no open task)",
  })));
  const { rows: locked } = await db.query(
    `SELECT m.email, l.source, l.locked_at, (l.mail_sent_at IS NOT NULL) AS mail_sent
       FROM member_locks l JOIN members m ON m.id = l.member_id
      WHERE l.unlocked_at IS NULL ORDER BY l.locked_at`,
  );
  console.log(locked.length ? "Locked now:" : "Nobody is locked.");
  if (locked.length) console.table(locked);
}

async function lock(email) {
  const m = await findMember(email);
  if (m.locked_at) fail(`${m.email} is already locked.`);
  if (m.role !== "member") fail("Managers can't be locked.");
  if (!m.active) fail(`${m.email} is inactive.`);
  const clock = (await lockService.readClocks()).find((c) => String(c.id) === String(m.id));
  await lockService.lockMember(m.id, {
    source: "manual",
    lastActivityAt: clock?.last_activity_at,
    lastActivityKind: clock?.last_activity_kind,
  });
  console.log(`Locked ${m.name} (${m.email}). Open tabs are signed out within about 30 seconds.`);
  console.log(
    lockService.unlockEmail()
      ? `The running server sends the unlock mail to ${lockService.unlockEmail()} within a minute.`
      : "INACTIVITY_LOCK_EMAIL is not set here, so no unlock mail is sent. Use the unlock command.",
  );
}

async function unlock(email) {
  const m = await findMember(email);
  console.log((await lockService.unlockMember(m.id)) ? `Unlocked ${m.email}.` : `${m.email} was not locked.`);
}

async function setExempt(email, exempt) {
  const m = await findMember(email);
  await db.query(
    "UPDATE members SET lock_exempt = $2, inactivity_reset_at = NOW() WHERE id = $1",
    [m.id, exempt],
  );
  console.log(exempt ? `${m.email} is never locked automatically.` : `${m.email} follows the normal rule, starting now.`);
}

const commands = {
  status,
  lock,
  unlock,
  exempt: (email) => setExempt(email, true),
  unexempt: (email) => setExempt(email, false),
};

(async () => {
  const [name, email] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(commands, name || "")) fail(`Use one of: ${Object.keys(commands).join(", ")}`);
    await commands[name](email);
  } catch (err) {
    // 42P01 / 42703: the table or column does not exist yet.
    console.error(
      ["42P01", "42703"].includes(err.code)
        ? "The lock tables are not there yet. Start the updated server once, then try again."
        : err.friendly ? err.message : err,
    );
    process.exitCode = 1;
  }
  process.exit();
})();
