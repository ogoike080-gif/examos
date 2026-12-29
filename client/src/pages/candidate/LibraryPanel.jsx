import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { textbookAPI, openTextbook } from '../../utils/api';

const cardS = { background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--r-xl)', padding: '16px' };
const tabS = (on) => ({ padding: '7px 14px', borderRadius: 'var(--r-full)', border: 'none', fontWeight: 700, fontSize: 13, cursor: 'pointer',
  background: on ? 'var(--brand-light)' : 'var(--bg-raised)', color: on ? '#fff' : 'var(--text-secondary)' });

// Student "Library": read books, see summaries, and test yourself on the
// questions the teacher published. Lives on the Study tab.
export default function LibraryPanel() {
  const navigate = useNavigate();
  const [books, setBooks] = useState(null);
  const [openId, setOpenId] = useState(null);

  useEffect(() => {
    textbookAPI.library().then(r => setBooks(r.data.books || [])).catch(() => setBooks([]));
  }, []);

  if (books === null || books.length === 0) return null;   // nothing uploaded yet: show nothing

  if (openId) return <BookView id={openId} onBack={() => setOpenId(null)} navigate={navigate} />;

  return (
    <div>
      <p style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: 10 }}>📚 Library: books, summaries and practice</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
        {books.map(b => (
          <div key={b.id} style={{ ...cardS, cursor: 'pointer' }} onClick={() => setOpenId(b.id)}>
            <div style={{ fontSize: 26, marginBottom: 6 }}>{b.locked ? '🔒' : '📖'}</div>
            <p style={{ fontWeight: 800, fontSize: 15 }}>{b.title}</p>
            {b.author && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{b.author}</p>}
            <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8 }}>
              {b.locked ? `Unlock ${b.exam_body_name || 'the exam'} to read` : [
                b.summary_count ? 'Summary' : null,
                b.question_count ? `${b.question_count} practice questions` : null,
                'Read book',
              ].filter(Boolean).join(' · ')}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

function BookView({ id, onBack, navigate }) {
  const [data, setData] = useState(null);
  const [locked, setLocked] = useState(null);
  const [tab, setTab] = useState('summary');

  useEffect(() => {
    textbookAPI.libraryBook(id).then(r => {
      setData(r.data);
      setTab(r.data.summaries.length ? 'summary' : r.data.questions.length ? 'questions' : 'chapters');
    }).catch(e => {
      if (e.response?.status === 402) setLocked(e.response.data);
      else toast.error('Could not open this book');
    });
  }, [id]);

  const read = async (page) => {
    try { await openTextbook(id, page); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not open the book'); }
  };

  const back = <button onClick={onBack} style={{ background: 'none', border: 'none', color: 'var(--brand-light)', fontWeight: 700, fontSize: 13, cursor: 'pointer', marginBottom: 10 }}>← Back to Library</button>;

  if (locked) return (
    <div>{back}
      <div style={cardS}>
        <p style={{ fontWeight: 800, marginBottom: 6 }}>🔒 {locked.error || 'This book is locked'}</p>
        <button onClick={() => navigate('/exam/billing')} style={{ padding: '10px 18px', borderRadius: 'var(--r-lg)', border: 'none', background: 'var(--brand-light)', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>Unlock now</button>
      </div>
    </div>
  );
  if (!data) return <div>{back}<p style={{ color: 'var(--text-muted)' }}>Loading…</p></div>;

  return (
    <div>{back}
      <div style={cardS}>
        <h2 style={{ fontSize: '1.15rem' }}>{data.book.title}</h2>
        {data.book.author && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{data.book.author}</p>}
        {data.book.description && <p style={{ fontSize: 13, marginTop: 6 }}>{data.book.description}</p>}
        <button onClick={() => read()} style={{ marginTop: 12, padding: '10px 18px', borderRadius: 'var(--r-lg)', border: 'none', background: 'var(--brand-light)', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>
          📖 Read the book
        </button>
        <div style={{ display: 'flex', gap: 8, margin: '16px 0 12px', flexWrap: 'wrap' }}>
          <button style={tabS(tab === 'summary')} onClick={() => setTab('summary')}>📝 Summary</button>
          <button style={tabS(tab === 'questions')} onClick={() => setTab('questions')}>🧠 Practice ({data.questions.length})</button>
          <button style={tabS(tab === 'chapters')} onClick={() => setTab('chapters')}>📑 Chapters</button>
        </div>

        {tab === 'summary' && (data.summaries.length === 0
          ? <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No summary has been published for this book yet.</p>
          : data.summaries.map((s, i) => (
            <div key={i} style={{ marginBottom: 16 }}>
              {s.scope !== 'book' && <p style={{ fontWeight: 800, fontSize: 13, marginBottom: 4 }}>Chapter: {s.chapter_title}</p>}
              <p style={{ fontSize: 14, lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>{s.summary}</p>
            </div>
          )))}

        {tab === 'questions' && <Practice questions={data.questions} />}

        {tab === 'chapters' && (data.chapters.length === 0
          ? <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No chapters listed. Use "Read the book" to open the whole file.</p>
          : data.chapters.map(c => (
            <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
              <span style={{ fontSize: 13 }}>{c.title}{c.start_page ? ` (p.${c.start_page})` : ''}</span>
              <button onClick={() => read(c.start_page)} style={{ background: 'none', border: 'none', color: 'var(--brand-light)', fontWeight: 700, fontSize: 12, cursor: 'pointer' }}>Read →</button>
            </div>
          )))}
      </div>
    </div>
  );
}

// Self-check: tap an answer, see right/wrong and the explanation at once.
function Practice({ questions }) {
  const [picked, setPicked] = useState({});
  if (!questions.length) return <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No practice questions have been published for this book yet.</p>;
  const answered = Object.keys(picked).length;
  const correct = questions.filter(q => picked[q.id] === q.correct_answer).length;
  return (
    <div>
      <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>Score so far: {correct} / {answered} answered ({questions.length} questions)</p>
      {questions.map((q, i) => {
        const p = picked[q.id];
        return (
          <div key={q.id} style={{ marginBottom: 16, paddingBottom: 14, borderBottom: '1px solid var(--border)' }}>
            <p style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>{i + 1}. {q.question_text}</p>
            {q.options.map((o, k) => {
              const isRight = o === q.correct_answer, isPicked = p === o;
              const bg = p === undefined ? 'var(--bg-raised)' : isRight ? 'color-mix(in srgb, var(--success) 18%, transparent)' : isPicked ? 'color-mix(in srgb, var(--danger) 18%, transparent)' : 'var(--bg-raised)';
              return (
                <button key={k} disabled={p !== undefined} onClick={() => setPicked(m => ({ ...m, [q.id]: o }))}
                  style={{ display: 'block', width: '100%', textAlign: 'left', padding: '9px 12px', marginBottom: 6, borderRadius: 'var(--r)', border: '1px solid var(--border)', background: bg, color: 'var(--text-primary)', fontSize: 13.5, cursor: p === undefined ? 'pointer' : 'default', fontFamily: 'inherit' }}>
                  {String.fromCharCode(65 + k)}. {o}{p !== undefined && isRight ? '  ✓' : ''}
                </button>
              );
            })}
            {p !== undefined && q.explanation && <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>💡 {q.explanation}</p>}
          </div>
        );
      })}
    </div>
  );
}
