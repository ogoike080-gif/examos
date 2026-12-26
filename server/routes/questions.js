const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../models/db');
const { authenticate, optionalAuthenticate, authorize } = require('../middleware/auth');
const { generateQuestionsWithAI, extractQuestionsFromImage, explainAnswer, parseGeminiError, EXPLANATION_BLOCKED_MARKER, solveObjectiveQuestion } = require('../ai/questionGenerator');
const { cleanMathNotation, cleanQuestionFields } = require('../utils/mathNotation');
const { FREE_QUESTION_LIMIT, getRemainingQuota, consumeQuota } = require('../services/freeTrial');
const { isSchoolEnrolled, hasExamAccess, hasEverPurchasedExam, listUnlockedExamBodies } = require('../services/examAccess');
const AdmZip = require('adm-zip');
const sharp = require('sharp');

const router = express.Router();

// Some earlier import path (a CSV mapping or a manual data-entry slip — the
// exact source is lost to history) left plenty of questions with their
// `explanation` column set to nothing more than the answer letter itself:
// "A", "A.", "(A)", "Option A", "Answer: A". That's not an explanation, it's
// the same thing the "correct answer" checkmark already shows — but because
// it's non-empty, the generate-explanation cache check below (and the
// client's ExplanationBox) both treat it as "already has a real explanation"
// and never call the AI at all. Detect that specific shape and treat it as
// equivalent to missing, so these questions get a real explanation generated
// instead of being silently skipped forever. Shared with routes/importBatches.js
// via utils/answerQuality.js.
const { isBareAnswerLetter, hasRealOptionContent } = require('../utils/answerQuality');
const { solveAndSaveMissingAnswer } = require('../services/answerSolver');

// correct_answers is meant to be stored as a JSON-encoded array â '["A"]' or
// '["45.5"]' â but not every import path over this app's history guaranteed
// that; some questions have it as a bare, unquoted value instead, stored
// directly as e.g. A or 45.5 with no JSON encoding at all. A plain
// `JSON.parse(raw)` throws on that (it isn't valid JSON), and a naive
// try/catch that falls back to [] on failure silently treats a genuinely
// recorded answer as if none exists â exactly the bug behind
// generate-explanation returning 400 "no recorded correct answer" for
// questions that the app can otherwise correctly mark right/wrong (which
// evidently reads this same column through a more forgiving path elsewhere).
// Falling back to the raw string itself, not [], is the fix: it preserves a
// genuinely-recorded bare answer instead of discarding it.
function parseAnswerList(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [String(parsed)];
  } catch {
    return [String(raw).trim()].filter(Boolean);
  }
}

// ── Image upload (question diagrams/graphs) ──
const uploadDir = path.join(__dirname, '..', 'uploads', 'questions');
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
});

// POST /api/questions/upload-image  ← must be BEFORE /:id
router.post('/upload-image', authenticate, authorize('superadmin', 'admin', 'examiner'), (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    if (!req.file) return res.status(400).json({ error: 'No image file provided' });
    const url = `/uploads/questions/${req.file.filename}`;
    res.status(201).json({ url });
  });
});

// ── IMPORTANT: Specific routes MUST come before /:id routes ──

// GET /api/questions/subjects/list  ← must be FIRST before /:id
router.get('/subjects/list', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const [subjects] = await db.execute('SELECT * FROM subjects ORDER BY name');
    res.json({ subjects });
  } catch (err) {
    console.error('subjects/list error:', err.message);
    res.status(500).json({ error: 'Failed to fetch subjects' });
  }
});

