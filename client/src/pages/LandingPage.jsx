import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { ThemeToggle } from '../components/ThemeProvider';

const STATS = [
  { val:'10,000+', label:'Students',    icon:'👥' },
  { val:'50,000+', label:'Questions',   icon:'📚' },
  { val:'500+',    label:'Schools',     icon:'🏫' },
  { val:'98%',     label:'Pass Rate',   icon:'🎯' },
];

const PRODUCTS = [
  { icon:'🤖', name:'StudyNavo AI',         desc:'Your personal AI tutor.' },
  { icon:'📚', name:'StudyNavo Library',    desc:'WAEC, NECO, JAMB and GCE learning resources.' },
  { icon:'📝', name:'StudyNavo CBT',        desc:'Realistic computer-based examination simulations.' },
  { icon:'🧠', name:'StudyNavo Tutor',      desc:'AI explanations for difficult questions.' },
  { icon:'📊', name:'StudyNavo Analytics',  desc:'Performance tracking and weak-topic identification.' },
  { icon:'🎯', name:'StudyNavo Coach',      desc:'Personalised study plans.' },
  { icon:'🎓', name:'StudyNavo Admissions', desc:'JAMB score guidance, university information and admission planning.' },
  { icon:'🏆', name:'StudyNavo Challenge',  desc:'Competitions, leaderboards and rewards.' },
  { icon:'👨‍👩‍👧', name:'StudyNavo Parent', desc:'Parents can monitor their child\'s study progress.' },
];

const FEATURES = [
  { icon:'🤖', title:'AI Study Assistant',     desc:'Get instant explanations, hints, and personalized study plans powered by Claude AI.' },
  { icon:'⚡', title:'Lightning Fast Engine',  desc:'Questions load instantly. No page reloads. Auto-save. Resume after network failure.' },
  { icon:'📊', title:'Deep Analytics',         desc:'Track your performance, identify weak areas, and see your improvement over time.' },
  { icon:'🏆', title:'Gamification',           desc:'Earn XP, unlock badges, maintain streaks, and compete on the leaderboard.' },
  { icon:'📱', title:'Mobile First',           desc:'Works perfectly on any device. Install as an app for offline exam practice.' },
  { icon:'🎓', title:'All Nigerian Exams',     desc:'WAEC, JAMB, NECO, NABTEB, Post-UTME, and custom school exams supported.' },
];

const SUBJECTS = [
  { name:'Mathematics',         icon:'📐', color:'#4F6EF7' },
  { name:'English Language',    icon:'📝', color:'#10B981' },
  { name:'Physics',             icon:'⚛️',  color:'#3B82F6' },
  { name:'Chemistry',           icon:'🧪', color:'#EF4444' },
  { name:'Biology',             icon:'🧬', color:'#22C55E' },
  { name:'Economics',           icon:'📈', color:'#F59E0B' },
  { name:'Government',          icon:'🏛️',  color:'#8B5CF6' },
  { name:'Literature',          icon:'📖', color:'#EC4899' },
  { name:'Geography',           icon:'🌍', color:'#06B6D4' },
  { name:'Computer Science',    icon:'💻', color:'#4F6EF7' },
  { name:'Accounting',          icon:'🧮', color:'#F97316' },
  { name:'Agricultural Science',icon:'🌾', color:'#84CC16' },
];

// ── FESTIVE FALL: tiny Christmas objects + a faint "Welcome 2027" drifting down ──
// Shows itself 1 Dec to 15 Jan and then switches off by itself. Respects
// "reduce motion", pauses when the tab is hidden, and never blocks taps/clicks.
const FESTIVE_ON = (() => { const d = new Date(); return d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 15); })();
const OBJECTS = ['❄️', '❄', '🎄', '🎁', '⭐', '🔔', '🎊', '✨', '🍬', '🦌'];
const WELCOME = ['Welcome 2027', '🎆 2027', 'Happy New Year', '2027 ✨'];

