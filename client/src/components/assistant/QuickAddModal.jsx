import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../../api/client';

/*
 * Quick add: type one line ("logo review for Bestmount, Friday, Archana"),
 * Orbit AI prepares the task, you check the card and press Confirm.
 *
 * No new server code: it sends the line to POST /assistant/chat and shows the
 * cards that reply prepares. Confirm / Cancel use the same endpoints as the
 * Orbit AI panel, so every rule applies (members get a Task Request for the
 * admins, nothing is saved before Confirm, cards expire after 30 minutes).
 * A quick add counts as one Orbit AI question and appears in the AI chat.
 */

const REQUEST_TIMEOUT_MS = 60_000;
const apiError = (err, fallback) => err?.response?.data?.error || fallback;

function PreviewCard({ action }) {
  const { preview } = action;
  return (
    <div style={{ marginTop: 12, border: '1px solid var(--border)', borderRadius: 'var(--radius)', background: 'var(--bg-3)', padding: '14px 16px' }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', marginBottom: 8 }}>{preview?.title || 'Create a task'}</div>
      {(preview?.lines || []).map((line, i) => {
        const at = String(line).indexOf(': ');
        const label = at > 0 ? line.slice(0, at + 2) : '';
        const value = at > 0 ? line.slice(at + 2) : line;
        return (
          <div key={i} style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.8, overflowWrap: 'anywhere' }}>
            {label}
            <span style={{ color: 'var(--text)', fontWeight: 600 }}>{value}</span>
          </div>
        );
      })}
      {preview?.note && <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 8 }}>{preview.note}</div>}
    </div>
  );
}

export default function QuickAddModal({ onClose }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [actions, setActions] = useState([]); // prepared cards
  const [note, setNote] = useState(''); // AI reply when it needs more details
  const [error, setError] = useState('');
  const [doneText, setDoneText] = useState('');
  const inputRef = useRef(null);
  const busyRef = useRef(false);

  useEffect(() => { inputRef.current?.focus(); }, []);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busyRef.current) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const setWorking = (value) => { busyRef.current = value; setBusy(value); };
  const pending = actions.filter((a) => a.status === 'pending');

  const prepare = async () => {
    const line = text.trim();
    if (!line || busyRef.current) return;
    setWorking(true);
    setError('');
    setNote('');
    setActions([]);
    try {
      const { data } = await api.post('/assistant/chat', { message: `Add a task: ${line}` }, { silent: true, timeout: REQUEST_TIMEOUT_MS });
      const prepared = data?.reply?.actions || [];
      if (prepared.length) setActions(prepared);
      else setNote(data?.reply?.content || 'I need a few more details. Add them and press Enter again.');
    } catch (err) {
      setError(apiError(err, 'Orbit AI could not prepare that. Check your connection and try again.'));
    } finally {
      setWorking(false);
    }
  };

  const confirm = async () => {
    if (!pending.length || busyRef.current) return;
    setWorking(true);
    setError('');
    try {
      let message = '';
      if (pending.length === 1) {
        const { data } = await api.post(`/assistant/actions/${pending[0].id}/confirm`, null, { silent: true });
        message = data?.action?.status === 'done' ? (data.action.result?.text || 'Done.') : (data?.action?.result?.text || 'That did not work. Nothing was changed.');
        if (data?.action?.status !== 'done') { setError(message); setActions([]); return; }
      } else {
        const { data } = await api.post('/assistant/actions/confirm-all', { ids: pending.map((a) => a.id) }, { silent: true });
        const done = (data?.actions || []).filter((a) => a.status === 'done');
        message = `${done.length} of ${pending.length} added.`;
        if (done.length < pending.length) setError('Some could not be added. Check them in Orbit AI.');
      }
      setActions([]);
      setDoneText(message);
    } catch (err) {
      setError(apiError(err, 'That did not work. Nothing was changed.'));
      if (err?.response?.status === 410) setActions([]);
    } finally {
      setWorking(false);
    }
  };

  const cancel = async () => {
    if (busyRef.current) return;
    const ids = pending.map((a) => a.id);
    setActions([]);
    setNote('');
    inputRef.current?.focus();
    // Drop the prepared cards; failures don't matter (they expire anyway).
    Promise.all(ids.map((id) => api.post(`/assistant/actions/${id}/cancel`, null, { silent: true }).catch(() => null)));
  };

  const addAnother = () => {
    setDoneText('');
    setText('');
    setError('');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (pending.length) confirm();
      else prepare();
    }
  };

  return createPortal(
    <div className="modal-overlay" style={{ alignItems: 'flex-start', paddingTop: 150 }} onMouseDown={(e) => { if (e.target === e.currentTarget && !busyRef.current) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Quick add task">
        <div className="modal-header">
          <div className="modal-title">Quick add task</div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close" disabled={busy}>×</button>
        </div>
        <div className="modal-body">
          {doneText ? (
            <>
              <div style={{ fontSize: 14, color: 'var(--text)', fontWeight: 600 }}>✅ {doneText}</div>
              {error && <div style={{ fontSize: 12, color: 'var(--danger)', marginTop: 8 }}>{error}</div>}
              <div className="modal-actions">
                <button type="button" className="btn btn-ghost" onClick={onClose}>Done</button>
                <button type="button" className="btn btn-primary" onClick={addAnother}>Add another</button>
              </div>
            </>
          ) : (
            <>
              <input
                ref={inputRef}
                type="text"
                value={text}
                onChange={(e) => { setText(e.target.value); if (pending.length) setActions([]); }}
                onKeyDown={onKeyDown}
                disabled={busy}
                maxLength={1000}
                autoComplete="off"
                aria-label="Describe the task"
                placeholder="Type it like you'd say it, e.g. “logo review for Bestmount, Friday, Archana”"
                style={{ width: '100%', border: '1px solid var(--border-bright)', borderRadius: 'var(--radius-sm)', padding: '12px 14px', fontSize: 14, fontFamily: 'var(--font-body)', background: 'var(--bg-2)', color: 'var(--text)', outline: 'none' }}
              />
              {!pending.length && !busy && (
                <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 10, lineHeight: 1.6 }}>
                  <b style={{ color: 'var(--text-2)', fontWeight: 600 }}>Enter</b> to prepare · <b style={{ color: 'var(--text-2)', fontWeight: 600 }}>Esc</b> to close. Nothing is saved until you confirm.
                </div>
              )}
              {busy && <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 10 }}>Working on it…</div>}
              {note && <div style={{ fontSize: 13, color: 'var(--text)', marginTop: 14, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{note}</div>}
              {error && <div role="alert" style={{ fontSize: 12, color: 'var(--danger)', marginTop: 10 }}>{error}</div>}
              {actions.map((a) => <PreviewCard key={a.id} action={a} />)}
              {pending.length > 0 && (
                <div className="modal-actions">
                  <button type="button" className="btn btn-ghost" onClick={cancel} disabled={busy}>Cancel</button>
                  <button type="button" className="btn btn-primary" onClick={confirm} disabled={busy}>{pending.length > 1 ? `Confirm all (${pending.length})` : 'Confirm'}</button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
