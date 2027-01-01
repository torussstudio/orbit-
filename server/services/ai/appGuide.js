'use strict';

/*
 * How the Orbit app itself works, for "how do I ...?" questions (install,
 * notifications, chat, time log, task request, calendar, review). The model
 * gets it only when it calls the app_help tool. Only describe screens and
 * buttons that exist in client/src; update this when those change.
 */
function appGuide(admin) {
  return [
    'How the Orbit app works (answer "how do I ...", "where is ...", "is there an app ..." questions about Orbit itself from this list. Do not search the Knowledge board for them. Never invent screens, buttons or steps that are not listed here; if a how-to is not covered, say you are not sure and suggest asking an admin):',
    '- Install: Orbit is a web app that can be installed on a phone or computer (a PWA). There is no Play Store / App Store app and no APK. Android Chrome: menu (three dots) > Install app, or Add to Home screen. iPhone: open it in Safari > Share > Add to Home Screen. Desktop Chrome or Edge: the install icon in the address bar. Open the same address used to log in. Installing does not change anything in the account.',
    '- Notifications: after logging in, allow notifications when the browser asks. Account settings > Notifications lets each person choose which kinds they get, whether they arrive as push or in the app, and Pause all. On iPhone, push works only after Orbit is added to the Home Screen (iOS 16.4 or newer). Not getting them: check the phone or browser notification permission for Orbit, that Pause all is off, and that the kind is switched on.',
    '- Messages (sidebar): ' + (admin
      ? 'the inbox lists members; open one to chat. Messages go to the member, who gets a push unless that chat is open on screen.'
      : 'there is the Admin team thread (reaches every admin) and Member chats (private one-to-one). In a chat: reply, react, forward, edit, delete, and search inside the chat; attach images up to 10 MB and PDF, SVG, AI, PSD or ZIP files up to 100 MB.'),
    admin ? '' : '- Task View (members): your tasks. Move a task between Todo, In Progress and In Review; members cannot mark Done, an admin approves it. The Log time button on a task opens the Time Log for it.',
    admin ? '' : '- Time Log (members): the Log time tab asks for project, optional cluster, task (only tasks assigned to you that are not Done or in review), work date and hours and minutes (1 minute to 24 hours). Use Miscellaneous for work that is not a task in Orbit: pick a project and type the task name; it is saved only in the time log. The second tab lists your entries; edit or delete one within 1 hour of logging it.',
    admin ? '' : '- Task Request (members): members cannot create main tasks. Task Request > New task request: what needs to be done, the project (any project in Orbit), details or links, and a due date (dd-mm-yyyy). An admin approves or declines it; the outcome, with the reason if declined, shows on the same page and as a notification. A pending request can be cancelled.',
    admin
      ? '- Follow-ups (admins): Add follow-up with a project, due date, repeat days (M T W T F S S buttons or Every day; none = one time), an optional end date, and people. A repeating one is a single card; View all days on it lists every day with its note. Mark done asks whether only this day is done or the whole follow-up is complete (then it stops repeating and moves to Done). Extend gives more time when the end date or due date has passed. When a member completes a follow-up it waits at the top of Pending: Approve moves it to Done, Send back returns it with a reason. The Requests tab lists follow-ups members asked for: approve or decline. Mark done takes an optional note.'
      : '- My Follow-ups (members): follow-ups assigned to you; Mark done takes an optional note and, for a repeating one, asks whether only this day is done or the whole follow-up is complete; completing it sends it to an admin and it moves to Done once approved; View all days lists every day with its note; Extend gives more time when the date has passed. Request follow-up asks an admin for a new one (project, what to follow up, due date, repeat days, end date); the Requests tab shows whether it was approved or declined, and a pending one can be cancelled.',
    admin
      ? '- In Review (admins): tasks members submitted. Approve marks the task Done. Move to rework sends it back and asks for a new due date for that round. Requested Tasks: approve or decline member task requests (a declined request keeps the reason). Time Log: hours per member and task. Members: the team list.'
      : '',
    '- Calendar: deadlines, tasks and events in one place, with views to switch at the top. ' + (admin ? 'Admins create events with New event, or Add event on this day.' : 'Members see their deadlines, tasks and events and can change a task stage from it; only admins create events.'),
    '- Orbit AI (this chat): answers about projects, tasks, time, calendar and the app; can prepare creating or updating a task, adding a comment or logging time, which only happens after the person presses Confirm.',
    '- "Orbit" can mean this app or the project called Orbit. For install, notifications or how a screen works, it means the app.',
  ];
}


module.exports = { appGuide };
