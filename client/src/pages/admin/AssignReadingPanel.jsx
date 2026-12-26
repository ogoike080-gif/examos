import React, { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { assignmentAPI, candidateAPI } from '../../utils/api';
import Button from '../../components/shared/Button';

const labelS = { display:'block', fontSize:11, fontWeight:700, color:'var(--text-muted)', textTransform:'uppercase', letterSpacing:'0.06em', marginBottom:5 };
const inputS = { width:'100%', padding:'8px 12px', borderRadius:8, border:'1px solid var(--border-md)', background:'var(--bg-raised)', color:'var(--text-primary)', fontFamily:'var(--font-body)', fontSize:13, outline:'none' };
const cardS = { background:'var(--bg-surface)', border:'1px solid var(--border)', borderRadius:'var(--r-lg)', padding:18, marginBottom:16 };
const thS = { padding:'10px 14px', textAlign:'left', fontSize:10, fontWeight:700, color:'var(--text-muted)', textTransform:'uppercase', letterSpacing:'0.07em', borderBottom:'1px solid var(--border)', background:'var(--bg-base)' };
const tdS = { padding:'10px 14px', borderTop:'1px solid var(--border)', fontSize:13, verticalAlign:'middle' };

// Admin: assign syllabus topics (any exam body) for students to read/practise.
export default function AssignReadingPanel({ classes = [] }) {
  const [bodies, setBodies] = useState([]);
  const [loadingOpts, setLoadingOpts] = useState(true);
  const [bodyId, setBodyId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [picked, setPicked] = useState({}); // topicId -> { name, subject, body, count }

  const [who, setWho] = useState('class'); // class | students | all
  const [className, setClassName] = useState('');
  const [studentSearch, setStudentSearch] = useState('');
  const [studentList, setStudentList] = useState([]);
  const [chosenStudents, setChosenStudents] = useState({}); // id -> name
  const [note, setNote] = useState('');
  const [due, setDue] = useState('');
  const [saving, setSaving] = useState(false);

  const [assignments, setAssignments] = useState([]);
  const [loadingList, setLoadingList] = useState(true);

  const loadList = async () => {
    setLoadingList(true);
    try { const r = await assignmentAPI.list(); setAssignments(r.data.assignments || []); }
    catch { /* leave empty */ }
    finally { setLoadingList(false); }
  };

  useEffect(() => {
    assignmentAPI.options()
      .then(r => {
        const b = r.data.bodies || [];
        setBodies(b);
        if (b[0]) { setBodyId(b[0].id); setSubjectId(b[0].subjects[0]?.id || ''); }
      })
      .catch(err => toast.error(err.response?.data?.error || "Couldn't load the syllabus"))
      .finally(() => setLoadingOpts(false));
    loadList();
  }, []);

  // student search (debounced)
  useEffect(() => {
    if (who !== 'students') return;
    const t = setTimeout(() => {
      candidateAPI.list({ search: studentSearch || undefined, limit: 60 })
        .then(r => setStudentList(r.data.candidates || []))
        .catch(() => setStudentList([]));
    }, 250);
    return () => clearTimeout(t);
  }, [who, studentSearch]);

  const body = bodies.find(b => b.id === bodyId);
  const subject = body?.subjects.find(s => s.id === subjectId);
  const pickedIds = Object.keys(picked);
  const studentCount = Object.keys(chosenStudents).length;

  const toggleTopic = (t) => setPicked(p => {
    const n = { ...p };
    if (n[t.id]) delete n[t.id];
    else n[t.id] = { name: t.name, subject: subject.name, body: body.code, count: t.question_count };
    return n;
  });
  const selectAllWithQuestions = () => setPicked(p => {
    const n = { ...p };
    subject.topics.filter(t => t.question_count > 0).forEach(t => { n[t.id] = { name: t.name, subject: subject.name, body: body.code, count: t.question_count }; });
    return n;
  });
  const clearSubject = () => setPicked(p => {
    const n = { ...p };
    subject.topics.forEach(t => delete n[t.id]);
    return n;
  });

  const canSubmit = pickedIds.length > 0 && (
    (who === 'all') || (who === 'class' && className) || (who === 'students' && studentCount > 0)
  );

  const submit = async () => {
    setSaving(true);
    try {
      const payload = { topic_ids: pickedIds, note: note.trim() || undefined, due_date: due || undefined };
      if (who === 'all') payload.all_students = true;
      if (who === 'class') payload.class_name = className;
      if (who === 'students') payload.student_ids = Object.keys(chosenStudents);
      const r = await assignmentAPI.create(payload);
      toast.success(`Assigned ${r.data.topics} topic(s) to ${r.data.students} student(s)`);
      setPicked({}); setNote(''); setDue('');
      loadList();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not assign');
    } finally { setSaving(false); }
  };

  const remove = async (id) => {
    try { await assignmentAPI.remove(id); setAssignments(a => a.filter(x => x.id !== id)); }
    catch (err) { toast.error(err.response?.data?.error || 'Could not remove'); }
  };

  const statusOf = (a) => {
    if (a.progress_status === 'completed') return { t: 'Completed', c: '#16A34A' };
    if (a.progress_status === 'in_progress' || a.started_at) return { t: 'Started', c: '#D97706' };
    return { t: 'Not started', c: 'var(--text-muted)' };
  };

  const topicRow = useMemo(() => subject?.topics || [], [subject]);

  return (
    <div>
      {/* STEP 1 — topics */}
      <div style={cardS}>
        <div style={{ fontWeight:800, marginBottom:4 }}>1. Choose topics from the syllabus</div>
        <div style={{ fontSize:12.5, color:'var(--text-secondary)', marginBottom:14 }}>
          Topics come from each exam body's syllabus. The number beside a topic is how many questions are installed for it.
        </div>
        {loadingOpts && <div style={{ fontSize:13 }}>Loading syllabus…</div>}
        {!loadingOpts && bodies.length === 0 && (
          <div style={{ fontSize:13, color:'var(--text-secondary)' }}>
            No syllabus topics yet. Add them in Exam Body Manager (or seed the syllabus), then come back.
          </div>
        )}
        {bodies.length > 0 && (
          <>
            <div style={{ display:'flex', gap:8, flexWrap:'wrap', marginBottom:12 }}>
              {bodies.map(b => (
                <button key={b.id} onClick={() => { setBodyId(b.id); setSubjectId(b.subjects[0]?.id || ''); }}
                  style={{ padding:'6px 14px', borderRadius:20, cursor:'pointer', fontSize:12.5, fontWeight:700,
                    border:'1px solid var(--border-md)',
                    background: bodyId === b.id ? 'var(--accent)' : 'var(--bg-raised)',
                    color: bodyId === b.id ? '#000' : 'var(--text-secondary)' }}>{b.code}</button>
              ))}
            </div>
            {body && (
              <select value={subjectId} onChange={e => setSubjectId(e.target.value)} style={{ ...inputS, maxWidth:340, marginBottom:12 }}>
                {body.subjects.map(s => <option key={s.id} value={s.id}>{s.name} ({s.topics.length} topics)</option>)}
              </select>
            )}
            {subject && (
              <>
                <div style={{ display:'flex', gap:8, marginBottom:10 }}>
                  <Button size="sm" variant="ghost" onClick={selectAllWithQuestions}>Select all with questions</Button>
                  <Button size="sm" variant="ghost" onClick={clearSubject}>Clear this subject</Button>
                </div>
                <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(260px,1fr))', gap:8, maxHeight:340, overflowY:'auto' }}>
                  {topicRow.map(t => {
                    const on = !!picked[t.id];
                    return (
                      <label key={t.id} style={{ display:'flex', alignItems:'center', gap:10, padding:'9px 12px', borderRadius:10, cursor:'pointer',
                        border:`1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--bg-raised)' : 'transparent' }}>
                        <input type="checkbox" checked={on} onChange={() => toggleTopic(t)} />
                        <span style={{ flex:1, fontSize:13 }}>{t.name}</span>
                        <span title={t.question_count ? `${t.question_count} questions installed` : 'No questions installed for this topic yet'}
                          style={{ fontSize:11, fontWeight:700, padding:'2px 8px', borderRadius:10,
                            background: t.question_count ? 'rgba(22,163,74,0.15)' : 'rgba(220,38,38,0.12)',
                            color: t.question_count ? '#16A34A' : '#DC2626' }}>
                          {t.question_count ? `${t.question_count} Qs` : 'no Qs'}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </>
            )}
            {pickedIds.length > 0 && (
              <div style={{ marginTop:12, fontSize:12.5, color:'var(--text-secondary)' }}>
                <b>{pickedIds.length}</b> topic(s) selected: {Object.values(picked).slice(0, 6).map(p => `${p.name} (${p.body})`).join(', ')}{pickedIds.length > 6 ? '…' : ''}
              </div>
            )}
          </>
        )}
      </div>

      {/* STEP 2 — students */}
      <div style={cardS}>
        <div style={{ fontWeight:800, marginBottom:10 }}>2. Who should read them?</div>
        <div style={{ display:'flex', gap:8, marginBottom:12, flexWrap:'wrap' }}>
          {[['class','A whole class'],['students','Chosen students'],['all','All students']].map(([k, l]) => (
            <button key={k} onClick={() => setWho(k)} style={{ padding:'6px 14px', borderRadius:20, cursor:'pointer', fontSize:12.5, fontWeight:700,
              border:'1px solid var(--border-md)', background: who === k ? 'var(--accent)' : 'var(--bg-raised)', color: who === k ? '#000' : 'var(--text-secondary)' }}>{l}</button>
          ))}
        </div>
        {who === 'class' && (
          <select value={className} onChange={e => setClassName(e.target.value)} style={{ ...inputS, maxWidth:260 }}>
            <option value="">Select a class…</option>
            {classes.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        )}
        {who === 'all' && <div style={{ fontSize:12.5, color:'var(--text-secondary)' }}>Every active student will get these topics.</div>}
        {who === 'students' && (
          <>
            <input placeholder="Search name, email or reg. number…" value={studentSearch} onChange={e => setStudentSearch(e.target.value)} style={{ ...inputS, maxWidth:320, marginBottom:10 }} />
            <div style={{ maxHeight:220, overflowY:'auto', border:'1px solid var(--border)', borderRadius:10 }}>
              {studentList.length === 0 && <div style={{ padding:12, fontSize:13, color:'var(--text-muted)' }}>No students found.</div>}
              {studentList.map(s => (
                <label key={s.id} style={{ display:'flex', gap:10, alignItems:'center', padding:'8px 12px', borderTop:'1px solid var(--border)', cursor:'pointer', fontSize:13 }}>
                  <input type="checkbox" checked={!!chosenStudents[s.id]}
                    onChange={() => setChosenStudents(c => { const n = { ...c }; if (n[s.id]) delete n[s.id]; else n[s.id] = s.full_name; return n; })} />
                  <span style={{ flex:1 }}>{s.full_name}</span>
                  <span style={{ color:'var(--text-muted)', fontSize:12 }}>{s.class_name || ''}</span>
                </label>
              ))}
            </div>
            <div style={{ fontSize:12.5, color:'var(--text-secondary)', marginTop:8 }}>{studentCount} student(s) selected</div>
          </>
        )}
      </div>

      {/* STEP 3 — details + submit */}
      <div style={cardS}>
        <div style={{ fontWeight:800, marginBottom:10 }}>3. Add a note and deadline (optional)</div>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 180px', gap:12, marginBottom:14 }}>
          <div>
            <label style={labelS}>Note to students</label>
            <input value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder="e.g. Read this before Friday's test" style={inputS} />
          </div>
          <div>
            <label style={labelS}>Due date</label>
            <input type="date" value={due} onChange={e => setDue(e.target.value)} style={inputS} />
          </div>
        </div>
        <Button onClick={submit} loading={saving} disabled={!canSubmit}>
          📚 Assign Reading{pickedIds.length ? ` (${pickedIds.length} topic${pickedIds.length > 1 ? 's' : ''})` : ''}
        </Button>
      </div>

      {/* Existing assignments */}
      <div style={{ ...cardS, padding:0, overflow:'hidden' }}>
        <div style={{ padding:'14px 18px', fontWeight:800 }}>Recent assignments</div>
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse' }}>
            <thead><tr>{['Student','Class','Topic','Exam','Due','Status',''].map(h => <th key={h} style={thS}>{h}</th>)}</tr></thead>
            <tbody>
              {loadingList && <tr><td colSpan={7} style={{ ...tdS, textAlign:'center' }}>Loading…</td></tr>}
              {!loadingList && assignments.length === 0 && <tr><td colSpan={7} style={{ ...tdS, textAlign:'center', color:'var(--text-muted)' }}>Nothing assigned yet.</td></tr>}
              {assignments.map(a => {
                const st = statusOf(a);
                return (
                  <tr key={a.id}>
                    <td style={tdS}>{a.student_name}</td>
                    <td style={tdS}>{a.class_name || '—'}</td>
                    <td style={tdS}>{a.topic_name}<div style={{ fontSize:11, color:'var(--text-muted)' }}>{a.subject_name}</div></td>
                    <td style={tdS}>{a.exam_body}</td>
                    <td style={tdS}>{a.due_date ? String(a.due_date).slice(0, 10) : '—'}</td>
                    <td style={{ ...tdS, color: st.c, fontWeight:700 }}>{st.t}</td>
                    <td style={tdS}><Button size="xs" variant="danger" onClick={() => remove(a.id)}>Remove</Button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
