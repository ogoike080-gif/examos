import React, { useState, useEffect } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';

// Same env-aware pattern as utils/api.js — this file makes its own
// direct axios calls instead of going through that shared wrapper, so it
// needs its own copy of this fallback. A bare '/api' resolves relative to
// wherever the page is loaded from: on the real website that's the same
// origin as the server, so it works — but inside the packaged Android app
// (Capacitor), the page loads from a local address with no server behind
// it at all, so every request here was silently hitting nothing.
const API = import.meta.env.VITE_API_URL || '/api';

// ── Paystack inline payment ───────────────────────────────────
function loadPaystackScript() {
  return new Promise((resolve, reject) => {
    if (window.PaystackPop) { resolve(); return; }
    const done = (fn) => { clearTimeout(timer); fn(); };
    const timer = setTimeout(() => {
      reject(new Error('Could not reach Paystack. Check your internet or data connection and try again.'));
    }, 20000);
    const script = document.createElement('script');
    script.src = 'https://js.paystack.co/v1/inline.js';
    script.onload = () => done(() => (window.PaystackPop ? resolve() : reject(new Error('Paystack did not load. Please try again.'))));
    script.onerror = () => done(() => reject(new Error('Paystack is blocked or unreachable on this network. Switch between Wi-Fi and mobile data (or turn off any ad-blocker/VPN) and try again.')));
    document.head.appendChild(script);
  });
}

// One place that turns any payment failure into a message a student can act on.
export function payErrorMessage(err) {
  const d = err?.response?.data;
  if (d?.error) return d.error;
  if (d?.message) return d.message;
  if (err?.response) return `Payment service error (${err.response.status}). Please try again in a minute.`;
  if (err?.code === 'ERR_NETWORK' || /network error/i.test(err?.message || '')) {
    return 'No connection to StudyNavo. Check your internet and try again.';
  }
  return err?.message || 'Something went wrong — try again';
}

// The native Browser plugin is reached through Capacitor's own global instead
// of `import '@capacitor/browser'`. That keeps the plugin out of the website
// build (Vite/Railway would otherwise have to resolve it), while the Android
// app still gets it from the native side via `npx cap sync`.
// Looks a native plugin up safely. Some Android builds expose window.Capacitor without
// registerPlugin (or only the older Plugins map), so every lookup tries both and returns
// null instead of crashing.
function getPlugin(name) {
  try {
    const C = window.Capacitor;
    if (C && typeof C.registerPlugin === 'function') return C.registerPlugin(name);
    if (C && C.Plugins && C.Plugins[name]) return C.Plugins[name];
  } catch { /* fall through */ }
  return null;
}

const isNativeApp = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

// ── Google Play Billing (Android app only) ─────────────────────
// Reached through Capacitor's global, like the Browser plugin above, so the
// website build never needs the package.
let _nativePurchases;
function getNativePurchases() {
  if (_nativePurchases === undefined) _nativePurchases = getPlugin('NativePurchases');
  return _nativePurchases;
}
const sleep = (ms) => new Promise(ok => setTimeout(ok, ms));

// Asks our server to confirm the purchase with Google. Retries a few times so
// a weak connection right after paying doesn't lose the unlock.
async function confirmPlayPurchase({ purchaseToken, productId, reference }) {
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await axios.post(`${API}/payments/play/verify`, { purchase_token: purchaseToken, product_id: productId, reference });
      return { status: r.status, data: r.data };
    } catch (e) {
      const st = e.response?.status;
      if (st && st >= 400 && st < 500 && st !== 429) throw e;     // a real "no": don't hammer it
      lastErr = e;
      await sleep(2500);
    }
  }
  throw lastErr || new Error('verify failed');
}

// Fallback for app builds that cannot reach the Play Billing plugin: Paystack's hosted
// checkout page opened in a real browser window (the inline popup does not work in a WebView).
async function payWithRedirect({ email, full_name, amount, metadata, onClose }) {
  const res = await axios.post(`${API}/payments/initialize`, { email, full_name, amount, metadata, mode: 'redirect' });
  const url = res.data.authorization_url;
  if (!url) throw new Error('Could not start checkout. Please try again.');
  const B = getPlugin('Browser');
  if (B && typeof B.open === 'function') await B.open({ url });
  else window.location.href = url;
  onClose && onClose();
}

