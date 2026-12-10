const leaveService = require("../services/leaveService");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const day = (v) => (typeof v === "string" && DATE_RE.test(v) ? v : null);

function handle(fn, status = 200) {
  return async (req, res, next) => {
    try {
      res.status(status).json(await fn(req));
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  };
}

module.exports = {
  list: handle((req) => leaveService.listLeaves({ from: day(req.query.from), to: day(req.query.to) })),
  add: handle((req) => leaveService.addLeave(req.user, req.body), 201),
  remove: handle((req) => leaveService.removeLeaves(req.body?.ids)),
};
