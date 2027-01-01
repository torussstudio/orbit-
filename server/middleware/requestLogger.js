/*
 * What of the address goes into the log. The invitation token is a secret
 * link, and the query string can hold search text and email addresses.
 */
function loggedPath(url) {
  return String(url)
    .split("?")[0]
    .replace(/(\/members\/invitation\/)[^/]+/i, "$1[token]");
}

function requestLogger(req, res, next) {
  const startedAt = Date.now();

  res.on("finish", () => {
    process.stdout.write(
      `${JSON.stringify({
        event: "http_request",
        method: req.method,
        path: loggedPath(req.originalUrl),
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
      })}\n`,
    );
  });

  next();
}

module.exports = { requestLogger, loggedPath };