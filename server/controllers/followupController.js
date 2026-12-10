const followupService = require("../services/followupService");

async function list(req, res, next) {
  try {
    res.json(
      await followupService.listFollowups(req.user, {
        projectId: req.query.project_id,
        memberId: req.query.member_id,
        status: req.query.status,
      }),
    );
  } catch (err) {
    next(err);
  }
}

async function listByProject(req, res, next) {
  try {
    res.json(
      await followupService.listFollowups(req.user, {
        projectId: req.params.projectId,
        memberId: req.query.member_id,
        status: req.query.status,
      }),
    );
  } catch (err) {
    next(err);
  }
}

async function assignable(req, res, next) {
  try {
    res.json(await followupService.listAssignableMembers(req.query.project_id));
  } catch (err) {
    next(err);
  }
}

async function create(req, res, next) {
  try {
    res.status(201).json(await followupService.createFollowup(req.user, req.body));
  } catch (err) {
    next(err);
  }
}

async function update(req, res, next) {
  try {
    res.json(await followupService.updateFollowup(req.user, req.params.id, req.body));
  } catch (err) {
    next(err);
  }
}

async function remove(req, res, next) {
  try {
    await followupService.deleteFollowup(req.params.id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

async function done(req, res, next) {
  try {
    res.json(
      await followupService.setDone(req.user, req.params.id, {
        done: true,
        outcome: req.body?.outcome,
      }),
    );
  } catch (err) {
    next(err);
  }
}

async function reopen(req, res, next) {
  try {
    res.json(await followupService.setDone(req.user, req.params.id, { done: false }));
  } catch (err) {
    next(err);
  }
}

module.exports = { list, listByProject, assignable, create, update, remove, done, reopen };
