'use strict';

/*
 * Creates the follow-ups of repeating series on their day (see
 * services/followupService.js generateDueFollowups).
 *
 * Runs just after every hour, Asia/Kolkata, so a new day's follow-ups exist
 * from 00:01, and once after start-up to catch up if the server was down.
 * It runs before the reminders (utils/followupReminder.js, minute 5) and does
 * not depend on them being switched on.
 */

const { generateDueFollowups } = require('../services/followupService');

const LOG = '[followupRepeat]';
// After initDB, before the reminders' own start-up run (45 s).
const START_UP_DELAY_MS = 20_000;

async function runOnce() {
  try {
    const { created } = await generateDueFollowups();
    if (created) console.log(`${LOG} ${created} follow-up(s) created.`);
  } catch (err) {
    console.error(`${LOG} error:`, err.message);
  }
}

function scheduleFollowupRepeat() {
  const cron = require('node-cron');
  const job = cron.schedule('1 * * * *', runOnce, { timezone: 'Asia/Kolkata' });

  const timer = setTimeout(runOnce, START_UP_DELAY_MS);
  timer.unref?.();

  return job;
}

module.exports = { scheduleFollowupRepeat };
