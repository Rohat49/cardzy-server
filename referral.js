'use strict';

// ===========================================================================
// ARKADAŞINI DAVET ET: 1000 + 1000 ALTIN
// ---------------------------------------------------------------------------
// Kurallar (oyunda da aynen gösterilir):
//  1. Her oyuncunun 6 karakterlik kalıcı bir davet kodu vardır.
//  2. Davet edilen arkadaş, hesabını açtıktan sonraki 7 gün içinde kodu
//     kullanabilir (Android'de linkten yükleyince otomatik, iOS'ta elle).
//  3. Arkadaş en az 1 maçı tamamlayıp (sunucu doğrular) en az 1 geçiş
//     reklamı izleyince ödül iki tarafa birden verilir.
//  4. Kendi kodunu kullanamazsın; bir oyuncu yalnızca bir kez davet edilir;
//     iki oyuncu birbirini karşılıklı davet edemez.
//  5. Bir oyuncu en fazla REFERRAL_MAX_REWARDS arkadaş için ödül alır.
//
// Firestore (yalnızca sunucu yazar, kurallarda istemciye kapalı):
//   referral_codes/{code}   { uid, createdAt }
//   referral_owners/{uid}   { code, rewardedCount, earnedGold, unseenRewards,
//                             lastFriendName, createdAt }
//   referrals/{refereeUid}  { referrerUid, code, status: pending|rewarded,
//                             createdAt, adSeenAt, rewardedAt, referrerGold }
// ===========================================================================

const REFERRAL_REWARD_GOLD = 1000;
const REFERRAL_MAX_REWARDS = 20;
const REFERRAL_CLAIM_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

const REFERRAL_ERROR_MESSAGES = {
  REFERRAL_INVALID_CODE: 'Davet kodu bulunamadı.',
  REFERRAL_SELF: 'Kendi davet kodunu kullanamazsın.',
  REFERRAL_ALREADY: 'Zaten bir davet kodu kullandın.',
  REFERRAL_TOO_LATE: 'Davet kodu yalnızca yeni oyuncular içindir (ilk 7 gün).',
  REFERRAL_MUTUAL: 'Seni davet eden arkadaşının kodunu kullanamazsın.',
  REFERRAL_UNAVAILABLE: 'Davet sistemi şu an kullanılamıyor.',
};

function normalizeCode(raw) {
  const code = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return CODE_PATTERN.test(code) ? code : null;
}

function randomCode(random = Math.random) {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)];
  }
  return code;
}

/** Play Store yükleme referansından ("cardzy_ref=ABC123&...") kodu çıkarır. */
function parseInstallReferrer(referrer) {
  let text = String(referrer || '');
  try {
    text = decodeURIComponent(text);
  } catch (_) {
    // Bozuk kodlama: ham metinle devam.
  }
  const match = /(?:^|[?&])cardzy_ref=([A-Za-z0-9]+)/.exec(text);
  return match ? normalizeCode(match[1]) : null;
}

function toMillis(value) {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value._seconds === 'number') return value._seconds * 1000;
  return 0;
}

/** Hesap davet kodu girebilecek kadar yeni mi? */
function withinClaimWindow(createdAt, nowMs = Date.now()) {
  const created = toMillis(createdAt);
  if (!created) return false;
  return nowMs - created <= REFERRAL_CLAIM_WINDOW_MS;
}

/** Davet ödül şartları tamam mı? (maç sunucuda, reklam uygulamadan gelir) */
function isQualified(referral, refereeProfile) {
  if (!referral || referral.status !== 'pending') return false;
  const matches = Math.max(0, Number(refereeProfile?.totalMatches) || 0);
  return matches >= 1 && Boolean(referral.adSeenAt);
}

