import { useEffect, useRef } from 'react';

// ── Exam integrity guard ──────────────────────────────────────
// While `active` is true this blocks copy / paste / selection / right-click /
// print, watches for screenshot and dev-tools shortcuts, and reports when the
// student leaves the exam screen (switching app or tab to ask an AI, etc.).
// Every report goes to onViolation(type); the SERVER decides the penalty.
//
// On the Android app it also switches on the native screenshot/screen-record
// block (FLAG_SECURE) through the ExamSecurity plugin. A browser can never block
// a screenshot, only react to some of the ways of taking one.

const native = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

function setNativeSecure(on) {
  if (!native()) return;
  try {
    const C = window.Capacitor;
    const P = (C && typeof C.registerPlugin === 'function') ? C.registerPlugin('ExamSecurity') : (C && C.Plugins && C.Plugins.ExamSecurity);
    if (P) (on ? P.enable() : P.disable()).catch(() => {});
  } catch { /* plugin missing in an old app build: ignore */ }
}

export function useExamGuard(active, onViolation) {
  const cb = useRef(onViolation);
  cb.current = onViolation;

  useEffect(() => {
    if (!active) return undefined;
    const last = {};
    const fire = (type, gap = 2500) => {
      const now = Date.now();
      if (last[type] && now - last[type] < gap) return;
      last[type] = now;
      try { cb.current && cb.current(type); } catch { /* ignore */ }
    };
    const block = (e) => { e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); };
    const wipeClipboard = () => { try { navigator.clipboard && navigator.clipboard.writeText(''); } catch { /* ignore */ } };

    const onCopy  = (e) => { block(e); wipeClipboard(); fire('copy_attempt'); };
    const onPaste = (e) => { block(e); fire('paste_attempt'); };
    const onQuiet = (e) => block(e);                       // right-click, selection, drag: blocked silently
    const onPrint = () => fire('print_attempt');

    const onKeyDown = (e) => {
      const k = String(e.key || '').toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (k === 'printscreen') { wipeClipboard(); fire('screenshot_key'); return; }
      if (e.metaKey && e.shiftKey && ['3', '4', '5'].includes(k)) { block(e); fire('screenshot_key'); return; }
      if (k === 'f12' || (mod && e.shiftKey && ['i', 'j', 'c'].includes(k))) { block(e); fire('devtools'); return; }
      if (mod && ['c', 'x'].includes(k)) { block(e); fire('copy_attempt'); return; }
      if (mod && k === 'v') { block(e); fire('paste_attempt'); return; }
      if (mod && k === 'p') { block(e); fire('print_attempt'); return; }
      if (mod && ['a', 's', 'u'].includes(k)) { block(e); }
    };
    const onKeyUp = (e) => { if (String(e.key || '').toLowerCase() === 'printscreen') { wipeClipboard(); fire('screenshot_key'); } };

    const onHidden = () => { if (document.hidden) fire('left_exam', 4000); };
    const onBlur   = () => fire('left_exam', 4000);

    const style = document.createElement('style');
    style.setAttribute('data-exam-guard', '1');
    style.textContent =
      '.exam-secure,.exam-secure *{-webkit-user-select:none!important;user-select:none!important;-webkit-touch-callout:none!important;}' +
      '@media print{body{display:none!important}}';
    document.head.appendChild(style);
    document.body.classList.add('exam-secure');
    setNativeSecure(true);

    document.addEventListener('copy', onCopy, true);
    document.addEventListener('cut', onCopy, true);
    document.addEventListener('paste', onPaste, true);
    document.addEventListener('contextmenu', onQuiet, true);
    document.addEventListener('selectstart', onQuiet, true);
    document.addEventListener('dragstart', onQuiet, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onBlur);
    window.addEventListener('beforeprint', onPrint);

    return () => {
      document.removeEventListener('copy', onCopy, true);
      document.removeEventListener('cut', onCopy, true);
      document.removeEventListener('paste', onPaste, true);
      document.removeEventListener('contextmenu', onQuiet, true);
      document.removeEventListener('selectstart', onQuiet, true);
      document.removeEventListener('dragstart', onQuiet, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onBlur);
      window.removeEventListener('beforeprint', onPrint);
      document.body.classList.remove('exam-secure');
      style.remove();
      setNativeSecure(false);
    };
  }, [active]);
}
