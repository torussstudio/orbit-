import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api from "../api/client";

/*
 * Opened from the unlock mail: /unlock#<token>. The token stays after the "#"
 * so it never reaches a server log. Opening the page changes nothing (mail
 * scanners open links too); only the button unlocks.
 */
const formatWhen = (value) =>
  new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(value));

const messageOf = (err) => err.response?.data?.error || "Something went wrong. Please try again.";

const TITLES = { unlocked: "Back in orbit", sent: "New link sent" };

export default function UnlockAccount() {
  const [token] = useState(() => window.location.hash.slice(1));
  const [lock, setLock] = useState(null);
  const [state, setState] = useState("loading"); // loading | ready | saving | unlocked | sent | error
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api.post("/account-lock/info", { token }, { silent: true })
      .then(({ data }) => { if (alive) { setLock(data); setState("ready"); } })
      .catch((err) => { if (alive) { setError(messageOf(err)); setState("error"); } });
    return () => { alive = false; };
  }, [token]);

  const send = async (path, nextState) => {
    setState("saving");
    setError("");
    try {
      await api.post(`/account-lock/${path}`, { token }, { silent: true });
      setState(nextState);
    } catch (err) {
      setError(messageOf(err));
      setState("ready");
    }
  };

  const saving = state === "saving";

  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--bg)] px-4 py-10">
      <section className="w-full max-w-lg rounded-2xl border border-[var(--border)] bg-[var(--bg-2)] p-7 shadow-lg sm:p-9" aria-live="polite">
        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-light)] text-xl font-bold text-[var(--accent)]">O</div>
        <h1 className="m-0 text-2xl font-semibold text-[var(--text)]">{TITLES[state] || "Unlock account"}</h1>

        {state === "loading" && <p className="mt-3 text-sm text-[var(--text-2)]">Checking the link…</p>}

        {lock && (state === "ready" || saving) && (
          <>
            <p className="mt-3 text-sm text-[var(--text-2)]"><strong>{lock.name}</strong> ({lock.email}) was locked for inactivity on {formatWhen(lock.locked_at)}.</p>
            <p className="mt-2 text-sm text-[var(--text-2)]">
              Last activity: {lock.last_activity_at ? `${lock.last_activity || "Activity"}, ${formatWhen(lock.last_activity_at)}` : "none in the last 90 days"}.
            </p>
            {lock.expired ? (
              <>
                <p className="mt-2 text-sm text-[var(--text-2)]">This link has expired. A new one can be sent to the same mailbox.</p>
                <button type="button" className="btn btn-primary mt-5 w-full justify-center" onClick={() => send("new-link", "sent")} disabled={saving}>{saving ? "Sending…" : "Send a new link"}</button>
              </>
            ) : (
              <button type="button" className="btn btn-primary mt-5 w-full justify-center" onClick={() => send("unlock", "unlocked")} disabled={saving}>{saving ? "Unlocking…" : "Unlock account"}</button>
            )}
          </>
        )}

        {state === "unlocked" && <p className="mt-3 text-sm text-[var(--text-2)]">{lock?.name} can sign in again. The 48 hours start over from now.</p>}
        {state === "sent" && <p className="mt-3 text-sm text-[var(--text-2)]">Check the mailbox in a minute or two. This old link no longer works after that.</p>}
        {error && <p role="alert" className="mt-4 rounded-lg bg-[color:color-mix(in_srgb,var(--danger)_10%,transparent)] p-3 text-sm text-[var(--danger)]">{error}</p>}
        {state === "unlocked" && <Link className="mt-5 inline-block text-sm font-medium text-[var(--accent)]" to="/login">Go to sign in</Link>}
      </section>
    </main>
  );
}
