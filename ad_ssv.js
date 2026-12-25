'use strict';

// AdMob ödüllü reklam sunucu doğrulaması (SSV).
// Reklam sonuna kadar izlenince Google bu sunucuya imzalı bir istek atar:
//   GET /admob-ssv?ad_network=...&custom_data=<token>&user_id=<uid>&...&signature=...&key_id=...
// İmza Google'ın açık anahtarlarıyla doğrulanır; geçerliyse token "izlendi"
// olarak kaydedilir ve ödül isteği bu token ile eşleştirilir.

const { verify } = require('crypto');

const KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const KEYS_TTL_MS = 12 * 60 * 60 * 1000;
const TOKEN_PATTERN = /^[a-f0-9]{32}$/;

/** off: hiç bakılmaz · log: sonuç kaydedilir, ödül engellenmez · enforce: doğrulanmayan ödül verilmez */
function ssvMode(env = process.env) {
  const mode = String(env.AD_SSV_MODE || 'log').toLowerCase();
  return ['off', 'log', 'enforce'].includes(mode) ? mode : 'log';
}

function isValidToken(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

/**
 * Ham sorgu dizesini doğrular. İmzalanan mesaj, "&signature=" öncesindeki her
 * şeydir (Google'ın tarifi). keys: [{ keyId, pem }]
 */
function verifySsvQuery(rawQuery, keys) {
  const query = String(rawQuery || '').replace(/^\?/, '');
  const sigAt = query.indexOf('&signature=');
  if (sigAt <= 0) return { ok: false, reason: 'NO_SIGNATURE' };
  const message = query.slice(0, sigAt);
  const params = new URLSearchParams(query);
  const signature = params.get('signature');
  const keyId = params.get('key_id');
  if (!signature || !keyId) return { ok: false, reason: 'NO_SIGNATURE' };
  const key = (keys || []).find((k) => String(k.keyId) === String(keyId));
  if (!key || !key.pem) return { ok: false, reason: 'UNKNOWN_KEY' };
  let valid = false;
  try {
    valid = verify(
      'sha256',
      Buffer.from(message, 'utf8'),
      { key: key.pem, dsaEncoding: 'der' },
      Buffer.from(signature, 'base64url'),
    );
  } catch (_) {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'BAD_SIGNATURE' };
  return {
    ok: true,
    token: params.get('custom_data') || '',
    uid: params.get('user_id') || '',
    transactionId: params.get('transaction_id') || '',
    adUnit: params.get('ad_unit') || '',
    rewardAmount: Number(params.get('reward_amount')) || 0,
  };
}

function createKeyStore({ fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let cache = null;
  let fetchedAt = 0;
  return {
    async get(forceRefresh = false) {
      if (!forceRefresh && cache && now() - fetchedAt < KEYS_TTL_MS) return cache;
      const resp = await fetchImpl(KEYS_URL);
      if (!resp.ok) throw new Error(`SSV_KEYS_HTTP_${resp.status}`);
      const body = await resp.json();
      const keys = Array.isArray(body?.keys) ? body.keys : [];
      if (!keys.length) throw new Error('SSV_KEYS_EMPTY');
      cache = keys;
      fetchedAt = now();
      return cache;
    },
  };
}

/**
 * Doğrulanmış izleme kayıtlarını tutar. store: { get(token), set(token, data) }
 * (Firestore ya da bellek). Her token tek kez harcanır.
 */
function createTokenLedger(store) {
  return {
    async record(result, nowMs = Date.now()) {
      if (!isValidToken(result.token) || !result.uid) return false;
      const existing = await store.get(result.token);
      if (existing) return true; // Google aynı isteği yeniden deneyebilir.
      await store.set(result.token, {
        uid: result.uid,
        transactionId: result.transactionId,
        adUnit: result.adUnit,
        verifiedAt: nowMs,
        usedFor: null,
      });
      return true;
    },
    /** Token bu oyuncuya mı ait ve harcanmamış mı? Öyleyse harcar. */
    async consume(token, uid, purpose, nowMs = Date.now()) {
      if (!isValidToken(token)) return 'NO_TOKEN';
      const entry = await store.get(token);
      if (!entry) return 'NOT_VERIFIED';
      if (entry.uid !== uid) return 'WRONG_USER';
      if (entry.usedFor) return 'ALREADY_USED';
      await store.set(token, { ...entry, usedFor: purpose, usedAt: nowMs });
      return 'OK';
    },
  };
}

/** Google'ın isteği birkaç saniye geç gelebilir: kısa aralıklarla bekle. */
async function waitForConsume(ledger, token, uid, purpose, {
  timeoutMs = 8000,
  stepMs = 700,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let status = await ledger.consume(token, uid, purpose);
  while (status === 'NOT_VERIFIED' && Date.now() < deadline) {
    await sleep(stepMs);
    status = await ledger.consume(token, uid, purpose);
  }
  return status;
}

module.exports = {
  KEYS_URL,
  ssvMode,
  isValidToken,
  verifySsvQuery,
  createKeyStore,
  createTokenLedger,
  waitForConsume,
};
