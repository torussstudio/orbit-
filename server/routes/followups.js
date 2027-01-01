const router = require("express").Router();
const { auth, managerOnly } = require("../middleware/auth");
const followupController = require("../controllers/followupController");

/*
 * Project follow-ups. Separate from tasks on purpose (see
 * services/followupService.js).
 *
 * Managers: everything. Members: only follow-ups assigned to them (the
 * service scopes every read by the caller), and they may mark those done.
 * Completing one needs a manager's approval.
 * Members can also request a follow-up; a manager approves or declines it.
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

// Times of the latest news per follow-up, for the sidebar badge.
router.get("/news", auth, followupController.news);

// Requests. Members: their own. Managers: everyone's. Before "/:id".
router.get("/requests/projects", auth, followupController.requestProjects);
router.get("/requests", auth, followupController.listRequests);
router.post("/requests", auth, followupController.createRequest);
router.post("/requests/:id/approve", auth, managerOnly, followupController.approveRequest);
router.post("/requests/:id/decline", auth, managerOnly, followupController.declineRequest);
router.delete("/requests/:id", auth, followupController.cancelRequest);

router.post("/", auth, managerOnly, followupController.create);
router.put("/:id", auth, managerOnly, followupController.update);
router.delete("/:id", auth, managerOnly, followupController.remove);

// Assignee (or manager).
router.get("/:id/days", auth, followupController.days);
// The whole follow-up, not only one day of it.
router.patch("/:id/finish", auth, followupController.finish);
router.patch("/:id/extend", auth, followupController.extend);
// A member's completion waits for a manager; the member can take it back.
router.post("/:id/approval/approve", auth, managerOnly, followupController.approveCompletion);
router.post("/:id/approval/return", auth, managerOnly, followupController.returnCompletion);
router.delete("/:id/approval", auth, followupController.withdrawCompletion);
router.patch("/:id/done", auth, followupController.done);
router.patch("/:id/reopen", auth, followupController.reopen);

module.exports = router;
