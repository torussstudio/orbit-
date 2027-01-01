const router = require("express").Router();
const { accountLockLimiter } = require("../middleware/rateLimit");
const lockService = require("../services/accountLockService");

/*
 * The unlock page (link in the mail sent to INACTIVITY_LOCK_EMAIL). No
 * sign-in: the token is the permission. It is sent in the body, never in the
 * URL, so it does not end up in the request log.
 */
const handle = (action) => async (req, res, next) => {
  try {
    res.json(await action(req.body?.token));
  } catch (err) {
    next(err);
  }
};

router.use(accountLockLimiter);
router.post("/info", handle(lockService.getLockInfo));
router.post("/unlock", handle(lockService.unlockByToken));
router.post("/new-link", handle(lockService.requestNewLink));

module.exports = router;
