import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { addDays, format, parseISO } from "date-fns";
import api from "../api/client";
import Modal from "../components/ui/Modal";
import ConfirmModal from "../components/ui/ConfirmModal";
import Select from "../components/ui/Select";
import DatePicker from "../components/ui/DatePicker";
import { Loader } from "../components/ui/Loader";
import { useAuth } from "../context/AuthContext";
import { FOLLOWUP_EVENTS, useLiveRefetch } from "../hooks/useLiveEvents";

/*
 * Follow-ups: reminders to chase something (a client reply, a payment, a
 * call) that belong to a project and are assigned to members.
 *
 * NOT tasks: own tables and endpoints (/followups), never mixed into task
 * lists or counts.
 *
 * Used two ways:
 *   - as a tab of Project Detail (`project` prop, managers only): that
 *     project's follow-ups.
 *   - as the /followups page (no `project`): managers see every project's,
 *     members see only the ones assigned to them.
 *
 * Members can request a follow-up; a manager approves it (the add form opens
 * filled in with the request) or declines it, in the Requests tab.
 *
 * Repeating follow-ups: the server creates a day on every date, each with its
 * own done mark and note, and sends one card for all of them. "View all days"
 * on the card lists them. The card stays open until the whole follow-up is
 * completed; when its end date passes first, it can be extended.
 *
 * Completing: a member's completion waits for an admin, who approves it (it
 * moves to Done) or sends it back with a reason. An admin's own is final.
 */

const TITLE_MAX = 255;
const NOTE_MAX = 4000;
const OUTCOME_MAX = 2000;
const REASON_MAX = 1000;

// Labels for the saved frequency_days. The form only offers weekdays (all
// seven = every day); the others are for follow-ups saved before that.
const INTERVAL_LABELS = {
  1: "Every day",
  2: "Once in 2 days",
  3: "Once in 3 days",
  4: "Once in 4 days",
  5: "Once in 5 days",
  7: "Once a week",
};

// 1 = Monday ... 7 = Sunday, as on the server.
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map(
  (name, index) => ({ value: index + 1, name }),
);
const ALL_DAYS = WEEKDAYS.map((d) => d.value);

// "Every day", "Mon, Wed, Fri" ... for a follow-up or request; null = one time.
const repeatLabel = ({ frequency_days: days, weekdays }) => {
  if (weekdays?.length) return weekdays.map((d) => WEEKDAYS[d - 1].name.slice(0, 3)).join(", ");
  return INTERVAL_LABELS[days] || null;
};

// The saved repeat of a follow-up or request, as form values. `interval`
// keeps an older "once in N days" as it is until a day button is used.
const repeatToForm = ({ frequency_days: days, weekdays }) => ({
  weekdays: days === 1 ? ALL_DAYS : weekdays || [],
  interval: days && days !== 1 ? days : null,
});

// `day`, or the first chosen weekday after it (the server does the same).
const firstOnDays = (day, weekdays) => {
  let date = parseISO(day);
  while (!weekdays.includes(date.getDay() || 7)) date = addDays(date, 1);
  return format(date, "EEE, d MMM yyyy");
};

/* -------------------------------------------------------------------------- */
/* STYLES                                                                     */
/* -------------------------------------------------------------------------- */

const focusRing =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--accent)]";

