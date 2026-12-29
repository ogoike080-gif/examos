import React, { useState, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { textbookAPI, syllabusAPI, openTextbook } from '../../utils/api';

const cardS = { background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--r-xl)', padding: '18px' };
const inputS = { width: '100%', padding: '8px 10px', borderRadius: 'var(--r)', border: '1.5px solid var(--border-md)', background: 'var(--bg-raised)', color: 'var(--text-primary)', fontFamily: 'var(--font-body)', fontSize: 13 };
const labelS = { fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: 4, display: 'block' };

export default function TextbookLibraryPage() {
  const fileRef = useRef(null);
  const [textbooks, setTextbooks] = useState([]);
  const [examBodies, setExamBodies] = useState([]);
  const [selectedBook, setSelectedBook] = useState(null); // { textbook, chapters }
  const [uploading, setUploading] = useState(false);
  const [meta, setMeta] = useState({ title: '', author: '', description: '', exam_body_id: '' });
  const [loading, setLoading] = useState(true);
  const [autoPrep, setAutoPrep] = useState(true);

  useEffect(() => {
    Promise.all([textbookAPI.list(), syllabusAPI.examBodies()])
      .then(([tRes, bRes]) => { setTextbooks(tRes.data.textbooks || []); setExamBodies(bRes.data.exam_bodies || []); })
      .catch(() => toast.error('Could not load textbooks'))
      .finally(() => setLoading(false));
  }, []);

  const reload = () => textbookAPI.list().then(r => setTextbooks(r.data.textbooks || []));

  const handleUpload = async (file) => {
    if (!file) return;
    if (!meta.title.trim()) { toast.error('Add a title before choosing a file'); return; }
    setUploading(true);
    try {
      await textbookAPI.upload(file, { ...meta, auto_prepare: autoPrep ? '1' : '' });
      toast.success(autoPrep ? 'Uploaded. The summary and questions are being prepared automatically. Open the book in a few minutes.' : 'Textbook uploaded — text extraction runs in the background for PDF/DOCX');
      setMeta({ title: '', author: '', description: '', exam_body_id: '' });
      reload();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Upload failed');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const openBook = async (id) => {
    try {
      const res = await textbookAPI.get(id);
      setSelectedBook(res.data);
    } catch { toast.error('Could not load textbook detail'); }
  };

  const deleteBook = async (id) => {
    if (!window.confirm('Delete this textbook and all its chapter mappings?')) return;
    try { await textbookAPI.delete(id); toast.success('Deleted'); setSelectedBook(null); reload(); }
    catch { toast.error('Delete failed'); }
  };

  const addChapter = async () => {
    const title = window.prompt('Chapter title:'); if (!title) return;
    const startPage = window.prompt('Start page (optional):');
    try {
      await textbookAPI.addChapter(selectedBook.textbook.id, { title, start_page: startPage ? Number(startPage) : null });
      toast.success('Chapter added');
      openBook(selectedBook.textbook.id);
    } catch { toast.error('Failed to add chapter'); }
  };

  const deleteChapter = async (chapterId) => {
    if (!window.confirm('Delete this chapter?')) return;
    try { await textbookAPI.deleteChapter(chapterId); openBook(selectedBook.textbook.id); }
    catch { toast.error('Failed'); }
  };

  if (loading) return <p style={{ padding: 20, color: 'var(--text-muted)' }}>Loading…</p>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div>
        <h1 style={{ fontSize: '1.5rem', marginBottom: 4 }}>📖 Textbook Library</h1>
        <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
          Upload learning materials, then map chapters to topics so students get a direct "Recommended Reading" link instead of the whole book.
        </p>
      </div>

      {/* Upload */}
      <div style={cardS}>
        <label style={labelS}>Upload New Textbook</label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, marginBottom: 12 }}>
          <input style={inputS} placeholder="Title *" value={meta.title} onChange={e => setMeta(m => ({ ...m, title: e.target.value }))} />
          <input style={inputS} placeholder="Author" value={meta.author} onChange={e => setMeta(m => ({ ...m, author: e.target.value }))} />
          <select style={inputS} value={meta.exam_body_id} onChange={e => setMeta(m => ({ ...m, exam_body_id: e.target.value }))}>
            <option value="">Exam body (optional)</option>
            {examBodies.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <input style={inputS} placeholder="Description (optional)" value={meta.description} onChange={e => setMeta(m => ({ ...m, description: e.target.value }))} />
        </div>
        <input ref={fileRef} type="file" accept=".pdf,.docx,.pptx,.ppt,.txt,.jpg,.jpeg,.png,.webp" disabled={uploading}
          onChange={e => handleUpload(e.target.files[0])} style={{ display: 'none' }} />
        <button onClick={() => fileRef.current?.click()} disabled={uploading}
          style={{ padding: '10px 18px', borderRadius: 'var(--r-lg)', border: 'none', background: uploading ? 'var(--bg-raised)' : 'var(--brand-light)', color: uploading ? 'var(--text-muted)' : '#fff', fontWeight: 700, cursor: uploading ? 'not-allowed' : 'pointer' }}>
          {uploading ? 'Uploading…' : 'Choose File & Upload'}
        </button>
        <span style={{ marginLeft: 10, fontSize: 12, color: 'var(--text-muted)' }}>PDF, DOCX, PPTX, TXT, or images — up to 100MB</span>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={autoPrep} onChange={e => setAutoPrep(e.target.checked)} />
          Prepare for students automatically after upload (summary + 15 questions, published)
        </label>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: selectedBook ? '1fr 1.3fr' : '1fr', gap: 16 }}>
        {/* List */}
        <div style={cardS}>
          <label style={labelS}>Library ({textbooks.length})</label>
          {textbooks.length === 0 ? (
            <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No textbooks uploaded yet.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {textbooks.map(t => (
                <div key={t.id} onClick={() => openBook(t.id)}
                  style={{ padding: 10, borderRadius: 'var(--r)', background: selectedBook?.textbook?.id === t.id ? 'color-mix(in srgb, var(--brand-light) 12%, transparent)' : 'var(--bg-raised)', cursor: 'pointer' }}>
                  <p style={{ fontWeight: 700, fontSize: 13 }}>{t.title}</p>
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                    {t.file_type.toUpperCase()} · {t.chapter_count} chapter{t.chapter_count !== 1 ? 's' : ''}
                    {t.extraction_status === 'pending' && ' · extracting text…'}
                    {t.extraction_status === 'failed' && ' · text extraction failed (file still readable)'}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Detail: chapters + topic mapping */}
        {selectedBook && (
          <div style={cardS}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 14 }}>
              <div>
                <h2 style={{ fontSize: '1.1rem' }}>{selectedBook.textbook.title}</h2>
                {selectedBook.textbook.author && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{selectedBook.textbook.author}</p>}
              </div>
              <button onClick={() => deleteBook(selectedBook.textbook.id)} style={{ background: 'none', border: 'none', color: 'var(--danger)', fontSize: 12, cursor: 'pointer' }}>Delete Textbook</button>
            </div>

            <AIPanel key={selectedBook.textbook.id} book={selectedBook.textbook} chapters={selectedBook.chapters} />

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <label style={{ ...labelS, marginBottom: 0 }}>Chapters</label>
              <button onClick={addChapter} style={{ background: 'none', border: 'none', color: 'var(--brand-light)', fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>+ Add Chapter</button>
            </div>

            {selectedBook.chapters.length === 0 ? (
              <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No chapters yet — add one, then map it to topics below.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {selectedBook.chapters.map(c => (
                  <ChapterRow key={c.id} chapter={c} onDelete={() => deleteChapter(c.id)} onLinked={() => openBook(selectedBook.textbook.id)} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── AI Summary + Possible Questions ─────────────────────────────────────────
function AIPanel({ book, chapters }) {
  const [scope, setScope] = useState('');            // '' = whole book, else chapter id
  const [count, setCount] = useState(10);
  const [busy, setBusy] = useState('');              // '', 'summary', 'questions'
  const [data, setData] = useState({ summaries: [], questions: [] });
  const [draftText, setDraftText] = useState('');
  const [showQs, setShowQs] = useState(true);
  const [autoPublish, setAutoPublish] = useState(true);
  const [job, setJob] = useState(null);

  const load = () => textbookAPI.ai(book.id).then(r => setData(r.data)).catch(() => {});
  useEffect(() => { load(); }, [book.id]);

  // Poll the one-click pipeline while it runs (it also runs by itself after an upload).
  useEffect(() => {
    let stop = false, timer;
    const tick = async () => {
      try {
        const r = await textbookAPI.prepareStatus(book.id);
        if (stop) return;
        setJob(prev => { if (prev && prev.status !== 'done' && r.data.job.status === 'done') load(); return r.data.job; });
        if (r.data.job.status === 'running') timer = setTimeout(tick, 4000);
        else if (r.data.job.status === 'waiting') timer = setTimeout(tick, 30000);
      } catch { /* ignore */ }
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [book.id]);

  const startPrepare = async () => {
    try {
      const r = await textbookAPI.prepare(book.id, count, autoPublish);
      setJob(r.data.job);
      const poll = async () => {
        const st = await textbookAPI.prepareStatus(book.id);
        setJob(st.data.job);
        if (st.data.job.status === 'running') setTimeout(poll, 4000);
        else if (st.data.job.status === 'waiting') setTimeout(poll, 30000);
        else load();
      };
      setTimeout(poll, 4000);
    } catch (e) { toast.error(e.response?.data?.error || 'Could not start'); }
  };

  const current = data.summaries.find(s => s.scope === (scope || 'book'));
  useEffect(() => { setDraftText(current?.summary || ''); }, [current?.summary, scope]);

  const errMsg = (e, fallback) => e.response?.data?.error || fallback;

  const doSummary = async () => {
    setBusy('summary');
    const t = toast.loading('Reading the book and writing a summary… this can take 1–2 minutes');
    try {
      const r = await textbookAPI.summarize(book.id, scope || undefined);
      toast.success(r.data.parts_skipped ? `Summary ready (${r.data.parts_skipped} part(s) skipped by the AI filter)` : 'Summary ready. Check it, then publish.', { id: t });
      await load();
    } catch (e) { toast.error(errMsg(e, 'Could not write the summary'), { id: t }); }
    finally { setBusy(''); }
  };

  const doQuestions = async () => {
    setBusy('questions');
    const t = toast.loading('Writing and checking questions… this can take 1–2 minutes');
    try {
      const r = await textbookAPI.generateQuestions(book.id, count, scope || undefined);
      toast.success(r.data.message + (r.data.discarded ? ` (${r.data.discarded} failed the accuracy check)` : ''), { id: t });
      await load();
    } catch (e) { toast.error(errMsg(e, 'Could not generate questions'), { id: t }); }
    finally { setBusy(''); }
  };

  const saveSummary = async (published) => {
    try {
      await textbookAPI.saveSummary(book.id, { scope: scope || 'book', summary: draftText, ...(published !== undefined ? { published } : {}) });
      toast.success(published === true ? 'Published to students' : published === false ? 'Hidden from students' : 'Saved');
      load();
    } catch (e) { toast.error(errMsg(e, 'Save failed')); }
  };

  const setStatus = async (q, status) => { try { await textbookAPI.setQuestionStatus(q.id, status); load(); } catch { toast.error('Failed'); } };
  const del = async (q) => { if (!window.confirm('Delete this question?')) return; try { await textbookAPI.deleteQuestion(q.id); load(); } catch { toast.error('Failed'); } };
  const publishAll = async () => { try { const r = await textbookAPI.publishAllQuestions(book.id); toast.success(r.data.message); load(); } catch { toast.error('Failed'); } };
  const openFile = async () => { try { await openTextbook(book.id); } catch (e) { toast.error(errMsg(e, 'Could not open the file')); } };

  const drafts = data.questions.filter(q => q.status !== 'published').length;
  const btn = (bg, disabled) => ({ padding: '8px 14px', borderRadius: 'var(--r-lg)', border: 'none', background: disabled ? 'var(--bg-raised)' : bg, color: disabled ? 'var(--text-muted)' : '#fff', fontWeight: 700, fontSize: 13, cursor: disabled ? 'not-allowed' : 'pointer' });

  return (
    <div style={{ marginBottom: 16, padding: 12, background: 'var(--bg-raised)', borderRadius: 'var(--r)' }}>
      <label style={labelS}>Prepare for students</label>
      <div style={{ padding: 10, background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', marginBottom: 14 }}>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 }}>
          One click: writes the summary, creates checked practice questions, and publishes both so students can read the book, read the summary and attempt the questions.
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <button onClick={startPrepare} disabled={job?.status === 'running'}
            style={{ padding: '9px 16px', borderRadius: 'var(--r-lg)', border: 'none', background: job?.status === 'running' ? 'var(--bg-raised)' : 'var(--brand-light)', color: job?.status === 'running' ? 'var(--text-muted)' : '#fff', fontWeight: 800, fontSize: 13, cursor: job?.status === 'running' ? 'not-allowed' : 'pointer' }}>
            {job?.status === 'running' ? '⏳ Working…' : '🚀 Prepare for students'}
          </button>
          <select style={{ ...inputS, width: 'auto' }} value={count} onChange={e => setCount(Number(e.target.value))}>
            {[10, 15, 20, 30].map(n => <option key={n} value={n}>{n} questions</option>)}
          </select>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={autoPublish} onChange={e => setAutoPublish(e.target.checked)} /> Publish automatically
          </label>
        </div>
        {job && job.status !== 'idle' && (
          <div style={{ marginTop: 10, fontSize: 12.5 }}>
            {job.status === 'running' && <p style={{ color: 'var(--text-secondary)' }}>⏳ {job.step} (you can leave this page; it keeps running)</p>}
            {job.status === 'waiting' && (
              <p style={{ color: 'var(--warning)', fontWeight: 700 }}>
                ⏳ The AI limit was reached. This will finish by itself around {job.waiting_until ? new Date(job.waiting_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'later'}.
                {job.summary ? ' The summary is already done.' : ''} You can leave this page.
              </p>
            )}
            {job.status === 'done' && (
              <p style={{ color: 'var(--success)', fontWeight: 700 }}>
                ✅ Done{job.summary ? ' · summary ready' : ''}{job.questions ? ` · ${job.questions} question${job.questions !== 1 ? 's' : ''}` : ''}{job.publish ? ' · published to students' : ' · saved as drafts'}
              </p>
            )}
            {job.status === 'failed' && <p style={{ color: 'var(--danger)', fontWeight: 700 }}>❌ {job.error}</p>}
            {job.summary_error && <p style={{ color: 'var(--danger)' }}>Summary: {job.summary_error}</p>}
            {job.questions_error && <p style={{ color: 'var(--danger)' }}>Questions: {job.questions_error}</p>}
          </div>
        )}
      </div>

      <label style={labelS}>AI study tools (manual)</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
        <select style={{ ...inputS, width: 'auto', minWidth: 150 }} value={scope} onChange={e => setScope(e.target.value)}>
          <option value="">Whole book</option>
          {chapters.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
        <button onClick={doSummary} disabled={!!busy} style={btn('var(--brand-light)', !!busy)}>
          {busy === 'summary' ? 'Writing…' : '📝 Summary'}
        </button>
        <select style={{ ...inputS, width: 'auto' }} value={count} onChange={e => setCount(Number(e.target.value))} disabled={!!busy}>
          {[5, 10, 15, 20, 30].map(n => <option key={n} value={n}>{n} questions</option>)}
        </select>
        <button onClick={doQuestions} disabled={!!busy} style={btn('var(--success)', !!busy)}>
          {busy === 'questions' ? 'Working…' : '🧠 Possible Questions'}
        </button>
        <button onClick={openFile} style={{ ...btn('var(--bg-surface)'), color: 'var(--text-secondary)', border: '1px solid var(--border)' }}>📂 Open file</button>
      </div>
      <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 10 }}>
        Both need the book's text to be extracted (PDF/DOCX/TXT). Nothing reaches students until you publish it. Questions that quote the book wrongly are thrown away automatically.
      </p>

      {/* Summary */}
      {current && (
        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
            <label style={{ ...labelS, marginBottom: 0 }}>
              Summary {scope ? '(chapter)' : '(whole book)'} · {current.published ? '✅ visible to students' : '🔒 draft'}
            </label>
          </div>
          <textarea value={draftText} onChange={e => setDraftText(e.target.value)} rows={10}
            style={{ ...inputS, resize: 'vertical', lineHeight: 1.5 }} />
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button onClick={() => saveSummary()} style={btn('var(--brand-light)')}>Save edits</button>
            {current.published
              ? <button onClick={() => saveSummary(false)} style={{ ...btn('var(--bg-surface)'), color: 'var(--text-secondary)', border: '1px solid var(--border)' }}>Hide from students</button>
              : <button onClick={() => saveSummary(true)} style={btn('var(--success)')}>Publish to students</button>}
          </div>
        </div>
      )}

      {/* Possible questions */}
      {data.questions.length > 0 && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <label style={{ ...labelS, marginBottom: 0, cursor: 'pointer' }} onClick={() => setShowQs(v => !v)}>
              Possible questions ({data.questions.length}) {showQs ? '▾' : '▸'}
            </label>
            {drafts > 0 && <button onClick={publishAll} style={btn('var(--success)')}>Publish all {drafts} draft{drafts !== 1 ? 's' : ''}</button>}
          </div>
          {showQs && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 420, overflowY: 'auto' }}>
              {data.questions.map((q, i) => (
                <div key={q.id} style={{ padding: 10, background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)' }}>
                  <p style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>{i + 1}. {q.question_text}</p>
                  {q.options.map((o, k) => (
                    <p key={k} style={{ fontSize: 12.5, padding: '2px 0', color: o === q.correct_answer ? 'var(--success)' : 'var(--text-secondary)', fontWeight: o === q.correct_answer ? 700 : 400 }}>
                      {String.fromCharCode(65 + k)}. {o}{o === q.correct_answer ? '  ✓' : ''}
                    </p>
                  ))}
                  {q.explanation && <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>💡 {q.explanation}</p>}
                  {q.evidence && <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4, fontStyle: 'italic' }}>From the book: "{q.evidence}"</p>}
                  <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'center' }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: q.status === 'published' ? 'var(--success)' : 'var(--text-muted)' }}>{q.status === 'published' ? '✅ Published' : '🔒 Draft'}</span>
                    <button onClick={() => setStatus(q, q.status === 'published' ? 'draft' : 'published')} style={{ background: 'none', border: 'none', color: 'var(--brand-light)', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                      {q.status === 'published' ? 'Unpublish' : 'Publish'}
                    </button>
                    <button onClick={() => del(q)} style={{ background: 'none', border: 'none', color: 'var(--danger)', fontSize: 12, cursor: 'pointer' }}>Delete</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ChapterRow({ chapter, onDelete, onLinked }) {
  const [subjectPicker, setSubjectPicker] = useState(false);
  const [examBodies, setExamBodies] = useState([]);
  const [examinations, setExaminations] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [topics, setTopics] = useState([]);
  const [selectedBody, setSelectedBody] = useState('');
  const [selectedExam, setSelectedExam] = useState('');
  const [selectedSubject, setSelectedSubject] = useState('');
  const [checkedTopics, setCheckedTopics] = useState(new Set(chapter.linked_topic_ids || []));
  const [saving, setSaving] = useState(false);

  const openPicker = () => {
    setSubjectPicker(true);
    if (examBodies.length === 0) syllabusAPI.examBodies().then(r => setExamBodies(r.data.exam_bodies || []));
  };

  useEffect(() => { if (selectedBody) syllabusAPI.examinations(selectedBody).then(r => setExaminations(r.data.examinations || [])); }, [selectedBody]);
  useEffect(() => { if (selectedExam) syllabusAPI.subjects(selectedExam).then(r => setSubjects(r.data.subjects || [])); }, [selectedExam]);
  useEffect(() => { if (selectedSubject) syllabusAPI.topics(selectedSubject).then(r => setTopics(r.data.topics || [])); }, [selectedSubject]);

  const toggle = (topicId) => setCheckedTopics(prev => {
    const next = new Set(prev);
    next.has(topicId) ? next.delete(topicId) : next.add(topicId);
    return next;
  });

  const save = async () => {
    setSaving(true);
    try {
      await textbookAPI.setChapterTopics(chapter.id, [...checkedTopics]);
      toast.success('Topics linked');
      onLinked();
    } catch { toast.error('Failed to save topic links'); }
    finally { setSaving(false); }
  };

  return (
    <div style={{ padding: 10, background: 'var(--bg-raised)', borderRadius: 'var(--r)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <p style={{ fontWeight: 700, fontSize: 13 }}>{chapter.title}{chapter.start_page ? ` (p.${chapter.start_page})` : ''}</p>
          <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {chapter.linked_topic_ids?.length || 0} topic{chapter.linked_topic_ids?.length !== 1 ? 's' : ''} linked
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button onClick={openPicker} style={{ background: 'none', border: 'none', color: 'var(--brand-light)', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>Map Topics</button>
          <button onClick={onDelete} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 12, cursor: 'pointer' }}>✕</button>
        </div>
      </div>

      {subjectPicker && (
        <div style={{ marginTop: 10, padding: 10, background: 'var(--bg-surface)', borderRadius: 'var(--r)', border: '1px solid var(--border)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 10 }}>
            <select style={inputS} value={selectedBody} onChange={e => setSelectedBody(e.target.value)}>
              <option value="">Exam body…</option>
              {examBodies.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <select style={inputS} value={selectedExam} onChange={e => setSelectedExam(e.target.value)} disabled={!selectedBody}>
              <option value="">Examination…</option>
              {examinations.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
            <select style={inputS} value={selectedSubject} onChange={e => setSelectedSubject(e.target.value)} disabled={!selectedExam}>
              <option value="">Subject…</option>
              {subjects.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          {topics.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
              {topics.map(t => (
                <label key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 8px', background: checkedTopics.has(t.id) ? 'color-mix(in srgb, var(--brand-light) 15%, transparent)' : 'var(--bg-raised)', borderRadius: 'var(--r-full)', fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" checked={checkedTopics.has(t.id)} onChange={() => toggle(t.id)} />
                  {t.name}
                </label>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={save} disabled={saving} style={{ padding: '6px 14px', borderRadius: 'var(--r-lg)', border: 'none', background: 'var(--success)', color: '#fff', fontWeight: 700, fontSize: 12, cursor: 'pointer' }}>
              {saving ? 'Saving…' : 'Save Links'}
            </button>
            <button onClick={() => setSubjectPicker(false)} style={{ padding: '6px 14px', borderRadius: 'var(--r-lg)', border: '1px solid var(--border)', background: 'none', color: 'var(--text-secondary)', fontSize: 12, cursor: 'pointer' }}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
}
