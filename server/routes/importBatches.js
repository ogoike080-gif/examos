// ── Import Pipeline v2: batch-based staging routes ──────────────────────────
//
// This is a NEW, PARALLEL set of endpoints alongside the existing
// /api/import/zip-extract and /api/import/image-extract routes in import.js.
// Nothing in import.js is modified — those routes keep working exactly as
// they do today, and the current Import page keeps using them unchanged.
//
// This file reuses the same proven Pass 1 (read) / Pass 2 (answer matching) /
// Pass 3 (dedupe) logic from zip-extract, but instead of returning ephemeral
// JSON straight to the browser, it writes every result into `staged_questions`
// under an `import_batches` row — so a closed tab doesn't lose the work, and
// nothing reaches the live `questions` table until explicitly published from
// review. It also adds:
//   PASS 4 — real confidence scoring (see services/confidenceScoring.js)
//   PASS 5 — a focused second AI opinion for anything that scores below 75
//
// Mounted in index.js at /api/import/batches (separate from the existing
// /api/import mount) — see the one-line addition needed there.

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const AdmZip = require('adm-zip');
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../models/db');
const { authenticate, authorize } = require('../middleware/auth');
const { extractQuestionsFromImage, reverifyLowConfidenceQuestion, solveObjectiveQuestion, reconstructDiagramSVG, qualityCheckDiagram, parseGeminiError, generateQuestionsWithAI, generateSyllabusQuestions, classifyQuestionTopics } = require('../ai/questionGenerator');
const { computeConfidence } = require('../services/confidenceScoring');
const { hasRealOptionContent } = require('../utils/answerQuality');

const router = express.Router();

const SOURCE_PAPERS_DIR = path.join(__dirname, '..', 'uploads', 'source-papers');
const DIAGRAMS_DIR = path.join(__dirname, '..', 'uploads', 'diagrams');

// Duplicated from import.js deliberately rather than refactored out — see
// Milestone 3 note: extracting shared helpers into their own module touches
// the already-working import.js file, which we're avoiding this milestone.
// Small, stable, pure functions; low risk in staying duplicated for now.
function safeFolderName(str) {
  return String(str || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
}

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
    // A raw extract() straight from a phone photo of a printed page looks
    // exactly like what it is — dull/grayish "paper" background instead of
    // clean white, soft/blurry edges, whatever tilt was in the original
    // shot. None of that is fixable by cropping tighter; it needs actual
    // image cleanup. This is deliberately cheap, deterministic, sharp-only
    // processing (no AI call, no added cost/quota) applied to every single
    // diagram crop by default — the opt-in AI "Reconstruct Diagram" tool
    // (reconstructDiagramSVG, used from the review screen) is still there
    // for cases that need a full vector redraw, but most diagrams just need
    // this to stop looking like a screenshot of a photograph:
    //   - rotate(): reads embedded EXIF orientation so a sideways phone
    //     photo doesn't end up as a sideways diagram
    //   - normalize(): stretches the tonal range so the page's off-white/
    //     gray scan background actually reads as white, and lines that were
    //     faint from bad lighting get real contrast
    //   - trim(): the 8pt safety pad above is deliberately generous — better
    //     to keep a little extra border than risk slicing off part of the
    //     diagram. But that same safety margin is exactly what makes a crop
    //     look like "an excerpt cut out of a bigger page" instead of a
    //     clean, standalone image — extra plain background around the
    //     actual figure is the single biggest visual tell that something
    //     was copied from a photo. trim() shaves off any uniform border down
    //     to the real content, tightening the crop regardless of how much
    //     of that safety padding was actually needed for this particular
    //     diagram. Wrapped in its own try/catch below — a mostly-blank
    //     diagram (a sparse graph on lots of empty grid) can occasionally
    //     make trim's background-detection misfire or over-trim, and losing
    //     the whole diagram because of that is worse than shipping one
    //     that's merely less tightly cropped than ideal.
    //   - sharpen(): counters the soft, slightly-out-of-focus look that
    //     phone-camera JPEG compression leaves on fine diagram lines/labels
    //   - gamma(): lifts shadow detail a touch without blowing out
    //     highlights, so shaded regions in the diagram stay legible
    const basePipeline = () => sharp(buffer)
      .extract({ left, top, width, height })
      .rotate()
      .normalize();

    try {
      // threshold intentionally higher than sharp's default (10) — a
      // phone-photo background is never perfectly flat even after
      // normalizing, and a too-low threshold would stop trimming at the
      // first faint shadow instead of the actual diagram edge.
      await basePipeline()
        .trim({ threshold: 25 })
        .gamma(1.05)
        .sharpen({ sigma: 0.6 })
        .jpeg({ quality: 92, mozjpeg: true })
        .toFile(path.join(DIAGRAMS_DIR, filename));
    } catch (trimErr) {
      console.error('diagram trim failed, falling back to untrimmed crop:', trimErr.message);
      await basePipeline()
        .gamma(1.05)
        .sharpen({ sigma: 0.6 })
        .jpeg({ quality: 92, mozjpeg: true })
        .toFile(path.join(DIAGRAMS_DIR, filename));
    }

    return `/uploads/diagrams/${filename}`;
  } catch (err) {
    console.error('diagram crop failed:', err.message);
    return null;
  }
}