function createReferralService({
  getDb,
  FieldValue,
  Timestamp,
  calculateLeagueScore = () => undefined,
  onReferrerRewarded = () => {},
  logger = console,
  now = () => Date.now(),
  random = Math.random,
}) {
  function requireDb() {
    const db = getDb();
    if (!db) throw new Error('REFERRAL_UNAVAILABLE');
    return db;
  }

  async function findUserRef(db, uid) {
    const index = await db.collection('_player_index').doc(uid).get();
    const playerId = index.data()?.playerId;
    if (typeof playerId === 'string' && playerId) {
      const ref = db.collection('users').doc(playerId);
      const snap = await ref.get();
      if (snap.exists && snap.data()?.uid === uid) return ref;
    }
    const query = await db.collection('users').where('uid', '==', uid).limit(1).get();
    return query.empty ? null : query.docs[0].ref;
  }

  async function getOrCreateCode(uid) {
    const db = requireDb();
    const ownerRef = db.collection('referral_owners').doc(uid);
    const existing = await ownerRef.get();
    if (existing.exists && existing.data()?.code) return existing.data().code;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = randomCode(random);
      const codeRef = db.collection('referral_codes').doc(code);
      const created = await db.runTransaction(async (tx) => {
        const [owner, taken] = await Promise.all([tx.get(ownerRef), tx.get(codeRef)]);
        if (owner.exists && owner.data()?.code) return owner.data().code;
        if (taken.exists) return null;
        tx.set(codeRef, { uid, createdAt: Timestamp.fromMillis(now()) });
        tx.set(ownerRef, {
          code,
          rewardedCount: 0,
          earnedGold: 0,
          unseenRewards: 0,
          createdAt: Timestamp.fromMillis(now()),
        }, { merge: true });
        return code;
      });
      if (created) return created;
    }
    throw new Error('REFERRAL_UNAVAILABLE');
  }

  async function status(uid) {
    const db = requireDb();
    const code = await getOrCreateCode(uid);
    const [owner, mine, pending, userRef] = await Promise.all([
      db.collection('referral_owners').doc(uid).get(),
      db.collection('referrals').doc(uid).get(),
      db.collection('referrals')
        .where('referrerUid', '==', uid)
        .where('status', '==', 'pending')
        .count()
        .get()
        .then((snap) => snap.data().count)
        .catch(() => 0),
      findUserRef(db, uid),
    ]);
    const ownerData = owner.data() || {};
    const userData = userRef ? (await userRef.get()).data() || {} : {};
    return {
      code,
      reward: REFERRAL_REWARD_GOLD,
      maxRewards: REFERRAL_MAX_REWARDS,
      rewardedCount: Number(ownerData.rewardedCount) || 0,
      earnedGold: Number(ownerData.earnedGold) || 0,
      unseenRewards: Number(ownerData.unseenRewards) || 0,
      lastFriendName: ownerData.lastFriendName || null,
      pendingCount: pending,
      myReferral: mine.exists ? mine.data().status : null,
      canEnterCode: !mine.exists && withinClaimWindow(userData.createdAt, now()),
    };
  }

  async function claim(uid, rawCode) {
    const db = requireDb();
    const code = normalizeCode(rawCode);
    if (!code) throw new Error('REFERRAL_INVALID_CODE');
    const codeSnap = await db.collection('referral_codes').doc(code).get();
    const referrerUid = codeSnap.data()?.uid;
    if (!codeSnap.exists || !referrerUid) throw new Error('REFERRAL_INVALID_CODE');
    if (referrerUid === uid) throw new Error('REFERRAL_SELF');

    const userRef = await findUserRef(db, uid);
    if (!userRef) throw new Error('REFERRAL_UNAVAILABLE');
    const userSnap = await userRef.get();
    if (!withinClaimWindow(userSnap.data()?.createdAt, now())) {
      throw new Error('REFERRAL_TOO_LATE');
    }

    const mineRef = db.collection('referrals').doc(uid);
    const reverseRef = db.collection('referrals').doc(referrerUid);
    await db.runTransaction(async (tx) => {
      const [mine, reverse] = await Promise.all([tx.get(mineRef), tx.get(reverseRef)]);
      if (mine.exists) throw new Error('REFERRAL_ALREADY');
      if (reverse.exists && reverse.data()?.referrerUid === uid) {
        throw new Error('REFERRAL_MUTUAL');
      }
      tx.set(mineRef, {
        referrerUid,
        code,
        status: 'pending',
        createdAt: Timestamp.fromMillis(now()),
        adSeenAt: null,
      });
    });
    logger.log?.(`[🎁 DAVET] ${uid} → ${referrerUid} (${code}) beklemede`);
    return evaluate(uid);
  }

  /** event: 'ad' (geçiş reklamı izlendi), 'check' veya 'seen'. */
  async function progress(uid, event) {
    const db = requireDb();
    if (event === 'seen') {
      await db.collection('referral_owners').doc(uid)
        .set({ unseenRewards: 0 }, { merge: true });
      return { status: null };
    }
    if (event === 'ad') {
      const ref = db.collection('referrals').doc(uid);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const data = snap.data();
        if (!snap.exists || data?.status !== 'pending' || data.adSeenAt) return;
        tx.update(ref, { adSeenAt: Timestamp.fromMillis(now()) });
      });
    }
    return evaluate(uid);
  }

  async function evaluate(uid) {
    const db = requireDb();
    const referralRef = db.collection('referrals').doc(uid);
    const referral = await referralRef.get();
    if (!referral.exists) return { status: null };
    const data = referral.data();
    if (data.status !== 'pending') return { status: data.status };

    const refereeRef = await findUserRef(db, uid);
    if (!refereeRef) return { status: 'pending' };
    const refereeSnap = await refereeRef.get();
    if (!isQualified(data, refereeSnap.data())) {
      return {
        status: 'pending',
        needsMatch: !(Number(refereeSnap.data()?.totalMatches) >= 1),
        needsAd: !data.adSeenAt,
      };
    }

    const referrerRef = await findUserRef(db, data.referrerUid);
    const ownerRef = db.collection('referral_owners').doc(data.referrerUid);
    const result = await db.runTransaction(async (tx) => {
      const reads = [tx.get(referralRef), tx.get(refereeRef), tx.get(ownerRef)];
      if (referrerRef) reads.push(tx.get(referrerRef));
      const [latest, referee, owner, referrer] = await Promise.all(reads);
      const latestData = latest.data();
      if (!latest.exists || latestData?.status !== 'pending') {
        return { status: latestData?.status || null, rewarded: false };
      }
      if (!isQualified(latestData, referee.data())) {
        return { status: 'pending', rewarded: false };
      }

      const ownerData = owner.data() || {};
      const referrerData = referrer?.data();
      const referrerEligible = Boolean(referrerData && referrerData.uid === data.referrerUid)
        && (Number(ownerData.rewardedCount) || 0) < REFERRAL_MAX_REWARDS;
      const referrerGold = referrerEligible ? REFERRAL_REWARD_GOLD : 0;
      const stamp = Timestamp.fromMillis(now());

      const refereeData = referee.data() || {};
      const refereeCoins = Math.max(0, Number(refereeData.coin) || 0) + REFERRAL_REWARD_GOLD;
      const refereeUpdate = { coin: refereeCoins };
      const refereeScore = calculateLeagueScore({ ...refereeData, coin: refereeCoins });
      if (typeof refereeScore === 'number') refereeUpdate.leagueScore = refereeScore;
      tx.update(refereeRef, refereeUpdate);

      if (referrerGold > 0) {
        const referrerCoins = Math.max(0, Number(referrerData.coin) || 0) + referrerGold;
        const referrerUpdate = { coin: referrerCoins };
        const referrerScore = calculateLeagueScore({ ...referrerData, coin: referrerCoins });
        if (typeof referrerScore === 'number') referrerUpdate.leagueScore = referrerScore;
        tx.update(referrerRef, referrerUpdate);
        tx.set(ownerRef, {
          rewardedCount: FieldValue.increment(1),
          earnedGold: FieldValue.increment(referrerGold),
          unseenRewards: FieldValue.increment(1),
          lastFriendName: String(refereeData.username || '').slice(0, 24) || null,
        }, { merge: true });
      }

      tx.update(referralRef, {
        status: 'rewarded',
        rewardedAt: stamp,
        referrerGold,
        refereeGold: REFERRAL_REWARD_GOLD,
      });
      return {
        status: 'rewarded',
        rewarded: true,
        referrerGold,
        refereeName: refereeData.username || '',
        coin: refereeCoins,
      };
    });

    if (result.rewarded) {
      logger.log?.(`[🎁 DAVET] Ödül verildi: ${uid} +${REFERRAL_REWARD_GOLD}, `
        + `${data.referrerUid} +${result.referrerGold}`);
      if (result.referrerGold > 0) {
        try {
          await onReferrerRewarded(data.referrerUid, {
            name: result.refereeName,
            gold: result.referrerGold,
          });
        } catch (err) {
          logger.warn?.(`[🎁 DAVET] Bildirim gönderilemedi: ${err.message}`);
        }
      }
      return {
        status: 'rewarded',
        justRewarded: true,
        reward: REFERRAL_REWARD_GOLD,
        coin: result.coin,
      };
    }
    return { status: result.status };
  }

  return { getOrCreateCode, status, claim, progress, evaluate };
}

module.exports = {
  REFERRAL_REWARD_GOLD,
  REFERRAL_MAX_REWARDS,
  REFERRAL_CLAIM_WINDOW_MS,
  REFERRAL_ERROR_MESSAGES,
  normalizeCode,
  randomCode,
  parseInstallReferrer,
  withinClaimWindow,
  isQualified,
  createReferralService,
};
