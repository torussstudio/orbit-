import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { format, parseISO } from "date-fns";
import api from "../api/client";
import Modal from "../components/ui/Modal";
import ConfirmModal from "../components/ui/ConfirmModal";
import Select from "../components/ui/Select";
import DatePicker from "../components/ui/DatePicker";
import { Loader } from "../components/ui/Loader";
import { useAuth } from "../context/AuthContext";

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
 */

const TITLE_MAX = 255;
const NOTE_MAX = 4000;
const OUTCOME_MAX = 2000;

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

function StatusChip({ item, today }) {
  if (item.status === "done") {
    return (
      <span className="rounded-full bg-[var(--bg-3)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-2)]">
        Done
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

function FollowupCard({ item, today, isManager, showProject, busy, onDone, onReopen, onEdit, onDelete }) {
  const done = item.status === "done";

  return (
    <li className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4
              className={`m-0 text-sm font-semibold text-[var(--text)] ${done ? "line-through opacity-70" : ""}`}
            >
              {item.title}
            </h4>
            <StatusChip item={item} today={today} />
          </div>

          <p className="mb-0 mt-1 text-xs text-[var(--text-3)]">
            Due {formatDay(item.due_date)}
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
                Done{item.completed_by_name ? ` by ${item.completed_by_name}` : ""}
                {item.completed_at ? ` on ${format(new Date(item.completed_at), "d MMM yyyy")}` : ""}
              </span>
              {item.outcome && <p className="m-0 mt-1 whitespace-pre-wrap">{item.outcome}</p>}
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
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {done ? (
            <button type="button" className={smallButton} disabled={busy} onClick={() => onReopen(item)}>
              Reopen
            </button>
          ) : (
            <button type="button" className={smallAccentButton} disabled={busy} onClick={() => onDone(item)}>
              Mark done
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
  const { isManager } = useAuth();
  const fixedProjectId = project?.id ?? null;
  const showProject = !fixedProjectId;

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [view, setView] = useState("pending"); // pending | done
  const [projectFilter, setProjectFilter] = useState("");
  const [memberFilter, setMemberFilter] = useState("");
  const [busyId, setBusyId] = useState(null);

  // Manager form
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [projects, setProjects] = useState([]);
  const [assignable, setAssignable] = useState([]);

  // Done modal
  const [doneTarget, setDoneTarget] = useState(null);
  const [outcome, setOutcome] = useState("");
  const [doneError, setDoneError] = useState("");

  const [confirm, setConfirm] = useState(null);

  const requestId = useRef(0);
  const today = todayIST();

  /* ------------------------------ loading ------------------------------ */

  const load = useCallback(
    async ({ silent = false } = {}) => {
      const id = ++requestId.current;
      if (!silent) setLoading(true);

      try {
        const url = fixedProjectId ? `/followups/project/${fixedProjectId}` : "/followups";
        const { data } = await api.get(url);
        if (id !== requestId.current) return;
        setItems(Array.isArray(data) ? data : []);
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

  // Managers on the full page need the project list for the filter and form.
  useEffect(() => {
    if (!isManager || fixedProjectId) return;
    api
      .get("/projects")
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
    return [
      { value: "", label: "All members" },
      ...[...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [items]);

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

  const pending = visible.filter((i) => i.status === "pending");
  const doneItems = visible
    .filter((i) => i.status === "done")
    .sort((a, b) => String(b.completed_at || "").localeCompare(String(a.completed_at || "")));

  const overdue = pending.filter((i) => i.due_date < today);
  const dueToday = pending.filter((i) => i.due_date === today);
  const upcoming = pending.filter((i) => i.due_date > today);

  /* ------------------------------ actions ------------------------------ */

  const openCreate = () => {
    setEditing(null);
    setForm({ ...EMPTY_FORM, project_id: fixedProjectId || "" });
    setFormError("");
    setFormOpen(true);
  };

  const openEdit = (item) => {
    setEditing(item);
    setForm({
      project_id: item.project_id,
      title: item.title,
      note: item.note || "",
      due_date: item.due_date,
      assignee_ids: item.assignees.map((m) => String(m.id)),
    });
    setFormError("");
    setFormOpen(true);
  };

  const closeForm = () => {
    if (saving) return;
    setFormOpen(false);
    setEditing(null);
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

  const save = async (event) => {
    event.preventDefault();
    if (saving) return;

    if (!formProjectId) return setFormError("Choose a project.");
    if (!form.title.trim()) return setFormError("Enter what needs to be followed up.");
    if (!form.due_date) return setFormError("Pick a due date.");
    if (form.assignee_ids.length === 0) return setFormError("Assign at least one member.");

    setSaving(true);
    setFormError("");

    const payload = {
      title: form.title.trim(),
      note: form.note.trim(),
      due_date: form.due_date,
      assignee_ids: form.assignee_ids,
    };

    try {
      if (editing) {
        await api.put(`/followups/${editing.id}`, payload);
      } else {
        await api.post("/followups", { ...payload, project_id: formProjectId });
      }
      setFormOpen(false);
      setEditing(null);
      toast("success", editing ? "Follow-up updated" : "Follow-up added");
      await load({ silent: true });
    } catch (error) {
      setFormError(errorText(error, "We couldn't save this follow-up. Please try again."));
    } finally {
      setSaving(false);
    }
  };

  const openDone = (item) => {
    setDoneTarget(item);
    setOutcome("");
    setDoneError("");
  };

  const submitDone = async (event) => {
    event.preventDefault();
    if (!doneTarget || busyId) return;

    setBusyId(doneTarget.id);
    setDoneError("");

    try {
      await api.patch(`/followups/${doneTarget.id}/done`, { outcome: outcome.trim() });
      setDoneTarget(null);
      toast("success", "Marked as done");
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

  const requestDelete = (item) => {
    setConfirm({
      title: "Delete follow-up",
      message: `Delete "${item.title}"? This can't be undone.`,
      action: async () => {
        try {
          await api.delete(`/followups/${item.id}`);
          toast("success", "Follow-up deleted");
          await load({ silent: true });
        } catch (error) {
          toast("error", errorText(error, "We couldn't delete this follow-up."));
        }
      },
    });
  };

  /* ------------------------------ render ------------------------------- */

  const cardProps = {
    today,
    isManager,
    showProject,
    busy: Boolean(busyId),
    onDone: openDone,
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
    : "Follow-ups your admin has assigned to you. These are separate from your tasks.";

  return (
    <>
      <div className="w-full space-y-6 px-4 py-6 sm:px-6 lg:px-10">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h2 className="text-xl font-semibold leading-tight tracking-tight text-[var(--text)]">{title}</h2>
            <p className="mt-1.5 max-w-xl text-sm leading-6 text-[var(--text-3)]">{subtitle}</p>
          </div>

          {isManager && (
            <button type="button" onClick={openCreate} className={`${primaryButton} w-full sm:w-auto`}>
              <PlusIcon />
              Add follow-up
            </button>
          )}
        </header>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-1" role="group" aria-label="Follow-up status">
            {tabButton("pending", "Pending", pending.length)}
            {tabButton("done", "Done", doneItems.length)}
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
              <Group title="Overdue" tone="text-[var(--danger)]" items={overdue}>
                {overdue.map((i) => (
                  <FollowupCard key={i.id} item={i} {...cardProps} />
                ))}
              </Group>
              <Group title="Due today" tone="text-[var(--accent)]" items={dueToday}>
                {dueToday.map((i) => (
                  <FollowupCard key={i.id} item={i} {...cardProps} />
                ))}
              </Group>
              <Group title="Upcoming" items={upcoming}>
                {upcoming.map((i) => (
                  <FollowupCard key={i.id} item={i} {...cardProps} />
                ))}
              </Group>
            </div>
          )
        ) : doneItems.length === 0 ? (
          <p className="text-sm text-[var(--text-3)]">No completed follow-ups yet.</p>
        ) : (
          <ul className="m-0 list-none space-y-2.5 p-0">
            {doneItems.map((i) => (
              <FollowupCard key={i.id} item={i} {...cardProps} />
            ))}
          </ul>
        )}
      </div>

      {/* ----------------------- create / edit (managers) ----------------------- */}
      {formOpen && (
        <Modal title={editing ? "Edit follow-up" : "Add follow-up"} onClose={closeForm}>
          <form onSubmit={save} className="space-y-5" noValidate>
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

            <div>
              <label htmlFor="followup-due" className={fieldLabel}>
                Due date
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

            <AssigneePicker
              people={pickerPeople}
              selected={form.assignee_ids}
              onToggle={toggleAssignee}
              onSet={(ids) => setForm((p) => ({ ...p, assignee_ids: ids }))}
              disabled={saving}
              hasProject={Boolean(formProjectId)}
            />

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
                {saving ? "Saving…" : editing ? "Save changes" : "Add follow-up"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* --------------------------- mark done (outcome) --------------------------- */}
      {doneTarget && (
        <Modal title="Mark follow-up done" onClose={() => !busyId && setDoneTarget(null)} size="md">
          <form onSubmit={submitDone} className="space-y-5" noValidate>
            <p className="m-0 text-sm text-[var(--text-2)]">{doneTarget.title}</p>
            <div>
              <label htmlFor="followup-outcome" className={fieldLabel}>
                What happened? <span className="font-normal text-[var(--text-3)]">(optional)</span>
              </label>
              <textarea
                id="followup-outcome"
                value={outcome}
                onChange={(e) => setOutcome(e.target.value)}
                maxLength={OUTCOME_MAX}
                rows={4}
                autoFocus
                disabled={Boolean(busyId)}
                placeholder="e.g. Client replied, files received"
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
                {busyId ? "Saving…" : "Mark done"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      <ConfirmModal
        isOpen={Boolean(confirm)}
        title={confirm?.title}
        message={confirm?.message}
        confirmText="Delete"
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