function mimeFor(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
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

// ── POST /api/import/batches/zip ────────────────────────────────────────────
// Create a batch from a zip of page photos, run the full pipeline, and stage
// every resulting question. Synchronous, same as the existing zip-extract —
// a future milestone can move this to a background job if batch sizes grow,
// but the per-page failure isolation below already keeps one bad photo from
// taking down the rest.
router.post('/zip', authenticate, authorize('superadmin', 'admin', 'examiner'), (req, res) => {
  zipUpload.single('zip')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    if (!req.file) return res.status(400).json({ error: 'No zip file provided' });

    const examBody = req.body.exam_body || 'Unknown';
    const year = req.body.year || 'Unknown';
    const subjectId = req.body.subject_id || null;
    const paperType = ['objective', 'theory', 'essay', 'practical', 'combined'].includes(req.body.paper_type)
      ? req.body.paper_type : 'objective';
    const expectedCount = req.body.expected_count ? Number(req.body.expected_count) : null;

    let entries;
    try {
      const zip = new AdmZip(req.file.buffer);
      entries = zip.getEntries().filter(e => {
        if (e.isDirectory) return false;
        const name = e.entryName.toLowerCase();
        if (name.includes('__macosx') || name.split('/').pop().startsWith('.')) return false;
        return /\.(jpe?g|png|webp)$/.test(name);
      });
    } catch (zipErr) {
      return res.status(400).json({ error: 'Could not read that zip file — make sure it\'s a valid .zip archive of photos' });
    }
    if (entries.length === 0) return res.status(400).json({ error: 'No JPG/PNG/WEBP photos found inside that zip' });
    if (entries.length > 60) {
      return res.status(400).json({ error: `That zip has ${entries.length} photos — please split into batches of 60 or fewer` });
    }

    const db = getDB();
    const batchId = uuidv4();
    await db.execute(
      `INSERT INTO import_batches
       (id, exam_body, year, subject_id, paper_type, source_type, original_filename,
        expected_count, pages_total, status, created_by)
       VALUES (?, ?, ?, ?, ?, 'zip', ?, ?, ?, 'processing', ?)`,
      [batchId, examBody, year, subjectId, paperType, req.file.originalname || null,
       expectedCount, entries.length, req.user.id]
    );

    try {
      const [existingRows] = await db.execute('SELECT question_text FROM questions WHERE is_active = TRUE');
      const existingSet = new Set(existingRows.map(r => normaliseText(r.question_text)));

      // ── PASS 1: read every photo ──
      // Archive-first: every photo is saved to source_papers and gets a
      // batch_pages row BEFORE extraction is attempted, regardless of whether
      // extraction succeeds. This is what makes single-page retry possible —
      // a failed page's photo is always on disk to retry against, without
      // needing the original zip again.
      const rawQuestions = [];
      const rawAnswers = [];
      let pagesProcessed = 0, pagesFailed = 0;
      const photoImageUrls = {};
      const photoBuffers = {}; // kept in memory for Pass 5 re-verification below
      // Once Gemini's free-tier quota is confirmed exhausted on one page,
      // every remaining page in this same zip is guaranteed to fail the
      // same way — retrying each one individually just burns time and fills
      // "Pages Needing Attention" with N copies of the same raw error. Skip
      // straight to marking them failed with one clear message instead; the
      // admin can use Retry Page on each once the quota resets.
      let quotaExhausted = false;
      let quotaMessage = null;

      // Gemini's free tier caps requests PER MINUTE, separately from its much
      // larger per-day cap. One vision call per photo back-to-back through a
      // multi-page batch blows through the per-minute cap in seconds, well
      // before the day's quota is anywhere near used up — which is exactly
      // what a short (~30-40s) retryDelay on the resulting error means: it's
      // the per-minute limiter cooling down, not the day's quota being spent.
      // Pacing calls stays under that cap so a whole batch can run without
      // needing to lean on the short-circuit above at all.
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const GEMINI_PAGE_DELAY_MS = 20000;
      let pageIndex = 0;

      for (const entry of entries) {
        if (pageIndex > 0) await sleep(GEMINI_PAGE_DELAY_MS); // pace Gemini calls, see note above
        pageIndex++;

        const filename = entry.entryName.split('/').pop();
        const buffer = entry.getData();
        photoBuffers[filename] = buffer;

        let sourcePaperId = null;
        try {
          const safeBody = safeFolderName(examBody);
          const safeYear = safeFolderName(year);
          const dir = path.join(SOURCE_PAPERS_DIR, safeBody, safeYear);
          fs.mkdirSync(dir, { recursive: true });
          const ext = path.extname(filename) || '.jpg';
          const storedName = `${uuidv4()}${ext}`;
          fs.writeFileSync(path.join(dir, storedName), buffer);
          sourcePaperId = uuidv4();
          photoImageUrls[filename] = { url: `/uploads/source-papers/${safeBody}/${safeYear}/${storedName}`, id: sourcePaperId };
          await db.execute(
            `INSERT INTO source_papers (id, exam_body, year, subject_id, file_path, original_filename, uploaded_by)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [sourcePaperId, examBody, year, subjectId, `${safeBody}/${safeYear}/${storedName}`, filename, req.user.id]
          );
        } catch (archiveErr) {
          console.error('batch source-paper archive error:', archiveErr.message);
        }

        try {
          if (quotaExhausted) {
            // Don't even attempt the call — same account, same exhausted
            // quota, guaranteed same failure. Archive the photo (already
            // done above) and move on so this doesn't take forever.
            throw Object.assign(new Error(quotaMessage), { isQuotaExceeded: true });
          }

          const result = await extractQuestionsFromImage({
            imageBase64: buffer.toString('base64'),
            mediaType: mimeFor(filename.toLowerCase()),
          });

          const pageQuestions = (result.questions || []).filter(q => q.question_text?.trim());
          for (const q of pageQuestions) {
            let diagramUrl = null;
            if (q.has_diagram) diagramUrl = await cropDiagram(buffer, q.diagram_box);
            rawQuestions.push({ ...q, source_photo: filename, diagram_url: diagramUrl, diagram_crop_failed: !!q.has_diagram && !diagramUrl });
          }
          const pageAnswers = (result.answers || []).filter(a => a.number !== undefined && a.number !== null);
          pageAnswers.forEach(a => rawAnswers.push({ ...a, source_photo: filename }));

          await db.execute(
            `INSERT INTO batch_pages (id, import_batch_id, filename, source_paper_id, status, questions_extracted)
             VALUES (?, ?, ?, ?, 'success', ?)`,
            [uuidv4(), batchId, filename, sourcePaperId, pageQuestions.length]
          );
          pagesProcessed++;
        } catch (photoErr) {
          console.error(`batch zip photo error (${filename}):`, photoErr.message);
          if (photoErr.isQuotaExceeded && !quotaExhausted) {
            quotaExhausted = true;
            quotaMessage = photoErr.message;
          }
          await db.execute(
            `INSERT INTO batch_pages (id, import_batch_id, filename, source_paper_id, status, error_message)
             VALUES (?, ?, ?, ?, 'failed', ?)`,
            [uuidv4(), batchId, filename, sourcePaperId, photoErr.message]
          );
          pagesFailed++;
        }
      }

      // ── PASS 2: match answers to questions by number, detecting conflicts ──
      const objectivePool = new Map();
      const theoryPool = new Map();
      const unnumbered = [];

      rawQuestions.forEach(q => {
        const ownPageAnswer = (q.correct_answer_letter && Array.isArray(q.options))
          ? q.options[q.correct_answer_letter.charCodeAt(0) - 65] : null;
        const merged = {
          question_text: q.question_text,
          question_type: q.question_type === 'essay' ? 'essay' : 'mcq',
          options: Array.isArray(q.options) ? q.options : [],
          correct_answers: ownPageAnswer ? [ownPageAnswer].filter(Boolean) : [],
          explanation: q.explanation || '',
          confidence: q.confidence || 'medium',
          source_photo: q.source_photo,
          source_number: q.number ?? null,
          // Was: falls back to the ENTIRE raw source page photo when
          // cropDiagram() fails — meaning a student could end up seeing the
          // whole scanned exam page: unrelated questions, other students'
          // handwritten marks, everything, dumped in as "the diagram" for
          // one specific question. That's worse than showing nothing.
          // diagram_crop_failed already exists specifically to flag this
          // case for the "Repair Broken Diagrams" admin tool — showing null
          // here (no image) is what actually leans on that flag correctly,
          // instead of quietly papering over the failure with an
          // inappropriate fallback image.
          media_url: q.has_diagram ? (q.diagram_url || null) : null,
          diagram_crop_failed: !!q.diagram_crop_failed,
          answer_from_key_page: false,
          answer_confirmed_twice: false,
          answer_conflict: false,
          // Every answer this question was ever assigned, with where it came
          // from — not just the winning one. This is what lets the review
          // screen actually show a conflict ("own page said B, p.9 key said
          // C") instead of just flagging that one exists.
          answer_candidates: ownPageAnswer
            ? [{ source: 'own_page', source_photo: q.source_photo, answer: ownPageAnswer }]
            : [],
        };
        const pool = merged.question_type === 'essay' ? theoryPool : objectivePool;
        if (q.number !== undefined && q.number !== null && !pool.has(q.number)) {
          pool.set(q.number, merged);
        } else {
          unnumbered.push(merged);
        }
      });

      let answersMatched = 0;
      const unmatchedAnswers = [];
      for (const a of rawAnswers) {
        const target = objectivePool.get(a.number) || theoryPool.get(a.number);
        if (!target) { unmatchedAnswers.push(a); continue; }

        const candidateAnswer = (a.correct_answer_letter && target.options.length)
          ? target.options[a.correct_answer_letter.charCodeAt(0) - 65]
          : null;

        if (candidateAnswer) {
          target.answer_candidates.push({ source: 'answer_key_page', source_photo: a.source_photo, answer: candidateAnswer });
        }

        if (!target.explanation && !target.correct_answers.length) {
          if (a.solution_text) target.explanation = a.solution_text;
          if (candidateAnswer) target.correct_answers = [candidateAnswer];
          target.answer_from_key_page = true;
          answersMatched++;
        } else if (candidateAnswer) {
          // Question already had an answer (own page or an earlier key entry) —
          // this is a SECOND independent source. Agreement strengthens
          // confidence; disagreement must be flagged, never silently averaged.
          if (target.correct_answers.length && candidateAnswer === target.correct_answers[0]) {
            target.answer_confirmed_twice = true;
          } else if (target.correct_answers.length && candidateAnswer !== target.correct_answers[0]) {
            target.answer_conflict = true;
          }
          unmatchedAnswers.push(a);
        } else {
          unmatchedAnswers.push(a);
        }
      }

      const merged = [
        ...[...objectivePool.values()].sort((a, b) => (a.source_number ?? 0) - (b.source_number ?? 0)),
        ...[...theoryPool.values()].sort((a, b) => (a.source_number ?? 0) - (b.source_number ?? 0)),
        ...unnumbered,
      ];

      const objNumbers = [...objectivePool.keys()].sort((a, b) => a - b);
      const numberGaps = [];
      if (objNumbers.length > 1) {
        for (let n = objNumbers[0]; n < objNumbers[objNumbers.length - 1]; n++) {
          if (!objectivePool.has(n)) numberGaps.push(n);
        }
        if (objNumbers[0] > 1) for (let n = 1; n < objNumbers[0]; n++) numberGaps.unshift(n);
      }

      // ── PASS 3: dedupe ──
      const kept = [];
      const seenThisBatch = new Set();
      let duplicatesSkipped = 0;
      for (const q of merged) {
        const norm = normaliseText(q.question_text);
        if (existingSet.has(norm) || seenThisBatch.has(norm)) { duplicatesSkipped++; continue; }
        seenThisBatch.add(norm);
        kept.push(q);
      }

      // ── PASS 4: confidence scoring ──
      for (const q of kept) {
        const { score, band, reasons } = computeConfidence(
          { confidence: q.confidence, question_number: q.source_number, question_type: q.question_type,
            options: q.options, correct_answers: q.correct_answers },
          { diagramCropFailed: q.diagram_crop_failed, answerFromSeparateKeyPage: q.answer_from_key_page,
            answerConfirmedByTwoSources: q.answer_confirmed_twice, answerConflict: q.answer_conflict }
        );
        q._confidenceScore = score;
        q._reviewStatus = band;
        q._reviewNotes = reasons.join('; ') || null;
      }

      // ── PASS 5: re-verify anything that scored below 75 ──
      let reverifiedCount = 0;
      for (const q of kept) {
        if (q._confidenceScore >= 75) continue;
        const buffer = photoBuffers[q.source_photo];
        if (!buffer) continue; // shouldn't happen, but never block on it
        try {
          const ext = path.extname(q.source_photo).toLowerCase();
          const mediaType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          const verdict = await reverifyLowConfidenceQuestion({
            imageBase64: buffer.toString('base64'),
            mediaType,
            draftQuestion: {
              question_number: q.source_number,
              question_text: q.question_text,
              options: q.options,
              correct_answer_letter: q.correct_answers[0]
                ? String.fromCharCode(65 + q.options.indexOf(q.correct_answers[0]))
                : null,
            },
          });
          reverifiedCount++;
          if (verdict.changed_from_draft && verdict.found_on_page !== false) {
            if (verdict.question_text) q.question_text = verdict.question_text;
            if (Array.isArray(verdict.options) && verdict.options.length) q.options = verdict.options;
            if (verdict.correct_answer_letter && q.options.length) {
              const idx = verdict.correct_answer_letter.charCodeAt(0) - 65;
              if (q.options[idx]) q.correct_answers = [q.options[idx]];
            }
            q._reviewNotes = (q._reviewNotes ? q._reviewNotes + '; ' : '') + 'corrected by Pass 5 re-verification';
            // A confirmed correction from a focused second look earns a bump,
            // but stays capped just under auto-verify — a human still glances
            // at anything that needed correcting once, per section 29.
            q._confidenceScore = Math.min(89, q._confidenceScore + 15);
            q._reviewStatus = 'needs_review';
          } else if (verdict.found_on_page === false) {
            q._reviewNotes = (q._reviewNotes ? q._reviewNotes + '; ' : '') + 'Pass 5 could not locate this question on the page — verify manually';
          } else if (!verdict.changed_from_draft && verdict.found_on_page !== false) {
            // Confirmed as-is by a second look — modest bump, still reviewed.
            q._confidenceScore = Math.min(89, q._confidenceScore + 8);
            q._reviewNotes = (q._reviewNotes ? q._reviewNotes + '; ' : '') + 'confirmed unchanged by Pass 5';
          }
        } catch (reverifyErr) {
          console.error('Pass 5 error for', q.source_photo, q.source_number, reverifyErr.message);
        }
      }

      // ── Write staged rows ──
      let verifiedCount = 0, needsReviewCount = 0, conflictCount = 0;
      for (const q of kept) {
        const status = q.answer_conflict ? 'answer_conflict' : q._reviewStatus;
        if (status === 'verified') verifiedCount++;
        else if (status === 'answer_conflict') conflictCount++;
        else needsReviewCount++;

        await db.execute(
          `INSERT INTO staged_questions
           (id, import_batch_id, subject_id, exam_body, year, paper_type, question_number,
            question_text, question_type, options, correct_answers, explanation,
            media_url, source_photo, confidence_score, confidence_label, review_status, review_notes,
            answer_candidates)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            uuidv4(), batchId, subjectId, examBody, year,
            q.question_type === 'essay' ? 'theory' : paperType,
            q.source_number ?? null,
            q.question_text, q.question_type,
            JSON.stringify(q.options), JSON.stringify(q.correct_answers),
            q.explanation || null, q.media_url, q.source_photo,
            q._confidenceScore, q.confidence, status, q._reviewNotes,
            JSON.stringify(q.answer_candidates || []),
          ]
        );
      }

      const qualityScore = kept.length
        ? Math.round((verifiedCount + needsReviewCount * 0.5) / kept.length * 100)
        : 0;

      await db.execute(
        `UPDATE import_batches SET
         pages_processed=?, pages_failed=?, extracted_count=?, verified_count=?,
         needs_review_count=?, duplicate_count=?, missing_count=?, answer_conflict_count=?,
         number_gaps=?, quality_score=?, status='review'
         WHERE id=?`,
        [pagesProcessed, pagesFailed, kept.length, verifiedCount, needsReviewCount,
         duplicatesSkipped, numberGaps.length, conflictCount,
         JSON.stringify(numberGaps), qualityScore, batchId]
      );

      res.json({
        batch_id: batchId,
        extracted: kept.length,
        verified: verifiedCount,
        needs_review: needsReviewCount,
        answer_conflicts: conflictCount,
        duplicates_skipped: duplicatesSkipped,
        number_gaps: numberGaps,
        reverified: reverifiedCount,
        quality_score: qualityScore,
        pages_processed: pagesProcessed,
        pages_failed: pagesFailed,
      });
    } catch (pipelineErr) {
      console.error('batch pipeline error:', pipelineErr.message);
      await db.execute(`UPDATE import_batches SET status='cancelled' WHERE id=?`, [batchId]).catch(() => {});
      res.status(500).json({ error: 'Import pipeline failed: ' + pipelineErr.message, batch_id: batchId });
    }
  });
});

