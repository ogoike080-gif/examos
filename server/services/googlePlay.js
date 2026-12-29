// ── Google Play Billing: server-side purchase checks ───────────────────────
// Talks to the Google Play Developer API with a service account, using only
// packages the server already has (jsonwebtoken + axios), so nothing new has
// to be installed on Railway.
//
// Env vars:
//   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON  the service-account key file contents
//                                      (raw JSON, or the same JSON base64-encoded)
//   PLAY_PACKAGE_NAME                  default com.studynavo.app
//   PLAY_PRODUCT_MAP                   optional JSON, e.g. {"WAEC":"waec_30days","JAMB":"jamb_30days"}
//                                      Without it the product id is "<exam code lowercased>_30days".
//   PLAY_RTDN_KEY                      secret for the Pub/Sub push URL (optional)

const jwt = require('jsonwebtoken');
const axios = require('axios');

const PACKAGE = () => process.env.PLAY_PACKAGE_NAME || 'com.studynavo.app';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

function loadKey() {
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const k = JSON.parse(text);
    return k.client_email && k.private_key ? k : null;
  } catch { return null; }
}

function isConfigured() { return !!loadKey(); }

let cached = { token: null, exp: 0 };
async function accessToken() {
  if (cached.token && Date.now() < cached.exp - 60000) return cached.token;
  const key = loadKey();
  if (!key) throw new Error('PLAY_NOT_CONFIGURED');
  const assertion = jwt.sign(
    { iss: key.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token' },
    key.private_key, { algorithm: 'RS256', expiresIn: 3300 }
  );
  const r = await axios.post('https://oauth2.googleapis.com/token',
    new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 });
  cached = { token: r.data.access_token, exp: Date.now() + (r.data.expires_in || 3300) * 1000 };
  return cached.token;
}

// ── product id <-> exam body ──────────────────────────────────
function productMap() {
  try { if (process.env.PLAY_PRODUCT_MAP) return JSON.parse(process.env.PLAY_PRODUCT_MAP); } catch { /* fall through */ }
  return null;
}
function productFor(examBody) {
  const code = String(examBody || '').toUpperCase();
  const m = productMap();
  if (m) return m[code] || null;
  return code ? `${code.toLowerCase()}_30days` : null;
}
function bodyFor(productId) {
  const m = productMap();
  if (m) { for (const [code, id] of Object.entries(m)) if (id === productId) return code.toUpperCase(); return null; }
  const hit = /^([a-z0-9]+)_30days$/.exec(String(productId || ''));
  return hit ? hit[1].toUpperCase() : null;
}

// ── Google calls ──────────────────────────────────────────────
async function getSubscription(purchaseToken) {
  const t = await accessToken();
  const r = await axios.get(`${API}/${PACKAGE()}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`,
    { headers: { Authorization: `Bearer ${t}` }, timeout: 20000 });
  return r.data;
}

// A purchase that is not acknowledged within 3 days is refunded by Google.
async function acknowledge(subscriptionId, purchaseToken) {
  const t = await accessToken();
  await axios.post(
    `${API}/${PACKAGE()}/purchases/subscriptions/${encodeURIComponent(subscriptionId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
    {}, { headers: { Authorization: `Bearer ${t}` }, timeout: 20000 });
}

const ACTIVE_STATES = new Set([
  'SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED',
]);

function parseSubscription(d) {
  const li = (d.lineItems || [])[0] || {};
  const expiry = li.expiryTime ? new Date(li.expiryTime) : null;
  return {
    state: d.subscriptionState || null,
    productId: li.productId || null,
    expiry,
    acknowledged: d.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    orderId: li.latestSuccessfulOrderId || d.latestOrderId || null,
    obfuscatedAccountId: (d.externalAccountIdentifiers || {}).obfuscatedExternalAccountId || null,
    isTest: !!d.testPurchase,
    active: ACTIVE_STATES.has(d.subscriptionState) && !!expiry && expiry.getTime() > Date.now(),
    pending: d.subscriptionState === 'SUBSCRIPTION_STATE_PENDING',
  };
}

module.exports = {
  isConfigured, productFor, bodyFor, getSubscription, acknowledge, parseSubscription, PACKAGE,
};