function FestiveFall() {
  const ref = React.useRef(null);
  useEffect(() => {
    if (!FESTIVE_ON) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = ref.current; if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let w = 0, h = 0, raf = 0, last = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const resize = () => {
      w = window.innerWidth; h = window.innerHeight;
      canvas.width = w * dpr; canvas.height = h * dpr;
      canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    const small = w < 600;
    const rnd = (a, b) => a + Math.random() * (b - a);
    const make = (initial) => {
      const r = Math.random();
      let kind = 'object';
      if (r > 0.9) kind = 'welcome';        // ~10%: faint New Year text
      else if (r > 0.7) kind = 'confetti';  // ~20%: tiny coloured confetti
      const it = {
        kind, x: rnd(0, w), y: initial ? rnd(-h, h) : rnd(-60, -10),
        vy: rnd(18, 48), sway: rnd(8, 26), phase: rnd(0, 6.28), freq: rnd(0.5, 1.4),
        rot: rnd(0, 6.28), vr: rnd(-1.2, 1.2),
      };
      if (kind === 'object') { it.ch = OBJECTS[(Math.random() * OBJECTS.length) | 0]; it.size = rnd(10, 19); it.alpha = rnd(0.55, 0.9); }
      if (kind === 'confetti') { it.col = ['#ff5a5f', '#ffd166', '#06d6a0', '#4cc9f0', '#c77dff'][(Math.random() * 5) | 0]; it.size = rnd(3, 6); it.alpha = rnd(0.6, 0.9); }
      if (kind === 'welcome') { it.ch = WELCOME[(Math.random() * WELCOME.length) | 0]; it.size = rnd(13, 22); it.alpha = rnd(0.16, 0.3); it.vy = rnd(12, 26); it.sway = rnd(6, 14); }
      return it;
    };
    const N = small ? 34 : 64;
    const items = Array.from({ length: N }, () => make(true));

    const frame = (t) => {
      raf = requestAnimationFrame(frame);
      if (document.hidden) { last = t; return; }
      const dt = Math.min(0.05, (t - last) / 1000 || 0.016); last = t;
      ctx.clearRect(0, 0, w, h);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        it.y += it.vy * dt; it.phase += it.freq * dt; it.rot += it.vr * dt;
        const x = it.x + Math.sin(it.phase) * it.sway;
        if (it.y > h + 30) { items[i] = make(false); continue; }
        ctx.globalAlpha = it.alpha;
        if (it.kind === 'confetti') {
          ctx.save(); ctx.translate(x, it.y); ctx.rotate(it.rot);
          ctx.fillStyle = it.col; ctx.fillRect(-it.size / 2, -it.size / 4, it.size, it.size / 2); ctx.restore();
        } else if (it.kind === 'welcome') {
          ctx.save(); ctx.translate(x, it.y); ctx.rotate(Math.sin(it.phase) * 0.12);
          ctx.font = `800 ${it.size}px system-ui, sans-serif`; ctx.textAlign = 'center';
          ctx.fillStyle = '#8aa4ff'; ctx.fillText(it.ch, 0, 0); ctx.restore();
        } else {
          ctx.save(); ctx.translate(x, it.y); ctx.rotate(Math.sin(it.phase) * 0.35);
          ctx.font = `${it.size}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(it.ch, 0, 0); ctx.restore();
        }
      }
      ctx.globalAlpha = 1;
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize); };
  }, []);
  if (!FESTIVE_ON) return null;
  return <canvas ref={ref} aria-hidden="true" style={{ position: 'fixed', top: 0, left: 0, zIndex: 1, pointerEvents: 'none' }} />;
}

export default function LandingPage() {
  const navigate = useNavigate();
  // Everyone goes straight to practice. Guests get the free trial there
  // (5 questions), then the payment page; login comes after payment.
  const goPractice = (path = '/study') => navigate(path);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 60);
    window.addEventListener('scroll', onScroll);
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  return (
    <div style={{ minHeight:'100dvh', background:'var(--bg-base)', overflowX:'hidden' }}>
      <FestiveFall />

      {/* ── NAVBAR ── */}
      <nav style={{
        position:'fixed', top:0, left:0, right:0, zIndex:100,
        height:60, display:'flex', alignItems:'center', justifyContent:'space-between',
        padding:'0 24px',
        background: scrolled ? 'var(--bg-glass)' : 'transparent',
        backdropFilter: scrolled ? 'blur(20px)' : 'none',
        WebkitBackdropFilter: scrolled ? 'blur(20px)' : 'none',
        borderBottom: scrolled ? '1px solid var(--border)' : 'none',
        transition:'all 0.3s ease',
      }}>
        <div style={{ display:'flex', alignItems:'center', gap:10 }}>
          <div style={{ width:32, height:32, borderRadius:9, background:'linear-gradient(135deg,#3B4FD9,#7C93FA)', display:'flex', alignItems:'center', justifyContent:'center', fontSize:16, fontWeight:900, color:'#fff', boxShadow:'0 2px 10px rgba(79,110,247,0.4)' }}>S</div>
          <span style={{ fontFamily:'var(--font-display)', fontSize:16, fontWeight:800, letterSpacing:'-0.02em' }}>StudyNavo</span>
          <span style={{ fontSize:10, background:'var(--brand-dim)', color:'var(--brand-light)', padding:'2px 8px', borderRadius:'var(--r-full)', fontWeight:700, letterSpacing:'0.04em' }}>2.0</span>
        </div>
        <div style={{ display:'flex', alignItems:'center', gap:10 }}>
          <button onClick={() => goPractice('/study')} className="btn btn-ghost btn-sm" style={{ fontSize:13 }}>Practice Free</button>
          <ThemeToggle size="sm" />
          <button onClick={() => navigate('/login')} className="btn btn-primary btn-sm">Login</button>
        </div>
      </nav>

     

      {/* ── HERO ── */}
      <section style={{
        minHeight:'100dvh', display:'flex', flexDirection:'column',
        alignItems:'center', justifyContent:'center',
        padding:'80px 24px 60px',
        position:'relative', textAlign:'center',
        background:'radial-gradient(ellipse at 50% 0%, rgba(79,110,247,0.15) 0%, transparent 60%)',
      }}>
        {/* Floating orbs */}
        <div style={{ position:'absolute', top:'15%', left:'8%', width:300, height:300, background:'radial-gradient(circle, rgba(79,110,247,0.12), transparent)', borderRadius:'50%', pointerEvents:'none', animation:'float 6s ease-in-out infinite' }}/>
        <div style={{ position:'absolute', bottom:'20%', right:'5%', width:250, height:250, background:'radial-gradient(circle, rgba(167,139,250,0.1), transparent)', borderRadius:'50%', pointerEvents:'none', animation:'float 8s ease-in-out infinite reverse' }}/>

        <div style={{ animation:'fadeInUp 0.6s both', position:'relative', zIndex:1 }}>
          <div style={{ display:'inline-flex', alignItems:'center', gap:8, padding:'6px 16px', borderRadius:'var(--r-full)', background:'var(--brand-dim)', border:'1px solid rgba(79,110,247,0.3)', marginBottom:24 }}>
            <span style={{ fontSize:14 }}>🚀</span>
            <span style={{ fontSize:12, fontWeight:700, color:'var(--brand-light)', letterSpacing:'0.04em' }}>Nigeria's AI-Powered Examination Ecosystem</span>
          </div>

          <h1 style={{ fontSize:'clamp(2.2rem,6vw,4rem)', fontWeight:900, letterSpacing:'-0.04em', lineHeight:1.05, marginBottom:20, maxWidth:700 }}>
            Ace Your Exams with{' '}
            <span className="gradient-text">
              AI-Powered
            </span>{' '}
            Practice
          </h1>

          <p style={{ fontSize:'clamp(1rem,2.5vw,1.2rem)', color:'var(--text-secondary)', maxWidth:560, margin:'0 auto 36px', lineHeight:1.7 }}>
            Practice WAEC, JAMB, NECO & more. Get instant AI explanations, track your progress, and compete on the leaderboard.
          </p>

          <div style={{ display:'flex', gap:12, justifyContent:'center', flexWrap:'wrap', marginBottom:48 }}>
            <button onClick={() => goPractice('/study')} className="btn btn-primary btn-xl" style={{ fontSize:16, gap:10 }}>
              🎯 Start Practicing Free
            </button>
            <button onClick={() => navigate('/login')} className="btn btn-secondary btn-xl" style={{ fontSize:16 }}>
              Login to Dashboard
            </button>
          </div>

          {/* Stats */}
          <div style={{ display:'flex', gap:32, justifyContent:'center', flexWrap:'wrap' }}>
            {STATS.map(s => (
              <div key={s.label} style={{ textAlign:'center' }}>
                <div style={{ fontFamily:'var(--font-display)', fontSize:'1.6rem', fontWeight:900, color:'var(--brand-light)', letterSpacing:'-0.03em' }}>{s.val}</div>
                <div style={{ fontSize:12, color:'var(--text-muted)', marginTop:2 }}>{s.icon} {s.label}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── EXPLAINER VIDEO ── */}
      <section style={{ padding:'56px 20px', textAlign:'center', position:'relative', zIndex:2 }}>
        <h2 style={{ fontSize:'clamp(24px,5vw,38px)', fontWeight:800, marginBottom:8 }}>See how StudyNavo works</h2>
        <p style={{ color:'var(--text-muted)', marginBottom:22, fontSize:15 }}>A quick 80-second tour. Tap play to watch.</p>
        <div style={{ maxWidth:900, margin:'0 auto', borderRadius:18, overflow:'hidden', border:'1px solid var(--border-md, rgba(255,255,255,.15))', boxShadow:'0 20px 60px rgba(0,0,0,.45)', background:'#05060f' }}>
          <video
            controls
            playsInline
            preload="none"
            poster="/explainer-poster.jpg"
            style={{ width:'100%', display:'block', aspectRatio:'16 / 9' }}
          >
            <source src="/StudyNavo-explainer.mp4" type="video/mp4" />
            Your browser can't play this video.
          </video>
        </div>
      </section>


      {/* ── SUBJECTS ── */}
      <section style={{ padding:'80px 24px', background:'var(--bg-surface)' }}>
        <div style={{ maxWidth:1100, margin:'0 auto' }}>
          <div style={{ textAlign:'center', marginBottom:48 }}>
            <h2 style={{ fontSize:'clamp(1.6rem,4vw,2.4rem)', marginBottom:12 }}>All Subjects Covered</h2>
            <p style={{ color:'var(--text-muted)', fontSize:15 }}>Practice with thousands of past questions across all subjects</p>
          </div>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))', gap:12 }}>
            {SUBJECTS.map(sub => (
              <button key={sub.name} onClick={() => goPractice(`/practice?subject=${encodeURIComponent(sub.name)}`)}
                style={{
                  background:'var(--bg-raised)', border:'1px solid var(--border)',
                  borderRadius:'var(--r-xl)', padding:'20px 16px', textAlign:'center',
                  cursor:'pointer', transition:'all var(--t-base)',
                  fontFamily:'var(--font-body)',
                }}
                onMouseOver={e => { e.currentTarget.style.borderColor=sub.color; e.currentTarget.style.transform='translateY(-3px)'; e.currentTarget.style.boxShadow=`0 8px 24px ${sub.color}22`; }}
                onMouseOut={e => { e.currentTarget.style.borderColor='var(--border)'; e.currentTarget.style.transform=''; e.currentTarget.style.boxShadow=''; }}
              >
                <div style={{ fontSize:28, marginBottom:10 }}>{sub.icon}</div>
                <div style={{ fontSize:12, fontWeight:700, color:'var(--text-primary)', lineHeight:1.3 }}>{sub.name}</div>
              </button>
            ))}
          </div>
        </div>
      </section>

    

      {/* ── PRODUCTS (master brand) ── */}
      <section style={{ padding:'80px 24px', background:'var(--bg-surface)' }}>
        <div style={{ maxWidth:1100, margin:'0 auto' }}>
          <div style={{ textAlign:'center', marginBottom:48 }}>
            <span style={{ fontSize:12, fontWeight:700, color:'var(--brand-light)', letterSpacing:'0.08em', textTransform:'uppercase' }}>The StudyNavo Ecosystem</span>
            <h2 style={{ fontSize:'clamp(1.6rem,4vw,2.4rem)', marginTop:10, marginBottom:12 }}>One platform, nine products</h2>
            <p style={{ color:'var(--text-muted)', fontSize:15, maxWidth:560, margin:'0 auto' }}>
              StudyNavo isn't just an app — it's a complete examination ecosystem built for how Nigerian students actually study, practice, and prepare.
            </p>
          </div>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(260px,1fr))', gap:16 }}>
            {PRODUCTS.map((p, i) => (
              <div key={p.name} className="card" style={{ animation:`fadeInUp 0.4s ${i*0.05}s both`, textAlign:'left' }}>
                <div style={{ fontSize:28, marginBottom:12 }}>{p.icon}</div>
                <h3 style={{ fontSize:'1rem', marginBottom:6 }}>{p.name}</h3>
                <p style={{ fontSize:13, color:'var(--text-muted)', lineHeight:1.6 }}>{p.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

    

      {/* ── FEATURES ── */}
      <section style={{ padding:'80px 24px' }}>
        <div style={{ maxWidth:1100, margin:'0 auto' }}>
          <div style={{ textAlign:'center', marginBottom:48 }}>
            <h2 style={{ fontSize:'clamp(1.6rem,4vw,2.4rem)', marginBottom:12 }}>Why StudyNavo?</h2>
            <p style={{ color:'var(--text-muted)', fontSize:15 }}>Built for Nigerian students, by Nigerian educators</p>
          </div>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(300px,1fr))', gap:16 }}>
            {FEATURES.map((f, i) => (
              <div key={f.title} className="card" style={{ animation:`fadeInUp 0.4s ${i*0.07}s both` }}>
                <div style={{ fontSize:32, marginBottom:14 }}>{f.icon}</div>
                <h3 style={{ fontSize:'1rem', marginBottom:8 }}>{f.title}</h3>
                <p style={{ fontSize:13, color:'var(--text-muted)', lineHeight:1.7 }}>{f.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA ── */}
      <section style={{ padding:'80px 24px', background:'linear-gradient(135deg,var(--brand-dark),var(--brand))', textAlign:'center', position:'relative', overflow:'hidden' }}>
        <div style={{ position:'absolute', top:-60, right:-60, width:300, height:300, borderRadius:'50%', background:'rgba(255,255,255,0.05)', pointerEvents:'none' }}/>
        <div style={{ position:'relative', zIndex:1 }}>
          <h2 style={{ fontSize:'clamp(1.6rem,4vw,2.6rem)', color:'#fff', marginBottom:12 }}>Ready to Ace Your Exams?</h2>
          <p style={{ color:'rgba(255,255,255,0.75)', fontSize:15, marginBottom:32, maxWidth:500, margin:'0 auto 32px' }}>
            Join thousands of Nigerian students already using StudyNavo to prepare smarter and score higher.
          </p>
          <div style={{ display:'flex', gap:12, justifyContent:'center', flexWrap:'wrap' }}>
            <button onClick={() => goPractice('/study')} style={{ padding:'14px 32px', borderRadius:'var(--r-lg)', background:'#fff', color:'var(--brand-dark)', border:'none', fontWeight:800, fontSize:15, cursor:'pointer', fontFamily:'var(--font-body)', transition:'all 0.15s' }}
              onMouseOver={e => e.currentTarget.style.transform='translateY(-2px)'}
              onMouseOut={e => e.currentTarget.style.transform=''}
            >Start Free Practice →</button>
            <button onClick={() => navigate('/login')} style={{ padding:'14px 32px', borderRadius:'var(--r-lg)', background:'transparent', color:'#fff', border:'2px solid rgba(255,255,255,0.5)', fontWeight:700, fontSize:15, cursor:'pointer', fontFamily:'var(--font-body)', transition:'all 0.15s' }}
              onMouseOver={e => e.currentTarget.style.borderColor='#fff'}
              onMouseOut={e => e.currentTarget.style.borderColor='rgba(255,255,255,0.5)'}
            >School Login</button>
          </div>
        </div>
      </section>
       

      {/* ── FOOTER ── */}
      <footer style={{ padding:'32px 24px', textAlign:'center', borderTop:'1px solid var(--border)', background:'var(--bg-surface)' }}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'center', gap:10, marginBottom:12 }}>
          <div style={{ width:28, height:28, borderRadius:8, background:'linear-gradient(135deg,#3B4FD9,#7C93FA)', display:'flex', alignItems:'center', justifyContent:'center', fontSize:13, fontWeight:900, color:'#fff' }}>S</div>
          <span style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:15 }}>StudyNavo</span>
        </div>
        <p style={{ fontSize:12, color:'var(--text-muted)', marginBottom:4 }}>
          Nigeria's AI-powered examination ecosystem
        </p>
        <p style={{ fontSize:12, color:'var(--text-muted)' }}>
          Built with ❤️ for Nigerian students · Ogotech Technologies · 2026
        </p>
      </footer>
    </div>
  );
}