// Recomputes an import batch's cached status counts + quality score directly
// from staged_questions, and persists them. Several actions on the review
// screen (Quick Verify, Save & Verify, Reject, resolving an answer conflict)
// change a staged row's review_status but were previously never reflected
// back onto import_batches — so batch.verified_count silently drifted from
// the real number of verified rows (e.g. showing 17 when 34 were actually
// verified). Call this after any write that can change review_status, and
// also opportunistically on read so already-drifted batches self-heal.
async function recomputeBatchCounts(db, batchId) {
  const [rows] = await db.execute(
    `SELECT review_status, COUNT(*) as cnt FROM staged_questions WHERE import_batch_id=? GROUP BY review_status`,
    [batchId]
  );
  const counts = { verified: 0, needs_review: 0, answer_conflict: 0, duplicate: 0, missing: 0, rejected: 0 };
  let total = 0;
  rows.forEach(r => { counts[r.review_status] = r.cnt; total += r.cnt; });

  // Quality score mirrors the same formula used right after import: fully
  // verified rows count in full, rows still needing review count at half
  // weight, everything else (rejected/duplicate/missing) doesn't count.
  const qualityScore = total
    ? Math.round((counts.verified + counts.needs_review * 0.5) / total * 100)
    : 0;

  await db.execute(
    `UPDATE import_batches SET
     extracted_count=?, verified_count=?, needs_review_count=?,
     answer_conflict_count=?, duplicate_count=?, missing_count=?, quality_score=?
     WHERE id=?`,
    [total, counts.verified, counts.needs_review, counts.answer_conflict,
     counts.duplicate, counts.missing, qualityScore, batchId]
  );
  return counts;
}