// POST /api/questions/bulk  ← must be BEFORE /:id
router.post('/bulk', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const { questions } = req.body;

    if (!Array.isArray(questions) || !questions.length) {
      return res.status(400).json({ error: 'Questions array required' });
    }

    const results = { success: 0, failed: 0, errors: [] };

    for (const q of questions) {
      try {
        if (!q.question_text?.trim()) {
          results.failed++;
          results.errors.push({ error: 'Missing question_text', question: '(empty)' });
          continue;
        }
        const id = uuidv4();
        await db.execute(
          `INSERT INTO questions
           (id, subject_id, question_text, question_type, options,
            correct_answers, explanation, difficulty, marks, tags, media_url, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            q.subject_id || null,
            q.question_text.trim(),
            q.question_type || 'mcq',
            JSON.stringify(Array.isArray(q.options) ? q.options : []),
            JSON.stringify(Array.isArray(q.correct_answers) ? q.correct_answers : []),
            q.explanation || null,
            ['easy','medium','hard'].includes(q.difficulty) ? q.difficulty : 'medium',
            parseFloat(q.marks) || 1,
            JSON.stringify(Array.isArray(q.tags) ? q.tags : []),
            q.media_url || null,
            req.user.id,
          ]
        );
        results.success++;
      } catch (err) {
        results.failed++;
        results.errors.push({
          question: q.question_text?.substring(0, 50),
          error: err.message,
        });
      }
    }

    res.json(results);
  } catch (err) {
    console.error('bulk upload error:', err.message);
    res.status(500).json({ error: 'Bulk upload failed: ' + err.message });
  }
});

// POST /api/questions/ai-generate  ← must be BEFORE /:id
router.post('/ai-generate', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const { subject, topic, difficulty, count = 5, exam_type } = req.body;

    if (!subject || !topic) {
      return res.status(400).json({ error: 'Subject and topic are required' });
    }
    if (count > 20) {
      return res.status(400).json({ error: 'Maximum 20 questions per generation' });
    }

    const questions = await generateQuestionsWithAI({
      subject, topic, difficulty: difficulty || 'medium',
      count: Number(count), exam_type,
    });
    res.json({ questions });
  } catch (err) {
    console.error('AI generation error:', err.message);
    res.status(500).json({ error: 'AI question generation failed: ' + err.message });
  }
});

// GET /api/questions  ← list all questions
// ── Answer audit ───────────────────────────────────────────────────────────
// Some published questions carry a WRONG recorded answer (e.g. a base-5
// subtraction keyed as B when the working gives C). The green tick then
// contradicts the explanation. This re-solves each objective question BLIND
// (the model never sees the key) and flags any disagreement for an admin to
// accept or reject. Nothing is changed automatically.
let auditColsReady = false;
async function ensureAuditColumns(db) {
  if (auditColsReady) return;
  for (const sql of [
    'ALTER TABLE questions ADD COLUMN answer_audited_at DATETIME NULL',
    'ALTER TABLE questions ADD COLUMN answer_disputed TINYINT(1) NOT NULL DEFAULT 0',
    'ALTER TABLE questions ADD COLUMN ai_suggested_answer TEXT NULL',
  ]) { try { await db.execute(sql); } catch (e) { /* exists */ } }
  auditColsReady = true;
}

// Recorded key -> the actual option text (handles letters, bare values, text).
function resolveKeyText(options, rawKey) {
  const key = parseAnswerList(rawKey)[0];
  if (key === undefined || key === null) return null;
  const s = String(key).trim();
  const norm = (x) => String(x).trim().toLowerCase();
  const exact = options.find(o => norm(o) === norm(s));
  if (exact !== undefined) return exact;
  const m = s.match(/^(?:option\s*)?\(?([A-Za-z])\)?[.):]?$/i);
  if (m) { const o = options[m[1].toUpperCase().charCodeAt(0) - 65]; if (o !== undefined) return o; }
  return s;
}

const parseOpts = (v) => Array.isArray(v) ? v : (() => { try { return JSON.parse(v || '[]'); } catch { return []; } })();

router.post('/audit-answers', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    await ensureAuditColumns(db);
    const limit = Math.max(1, Math.min(15, Number(req.body.limit) || 10));
    const exclude = (Array.isArray(req.body.exclude_ids) ? req.body.exclude_ids : []).map(String).slice(0, 2000);
    const baseWhere = `q.is_active = TRUE AND q.question_type != 'essay' AND JSON_LENGTH(q.options) >= 2
      AND q.correct_answers IS NOT NULL AND JSON_LENGTH(q.correct_answers) > 0 AND q.answer_audited_at IS NULL`;
    const notIn = exclude.length ? ` AND q.id NOT IN (${exclude.map(() => '?').join(',')})` : '';

    const [rows] = await db.execute(
      `SELECT q.id, q.question_text, q.options, q.correct_answers, q.media_url, q.diagram_svg, s.name AS subject_name
       FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE ${baseWhere}${notIn} ORDER BY q.id LIMIT ${limit}`, exclude
    );

    let checked = 0, disputed = 0, unverifiable = 0, quotaHit = false, retryDelay = null;
    const skipIds = [];
    for (const q of rows) {
      const options = parseOpts(q.options);
      const keyText = resolveKeyText(options, q.correct_answers);
      // The solver can't see images, so a question that depends on one can't be judged.
      if (q.media_url || q.diagram_svg || !hasRealOptionContent(options) || keyText === null) {
        await db.execute('UPDATE questions SET answer_audited_at=NOW() WHERE id=?', [q.id]);
        unverifiable++; continue;
      }
      const r = await solveObjectiveQuestion({ question_text: q.question_text, options, subject: q.subject_name });
      if (!r.solvable && /quota|RESOURCE_EXHAUSTED|high demand|UNAVAILABLE|429|503/i.test(r.reason || '')) {
        quotaHit = true; const pe = parseGeminiError(new Error(r.reason)); retryDelay = pe.retryDelaySeconds || null; break;
      }
      checked++;
      const idx = r.correct_answer_letter ? String(r.correct_answer_letter).toUpperCase().charCodeAt(0) - 65 : -1;
      const aiText = options[idx];
      if (!r.solvable || aiText === undefined || r.confidence === 'low') {
        await db.execute('UPDATE questions SET answer_audited_at=NOW() WHERE id=?', [q.id]);
        unverifiable++; continue;
      }
      if (String(aiText).trim().toLowerCase() !== String(keyText).trim().toLowerCase()) {
        await db.execute('UPDATE questions SET answer_audited_at=NOW(), answer_disputed=1, ai_suggested_answer=? WHERE id=?', [aiText, q.id]);
        disputed++;
      } else {
        await db.execute('UPDATE questions SET answer_audited_at=NOW() WHERE id=?', [q.id]);
      }
    }
    const [[{ remaining }]] = await db.execute(`SELECT COUNT(*) AS remaining FROM questions q WHERE ${baseWhere}`);
    res.json({ checked, disputed, unverifiable, remaining, quota_exceeded: quotaHit, retry_delay_seconds: retryDelay });
  } catch (err) {
    console.error('POST /questions/audit-answers error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/disputed', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    await ensureAuditColumns(db);
    const [rows] = await db.execute(
      `SELECT q.id, q.question_text, q.options, q.correct_answers, q.ai_suggested_answer, s.name AS subject_name, q.exam_body
       FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE q.is_active = TRUE AND q.answer_disputed = 1 ORDER BY q.id LIMIT 200`
    );
    res.json({ questions: rows.map(r => ({ ...r, options: parseOpts(r.options), recorded_answer: resolveKeyText(parseOpts(r.options), r.correct_answers) })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// accept=true  -> the AI's answer becomes the recorded answer (old explanation cleared so a matching one is generated)
// accept=false -> keep the recorded answer, clear the flag
router.post('/:id/resolve-answer', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    await ensureAuditColumns(db);
    const [rows] = await db.execute('SELECT id, ai_suggested_answer FROM questions WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Question not found' });
    if (req.body.accept) {
      if (!rows[0].ai_suggested_answer) return res.status(400).json({ error: 'No AI answer on record for this question' });
      await db.execute(
        'UPDATE questions SET correct_answers=?, explanation=NULL, answer_disputed=0, ai_suggested_answer=NULL WHERE id=?',
        [JSON.stringify([rows[0].ai_suggested_answer]), req.params.id]
      );
    } else {
      await db.execute('UPDATE questions SET answer_disputed=0, ai_suggested_answer=NULL WHERE id=?', [req.params.id]);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/questions/years?exam_type=&subject=  — only the past-paper years
// that actually have active questions installed for that exam body / subject,
// newest first, with counts. Powers the Year dropdown on the practice setup
// screens so students never pick a year that has nothing in it. Public (same
// as the question fetch itself) and must stay above '/:id'.
router.get('/years', optionalAuthenticate, async (req, res) => {
  try {
    const db = getDB();
    const { exam_type, subject } = req.query;
    let where = 'q.is_active = TRUE';
    const params = [];
    if (subject && subject !== 'All') { where += ' AND s.name = ?'; params.push(subject); }
    if (exam_type && exam_type !== 'CUSTOM') {
      where += ' AND (q.exam_body = ? OR JSON_CONTAINS(q.exam_types, ?))';
      params.push(exam_type, JSON.stringify(exam_type));
    }
    let years;
    try {
      const [rows] = await db.execute(
        `SELECT jt.tag AS year, COUNT(*) AS count
         FROM questions q
         LEFT JOIN subjects s ON q.subject_id = s.id
         JOIN JSON_TABLE(q.tags, '$[*]' COLUMNS (tag VARCHAR(40) PATH '$')) jt
         WHERE ${where} AND jt.tag REGEXP '^[0-9]{4}$'
         GROUP BY jt.tag ORDER BY jt.tag DESC`,
        params
      );
      years = rows.map(r => ({ year: String(r.year), count: Number(r.count) }));
    } catch (e) {
      // Older MySQL without JSON_TABLE — tally the tags in JS instead.
      const [rows] = await db.execute(
        `SELECT q.tags FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id WHERE ${where}`,
        params
      );
      const tally = {};
      for (const r of rows) {
        let tags = r.tags;
        if (typeof tags === 'string') { try { tags = JSON.parse(tags); } catch { tags = []; } }
        if (!Array.isArray(tags)) continue;
        for (const t of new Set(tags.map(String))) if (/^\d{4}$/.test(t)) tally[t] = (tally[t] || 0) + 1;
      }
      years = Object.keys(tally).sort((a, b) => b.localeCompare(a)).map(y => ({ year: y, count: tally[y] }));
    }
    res.json({ years: years.map(y => y.year), counts: years });
  } catch (err) {
    console.error('GET /questions/years error:', err.message);
    res.status(500).json({ error: 'Failed to load years' });
  }
});

router.get('/', optionalAuthenticate, async (req, res) => {
  try {
    const db = getDB();
    const {
      subject_id, subject, difficulty, type, exam_type, paper_type, year, search, topic_id,
      page = 1, limit = 25,
    } = req.query;

    const limitNum = Math.max(1, Math.min(200, Number(limit) || 25));
    const pageNum = Math.max(1, Number(page) || 1);
    const offsetNum = (pageNum - 1) * limitNum;

    // Free-trial / paywall gate: 5 free questions before being asked to
    // pay for the specific exam body (WAEC/JAMB/university/etc. — see
    // services/examAccess.js) being practiced. Three cases share the same
    // quota logic (see services/freeTrial.js):
    //  - A completely anonymous visitor hitting "Practice Free" from the
    //    landing page with no account at all — tracked by a
    //    client-generated x-anon-id header (see utils/anonId.js).
    //  - A logged-in SELF-PAY candidate (registered via /auth/register, or
    //    auto-created by an anonymous checkout) who hasn't unlocked THIS
    //    exam_body yet — tracked by their user id instead of an anon id,
    //    same 5-question limit, same table.
    //  - A logged-in self-pay candidate who HAS unlocked this exam_body
    //    (hasExamAccess below) skips the gate entirely for it — this is the
    //    actual point of paying: access to what was paid for, not a
    //    5-question trial forever.
    // A school-enrolled candidate (reg_number/class_name set — see
    // isSchoolEnrolled) or any staff role never hits this at all; their
    // institution already paid, same as before this feature existed.
    let effectiveLimit = limitNum;
    let freeTrial = null;
    // "Stick to what you paid for": a self-pay candidate who has bought an
    // exam (say WAEC) can practise WAEC only — not JAMB, nursing or anything
    // else — until they pay for that one too. No free-trial peeks either.
    // When they ask without naming an exam body, results are limited to the
    // bodies they currently hold. Set inside the gate below.
    let restrictToBodies = null;
    let paidCustomerRestricted = false;
    const isAnonymous = !req.user;
    const anonId = req.headers['x-anon-id'];
    const isSelfPayCandidate = !!req.user && req.user.role === 'candidate' && !isSchoolEnrolled(req.user);
    // Wrapped in its own try/catch, separate from the rest of the route —
    // this gate is a nice-to-have (monetization), not core functionality.
    // A failure here used to bubble all the way up and 500 the ENTIRE
    // question fetch, which is exactly why "Practice Free" was falling back
    // to demo questions — one gate bug broke the whole endpoint for
    // everyone, paid or not, anonymous or not.
    try {
      if (isSelfPayCandidate && await hasEverPurchasedExam(db, req.user.id)) {
        const fullAccess = await hasExamAccess(db, req.user, null); // true only for a flat 'school' plan
        if (!fullAccess) {
          paidCustomerRestricted = true;
          const active = await listUnlockedExamBodies(db, req.user.id);
          const activeCodes = active.map(r => String(r.exam_body).toUpperCase());
          const wanted = exam_type && exam_type !== 'CUSTOM' ? String(exam_type).toUpperCase() : null;
          if (wanted) {
            if (!activeCodes.includes(wanted)) {
              return res.status(402).json({
                error: activeCodes.length
                  ? `Your access is for ${activeCodes.join(' and ')}. To practise ${wanted} you need to unlock it separately.`
                  : `Your access has expired. Renew it, or unlock ${wanted}, to keep practising.`,
                code: 'EXAM_NOT_PURCHASED',
                exam_body: wanted,
                unlocked: activeCodes,
              });
            }
          } else {
            if (!activeCodes.length) {
              return res.status(402).json({
                error: 'Your access has expired. Renew it to keep practising.',
                code: 'EXAM_NOT_PURCHASED', exam_body: null, unlocked: [],
              });
            }
            restrictToBodies = activeCodes;
          }
        }
      }
      if ((isAnonymous || isSelfPayCandidate) && !paidCustomerRestricted) {
        const alreadyUnlocked = isSelfPayCandidate
          ? await hasExamAccess(db, req.user, exam_type)
          : false;

        if (!alreadyUnlocked) {
          const quotaKey = isAnonymous
            ? (anonId ? `anon:${anonId}` : null)
            : `user:${req.user.id}`;
          // No anon id sent at all — can't track this visitor's quota, so
          // rather than either trusting them unlimited or blocking outright,
          // fall back to serving normally-limited results with no free-trial
          // bookkeeping. In practice the client always sends this (see
          // main.jsx), so this is just a safety fallback, not the expected path.
          if (quotaKey) {
            const remaining = await getRemainingQuota(db, quotaKey);
            if (remaining <= 0) {
              return res.status(402).json({
                error: isAnonymous
                  ? `You've used all ${FREE_QUESTION_LIMIT} free questions. Log in or subscribe to keep practicing.`
                  : `You've used your ${FREE_QUESTION_LIMIT} free questions for this exam. Unlock ${exam_type || 'this exam'} to keep practicing.`,
                code: 'FREE_LIMIT_REACHED',
                free_limit: FREE_QUESTION_LIMIT,
                exam_body: exam_type || null,
              });
            }
            effectiveLimit = Math.min(limitNum, remaining);
            freeTrial = { remaining_before: remaining, limit: FREE_QUESTION_LIMIT, quotaKey };
          }
        }
      }
    } catch (gateErr) {
      console.error('Free-trial gate error (falling through, serving questions normally):', gateErr.message);
      effectiveLimit = limitNum;
      freeTrial = null;
    }

    let where = 'q.is_active = TRUE';
    const params = [];

    // Practice Free (the anonymous, no-account flow) must be strictly
    // objective — theory/essay questions can't be auto-graded or explained
    // the same instant way objective ones can, so they don't belong in a
    // quick unauthenticated trial. This overrides any `type=essay` a client
    // might pass, rather than just being the default when no type filter is
    // given — an anonymous request is never allowed to pull essay questions,
    // full stop. Enrolled candidates who actually log in are unaffected —
    // they get every question type, this only narrows the anonymous path.
    if (isAnonymous) {
      where += " AND q.question_type != 'essay'";
    }

    if (subject_id) { where += ' AND q.subject_id = ?'; params.push(subject_id); }
    if (subject && subject !== 'All') { where += ' AND s.name = ?'; params.push(subject); }
    if (difficulty)  { where += ' AND q.difficulty = ?';  params.push(difficulty); }
    if (type)        { where += ' AND q.question_type = ?'; params.push(type); }
    if (topic_id)    { where += ' AND q.topic_id = ?'; params.push(topic_id); }
    // Matches both the new structured `exam_body` column (questions published
    // through the Milestone 3 pipeline) AND the older `exam_types` JSON array
    // (manually-created questions from before that column existed) — so
    // filtering keeps working across both without needing a data migration.
    if (exam_type && exam_type !== 'CUSTOM') {
      where += ' AND (q.exam_body = ? OR JSON_CONTAINS(q.exam_types, ?))';
      params.push(exam_type, JSON.stringify(exam_type));
    }
    if (restrictToBodies && restrictToBodies.length) {
      const parts = [`q.exam_body IN (${restrictToBodies.map(() => '?').join(',')})`];
      params.push(...restrictToBodies);
      restrictToBodies.forEach(b => { parts.push('JSON_CONTAINS(q.exam_types, ?)'); params.push(JSON.stringify(b)); });
      where += ` AND (${parts.join(' OR ')})`;
    }
    if (paper_type && paper_type !== 'All') { where += ' AND q.paper_type = ?'; params.push(paper_type); }
    if (year && year !== 'All Years' && year !== 'All') { where += ' AND JSON_CONTAINS(q.tags, ?)'; params.push(JSON.stringify(String(year))); }
    if (search)      { where += ' AND q.question_text LIKE ?'; params.push(`%${search}%`); }

    // LIMIT/OFFSET must be inlined, not passed as `?` placeholders — mysql2's
    // execute() (prepared statements) frequently throws "Incorrect arguments
    // to mysqld_stmt_execute" when LIMIT/OFFSET are parameterized. Safe to
    // inline here since both are forced through Number()/clamping above.
    // Numbered questions (imported with a known printed question number) sort
    // in that original order first; anything without a number (older manual
    // entries, AI-generated questions) falls back to newest-first after them.
    // Objective questions sort before theory/essay ones (matching the usual
    // WAEC/NECO/JAMB paper convention — Section A objective 1–50, Section B
    // theory below/after) — otherwise interleaved question_numbers from
    // different sections (each often restarting at 1) could mix them
    // together instead of keeping objective first, theory after.
    const [questions] = await db.execute(
      `SELECT q.*, s.name as subject_name, u.full_name as created_by_name
       FROM questions q
       LEFT JOIN subjects s ON q.subject_id = s.id
       LEFT JOIN users u ON q.created_by = u.id
       WHERE ${where}
       ORDER BY (q.question_type = 'essay') ASC, (q.question_number IS NULL) ASC, q.question_number ASC, q.created_at DESC
       LIMIT ${effectiveLimit} OFFSET ${offsetNum}`,
      params
    );

    const [[{ total }]] = await db.execute(
      `SELECT COUNT(*) as total FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id WHERE ${where}`,
      params
    );

    let freeTrialStatus;
    if (freeTrial) {
      try {
        // Only consume quota for what was actually handed back — if fewer
        // questions matched the filters than the trial had left, no sense
        // burning unused quota on questions that were never served.
        const consumed = await consumeQuota(db, freeTrial.quotaKey, questions.length);
        freeTrialStatus = {
          limit: freeTrial.limit,
          remaining: Math.max(0, freeTrial.remaining_before - consumed),
        };
      } catch (consumeErr) {
        console.error('Free-trial consume error (questions already fetched, serving anyway):', consumeErr.message);
      }
    }

    res.json({ questions, total, free_trial: freeTrialStatus });
  } catch (err) {
    console.error('GET /questions error:', err.message);
    res.status(500).json({ error: 'Failed to fetch questions: ' + err.message });
  }
});

