// ── Textbook Library ─────────────────────────────────────────────────────
// Milestone C of the exam-preparation learning system. Admin/teacher upload
// of learning materials, organized by chapter, with chapters mapped to
// syllabus topics so a student's "Recommended Reading" link goes straight to
// the relevant section instead of the whole book (spec sections 8-10).

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../models/db');
const jwt = require('jsonwebtoken');
const { authenticate, authorize } = require('../middleware/auth');
const { hasExamAccess } = require('../services/examAccess');
const { summarizeTextbook, generateTextbookQuestions, parseGeminiError } = require('../ai/questionGenerator');

const router = express.Router();
const ADMIN_ROLES = ['superadmin', 'admin', 'examiner']; // teachers included, per spec section 8

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'textbooks');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const EXT_TO_TYPE = {
  '.pdf': 'pdf', '.docx': 'docx', '.pptx': 'pptx', '.ppt': 'pptx', '.txt': 'txt',
  '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.webp': 'image',
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB — textbooks are bigger than question-import photos
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (EXT_TO_TYPE[ext]) cb(null, true);
    else cb(new Error('Supported formats: PDF, DOCX, PPTX, TXT, JPG, PNG, WEBP'));
  },
});

// POST /api/textbooks — upload, with automatic text extraction for PDF/DOCX
router.post('/', authenticate, authorize(...ADMIN_ROLES), (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    if (!req.file) return res.status(400).json({ error: 'No file provided' });

    const { title, author, description, exam_body_id, examination_id, syllabus_subject_id } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: 'title is required' });

    const ext = path.extname(req.file.originalname).toLowerCase();
    const fileType = EXT_TO_TYPE[ext];
    const db = getDB();
    const id = uuidv4();
    const needsExtraction = fileType === 'pdf' || fileType === 'docx';

    await db.execute(
      `INSERT INTO textbooks
       (id, title, author, description, file_type, file_path, file_size_bytes,
        extraction_status, exam_body_id, examination_id, syllabus_subject_id, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, title.trim(), author || null, description || null, fileType, req.file.filename,
        req.file.size, needsExtraction ? 'pending' : 'not_applicable',
        exam_body_id || null, examination_id || null, syllabus_subject_id || null, req.user.id,
      ]
    );

    // Extraction happens after responding — a textbook can be 50+ pages and
    // there's no reason to make the admin wait for it before seeing the
    // upload succeed. The admin UI polls extraction_status.
    res.status(201).json({ id, message: 'Textbook uploaded', extraction_status: needsExtraction ? 'pending' : 'not_applicable' });

    // "Prepare for students" pipeline can start by itself once the text is ready.
    const auto = ['1', 'true', 'on'].includes(String(req.body.auto_prepare || '').toLowerCase());
    if (needsExtraction) {
      extractText(id, path.join(UPLOAD_DIR, req.file.filename), fileType)
        .catch(e => console.error('textbook extraction error:', e.message))
        .then(() => { if (auto) runPipeline(id, { count: 15, publish: true }).catch(e => console.error('pipeline error:', e.message)); });
    } else if (auto) {
      runPipeline(id, { count: 15, publish: true }).catch(e => console.error('pipeline error:', e.message));
    }
  });
});

async function extractText(textbookId, filePath, fileType) {
  const db = getDB();
  try {
    let text = '', pageCount = null;
    if (fileType === 'pdf') {
      const pdfParse = require('pdf-parse');
      const data = await pdfParse(fs.readFileSync(filePath));
      text = data.text;
      pageCount = data.numpages;
    } else if (fileType === 'docx') {
      const mammoth = require('mammoth');
      const result = await mammoth.extractRawText({ path: filePath });
      text = result.value;
    }
    // Cap what we store — this is for search/preview, not a full mirror of
    // the book, and LONGTEXT still has practical limits worth respecting.
    const capped = text.slice(0, 2_000_000);
    await db.execute(
      "UPDATE textbooks SET extracted_text=?, page_count=?, extraction_status='done' WHERE id=?",
      [capped, pageCount, textbookId]
    );
  } catch (err) {
    console.error(`textbook text extraction failed (${textbookId}):`, err.message);
    await db.execute("UPDATE textbooks SET extraction_status='failed' WHERE id=?", [textbookId]).catch(() => {});
  }
}

// GET /api/textbooks — list (filterable by subject, for the admin library view)
router.get('/', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    const { syllabus_subject_id } = req.query;
    let where = '1=1'; const params = [];
    if (syllabus_subject_id) { where += ' AND t.syllabus_subject_id=?'; params.push(syllabus_subject_id); }
    const [rows] = await db.execute(
      `SELECT t.*, ss.name as subject_name, eb.name as exam_body_name, u.full_name as uploaded_by_name,
       (SELECT COUNT(*) FROM textbook_chapters c WHERE c.textbook_id = t.id) as chapter_count
       FROM textbooks t
       LEFT JOIN syllabus_subjects ss ON t.syllabus_subject_id = ss.id
       LEFT JOIN exam_bodies eb ON t.exam_body_id = eb.id
       LEFT JOIN users u ON t.uploaded_by = u.id
       WHERE ${where} ORDER BY t.created_at DESC`,
      params
    );
    // Don't ship the (potentially huge) extracted_text blob in the list view.
    res.json({ textbooks: rows.map(({ extracted_text, ...r }) => r) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════ AI SUMMARY + POSSIBLE QUESTIONS (admin) ══════════════════════

const FILE_SECRET = process.env.JWT_SECRET || 'examos-super-secret-key-2026';
const PUBLIC_BASE = () => String(process.env.PUBLIC_API_URL || process.env.CLIENT_URL || 'https://studynavo.com').replace(/\/+$/, '');
const busy = new Set(); // stops a double-click from running the same AI job twice

async function ensureAITables(db) {
  await db.execute(`CREATE TABLE IF NOT EXISTS textbook_summaries (
    id VARCHAR(36) PRIMARY KEY,
    textbook_id VARCHAR(36) NOT NULL,
    scope VARCHAR(40) NOT NULL DEFAULT 'book',
    summary LONGTEXT NOT NULL,
    published TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_tb_scope (textbook_id, scope)
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS textbook_questions (
    id VARCHAR(36) PRIMARY KEY,
    textbook_id VARCHAR(36) NOT NULL,
    chapter_id VARCHAR(36) NULL,
    question_text TEXT NOT NULL,
    options TEXT NOT NULL,
    correct_answer TEXT NOT NULL,
    explanation TEXT NULL,
    evidence TEXT NULL,
    difficulty VARCHAR(10) DEFAULT 'medium',
    status VARCHAR(12) NOT NULL DEFAULT 'draft',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_tq_book (textbook_id, status)
  )`);
}

// The text the AI should read: the whole book, or one chapter (estimated from
// its page range, since extracted text has no page markers).
async function textFor(db, tb, chapterId) {
  let text = tb.extracted_text || '';
  if (!text && tb.file_type === 'txt') {
    try { text = fs.readFileSync(path.join(UPLOAD_DIR, tb.file_path), 'utf8'); } catch { /* handled below */ }
  }
  if (!text) {
    const e = new Error(tb.extraction_status === 'pending' ? 'EXTRACTING' : 'NO_TEXT');
    throw e;
  }
  let scopeLabel = '', approx = false;
  if (chapterId) {
    const [rows] = await db.execute('SELECT * FROM textbook_chapters WHERE id=? AND textbook_id=?', [chapterId, tb.id]);
    const c = rows[0];
    if (!c) { const e = new Error('NO_CHAPTER'); throw e; }
    scopeLabel = `chapter: ${c.title}`;
    if (c.start_page && tb.page_count) {
      const [next] = await db.execute(
        'SELECT MIN(start_page) n FROM textbook_chapters WHERE textbook_id=? AND start_page > ?', [tb.id, c.start_page]);
      const endPage = c.end_page || (next[0]?.n ? next[0].n - 1 : tb.page_count);
      const a = Math.floor(((c.start_page - 1) / tb.page_count) * text.length);
      const b = Math.ceil((endPage / tb.page_count) * text.length);
      text = text.slice(Math.max(0, a), Math.min(text.length, b));
      approx = true;
    }
  }
  return { text, scopeLabel, approx };
}

function aiMessage(err) {
  const m = err?.message || '';
  if (m === 'EXTRACTING') return { status: 409, error: 'The book text is still being extracted. Try again in a minute.' };
  if (m === 'NO_TEXT') return { status: 422, error: 'No readable text was found in this file (it may be a scanned PDF of pictures). Upload a text-based PDF, a DOCX or a TXT version instead.' };
  if (m === 'NO_CHAPTER') return { status: 404, error: 'Chapter not found' };
  if (m === 'BLOCKED') return { status: 422, error: "Gemini's safety filter refused this text (common with copyrighted novels). Try a single chapter instead of the whole book, or try again later." };
  if (m === 'NOTHING_VERIFIED') return { status: 422, error: 'No question passed the accuracy check this time. Try again, or pick a chapter.' };
  const g = parseGeminiError(err);
  if (g.isQuotaExceeded) return { status: 429, error: `AI limit reached for now. Try again in about ${g.retryDelaySeconds || 60} seconds.`, retry_after: g.retryDelaySeconds || 60 };
  console.error('textbook AI error:', m);
  return { status: 500, error: g.message || m || 'AI request failed' };
}
function aiFail(res, err) { const r = aiMessage(err); return res.status(r.status).json({ error: r.error, ...(r.retry_after ? { retry_after: r.retry_after } : {}) }); }

async function loadBook(db, id) {
  const [rows] = await db.execute('SELECT * FROM textbooks WHERE id=?', [id]);
  return rows[0] || null;
}

// POST /api/textbooks/:id/summarize   { chapter_id? }
router.post('/:id/summarize', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  const scope = req.body?.chapter_id || 'book';
  const key = `sum:${req.params.id}:${scope}`;
  if (busy.has(key)) return res.status(409).json({ error: 'A summary is already being written for this. Please wait.' });
  busy.add(key);
  try {
    const db = getDB();
    await ensureAITables(db);
    const tb = await loadBook(db, req.params.id);
    if (!tb) return res.status(404).json({ error: 'Textbook not found' });
    const src = await textFor(db, tb, req.body?.chapter_id);
    const r = await summarizeTextbook({ title: tb.title, author: tb.author, text: src.text, scopeLabel: src.scopeLabel });
    await db.execute(
      `INSERT INTO textbook_summaries (id, textbook_id, scope, summary, published) VALUES (?,?,?,?,0)
       ON DUPLICATE KEY UPDATE summary=VALUES(summary), published=0`,
      [uuidv4(), tb.id, scope, r.summary]
    );
    res.json({ scope, summary: r.summary, parts_read: r.partsRead, parts_skipped: r.partsSkipped, approximate: src.approx });
  } catch (err) { aiFail(res, err); }
  finally { busy.delete(key); }
});

// POST /api/textbooks/:id/generate-questions   { count?, chapter_id? }
router.post('/:id/generate-questions', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  const key = `q:${req.params.id}`;
  if (busy.has(key)) return res.status(409).json({ error: 'Questions are already being generated for this book. Please wait.' });
  busy.add(key);
  try {
    const db = getDB();
    await ensureAITables(db);
    const tb = await loadBook(db, req.params.id);
    if (!tb) return res.status(404).json({ error: 'Textbook not found' });
    const src = await textFor(db, tb, req.body?.chapter_id);
    const r = await generateTextbookQuestions({
      title: tb.title, author: tb.author, text: src.text, count: req.body?.count, scopeLabel: src.scopeLabel,
    });
    for (const q of r.questions) {
      await db.execute(
        `INSERT INTO textbook_questions (id, textbook_id, chapter_id, question_text, options, correct_answer, explanation, evidence, difficulty, status)
         VALUES (?,?,?,?,?,?,?,?,?, 'draft')`,
        [uuidv4(), tb.id, req.body?.chapter_id || null, q.question_text, JSON.stringify(q.options),
         q.correct_answer, q.explanation || null, q.evidence || null, q.difficulty]
      );
    }
    res.json({ inserted: r.questions.length, discarded: r.discarded, approximate: src.approx,
      message: `${r.questions.length} question(s) added as drafts. Review them, then publish.` });
  } catch (err) { aiFail(res, err); }
  finally { busy.delete(key); }
});

// GET /api/textbooks/:id/ai — everything the admin panel needs
router.get('/:id/ai', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    await ensureAITables(db);
    const [summaries] = await db.execute('SELECT scope, summary, published, updated_at FROM textbook_summaries WHERE textbook_id=?', [req.params.id]);
    const [qs] = await db.execute('SELECT * FROM textbook_questions WHERE textbook_id=? ORDER BY created_at DESC, id', [req.params.id]);
    res.json({
      summaries,
      questions: qs.map(q => ({ ...q, options: safeJSON(q.options) })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

function safeJSON(v) { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } }

// PUT /api/textbooks/:id/summary   { scope?, summary?, published? }
router.put('/:id/summary', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    await ensureAITables(db);
    const scope = req.body?.scope || 'book';
    const [rows] = await db.execute('SELECT id FROM textbook_summaries WHERE textbook_id=? AND scope=?', [req.params.id, scope]);
    if (!rows[0]) return res.status(404).json({ error: 'No summary yet. Press Summary first.' });
    if (typeof req.body.summary === 'string' && req.body.summary.trim()) {
      await db.execute('UPDATE textbook_summaries SET summary=? WHERE id=?', [req.body.summary.trim(), rows[0].id]);
    }
    if (req.body.published !== undefined) {
      await db.execute('UPDATE textbook_summaries SET published=? WHERE id=?', [req.body.published ? 1 : 0, rows[0].id]);
    }
    res.json({ message: 'Saved' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/textbooks/ai-questions/:qid   { status: 'draft' | 'published' }
router.put('/ai-questions/:qid', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const status = req.body?.status;
    if (!['draft', 'published'].includes(status)) return res.status(400).json({ error: 'status must be draft or published' });
    await getDB().execute('UPDATE textbook_questions SET status=? WHERE id=?', [status, req.params.qid]);
    res.json({ message: 'Updated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/ai-questions/:qid', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    await getDB().execute('DELETE FROM textbook_questions WHERE id=?', [req.params.qid]);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/:id/ai-questions/publish-all', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const [r] = await getDB().execute("UPDATE textbook_questions SET status='published' WHERE textbook_id=? AND status='draft'", [req.params.id]);
    res.json({ message: `Published ${r.affectedRows} question(s)`, published: r.affectedRows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════ ONE-CLICK PIPELINE: summary → questions → publish ══════════════
// Runs in the background (a big book takes minutes), so the admin page polls
// /prepare-status instead of waiting on one long request. Jobs live in memory:
// a server restart mid-run just means pressing the button again.
const jobs = new Map();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const norm = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/g, ' ').trim();

const timers = new Map();   // bookId -> timeout waiting for the AI limit to lift

async function runPipeline(bookId, { count = 15, publish = true, done = {} } = {}) {
  const existing = jobs.get(bookId);
  if (existing && existing.status === 'running') return existing;
  if (timers.has(bookId)) { clearTimeout(timers.get(bookId)); timers.delete(bookId); }
  const job = {
    status: 'running', step: 'Starting…', steps: [], publish, started_at: Date.now(),
    summary: !!done.summary, questions: done.questions || 0, discarded: done.discarded || 0,
  };
  jobs.set(bookId, job);
  const note = (m) => { job.step = m; job.steps.push(m); };
  let quotaWait = 0;   // seconds the AI provider told us to wait
  try {
    const db = getDB();
    await ensureAITables(db);
    let tb = await loadBook(db, bookId);
    if (!tb) throw new Error('Textbook not found');

    note('Waiting for the book text to be ready');
    for (let i = 0; i < 36 && tb.extraction_status === 'pending'; i++) { await sleep(5000); tb = await loadBook(db, bookId); }

    note('Reading the book');
    const src = await textFor(db, tb, null);

    // 1) Summary
    if (!done.summary) {
      try {
        note('Writing the summary (about 1 minute)');
        const r = await summarizeTextbook({ title: tb.title, author: tb.author, text: src.text });
        await db.execute(
          `INSERT INTO textbook_summaries (id, textbook_id, scope, summary, published) VALUES (?,?, 'book', ?, ?)
           ON DUPLICATE KEY UPDATE summary=VALUES(summary), published=VALUES(published)`,
          [uuidv4(), tb.id, r.summary, publish ? 1 : 0]);
        job.summary = true;
      } catch (e) {
        const m = aiMessage(e);
        if (m.status === 429) quotaWait = Math.max(quotaWait, m.retry_after || 60);
        else job.summary_error = m.error;
      }
    }

    // 2) Questions (skipped if the AI limit was just hit; identical ones already saved are not duplicated)
    if (!done.questions && !quotaWait) {
      try {
        note('Writing and checking questions (about 1 minute)');
        const [have] = await db.execute('SELECT question_text FROM textbook_questions WHERE textbook_id=?', [tb.id]);
        const seen = new Set(have.map(h => norm(h.question_text)));
        const r = await generateTextbookQuestions({ title: tb.title, author: tb.author, text: src.text, count });
        let added = 0;
        for (const q of r.questions) {
          if (seen.has(norm(q.question_text))) continue;
          await db.execute(
            `INSERT INTO textbook_questions (id, textbook_id, chapter_id, question_text, options, correct_answer, explanation, evidence, difficulty, status)
             VALUES (?,?,NULL,?,?,?,?,?,?,?)`,
            [uuidv4(), tb.id, q.question_text, JSON.stringify(q.options), q.correct_answer, q.explanation || null,
             q.evidence || null, q.difficulty, publish ? 'published' : 'draft']);
          added++;
        }
        job.questions = added;
        job.discarded = r.discarded;
      } catch (e) {
        const m = aiMessage(e);
        if (m.status === 429) quotaWait = Math.max(quotaWait, m.retry_after || 60);
        else job.questions_error = m.error;
      }
    }

    // AI limit reached: wait it out and finish by itself (up to 4 hours).
    if (quotaWait) {
      if (quotaWait > 4 * 3600) {
        job.status = 'failed';
        job.error = `The AI limit is used up for about ${Math.ceil(quotaWait / 3600)} more hours. Try again later, or turn on billing for the Gemini key.`;
      } else {
        const wakeMs = (quotaWait + 15) * 1000;
        job.status = 'waiting';
        job.waiting_until = Date.now() + wakeMs;
        job.step = 'AI limit reached. It will finish by itself when the limit lifts.';
        const next = { summary: job.summary, questions: job.questions, discarded: job.discarded };
        timers.set(bookId, setTimeout(() => {
          timers.delete(bookId);
          const j = jobs.get(bookId); if (j && j.status === 'waiting') jobs.delete(bookId);
          runPipeline(bookId, { count, publish, done: next }).catch(e => console.error('pipeline retry error:', e.message));
        }, wakeMs));
        return job;
      }
    } else {
      note('Done');
      job.status = (job.summary || job.questions) ? 'done' : 'failed';
      if (job.status === 'failed') job.error = job.summary_error || job.questions_error || 'Nothing could be prepared';
    }
  } catch (e) {
    job.status = 'failed';
    job.error = aiMessage(e).error;
  }
  job.finished_at = Date.now();
  return job;
}

// POST /api/textbooks/:id/prepare   { count?, publish? }  → returns at once
router.post('/:id/prepare', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  const cur = jobs.get(req.params.id);
  if (cur && cur.status === 'running') return res.status(409).json({ error: 'This book is already being prepared.', job: cur });
  const count = Math.max(5, Math.min(40, parseInt(req.body?.count, 10) || 15));
  const publish = req.body?.publish !== false;
  runPipeline(req.params.id, { count, publish }).catch(e => console.error('pipeline error:', e.message));
  res.status(202).json({ message: 'Started', job: jobs.get(req.params.id) });
});

// GET /api/textbooks/:id/prepare-status
router.get('/:id/prepare-status', authenticate, authorize(...ADMIN_ROLES), (req, res) => {
  res.json({ job: jobs.get(req.params.id) || { status: 'idle' } });
});

// ═══════════════ IN-APP READER (paged text, access-checked) ═══════════════════
function paginate(text, size = 2800) {
  const paras = String(text || '').replace(/\r/g, '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  const pages = []; let cur = [], len = 0;
  for (let p of paras) {
    while (p.length > size) {
      let cut = p.lastIndexOf('. ', size);
      cut = cut < size * 0.5 ? size : cut + 1;
      if (cur.length) { pages.push(cur); cur = []; len = 0; }
      pages.push([p.slice(0, cut).trim()]);
      p = p.slice(cut).trim();
    }
    if (!p) continue;
    if (len + p.length > size && cur.length) { pages.push(cur); cur = []; len = 0; }
    cur.push(p); len += p.length;
  }
  if (cur.length) pages.push(cur);
  return pages;
}
const pageCache = new Map();   // bookId -> pages (small LRU)
async function getPages(db, tb) {
  if (pageCache.has(tb.id)) { const v = pageCache.get(tb.id); pageCache.delete(tb.id); pageCache.set(tb.id, v); return v; }
  let text = tb.extracted_text || '';
  if (!text && tb.file_type === 'txt') { try { text = fs.readFileSync(path.join(UPLOAD_DIR, tb.file_path), 'utf8'); } catch { /* none */ } }
  const pages = paginate(text);
  pageCache.set(tb.id, pages);
  while (pageCache.size > 6) pageCache.delete(pageCache.keys().next().value);
  return pages;
}

// GET /api/textbooks/library/:id/read?page=N
router.get('/library/:id/read', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const tb = await loadBook(db, req.params.id);
    if (!tb) return res.status(404).json({ error: 'Book not found' });
    if (!(await canRead(db, req.user, tb))) return res.status(402).json({ code: 'EXAM_NOT_PURCHASED', error: 'Unlock this exam to read the book.' });
    const pages = await getPages(db, tb);
    if (!pages.length) return res.status(422).json({ error: 'This book has no readable text. Use "Open original file".' });
    const n = Math.min(pages.length, Math.max(1, parseInt(req.query.page, 10) || 1));
    res.json({ page: n, total_pages: pages.length, paragraphs: pages[n - 1] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════ STUDENT ACCESS: library, summaries, secure reading ═════════════

// Can this user read this book? Books with no exam body are open to any signed-in
// student. Books tagged to an exam body need that body unlocked (same rule as
// practice), or a school/full-access plan. Staff always can.
async function canRead(db, user, tb) {
  if (!user) return false;
  if (user.role !== 'candidate') return true;
  if (!tb.exam_body_id) return true;
  const [rows] = await db.execute('SELECT code, name FROM exam_bodies WHERE id=?', [tb.exam_body_id]);
  const b = rows[0];
  if (!b) return true;
  for (const key of [b.code, b.name]) {
    if (key && await hasExamAccess(db, user, key)) return true;
  }
  return false;
}

function signedFileUrl(textbookId, userId, page) {
  const token = jwt.sign({ t: textbookId, u: userId, k: 'tbfile' }, FILE_SECRET, { expiresIn: '3h' });
  return `${PUBLIC_BASE()}/api/textbooks/file/${token}${page ? `#page=${page}` : ''}`;
}

// GET /api/textbooks/library — what a student sees in their Library
router.get('/library', authenticate, async (req, res) => {
  try {
    const db = getDB();
    await ensureAITables(db);
    const [rows] = await db.execute(
      `SELECT t.id, t.title, t.author, t.description, t.file_type, t.page_count, t.exam_body_id,
              eb.name AS exam_body_name,
              (SELECT COUNT(*) FROM textbook_chapters c WHERE c.textbook_id=t.id) AS chapter_count,
              (SELECT COUNT(*) FROM textbook_summaries s WHERE s.textbook_id=t.id AND s.published=1) AS summary_count,
              (SELECT COUNT(*) FROM textbook_questions q WHERE q.textbook_id=t.id AND q.status='published') AS question_count
         FROM textbooks t LEFT JOIN exam_bodies eb ON eb.id=t.exam_body_id
        ORDER BY t.title`
    );
    const cache = new Map();
    const books = [];
    for (const r of rows) {
      const k = r.exam_body_id || '';
      if (!cache.has(k)) cache.set(k, await canRead(db, req.user, r));
      const { exam_body_id, ...rest } = r;
      books.push({ ...rest, locked: !cache.get(k) });
    }
    res.json({ books });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/textbooks/library/:id — one book: published summaries + questions + chapters
router.get('/library/:id', authenticate, async (req, res) => {
  try {
    const db = getDB();
    await ensureAITables(db);
    const tb = await loadBook(db, req.params.id);
    if (!tb) return res.status(404).json({ error: 'Book not found' });
    if (!(await canRead(db, req.user, tb))) {
      const [b] = await db.execute('SELECT name, code FROM exam_bodies WHERE id=?', [tb.exam_body_id]);
      return res.status(402).json({ code: 'EXAM_NOT_PURCHASED', exam_body: b[0]?.code || b[0]?.name || null,
        error: `Unlock ${b[0]?.name || 'this exam'} to read this book.` });
    }
    const [summaries] = await db.execute(
      `SELECT s.scope, s.summary, c.title AS chapter_title FROM textbook_summaries s
         LEFT JOIN textbook_chapters c ON c.id = s.scope
        WHERE s.textbook_id=? AND s.published=1 ORDER BY (s.scope='book') DESC, c.display_order`, [tb.id]);
    const [chapters] = await db.execute(
      'SELECT id, title, start_page FROM textbook_chapters WHERE textbook_id=? ORDER BY display_order, start_page', [tb.id]);
    const [qs] = await db.execute(
      "SELECT id, question_text, options, correct_answer, explanation, difficulty FROM textbook_questions WHERE textbook_id=? AND status='published' ORDER BY created_at, id", [tb.id]);
    res.json({
      book: { id: tb.id, title: tb.title, author: tb.author, description: tb.description, file_type: tb.file_type, page_count: tb.page_count,
              readable: !!tb.extracted_text || tb.file_type === 'txt' },
      summaries, chapters,
      questions: qs.map(q => ({ ...q, options: safeJSON(q.options) })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/textbooks/:id/read-link?page=N — short-lived link that opens the file
router.get('/:id/read-link', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const tb = await loadBook(db, req.params.id);
    if (!tb) return res.status(404).json({ error: 'Book not found' });
    if (!(await canRead(db, req.user, tb))) return res.status(402).json({ code: 'EXAM_NOT_PURCHASED', error: 'Unlock this exam to read the book.' });
    const page = tb.file_type === 'pdf' ? parseInt(req.query.page, 10) || null : null;
    res.json({ url: signedFileUrl(tb.id, req.user.id, page), file_type: tb.file_type, expires_in_minutes: 180 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/textbooks/file/:token — serves the file. The signed token IS the
// authorisation, so it also works from a browser tab / the app's browser window.
router.get('/file/:token', async (req, res) => {
  try {
    let claims;
    try { claims = jwt.verify(req.params.token, FILE_SECRET); }
    catch { return res.status(401).send('This reading link has expired. Go back to StudyNavo and tap Read again.'); }
    if (claims.k !== 'tbfile') return res.status(401).send('Invalid link');
    const db = getDB();
    const tb = await loadBook(db, claims.t);
    if (!tb) return res.status(404).send('Book not found');
    const full = path.join(UPLOAD_DIR, tb.file_path);
    if (!fs.existsSync(full)) return res.status(404).send('The book file is no longer on the server. Please tell your teacher to upload it again.');
    const inline = ['pdf', 'txt', 'image'].includes(tb.file_type);
    const ext = path.extname(tb.file_path);
    const safeName = String(tb.title).replace(/[^\w\- ]+/g, '').trim() || 'book';
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}${ext}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(full);
  } catch (err) { res.status(500).send('Could not open the file'); }
});

router.get('/:id', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute('SELECT * FROM textbooks WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Textbook not found' });
    const { extracted_text, ...textbook } = rows[0];
    const [chapters] = await db.execute(
      `SELECT c.*, GROUP_CONCAT(tl.topic_id) as linked_topic_ids
       FROM textbook_chapters c LEFT JOIN textbook_topic_links tl ON tl.chapter_id = c.id
       WHERE c.textbook_id=? GROUP BY c.id ORDER BY c.display_order, c.start_page`,
      [req.params.id]
    );
    res.json({
      textbook,
      has_extracted_text: !!extracted_text,
      chapters: chapters.map(c => ({ ...c, linked_topic_ids: c.linked_topic_ids ? c.linked_topic_ids.split(',') : [] })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:id', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute('SELECT file_path FROM textbooks WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Textbook not found' });
    await db.execute('DELETE FROM textbooks WHERE id=?', [req.params.id]);
    try {
      await ensureAITables(db);
      await db.execute('DELETE FROM textbook_summaries WHERE textbook_id=?', [req.params.id]);
      await db.execute('DELETE FROM textbook_questions WHERE textbook_id=?', [req.params.id]);
    } catch { /* tables may not exist yet */ }
    const filePath = path.join(UPLOAD_DIR, rows[0].file_path);
    if (fs.existsSync(filePath)) fs.unlink(filePath, () => {});
    res.json({ message: 'Textbook deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════ CHAPTERS ══════════════════════════════════════

router.post('/:id/chapters', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    const { title, start_page, end_page, display_order } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: 'title is required' });
    const id = uuidv4();
    await db.execute(
      'INSERT INTO textbook_chapters (id, textbook_id, title, start_page, end_page, display_order) VALUES (?, ?, ?, ?, ?, ?)',
      [id, req.params.id, title.trim(), start_page || null, end_page || null, display_order || 0]
    );
    res.status(201).json({ id, message: 'Chapter added' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/chapters/:chapterId', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    const { title, start_page, end_page, display_order } = req.body;
    await db.execute(
      'UPDATE textbook_chapters SET title=COALESCE(?,title), start_page=?, end_page=?, display_order=COALESCE(?,display_order) WHERE id=?',
      [title || null, start_page ?? null, end_page ?? null, display_order ?? null, req.params.chapterId]
    );
    res.json({ message: 'Chapter updated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/chapters/:chapterId', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    await db.execute('DELETE FROM textbook_chapters WHERE id=?', [req.params.chapterId]);
    res.json({ message: 'Chapter deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /chapters/:chapterId/topics — set the full list of linked topics at once
// (simpler for a multi-select UI than individual link/unlink calls)
router.put('/chapters/:chapterId/topics', authenticate, authorize(...ADMIN_ROLES), async (req, res) => {
  try {
    const db = getDB();
    const { topic_ids } = req.body;
    if (!Array.isArray(topic_ids)) return res.status(400).json({ error: 'topic_ids must be an array' });
    await db.execute('DELETE FROM textbook_topic_links WHERE chapter_id=?', [req.params.chapterId]);
    for (const topicId of topic_ids) {
      await db.execute(
        'INSERT INTO textbook_topic_links (id, chapter_id, topic_id) VALUES (?, ?, ?)',
        [uuidv4(), req.params.chapterId, topicId]
      );
    }
    res.json({ message: `Linked to ${topic_ids.length} topic(s)` });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════ STUDENT-FACING ════════════════════════════════

// GET /api/textbooks/topic/:topicId/reading — "Recommended Reading" block.
// Links are short-lived and signed (the raw /uploads/textbooks folder is no
// longer public); books the student hasn't unlocked are left out.
router.get('/topic/:topicId/reading', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT c.id as chapter_id, c.title as chapter_title, c.start_page,
              t.id as textbook_id, t.title as textbook_title, t.author, t.file_type, t.exam_body_id
       FROM textbook_topic_links tl
       JOIN textbook_chapters c ON tl.chapter_id = c.id
       JOIN textbooks t ON c.textbook_id = t.id
       WHERE tl.topic_id = ?
       ORDER BY t.title, c.display_order`,
      [req.params.topicId]
    );
    const reading = [];
    for (const r of rows) {
      if (!(await canRead(db, req.user, r))) continue;
      reading.push({
        chapter_id: r.chapter_id,
        chapter_title: r.chapter_title,
        textbook_id: r.textbook_id,
        textbook_title: r.textbook_title,
        author: r.author,
        file_type: r.file_type,
        url: signedFileUrl(r.textbook_id, req.user.id, r.file_type === 'pdf' ? r.start_page : null),
      });
    }
    res.json({ reading });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