// GET /api/import/batches — list recent batches
// GET /api/import/batches — list, newest first by default.
//
// Used to just be `ORDER BY created_at DESC LIMIT 100` with no way to see
// anything older than the 100 most recent batches, or to narrow down to one
// exam body/year/status out of however many are mixed together — which is
// exactly the problem once a school has been importing for a while and the
// list is mostly old, already-published batches burying the ones that still
// need review. Now supports optional exam_body/year/status filters and real
// pagination (page/limit), and reports total so the client can show
// "Page 1 of 6" and a Next button instead of just cutting off at 100.
router.get('/', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();

    const { exam_body, year, status } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];
    if (exam_body) { where.push('ib.exam_body = ?'); params.push(exam_body); }
    if (year)      { where.push('ib.year = ?');      params.push(year); }
    if (status)    { where.push('ib.status = ?');    params.push(status); }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [[{ total }]] = await db.execute(
      `SELECT COUNT(*) as total FROM import_batches ib ${whereClause}`,
      params
    );

    const [rows] = await db.execute(
      `SELECT ib.*, s.name as subject_name, u.full_name as created_by_name
       FROM import_batches ib
       LEFT JOIN subjects s ON ib.subject_id = s.id
       LEFT JOIN users u ON ib.created_by = u.id
       ${whereClause}
       ORDER BY ib.created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ batches: rows, total, page, limit, total_pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/import/batches/:id — one batch's summary
router.get('/:id', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT ib.*, s.name as subject_name FROM import_batches ib
       LEFT JOIN subjects s ON ib.subject_id = s.id WHERE ib.id=?`, [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Batch not found' });

    // Self-heal: if this batch's cached counts have drifted from the actual
    // staged_questions rows (e.g. from reviews done before this fix), bring
    // them back in sync before returning, so the Publish button and status
    // tabs always reflect what's really staged.
    let batch = rows[0];
    if (batch.status !== 'published') {
      await recomputeBatchCounts(db, req.params.id);
      const [refreshed] = await db.execute(
        `SELECT ib.*, s.name as subject_name FROM import_batches ib
         LEFT JOIN subjects s ON ib.subject_id = s.id WHERE ib.id=?`, [req.params.id]
      );
      batch = refreshed[0] || batch;
    }
    res.json({ batch });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/import/batches/:id/generate-more — fills a batch out to its
// expected_count using freshly AI-GENERATED questions (not extracted from
// any page image — there's nothing left to extract from once the source
// photos are exhausted). Exists for the common case where the scanned paper
// itself was incomplete (missing pages, a torn/illegible page that had to be
// skipped) but the admin still wants a full set for that subject/year.
//
// Generated rows go through the exact same staging + review pipeline as
// extracted ones — nothing here skips human review before publish — but are
// tagged in review_notes so a reviewer knows a given question wasn't in the
// original paper, in case that matters for their records.
router.post('/:id/generate-more', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT ib.*, s.name as subject_name FROM import_batches ib
       LEFT JOIN subjects s ON ib.subject_id = s.id WHERE ib.id=?`, [req.params.id]
    );
    const batch = rows[0];
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.subject_name) return res.status(400).json({ error: 'This batch has no subject set — set one (Edit) before generating questions' });

    // How many to add: explicit count in the request wins; otherwise fill
    // the gap to expected_count. If neither is available there's nothing to
    // compute a target from.
    let count = req.body.count ? Number(req.body.count) : null;
    if (!count) {
      if (!batch.expected_count) {
        return res.status(400).json({ error: 'No count given and this batch has no expected_count set — specify how many questions to generate' });
      }
      count = batch.expected_count - batch.extracted_count;
      if (count <= 0) return res.status(400).json({ error: 'This batch already has at least as many questions as expected_count — nothing to add' });
    }
    if (count > 30) return res.status(400).json({ error: 'Generate at most 30 at a time' });

    const [[{ maxNum }]] = await db.execute(
      `SELECT MAX(question_number) as maxNum FROM staged_questions WHERE import_batch_id=?`,
      [req.params.id]
    );
    let nextNumber = (maxNum || 0) + 1;

    // Syllabus topics for this exact exam body + subject (same chain the
    // topic picker and AI-Assign Topics use). Generation is restricted to
    // these, so AI-written filler stays inside the exam body's syllabus.
    const [topicRows] = await db.execute(
      `SELECT st.id, st.name
       FROM syllabus_topics st
       JOIN syllabus_subjects ss ON st.syllabus_subject_id = ss.id
       JOIN examinations e ON ss.examination_id = e.id
       JOIN exam_bodies eb ON e.exam_body_id = eb.id
       WHERE eb.code = ? AND ss.linked_subject_id = ? AND st.is_active = TRUE
       ORDER BY st.display_order, st.name`,
      [batch.exam_body, batch.subject_id]
    ).catch(() => [[]]);
    const topicIdByName = new Map(topicRows.map(t => [t.name.trim().toLowerCase().replace(/\s+/g, ' '), t.id]));

    const gen = await generateSyllabusQuestions({
      subject: batch.subject_name,
      examBody: batch.exam_body,
      year: batch.year,
      count,
      topics: topicRows.map(t => t.name),
    });
    const generated = gen.questions;
    if (!generated.length) {
      return res.status(422).json({
        error: `The AI could not produce questions that passed the accuracy check this time (${gen.droppedUnverified} failed verification, ${gen.droppedInvalid} were malformed). Try again in a moment.`,
      });
    }

    let inserted = 0;
    for (const q of generated) {
      const topicId = q.topic ? (topicIdByName.get(String(q.topic).trim().toLowerCase().replace(/\s+/g, ' ')) || null) : null;
      await db.execute(
        `INSERT INTO staged_questions
         (id, import_batch_id, subject_id, topic_id, exam_body, year, paper_type, question_number,
          question_text, question_type, options, correct_answers, explanation,
          media_url, source_photo, confidence_score, confidence_label, review_status, review_notes,
          answer_candidates)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), req.params.id, batch.subject_id, topicId, batch.exam_body, batch.year,
          batch.paper_type, nextNumber++,
          q.question_text, 'mcq',
          JSON.stringify(q.options || []), JSON.stringify(q.correct_answers || []),
          q.explanation || null,
          85, 'medium',
          'needs_review', // AI-generated still gets a human look before publish
          `AI-generated to fill a gap (scan failed or missing) — syllabus topic: ${q.topic || 'n/a'}; answer independently verified by a second AI pass. Not from the original scanned paper.${gen.usedFallbackTopics ? ' Built-in English topic list used (no syllabus topics entered for this exam body yet).' : ''}`,
          JSON.stringify([]),
        ]
      );
      inserted++;
    }

    await recomputeBatchCounts(db, req.params.id);
    res.json({ message: `Generated ${inserted} verified question(s)${gen.droppedUnverified ? ` (${gen.droppedUnverified} discarded for failing the accuracy check)` : ''} — sitting in Needs Review like any other staged question`, inserted, discarded: gen.droppedUnverified });
  } catch (err) {
    const geminiErr = parseGeminiError(err);
    if (geminiErr.isQuotaExceeded) {
      // Same shape as every other AI-calling route in this app — a raw
      // Gemini quota/outage error is a temporary, retry-able condition, not
      // a real 500. Letting the raw {"error":{"code":503,...}} JSON blob
      // leak through as err.message (what this used to do) is genuinely
      // confusing on the client — it reads like a broken feature, not
      // "try again in a moment".
      return res.status(503).json({
        error: 'AI is temporarily unavailable (high demand) — try again in a moment.',
        code: 'AI_QUOTA_EXCEEDED',
        retry_delay_seconds: geminiErr.retryDelaySeconds,
      });
    }
    console.error('POST /import/batches/:id/generate-more error:', geminiErr.message || err.message);
    res.status(500).json({ error: geminiErr.message || err.message });
  }
});