// POST /api/questions  ← create single question
router.post('/', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const {
      subject_id, question_text, question_type = 'mcq',
      options, correct_answers, explanation,
      difficulty = 'medium', marks = 1,
      tags, media_url, exam_types,
    } = req.body;

    if (!question_text?.trim()) {
      return res.status(400).json({ error: 'Question text is required' });
    }

    // Validate difficulty
    const validDiff = ['easy', 'medium', 'hard'].includes(difficulty) ? difficulty : 'medium';

    // Validate question_type
    const validTypes = ['mcq','multi_answer','essay','true_false','fill_blank','coding','drag_drop'];
    const validType = validTypes.includes(question_type) ? question_type : 'mcq';

    const id = uuidv4();
    await db.execute(
      `INSERT INTO questions
       (id, subject_id, question_text, question_type, options,
        correct_answers, explanation, difficulty, marks,
        tags, media_url, exam_types, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        subject_id || null,
        question_text.trim(),
        validType,
        JSON.stringify(Array.isArray(options) ? options : []),
        JSON.stringify(Array.isArray(correct_answers) ? correct_answers : []),
        explanation || null,
        validDiff,
        parseFloat(marks) || 1,
        JSON.stringify(Array.isArray(tags) ? tags : []),
        media_url || null,
        JSON.stringify(Array.isArray(exam_types) ? exam_types : []),
        req.user.id,
      ]
    );

    const [q] = await db.execute('SELECT * FROM questions WHERE id = ?', [id]);
    res.status(201).json({ question: q[0] });
  } catch (err) {
    console.error('POST /questions error:', err.message);
    res.status(500).json({ error: 'Failed to create question: ' + err.message });
  }
});

// GET /api/questions/:id
router.get('/:id', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const [questions] = await db.execute(
      `SELECT q.*, s.name as subject_name
       FROM questions q
       LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE q.id = ?`,
      [req.params.id]
    );
    if (!questions[0]) {
      return res.status(404).json({ error: 'Question not found' });
    }
    res.json({ question: questions[0] });
  } catch (err) {
    console.error('GET /questions/:id error:', err.message);
    res.status(500).json({ error: 'Failed to fetch question' });
  }
});

// PUT /api/questions/:id
router.put('/:id', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const {
      question_text, question_type, options, correct_answers,
      explanation, difficulty, marks, tags, media_url, exam_types, subject_id,
    } = req.body;

    if (!question_text?.trim()) {
      return res.status(400).json({ error: 'Question text is required' });
    }

    await db.execute(
      `UPDATE questions SET
       subject_id=?, question_text=?, question_type=?,
       options=?, correct_answers=?, explanation=?,
       difficulty=?, marks=?, tags=?, media_url=?,
       exam_types=?, version = version + 1
       WHERE id = ?`,
      [
        subject_id || null,
        question_text.trim(),
        question_type || 'mcq',
        JSON.stringify(Array.isArray(options) ? options : []),
        JSON.stringify(Array.isArray(correct_answers) ? correct_answers : []),
        explanation || null,
        difficulty || 'medium',
        parseFloat(marks) || 1,
        JSON.stringify(Array.isArray(tags) ? tags : []),
        media_url || null,
        JSON.stringify(Array.isArray(exam_types) ? exam_types : []),
        req.params.id,
      ]
    );

    res.json({ message: 'Question updated successfully' });
  } catch (err) {
    console.error('PUT /questions/:id error:', err.message);
    res.status(500).json({ error: 'Failed to update question: ' + err.message });
  }
});

// DELETE /api/questions/:id  (soft delete)
router.delete('/:id', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    await db.execute(
      'UPDATE questions SET is_active = FALSE WHERE id = ?',
      [req.params.id]
    );
    res.json({ message: 'Question deactivated successfully' });
  } catch (err) {
    console.error('DELETE /questions/:id error:', err.message);
    res.status(500).json({ error: 'Failed to delete question' });
  }
});

// POST /api/questions/:id/generate-explanation — fills in a missing
// explanation on demand (e.g. a student reveals an answer on a question that
// was imported/created without one). Persists the result back onto the
// question row, so this only ever runs once per question globally — every
// later view of the same question gets the cached explanation straight from
// the DB with no further AI call. Any authenticated user can trigger this
// (not admin-only) since it's routinely hit by candidates reviewing their
// own answers, not just staff.
// Optionally authenticated for the same reason as GET '/' above — an
// anonymous "Practice Free" visitor needs explanations for their 5 free
// questions too, and this endpoint doesn't do anything user-specific (it
// only reads/writes the shared question row), so there's nothing here that
// actually needs a real account.
router.post('/:id/generate-explanation', optionalAuthenticate, async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT q.id, q.question_text, q.question_type, q.options, q.correct_answers, q.explanation, q.media_url, s.name AS subject_name
       FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE q.id = ?`,
      [req.params.id]
    );
    const question = rows[0];
    if (!question) return res.status(404).json({ error: 'Question not found' });

    const DISPUTED_NOTE = '⚠️ The recorded answer for this question is being re-checked and may be wrong. Please treat this one with caution — our team is verifying it.';
    try {
      await ensureAuditColumns(db);
      const [[flag]] = await db.execute('SELECT answer_disputed FROM questions WHERE id=?', [question.id]);
      if (flag && flag.answer_disputed) return res.json({ explanation: DISPUTED_NOTE, cached: false, disputed: true });
    } catch (e) { /* flag columns unavailable — carry on */ }

    if (question.explanation && !isBareAnswerLetter(question.explanation)) {
      return res.json({ explanation: question.explanation, cached: true, correct_answers: parseAnswerList(question.correct_answers) });
    }

    const options = Array.isArray(question.options) ? question.options
      : (() => { try { return JSON.parse(question.options || '[]'); } catch { return []; } })();
    let correct_answers = Array.isArray(question.correct_answers) ? question.correct_answers
      : parseAnswerList(question.correct_answers);

    // Same idea, different shape of bad data: a question whose options are
    // all just bare letters ("A"/"B"/"C"/"D") never had real answer choices
    // recorded — usually a diagram-based option the import pipeline
    // couldn't transcribe. There's no real content here for the AI to write
    // an explanation about, and nothing to auto-solve either — the options
    // themselves are the missing piece, not just the answer.
    if (question.question_type !== 'essay' && !hasRealOptionContent(options)) {
      return res.status(400).json({ error: 'This question\'s answer options were not properly extracted — it needs to be fixed or removed from the question bank before it can have an explanation' });
    }

    // Essay/theory questions have no single correct_answers value by design
    // (there's nothing to "match" against) — explainAnswer handles that case
    // with a model-answer-style explanation instead. An objective question
    // missing its recorded answer used to just 400 here, pushing a manual
    // "Fix Missing Correct Answers" admin click as the only way out — now
    // it's solved automatically, on the spot, the moment anyone actually
    // hits the gap, using the same AI solve used by that admin tool and the
    // background auto-solver (see services/answerSolver.js). Only a
    // genuinely unsolvable question (ambiguous, unreadable diagram, none of
    // the options match the model's own working) still comes back as an
    // error — there's truly nothing to explain in that case.
    let autoSolved = false;
    if (!correct_answers.length && question.question_type !== 'essay') {
      const solve = await solveAndSaveMissingAnswer(db, { ...question, options });
      if (solve.status === 'fixed') {
        correct_answers = solve.correct_answers;
        autoSolved = true;
        if (solve.explanation) {
          // The solve call's own worked steps already ARE a real
          // explanation — no need to call explainAnswer a second time.
          return res.json({ explanation: solve.explanation, cached: false, auto_solved: true, correct_answers });
        }
      } else if (solve.status === 'quota_exceeded') {
        return res.status(429).json({
          error: 'AI is temporarily unavailable to solve this question — daily quota reached. Try again shortly.',
          code: 'AI_QUOTA_EXCEEDED',
          retry_delay_seconds: solve.retryDelaySeconds,
        });
      } else {
        return res.status(400).json({ error: 'This question has no recorded correct answer, and it could not be solved automatically — it needs a human to check it' });
      }
    }

    let explanation;
    try {
      explanation = await explainAnswer({
        question_text: question.question_text,
        options,
        correct_answers,
        subject: question.subject_name,
        question_type: question.question_type,
      });
    } catch (explainErr) {
      // explainAnswer now rethrows a quota error instead of swallowing it
      // (see questionGenerator.js) — same 429 shape as the auto-solve
      // branch above, which explanationQueue.js on the client is already
      // built to recognize and short-circuit on for every other pending
      // question, not just this one.
      if (explainErr.isQuotaExceeded) {
        return res.status(429).json({
          error: 'AI explanations are temporarily unavailable — daily quota reached. Try again shortly.',
          code: 'AI_QUOTA_EXCEEDED',
          retry_delay_seconds: explainErr.retryDelaySeconds,
        });
      }
      throw explainErr;
    }

    // Persist even the blocked-marker text (see EXPLANATION_BLOCKED_MARKER in
    // questionGenerator.js) — that's deliberate, not a bug: it makes the
    // cached-explanation check above (line ~452) treat this question as
    // "already tried" so it stops re-asking Gemini the same blocked question
    // on every future page view. A real empty string, by contrast, is never
    // written here — explainAnswer only returns '' on a genuine transient
    // failure, which SHOULD be retried on the next view.
    // explainAnswer reports KEY_MISMATCH when its own working contradicts the
    // recorded answer — flag the question for admin review instead of caching
    // a contradictory explanation or showing a wrong green tick as fact.
    const mm = typeof explanation === 'string' && explanation.match(/^KEY_MISMATCH:\s*(.+)$/s);
    if (mm) {
      try {
        await ensureAuditColumns(db);
        await db.execute('UPDATE questions SET answer_disputed=1, ai_suggested_answer=? WHERE id=?', [mm[1].trim().slice(0, 1000), question.id]);
      } catch (e) { /* ignore */ }
      return res.json({ explanation: DISPUTED_NOTE, cached: false, disputed: true });
    }
    if (explanation) {
      await db.execute('UPDATE questions SET explanation=? WHERE id=?', [explanation, question.id]);
    }
    res.json({ explanation, cached: false, blocked: explanation === EXPLANATION_BLOCKED_MARKER, correct_answers });
  } catch (err) {
    console.error('POST /questions/:id/generate-explanation error:', err.message);
    // 429, not a generic 500 — this is Gemini's rate limit, not our server
    // breaking, and the client (explanationQueue.js) treats these
    // differently: it won't burn retries against a quota that's guaranteed
    // exhausted for the rest of the day, and shows an accurate "try again
    // later" message instead of implying this particular question just
    // can't be explained.
    const geminiErr = parseGeminiError(err);
    const status = geminiErr.isQuotaExceeded ? 429 : 500;
    res.status(status).json({
      error: geminiErr.isQuotaExceeded ? geminiErr.message : 'Failed to generate explanation',
      code: geminiErr.isQuotaExceeded ? 'AI_QUOTA_EXCEEDED' : undefined,
      retry_delay_seconds: geminiErr.retryDelaySeconds || null,
    });
  }
});

