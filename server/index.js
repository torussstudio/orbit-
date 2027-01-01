const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");

const {
  config,
  validateEnv,
} = require("./config/env");

const {
  errorHandler,
  notFoundHandler,
} = require("./middleware/errorHandler");

const {
  apiLimiter,
  streamLimiter,
} = require("./middleware/rateLimit");

const {
  requestLogger,
} = require("./middleware/requestLogger");

const authRoutes =
  require("./routes/auth");

const memberRoutes =
  require("./routes/members");

const projectRoutes =
  require("./routes/projects");

const taskRoutes =
  require("./routes/tasks");

const clusterRoutes =
  require("./routes/clusters");

const credentialRoutes =
  require("./routes/credentials");

const knowledgeRoutes =
  require("./routes/knowledge");

const dashboardRoutes =
  require("./routes/dashboard");

const calendarRoutes =
  require("./routes/calendar");

const notificationRoutes =
  require("./routes/notifications");

const eventRoutes =
  require("./routes/events");

const timeLogRoutes =
  require("./routes/timeLog");

const memberActivityRoutes =
  require("./routes/memberActivity");

const overdueReasonRoutes =
  require("./routes/overdueReasons");

const preferenceRoutes =
  require("./routes/preferences");

const messageRoutes =
  require("./routes/messages");

const app = express();

/*
 * Required when running behind Nginx,
 * Cloudflare, load balancer, etc.
 *
 * TRUST_PROXY_HOPS = how many reverse proxies
 * sit between the browser and this process.
 * Each proxy adds the address it received the
 * request from to the end of X-Forwarded-For,
 * and req.ip is read that many entries from
 * the end. Whatever a browser puts in that
 * header itself sits further left and is
 * ignored, so it cannot be used to fake an
 * address or to get around the rate limiters
 * (they count per req.ip).
 *
 * Default 1 (unchanged): the nginx inside this
 * container. With a second nginx in front of
 * the container (the VPS one) it must be 2,
 * otherwise req.ip is that nginx's address,
 * the same for every member.
 *
 * Never larger than the real number of
 * proxies: the extra entry would be one the
 * browser controls.
 *
 * req.ip is only shown and logged (sessions
 * list, sign-in alert) and used as the rate
 * limit key. It is never used for auth.
 */
function trustProxyHops() {
  const value = Number.parseInt(
    process.env.TRUST_PROXY_HOPS,
    10,
  );

  return Number.isInteger(value) &&
    value >= 0 &&
    value <= 5
    ? value
    : 1;
}

app.set("trust proxy", trustProxyHops());

console.log(
  `[proxy] trust proxy: ${trustProxyHops()} hop(s) (TRUST_PROXY_HOPS).`,
);

app.use(requestLogger);

/*
 * Validate environment early.
 */
for (const warning of validateEnv()) {
  console.error(
    `[env] ${warning}`,
  );
}

app.use(
  helmet({
    contentSecurityPolicy:
      config.isProd
        ? undefined
        : false,

    crossOriginEmbedderPolicy:
      false,

    crossOriginResourcePolicy: {
      policy: "cross-origin",
    },
  }),
);

/*
 * Cookie parser MUST come before routes.
 */
app.use(cookieParser());

/*
 * CORS
 */
app.use(
  cors({
    origin(origin, callback) {
      /*
       * Allow requests without an Origin header.
       */
      if (!origin) {
        return callback(null, true);
      }

      if (
        config.clientOrigins.includes(
          origin,
        )
      ) {
        return callback(
          null,
          true,
        );
      }

      return callback(
        new Error(
          `CORS blocked for origin: ${origin}`,
        ),
      );
    },

    credentials: true,

    methods: [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ],

    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Orbit-Client",
    ],

    /*
     * Lets a cross-origin client read the real list total
     * sent by capped list endpoints.
     */
    exposedHeaders: [
      "X-Total-Count",
    ],
  }),
);

app.use(
  express.json({
    limit: "2mb",
  }),
);

app.use(
  express.urlencoded({
    extended: true,
    limit: "2mb",
  }),
);

/*
 * Live events stream (SSE). OFF unless
 * LIVE_EVENTS_ENABLED=true (answers 204).
 *
 * Mounted before the general API limiter:
 * the stream is one long-lived request with
 * its own limit, so reconnects never use up
 * the normal API budget.
 *
 * There is no compression middleware in this
 * app, so nothing buffers the stream here.
 */
app.use(
  "/api/events",
  streamLimiter,
  eventRoutes,
);

app.use(
  "/api",
  apiLimiter,
);

/*
 * Routes
 */
app.use(
  "/api/auth",
  authRoutes,
);

app.use(
  "/api/members",
  memberRoutes,
);

app.use(
  "/api/projects",
  projectRoutes,
);

app.use(
  "/api/tasks",
  taskRoutes,
);

app.use(
  "/api/clusters",
  clusterRoutes,
);

app.use(
  "/api/credentials",
  credentialRoutes,
);

app.use(
  "/api/knowledge",
  knowledgeRoutes,
);

/*
 * Project follow-ups (assigned reminders, separate from tasks).
 */
app.use(
  "/api/followups",
  require("./routes/followups"),
);
app.use(
  "/api/leaves",
  require("./routes/leaves"),
);

app.use(
  "/api/dashboard",
  dashboardRoutes,
);

app.use(
  "/api/calendar",
  calendarRoutes,
);

