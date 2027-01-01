// Uses the same pg pool as the rest of the server.
const pool = require('../db');
const { sendToMany, createNotification } = require('../utils/pushNotify');
const { recordActivity } = require('../utils/workActivity');
const { LIST_SAFETY_LIMIT, TOTAL_COLUMN, splitTotal } = require('../utils/listLimit');
const liveEvents = require('./liveEvents');

// Lazy: taskService pulls in a lot, and only approve needs it.
let taskServiceModule = null;
const taskService = () => (taskServiceModule ||= require('./taskService'));

const STATUSES = ['pending', 'approved', 'declined'];
const NOTE_MAX = 1000;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Columns every list returns: the request, who asked, who handled it, and
// the task made from it (null when there is none or it was deleted).
const REQUEST_COLUMNS = `
  tr.id, tr.title, tr.project_name, tr.description,
  to_char(tr.due_date, 'YYYY-MM-DD') as due_date,
  tr.requested_by, tr.created_at,
  tr.status, tr.handled_by, tr.handled_at, tr.admin_note, tr.task_id,
  m.name as requested_by_name,
  m.active as requested_by_active,
  h.name as handled_by_name,
  t.title as task_title,
  t.project_id as task_project_id,
  t.stage as task_stage,
  tr.pending_change, tr.pending_change_at, tr.edited_at,
  tp.name as task_project_name`;

const REQUEST_JOINS = `
  left join members m on m.id = tr.requested_by
  left join members h on h.id = tr.handled_by
  left join tasks t on t.id = tr.task_id
  left join projects tp on tp.id = t.project_id`;

async function createRequest({ title, project_name, description, due_date, requested_by }) {
  const { rows } = await pool.query(
    `insert into task_requests (title, project_name, description, due_date, requested_by)
     values ($1, $2, $3, $4, $5)
     returning id, title, project_name, description,
               to_char(due_date, 'YYYY-MM-DD') as due_date,
               requested_by, created_at, status`,
    [title, project_name, description, due_date, requested_by]
  );
  await recordActivity(requested_by, 'request');
  liveEvents.taskRequestChanged(requested_by);
  return rows[0];
}

// Requests for managers, newest first, with names included.
// status: 'pending' | 'handled' (approved or declined) | anything else = all.
// Returns { rows, total }: rows are capped at LIST_SAFETY_LIMIT, total is
// the real number of matching requests.
async function listRequests({ status } = {}) {
  let where = 'true';
  if (status === 'pending') where = `tr.status = 'pending'`;
  else if (status === 'handled') where = `tr.status <> 'pending'`;

  const { rows } = await pool.query(
    `select ${REQUEST_COLUMNS},
            count(*) over() as ${TOTAL_COLUMN}
       from task_requests tr
       ${REQUEST_JOINS}
      where ${where}
      order by ${status === 'handled' ? 'tr.handled_at desc nulls last,' : ''} tr.created_at desc
      limit $1`,
    [LIST_SAFETY_LIMIT]
  );
  return splitTotal(rows);
}

// The signed-in person's own requests, newest first. Members see the last
// 30 days; managers retain their complete personal history.
// task_open: true when they can open the task made from the request
// (managers always; members when they are on that project and it is not
// in the trash). Otherwise the page shows the task name without a link.
async function listMine(user) {
  const { rows } = await pool.query(
    `select ${REQUEST_COLUMNS},
            (t.id is not null and tp.trashed_at is null and (
               $2::boolean or exists (
                 select 1 from project_members pm
                  where pm.project_id = t.project_id and pm.member_id = $1
               )
            )) as task_open,
            count(*) over() as ${TOTAL_COLUMN}
       from task_requests tr
       ${REQUEST_JOINS}
      where tr.requested_by = $1
        and ($2::boolean or tr.created_at >= now() - interval '30 days')
      order by tr.created_at desc
      limit $3`,
    [user.id, user.role === 'manager', LIST_SAFETY_LIMIT]
  );
  return splitTotal(rows);
}

async function getRequest(id) {
  const { rows } = await pool.query(
    `select ${REQUEST_COLUMNS}
       from task_requests tr
       ${REQUEST_JOINS}
      where tr.id = $1`,
    [id]
  );
  return rows[0] || null;
}

// Why a pending-only update matched nothing: missing, or already handled.
async function notPendingError(id) {
  const { rows } = await pool.query('select status from task_requests where id = $1', [id]);
  if (!rows[0]) return httpError(404, 'This request no longer exists.');
  return httpError(409, `This request was already ${rows[0].status}.`);
}

function cleanNote(note) {
  const value = String(note ?? '').trim();
  if (value.length > NOTE_MAX) throw httpError(400, `Keep the note under ${NOTE_MAX} characters.`);
  return value || null;
}

