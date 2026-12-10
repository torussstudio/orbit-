import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '../../api/client';
import { cachedMembers, rememberMembers } from '../../api/membersCache';
import DatePicker from '../ui/DatePicker';
import Select from '../ui/Select';
import ConfirmModal from '../ui/ConfirmModal';

/*
 * Member activity -> Leave (managers).
 * Mark a member's leave (a day or a range) or a company holiday. These days
 * never break a work streak and never add to one, and a member on leave is
 * not listed as idle. API: /api/leaves.
 */

const SURFACE =
  'rounded-2xl border border-[color:var(--border)] bg-[color:var(--bg-2)] shadow-[0_1px_2px_rgba(15,23,42,0.05)]';
const LABEL = 'mb-1.5 block text-[11px] font-medium uppercase tracking-[0.06em] text-[color:var(--text-3)]';
const INPUT =
  'h-9 w-full rounded-lg border border-[color:var(--border)] bg-[color:var(--bg-2)] px-3 text-[13px] text-[color:var(--text)] placeholder:text-[color:var(--text-3)] hover:border-[color:var(--border-bright)] focus-visible:border-[color:var(--accent)] focus-visible:outline-none';
const BTN_PRIMARY =
  'inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border-none bg-[color:var(--accent)] px-4 text-[13px] font-semibold text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60';
const BTN_QUIET =
  'cursor-pointer rounded-md border-none bg-transparent px-2 py-1 text-xs font-medium text-[color:var(--text-2)] hover:bg-[color:var(--bg-3)] hover:text-[color:var(--danger)]';

const DAY_MS = 86400000;
const FMT = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const FMT_YEAR = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const ms = (day) => Date.parse(`${day}T00:00:00Z`);
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

function rangeLabel(from, to) {
  return from === to ? FMT.format(ms(from)) : `${FMT.format(ms(from))} to ${FMT.format(ms(to))}`;
}

// Consecutive days of one member (or the holiday group) become one range.
// A Sunday between two days does not split a range.
function groupRanges(leaves) {
  const byWho = new Map();
  for (const l of leaves) {
    const key = l.member_id == null ? 'holiday' : String(l.member_id);
    if (!byWho.has(key)) byWho.set(key, []);
    byWho.get(key).push(l);
  }
  const out = [];
  for (const [key, items] of byWho) {
    items.sort((a, b) => (a.leave_date < b.leave_date ? -1 : 1));
    let cur = null;
    for (const l of items) {
      const gap = cur ? (ms(l.leave_date) - ms(cur.to)) / DAY_MS : 0;
      const sundayOnly = cur && gap === 2 && new Date(ms(l.leave_date) - DAY_MS).getUTCDay() === 0;
      if (cur && (gap === 1 || sundayOnly) && (l.note || '') === (cur.note || '')) {
        cur.to = l.leave_date;
        cur.ids.push(l.id);
      } else {
        cur = {
          key: `${key}:${l.leave_date}`,
          who: key,
          name: l.member_id == null ? 'Company holiday' : l.member_name || 'Member',
          holiday: l.member_id == null,
          from: l.leave_date,
          to: l.leave_date,
          note: l.note || '',
          ids: [l.id],
        };
        out.push(cur);
      }
    }
  }
  return out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.name.localeCompare(b.name)));
}

