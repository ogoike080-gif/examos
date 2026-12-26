const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../models/db');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();
const adminOnly = [authenticate, authorize('superadmin', 'admin')];

// Reading assignments: an admin assigns syllabus TOPICS (from any exam body's
// syllabus) to students — individually, a whole class, or everyone. Each row
// is one student + one topic. Students see theirs on the study screen and
// start a practice session on exactly that topic's installed questions.

// GET /api/assignments/options
// The picker's data: exam body -> syllabus subject -> topics, each topic with
// how many ACTIVE questions are installed against it and whether published
// study content exists. Topics with 0 questions can still be assigned, but
// the admin sees the warning.
router.get('/options', ...adminOnly, async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT eb.id AS body_id, eb.code AS body_code, eb.name AS body_name,
              e.name AS exam_name,
              ss.id AS subject_id, ss.name AS subject_name, ss.linked_subject_id,
              st.id AS topic_id, st.name AS topic_name,
              (SELECT COUNT(*) FROM questions q WHERE q.topic_id = st.id AND q.is_active = TRUE) AS question_count,
              (SELECT COUNT(*) FROM topic_content tc WHERE tc.topic_id = st.id AND tc.status = 'published') AS has_content
       FROM exam_bodies eb
       JOIN examinations e ON e.exam_body_id = eb.id
       JOIN syllabus_subjects ss ON ss.examination_id = e.id
       JOIN syllabus_topics st ON st.syllabus_subject_id = ss.id
       WHERE eb.is_active = TRUE AND e.is_active = TRUE AND ss.is_active = TRUE AND st.is_active = TRUE
       ORDER BY eb.display_order, eb.name, e.display_order, ss.display_order, ss.name, st.display_order, st.name`
    );
    const bodies = [];
    const bodyIdx = new Map();
    const subjIdx = new Map();
    for (const r of rows) {
      let body = bodyIdx.get(r.body_id);
      if (!body) {
        body = { id: r.body_id, code: r.body_code, name: r.body_name, subjects: [] };
        bodyIdx.set(r.body_id, body); bodies.push(body);
      }
      let subj = subjIdx.get(r.subject_id);
      if (!subj) {
        subj = { id: r.subject_id, name: r.subject_name, exam: r.exam_name, topics: [] };
        subjIdx.set(r.subject_id, subj); body.subjects.push(subj);
      }
      subj.topics.push({
        id: r.topic_id, name: r.topic_name,
        question_count: Number(r.question_count), has_content: Number(r.has_content) > 0,
      });
    }
    res.json({ bodies });
  } catch (err) {
    console.error('GET /assignments/options error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/assignments
// { topic_ids: [], student_ids?: [], class_name?: '', all_students?: bool, note?, due_date? }
router.post('/', ...adminOnly, async (req, res) => {
  try {
    const db = getDB();
    const { topic_ids, student_ids, class_name, all_students, note, due_date } = req.body || {};
    const topics = [...new Set((Array.isArray(topic_ids) ? topic_ids : []).map(String))].slice(0, 100);
    if (!topics.length) return res.status(400).json({ error: 'Choose at least one topic' });

    // Resolve who gets it
    let students = new Set();
    if (all_students) {
      const [r] = await db.execute("SELECT id FROM users WHERE role='candidate' AND is_active=TRUE");
      r.forEach(x => students.add(x.id));
    } else {
      if (class_name) {
        const [r] = await db.execute("SELECT id FROM users WHERE role='candidate' AND is_active=TRUE AND class_name=?", [class_name]);
        r.forEach(x => students.add(x.id));
      }
      const ids = (Array.isArray(student_ids) ? student_ids : []).map(String).slice(0, 2000);
      if (ids.length) {
        const [r] = await db.execute(
          `SELECT id FROM users WHERE role='candidate' AND is_active=TRUE AND id IN (${ids.map(() => '?').join(',')})`, ids
        );
        r.forEach(x => students.add(x.id));
      }
    }
    if (!students.size) return res.status(400).json({ error: 'Choose at least one student, a class, or "all students"' });
    if (students.size * topics.length > 20000) return res.status(400).json({ error: 'That is too many assignments in one go — split it into smaller groups' });

    // Only real, active topics
    const [okTopics] = await db.execute(
      `SELECT id FROM syllabus_topics WHERE is_active = TRUE AND id IN (${topics.map(() => '?').join(',')})`, topics
    );
    const validTopics = okTopics.map(t => t.id);
    if (!validTopics.length) return res.status(400).json({ error: 'None of the chosen topics exist any more' });

    const due = due_date && /^\d{4}-\d{2}-\d{2}$/.test(String(due_date)) ? String(due_date) : null;
    const cleanNote = note ? String(note).trim().slice(0, 500) : null;

    const pairs = [];
    for (const s of students) for (const t of validTopics) pairs.push([s, t]);
    let written = 0;
    for (let i = 0; i < pairs.length; i += 300) {
      const chunk = pairs.slice(i, i + 300);
      const params = [];
      chunk.forEach(([s, t]) => params.push(uuidv4(), s, t, req.user.id, cleanNote, due));
      await db.execute(
        `INSERT INTO topic_assignments (id, student_id, topic_id, assigned_by, note, due_date)
         VALUES ${chunk.map(() => '(?,?,?,?,?,?)').join(',')}
         ON DUPLICATE KEY UPDATE note = VALUES(note), due_date = VALUES(due_date), assigned_by = VALUES(assigned_by)`,
        params
      );
      written += chunk.length;
    }
    res.status(201).json({ assigned: written, students: students.size, topics: validTopics.length });
  } catch (err) {
    console.error('POST /assignments error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/assignments  — admin overview (newest first)
router.get('/', ...adminOnly, async (req, res) => {
  try {
    const db = getDB();
    const { student_id, class_name, topic_id } = req.query;
    let where = '1=1'; const params = [];
    if (student_id) { where += ' AND a.student_id = ?'; params.push(student_id); }
    if (class_name) { where += ' AND u.class_name = ?'; params.push(class_name); }
    if (topic_id)   { where += ' AND a.topic_id = ?'; params.push(topic_id); }
    const [rows] = await db.execute(
      `SELECT a.id, a.note, a.due_date, a.started_at, a.created_at,
              u.id AS student_id, u.full_name AS student_name, u.class_name,
              st.id AS topic_id, st.name AS topic_name, ss.name AS subject_name, eb.code AS exam_body,
              p.status AS progress_status, p.progress_percent
       FROM topic_assignments a
       JOIN users u ON u.id = a.student_id
       JOIN syllabus_topics st ON st.id = a.topic_id
       JOIN syllabus_subjects ss ON ss.id = st.syllabus_subject_id
       JOIN examinations e ON e.id = ss.examination_id
       JOIN exam_bodies eb ON eb.id = e.exam_body_id
       LEFT JOIN student_topic_progress p ON p.student_id = a.student_id AND p.topic_id = a.topic_id
       WHERE ${where}
       ORDER BY a.created_at DESC LIMIT 300`, params
    );
    res.json({ assignments: rows });
  } catch (err) {
    console.error('GET /assignments error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/assignments/mine — the signed-in student's assignments
router.get('/mine', authenticate, async (req, res) => {
  try {
    const db = getDB();
    const [rows] = await db.execute(
      `SELECT a.id, a.note, a.due_date, a.started_at, a.created_at,
              st.id AS topic_id, st.name AS topic_name,
              ss.name AS subject_name, eb.code AS exam_body, eb.name AS exam_body_name,
              p.status AS progress_status,
              (SELECT COUNT(*) FROM questions q WHERE q.topic_id = st.id AND q.is_active = TRUE) AS question_count
       FROM topic_assignments a
       JOIN syllabus_topics st ON st.id = a.topic_id
       JOIN syllabus_subjects ss ON ss.id = st.syllabus_subject_id
       JOIN examinations e ON e.id = ss.examination_id
       JOIN exam_bodies eb ON eb.id = e.exam_body_id
       LEFT JOIN student_topic_progress p ON p.student_id = a.student_id AND p.topic_id = a.topic_id
       WHERE a.student_id = ?
       ORDER BY (a.due_date IS NULL), a.due_date, a.created_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json({ assignments: rows.map(r => ({ ...r, question_count: Number(r.question_count) })) });
  } catch (err) {
    console.error('GET /assignments/mine error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/assignments/:id/start — the student opened it (shows "Started" to the admin)
router.post('/:id/start', authenticate, async (req, res) => {
  try {
    const db = getDB();
    await db.execute('UPDATE topic_assignments SET started_at = COALESCE(started_at, NOW()) WHERE id = ? AND student_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/assignments/:id
router.delete('/:id', ...adminOnly, async (req, res) => {
  try {
    const db = getDB();
    await db.execute('DELETE FROM topic_assignments WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