async function payWithGooglePlay({ email, full_name, amount, metadata, onSuccess, onClose }) {
  if (metadata?.plan_id !== 'student' || !metadata?.exam_body) {
    toast.error('This plan is not sold in the app. Visit studynavo.com to get it.');
    onClose && onClose();
    return;
  }
  const NP = getNativePurchases();
  if (!NP) return payWithRedirect({ email, full_name, amount, metadata, onClose });
  try {
    const s = await NP.isBillingSupported();
    if (!s?.isBillingSupported) throw new Error('unsupported');
  } catch {
    toast.error('Google Play billing is not available on this phone. Update the Play Store and try again.');
    onClose && onClose();
    return;
  }

  let start;
  try {
    start = await axios.post(`${API}/payments/play/start`, { email, full_name, exam_body: metadata.exam_body });
  } catch (e) {
    // The server has no Google Play credentials yet (503): until it does, pay through
    // Paystack's hosted page so students are never blocked. This path switches itself off
    // as soon as Play is configured on the server.
    if (e.response?.status === 503) return payWithRedirect({ email, full_name, amount, metadata, onClose });
    throw e;
  }
  const { reference, product_id: productId } = start.data;

  // Find the offer Google sells for this pass (price comes from Google Play).
  let offer = null;
  try {
    const { products } = await NP.getProducts({ productIdentifiers: [productId], productType: 'subs' });
    const mine = (products || []).filter(p => !p.planIdentifier || p.planIdentifier === productId);
    offer = mine.find(p => !p.offerId) || mine[0] || null;
  } catch { /* handled below */ }
  if (!offer) {
    toast.error('This pass is not available in Google Play yet. Please try again later.');
    onClose && onClose();
    return;
  }

  let tx;
  try {
    tx = await NP.purchaseProduct({
      productIdentifier: productId,
      productType: 'subs',
      ...(offer.offerToken ? { offerToken: offer.offerToken } : { planIdentifier: offer.identifier }),
      appAccountToken: reference,          // Google echoes this back, which ties the purchase to this checkout
      autoAcknowledgePurchases: false,     // our server acknowledges after it has checked the purchase
    });
  } catch (e) {
    const code = e?.code || '';
    const msg = String(e?.message || '');
    if (code === 'USER_CANCELED' || /cancel/i.test(msg)) { onClose && onClose(); return; }
    if (code === 'PURCHASE_PENDING' || /pending/i.test(msg)) {
      toast('Your payment is pending with Google Play. Access turns on once it completes.', { icon: 'ℹ' });
      onClose && onClose();
      return;
    }
    if (code === 'ITEM_ALREADY_OWNED' || /already.*own/i.test(msg)) {
      // The pass was bought before but never confirmed with our server: recover it.
      try {
        const { purchases } = await NP.getPurchases({ productType: 'subs' });
        const owned = (purchases || []).find(p => (p.productIdentifier || p.productId) === productId && p.purchaseToken);
        if (owned) {
          const r = await confirmPlayPurchase({ purchaseToken: owned.purchaseToken, productId });
          onSuccess && onSuccess(r.data);
          return;
        }
      } catch { /* fall through */ }
      toast.error('You already have this pass in Google Play. Reopen the app in a minute; access activates automatically.');
      onClose && onClose();
      return;
    }
    throw e;
  }

  try {
    const r = await confirmPlayPurchase({ purchaseToken: tx.purchaseToken, productId, reference });
    if (r.status === 202) {
      toast(r.data?.message || 'Payment pending with Google Play.', { icon: 'ℹ' });
      onClose && onClose();
      return;
    }
    onSuccess && onSuccess(r.data);
  } catch (e) {
    toast.error(e.response?.data?.error || 'We could not confirm your purchase yet. If Google charged you, reopen the app in a minute; it activates automatically.');
    onClose && onClose();
  }
}

