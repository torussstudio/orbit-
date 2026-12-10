'use strict';

/*
 * Orbit AI: readable text of Knowledge board files.
 *
 * Notes already live in the database (knowledge_notes). Files (PDF, TXT,
 * Markdown) live on the file host, so their text is pulled out once and kept
 * in ai_knowledge_text, where the assistant's knowledge search can read it.
 * The text of PDF / TXT / Markdown is extracted by this server: no AI
 * tokens are spent on it.
 *
 * Images (JPG, PNG) and scanned PDFs (no text layer) are read once by the
 * Gemini model: it writes down the text it sees and what the image shows
 * (logo, colours, fonts named in it), and that is what the search reads.
 * Those files are sent to Google for this. AI_KNOWLEDGE_VISION=off keeps
 * them out (they stay searchable by name only).
 *
 *   indexFile(file, buffer?)  right after an upload (buffer in memory), or
 *                             later by downloading file_url
 *   start()                   background backfill for files uploaded before
 *                             this existed, and retries of failed ones
 *
 * Zips are not read (their name is still searchable).
 * Set AI_KNOWLEDGE_INDEX=off to switch the background job off.
 */

const db = require('../../db');
const gemini = require('./gemini');

const READABLE = new Set(['application/pdf', 'text/plain', 'text/markdown']);
const MAX_DOWNLOAD = 20 * 1024 * 1024; // same as the upload limit
const MAX_TEXT = 300_000; // characters kept per file
const DOWNLOAD_TIMEOUT_MS = 30_000;
const BATCH = 25; // files per background run
const RETRY_FAILED_AFTER_HOURS = 24;

const isReadable = (mime) => READABLE.has(String(mime || '').toLowerCase());

// Read by the model instead (see the header).
const VISION_IMAGES = new Set(['image/jpeg', 'image/png']);
const VISION_MIMES = [...VISION_IMAGES, 'application/pdf'];
const MAX_VISION_BYTES = 12 * 1024 * 1024; // base64 adds a third; the request limit is 20 MB
const VISION_TIMEOUT_MS = 90_000;
const VISION_PER_BATCH = 5; // files per background batch (free-tier friendly)
const VISION_BATCHES = 6; // batches per background run, a pause between each
const VISION_MAX_TRIES = 3;
const visionOn = () => process.env.AI_KNOWLEDGE_VISION !== 'off' && gemini.isEnabled();
const isVisionImage = (mime) => VISION_IMAGES.has(String(mime || '').toLowerCase());

const VISION_PROMPT = {
  image: 'This image is in a design studio\'s project knowledge base. Write what a person would search for: (1) all text visible in it, exactly as written; (2) what it shows: a logo, a layout, a mood board, a screenshot, a brand colour palette (give colour codes only when they are written in the image), fonts named in it. Plain text, no preamble, no markdown. If it has nothing useful, reply with the single word EMPTY.',
  pdf: 'This PDF is scanned or image-only. Transcribe all the text in it, page by page, as plain text. Also note brand colours (codes only when written) and fonts if the document names them. No preamble, no markdown. If nothing is readable, reply with the single word EMPTY.',
};

function clean(text) {
  return String(text || '')
    .replace(/\u0000/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TEXT);
}

let unpdf = null;
async function pdfText(buffer) {
  // unpdf is ESM only; loaded the first time a PDF is read.
  unpdf = unpdf || (await import('unpdf'));
  const pdf = await unpdf.getDocumentProxy(new Uint8Array(buffer));
  try {
    const { text } = await unpdf.extractText(pdf, { mergePages: true });
    return Array.isArray(text) ? text.join('\n\n') : text;
  } finally {
    pdf.destroy?.();
  }
}

async function extractText(buffer, mime) {
  const type = String(mime || '').toLowerCase();
  if (type === 'application/pdf') return clean(await pdfText(buffer));
  if (type === 'text/plain' || type === 'text/markdown') return clean(Buffer.from(buffer).toString('utf8'));
  return '';
}