// Only the fields a main task created from a request may carry.
function pickTaskFields(task) {
  const out = {
    project_id: task.project_id,
    title: String(task.title ?? '').trim(),
    description: String(task.description ?? ''),
    priority: task.priority,
    cluster_id: task.cluster_id || null,
  };
  if (Array.isArray(task.assignee_ids)) out.assignee_ids = task.assignee_ids;
  if (task.due_date) out.due_date = task.due_date;
  return out;
}

/*
 * Approve a pending request. With `task`, also creates that main task and
 * links it to the request.
 *
 * The request is claimed first (pending -> approved, in one guarded
 * update), so two managers approving at once cannot create two tasks. If
 * creating the task then fails, the request goes back to pending and the
 * error is passed on.
 */
async function approveRequest(id, user, { task = null, note = null } = {}) {
  const adminNote = cleanNote(note);

  let fields = null;
  if (task) {
    fields = pickTaskFields(task);
    if (!fields.project_id) throw httpError(400, 'Choose a project for the task.');
    if (!fields.title) throw httpError(400, 'Enter a task title.');
    if (fields.title.length > 500) throw httpError(400, 'The task title is too long.');
  }

  const { rows } = await pool.query(
    `update task_requests
        set status = 'approved', handled_by = $2, handled_at = now(), admin_note = $3
      where id = $1 and status = 'pending'
      returning id`,
    [id, user.id, adminNote]
  );
  if (!rows[0]) throw await notPendingError(id);

  if (fields) {
    let created;
    try {
      created = await taskService().createTask(fields, user);
    } catch (err) {
      await pool
        .query(
          `update task_requests
              set status = 'pending', handled_by = null, handled_at = null, admin_note = null
            where id = $1 and status = 'approved' and task_id is null`,
          [id]
        )
        .catch((undoErr) => console.error('[task-request] undo approve failed:', undoErr?.message));
      throw err;
    }
    await pool.query('update task_requests set task_id = $2 where id = $1', [id, created.id]);
  }

  const request = await getRequest(id);
  afterHandled(request, user);
  return request;
}

async function declineRequest(id, user, { note = null } = {}) {
  const adminNote = cleanNote(note);
  const { rows } = await pool.query(
    `update task_requests
        set status = 'declined', handled_by = $2, handled_at = now(), admin_note = $3
      where id = $1 and status = 'pending'
      returning id`,
    [id, user.id, adminNote]
  );
  if (!rows[0]) throw await notPendingError(id);

  const request = await getRequest(id);
  afterHandled(request, user);
  return request;
}

// A member withdraws their own request while it is still pending.
async function cancelRequest(id, user) {
  const { rows } = await pool.query(
    `delete from task_requests
      where id = $1 and requested_by = $2 and status = 'pending'
      returning id`,
    [id, user.id]
  );
  if (!rows[0]) {
    const { rows: found } = await pool.query(
      'select status, requested_by from task_requests where id = $1',
      [id]
    );
    if (!found[0] || String(found[0].requested_by) !== String(user.id)) {
      throw httpError(404, 'This request no longer exists.');
    }
    throw httpError(409, `This request was already ${found[0].status}, so it can't be cancelled.`);
  }
  liveEvents.taskRequestChanged(user.id);
}

async function deleteRequest(id) {
  const { rows } = await pool.query(
    'delete from task_requests where id = $1 returning requested_by',
    [id]
  );
  if (rows[0]) liveEvents.taskRequestChanged(rows[0].requested_by);
}

// After approve / decline: live refresh for everyone, and a bell + push to
// the member who asked (not when a manager handles their own request).
function afterHandled(request, user) {
  if (!request) return;
  liveEvents.taskRequestChanged(request.requested_by);
  if (String(request.requested_by) === String(user.id)) return;

  notifyRequester(request, user).catch((err) => {
    console.error('[task-request] notifying the requester failed:', err?.message);
  });
}

async function notifyRequester(request, user) {
  let actor = user.name;
  if (!actor) {
    const { rows } = await pool.query('select name from members where id = $1', [user.id]);
    actor = rows[0]?.name || 'An admin';
  }

  const approved = request.status === 'approved';
  const title = approved ? '✅ Task request approved' : 'Task request declined';
  let body = `${actor} ${approved ? 'approved' : 'declined'} "${request.title}"`;
  if (approved && request.task_project_name) body += ` and added it to ${request.task_project_name}`;
  if (request.admin_note) body += `. Note: ${request.admin_note.slice(0, 200)}`;

  await createNotification(request.requested_by, title, body, {
    type: 'task_request_update',
    entityType: 'task_request',
    entityId: request.id,
    url: '/task-request?tab=mine',
    eventKey: `task_request_update:${request.id}:${request.status}`,
  });
}