export default function LeaveTab() {
  const today = istToday();
  const [members, setMembers] = useState(() => cachedMembers() || []);
  const [holiday, setHoliday] = useState(false);
  const [picked, setPicked] = useState([]);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');

  const [state, setState] = useState({ loading: true, error: '', leaves: [] });
  const [toRemove, setToRemove] = useState(null);
  const [removing, setRemoving] = useState(false);

  const listFrom = useMemo(() => iso(ms(today) - 30 * DAY_MS), [today]);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/leaves', { params: { from: listFrom } });
      setState({ loading: false, error: '', leaves: res.data?.leaves || [] });
    } catch {
      setState((s) => ({ ...s, loading: false, error: 'Could not load leave days.' }));
    }
  }, [listFrom]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (cachedMembers()) return;
    api
      .get('/members')
      .then((res) => setMembers(rememberMembers(res.data) || []))
      .catch(() => {});
  }, []);

  const people = useMemo(
    () =>
      members
        .filter((m) => m.active !== false && m.role === 'member')
        .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    [members],
  );
  const options = useMemo(
    () =>
      people
        .filter((m) => !picked.includes(String(m.id)))
        .map((m) => ({ value: String(m.id), label: m.name })),
    [people, picked],
  );
  const nameOf = (id) => people.find((m) => String(m.id) === id)?.name || 'Member';

  const submit = async (e) => {
    e.preventDefault();
    if (saving) return;
    setError('');
    setFlash('');
    if (!holiday && !picked.length) return setError('Choose at least one member.');
    if (!from) return setError('Choose a start date.');
    if (to && to < from) return setError('The end date is before the start date.');

    setSaving(true);
    try {
      const res = await api.post('/leaves', {
        holiday,
        member_ids: holiday ? undefined : picked,
        from,
        to: to || from,
        note: note.trim() || undefined,
      });
      const { added, skipped } = res.data || {};
      setFlash(
        added
          ? `Marked ${added} ${added === 1 ? 'day' : 'days'}${skipped ? ` (${skipped} already marked)` : ''}.`
          : 'Those days were already marked.',
      );
      setPicked([]);
      setNote('');
      setTo('');
      await load();
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const confirmRemove = async () => {
    if (!toRemove) return;
    setRemoving(true);
    try {
      await api.delete('/leaves', { data: { ids: toRemove.ids } });
      setToRemove(null);
      await load();
    } catch {
      setState((s) => ({ ...s, error: 'Could not remove it.' }));
      setToRemove(null);
    } finally {
      setRemoving(false);
    }
  };

  const ranges = useMemo(() => groupRanges(state.leaves), [state.leaves]);
  const upcoming = ranges.filter((r) => r.to >= today);
  const past = ranges.filter((r) => r.to < today).reverse();

  const Row = ({ r }) => (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 sm:px-5">
      <div className="min-w-0">
        <p className="m-0 flex flex-wrap items-center gap-2 text-[13px] font-medium text-[color:var(--text)]">
          {r.name}
          {r.holiday && (
            <span className="rounded-full bg-[color:var(--accent-light)] px-2 py-0.5 text-[11px] font-semibold text-[color:var(--accent)]">
              Everyone
            </span>
          )}
        </p>
        <p className="m-0 mt-0.5 text-xs tabular-nums text-[color:var(--text-3)]">
          {rangeLabel(r.from, r.to)}
          {r.from.slice(0, 4) !== today.slice(0, 4) && ` · ${FMT_YEAR.format(ms(r.from)).split(' ').pop()}`}
          {r.note && <span className="[overflow-wrap:anywhere]"> · {r.note}</span>}
        </p>
      </div>
      <button type="button" className={BTN_QUIET} onClick={() => setToRemove(r)}>
        Remove
      </button>
    </li>
  );

  return (
    <div className="flex flex-col gap-5">
      <form onSubmit={submit} className={`${SURFACE} p-4 sm:p-5`} noValidate>
        <h2 className="m-0 text-[15px] font-semibold tracking-[-0.015em] text-[color:var(--text)]">Mark leave</h2>
        <p className="m-0 mt-1 text-[12.5px] leading-relaxed text-[color:var(--text-3)]">
          Leave and company holidays do not break a work streak and do not add to it. Sundays are skipped.
        </p>

        <label className="mt-4 flex w-fit cursor-pointer items-center gap-2 text-[13px] text-[color:var(--text)]">
          <input type="checkbox" checked={holiday} onChange={(e) => setHoliday(e.target.checked)} />
          Company holiday (everyone)
        </label>

        {!holiday && (
          <div className="mt-4">
            <span className={LABEL}>Members</span>
            {picked.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {picked.map((id) => (
                  <span
                    key={id}
                    className="inline-flex items-center gap-1 rounded-full bg-[color:var(--bg-3)] py-1 pl-3 pr-1.5 text-[12.5px] text-[color:var(--text)]"
                  >
                    {nameOf(id)}
                    <button
                      type="button"
                      aria-label={`Remove ${nameOf(id)}`}
                      className="grid size-5 cursor-pointer place-items-center rounded-full border-none bg-transparent text-[color:var(--text-3)] hover:text-[color:var(--danger)]"
                      onClick={() => setPicked((p) => p.filter((x) => x !== id))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="max-w-[320px]">
              <Select
                value=""
                onChange={(v) => v && setPicked((p) => [...p, String(v)])}
                options={options}
                placeholder={picked.length ? 'Add another member' : 'Choose a member'}
                aria-label="Add a member"
              />
            </div>
          </div>
        )}

        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <span className={LABEL}>From</span>
            <DatePicker value={from} onChange={setFrom} placeholder="dd-mm-yyyy" />
          </div>
          <div>
            <span className={LABEL}>
              To <span className="font-normal normal-case tracking-normal">(optional, for a range)</span>
            </span>
            <DatePicker value={to} onChange={setTo} placeholder="Same day" />
          </div>
          <div className="sm:col-span-2 lg:col-span-1">
            <label className={LABEL} htmlFor="leave-note">
              Note <span className="font-normal normal-case tracking-normal">(optional)</span>
            </label>
            <input
              id="leave-note"
              className={INPUT}
              value={note}
              maxLength={200}
              onChange={(e) => setNote(e.target.value)}
              placeholder={holiday ? 'e.g. Christmas' : 'e.g. Sick leave'}
            />
          </div>
        </div>

        {error && (
          <p role="alert" className="m-0 mt-4 text-[13px] text-[color:var(--danger)]">
            {error}
          </p>
        )}
        {flash && (
          <p role="status" className="m-0 mt-4 text-[13px] font-medium text-[color:var(--accent)]">
            {flash}
          </p>
        )}

        <div className="mt-4 flex justify-end">
          <button type="submit" className={BTN_PRIMARY} disabled={saving}>
            {saving ? 'Saving…' : holiday ? 'Add holiday' : 'Mark leave'}
          </button>
        </div>
      </form>

      {state.error && (
        <p role="alert" className="m-0 text-[13px] text-[color:var(--danger)]">
          {state.error}{' '}
          <button type="button" className="cursor-pointer border-none bg-transparent p-0 font-semibold text-[color:var(--accent)]" onClick={load}>
            Retry
          </button>
        </p>
      )}

      <section className={`${SURFACE} overflow-hidden`} aria-label="Upcoming leave">
        <h3 className="m-0 border-b border-[color:var(--border)] px-4 py-3 text-[13px] font-semibold text-[color:var(--text)] sm:px-5">
          Today and upcoming
        </h3>
        {state.loading ? (
          <p className="m-0 px-5 py-6 text-[13px] text-[color:var(--text-3)]">Loading…</p>
        ) : upcoming.length === 0 ? (
          <p className="m-0 px-5 py-6 text-[13px] text-[color:var(--text-3)]">No leave or holidays marked.</p>
        ) : (
          <ul className="m-0 list-none divide-y divide-[color:var(--border)] p-0">
            {upcoming.map((r) => (
              <Row key={r.key} r={r} />
            ))}
          </ul>
        )}
      </section>

      {past.length > 0 && (
        <section className={`${SURFACE} overflow-hidden`} aria-label="Past leave">
          <h3 className="m-0 border-b border-[color:var(--border)] px-4 py-3 text-[13px] font-semibold text-[color:var(--text)] sm:px-5">
            Last 30 days
          </h3>
          <ul className="m-0 list-none divide-y divide-[color:var(--border)] p-0">
            {past.map((r) => (
              <Row key={r.key} r={r} />
            ))}
          </ul>
        </section>
      )}

      <ConfirmModal
        isOpen={!!toRemove}
        title="Remove leave"
        message={
          toRemove
            ? `Remove ${toRemove.name} (${rangeLabel(toRemove.from, toRemove.to)})? Those days will count as normal working days again.`
            : ''
        }
        confirmText="Remove"
        isDangerous={true}
        onConfirm={confirmRemove}
        onCancel={() => setToRemove(null)}
        loading={removing}
      />
    </div>
  );
}
