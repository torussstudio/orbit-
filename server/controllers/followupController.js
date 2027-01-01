const followupService = require("../services/followupService");
const followupRequestService = require("../services/followupRequestService");

async function list(req, res, next) {
  try {
    res.json(
      await followupService.listCards(req.user, {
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
      await followupService.listCards(req.user, {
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

async function news(req, res, next) {
  try {
    res.json({ news: await followupService.listNews(req.user) });
  } catch (err) {
    next(err);
  }
}

async function days(req, res, next) {
  try {
    res.json(await followupService.listDays(req.user, req.params.id));
  } catch (err) {
    next(err);
  }
}

async function finish(req, res, next) {
  try {
    res.json(
      await followupService.finishFollowup(req.user, req.params.id, { outcome: req.body?.outcome }),
    );
  } catch (err) {
    next(err);
  }
}

async function extend(req, res, next) {
  try {
    res.json(await followupService.extendFollowup(req.user, req.params.id, { until: req.body?.until }));
  } catch (err) {
    next(err);
  }
}

async function approveCompletion(req, res, next) {
  try {
    res.json(await followupService.approveCompletion(req.user, req.params.id));
  } catch (err) {
    next(err);
  }
}

async function returnCompletion(req, res, next) {
  try {
    res.json(await followupService.returnCompletion(req.user, req.params.id, { note: req.body?.note }));
  } catch (err) {
    next(err);
  }
}

async function withdrawCompletion(req, res, next) {
  try {
    res.json(await followupService.withdrawCompletion(req.user, req.params.id));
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

// ---------------------------- member requests ----------------------------

async function requestProjects(req, res, next) {
  try {
    res.json(await followupRequestService.listRequestProjects(req.user));
  } catch (err) {
    next(err);
  }
}

async function listRequests(req, res, next) {
  try {
    res.json(await followupRequestService.listRequests(req.user, { projectId: req.query.project_id }));
  } catch (err) {
    next(err);
  }
}

async function createRequest(req, res, next) {
  try {
    res.status(201).json(await followupRequestService.createRequest(req.user, req.body));
  } catch (err) {
    next(err);
  }
}

async function approveRequest(req, res, next) {
  try {
    res.json(await followupRequestService.approveRequest(req.user, req.params.id, req.body));
  } catch (err) {
    next(err);
  }
}

async function declineRequest(req, res, next) {
  try {
    res.json(await followupRequestService.declineRequest(req.user, req.params.id, req.body?.note));
  } catch (err) {
    next(err);
  }
}

async function cancelRequest(req, res, next) {
  try {
    await followupRequestService.cancelRequest(req.user, req.params.id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  list,
  listByProject,
  assignable,
  create,
  update,
  remove,
  news,
  days,
  finish,
  extend,
  approveCompletion,
  returnCompletion,
  withdrawCompletion,
  done,
  reopen,
  requestProjects,
  listRequests,
  createRequest,
  approveRequest,
  declineRequest,
  cancelRequest,
};