// GET /api/import/batches/:id/staged — review-screen data, optionally filtered by status
router.get('/:id/staged', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const { status } = req.query;
    let where = 'sq.import_batch_id=?';
    const params = [req.params.id];
    if (status) { where += ' AND sq.review_status=?'; params.push(status); }
    // Bridge through batch_pages (exact 1:1 link created during upload/retry)
    // rather than matching on filename directly — CamScanner-style generic
    // filenames ("CamScanner 2026-08-14...") can repeat across unrelated
    // uploads, so a filename-only join could attach the wrong source image.
    const [rows] = await db.execute(
      `SELECT sq.*, sp.file_path as source_file_path
       FROM staged_questions sq
       LEFT JOIN batch_pages bp
         ON bp.import_batch_id = sq.import_batch_id AND bp.filename = sq.source_photo
       LEFT JOIN source_papers sp ON sp.id = bp.source_paper_id
       WHERE ${where}
       ORDER BY sq.paper_type, sq.question_number IS NULL, sq.question_number`,
      params
    );
    const staged = rows.map(r => ({
      ...r,
      source_page_url: r.source_file_path ? `/uploads/source-papers/${r.source_file_path}` : null,
    }));
    res.json({ staged });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/import/batches/:id/staged/:stagedId — admin correction during review
router.put('/:id/staged/:stagedId', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const { question_text, options, correct_answers, explanation, question_number, review_status, topic_id } = req.body;
    const allowedStatus = ['verified', 'needs_review', 'answer_conflict', 'duplicate', 'missing', 'rejected'];

    // diagram_svg needs three-way handling: field absent (don't touch),
    // field is a real SVG string (accept the reconstruction), or field is
    // explicitly null (discard — go back to the original photo). COALESCE
    // can't distinguish "not provided" from "explicitly clear it", so this
    // is built as a conditional SET clause instead.
    const touchesDiagramSvg = Object.prototype.hasOwnProperty.call(req.body, 'diagram_svg');
    const setClauses = [
      'question_text=COALESCE(?,question_text)', 'options=COALESCE(?,options)',
      'correct_answers=COALESCE(?,correct_answers)', 'explanation=COALESCE(?,explanation)',
      'question_number=COALESCE(?,question_number)', 'topic_id=?', 'review_status=?',
      'reviewed_by=?', 'reviewed_at=NOW()',
    ];
    const params = [
      question_text || null,
      options ? JSON.stringify(options) : null,
      correct_answers ? JSON.stringify(correct_answers) : null,
      explanation || null,
      question_number ?? null,
      topic_id || null,
      allowedStatus.includes(review_status) ? review_status : 'needs_review',
      req.user.id,
    ];
    if (touchesDiagramSvg) {
      setClauses.push('diagram_svg=?');
      params.push(req.body.diagram_svg || null);
    }
    params.push(req.params.stagedId, req.params.id);

    await db.execute(
      `UPDATE staged_questions SET ${setClauses.join(', ')} WHERE id=? AND import_batch_id=?`,
      params
    );
    // Keep the batch's cached counts (shown on the review header, status
    // tabs, and the Publish button) in sync with this status change instead
    // of letting them go stale until the batch is next reloaded.
    await recomputeBatchCounts(db, req.params.id);
    res.json({ message: 'Staged question updated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/import/batches/:id/staged/:stagedId/quick-verify — the review
// screen's "Quick Verify" button. Previously this just flipped review_status
// to 'verified' as-is — which meant a question with no recorded correct
// answer (like the "Notes: no correct answer set" case) could be marked
// verified and then published with nothing to score against. Now, if the
// row is an MCQ still missing an answer, this has the AI solve it first
// (same solver used by bulk "AI-Solve Missing Answers"), records the result
// as AI-derived in review_notes so it's clear where the answer came from,
// and only then marks it verified — all in the one click, no separate step.
router.post('/:id/staged/:stagedId/quick-verify', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT id, question_text, options, correct_answers, question_type, review_notes
       FROM staged_questions WHERE id=? AND import_batch_id=?`,
      [req.params.stagedId, req.params.id]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Staged question not found' });

    let options;
    try { options = Array.isArray(row.options) ? row.options : JSON.parse(row.options || '[]'); } catch { options = []; }
    let correctAnswers;
    try { correctAnswers = Array.isArray(row.correct_answers) ? row.correct_answers : JSON.parse(row.correct_answers || '[]'); } catch { correctAnswers = []; }

    // Catch placeholder-only options ("A"/"B"/"C"/"D" instead of real answer
    // text — see utils/answerQuality.js) HERE, not just at publish time.
    // Before this check existed, Quick Verify would happily mark a row like
    // this "verified" with no complaint, and the ONLY place it ever got
    // caught was the publish-time guard silently bouncing it back to
    // needs_review — which from the reviewer's side just looks like
    // "I verified and published this, and it reverted to review for no
    // reason", repeatably, with no clue why. Refusing it here instead means
    // the real problem (the option text itself) surfaces immediately, at
    // the exact row where it needs fixing.
    if (row.question_type !== 'essay' && !hasRealOptionContent(options)) {
      return res.status(400).json({
        error: 'This question\'s options are just placeholder letters ("A"/"B"/"C"/"D"), not real answer text — fix the option text below before verifying. This is also why publishing a batch containing rows like this sends them back to review instead of actually publishing them.',
        code: 'PLACEHOLDER_OPTIONS',
      });
    }

    let autoSolved = false;
    if (!correctAnswers.length && row.question_type === 'mcq' && options.length) {
      const [batchRows] = await db.execute('SELECT subject_id FROM import_batches WHERE id=?', [req.params.id]);
      let subjectName = null;
      if (batchRows[0]?.subject_id) {
        const [s] = await db.execute('SELECT name FROM subjects WHERE id=?', [batchRows[0].subject_id]);
        subjectName = s[0]?.name || null;
      }

      const result = await solveObjectiveQuestion({ question_text: row.question_text, options, subject: subjectName });
      if (result.solvable && result.correct_answer_letter && options[result.correct_answer_letter.charCodeAt(0) - 65]) {
        correctAnswers = [options[result.correct_answer_letter.charCodeAt(0) - 65]];
        autoSolved = true;
        const note = `AI-derived answer (${result.confidence || 'unknown'} confidence) — computed at Quick Verify, not from an official answer key.`;
        await db.execute(
          `UPDATE staged_questions SET correct_answers=?, explanation=COALESCE(NULLIF(explanation,''), ?),
           review_notes = CONCAT(COALESCE(review_notes, ''), IF(review_notes IS NULL OR review_notes = '', '', '; '), ?)
           WHERE id=?`,
          [JSON.stringify(correctAnswers), result.solution_steps || null, note, row.id]
        );
      }
    }

    // Whether or not there was anything to solve, Quick Verify always ends
    // with the row marked verified — matching its previous one-click
    // behaviour for rows that already had an answer.
    await db.execute(
      `UPDATE staged_questions SET review_status='verified', reviewed_by=?, reviewed_at=NOW() WHERE id=? AND import_batch_id=?`,
      [req.user.id, req.params.stagedId, req.params.id]
    );
    await recomputeBatchCounts(db, req.params.id);

    res.json({
      message: autoSolved ? 'Answer AI-solved and marked verified' : 'Marked verified',
      auto_solved: autoSolved,
      correct_answers: correctAnswers,
    });
  } catch (err) {
    console.error('quick-verify error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /:id/staged/:stagedId/reconstruct-diagram — generates a candidate SVG
// reconstruction of the question's diagram photo, WITHOUT saving anything.
// The admin reviews the result (svg + elements_description + confidence)
// against the original photo client-side, then either accepts it (via the
// PUT route above with diagram_svg set) or discards it (does nothing / sets
// diagram_svg: null). Nothing here ever auto-commits a reconstruction.
router.post('/:id/staged/:stagedId/reconstruct-diagram', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      'SELECT question_text, media_url FROM staged_questions WHERE id=? AND import_batch_id=?',
      [req.params.stagedId, req.params.id]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Staged question not found' });
    if (!row.media_url) return res.status(400).json({ error: 'This question has no diagram photo to reconstruct from' });

    const filePath = path.join(__dirname, '..', row.media_url.replace(/^\//, ''));
    if (!fs.existsSync(filePath)) {
      return res.status(400).json({ error: 'The diagram photo file is missing from disk — cannot reconstruct. Try re-importing this page.' });
    }
    const buffer = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mediaType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';

    const result = await reconstructDiagramSVG({
      imageBase64: buffer.toString('base64'),
      mediaType,
      questionText: row.question_text,
    });

    if (!result.svg) {
      return res.status(502).json({ error: result.error || 'Could not generate a diagram reconstruction', elements_description: result.elements_description });
    }
    res.json({
      svg: result.svg,
      elements_description: result.elements_description,
      confidence: result.confidence,
      uncertain_elements: result.uncertain_elements || [],
      original_photo_url: row.media_url,
    });
  } catch (err) {
    console.error('reconstruct-diagram error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /:id/staged/:stagedId/quality-check — spec section 11's checklist.
// Programmatic checks (question text/options completeness, numbering source)
// always run for free. The AI vision pass (crop edges, neighboring text,
// handwriting, watermarks, diagram-matches-question) only runs when the
// question has a source photo, and is opt-in per question via this route —
// not automatic for every import.
router.post('/:id/staged/:stagedId/quality-check', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      'SELECT question_text, options, question_type, media_url, diagram_svg FROM staged_questions WHERE id=? AND import_batch_id=?',
      [req.params.stagedId, req.params.id]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Staged question not found' });

    let options;
    try { options = Array.isArray(row.options) ? row.options : JSON.parse(row.options || '[]'); } catch { options = []; }

    // ── Free, programmatic checks — no AI call needed ──
    const checks = [];
    checks.push({
      id: 'text_complete', label: 'Question text is complete',
      status: row.question_text && row.question_text.trim().length >= 10 ? 'pass' : 'fail',
      note: row.question_text && row.question_text.trim().length >= 10 ? '' : 'Question text is missing or suspiciously short',
    });
    if (row.question_type === 'mcq') {
      checks.push({
        id: 'options_complete', label: 'Answer options are complete',
        status: options.length >= 4 ? 'pass' : options.length > 0 ? 'uncertain' : 'fail',
        note: options.length >= 4 ? '' : `Only ${options.length} option(s) found`,
      });
    }
    checks.push({
      id: 'numbering', label: 'Question numbering is LMS-generated (not source-paper numbering)',
      status: 'pass', note: 'The app always shows "Question N of Total" positionally — the printed source number is kept only as metadata.',
    });
    checks.push({
      id: 'image_sharp', label: 'Image/diagram is sharp',
      status: row.diagram_svg ? 'pass' : row.media_url ? 'uncertain' : 'not_applicable',
      note: row.diagram_svg ? 'Reconstructed as vector SVG — always sharp at any size.' : row.media_url ? 'Still a raster photo — consider reconstructing as SVG for guaranteed sharpness on all devices.' : '',
    });

    // ── AI vision pass — only if there's a source photo, and the photo file still exists ──
    let aiOverall = null;
    if (row.media_url) {
      const filePath = path.join(__dirname, '..', row.media_url.replace(/^\//, ''));
      if (fs.existsSync(filePath)) {
        const buffer = fs.readFileSync(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mediaType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const aiResult = await qualityCheckDiagram({ imageBase64: buffer.toString('base64'), mediaType, questionText: row.question_text });
        if (Array.isArray(aiResult.checks)) checks.push(...aiResult.checks);
        aiOverall = aiResult.overall || null;
      } else {
        checks.push({ id: 'source_photo', label: 'Source photo artifact check', status: 'uncertain', note: 'Original photo file is missing from disk — could not run the visual check.' });
      }
    }

    const hasFailure = checks.some(c => c.status === 'fail') || aiOverall === 'fail';
    const hasCleanupNeeded = checks.some(c => c.status === 'uncertain') || aiOverall === 'needs_cleanup';
    const overall = hasFailure ? 'fail' : hasCleanupNeeded ? 'needs_cleanup' : 'pass';

    const result = { checks, overall, checked_at: new Date().toISOString() };
    await db.execute('UPDATE staged_questions SET quality_check=? WHERE id=?', [JSON.stringify(result), req.params.stagedId]);

    res.json(result);
  } catch (err) {
    console.error('quality-check error:', err.message);
    res.status(500).json({ error: err.message });
  }
});


// POST /api/import/batches/:id/ai-solve-missing — for every staged question
// in this batch still lacking a correct answer (no answer key was ever found
// for it), attempt to have the AI genuinely solve the problem from its own
// text — distinct from Pass 5's re-verification, which only re-reads the
// page and refuses to guess an unmarked answer. Results are clearly labeled
// as AI-derived in review_notes and NEVER auto-verified — status stays
// needs_review regardless of the AI's own confidence, since a human should
// confirm computational correctness before anything publishes.
router.post('/:id/ai-solve-missing', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT id, question_text, options, question_type FROM staged_questions
       WHERE import_batch_id=? AND question_type='mcq'
       AND (correct_answers IS NULL OR JSON_LENGTH(correct_answers) = 0)
       AND review_status NOT IN ('rejected','duplicate')`,
      [req.params.id]
    );
    if (!rows.length) return res.json({ message: 'No unanswered questions found in this batch', solved: 0, unsolved: 0, attempted: 0 });

    const [batchRows] = await db.execute('SELECT exam_body, subject_id FROM import_batches WHERE id=?', [req.params.id]);
    let subjectName = null;
    if (batchRows[0]?.subject_id) {
      const [s] = await db.execute('SELECT name FROM subjects WHERE id=?', [batchRows[0].subject_id]);
      subjectName = s[0]?.name || null;
    }

    let solved = 0, unsolved = 0;
    for (const row of rows) {
      let options;
      try { options = Array.isArray(row.options) ? row.options : JSON.parse(row.options || '[]'); } catch { options = []; }

      const result = await solveObjectiveQuestion({ question_text: row.question_text, options, subject: subjectName });

      if (result.solvable && result.correct_answer_letter && options[result.correct_answer_letter.charCodeAt(0) - 65]) {
        const answer = options[result.correct_answer_letter.charCodeAt(0) - 65];
        await db.execute(
          `UPDATE staged_questions SET correct_answers=?, explanation=?,
           review_notes = CONCAT(COALESCE(review_notes, ''), IF(review_notes IS NULL OR review_notes = '', '', '; '), ?)
           WHERE id=?`,
          [
            JSON.stringify([answer]),
            result.solution_steps || null,
            `AI-derived answer (${result.confidence || 'unknown'} confidence) — computed, not from an official answer key. Verify before publishing.`,
            row.id,
          ]
        );
        solved++;
      } else {
        unsolved++;
      }
    }

    res.json({ message: `AI-solved ${solved} of ${rows.length} unanswered question(s)`, solved, unsolved, attempted: rows.length });
  } catch (err) {
    console.error('ai-solve-missing error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/import/batches/:id/ai-assign-topics — tags every staged question
// in this batch that doesn't already have a topic against the real syllabus
// topics an admin has set up for this subject (see routes/syllabus.js). The
// batch equivalent of clicking "+ Topic" on each row by hand — see
// classifyQuestionTopics in ai/questionGenerator.js for how the matching
// itself works and why it validates topic NAMES rather than trusting
// AI-returned ids.
router.post('/:id/ai-assign-topics', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();

    const [batchRows] = await db.execute('SELECT exam_body, subject_id FROM import_batches WHERE id=?', [req.params.id]);
    const batch = batchRows[0];
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.exam_body || !batch.subject_id) {
      return res.status(400).json({ error: 'This batch has no exam body or subject on record, so there is nothing to match topics against.' });
    }

    let subjectName = null;
    const [s] = await db.execute('SELECT name FROM subjects WHERE id=?', [batch.subject_id]);
    subjectName = s[0]?.name || null;

    // The same exam-body → examination → syllabus-subject → topics chain
    // the manual "+ Topic" picker walks through one dropdown at a time (see
    // ImportBatchReviewPage.jsx openTopicPicker) — done here in one query
    // instead, matched against this batch's own exam_body code and subject.
    const [topics] = await db.execute(
      `SELECT st.id, st.name
       FROM syllabus_topics st
       JOIN syllabus_subjects ss ON st.syllabus_subject_id = ss.id
       JOIN examinations e ON ss.examination_id = e.id
       JOIN exam_bodies eb ON e.exam_body_id = eb.id
       WHERE eb.code = ? AND ss.linked_subject_id = ? AND st.is_active = TRUE
       ORDER BY st.display_order, st.name`,
      [batch.exam_body, batch.subject_id]
    );
    if (!topics.length) {
      return res.status(400).json({
        error: `No syllabus topics exist yet for ${subjectName || 'this subject'} under ${batch.exam_body}. Add some first in Exam Body Manager, then try again.`,
      });
    }

    const [rows] = await db.execute(
      `SELECT id, question_text, options FROM staged_questions
       WHERE import_batch_id=? AND topic_id IS NULL
       AND review_status NOT IN ('rejected','duplicate')`,
      [req.params.id]
    );
    if (!rows.length) return res.json({ message: 'Every question in this batch already has a topic assigned', assigned: 0, unmatched: 0, attempted: 0 });

    const topicByName = new Map(topics.map(t => [t.name.trim().toLowerCase(), t.id]));
    let assigned = 0, unmatched = 0;

    // Chunked rather than one call per question — a 50-question batch would
    // otherwise mean 50 separate Gemini round-trips for something the model
    // can do just as well, far faster, given the whole list at once.
    const CHUNK_SIZE = 15;
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      const items = chunk.map((row, idx) => {
        let options;
        try { options = Array.isArray(row.options) ? row.options : JSON.parse(row.options || '[]'); } catch { options = []; }
        return { index: idx, question_text: row.question_text, options };
      });

      let results;
      try {
        results = await classifyQuestionTopics({ items, topics, subject: subjectName });
      } catch (chunkErr) {
        console.error('ai-assign-topics chunk failed:', chunkErr.message);
        unmatched += chunk.length;
        continue; // one bad chunk shouldn't sink the whole batch's progress
      }

      for (const r of results) {
        const row = chunk[r.index];
        if (!row) continue;
        const topicId = r.topic ? topicByName.get(String(r.topic).trim().toLowerCase()) : null;
        if (topicId) {
          await db.execute('UPDATE staged_questions SET topic_id=? WHERE id=?', [topicId, row.id]);
          assigned++;
        } else {
          unmatched++;
        }
      }
    }

    res.json({
      message: `Tagged ${assigned} of ${rows.length} question(s) with a topic${unmatched ? ` — ${unmatched} didn't clearly match any listed topic and were left for manual assignment` : ''}.`,
      assigned, unmatched, attempted: rows.length,
    });
  } catch (err) {
    console.error('ai-assign-topics error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/import/batches/:id/publish — copy verified staged rows into the live question bank
router.post('/:id/publish', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const [batchRows] = await db.execute('SELECT * FROM import_batches WHERE id=?', [req.params.id]);
    const batch = batchRows[0];
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const [staged] = await db.execute(
      `SELECT * FROM staged_questions WHERE import_batch_id=? AND review_status='verified' AND published_question_id IS NULL`,
      [req.params.id]
    );
    if (!staged.length) {
      return res.status(400).json({ error: 'No verified, unpublished questions in this batch — review items still marked needs_review/answer_conflict first' });
    }

    let published = 0;
    let heldForReview = 0;
    for (const s of staged) {
      // Even a "verified" staged row can still have this specific shape of
      // bad data slip through if a human reviewer eyeballed the question
      // text/diagram and approved it without noticing the options were
      // never real content ("A"/"B"/"C"/"D" placeholders — see
      // utils/answerQuality.js). Catch it here, at the last point before it
      // becomes visible to students, rather than relying on review alone.
      if (s.question_type !== 'essay' && !hasRealOptionContent(s.options)) {
        await db.execute(
          `UPDATE staged_questions SET review_status='needs_review', review_notes=? WHERE id=?`,
          ['Options were not properly extracted (placeholder letters only) — fix the option text before publishing', s.id]
        );
        heldForReview++;
        continue;
      }

      const questionId = uuidv4();
      const tags = [batch.exam_body, String(batch.year)].filter(Boolean);
      await db.execute(
        `INSERT INTO questions
         (id, subject_id, question_text, question_type, options, correct_answers,
          explanation, difficulty, marks, tags, exam_types, media_url, created_by,
          exam_body, paper_type, question_number, topic_id, diagram_svg)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'medium', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          questionId, s.subject_id, s.question_text, s.question_type,
          s.options, s.correct_answers, s.explanation,
          JSON.stringify(tags), JSON.stringify([batch.exam_body]),
          s.media_url, req.user.id,
          s.exam_body, s.paper_type, s.question_number, s.topic_id || null, s.diagram_svg || null,
        ]
      );
      await db.execute('UPDATE staged_questions SET published_question_id=? WHERE id=?', [questionId, s.id]);
      published++;
    }

    const [[{ remaining }]] = await db.execute(
      `SELECT COUNT(*) as remaining FROM staged_questions WHERE import_batch_id=? AND published_question_id IS NULL AND review_status != 'rejected'`,
      [req.params.id]
    );
    if (remaining === 0) {
      await db.execute(`UPDATE import_batches SET status='published' WHERE id=?`, [req.params.id]);
    }

    res.json({
      message: heldForReview
        ? `Published ${published} question(s) — ${heldForReview} sent back to review (options weren't properly extracted)`
        : `Published ${published} question(s) to the live question bank`,
      published, held_for_review: heldForReview, remaining_in_review: remaining,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/import/batches/:id — cancel a batch still in review (staged rows cascade-delete)
// DELETE /api/import/batches/:id — cancels/removes a batch. A batch that's
// already published questions to the live table is a special case: those
// live rows aren't touched by the staged_questions/import_batches cascade
// (they're a separate table entirely, and staged_questions.published_
// question_id is the only link back), so deleting the batch normally would
// leave the batch record gone while the questions it published stay live
// forever with no way to trace which import created them. `force=true`
// (or force in the request body) explicitly opts into that consequence:
// every question this batch published gets deactivated (is_active=FALSE —
// the same soft-delete every other "Delete" button in this app uses, so
// it's reversible from Question Bank if needed) before the batch itself is
// removed.
router.delete('/:id', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const force = req.query.force === 'true' || req.body?.force === true;
    const [rows] = await db.execute('SELECT status FROM import_batches WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Batch not found' });

    let deactivated = 0;
    if (rows[0].status === 'published') {
      if (!force) {
        return res.status(400).json({
          error: 'This batch has already published questions to the live bank. Pass force=true to also deactivate those questions, or edit/deactivate them individually from Question Bank instead.',
          code: 'PUBLISHED_BATCH_REQUIRES_FORCE',
        });
      }
      const [published] = await db.execute(
        'SELECT published_question_id FROM staged_questions WHERE import_batch_id=? AND published_question_id IS NOT NULL',
        [req.params.id]
      );
      const ids = published.map(r => r.published_question_id);
      if (ids.length) {
        await db.execute(
          `UPDATE questions SET is_active = FALSE WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids
        );
        deactivated = ids.length;
      }
    }

    await db.execute('DELETE FROM import_batches WHERE id=?', [req.params.id]); // cascades to staged_questions + batch_pages
    res.json({
      message: deactivated
        ? `Batch deleted and ${deactivated} live question(s) it published were deactivated`
        : 'Batch cancelled and removed',
      deactivated,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/import/batches/:id — edits the batch's own exam_body/year/
// subject_id/paper_type. Deliberately does NOT touch any already-published
// live questions' own exam_body/tags — those were baked in at publish time
// (see the publish endpoint above), so correcting a batch's metadata after
// publishing fixes future imports/labelling but won't retroactively relabel
// questions already in front of students. Fix those individually in
// Question Bank if a batch was published under the wrong exam_body/year.
router.put('/:id', authenticate, authorize('superadmin', 'admin'), async (req, res) => {
  try {
    const db = getDB();
    const { exam_body, year, subject_id, paper_type } = req.body;
    const fields = [];
    const params = [];
    if (exam_body !== undefined) { fields.push('exam_body=?'); params.push(exam_body); }
    if (year !== undefined) { fields.push('year=?'); params.push(year); }
    if (subject_id !== undefined) { fields.push('subject_id=?'); params.push(subject_id || null); }
    if (paper_type !== undefined) { fields.push('paper_type=?'); params.push(paper_type); }
    if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });
    params.push(req.params.id);
    const [result] = await db.execute(`UPDATE import_batches SET ${fields.join(', ')} WHERE id=?`, params);
    if (!result.affectedRows) return res.status(404).json({ error: 'Batch not found' });
    res.json({ message: 'Batch updated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/import/batches/:id/pages — per-page status, for the retry UI
router.get('/:id/pages', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const [pages] = await db.execute(
      `SELECT bp.*, sp.file_path FROM batch_pages bp
       LEFT JOIN source_papers sp ON bp.source_paper_id = sp.id
       WHERE bp.import_batch_id=? ORDER BY bp.filename`,
      [req.params.id]
    );
    res.json({ pages });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/import/batches/:id/pages/:pageId/retry — re-run extraction for
// ONE failed page, without touching the rest of the batch. Reads the photo
// back from disk (archived during the original upload, success or fail — see
// the archive-first restructure in the /zip handler above), re-runs PASS 1
// extraction, PASS 3 dedupe (against both the live bank and this batch's
// existing staged rows), PASS 4 scoring, and PASS 5 re-verification if it
// still scores low. New rows are appended to staged_questions and the
// batch's aggregate counts are updated.
//
// Known scope limit, stated plainly rather than silently: this does NOT
// re-run PASS 2 (cross-page answer-key matching) against the rest of the
// batch — an answer key on a different page won't retroactively attach to
// a question recovered here, and a number recovered here won't retroactively
// resolve another page's previously-unmatched answer entry. Re-running full
// cross-page matching would mean reprocessing the whole batch, which defeats
// the point of a cheap single-page retry. If a retried page's own answer key
// is on the SAME page, that still works — Pass 2 logic runs on this page's
// own rawAnswers/rawQuestions just like it does inside the main batch loop.
router.post('/:id/pages/:pageId/retry', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const [batchRows] = await db.execute('SELECT * FROM import_batches WHERE id=?', [req.params.id]);
    const batch = batchRows[0];
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const [pageRows] = await db.execute(
      `SELECT bp.*, sp.file_path FROM batch_pages bp
       LEFT JOIN source_papers sp ON bp.source_paper_id = sp.id
       WHERE bp.id=? AND bp.import_batch_id=?`,
      [req.params.pageId, req.params.id]
    );
    const page = pageRows[0];
    if (!page) return res.status(404).json({ error: 'Page not found in this batch' });
    if (!page.file_path) return res.status(400).json({ error: 'Original photo for this page was not archived — cannot retry, re-upload the source zip instead' });

    const fullPath = path.join(SOURCE_PAPERS_DIR, page.file_path);
    if (!fs.existsSync(fullPath)) {
      return res.status(400).json({ error: 'Archived photo file is missing from disk — cannot retry' });
    }
    const buffer = fs.readFileSync(fullPath);

    const [existingRows] = await db.execute('SELECT question_text FROM questions WHERE is_active = TRUE');
    const [stagedRows] = await db.execute('SELECT question_text FROM staged_questions WHERE import_batch_id=?', [req.params.id]);
    const existingSet = new Set([...existingRows, ...stagedRows].map(r => normaliseText(r.question_text)));

    let result;
    try {
      result = await extractQuestionsFromImage({
        imageBase64: buffer.toString('base64'),
        mediaType: mimeFor(page.filename),
      });
    } catch (extractErr) {
      const geminiErr = parseGeminiError(extractErr);
      await db.execute(
        `UPDATE batch_pages SET status='failed', error_message=?, retry_count=retry_count+1 WHERE id=?`,
        [geminiErr.message, page.id]
      );
      // 429, not 502 — this is the AI provider's rate limit, not our server
      // failing. A raw 502 with the full nested Gemini error JSON dumped as
      // the body is what was showing up in "Pages Needing Attention" and in
      // the browser console as a generic "server responded with 502".
      const status = geminiErr.isQuotaExceeded ? 429 : 502;
      return res.status(status).json({
        error: geminiErr.message,
        retry_delay_seconds: geminiErr.retryDelaySeconds || null,
      });
    }

    const pageQuestions = (result.questions || []).filter(q => q.question_text?.trim());
    const pageAnswers = (result.answers || []).filter(a => a.number !== undefined && a.number !== null);

    // Same-page Pass 2: match this page's own answer-key entries to its own
    // questions (see the scope note in the doc comment above this route).
    const numbered = new Map();
    const unnumbered = [];
    pageQuestions.forEach(q => {
      const type = q.question_type === 'essay' ? 'essay' : 'mcq';
      const entry = { ...q, question_type: type, options: q.options || [], correct_answers: [], explanation: q.explanation || '' };
      if (q.number !== undefined && q.number !== null && !numbered.has(q.number)) numbered.set(q.number, entry);
      else unnumbered.push(entry);
    });
    for (const a of pageAnswers) {
      const target = numbered.get(a.number);
      if (!target) continue;
      const candidateAnswer = (a.correct_answer_letter && target.options.length)
        ? target.options[a.correct_answer_letter.charCodeAt(0) - 65] : null;
      if (!target.answer_candidates) target.answer_candidates = target.correct_answers.length
        ? [{ source: 'own_page', source_photo: page.filename, answer: target.correct_answers[0] }] : [];
      if (candidateAnswer) target.answer_candidates.push({ source: 'answer_key_page', source_photo: page.filename, answer: candidateAnswer });
      if (!target.explanation && !target.correct_answers.length) {
        if (a.solution_text) target.explanation = a.solution_text;
        if (candidateAnswer) target.correct_answers = [candidateAnswer];
      }
    }

    const merged = [...numbered.values(), ...unnumbered];
    let inserted = 0, verifiedCount = 0, needsReviewCount = 0;
    const seenThisRetry = new Set();

    for (const q of merged) {
      const norm = normaliseText(q.question_text);
      if (existingSet.has(norm) || seenThisRetry.has(norm)) continue; // duplicate — skip
      seenThisRetry.add(norm);

      let diagramUrl = null;
      if (q.has_diagram) diagramUrl = await cropDiagram(buffer, q.diagram_box);

      const { score, band, reasons } = computeConfidence(
        { confidence: q.confidence || 'medium', question_number: q.number ?? null, question_type: q.question_type,
          options: q.options, correct_answers: q.correct_answers },
        { diagramCropFailed: !!q.has_diagram && !diagramUrl }
      );
      let finalScore = score, finalStatus = band, finalNotes = reasons.join('; ') || null;
      let questionText = q.question_text, options = q.options, correctAnswers = q.correct_answers;

      if (finalScore < 75) {
        try {
          const verdict = await reverifyLowConfidenceQuestion({
            imageBase64: buffer.toString('base64'),
            mediaType: mimeFor(page.filename),
            draftQuestion: {
              question_number: q.number ?? null, question_text: q.question_text, options: q.options,
              correct_answer_letter: correctAnswers[0] ? String.fromCharCode(65 + options.indexOf(correctAnswers[0])) : null,
            },
          });
          if (verdict.changed_from_draft && verdict.found_on_page !== false) {
            if (verdict.question_text) questionText = verdict.question_text;
            if (Array.isArray(verdict.options) && verdict.options.length) options = verdict.options;
            if (verdict.correct_answer_letter && options[verdict.correct_answer_letter.charCodeAt(0) - 65]) {
              correctAnswers = [options[verdict.correct_answer_letter.charCodeAt(0) - 65]];
            }
            finalScore = Math.min(89, finalScore + 15);
            finalNotes = (finalNotes ? finalNotes + '; ' : '') + 'corrected by Pass 5 re-verification (retry)';
          } else if (!verdict.changed_from_draft && verdict.found_on_page !== false) {
            finalScore = Math.min(89, finalScore + 8);
          }
          finalStatus = 'needs_review';
        } catch (reverifyErr) {
          console.error('retry Pass 5 error:', reverifyErr.message);
        }
      }

      if (finalStatus === 'verified') verifiedCount++; else needsReviewCount++;

      await db.execute(
        `INSERT INTO staged_questions
         (id, import_batch_id, subject_id, exam_body, year, paper_type, question_number,
          question_text, question_type, options, correct_answers, explanation,
          media_url, source_photo, confidence_score, confidence_label, review_status, review_notes,
          answer_candidates)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), req.params.id, batch.subject_id, batch.exam_body, batch.year,
          q.question_type === 'essay' ? 'theory' : batch.paper_type, q.number ?? null,
          questionText, q.question_type, JSON.stringify(options), JSON.stringify(correctAnswers),
          q.explanation || null, diagramUrl, page.filename, finalScore, q.confidence || 'medium',
          finalStatus, finalNotes, JSON.stringify(q.answer_candidates || []),
        ]
      );
      inserted++;
    }

    await db.execute(
      `UPDATE batch_pages SET status='success', error_message=NULL, questions_extracted=?, retry_count=retry_count+1 WHERE id=?`,
      [inserted, page.id]
    );
    await db.execute(
      `UPDATE import_batches SET
       pages_failed = GREATEST(0, pages_failed - 1), pages_processed = pages_processed + 1,
       extracted_count = extracted_count + ?, verified_count = verified_count + ?,
       needs_review_count = needs_review_count + ?
       WHERE id=?`,
      [inserted, verifiedCount, needsReviewCount, req.params.id]
    );

    res.json({ message: `Retry succeeded: ${inserted} question(s) extracted from this page`, inserted, verified: verifiedCount, needs_review: needsReviewCount });
  } catch (err) {
    console.error('page retry error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/import/batches/:id/missing/:number — manually complete a question
// number that PASS 1 never extracted at all (flagged in batch.number_gaps).
// Human-authored, so it's trusted at full confidence and marked verified
// immediately rather than routed through scoring — an admin typing a question
// straight from the paper doesn't need the pipeline to grade its own input.
router.post('/:id/missing/:number', authenticate, authorize('superadmin', 'admin', 'examiner'), async (req, res) => {
  try {
    const db = getDB();
    const number = Number(req.params.number);
    if (!Number.isInteger(number)) return res.status(400).json({ error: 'Invalid question number' });

    const { question_text, options, correct_answer, explanation, question_type } = req.body;
    if (!question_text?.trim()) return res.status(400).json({ error: 'question_text is required' });

    const [batchRows] = await db.execute('SELECT * FROM import_batches WHERE id=?', [req.params.id]);
    const batch = batchRows[0];
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const type = question_type === 'essay' ? 'essay' : 'mcq';
    const opts = Array.isArray(options) ? options : [];
    const correct = correct_answer ? [correct_answer] : [];

    await db.execute(
      `INSERT INTO staged_questions
       (id, import_batch_id, subject_id, exam_body, year, paper_type, question_number,
        question_text, question_type, options, correct_answers, explanation,
        confidence_score, confidence_label, review_status, review_notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, 'high', 'verified', 'Manually completed by admin — missing from original extraction')`,
      [
        uuidv4(), req.params.id, batch.subject_id, batch.exam_body, batch.year,
        type === 'essay' ? 'theory' : batch.paper_type, number,
        question_text.trim(), type, JSON.stringify(opts), JSON.stringify(correct), explanation || null,
      ]
    );

    const gaps = (() => { try { return JSON.parse(batch.number_gaps || '[]'); } catch { return []; } })();
    const updatedGaps = gaps.filter(n => n !== number);

    await db.execute(
      `UPDATE import_batches SET number_gaps=?, extracted_count=extracted_count+1, verified_count=verified_count+1 WHERE id=?`,
      [JSON.stringify(updatedGaps), req.params.id]
    );

    res.status(201).json({ message: `Question ${number} added and marked verified`, remaining_gaps: updatedGaps });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
