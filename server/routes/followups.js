const router = require("express").Router();
const { auth, managerOnly } = require("../middleware/auth");
const followupController = require("../controllers/followupController");

/*
 * Project follow-ups. Separate from tasks on purpose (see
 * services/followupService.js).
 *
 * Managers: everything. Members: only follow-ups assigned to them (the
 * service scopes every read by the caller), and they may mark those done.
 */

// Managers: all follow-ups (filters: project_id, member_id, status).
// Members: their own, across the projects they belong to.
router.get("/", auth, followupController.list);

// One project's follow-ups (manager's Follow-ups tab).
router.get("/project/:projectId", auth, managerOnly, followupController.listByProject);

// Everyone a follow-up can be assigned to: all active members, not only the
// project's own (?project_id= puts that project's people first).
// Registered before the "/:id" routes below.
router.get("/members", auth, managerOnly, followupController.assignable);

router.post("/", auth, managerOnly, followupController.create);
router.put("/:id", auth, managerOnly, followupController.update);
router.delete("/:id", auth, managerOnly, followupController.remove);

// Assignee (or manager).
router.patch("/:id/done", auth, followupController.done);
router.patch("/:id/reopen", auth, followupController.reopen);

module.exports = router;