export function usePaystack() {
  const pay = async ({ email, full_name, amount, metadata = {}, onSuccess, onClose }) => {
    // ── Android app: Google Play Billing (a Play Store requirement for in-app access) ──
    // The website keeps Paystack below.
    if (isNativeApp()) {
      return payWithGooglePlay({ email, full_name, amount, metadata, onSuccess, onClose });
    }

    // ── Web: inline popup ──
    await loadPaystackScript();
    const res = await axios.post(`${API}/payments/initialize`, { email, full_name, amount, metadata });
    const { reference, public_key } = res.data;

    const handler = window.PaystackPop.setup({
      key: public_key,
      email,
      amount: amount * 100, // kobo
      ref: reference,
      metadata,
      currency: 'NGN',
      callback: (response) => {
        axios.post(`${API}/payments/verify`, { reference: response.reference })
          .then(r => onSuccess && onSuccess(r.data))
          .catch(() => toast.error('Payment verification failed'));
      },
      onClose: () => onClose && onClose(),
    });
    handler.openIframe();
  };

  return { pay };
}

// ── Subscription Plans ────────────────────────────────────────
const PLANS = [
  {
    id: 'free',
    name: 'Free',
    price: 0,
    color: 'var(--text-muted)',
    icon: '🆓',
    features: [
      '5 exams per month',
      'Basic result slip',
      'AI chat (10 messages/day)',
      'Standard support',
    ],
    limits: { exams_per_month: 5, ai_messages: 10 },
  },
  {
    id: 'student',
    name: 'Student',
    price: 500,
    color: 'var(--brand-light)',
    icon: '🎓',
    popular: true,
    features: [
      'Unlimited exams',
      'Premium result slip',
      'AI chat (100 messages/day)',
      'Gamification & badges',
      'Downloadable certificate',
      'Priority support',
    ],
    limits: { exams_per_month: -1, ai_messages: 100 },
  },
  {
    id: 'school',
    name: 'School',
    price: 5000,
    color: '#F59E0B',
    icon: '🏫',
    features: [
      'Unlimited students',
      'Unlimited exams',
      'AI question generator',
      'Class analytics',
      'CSV/ZIP exports',
      'Custom branding',
      'Dedicated support',
    ],
    limits: { exams_per_month: -1, ai_messages: -1 },
  },
];

