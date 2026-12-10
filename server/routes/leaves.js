const router = require("express").Router();
const { auth, managerOnly } = require("../middleware/auth");
const leaveController = require("../controllers/leaveController");

// Managers mark leave / company holidays and remove them.
// GET accepts ?from=YYYY-MM-DD&to=YYYY-MM-DD. DELETE takes { ids: [...] }.
router.get("/", auth, managerOnly, leaveController.list);
router.post("/", auth, managerOnly, leaveController.add);
router.delete("/", auth, managerOnly, leaveController.remove);

module.exports = router;
