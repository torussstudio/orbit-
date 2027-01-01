'use strict';

/*
 * Schedules the inactivity lock (services/accountLockService.js).
 *
 *   INACTIVITY_LOCK_EMAIL          mailbox that gets the unlock links. Not
 *                                  set = this job does nothing at all.
 *   INACTIVITY_LOCK_ENABLED=true   lock inactive members automatically.
 *                                  Anything else: only accounts locked with
 *                                  scripts/account-lock.js get a mail.
 */

const lockService = require('../services/accountLockService');

const LOG = '[accountLock]';
let running = false;

async function everyMinute() {
  if (running) return; // the mail server is slow: skip, don't pile up
  running = true;
  try {
    if (new Date().getMinutes() % 15 === 0) await lockService.runInactivityCheck();
    await lockService.endLeftoverSessions();
    await lockService.sendPendingMails();
  } catch (err) {
    console.error(`${LOG} job failed:`, err.message);
  } finally {
    running = false;
  }
}

function scheduleInactivityLock() {
  if (!lockService.unlockEmail()) {
    console.log(`${LOG} off (INACTIVITY_LOCK_EMAIL is not set).`);
    return;
  }

  require('node-cron').schedule('* * * * *', everyMinute);
  console.log(
    lockService.autoLockEnabled()
      ? `${LOG} automatic lock ON after ${lockService.LOCK_HOURS} hours without activity.`
      : `${LOG} automatic lock OFF (INACTIVITY_LOCK_ENABLED is not "true"); only manual locks get an unlock mail.`,
  );
}

module.exports = { scheduleInactivityLock };