// Text for an image / scanned PDF from the model. '' when it found nothing.
// Throws on a model error (err.status 429 / 5xx are worth retrying later).
async function visionText(buffer, mime) {
  if (buffer.length > MAX_VISION_BYTES) throw Object.assign(new Error('file too large to read with AI'), { status: 413 });
  const kind = isVisionImage(mime) ? 'image' : 'pdf';
  const { content } = await gemini.generate({
    lite: true,
    temperature: 0,
    maxTokens: 6000,
    timeoutMs: VISION_TIMEOUT_MS,
    contents: [{
      role: 'user',
      parts: [{ inlineData: { mimeType: String(mime).toLowerCase(), data: Buffer.from(buffer).toString('base64') } }, { text: VISION_PROMPT[kind] }],
    }],
  });
  const out = clean((content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join(''));
  return /^EMPTY\.?$/i.test(out) ? '' : out;
}

async function download(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    const size = Number(res.headers.get('content-length') || 0);
    if (size > MAX_DOWNLOAD) throw new Error('file too large');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD) throw new Error('file too large');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

// triedVision: the model was asked to read it (counted, so a file that keeps
// failing is given up on after VISION_MAX_TRIES).
async function save(file, status, content = '', error = null, triedVision = false) {
  await db.query(
    `INSERT INTO ai_knowledge_text (file_id, project_id, status, content, chars, error, extracted_at, vision_tries, vision_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), CASE WHEN $7::boolean THEN 1 ELSE 0 END, CASE WHEN $7::boolean THEN NOW() END)
     ON CONFLICT (file_id) DO UPDATE
       SET project_id = EXCLUDED.project_id, status = EXCLUDED.status, content = EXCLUDED.content,
           chars = EXCLUDED.chars, error = EXCLUDED.error, extracted_at = NOW(),
           vision_tries = ai_knowledge_text.vision_tries + CASE WHEN $7::boolean THEN 1 ELSE 0 END,
           vision_at = CASE WHEN $7::boolean THEN NOW() ELSE ai_knowledge_text.vision_at END`,
    [String(file.id), file.project_id == null ? null : String(file.project_id), status, content, content.length, error, triedVision],
  );
}

// Reads an image / scanned PDF with the model and saves the result.
// `before` is the status to keep when the model is busy ('skipped' / 'empty').
async function indexWithVision(file, data, before) {
  try {
    const text = await visionText(data, file.mime_type);
    await save(file, text ? 'ok' : 'empty', text, null, true);
    return text ? 'ok' : 'empty';
  } catch (err) {
    const message = `AI read: ${String(err?.message || err).slice(0, 280)}`;
    await save(file, before, '', message, true).catch(() => {});
    console.error(`[ai-knowledge] AI could not read file ${file.id}: ${message}`);
    return before;
  }
}

// Never throws; the result is only logged.
async function indexFile(file, buffer = null) {
  if (!file?.id) return 'skipped';
  try {
    if (isVisionImage(file.mime_type)) {
      if (!visionOn()) {
        await save(file, 'skipped');
        return 'skipped';
      }
      return await indexWithVision(file, buffer || (await download(file.file_url)), 'skipped');
    }
    if (!isReadable(file.mime_type)) {
      await save(file, 'skipped');
      return 'skipped';
    }
    const data = buffer || (await download(file.file_url));
    const text = await extractText(data, file.mime_type);
    // A PDF with no text layer is a scan: let the model read it.
    if (!text && String(file.mime_type).toLowerCase() === 'application/pdf' && visionOn()) {
      return await indexWithVision(file, data, 'empty');
    }
    await save(file, text ? 'ok' : 'empty', text);
    return text ? 'ok' : 'empty';
  } catch (err) {
    const message = String(err?.message || err).slice(0, 300);
    await save(file, 'failed', '', message).catch(() => {});
    console.error(`[ai-knowledge] could not read file ${file.id}: ${message}`);
    return 'failed';
  }
}

// Files with no text yet (or a failed read older than a day), oldest first.
async function backfill() {
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT f.id, f.project_id, f.file_url, f.mime_type
         FROM knowledge_files f
         LEFT JOIN ai_knowledge_text x ON x.file_id = f.id::text
        WHERE lower(f.mime_type) = ANY($1::text[])
          AND (x.file_id IS NULL
               OR (x.status = 'failed' AND x.extracted_at < NOW() - make_interval(hours => $2)))
        ORDER BY f.created_at ASC
        LIMIT $3`,
      [[...READABLE], RETRY_FAILED_AFTER_HOURS, BATCH],
    ));
  } catch (err) {
    // Table not ready yet on a first boot; the next run picks it up.
    console.error('[ai-knowledge] backfill skipped:', err.message);
    return { done: 0 };
  }
  const counts = { ok: 0, empty: 0, failed: 0, skipped: 0 };
  for (const file of rows) counts[await indexFile(file)] += 1;
  if (rows.length) console.log(`[ai-knowledge] read ${rows.length} file(s): ${JSON.stringify(counts)}`);
  return { done: rows.length, counts, more: rows.length === BATCH };
}

// Images and scanned PDFs the model has not read yet (or could not, a day
// ago), a few at a time so the free tier is not used up.
async function backfillVision() {
  if (!visionOn()) return { done: 0 };
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT f.id, f.project_id, f.file_url, f.mime_type
         FROM knowledge_files f
         LEFT JOIN ai_knowledge_text x ON x.file_id = f.id::text
        WHERE lower(f.mime_type) = ANY($1::text[])
          AND (x.file_id IS NULL
               OR (x.status IN ('skipped', 'empty', 'failed')
                   AND x.vision_tries < $2
                   AND COALESCE(x.vision_at, x.extracted_at) < NOW() - interval '24 hours'
                   AND (x.status <> 'failed' OR x.extracted_at < NOW() - make_interval(hours => $3))))
        ORDER BY f.created_at ASC
        LIMIT $4`,
      [VISION_MIMES, VISION_MAX_TRIES, RETRY_FAILED_AFTER_HOURS, VISION_PER_BATCH],
    ));
  } catch (err) {
    console.error('[ai-knowledge] vision backfill skipped:', err.message);
    return { done: 0 };
  }
  const counts = { ok: 0, empty: 0, failed: 0, skipped: 0 };
  for (const file of rows) counts[await indexFile(file)] += 1;
  if (rows.length) console.log(`[ai-knowledge] AI read ${rows.length} file(s): ${JSON.stringify(counts)}`);
  return { done: rows.length, counts, more: rows.length === VISION_PER_BATCH };
}