// POST /api/questions/backfill-explanations — proactively generates
// explanations for every published question that's missing one, instead of
// waiting for a student to happen to view it first (the old lazy-generate-
// on-reveal approach). Two things this fixes:
//   1. "No matter how simple" coverage — a question nobody's ever opened
//      yet had no explanation until someone did, however trivial it was.
//   2. Offline study — "Save for Offline" (see StudyApp.jsx) snapshots
//      whatever's in the DB at that moment; if an explanation hadn't been
//      generated yet, the offline copy would be missing it, and there's no
//      network to lazily fetch it once actually offline. Pre-populating the
//      DB means every future fetch — live or offline-cached — already has it.
// Processes one bounded batch per call (default 15) rather than the whole
// table at once, so this stays a fast request instead of a long-running one
// that could time out; the caller (admin UI, or the offline-save flow) calls
// this repeatedly until `remaining` hits 0 or `quota_exceeded` comes back.
router.post('/backfill-explanations', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const limit = Math.max(1, Math.min(50, Number(req.body?.limit) || 15));
    const { subject_id, exam_type, ids } = req.body || {};
    // IDs the client already saw fail in THIS run (see QuestionBankPage.jsx
    // runBackfill) — without this, a question with corrupted options never
    // gets its explanation set, so it never leaves the WHERE clause below
    // and would be re-fetched every single round. With no ORDER BY, MySQL
    // returns the same rows in the same order for an unchanged query, so a
    // large-enough cluster of permanently-stuck rows could occupy the LIMIT
    // window forever and starve out genuinely-fixable questions sitting
    // further down the table — not just a confusing message, an actual
    // stuck loop. Excluding known-bad ids each round guarantees the loop
    // always either makes progress or exhausts the fixable pool.
    const excludeIds = Array.isArray(req.body?.exclude_ids) ? req.body.exclude_ids : [];

    // Broaden the SQL fetch beyond a strict empty check to also catch the
    // isBareAnswerLetter placeholder pattern ("A", "Option A", "The answer is
    // A" — see that function's comment above) — SQL can't run that exact JS
    // check, so pull in anything short enough to PLAUSIBLY be one of those
    // (a real explanation is essentially never this short) and filter
    // precisely in JS below. This keeps the two "does this need a real
    // explanation" checks in this file — this one and the single-question
    // route above — actually consistent with each other.
    let where = "q.is_active = TRUE AND (q.explanation IS NULL OR CHAR_LENGTH(TRIM(q.explanation)) <= 20)";
    const params = [];
    if (subject_id) { where += ' AND q.subject_id = ?'; params.push(subject_id); }
    if (exam_type)  { where += ' AND JSON_CONTAINS(q.exam_types, ?)'; params.push(JSON.stringify(exam_type)); }
    if (Array.isArray(ids) && ids.length) {
      where += ` AND q.id IN (${ids.map(() => '?').join(',')})`;
      params.push(...ids);
    }
    if (excludeIds.length) {
      where += ` AND q.id NOT IN (${excludeIds.map(() => '?').join(',')})`;
      params.push(...excludeIds);
    }

    // Overfetch a little beyond `limit` before the precise JS filter below,
    // since the broadened SQL condition above can match some short-but-real
    // explanations that isBareAnswerLetter will correctly rule back out —
    // without this, a batch could come back smaller than `limit` even though
    // plenty of genuinely-missing questions remain.
    const [candidateRows] = await db.execute(
      `SELECT q.id, q.question_text, q.question_type, q.options, q.correct_answers, q.explanation, s.name AS subject_name
       FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE ${where} ORDER BY q.id LIMIT ${limit * 4}`,
      params
    );
    const rows = candidateRows
      .filter(q => !q.explanation || isBareAnswerLetter(q.explanation))
      .slice(0, limit);

    // Precise count of what's actually left, using the same JS filter as the
    // batch fetch above rather than the broader SQL condition alone (which
    // over-counts — it also matches short-but-genuine explanations that
    // isBareAnswerLetter correctly rules back out). Capped at 2000 candidates
    // — this only needs to be "accurate enough for a progress indicator", not
    // exact against an unbounded table. Deliberately does NOT apply the
    // exclude_ids filter — this is the true total still missing an
    // explanation, permanently-stuck ones included, since hiding those from
    // the count would make the problem look solved when it isn't.
    const countRemaining = async () => {
      const [candidates] = await db.execute(
        `SELECT q.explanation FROM questions q WHERE ${where.replace(/ AND q\.id NOT IN \([^)]*\)/, '')} LIMIT 2000`,
        params.slice(0, params.length - excludeIds.length)
      );
      return candidates.filter(q => !q.explanation || isBareAnswerLetter(q.explanation)).length;
    };

    let generated = 0, needsAnswer = 0, badOptions = 0;
    const failedIds = [];
    for (const question of rows) {
      let options, correct_answers;
      try { options = Array.isArray(question.options) ? question.options : JSON.parse(question.options || '[]'); } catch { options = []; }
      correct_answers = parseAnswerList(question.correct_answers);

      if (!correct_answers.length && question.question_type !== 'essay') {
        // Two genuinely different reasons for "no recorded answer", and
        // only one of them is what "Fix Missing Correct Answers" can help
        // with — see the comment on that route for why it explicitly
        // excludes questions with under 2 real options. Telling an admin to
        // run that tool for a bad-options question sends them in a circle.
        if (!hasRealOptionContent(question.options)) badOptions++;
        else needsAnswer++;
        failedIds.push(question.id);
        continue;
      }

      try {
        const explanation = await explainAnswer({
          question_text: question.question_text,
          options, correct_answers,
          subject: question.subject_name,
          question_type: question.question_type,
        });
        await db.execute('UPDATE questions SET explanation=? WHERE id=?', [explanation, question.id]);
        generated++;
      } catch (err) {
        const geminiErr = parseGeminiError(err);
        if (geminiErr.isQuotaExceeded) {
          // Stop the whole batch here — every remaining question in it (and
          // any future call today) will fail the same way. Report what's
          // left so the caller knows to stop looping and try again later.
          const remaining = await countRemaining();
          return res.json({ generated, needs_answer: needsAnswer, bad_options: badOptions, failed_ids: failedIds, remaining, quota_exceeded: true, retry_delay_seconds: geminiErr.retryDelaySeconds || null });
        }
        console.error(`backfill-explanations: failed on question ${question.id}:`, err.message);
        failedIds.push(question.id);
      }
    }

    const remaining = await countRemaining();
    res.json({ generated, needs_answer: needsAnswer, bad_options: badOptions, failed_ids: failedIds, remaining, quota_exceeded: false });
  } catch (err) {
    console.error('POST /questions/backfill-explanations error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/questions/flagged/bad-options — finds already-published live
// questions whose answer options are all bare-letter placeholders (see
// hasRealOptionContent in utils/answerQuality.js). The publish-time guard in
// routes/importBatches.js stops NEW ones from reaching the live table, but
// doesn't touch anything published before that guard existed — this is how
// an admin finds and fixes/deactivates the existing backlog from the
// Question Bank UI, rather than stumbling onto them one at a time the way a
// student would.
// POST /api/questions/recheck-diagrams — clears diagram_checked_at on every
// live question that has one, so services/autoDiagramCropper.js gives them
// all a fresh look on its next tick instead of skipping them as "already
// checked". Exists specifically to recover from a bug where a transient
// Gemini 503 (high demand) during that check got misread as a genuine "not
// found" and marked permanently skipped — a handful of questions can get
// stuck that way whenever the AI has a bad moment. Safe to run any time:
// already-correct crops just get cheaply re-confirmed (a local pixel-
// dimension comparison, no AI call) and re-marked checked; only ones that
// still look wrong get a real recrop attempt.
router.post('/recheck-diagrams', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const [result] = await db.execute(
      `UPDATE questions SET diagram_checked_at = NULL WHERE is_active = TRUE AND diagram_checked_at IS NOT NULL`
    );
    res.json({ message: `${result.affectedRows} question(s) queued for a fresh diagram check on the next auto-cropper tick`, reset: result.affectedRows });
  } catch (err) {
    console.error('POST /questions/recheck-diagrams error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/flagged/bad-options', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT q.id, q.question_text, q.question_type, q.options, q.exam_body, q.tags, s.name AS subject_name
       FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE q.is_active = TRUE AND q.question_type != 'essay'
       LIMIT 5000`
    );
    const flagged = rows.filter(q => !hasRealOptionContent(q.options));
    res.json({ count: flagged.length, questions: flagged });
  } catch (err) {
    console.error('GET /questions/flagged/bad-options error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/questions/backfill-correct-answers â the "AI-Solve Missing
// Answers" tool on the import-review screen only ever touches staged_questions,
// BEFORE publish. There was never an equivalent for questions that made it all
// the way to the live, published questions table with an empty
// correct_answers â which is exactly what makes a question show every
// option as "wrong" no matter which one a student picks (nothing can ever
// match an empty answer list), AND makes generate-explanation correctly
// refuse with 400 (there's genuinely nothing recorded to explain the route
// to). Same loop-until-done design as backfill-explanations above: bounded
// batches, quota-aware, paced, resumable.
//
// solveObjectiveQuestion already produces full worked steps alongside the
// answer it picks â reused directly as the explanation in the same call,
// rather than solving the answer here and then asking explainAnswer to
// explain it separately in a second AI call right after.
router.post('/backfill-correct-answers', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const { subject_id, exam_type, limit: rawLimit, ids } = req.body || {};
    const limit = Math.min(Math.max(parseInt(rawLimit, 10) || 15, 1), 50);

    // Broaden the SQL fetch beyond "correct_answers IS NULL" to also catch a
    // JSON column holding an empty array ('[]') or empty string â both are
    // "nothing recorded" in effect, but neither IS NULL. Only ever considers
    // mcq-type questions with at least 2 options: essay questions have no
    // single correct answer to solve for (see the essay-vs-mcq handling in
    // explainAnswer/backfill-explanations above), and a question with fewer
    // than 2 options genuinely can't be multiple-choice-solved.
    let where = "q.is_active = TRUE AND q.question_type != 'essay' AND JSON_LENGTH(q.options) >= 2 AND (q.correct_answers IS NULL OR JSON_LENGTH(q.correct_answers) = 0)";
    const params = [];
    if (subject_id) { where += ' AND q.subject_id = ?'; params.push(subject_id); }
    if (exam_type)  { where += ' AND JSON_CONTAINS(q.exam_types, ?)'; params.push(JSON.stringify(exam_type)); }
    if (Array.isArray(ids) && ids.length) {
      where += ` AND q.id IN (${ids.map(() => '?').join(',')})`;
      params.push(...ids);
    }
    // Same reasoning as the identical exclude_ids handling in
    // backfill-explanations above: a question Gemini genuinely can't solve
    // (ambiguous, needs a diagram not present, etc.) never gets its
    // correct_answers set, so without this it never leaves this WHERE
    // clause and -- with no ORDER BY -- could occupy the LIMIT window every
    // round, starving out other, easier questions sitting further down the
    // table that were never actually tried.
    const excludeIds = Array.isArray(req.body?.exclude_ids) ? req.body.exclude_ids : [];
    if (excludeIds.length) {
      where += ` AND q.id NOT IN (${excludeIds.map(() => '?').join(',')})`;
      params.push(...excludeIds);
    }

    const [rows] = await db.execute(
      `SELECT q.id, q.question_text, q.question_type, q.options, q.media_url, s.name AS subject_name
       FROM questions q LEFT JOIN subjects s ON q.subject_id = s.id
       WHERE ${where} ORDER BY q.id LIMIT ${limit}`,
      params
    );

    // media_url is a public path like /uploads/diagrams/xxx.jpg, served
    // directly by express.static(uploads) in index.js â that maps 1:1 onto
    // this same server's uploads/ directory on disk, so the file for a given
    // question's diagram is always right here, no separate storage lookup
    // needed. Missing/unreadable files fail soft (undefined) rather than
    // throwing â a broken diagram link shouldn't block a question that's
    // otherwise solvable from its text alone.
    const readDiagramImage = (mediaUrl) => {
      if (!mediaUrl || !mediaUrl.startsWith('/uploads/')) return undefined;
      try {
        const filePath = path.join(__dirname, '..', mediaUrl);
        const buffer = fs.readFileSync(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mediaType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        return { imageBase64: buffer.toString('base64'), mediaType };
      } catch (err) {
        console.error(`backfill-correct-answers: couldn't read diagram at ${mediaUrl}:`, err.message);
        return undefined;
      }
    };

    const countRemaining = async () => {
      // Honest total, permanently-unsolvable ones included — strips the
      // exclude_ids clause the same way backfill-explanations' countRemaining
      // does, so this number reflects everything still needing a correct
      // answer, not just what's left in the not-yet-tried pool.
      const cleanWhere = where.replace(/ AND q\.id NOT IN \([^)]*\)/, '');
      const cleanParams = params.slice(0, params.length - excludeIds.length);
      const [[{ cnt }]] = await db.execute(`SELECT COUNT(*) as cnt FROM questions q WHERE ${cleanWhere}`, cleanParams);
      return cnt;
    };

    let fixed = 0, unsolvable = 0;
    const failedIds = [];
    for (const question of rows) {
      let options;
      try { options = Array.isArray(question.options) ? question.options : JSON.parse(question.options || '[]'); } catch { options = []; }
      if (options.length < 2) { unsolvable++; failedIds.push(question.id); continue; }

      try {
        const diagram = readDiagramImage(question.media_url);
        const result = await solveObjectiveQuestion({
          question_text: question.question_text,
          options,
          subject: question.subject_name,
          imageBase64: diagram?.imageBase64,
          mediaType: diagram?.mediaType,
        });

        const letterIndex = result?.correct_answer_letter
          ? result.correct_answer_letter.toUpperCase().charCodeAt(0) - 65
          : -1;

        if (result?.solvable && letterIndex >= 0 && letterIndex < options.length) {
          const correctAnswerText = options[letterIndex];
          // solution_steps IS a real explanation, not just working notes â
          // save it as one too so this doesn't leave the question needing a
          // second, separate AI call from backfill-explanations right after.
          if (result.solution_steps) {
            await db.execute(
              'UPDATE questions SET correct_answers=?, explanation=? WHERE id=?',
              [JSON.stringify([correctAnswerText]), result.solution_steps, question.id]
            );
          } else {
            await db.execute(
              'UPDATE questions SET correct_answers=? WHERE id=?',
              [JSON.stringify([correctAnswerText]), question.id]
            );
          }
          fixed++;
          // Genuinely unsolvable (ambiguous, needs a diagram not in the text,
          // none of the options matched the model's own working) -- leave it
          // for a human to fix manually rather than guessing.
          unsolvable++;
          failedIds.push(question.id);
        }
      } catch (err) {
        const geminiErr = parseGeminiError(err);
        if (geminiErr.isQuotaExceeded) {
          const remaining = await countRemaining();
          return res.json({ fixed, unsolvable, failed_ids: failedIds, remaining, quota_exceeded: true, retry_delay_seconds: geminiErr.retryDelaySeconds || null });
        }
        console.error(`backfill-correct-answers: failed on question ${question.id}:`, err.message);
        unsolvable++;
        failedIds.push(question.id);
      }
    }

    const remaining = await countRemaining();
    res.json({ fixed, unsolvable, failed_ids: failedIds, remaining, quota_exceeded: false });
  } catch (err) {
    console.error('POST /questions/backfill-correct-answers error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/questions/clean-math-notation — LEGACY, from before the client
// rendered LaTeX at all. Back then $x^2$ showed up as raw ugly syntax to
// students, so this route flattened it to Unicode approximations. That's no
// longer true: MathText.jsx now renders $...$ with real KaTeX, so this route
// (and the cleanMathNotation() it calls) would actively DESTROY good LaTeX —
// stripping the $ delimiters and collapsing fractions/roots to lossy plain
// text — if run today. cleanMathNotation() itself now leaves $...$ spans
// alone (see utils/mathNotation.js), so this route is effectively inert, but
// it's kept superadmin-only and undocumented in the admin UI on purpose.
// Don't wire this into a button without re-reading this comment first.
router.post('/clean-math-notation', authenticate, authorize('superadmin'), async (req, res) => {
  try {
    const db = getDB();
    const { subject_id, exam_body } = req.query;
    let where = 'is_active = TRUE'; const params = [];
    if (subject_id) { where += ' AND subject_id=?'; params.push(subject_id); }
    if (exam_body)  { where += ' AND exam_body=?'; params.push(exam_body); }

    const [rows] = await db.execute(
      `SELECT id, question_text, options, explanation FROM questions WHERE ${where}`,
      params
    );

    let updated = 0, skipped = 0;
    for (const row of rows) {
      const cleanedText = cleanMathNotation(row.question_text);

      // `options` is a native MySQL JSON column, so mysql2 already returns it
      // as a parsed array — NOT a string. Calling JSON.parse() on an array
      // silently fails (array.toString() isn't valid JSON), which is exactly
      // the bug that wiped options to [] before. Never guess here: if it's
      // not already an array and isn't a parseable string, skip the row
      // entirely rather than writing anything back.
      let originalOptions;
      if (Array.isArray(row.options)) {
        originalOptions = row.options;
      } else if (typeof row.options === 'string') {
        try { originalOptions = JSON.parse(row.options || '[]'); }
        catch { skipped++; continue; }
      } else {
        skipped++; continue;
      }

      const cleanedOptions = originalOptions.map(o => typeof o === 'string' ? cleanMathNotation(o) : o);
      const cleanedExplanation = row.explanation ? cleanMathNotation(row.explanation) : row.explanation;

      const textChanged = cleanedText !== row.question_text;
      const optionsChanged = JSON.stringify(cleanedOptions) !== JSON.stringify(originalOptions);
      const explanationChanged = cleanedExplanation !== row.explanation;

      if (textChanged || optionsChanged || explanationChanged) {
        await db.execute(
          'UPDATE questions SET question_text=?, options=?, explanation=? WHERE id=?',
          [cleanedText, JSON.stringify(cleanedOptions), cleanedExplanation, row.id]
        );
        updated++;
      }
    }

    res.json({ message: `Cleaned ${updated} of ${rows.length} question(s) scanned (${skipped} skipped, unparseable)`, scanned: rows.length, updated, skipped });
  } catch (err) {
    console.error('clean-math-notation error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/questions/restore-from-staging — emergency recovery for the
// clean-math-notation data-loss bug above. Any published question that came
// through the batch import pipeline still has its original, untouched
// options/correct_answers sitting in staged_questions (that table was never
// touched by the buggy script). This copies them back for any live question
// whose options are currently empty. Does NOT help questions imported
// through the older, non-staged Import page — those have no backup copy
// anywhere and need to be re-imported from the original source file.
router.post('/restore-from-staging', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT q.id, q.options as live_options, sq.options as staged_options, sq.correct_answers as staged_correct
       FROM questions q
       JOIN staged_questions sq ON sq.published_question_id = q.id
       WHERE q.is_active = TRUE`
    );

    let restored = 0, alreadyFine = 0;
    for (const row of rows) {
      let liveOptions;
      if (Array.isArray(row.live_options)) liveOptions = row.live_options;
      else { try { liveOptions = JSON.parse(row.live_options || '[]'); } catch { liveOptions = []; } }

      if (liveOptions.length > 0) { alreadyFine++; continue; }

      let stagedOptions = Array.isArray(row.staged_options) ? row.staged_options
        : (() => { try { return JSON.parse(row.staged_options || '[]'); } catch { return []; } })();
      let stagedCorrect = Array.isArray(row.staged_correct) ? row.staged_correct
        : (() => { try { return JSON.parse(row.staged_correct || '[]'); } catch { return []; } })();

      if (stagedOptions.length === 0) continue; // staging copy also empty — nothing to restore from

      await db.execute(
        'UPDATE questions SET options=?, correct_answers=? WHERE id=?',
        [JSON.stringify(stagedOptions), JSON.stringify(stagedCorrect), row.id]
      );
      restored++;
    }

    res.json({ message: `Restored ${restored} question(s) from their staging backup`, restored, already_fine: alreadyFine, checked: rows.length });
  } catch (err) {
    console.error('restore-from-staging error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Diagram repair ───────────────────────────────────────────────────────
// For questions already LIVE in the question bank whose media_url points to
// a file that no longer exists (from before a persistent volume was
// attached), a normal re-import doesn't help — duplicate-text detection
// would just skip these as already-existing and never touch their broken
// media_url. This endpoint re-processes the original photos and PATCHES the
// existing rows' media_url directly, matched by question_number (primary)
// or normalized question_text (fallback) within the given exam scope —
// nothing gets inserted as a new row.

const DIAGRAMS_DIR = path.join(__dirname, '..', 'uploads', 'diagrams');

function normaliseText(t) {
  return String(t || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

async function cropDiagram(buffer, box) {
  if (!box || [box.x_min, box.y_min, box.x_max, box.y_max].some(v => typeof v !== 'number')) return null;
  try {
    const img = sharp(buffer);
    const meta = await img.metadata();
    if (!meta.width || !meta.height) return null;
    // 8pt margin, not 3 — see routes/import.js for why. Cropping too tight
    // is unrecoverable; a little extra whitespace around the figure is not.
    const pad = 8;
    const xMin = Math.max(0, box.x_min - pad);
    const yMin = Math.max(0, box.y_min - pad);
    const xMax = Math.min(100, box.x_max + pad);
    const yMax = Math.min(100, box.y_max + pad);
    if (xMax <= xMin || yMax <= yMin) return null;
    const left = Math.round((xMin / 100) * meta.width);
    const top = Math.round((yMin / 100) * meta.height);
    // Clamp so rounding never pushes the extract box past the image bounds.
    const width = Math.min(Math.round(((xMax - xMin) / 100) * meta.width), meta.width - left);
    const height = Math.min(Math.round(((yMax - yMin) / 100) * meta.height), meta.height - top);
    if (width < 20 || height < 20) return null;
    fs.mkdirSync(DIAGRAMS_DIR, { recursive: true });
    const filename = `${uuidv4()}.jpg`;
    await sharp(buffer).extract({ left, top, width, height }).jpeg({ quality: 88 }).toFile(path.join(DIAGRAMS_DIR, filename));
    return `/uploads/diagrams/${filename}`;
  } catch (err) {
    console.error('repair diagram crop failed:', err.message);
    return null;
  }
}

const zipUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 60 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = file.mimetype === 'application/zip' || file.mimetype === 'application/x-zip-compressed'
      || file.originalname.toLowerCase().endsWith('.zip');
    if (ok) cb(null, true); else cb(new Error('Only .zip files are allowed here'));
  },
});

// POST /api/questions/repair-diagrams
router.post('/repair-diagrams', authenticate, authorize('superadmin', 'admin'), (req, res) => {
  zipUpload.single('zip')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    if (!req.file) return res.status(400).json({ error: 'No zip file provided' });

    const { exam_body, year, subject_id } = req.body;
    // Normal mode only touches rows whose media_url is missing/broken —
    // that's what this endpoint was originally built for. `force` also
    // re-crops rows whose image file DOES exist, using the wider 8pt margin
    // above, so admins can fix diagrams that imported fine but came out
    // clipped/too-tight under the old 3pt margin, without duplicating rows.
    const force = req.body.force === 'true' || req.body.force === true;
    if (!exam_body || !year) return res.status(400).json({ error: 'exam_body and year are required, to scope which live questions this can match against' });

    let entries;
    try {
      const zip = new AdmZip(req.file.buffer);
      entries = zip.getEntries().filter(e => {
        if (e.isDirectory) return false;
        const name = e.entryName.toLowerCase();
        if (name.includes('__macosx') || name.split('/').pop().startsWith('.')) return false;
        return /\.(jpe?g|png|webp)$/.test(name);
      });
    } catch {
      return res.status(400).json({ error: "Could not read that zip file — make sure it's a valid .zip archive of photos" });
    }
    if (entries.length === 0) return res.status(400).json({ error: 'No JPG/PNG/WEBP photos found inside that zip' });

    const db = getDB();
    let where = '1=1'; const params = [];
    where += ' AND (exam_body = ? OR JSON_CONTAINS(exam_types, ?))'; params.push(exam_body, JSON.stringify(exam_body));
    where += ' AND JSON_CONTAINS(tags, ?)'; params.push(JSON.stringify(String(year)));
    if (subject_id) { where += ' AND subject_id = ?'; params.push(subject_id); }
    const [liveRows] = await db.execute(
      `SELECT id, question_number, question_text, media_url FROM questions WHERE ${where} AND is_active = TRUE`,
      params
    );
    const byNumber = new Map();
    const byText = new Map();
    for (const r of liveRows) {
      if (r.question_number !== null && r.question_number !== undefined) byNumber.set(r.question_number, r);
      byText.set(normaliseText(r.question_text), r);
    }

    const mimeFor = (name) => name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';

    let repaired = 0, noMatch = 0, noDiagram = 0, alreadyFine = 0, pagesFailed = 0;
    const unmatched = [];

    for (const entry of entries) {
      const filename = entry.entryName.split('/').pop();
      try {
        const buffer = entry.getData();
        const result = await extractQuestionsFromImage({ imageBase64: buffer.toString('base64'), mediaType: mimeFor(filename.toLowerCase()) });
        const pageQuestions = (result.questions || []).filter(q => q.question_text?.trim());

        for (const q of pageQuestions) {
          const cleaned = cleanQuestionFields(q);
          let match = (q.number !== undefined && q.number !== null) ? byNumber.get(q.number) : null;
          if (!match) match = byText.get(normaliseText(cleaned.question_text));

          if (!match) { noMatch++; unmatched.push({ filename, number: q.number ?? null, text: cleaned.question_text.slice(0, 60) }); continue; }
          if (!q.has_diagram) { noDiagram++; continue; }

          // Skip re-cropping if this row's media_url already resolves — UNLESS
          // force is set, in which case we deliberately re-crop it anyway
          // (this is how an already-imported-but-clipped diagram gets fixed).
          if (!force && match.media_url) {
            const existingPath = path.join(__dirname, '..', match.media_url.replace(/^\//, ''));
            if (fs.existsSync(existingPath)) { alreadyFine++; continue; }
          }

          const diagramUrl = await cropDiagram(buffer, q.diagram_box);
          if (!diagramUrl) { noMatch++; continue; }

          await db.execute('UPDATE questions SET media_url=? WHERE id=?', [diagramUrl, match.id]);
          repaired++;
        }
      } catch (photoErr) {
        console.error(`repair-diagrams photo error (${filename}):`, photoErr.message);
        pagesFailed++;
      }
    }

    res.json({
      message: force
        ? `Re-cropped ${repaired} diagram(s) with the wider margin`
        : `Repaired ${repaired} diagram(s)`,
      repaired, already_fine: alreadyFine, no_diagram_needed: noDiagram,
      no_match: noMatch, pages_failed: pagesFailed, force,
      unmatched_sample: unmatched.slice(0, 10),
    });
  });
});

module.exports = router;
