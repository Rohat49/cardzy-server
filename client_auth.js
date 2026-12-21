'use strict';

// Yalnızca yerel geliştirme içindir. Render'da (RENDER) veya production'da
// değişken yanlışlıkla tanımlansa bile devreye girmez.
function insecureDevAuthAllowed(env = process.env) {
  return env.ALLOW_INSECURE_DEV_AUTH === '1' &&
    !env.RENDER &&
    env.NODE_ENV !== 'production';
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/// Soket isteğinin sahibini YALNIZCA doğrulanmış Firebase token'ından belirler.
/// İstemcinin gönderdiği uid tek başına asla kimlik sayılmaz.
async function verifyClientIdentity(request, { firebaseAuth, allowInsecure = false }) {
  const claimedUid = trimmed(request?.uid);
  const idToken = trimmed(request?.idToken);

  if (allowInsecure && claimedUid) return claimedUid;
  if (!idToken) throw new Error('AUTH_REQUIRED');
  if (!firebaseAuth) throw new Error('AUTH_UNAVAILABLE');

  let decoded;
  try {
    decoded = await firebaseAuth.verifyIdToken(idToken);
  } catch (cause) {
    const code = cause?.code === 'auth/id-token-expired'
      ? 'AUTH_TOKEN_EXPIRED'
      : 'AUTH_TOKEN_INVALID';
    throw new Error(code, { cause });
  }
  if (claimedUid && claimedUid !== decoded.uid) throw new Error('UID_MISMATCH');
  return decoded.uid;
}

module.exports = { insecureDevAuthAllowed, verifyClientIdentity };