// Tell every active manager (except the requester) about a new request.
// Saves the in-app bell notification and sends browser push, via the same
// createNotification helper the rest of Orbit uses.
async function notifyManagers(request) {
  const { rows: requester } = await pool.query(
    'select name from members where id = $1',
    [request.requested_by]
  );
  const requesterName = requester[0]?.name || 'A member';

  const { rows: managers } = await pool.query(
    `select id from members
      where role = 'manager' and active = true and id <> $1`,
    [request.requested_by]
  );
  if (!managers.length) return;

  await sendToMany(
    managers.map(m => m.id),
    'New task request',
    `${requesterName} requested "${request.title}" for ${request.project_name}`,
    {
      type: 'task_request',
      entityType: 'task_request',
      entityId: request.id,
      url: '/requested-tasks',
      eventKey: `task_request:${request.id}`,
    }
  );
}

/* ---------------------------------------------------------------------
 * Editing a request after it was sent
 *
 *  - pending / declined: the member edits it directly (a declined request
 *    goes back to pending, so it is a resubmit).
 *  - approved: no direct edit. The member sends a "change request"
 *    (pending_change), the manager approves or rejects it, and an approved
 *    change is applied to the request and to its task. Once the task has
 *    left Todo, no change can be requested or applied.
 * ------------------------------------------------------------------- */