const buttonBase = `inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-[background-color,opacity,transform] duration-200 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;
const primaryButton = `${buttonBase} bg-[var(--accent)] px-4 py-2.5 text-sm text-white hover:opacity-90`;
const modalPrimaryButton = `${buttonBase} bg-[var(--accent)] px-4 py-2.5 text-xs text-white hover:opacity-90`;
const modalSecondaryButton = `${buttonBase} border border-[var(--border)] bg-[var(--bg)] px-4 py-2.5 text-xs text-[var(--text)] hover:bg-[var(--bg-3)]`;
const smallButton = `${buttonBase} border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-xs text-[var(--text)] hover:bg-[var(--bg-3)]`;
const smallAccentButton = `${buttonBase} bg-[var(--accent)] px-3 py-1.5 text-xs text-white hover:opacity-90`;
const iconButton = `inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-3)] transition-[background-color,color] duration-200 hover:bg-[var(--bg-3)] hover:text-[var(--text)] ${focusRing}`;
const dangerIconButton = `inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-3)] transition-[background-color,color] duration-200 hover:bg-[var(--danger)]/10 hover:text-[var(--danger)] ${focusRing}`;
const fieldLabel = "mb-1.5 block text-xs font-medium text-[var(--text-2)]";
const fieldInput =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2.5 text-sm text-[var(--text)] outline-none transition-colors duration-200 placeholder:text-[var(--text-3)] focus:border-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-60";

const SvgIcon = ({ children }) => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const PlusIcon = () => (
  <SvgIcon>
    <path d="M12 5v14M5 12h14" />
  </SvgIcon>
);
const EditIcon = () => (
  <SvgIcon>
    <path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z" />
  </SvgIcon>
);
const TrashIcon = () => (
  <SvgIcon>
    <path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" />
  </SvgIcon>
);

/* -------------------------------------------------------------------------- */
/* HELPERS                                                                    */
/* -------------------------------------------------------------------------- */

// Today's calendar day in India (the app's working time zone), YYYY-MM-DD.
function todayIST() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatDay(day) {
  try {
    return format(parseISO(day), "d MMM yyyy");
  } catch {
    return day;
  }
}

function toast(type, message) {
  window.dispatchEvent(new CustomEvent("orbit:toast", { detail: { type, message } }));
}

function errorText(error, fallback) {
  return error?.response?.data?.error && error.response.status < 500
    ? error.response.data.error
    : fallback;
}

const EMPTY_FORM = {
  project_id: "",
  title: "",
  note: "",
  due_date: "",
  weekdays: [],
  interval: null,
  end_date: "",
  assignee_ids: [],
};

/* -------------------------------------------------------------------------- */
/* SMALL PIECES                                                               */
/* -------------------------------------------------------------------------- */

function Avatar({ member }) {
  const initial = (member?.name?.trim()?.[0] || "?").toUpperCase();

  return member?.avatar_url ? (
    <img
      src={member.avatar_url}
      alt=""
      className="h-6 w-6 rounded-full border border-[var(--bg)] object-cover"
    />
  ) : (
    <span
      aria-hidden="true"
      className="grid h-6 w-6 place-items-center rounded-full border border-[var(--bg)] bg-[var(--accent-light)] text-[10px] font-semibold text-[var(--accent)]"
    >
      {initial}
    </span>
  );
}

const CheckIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12l5 5L20 7" />
  </svg>
);
const CloseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
);

/*
 * "Assign to" picker: a tag-style field (selected people as chips + a search
 * input). The list of people opens in a popover that is portalled to <body>
 * and positioned next to the field, so it never grows the dialog or scrolls
 * inside it (same approach as Select / DatePicker). Anyone active can be
 * picked; the project's own people are listed first.
 *
 * Keyboard: type to search, Up/Down to move, Enter to pick or remove,
 * Backspace on an empty search removes the last chip, Esc closes the list
 * (and not the dialog).
 */
const PICKER_Z_INDEX = 1100; // above the Modal (1000), like Select / DatePicker

function AssigneePicker({ people, selected, onToggle, onSet, disabled, hasProject }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState(null);

  const boxRef = useRef(null);
  const inputRef = useRef(null);
  const panelRef = useRef(null);
  const listId = useRef(`assignees-${Math.random().toString(36).slice(2, 8)}`).current;

  const byId = useMemo(() => new Map(people.map((m) => [String(m.id), m])), [people]);
  const chosen = selected.map((id) => byId.get(String(id))).filter(Boolean);

  const needle = query.trim().toLowerCase();
  const matches = needle ? people.filter((m) => m.name.toLowerCase().includes(needle)) : people;
  const team = matches.filter((m) => m.in_project);
  const others = matches.filter((m) => !m.in_project);
  const flat = [...team, ...others];
  const teamAll = people.filter((m) => m.in_project);
  const teamSelected = teamAll.length > 0 && teamAll.every((m) => selected.includes(String(m.id)));

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  // Place the popover under the field (above it when there is no room below).
  const place = useCallback(() => {
    const el = boxRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const openUp = below < 220 && above > below;
    const room = openUp ? above : below;

    setPos({
      left: r.left,
      width: r.width,
      maxHeight: Math.max(160, Math.min(340, room)),
      top: openUp ? undefined : r.bottom + 6,
      bottom: openUp ? window.innerHeight - r.top + 6 : undefined,
    });
  }, []);

  useEffect(() => {
    if (!open) return undefined;

    place();

    const onScroll = (e) => {
      if (panelRef.current?.contains(e.target)) return; // scrolling the list itself
      place();
    };
    const onPointerDown = (e) => {
      if (boxRef.current?.contains(e.target) || panelRef.current?.contains(e.target)) return;
      close();
    };
    // Capture phase: Esc closes only the list, the dialog stays open.
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        close();
        // Focus stays in the search box; its onFocus must not reopen the list.
      }
    };

    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);

    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, place, close]);

  // The first match is highlighted again whenever the search changes.
  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  const handleKeyDown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setActiveIndex((i) => Math.min(i + 1, Math.max(flat.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      // Never submit the form from here.
      e.preventDefault();
      if (!open) setOpen(true);
      else if (flat[activeIndex]) onToggle(flat[activeIndex].id);
    } else if (e.key === "Backspace" && !query && selected.length > 0) {
      onToggle(selected[selected.length - 1]);
    } else if (e.key === "Tab") {
      close();
    }
  };

  const optionId = (index) => `${listId}-opt-${index}`;

  const option = (m, index) => {
    const checked = selected.includes(String(m.id));
    const active = index === activeIndex;

    return (
      <li
        key={m.id}
        id={optionId(index)}
        data-index={index}
        role="option"
        aria-selected={checked}
        // Keep focus in the search box while clicking.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onToggle(m.id)}
        onMouseEnter={() => setActiveIndex(index)}
        className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-sm ${
          active ? "bg-[var(--bg-3)]" : checked ? "bg-[var(--accent-light)]" : ""
        }`}
      >
        <span
          aria-hidden="true"
          className={`grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border transition-colors ${
            checked
              ? "border-[var(--accent)] bg-[var(--accent)] text-white"
              : "border-[var(--border)] bg-[var(--bg)] text-transparent"
          }`}
        >
          <CheckIcon />
        </span>
        <Avatar member={m} />
        <span className={`min-w-0 flex-1 truncate text-[var(--text)] ${checked ? "font-medium" : ""}`}>
          {m.name}
        </span>
        {m.role === "manager" && (
          <span className="shrink-0 rounded-full bg-[var(--bg-3)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-3)]">
            Admin
          </span>
        )}
      </li>
    );
  };

  const heading = (label, count) => (
    <li role="presentation" className="px-2.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-3)]">
      {label} <span className="font-normal opacity-70">({count})</span>
    </li>
  );

  const showHeadings = team.length > 0 && others.length > 0;

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor={`${listId}-input`} className="text-xs font-medium text-[var(--text-2)]">
          Assign to
        </label>
        <span className="text-xs text-[var(--text-3)]" aria-live="polite">
          {selected.length === 0 ? "No one selected" : `${selected.length} selected`}
        </span>
      </div>

      {/* Field: chips + search */}
      <div
        ref={boxRef}
        onClick={() => {
          if (disabled) return;
          inputRef.current?.focus();
          setOpen(true);
        }}
        className={`flex min-h-11 flex-wrap items-center gap-1.5 rounded-lg border bg-[var(--bg-2)] px-2 py-1.5 transition-colors ${
          open ? "border-[var(--accent)]" : "border-[var(--border)]"
        } ${disabled ? "cursor-not-allowed opacity-60" : "cursor-text"}`}
      >
        {chosen.map((m) => (
          <span
            key={m.id}
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] py-0.5 pl-0.5 pr-1 text-xs text-[var(--text)]"
          >
            <Avatar member={m} />
            <span className="min-w-0 truncate">{m.name}</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggle(m.id);
              }}
              disabled={disabled}
              aria-label={`Remove ${m.name}`}
              className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-[var(--text-3)] hover:bg-[var(--bg-3)] hover:text-[var(--text)] ${focusRing}`}
            >
              <CloseIcon />
            </button>
          </span>
        ))}

        <input
          ref={inputRef}
          id={`${listId}-input`}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && flat[activeIndex] ? optionId(activeIndex) : undefined}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!open) setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          autoComplete="off"
          placeholder={chosen.length === 0 ? "Search or select people" : "Add more…"}
          className="h-8 min-w-[8rem] flex-1 border-0 bg-transparent px-1 text-sm text-[var(--text)] outline-none placeholder:text-[var(--text-3)]"
        />
      </div>

      {/* Popover (portalled, so the dialog never grows or scrolls because of it) */}
      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            style={{
              position: "fixed",
              left: pos.left,
              width: pos.width,
              top: pos.top,
              bottom: pos.bottom,
              maxHeight: pos.maxHeight,
              zIndex: PICKER_Z_INDEX,
            }}
            className="flex flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-2)] shadow-[0_16px_40px_-12px_rgba(0,0,0,0.45)]"
          >
            <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--border)] px-3 py-1.5 text-xs">
              {hasProject && teamAll.length > 0 && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    onSet(
                      teamSelected
                        ? selected.filter((id) => !teamAll.some((m) => String(m.id) === String(id)))
                        : [...new Set([...selected, ...teamAll.map((m) => String(m.id))])],
                    )
                  }
                  className={`min-h-8 rounded-md px-1 font-medium text-[var(--accent)] hover:underline ${focusRing}`}
                >
                  {teamSelected ? "Unselect project team" : "Select project team"}
                </button>
              )}
              {selected.length > 0 && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onSet([])}
                  className={`min-h-8 rounded-md px-1 text-[var(--text-3)] hover:text-[var(--text)] hover:underline ${focusRing}`}
                >
                  Clear all
                </button>
              )}
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  close();
                  inputRef.current?.blur();
                }}
                className={`ml-auto min-h-8 rounded-md px-1 font-medium text-[var(--text-2)] hover:text-[var(--text)] ${focusRing}`}
              >
                Done
              </button>
            </div>

            <ul
              id={listId}
              role="listbox"
              aria-multiselectable="true"
              aria-label="People"
              className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-1.5"
            >
              {people.length === 0 ? (
                <li role="presentation" className="px-3 py-6 text-center text-xs text-[var(--text-3)]">
                  No members found.
                </li>
              ) : flat.length === 0 ? (
                <li role="presentation" className="px-3 py-6 text-center text-xs text-[var(--text-3)]">
                  No one matches “{query.trim()}”. Try a shorter name.
                </li>
              ) : (
                <>
                  {showHeadings && heading("On this project", team.length)}
                  {team.map((m, i) => option(m, i))}
                  {showHeadings && heading("Everyone else", others.length)}
                  {others.map((m, i) => option(m, team.length + i))}
                </>
              )}
            </ul>
          </div>,
          document.body,
        )}
    </div>
  );
}

const plural = (count) => `${count} ${count === 1 ? "day" : "days"}`;
const nextDay = (day) => format(addDays(parseISO(day), 1), "yyyy-MM-dd");

// Repeating, with no day left before its end date.
const isWaiting = (item) => item.approval_state === "waiting";
const noDaysLeft = (item) => item.repeats && !item.next_date;
// The time given is over (or this is the last day): more can be given.
const canExtend = (item, today) =>
  item.open && !isWaiting(item) && (item.repeats ? Boolean(item.end_date) && noDaysLeft(item) : item.due_date < today);

function StatusChip({ item, today }) {
  if (isWaiting(item)) {
    return (
      <span className="rounded-full bg-[var(--accent-light)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
        Waiting for approval
      </span>
    );
  }
  if (!item.open || (item.status === "done" && !noDaysLeft(item))) {
    return (
      <span className="rounded-full bg-[var(--bg-3)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-2)]">
        {!item.open ? (item.finished_at ? "Completed" : "Done") : item.due_date === today ? "Done for today" : "In progress"}
      </span>
    );
  }
  if (item.status === "done") {
    return (
      <span className="rounded-full bg-[var(--danger)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--danger)]">
        Time over, not completed
      </span>
    );
  }
  if (item.series_id && item.overdue_days > 0) {
    return (
      <span className="rounded-full bg-[var(--danger)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--danger)]">
        {plural(item.overdue_days)} overdue
      </span>
    );
  }
  if (item.due_date < today) {
    return (
      <span className="rounded-full bg-[var(--danger)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--danger)]">
        Overdue
      </span>
    );
  }
  if (item.due_date === today) {
    return (
      <span className="rounded-full bg-[var(--accent-light)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
        Due today
      </span>
    );
  }
  return null;
}

// Round M T W T F S S buttons, like an alarm clock.
function WeekdayButtons({ selected, onToggle, disabled }) {
  return (
    <div role="group" aria-label="Repeat on days" className="grid grid-cols-7 gap-1 sm:flex sm:gap-2">
      {WEEKDAYS.map(({ value, name }) => {
        const on = selected.includes(value);
        return (
          <button
            key={value}
            type="button"
            aria-pressed={on}
            aria-label={name}
            title={name}
            disabled={disabled}
            onClick={() => onToggle(value)}
            className={`grid aspect-square w-full max-w-10 place-items-center justify-self-center border text-[13px] font-medium transition-[background-color,color,border-radius] duration-200 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing} ${
              on
                ? "rounded-full border-[var(--accent)] bg-[var(--accent)] text-white"
                : "rounded-xl border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-2)] hover:bg-[var(--bg-3)]"
            }`}
          >
            {name[0]}
          </button>
        );
      })}
    </div>
  );
}

function FrequencyChip({ item }) {
  // Still to do but no longer repeating (the days were cleared).
  if (item.open && !item.repeats) return null;
  const label = repeatLabel(item);
  if (!label) return null;
  return (
    <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-2)]">
      {label}
    </span>
  );
}

const REQUEST_STATUS = {
  pending: { label: "Waiting for admin", className: "bg-[var(--accent-light)] text-[var(--accent)]" },
  approved: { label: "Approved", className: "bg-[var(--bg-3)] text-[var(--text-2)]" },
  declined: { label: "Declined", className: "bg-[var(--danger)]/10 text-[var(--danger)]" },
};

function RequestCard({ request, isManager, busy, onApprove, onDecline, onCancel }) {
  const pending = request.status === "pending";
  const status = REQUEST_STATUS[request.status];

  return (
    <li className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="m-0 break-words text-sm font-semibold text-[var(--text)]">{request.title}</h4>
            <FrequencyChip item={request} />
            {status && (
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${status.className}`}>
                {status.label}
              </span>
            )}
          </div>

          <p className="mb-0 mt-1 text-xs text-[var(--text-3)]">
            Due {formatDay(request.due_date)}
            {" · "}
            <span className="text-[var(--text-2)]">{request.project_name}</span>
            {isManager && ` · Requested by ${request.requested_by_name}`}
          </p>

          {request.note && (
            <p className="mb-0 mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--text-2)]">
              {request.note}
            </p>
          )}

          {!pending && (
            <div className="mt-2 rounded-lg bg-[var(--bg-3)] px-3 py-2 text-[12.5px] text-[var(--text-2)]">
              <span className="font-medium text-[var(--text)]">
                {status?.label}
                {request.handled_by_name ? ` by ${request.handled_by_name}` : ""}
                {request.handled_at ? ` on ${format(new Date(request.handled_at), "d MMM yyyy")}` : ""}
              </span>
              {request.admin_note && <p className="m-0 mt-1 whitespace-pre-wrap">{request.admin_note}</p>}
            </div>
          )}
        </div>

        {pending && (
          <div className="flex shrink-0 items-center gap-1.5">
            {isManager ? (
              <>
                <button type="button" className={smallButton} disabled={busy} onClick={() => onDecline(request)}>
                  Decline
                </button>
                <button type="button" className={smallAccentButton} disabled={busy} onClick={() => onApprove(request)}>
                  Approve
                </button>
              </>
            ) : (
              <button type="button" className={smallButton} disabled={busy} onClick={() => onCancel(request)}>
                Cancel request
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

const DAY_STATUS = {
  done: { label: "Done", className: "text-[var(--accent)]" },
  missed: { label: "Missed", className: "text-[var(--danger)]" },
  pending: { label: "Not done yet", className: "text-[var(--text-2)]" },
};

// Every day of a repeating follow-up, loaded when opened: what happened, the
// note, who wrote it, and the dates still to come.
function AllDays({ item, today, busy, onReopenDay }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const panelId = `followup-days-${item.id}`;
  const version = [item.pending_days, item.done_days, item.missed_days, item.end_date, item.next_date, item.finished_at].join();

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setFailed(false);
    api
      .get(`/followups/${item.id}/days`)
      .then((res) => !cancelled && setData(res.data))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [open, item.id, version]);

  if (!item.series_id) return null;

  const counts = [
    item.done_days > 0 && `${item.done_days} done`,
    item.missed_days + item.overdue_days > 0 && `${item.missed_days + item.overdue_days} missed`,
  ].filter(Boolean);

  return (
    <div className="mt-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={panelId}
        className={`min-h-8 rounded-md text-left text-xs font-medium text-[var(--accent)] hover:underline ${focusRing}`}
      >
        {open ? "Hide days" : "View all days"}
        {counts.length > 0 && ` (${counts.join(", ")})`}
      </button>

      {open && (
        <div id={panelId} className="mt-1.5 max-h-80 overflow-y-auto rounded-lg border border-[var(--border)] px-3">
          {failed ? (
            <p role="alert" className="m-0 py-3 text-xs text-[var(--danger)]">
              We couldn&apos;t load the days. Close this and try again.
            </p>
          ) : !data ? (
            <p className="m-0 py-3 text-xs text-[var(--text-3)]">Loading…</p>
          ) : (
            <>
              {data.upcoming.length > 0 && (
                <p className="m-0 border-b border-[var(--border)] py-2.5 text-xs leading-5 text-[var(--text-3)]">
                  <span className="font-medium text-[var(--text-2)]">
                    {item.end_date ? `Coming up (${data.upcoming.length})` : "Next"}
                  </span>
                  {": "}
                  {data.upcoming.map((d) => format(parseISO(d), "EEE d MMM")).join(", ")}
                </p>
              )}
              <ol className="m-0 list-none divide-y divide-[var(--border)] p-0">
                {data.days.map((d) => {
                  // A day that has passed without being done counts as missed.
                  const status = DAY_STATUS[d.status === "pending" && d.due_date < today ? "missed" : d.status];
                  return (
                    <li key={d.id} className="flex items-start justify-between gap-3 py-2.5 text-[12.5px] leading-relaxed">
                      <div className="min-w-0">
                        <p className="m-0 text-xs text-[var(--text-3)]">
                          <span className="font-medium text-[var(--text)]">
                            {format(parseISO(d.due_date), "EEE, d MMM yyyy")}
                          </span>
                          {" · "}
                          <span className={`font-medium ${status.className}`}>{status.label}</span>
                          {d.status === "done" && d.completed_by_name ? ` by ${d.completed_by_name}` : ""}
                        </p>
                        {d.outcome && (
                          <p className="m-0 mt-0.5 whitespace-pre-wrap break-words text-[var(--text-2)]">{d.outcome}</p>
                        )}
                      </div>
                      {item.open && !isWaiting(item) && d.status === "done" && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onReopenDay(d)}
                          aria-label={`Undo done for ${formatDay(d.due_date)}`}
                          className={`min-h-8 shrink-0 rounded-md px-1.5 text-xs text-[var(--text-3)] hover:text-[var(--text)] hover:underline disabled:opacity-50 ${focusRing}`}
                        >
                          Undo
                        </button>
                      )}
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function FollowupCard({
  item, today, isManager, userId, showProject, busy,
  onDone, onApprove, onSendBack, onWithdraw, onExtend, onReopen, onEdit, onDelete,
}) {
  const done = !item.open;
  const waiting = isWaiting(item);
  const closedBy = item.finished_at ? item.finished_by_name : item.completed_by_name;
  const closedAt = item.finished_at || item.completed_at;
  const closingNote = item.finished_at ? item.finished_note : item.outcome;

  return (
    <li className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 sm:flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4
              className={`m-0 text-sm font-semibold text-[var(--text)] ${done ? "line-through opacity-70" : ""}`}
            >
              {item.title}
            </h4>
            <StatusChip item={item} today={today} />
            <FrequencyChip item={item} />
          </div>

          <p className="mb-0 mt-1 text-xs text-[var(--text-3)]">
            {item.open && item.status === "done" && !waiting
              ? item.next_date
                ? `Next ${formatDay(item.next_date)}`
                : `Ended ${formatDay(item.end_date || item.due_date)}`
              : `${item.series_id && done ? "Last day" : "Due"} ${formatDay(item.due_date)}`}
            {item.series_id && !waiting && item.overdue_days > 0 && ` · Not done since ${formatDay(item.missed_since)}`}
            {item.repeats && item.end_date && item.next_date && ` · Until ${formatDay(item.end_date)}`}
            {showProject && (
              <>
                {" · "}
                <span className="text-[var(--text-2)]">{item.project_name}</span>
                {item.client_name ? ` (${item.client_name})` : ""}
              </>
            )}
          </p>

          {item.note && (
            <p className="mb-0 mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--text-2)]">
              {item.note}
            </p>
          )}

          {done && (
            <div className="mt-2 rounded-lg bg-[var(--bg-3)] px-3 py-2 text-[12.5px] text-[var(--text-2)]">
              <span className="font-medium text-[var(--text)]">
                {item.finished_at ? "Completed" : "Done"}
                {closedBy ? ` by ${closedBy}` : ""}
                {closedAt ? ` on ${format(new Date(closedAt), "d MMM yyyy")}` : ""}
                {item.approval_state === "approved" && item.approval_handled_by_name
                  ? `, approved by ${item.approval_handled_by_name}`
                  : ""}
              </span>
              {closingNote && <p className="m-0 mt-1 whitespace-pre-wrap">{closingNote}</p>}
            </div>
          )}

          {waiting && (
            <div className="mt-2 rounded-lg bg-[var(--bg-3)] px-3 py-2 text-[12.5px] text-[var(--text-2)]">
              <span className="font-medium text-[var(--text)]">
                {item.approval_by_name || "A member"} completed this on {format(new Date(item.approval_at), "d MMM yyyy")}
              </span>
              {item.approval_note && <p className="m-0 mt-1 whitespace-pre-wrap break-words">{item.approval_note}</p>}
              {!isManager && (
                <p className="m-0 mt-1 text-[var(--text-3)]">It moves to Done when an admin approves it.</p>
              )}
            </div>
          )}

          {item.open && item.approval_state === "returned" && (
            <div className="mt-2 rounded-lg bg-[var(--danger)]/5 px-3 py-2 text-[12.5px] text-[var(--text-2)]">
              <span className="font-medium text-[var(--danger)]">
                Sent back{item.approval_handled_by_name ? ` by ${item.approval_handled_by_name}` : ""}: not complete yet
              </span>
              {item.approval_feedback && (
                <p className="m-0 mt-1 whitespace-pre-wrap break-words">{item.approval_feedback}</p>
              )}
            </div>
          )}

          {item.assignees.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <div className="flex -space-x-1.5">
                {item.assignees.slice(0, 5).map((m) => (
                  <Avatar key={m.id} member={m} />
                ))}
              </div>
              <span className="text-xs text-[var(--text-3)]">
                {item.assignees.map((m) => m.name).join(", ")}
              </span>
            </div>
          )}

          <AllDays item={item} today={today} busy={busy} onReopenDay={onReopen} />
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {canExtend(item, today) && (
            <button type="button" className={smallButton} disabled={busy} onClick={() => onExtend(item)}>
              Extend
            </button>
          )}
          {waiting ? (
            isManager ? (
              <>
                <button type="button" className={smallButton} disabled={busy} onClick={() => onSendBack(item)}>
                  Send back
                </button>
                <button type="button" className={smallAccentButton} disabled={busy} onClick={() => onApprove(item)}>
                  Approve
                </button>
              </>
            ) : (
              String(item.approval_by) === String(userId) && (
                <button type="button" className={smallButton} disabled={busy} onClick={() => onWithdraw(item)}>
                  Take back
                </button>
              )
            )
          ) : done ? (
            <button type="button" className={smallButton} disabled={busy} onClick={() => onReopen(item)}>
              Reopen
            </button>
          ) : (
            <button type="button" className={smallAccentButton} disabled={busy} onClick={() => onDone(item)}>
              {item.status === "done" ? "Complete" : "Mark done"}
            </button>
          )}

          {isManager && (
            <>
              <button type="button" className={iconButton} onClick={() => onEdit(item)} aria-label={`Edit ${item.title}`}>
                <EditIcon />
              </button>
              <button type="button" className={dangerIconButton} onClick={() => onDelete(item)} aria-label={`Delete ${item.title}`}>
                <TrashIcon />
              </button>
            </>
          )}
        </div>
      </div>
    </li>
  );
}

function Group({ title, tone, items, children }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-2.5">
      <h3 className={`m-0 text-xs font-semibold uppercase tracking-wide ${tone || "text-[var(--text-3)]"}`}>
        {title} <span className="font-normal opacity-70">({items.length})</span>
      </h3>
      <ul className="m-0 list-none space-y-2.5 p-0">{children}</ul>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* PAGE                                                                       */
/* -------------------------------------------------------------------------- */

export default function Followups({ project, active = true }) {
  const { isManager, user } = useAuth();
  const fixedProjectId = project?.id ?? null;
  const showProject = !fixedProjectId;

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [searchParams] = useSearchParams();
  const requestsLinked = !fixedProjectId && searchParams.get("tab") === "requests";
  const [view, setView] = useState(requestsLinked ? "requests" : "pending"); // pending | done | requests
  const [requests, setRequests] = useState([]);
  const [projectFilter, setProjectFilter] = useState("");
  const [memberFilter, setMemberFilter] = useState("");
  const [busyId, setBusyId] = useState(null);

  // Add / edit / approve form (managers), request form (members)
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [approving, setApproving] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [projects, setProjects] = useState([]);
  const [assignable, setAssignable] = useState([]);

  // Done modal
  const [doneTarget, setDoneTarget] = useState(null);
  const [outcome, setOutcome] = useState("");
  const [doneError, setDoneError] = useState("");
  const [whole, setWhole] = useState(false); // complete the follow-up, not only this day

  // Extend modal
  const [extendTarget, setExtendTarget] = useState(null);
  const [until, setUntil] = useState("");
  const [extendError, setExtendError] = useState("");

  const [confirm, setConfirm] = useState(null);

  // Decline modal
  const [declineTarget, setDeclineTarget] = useState(null);
  const [reason, setReason] = useState("");
  const [declineError, setDeclineError] = useState("");

  const requestId = useRef(0);
  const today = todayIST();

  /* ------------------------------ loading ------------------------------ */

  const load = useCallback(
    async ({ silent = false } = {}) => {
      const id = ++requestId.current;
      if (!silent) setLoading(true);

      try {
        const url = fixedProjectId ? `/followups/project/${fixedProjectId}` : "/followups";
        const [{ data }, { data: requestData }] = await Promise.all([
          api.get(url),
          api.get("/followups/requests", {
            params: fixedProjectId ? { project_id: fixedProjectId } : {},
          }),
        ]);
        if (id !== requestId.current) return;
        setItems(Array.isArray(data) ? data : []);
        setRequests(Array.isArray(requestData) ? requestData : []);
        setLoadError("");
      } catch (error) {
        if (id !== requestId.current) return;
        setLoadError(errorText(error, "We couldn't load follow-ups. Please try again."));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [fixedProjectId],
  );

  // Load on mount, and again whenever the tab / page is shown again.
  useEffect(() => {
    if (active) load();
  }, [active, load]);

  // What others do shows up without a refresh.
  useLiveRefetch(FOLLOWUP_EVENTS, () => load({ silent: true }), { enabled: active });

  // A notification about a request opens the Requests tab, also when this
  // page is already open.
  useEffect(() => {
    if (requestsLinked) setView("requests");
  }, [requestsLinked]);

  // The full page needs the project list: every project for managers (filter
  // and form), a member's own projects for the request form.
  useEffect(() => {
    if (fixedProjectId) return;
    api
      .get(isManager ? "/projects" : "/followups/requests/projects")
      .then(({ data }) => setProjects(Array.isArray(data) ? data : []))
      .catch(() => {});
  }, [isManager, fixedProjectId]);

  // Anyone can be assigned, not only the project's people. The chosen
  // project just puts its own members first in the list.
  const formProjectId = fixedProjectId || form.project_id;
  useEffect(() => {
    if (!formOpen || !isManager) {
      setAssignable([]);
      return undefined;
    }
    let cancelled = false;
    api
      .get("/followups/members", { params: formProjectId ? { project_id: formProjectId } : {} })
      .then(({ data }) => {
        if (!cancelled) setAssignable(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (!cancelled) setAssignable([]);
      });
    return () => {
      cancelled = true;
    };
  }, [formOpen, isManager, formProjectId]);

  /* ------------------------------ derived ------------------------------ */

  // Everyone who can be picked, plus anyone already on the follow-up being
  // edited who is no longer in the list (e.g. deactivated), so they still
  // show as selected and can be removed.
  const pickerPeople = useMemo(() => {
    const known = new Set(assignable.map((m) => String(m.id)));
    const extra = (editing?.assignees || []).filter((m) => !known.has(String(m.id)));
    return [...assignable, ...extra];
  }, [assignable, editing]);

  const memberOptions = useMemo(() => {
    const seen = new Map();
    items.forEach((i) => i.assignees.forEach((m) => seen.set(String(m.id), m.name)));
    requests.forEach((q) => seen.set(String(q.requested_by), q.requested_by_name));
    return [
      { value: "", label: "All members" },
      ...[...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [items, requests]);

  const projectOptions = useMemo(
    () => [{ value: "", label: "All projects" }, ...projects.map((p) => ({ value: p.id, label: p.name }))],
    [projects],
  );

  const visible = useMemo(
    () =>
      items.filter((i) => {
        if (projectFilter && String(i.project_id) !== String(projectFilter)) return false;
        if (memberFilter && !i.assignees.some((m) => String(m.id) === String(memberFilter))) return false;
        return true;
      }),
    [items, projectFilter, memberFilter],
  );

  // One card per follow-up. Done = completed as a whole; a repeating one
  // with only today's day done is still pending.
  const pending = visible.filter((i) => i.open);
  const doneItems = visible.filter((i) => !i.open); // newest first, from the server

  const visibleRequests = requests.filter(
    (q) =>
      (!projectFilter || String(q.project_id) === String(projectFilter)) &&
      (!memberFilter || String(q.requested_by) === String(memberFilter)),
  );
  const pendingRequests = visibleRequests.filter((q) => q.status === "pending");

  const waiting = pending.filter(isWaiting);
  const toDo = pending.filter((i) => !isWaiting(i));
  const timeOver = toDo.filter((i) => i.status === "done" && noDaysLeft(i));
  const overdue = toDo.filter((i) => i.status === "pending" && (i.overdue_days > 0 || i.due_date < today));
  const dueToday = toDo.filter((i) => i.due_date === today && i.status === "pending" && !i.overdue_days);
  const upcoming = toDo.filter((i) => (i.status === "done" ? !noDaysLeft(i) : i.due_date > today));

  /* ------------------------------ actions ------------------------------ */

  const openCreate = () => {
    setEditing(null);
    setApproving(null);
    setForm({ ...EMPTY_FORM, project_id: fixedProjectId || "" });
    setFormError("");
    setFormOpen(true);
  };

  const openEdit = (item) => {
    setApproving(null);
    setEditing(item);
    setForm({
      project_id: item.project_id,
      title: item.title,
      note: item.note || "",
      due_date: item.due_date,
      ...repeatToForm(item.repeats ? item : {}),
      end_date: (item.repeats && item.end_date) || "",
      assignee_ids: item.assignees.map((m) => String(m.id)),
    });
    setFormError("");
    setFormOpen(true);
  };

  // Approving = adding the follow-up, filled in from the request and given to
  // the person who asked. The manager can change anything first.
  const openApprove = (request) => {
    setEditing(null);
    setApproving(request);
    setForm({
      project_id: request.project_id,
      title: request.title,
      note: request.note || "",
      due_date: request.due_date,
      ...repeatToForm(request),
      end_date: request.end_date || "",
      assignee_ids: request.requested_by_active ? [String(request.requested_by)] : [],
    });
    setFormError("");
    setFormOpen(true);
  };

  const closeForm = () => {
    if (saving) return;
    setFormOpen(false);
    setEditing(null);
    setApproving(null);
  };

  const toggleAssignee = (id) => {
    const key = String(id);
    setForm((prev) => ({
      ...prev,
      assignee_ids: prev.assignee_ids.includes(key)
        ? prev.assignee_ids.filter((x) => x !== key)
        : [...prev.assignee_ids, key],
    }));
  };

  const repeating = form.weekdays.length > 0 || Boolean(form.interval);
  const everyDay = form.weekdays.length === ALL_DAYS.length;

  const setWeekdays = (weekdays) => setForm((prev) => ({ ...prev, weekdays, interval: null }));

  const toggleWeekday = (day) =>
    setWeekdays(
      form.weekdays.includes(day)
        ? form.weekdays.filter((d) => d !== day)
        : [...form.weekdays, day].sort((a, b) => a - b),
    );

  const save = async (event) => {
    event.preventDefault();
    if (saving) return;

    if (!formProjectId) return setFormError("Choose a project.");
    if (!form.title.trim()) return setFormError("Enter what needs to be followed up.");
    if (!form.due_date) return setFormError("Pick a due date.");
    if (isManager && form.assignee_ids.length === 0) return setFormError("Assign at least one member.");

    setSaving(true);
    setFormError("");

    const payload = {
      title: form.title.trim(),
      note: form.note.trim(),
      due_date: form.due_date,
      frequency_days: form.interval,
      weekdays: form.weekdays.length > 0 ? form.weekdays : null,
      end_date: repeating && form.end_date ? form.end_date : null,
    };
    if (isManager) payload.assignee_ids = form.assignee_ids;

    try {
      if (!isManager) {
        await api.post("/followups/requests", { ...payload, project_id: formProjectId });
        setView("requests");
      } else if (approving) {
        await api.post(`/followups/requests/${approving.id}/approve`, { ...payload, project_id: formProjectId });
      } else if (editing) {
        await api.put(`/followups/${editing.id}`, payload);
      } else {
        await api.post("/followups", { ...payload, project_id: formProjectId });
      }
      setFormOpen(false);
      setEditing(null);
      setApproving(null);
      toast(
        "success",
        !isManager
          ? "Request sent to your admin"
          : approving
            ? "Request approved"
            : editing
              ? "Follow-up updated"
              : "Follow-up added",
      );
      await load({ silent: true });
    } catch (error) {
      setFormError(errorText(error, "We couldn't save this follow-up. Please try again."));
    } finally {
      setSaving(false);
    }
  };

  // Only doing one day of a repeating follow-up needs no admin.
  const needsApproval = !isManager;

  const openDone = (item) => {
    setDoneTarget(item);
    // Kept when it was done before and reopened.
    setOutcome(item.status === "pending" ? item.outcome || "" : "");
    // On the last day, or with today already done, only completing is left.
    setWhole(item.repeats && (item.status === "done" || !item.next_date));
    setDoneError("");
  };

  const submitDone = async (event) => {
    event.preventDefault();
    if (!doneTarget || busyId) return;

    setBusyId(doneTarget.id);
    setDoneError("");

    try {
      const { data } = await api.patch(
        `/followups/${doneTarget.id}/${whole ? "finish" : "done"}`,
        { outcome: outcome.trim() },
        { silent: true },
      );
      setDoneTarget(null);
      toast(
        "success",
        isWaiting(data) ? "Sent to your admin for approval" : whole ? "Follow-up completed" : "Marked as done",
      );
      await load({ silent: true });
    } catch (error) {
      setDoneError(errorText(error, "We couldn't update this follow-up. Please try again."));
    } finally {
      setBusyId(null);
    }
  };

  const reopen = async (item) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await api.patch(`/followups/${item.id}/reopen`);
      await load({ silent: true });
    } catch (error) {
      toast("error", errorText(error, "We couldn't reopen this follow-up."));
    } finally {
      setBusyId(null);
    }
  };

  // silent: this page shows its own message, not the app's general one.
  // Approve (admin) or take back (the member who completed it).
  const answerApproval = async (item, request, success, failure) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await request();
      toast("success", success);
    } catch (error) {
      toast("error", errorText(error, failure));
    } finally {
      setBusyId(null);
    }
    await load({ silent: true });
  };

  const approveCompletion = (item) =>
    answerApproval(
      item,
      () => api.post(`/followups/${item.id}/approval/approve`, {}, { silent: true }),
      "Approved and moved to Done",
      "We couldn't approve this follow-up.",
    );

  const withdrawCompletion = (item) =>
    answerApproval(
      item,
      () => api.delete(`/followups/${item.id}/approval`, { silent: true }),
      "Taken back. It's pending again",
      "We couldn't take this back.",
    );

  const openExtend = (item) => {
    setExtendTarget(item);
    setUntil("");
    setExtendError("");
  };

  const submitExtend = async (event) => {
    event.preventDefault();
    if (!extendTarget || busyId) return;
    if (!until) return setExtendError("Pick a date.");

    setBusyId(extendTarget.id);
    setExtendError("");
    try {
      await api.patch(`/followups/${extendTarget.id}/extend`, { until });
      setExtendTarget(null);
      toast("success", `Extended to ${formatDay(until)}`);
      await load({ silent: true });
    } catch (error) {
      setExtendError(errorText(error, "We couldn't extend this follow-up. Please try again."));
    } finally {
      setBusyId(null);
    }
  };

  const removeFollowup = async (item) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await api.delete(`/followups/${item.id}`);
      toast("success", "Follow-up deleted");
      await load({ silent: true });
    } catch (error) {
      toast("error", errorText(error, "We couldn't delete this follow-up."));
    } finally {
      setBusyId(null);
    }
  };

  const requestDelete = (item) => {
    setConfirm({
      title: "Delete follow-up",
      message: item.series_id
        ? `Delete "${item.title}" with all its days and notes? This can't be undone. To stop it and keep the notes, complete it instead.`
        : `Delete "${item.title}"? This can't be undone.`,
      confirmText: "Delete",
      action: () => removeFollowup(item),
    });
  };

  const requestCancel = (request) => {
    setConfirm({
      title: "Cancel request",
      message: `Cancel your request "${request.title}"?`,
      confirmText: "Cancel request",
      cancelText: "Keep it",
      action: async () => {
        setBusyId(request.id);
        try {
          await api.delete(`/followups/requests/${request.id}`);
          toast("success", "Request cancelled");
        } catch (error) {
          toast("error", errorText(error, "We couldn't cancel this request."));
        } finally {
          setBusyId(null);
        }
        await load({ silent: true });
      },
    });
  };

  // The reason dialog: declining a request, or sending a completion back.
  const sendingBack = Boolean(declineTarget && isWaiting(declineTarget));

  const openDecline = (request) => {
    setDeclineTarget(request);
    setReason("");
    setDeclineError("");
  };

  const submitDecline = async (event) => {
    event.preventDefault();
    if (!declineTarget || busyId) return;

    setBusyId(declineTarget.id);
    setDeclineError("");
    try {
      await api.post(
        sendingBack ? `/followups/${declineTarget.id}/approval/return` : `/followups/requests/${declineTarget.id}/decline`,
        { note: reason.trim() },
        { silent: true },
      );
      setDeclineTarget(null);
      toast("success", sendingBack ? "Sent back to the member" : "Request declined");
      await load({ silent: true });
    } catch (error) {
      setDeclineError(errorText(error, "We couldn't save this. Please try again."));
    } finally {
      setBusyId(null);
    }
  };

  /* ------------------------------ render ------------------------------- */

  const cardProps = {
    today,
    isManager,
    showProject,
    busy: Boolean(busyId),
    onDone: openDone,
    userId: user?.id,
    onApprove: approveCompletion,
    onSendBack: openDecline,
    onWithdraw: withdrawCompletion,
    onExtend: openExtend,
    onReopen: reopen,
    onEdit: openEdit,
    onDelete: requestDelete,
  };

  const tabButton = (key, label, count) => (
    <button
      type="button"
      onClick={() => setView(key)}
      aria-pressed={view === key}
      className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${focusRing} ${
        view === key
          ? "bg-[var(--accent-light)] text-[var(--accent)]"
          : "text-[var(--text-3)] hover:bg-[var(--bg-3)] hover:text-[var(--text)]"
      }`}
    >
      {label} <span className="opacity-70">({count})</span>
    </button>
  );

  const title = fixedProjectId ? "Follow-ups" : isManager ? "All follow-ups" : "My follow-ups";
  const subtitle = isManager
    ? "Things to chase, assigned to members. These are separate from tasks."
    : "Follow-ups assigned to you. These are separate from your tasks. Need a new one? Request it from your admin.";

  const formTitle = !isManager
    ? "Request follow-up"
    : approving
      ? "Approve follow-up request"
      : editing
        ? "Edit follow-up"
        : "Add follow-up";
  const formSubmit = !isManager ? "Send request" : approving ? "Approve" : editing ? "Save changes" : "Add follow-up";

  return (
    <>
      <div className="w-full space-y-6 px-4 py-6 sm:px-6 lg:px-10">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h2 className="text-xl font-semibold leading-tight tracking-tight text-[var(--text)]">{title}</h2>
            <p className="mt-1.5 max-w-xl text-sm leading-6 text-[var(--text-3)]">{subtitle}</p>
          </div>

          <button type="button" onClick={openCreate} className={`${primaryButton} w-full shrink-0 whitespace-nowrap sm:w-auto`}>
            <PlusIcon />
            {isManager ? "Add follow-up" : "Request follow-up"}
          </button>
        </header>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-1" role="group" aria-label="Follow-up status">
            {tabButton("pending", "Pending", pending.length)}
            {tabButton("done", "Done", doneItems.length)}
            {tabButton("requests", isManager ? "Requests" : "My requests", pendingRequests.length)}
          </div>

          {isManager && (
            <div className="flex flex-wrap gap-2">
              {showProject && (
                <div className="w-44">
                  <Select
                    aria-label="Filter by project"
                    value={projectFilter}
                    onChange={setProjectFilter}
                    options={projectOptions}
                  />
                </div>
              )}
              <div className="w-44">
                <Select
                  aria-label="Filter by member"
                  value={memberFilter}
                  onChange={setMemberFilter}
                  options={memberOptions}
                />
              </div>
            </div>
          )}
        </div>

        {loadError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-xl border border-[var(--danger)]/30 bg-[var(--danger)]/5 px-4 py-3 text-sm text-[var(--danger)]"
          >
            <span>{loadError}</span>
            <button type="button" className={smallButton} onClick={() => load()}>
              Retry
            </button>
          </div>
        )}

        {loading ? (
          <Loader label="Loading follow-ups" />
        ) : view === "requests" ? (
          visibleRequests.length === 0 ? (
            loadError ? null : (
              <p className="text-sm text-[var(--text-3)]">
                {isManager
                  ? "No follow-up requests from members."
                  : "You haven't requested any follow-ups recently."}
              </p>
            )
          ) : (
            <ul className="m-0 list-none space-y-2.5 p-0">
              {visibleRequests.map((q) => (
                <RequestCard
                  key={q.id}
                  request={q}
                  isManager={isManager}
                  busy={Boolean(busyId)}
                  onApprove={openApprove}
                  onDecline={openDecline}
                  onCancel={requestCancel}
                />
              ))}
            </ul>
          )
        ) : view === "pending" ? (
          pending.length === 0 ? (
            loadError ? null : (
              <div className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--bg-2)] p-8 text-center">
                <h3 className="m-0 text-base font-semibold text-[var(--text)]">Nothing to follow up</h3>
                <p className="mx-auto mb-0 mt-1.5 max-w-sm text-sm text-[var(--text-3)]">
                  {isManager
                    ? "Add a follow-up and assign it to a member so it doesn't slip."
                    : "You have no pending follow-ups right now."}
                </p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <Group
                title={isManager ? "Waiting for your approval" : "Waiting for admin approval"}
                tone="text-[var(--accent)]"
                items={waiting}
              >
                {waiting.map((i) => (
                  <FollowupCard key={i.series_id ? `s${i.series_id}` : i.id} item={i} {...cardProps} />
                ))}
              </Group>
              <Group title="Overdue" tone="text-[var(--danger)]" items={overdue}>
                {overdue.map((i) => (
                  <FollowupCard key={i.series_id ? `s${i.series_id}` : i.id} item={i} {...cardProps} />
                ))}
              </Group>
              <Group title="Time over, not completed" tone="text-[var(--danger)]" items={timeOver}>
                {timeOver.map((i) => (
                  <FollowupCard key={i.series_id ? `s${i.series_id}` : i.id} item={i} {...cardProps} />
                ))}
              </Group>
              <Group title="Due today" tone="text-[var(--accent)]" items={dueToday}>
                {dueToday.map((i) => (
                  <FollowupCard key={i.series_id ? `s${i.series_id}` : i.id} item={i} {...cardProps} />
                ))}
              </Group>
              <Group title="Upcoming" items={upcoming}>
                {upcoming.map((i) => (
                  <FollowupCard key={i.series_id ? `s${i.series_id}` : i.id} item={i} {...cardProps} />
                ))}
              </Group>
            </div>
          )
        ) : doneItems.length === 0 ? (
          <p className="text-sm text-[var(--text-3)]">No completed follow-ups yet.</p>
        ) : (
          <ul className="m-0 list-none space-y-2.5 p-0">
            {doneItems.map((i) => (
              <FollowupCard key={i.series_id ? `s${i.series_id}` : i.id} item={i} {...cardProps} />
            ))}
          </ul>
        )}
      </div>

      {/* ----------------------- add / edit / approve / request ----------------------- */}
      {formOpen && (
        <Modal title={formTitle} onClose={closeForm}>
          <form onSubmit={save} className="space-y-5" noValidate>
            {approving && (
              <p className="m-0 text-sm text-[var(--text-2)]">
                Requested by {approving.requested_by_name}. Change anything you need before approving.
              </p>
            )}
            {!fixedProjectId && (
              <div>
                <label htmlFor="followup-project" className={fieldLabel}>
                  Project
                </label>
                <Select
                  id="followup-project"
                  value={form.project_id}
                  onChange={(value) => setForm((p) => ({ ...p, project_id: value }))}
                  options={projects.map((p) => ({ value: p.id, label: p.name }))}
                  placeholder="Choose a project"
                  disabled={saving || Boolean(editing)}
                />
              </div>
            )}

            <div>
              <label htmlFor="followup-title" className={fieldLabel}>
                What to follow up
              </label>
              <input
                id="followup-title"
                type="text"
                value={form.title}
                onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))}
                maxLength={TITLE_MAX}
                disabled={saving}
                autoComplete="off"
                autoFocus
                placeholder="e.g. Ask client for logo files"
                className={fieldInput}
              />
            </div>

            <div>
              <label htmlFor="followup-note" className={fieldLabel}>
                Note <span className="font-normal text-[var(--text-3)]">(optional)</span>
              </label>
              <textarea
                id="followup-note"
                value={form.note}
                onChange={(e) => setForm((p) => ({ ...p, note: e.target.value }))}
                maxLength={NOTE_MAX}
                rows={3}
                disabled={saving}
                placeholder="Context, who to contact, what to ask…"
                className={`${fieldInput} resize-y`}
              />
            </div>

            {/* A day already done keeps its date. */}
            {!(editing?.repeats && editing.status === "done") && (
              <div>
                <label htmlFor="followup-due" className={fieldLabel}>
                  {repeating && !editing ? "Start date" : "Due date"}
                </label>
                <DatePicker
                  id="followup-due"
                  value={form.due_date}
                  onChange={(value) => setForm((p) => ({ ...p, due_date: value }))}
                  placeholder="Pick a date"
                  disabled={saving}
                  fromYear={new Date().getFullYear() - 1}
                />
              </div>
            )}

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--text-2)]">
                  Repeat on <span className="font-normal text-[var(--text-3)]">(optional)</span>
                </span>
                <button
                  type="button"
                  aria-pressed={everyDay}
                  disabled={saving}
                  onClick={() => setWeekdays(everyDay ? [] : ALL_DAYS)}
                  className={`min-h-8 rounded-full border px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${focusRing} ${
                    everyDay
                      ? "border-[var(--accent)] bg-[var(--accent-light)] text-[var(--accent)]"
                      : "border-[var(--border)] bg-[var(--bg)] text-[var(--text-2)] hover:bg-[var(--bg-3)]"
                  }`}
                >
                  Every day
                </button>
              </div>
              <WeekdayButtons selected={form.weekdays} onToggle={toggleWeekday} disabled={saving} />
              <p className="mb-0 mt-2 text-xs leading-5 text-[var(--text-3)]">
                {form.interval
                  ? `Repeats ${INTERVAL_LABELS[form.interval].toLowerCase()} now. Pick days to change it.`
                  : !repeating
                    ? editing?.repeats
                      ? "Stops repeating. Follow-ups already created stay."
                      : "No days selected: one time only."
                    : editing?.repeats
                      ? "Changes here also apply to the next follow-ups."
                      : "A new follow-up is created on each selected day."}
                {!editing && form.weekdays.length > 0 && form.due_date
                  ? ` First one: ${firstOnDays(form.due_date, form.weekdays)}.`
                  : ""}
              </p>
            </div>

            {repeating && (
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="followup-end" className={fieldLabel}>
                    End date <span className="font-normal text-[var(--text-3)]">(optional)</span>
                  </label>
                  {form.end_date && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => setForm((p) => ({ ...p, end_date: "" }))}
                      className={`mb-1.5 rounded-md px-1 text-xs text-[var(--text-3)] hover:text-[var(--text)] hover:underline ${focusRing}`}
                    >
                      Clear
                    </button>
                  )}
                </div>
                <DatePicker
                  id="followup-end"
                  value={form.end_date}
                  onChange={(value) => setForm((p) => ({ ...p, end_date: value }))}
                  placeholder="No end date"
                  minDate={form.due_date || undefined}
                  disabled={saving}
                />
                <p className="mb-0 mt-1.5 text-xs leading-5 text-[var(--text-3)]">
                  {form.end_date
                    ? "If it is completed earlier it stops then. If not, it can be extended."
                    : "Repeats until someone marks the whole follow-up complete."}
                </p>
              </div>
            )}

            {isManager && (
              <AssigneePicker
                people={pickerPeople}
                selected={form.assignee_ids}
                onToggle={toggleAssignee}
                onSet={(ids) => setForm((p) => ({ ...p, assignee_ids: ids }))}
                disabled={saving}
                hasProject={Boolean(formProjectId)}
              />
            )}

            {formError && (
              <p role="alert" className="m-0 text-xs text-[var(--danger)]">
                {formError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button type="button" className={modalSecondaryButton} onClick={closeForm} disabled={saving}>
                Cancel
              </button>
              <button type="submit" className={modalPrimaryButton} disabled={saving}>
                {saving ? "Saving…" : formSubmit}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* --------------------------- mark done (outcome) --------------------------- */}
      {doneTarget && (
        <Modal title={doneTarget.status === "done" ? "Complete follow-up" : "Mark follow-up done"} onClose={() => !busyId && setDoneTarget(null)} size="md">
          <form onSubmit={submitDone} className="space-y-5" noValidate>
            <div>
              <p className="m-0 text-sm text-[var(--text-2)]">{doneTarget.title}</p>
            </div>

            {doneTarget.repeats && doneTarget.status === "pending" && (
              <fieldset className="m-0 space-y-2 border-0 p-0" disabled={Boolean(busyId)}>
                <legend className={fieldLabel}>What is done?</legend>
                {[
                  {
                    value: false,
                    label: doneTarget.due_date === today ? "Only today" : `Only ${formatDay(doneTarget.due_date)}`,
                    hint: doneTarget.next_date
                      ? `It comes again on ${formatDay(doneTarget.next_date)}.`
                      : "No more days are left. You can extend it or complete it later.",
                  },
                  {
                    value: true,
                    label: "The whole follow-up is complete",
                    hint: needsApproval
                      ? "It goes to your admin and moves to Done once approved."
                      : "It stops repeating and moves to Done.",
                  },
                ].map((o) => (
                  <label
                    key={String(o.value)}
                    className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors ${
                      whole === o.value
                        ? "border-[var(--accent)] bg-[var(--accent-light)]"
                        : "border-[var(--border)] hover:bg-[var(--bg-3)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="followup-done-scope"
                      checked={whole === o.value}
                      onChange={() => setWhole(o.value)}
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-[var(--text)]">{o.label}</span>
                      <span className="block text-xs leading-5 text-[var(--text-3)]">{o.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {needsApproval && !(doneTarget.repeats && doneTarget.status === "pending") ? (
              <p className="m-0 text-xs leading-5 text-[var(--text-3)]">
                It goes to your admin and moves to Done once approved.
              </p>
            ) : (
              doneTarget.status === "done" && (
                <p className="m-0 text-xs leading-5 text-[var(--text-3)]">It stops repeating and moves to Done.</p>
              )
            )}

            <div>
              <label htmlFor="followup-outcome" className={fieldLabel}>
                Note <span className="font-normal text-[var(--text-3)]">(optional)</span>
              </label>
              <textarea
                id="followup-outcome"
                value={outcome}
                onChange={(e) => setOutcome(e.target.value)}
                maxLength={OUTCOME_MAX}
                rows={4}
                autoFocus
                disabled={Boolean(busyId)}
                placeholder="What happened? e.g. Client replied, files received"
                className={`${fieldInput} resize-y`}
              />
            </div>

            {doneError && (
              <p role="alert" className="m-0 text-xs text-[var(--danger)]">
                {doneError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className={modalSecondaryButton}
                onClick={() => setDoneTarget(null)}
                disabled={Boolean(busyId)}
              >
                Cancel
              </button>
              <button type="submit" className={modalPrimaryButton} disabled={Boolean(busyId)}>
                {busyId
                  ? "Saving…"
                  : needsApproval && (whole || !doneTarget.repeats)
                    ? "Send for approval"
                    : whole
                      ? "Complete follow-up"
                      : "Mark done"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* ------------------------------ decline request ------------------------------ */}
      {declineTarget && (
        <Modal title={sendingBack ? "Send back follow-up" : "Decline follow-up request"} onClose={() => !busyId && setDeclineTarget(null)} size="md">
          <form onSubmit={submitDecline} className="space-y-5" noValidate>
            <p className="m-0 break-words text-sm text-[var(--text-2)]">
              {declineTarget.title} (
              {sendingBack
                ? `completed by ${declineTarget.approval_by_name || "a member"}`
                : `requested by ${declineTarget.requested_by_name}`}
              )
            </p>
            <div>
              <label htmlFor="followup-decline" className={fieldLabel}>
                Reason <span className="font-normal text-[var(--text-3)]">(optional, shown to the member)</span>
              </label>
              <textarea
                id="followup-decline"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={REASON_MAX}
                rows={3}
                autoFocus
                disabled={Boolean(busyId)}
                className={`${fieldInput} resize-y`}
              />
            </div>

            {declineError && (
              <p role="alert" className="m-0 text-xs text-[var(--danger)]">
                {declineError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className={modalSecondaryButton}
                onClick={() => setDeclineTarget(null)}
                disabled={Boolean(busyId)}
              >
                Cancel
              </button>
              <button type="submit" className={modalPrimaryButton} disabled={Boolean(busyId)}>
                {busyId ? "Saving…" : sendingBack ? "Send back" : "Decline"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* ------------------------------ extend ------------------------------ */}
      {extendTarget && (
        <Modal title="Extend follow-up" onClose={() => !busyId && setExtendTarget(null)} size="md">
          <form onSubmit={submitExtend} className="space-y-5" noValidate>
            <p className="m-0 break-words text-sm leading-6 text-[var(--text-2)]">
              {extendTarget.title}:{" "}
              {extendTarget.repeats
                ? `ends ${formatDay(extendTarget.end_date)}. It goes on with the same repeat days until the new date.`
                : `was due ${formatDay(extendTarget.due_date)}.`}
            </p>
            <div>
              <label htmlFor="followup-until" className={fieldLabel}>
                {extendTarget.repeats ? "New end date" : "New due date"}
              </label>
              <DatePicker
                id="followup-until"
                value={until}
                onChange={setUntil}
                placeholder="Pick a date"
                minDate={[today, nextDay(extendTarget.repeats ? extendTarget.end_date : extendTarget.due_date)].sort()[1]}
                disabled={Boolean(busyId)}
              />
            </div>

            {extendError && (
              <p role="alert" className="m-0 text-xs text-[var(--danger)]">
                {extendError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className={modalSecondaryButton}
                onClick={() => setExtendTarget(null)}
                disabled={Boolean(busyId)}
              >
                Cancel
              </button>
              <button type="submit" className={modalPrimaryButton} disabled={Boolean(busyId)}>
                {busyId ? "Saving…" : "Extend"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      <ConfirmModal
        isOpen={Boolean(confirm)}
        title={confirm?.title}
        message={confirm?.message}
        confirmText={confirm?.confirmText}
        cancelText={confirm?.cancelText}
        isDangerous
        onConfirm={async () => {
          const action = confirm?.action;
          setConfirm(null);
          await action?.();
        }}
        onCancel={() => setConfirm(null)}
      />
    </>
  );
}