app.use(
  "/api/notifications",
  notificationRoutes,
);

app.use(
  "/api/search",
  require("./routes/search"),
);

app.use(
  '/api/task-requests',
   require('./routes/taskRequests')
);

/*
 * Messages: members <-> admin team (shared
 * inbox). Access is checked per conversation
 * in services/messageService.js.
 */
app.use(
  "/api/messages",
  messageRoutes,
);

/*
 * Orbit AI assistant (services/ai). Off until GEMINI_API_KEY is set; each
 * person's questions are limited per day (AI_DAILY_LIMIT).
 */
app.use(
  "/api/assistant",
  require("./routes/assistant"),
);

/*
 * Time Log: members add their own time entries,
 * managers see / edit / delete them per project
 * and per member.
 */
app.use(
  "/api/time-log",
  timeLogRoutes,
);

/*
 * Member Activity report (managers only): per member, tasks
 * created / sent to In Review / done / sent to rework per IST day.
 */
app.use(
  "/api/member-activity",
  memberActivityRoutes,
);

/*
 * Overdue tasks: the assignee says why, the manager decides.
 */
app.use(
  "/api/overdue-reasons",
  overdueReasonRoutes,
);

/*
 * Unlock page of an account locked for inactivity (no sign-in; the token
 * from the unlock mail is the permission).
 */
app.use(
  "/api/account-lock",
  require("./routes/accountLock"),
);

/*
 * Per-user preferences (theme). Any logged-in user,
 * only ever their own row.
 */
app.use(
  "/api/preferences",
  preferenceRoutes,
);

/*
 * Health
 */
app.get("/", (req, res) => {
  res.json({
    message:
      "Orbit Education API v1.0",
  });
});

app.get(
  "/health",
  async (req, res) => {
    let dbOk = false;

    if (config.databaseUrl) {
      try {
        const db = require("./db");

        await db.query(
          "SELECT 1",
        );

        dbOk = true;
      } catch (_) {
        dbOk = false;
      }
    }

    res.json({
      status: dbOk
        ? "ok"
        : "degraded",

      uptime:
        process.uptime(),
    });
  },
);

/*
 * Error handling
 */
app.use(
  notFoundHandler,
);

app.use(
  errorHandler,
);

/*
 * Background jobs
 */
const {
  scheduleDailyReminders,
} = require("./utils/dailyReminder");

scheduleDailyReminders();

/*
 * Daily "log in to Orbit" push at 11:00 IST (LOGIN_REMINDER_HOUR),
 * except on days off. Off with LOGIN_REMINDER_ENABLED=false.
 */
const {
  scheduleLoginReminders,
} = require("./utils/loginReminder");

scheduleLoginReminders();

/*
 * Work-streak milestone notification (5, 10, 25 ... working days in a
 * row). Off with STREAK_MILESTONES_ENABLED=false.
 */
const {
  scheduleStreakMilestones,
} = require("./utils/streakMilestones");

scheduleStreakMilestones();

/*
 * Deadline reminders are OFF unless
 * DEADLINE_REMINDERS_ENABLED=true.
 */
const {
  scheduleDeadlineReminders,
} = require("./utils/deadlineReminder");

scheduleDeadlineReminders();

/*
 * Repeating follow-ups: creates each day's follow-ups.
 */
const {
  scheduleFollowupRepeat,
} = require("./utils/followupRepeat");

scheduleFollowupRepeat();

/*
 * Follow-up reminders (due today / overdue). On by default; off with
 * FOLLOWUP_REMINDERS_ENABLED=false.
 */
const {
  scheduleFollowupReminders,
} = require("./utils/followupReminder");

scheduleFollowupReminders();

/*
 * Proactive nudges: started tasks that went quiet, and tasks waiting in
 * review. On by default; off with STALE_NUDGES_ENABLED=false.
 */
const {
  scheduleStaleTaskNudges,
} = require("./utils/staleTaskNudge");

scheduleStaleTaskNudges();

/*
 * Inactivity lock: unlock mails need INACTIVITY_LOCK_EMAIL, automatic
 * locking also INACTIVITY_LOCK_ENABLED=true. Off by default.
 */
const {
  scheduleInactivityLock,
} = require("./utils/inactivityLock");

scheduleInactivityLock();

/*
 * Cleanup of old refresh-token rows is OFF
 * unless REFRESH_TOKEN_CLEANUP_ENABLED=true.
 */
const {
  scheduleRefreshTokenCleanup,
} = require("./utils/refreshTokenCleanup");

scheduleRefreshTokenCleanup();

/*
 * Local development server.
 */
if (
  !config.isVercel &&
  config.nodeEnv !== "production"
) {
  const PORT =
    config.port;

  const server =
    app.listen(
      PORT,
      () => {
        console.log(
          `Server running on http://localhost:${PORT}`,
        );
      },
    );

  const db =
    require("./db");

  const shutdown =
    async (signal) => {
      console.log(
        `[server] ${signal} received, shutting down…`,
      );

      server.close(
        async () => {
          try {
            await db.end();
          } catch (err) {
            console.error(
              "[db] Pool close error:",
              err.message,
            );
          }

          process.exit(0);
        },
      );
    };

  process.on(
    "SIGINT",
    () => shutdown("SIGINT"),
  );

  process.on(
    "SIGTERM",
    () => shutdown("SIGTERM"),
  );
}

module.exports = app;