// Text of files that were deleted from the Knowledge board.
async function dropOrphans() {
  try {
    const r = await db.query(`DELETE FROM ai_knowledge_text x WHERE NOT EXISTS (SELECT 1 FROM knowledge_files f WHERE f.id::text = x.file_id)`);
    if (r.rowCount) console.log(`[ai-knowledge] removed text of ${r.rowCount} deleted file(s)`);
  } catch (err) {
    console.error('[ai-knowledge] orphan cleanup skipped:', err.message);
  }
}

let started = false;
function start() {
  if (started || process.env.AI_KNOWLEDGE_INDEX === 'off' || process.env.NODE_ENV === 'test') return;
  started = true;
  const run = async () => {
    await dropOrphans();
    // Keep going in batches while there is a backlog, a pause between each.
    for (let i = 0; i < 40; i += 1) {
      const { more } = await backfill();
      if (!more) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    for (let i = 0; i < VISION_BATCHES; i += 1) {
      const { more } = await backfillVision();
      if (!more) break;
      await new Promise((r) => setTimeout(r, 5000));
    }
  };
  setTimeout(run, 30_000).unref();
  setInterval(run, 6 * 60 * 60 * 1000).unref();
}

module.exports = { dropOrphans, indexFile, extractText, backfill, backfillVision, start, isReadable };