function readFields(body) {
  const title = String(body?.title ?? '').trim();
  const project_name = String(body?.project_name ?? '').trim();
  const description = String(body?.description ?? '').trim();
  const due_date = body?.due_date ? String(body.due_date).slice(0, 10) : '';

  if (!title) throw httpError(400, 'Task name is required.');
  if (!project_name) throw httpError(400, 'Project name is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due_date)) throw httpError(400, 'Due date is required.');
  if (title.length > 200 || project_name.length > 200 || description.length > 5000) {
    throw httpError(400, 'One of the fields is too long.');
  }
  return { title, project_name, description, due_date };
}

// The member's own request, or a 404 (never reveal other people's requests).
async function ownRequest(id, user) {
  const request = await getRequest(id);
  if (!request || String(request.requested_by) !== String(user.id)) {
    throw httpError(404, 'This request no longer exists.');
  }
  return request;
}

const FIELD_KEYS = ['title', 'project_name', 'description', 'due_date'];
const sameFields = (a, b) => FIELD_KEYS.every((k) => String(a[k] ?? '') === String(b[k] ?? ''));

function stageIsTodo(stage) {
  return String(stage || '').trim().toLowerCase() === 'todo';
}

async function requesterName(user) {
  if (user.name) return user.name;
  const { rows } = await pool.query('select name from members where id = $1', [user.id]);
  return rows[0]?.name || 'A member';
}

async function notifyManagersOf(request, user, title, body, key) {
  const { rows: managers } = await pool.query(
    `select id from members where role = 'manager' and active = true and id <> $1`,
    [user.id]
  );
  if (!managers.length) return;
  await sendToMany(managers.map((m) => m.id), title, body, {
    type: 'task_request',
    entityType: 'task_request',
    entityId: request.id,
    url: '/requested-tasks',
    eventKey: key,
  });
}

// Pending or declined request: edit in place.
async function editRequest(id, user, body) {
  const fields = readFields(body);
  const current = await ownRequest(id, user);

  if (current.status === 'approved') {
    throw httpError(409, 'This request is approved. Send a change request instead.');
  }

  const resubmit = current.status === 'declined';
  const { rows } = await pool.query(
    `update task_requests
        set title = $2, project_name = $3, description = $4, due_date = $5,
            edited_at = now(),
            status = 'pending', handled_by = null, handled_at = null, admin_note = null
      where id = $1 and requested_by = $6 and status in ('pending', 'declined')
      returning id`,
    [id, fields.title, fields.project_name, fields.description, fields.due_date, user.id]
  );
  if (!rows[0]) throw await notPendingError(id);
  await recordActivity(user.id, 'request');

  const request = await getRequest(id);
  liveEvents.taskRequestChanged(user.id);

  const name = await requesterName(user);
  notifyManagersOf(
    request,
    user,
    resubmit ? 'Task request resubmitted' : 'Task request edited',
    `${name} ${resubmit ? 'resubmitted' : 'edited'} "${request.title}" for ${request.project_name}`,
    `task_request_edit:${id}:${Date.now()}`
  ).catch((err) => console.error('[task-request] notify edit failed:', err?.message));

  return request;
}

// Approved request: the member proposes new values for a manager to review.
async function proposeChange(id, user, body) {
  const fields = readFields(body);
  const current = await ownRequest(id, user);

  if (current.status !== 'approved') {
    throw httpError(409, 'Only an approved request needs a change request. Edit it directly.');
  }
  if (current.task_id && !stageIsTodo(current.task_stage)) {
    throw httpError(409, 'Work on this task has already started, so it can no longer be changed here. Add a comment on the task instead.');
  }
  if (sameFields(fields, current)) throw httpError(400, 'Nothing was changed.');

  const { rows } = await pool.query(
    `update task_requests
        set pending_change = $2::jsonb, pending_change_at = now()
      where id = $1 and requested_by = $3 and status = 'approved'
      returning id`,
    [id, JSON.stringify(fields), user.id]
  );
  if (!rows[0]) throw httpError(409, 'This request can no longer be changed.');
  await recordActivity(user.id, 'request');

  const request = await getRequest(id);
  liveEvents.taskRequestChanged(user.id);

  const name = await requesterName(user);
  notifyManagersOf(
    request,
    user,
    'Task change requested',
    `${name} asked to change "${request.title}"`,
    `task_request_change:${id}:${Date.now()}`
  ).catch((err) => console.error('[task-request] notify change failed:', err?.message));

  return request;
}

async function withdrawChange(id, user) {
  await ownRequest(id, user);
  await pool.query(
    `update task_requests set pending_change = null, pending_change_at = null
      where id = $1 and requested_by = $2`,
    [id, user.id]
  );
  liveEvents.taskRequestChanged(user.id);
  return getRequest(id);
}

async function notifyRequesterOfChange(request, user, approved, note) {
  if (String(request.requested_by) === String(user.id)) return;
  let actor = user.name;
  if (!actor) {
    const { rows } = await pool.query('select name from members where id = $1', [user.id]);
    actor = rows[0]?.name || 'An admin';
  }
  let body = `${actor} ${approved ? 'approved' : 'rejected'} your change to "${request.title}"`;
  if (note) body += `. Note: ${note.slice(0, 200)}`;
  await createNotification(
    request.requested_by,
    approved ? 'Change approved' : 'Change rejected',
    body,
    {
      type: 'task_request_update',
      entityType: 'task_request',
      entityId: request.id,
      url: '/task-request?tab=mine',
      eventKey: `task_request_change_result:${request.id}:${Date.now()}`,
    }
  );
}

// Manager approves the proposed change: applied to the request and its task.
async function approveChange(id, user, { note = null } = {}) {
  const adminNote = cleanNote(note);
  const client = await pool.connect();
  let requesterId;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `select tr.pending_change, tr.task_id, tr.requested_by, t.stage as task_stage
         from task_requests tr
         left join tasks t on t.id = tr.task_id
        where tr.id = $1 for update of tr`,
      [id]
    );
    const row = rows[0];
    if (!row) throw httpError(404, 'This request no longer exists.');
    if (!row.pending_change) throw httpError(409, 'There is no pending change on this request.');
    if (row.task_id && row.task_stage && !stageIsTodo(row.task_stage)) {
      throw httpError(409, 'Work on the task has already started. Reject this change instead.');
    }
    requesterId = row.requested_by;

    const c = readFields(row.pending_change);
    await client.query(
      `update task_requests
          set title = $2, project_name = $3, description = $4, due_date = $5,
              edited_at = now(), pending_change = null, pending_change_at = null
        where id = $1`,
      [id, c.title, c.project_name, c.description, c.due_date]
    );
    if (row.task_id && row.task_stage) {
      await client.query(
        `update tasks
            set title = $2, description = $3, due_date = $4, updated_at = now()
          where id = $1`,
        [row.task_id, c.title.slice(0, 500), c.description, c.due_date]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const request = await getRequest(id);
  liveEvents.taskRequestChanged(requesterId);
  notifyRequesterOfChange(request, user, true, adminNote).catch((err) =>
    console.error('[task-request] notify change result failed:', err?.message)
  );
  return request;
}

async function rejectChange(id, user, { note = null } = {}) {
  const adminNote = cleanNote(note);
  const { rows } = await pool.query(
    `update task_requests set pending_change = null, pending_change_at = null
      where id = $1 and pending_change is not null
      returning requested_by`,
    [id]
  );
  if (!rows[0]) throw httpError(409, 'There is no pending change on this request.');

  const request = await getRequest(id);
  liveEvents.taskRequestChanged(rows[0].requested_by);
  notifyRequesterOfChange(request, user, false, adminNote).catch((err) =>
    console.error('[task-request] notify change result failed:', err?.message)
  );
  return request;
}

module.exports = {
  STATUSES,
  createRequest,
  listRequests,
  listMine,
  getRequest,
  approveRequest,
  declineRequest,
  cancelRequest,
  editRequest,
  proposeChange,
  withdrawChange,
  approveChange,
  rejectChange,
  deleteRequest,
  notifyManagers,
};