// A real, deliverable email is required — Paystack needs somewhere to send
// the receipt to, and rejects placeholder addresses outright. Candidate
// accounts created via bulk import / name-only login (see routes/
// candidates.js) get an auto-generated `@ogotech.internal` address purely
// to satisfy the DB's NOT NULL constraint — it was never meant to be used
// for anything real, and sending it straight to Paystack is exactly what
// was producing '"email" must be a valid email'.
export function isRealEmail(email) {
  if (!email) return false;
  if (email.endsWith('@ogotech.internal')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function SubscriptionPlans({ currentPlan = 'free', userEmail, onSuccess }) {
  const [loading, setLoading] = useState(null);
  const { pay } = usePaystack();
  const needsEmail = !isRealEmail(userEmail);
  const [enteredEmail, setEnteredEmail] = useState('');
  const [emailError, setEmailError] = useState('');

  const handleSubscribe = async (plan) => {
    if (plan.price === 0) return;

    let payEmail = userEmail;
    if (needsEmail) {
      if (!isRealEmail(enteredEmail)) {
        setEmailError('Enter a valid email — Paystack sends your receipt there');
        return;
      }
      payEmail = enteredEmail;
    }

    setLoading(plan.id);
    try {
      await pay({
        email: payEmail,
        amount: plan.price,
        metadata: { plan_id: plan.id, plan_name: plan.name },
        onSuccess: (data) => {
          toast.success(`${plan.name} plan activated! 🎉`);
          onSuccess && onSuccess(plan.id);
          setLoading(null);
        },
        onClose: () => {
          toast('Payment cancelled', { icon: 'ℹ' });
          setLoading(null);
        },
      });
    } catch (err) {
      toast.error(payErrorMessage(err));
      setLoading(null);
    }
  };

  return (
    <div style={{ maxWidth: 900, margin: '0 auto', padding: '24px 16px' }}>
      <div style={{ textAlign: 'center', marginBottom: 36 }}>
        <h1 style={{ fontSize: '2rem', marginBottom: 8 }}>Choose Your Plan</h1>
        <p style={{ fontSize: 14, color: 'var(--text-muted)' }}>
          Unlock premium features to supercharge your exam preparation
        </p>
      </div>

      {needsEmail && (
        <div style={{
          maxWidth: 420, margin: '0 auto 28px', padding: '14px 18px',
          background: 'var(--bg-surface)', border: '1.5px solid var(--border-md)',
          borderRadius: 'var(--r-lg)',
        }}>
          <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
            Email for your receipt
          </label>
          <input
            type="email"
            value={enteredEmail}
            onChange={e => { setEnteredEmail(e.target.value); setEmailError(''); }}
            placeholder="you@example.com"
            style={{ width: '100%', padding: '10px 12px', borderRadius: 'var(--r)', border: `1.5px solid ${emailError ? 'var(--danger)' : 'var(--border-md)'}`, background: 'var(--bg-raised)', color: 'var(--text-primary)', fontSize: 14 }}
          />
          {emailError && <p style={{ fontSize: 12, color: 'var(--danger)', marginTop: 6 }}>{emailError}</p>}
          {!emailError && <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>Your login doesn't use an email, but Paystack needs a real one to send your payment receipt to.</p>}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 16 }}>
        {PLANS.map(plan => {
          const isCurrent = currentPlan === plan.id;
          const isLoading = loading === plan.id;

          return (
            <div key={plan.id} style={{
              background: 'var(--bg-surface)',
              border: `1.5px solid ${plan.popular ? 'var(--brand)' : isCurrent ? 'var(--success)' : 'var(--border)'}`,
              borderRadius: 'var(--r-2xl)',
              padding: '24px 20px',
              position: 'relative',
              transition: 'all var(--t-base)',
              boxShadow: plan.popular ? 'var(--shadow-glow)' : 'none',
            }}
              onMouseOver={e => { e.currentTarget.style.transform = 'translateY(-4px)'; e.currentTarget.style.boxShadow = 'var(--shadow-lg)'; }}
              onMouseOut={e => { e.currentTarget.style.transform = ''; e.currentTarget.style.boxShadow = plan.popular ? 'var(--shadow-glow)' : ''; }}
            >
              {plan.popular && (
                <div style={{
                  position: 'absolute', top: -12, left: '50%', transform: 'translateX(-50%)',
                  background: 'var(--brand)', color: '#fff',
                  padding: '4px 16px', borderRadius: 'var(--r-full)',
                  fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', whiteSpace: 'nowrap',
                }}>MOST POPULAR</div>
              )}
              {isCurrent && (
                <div style={{
                  position: 'absolute', top: -12, right: 16,
                  background: 'var(--success)', color: '#fff',
                  padding: '4px 12px', borderRadius: 'var(--r-full)',
                  fontSize: 11, fontWeight: 700,
                }}>CURRENT</div>
              )}

              <div style={{ fontSize: 32, marginBottom: 12 }}>{plan.icon}</div>
              <div style={{ fontFamily: 'var(--font-display)', fontSize: '1.1rem', fontWeight: 800, marginBottom: 4 }}>
                {plan.name}
              </div>

              <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginBottom: 20 }}>
                {plan.price === 0 ? (
                  <span style={{ fontFamily: 'var(--font-display)', fontSize: '1.8rem', fontWeight: 900, color: 'var(--text-muted)' }}>Free</span>
                ) : (
                  <>
                    <span style={{ fontSize: 14, color: 'var(--text-muted)', alignSelf: 'flex-start', marginTop: 4 }}>₦</span>
                    <span style={{ fontFamily: 'var(--font-display)', fontSize: '1.8rem', fontWeight: 900, color: plan.color, letterSpacing: '-0.03em' }}>
                      {plan.price.toLocaleString()}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>/month</span>
                  </>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 24 }}>
                {plan.features.map(f => (
                  <div key={f} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13 }}>
                    <span style={{ color: 'var(--success)', fontSize: 14, flexShrink: 0, marginTop: 1 }}>✓</span>
                    <span style={{ color: 'var(--text-secondary)' }}>{f}</span>
                  </div>
                ))}
              </div>

              <button
                onClick={() => handleSubscribe(plan)}
                disabled={isCurrent || plan.price === 0 || isLoading}
                style={{
                  width: '100%', padding: '11px', borderRadius: 'var(--r-lg)',
                  border: plan.popular ? 'none' : '1.5px solid var(--border-md)',
                  background: isCurrent ? 'var(--success-dim)' : plan.popular ? 'var(--brand)' : plan.price === 0 ? 'var(--bg-raised)' : 'var(--bg-raised)',
                  color: isCurrent ? 'var(--success)' : plan.popular ? '#fff' : 'var(--text-primary)',
                  fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 700,
                  cursor: isCurrent || plan.price === 0 ? 'default' : 'pointer',
                  transition: 'all var(--t-fast)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                  opacity: isLoading ? 0.7 : 1,
                }}
              >
                {isLoading ? <><span className="spinner" />Processing...</>
                  : isCurrent ? '✓ Active Plan'
                  : plan.price === 0 ? 'Current Free Plan'
                  : `Subscribe — ₦${plan.price.toLocaleString()}`}
              </button>
            </div>
          );
        })}
      </div>

      <p style={{ textAlign: 'center', fontSize: 11, color: 'var(--text-dim)', marginTop: 24 }}>
        🔒 Secured by Paystack · All payments in Nigerian Naira (₦) · Cancel anytime
      </p>
    </div>
  );
}

// ── Payment History ───────────────────────────────────────────
export function PaymentHistory() {
  const [payments, setPayments] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    axios.get(`${API}/payments/history`)
      .then(r => setPayments(r.data.payments || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  return (
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--r-xl)', overflow: 'hidden' }}>
      <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)' }}>
        <h3 style={{ fontSize: '0.95rem' }}>Payment History</h3>
      </div>
      {loading ? (
        <div style={{ padding: 24, textAlign: 'center' }}><div className="spinner" style={{ width: 24, height: 24, margin: '0 auto' }} /></div>
      ) : payments.length === 0 ? (
        <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
          No payments yet.
        </div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              {['Date', 'Plan', 'Amount', 'Reference', 'Status'].map(h => (
                <th key={h} style={{ padding: '10px 16px', textAlign: 'left', fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.07em', borderBottom: '1px solid var(--border)', background: 'var(--bg-raised)', whiteSpace: 'nowrap' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {payments.map(p => (
              <tr key={p.id}>
                <td style={{ padding: '11px 16px', fontSize: 12, borderTop: '1px solid var(--border)', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                  {new Date(p.created_at).toLocaleDateString('en-NG')}
                </td>
                <td style={{ padding: '11px 16px', fontSize: 13, fontWeight: 600, borderTop: '1px solid var(--border)' }}>{p.plan_name}</td>
                <td style={{ padding: '11px 16px', fontSize: 13, fontWeight: 700, borderTop: '1px solid var(--border)', color: 'var(--success)' }}>
                  ₦{Number(p.amount).toLocaleString()}
                </td>
                <td style={{ padding: '11px 16px', fontSize: 11, borderTop: '1px solid var(--border)', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                  {p.reference?.slice(0, 16)}...
                </td>
                <td style={{ padding: '11px 16px', borderTop: '1px solid var(--border)' }}>
                  <span style={{ padding: '3px 10px', borderRadius: 'var(--r-full)', fontSize: 10, fontWeight: 700, background: p.status === 'success' ? 'var(--success-dim)' : 'var(--danger-dim)', color: p.status === 'success' ? 'var(--success)' : 'var(--danger)' }}>
                    {p.status?.toUpperCase()}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default SubscriptionPlans;
