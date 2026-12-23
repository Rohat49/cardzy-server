'use strict';

// ===========================================================================
// ÇEVRİMİÇİ DURUMU + "SIK OYNADIĞIN OYUNCU OYUNA GİRDİ" BİLDİRİMİ
// ---------------------------------------------------------------------------
// - Her TICK_MS'de açık soketlerden çevrimiçi oyuncular hesaplanır (uygulama
//   arka plandaysa `presence:away` ile çevrimdışı sayılır).
// - Değişen oyuncunun çevrimiçi arkadaşlarına `presence:update` gider; yeni
//   bağlanan oyuncuya çevrimiçi arkadaş listesi (`presence:list`) gönderilir.
// - Çevrimdışı olmak için OFFLINE_TICKS tur yok olmak gerekir (maç bağlantısı
//   değişimlerinde yanıp sönmesin diye).
// - İnsan-insan maçlarında birlikte oynama sayısı `play_partners/{uid}`
//   belgesinde tutulur. En az FREQUENT_MIN_MATCHES kez oynanan oyuncu oyuna
//   girince (en az RETURN_GAP_MS çevrimdışı kaldıysa) çevrimdışı ortaklara push
//   gider; aynı çifte en fazla PAIR_COOLDOWN_MS'de bir. Push'un günlük 2 sınırı
//   ve sessiz saatleri push_notifier'da ayrıca uygulanır.
// ===========================================================================

const TICK_MS = 10 * 1000;
const OFFLINE_TICKS = 2;
const FRIENDS_CACHE_MS = 5 * 60 * 1000;
const FREQUENT_MIN_MATCHES = 3;
const MAX_PARTNERS_NOTIFIED = 5;
const MAX_PARTNERS_STORED = 30;
const RETURN_GAP_MS = 30 * 60 * 1000;
const PAIR_COOLDOWN_MS = 12 * 60 * 60 * 1000;

/** Çevrimiçi kümesindeki değişiklikleri bulur (çevrimdışı için tolerans ile). */
function diffPresence(previous, current, missingTicks, offlineTicks = OFFLINE_TICKS) {
  const cameOnline = [];
  const wentOffline = [];
  for (const uid of current) {
    missingTicks.delete(uid);
    if (!previous.has(uid)) cameOnline.push(uid);
  }
  const next = new Set(current);
  for (const uid of previous) {
    if (current.has(uid)) continue;
    const missed = (missingTicks.get(uid) || 0) + 1;
    if (missed >= offlineTicks) {
      missingTicks.delete(uid);
      wentOffline.push(uid);
    } else {
      missingTicks.set(uid, missed);
      next.add(uid); // Henüz çevrimiçi say.
    }
  }
  return { next, cameOnline, wentOffline };
}

/** play_partners belgesindeki sayaçlardan bildirim alacak sık ortaklar. */
function frequentPartners(counts = {}, minMatches = FREQUENT_MIN_MATCHES, limit = MAX_PARTNERS_NOTIFIED) {
  return Object.entries(counts)
    .filter(([, value]) => (Number(value?.n) || 0) >= minMatches)
    .sort((a, b) => (Number(b[1].n) || 0) - (Number(a[1].n) || 0))
    .slice(0, limit)
    .map(([uid, value]) => ({ uid, n: Number(value.n) || 0, name: value.name || '' }));
}

/** Yeni ortak sayaçları: en eski kayıtlar sınırı aşınca atılır. */
function bumpPartner(counts = {}, otherUid, name, nowMs, maxStored = MAX_PARTNERS_STORED) {
  const next = { ...counts };
  const old = next[otherUid] || {};
  next[otherUid] = { n: (Number(old.n) || 0) + 1, name: String(name || old.name || '').slice(0, 24), at: nowMs };
  const keys = Object.keys(next);
  if (keys.length > maxStored) {
    keys
      .sort((a, b) => (Number(next[a].at) || 0) - (Number(next[b].at) || 0))
      .slice(0, keys.length - maxStored)
      .forEach((key) => { delete next[key]; });
  }
  return next;
}

function createPresence({
  getDb,
  listClients,
  notifyUid,
  isPlaying = () => false,
  sendPush = null,
  logger = console,
  now = () => Date.now(),
}) {
  let online = new Set();
  const missingTicks = new Map();
  const lastSeenAt = new Map(); // uid → son çevrimiçi görülme
  const friendsCache = new Map(); // uid → { at, friends: [{uid, username}] }
  const pairNotifiedAt = new Map(); // `${to}:${from}` → ms
  const names = new Map(); // uid → kullanıcı adı (sokette bilinen)
  let timer = null;
  const startedAt = now();

  function currentOnline() {
    const set = new Set();
    for (const client of listClients()) {
      if (!client.uid || client.isBot || client.presenceAway) continue;
      set.add(client.uid);
    }
    return set;
  }

  async function loadFriends(uid, force = false) {
    const cached = friendsCache.get(uid);
    if (!force && cached && now() - cached.at < FRIENDS_CACHE_MS) return cached.friends;
    const db = getDb();
    if (!db) return cached?.friends || [];
    try {
      const index = await db.collection('_player_index').doc(uid).get();
      const playerId = index.data()?.playerId;
      let data = null;
      if (playerId) {
        const snap = await db.collection('users').doc(playerId).get();
        if (snap.exists && snap.data()?.uid === uid) data = snap.data();
      }
      if (!data) {
        const query = await db.collection('users').where('uid', '==', uid).limit(1).get();
        data = query.empty ? {} : query.docs[0].data();
      }
      if (data.username) names.set(uid, data.username);
      const friends = (Array.isArray(data.friends) ? data.friends : [])
        .filter((f) => f && typeof f.uid === 'string')
        .map((f) => ({ uid: f.uid, username: f.username || '' }));
      friendsCache.set(uid, { at: now(), friends });
      return friends;
    } catch (err) {
      logger.warn?.(`[🟢 PRESENCE] Arkadaşlar okunamadı (${uid}): ${err.message}`);
      return cached?.friends || [];
    }
  }

  function entryFor(uid) {
    return { uid, username: names.get(uid) || null, playing: Boolean(isPlaying(uid)) };
  }

  /** Oyuncunun çevrimiçi arkadaş listesini kendisine yollar. */
  async function sendListTo(uid) {
    const friends = await loadFriends(uid);
    const list = friends
      .filter((f) => online.has(f.uid))
      .map((f) => ({ ...entryFor(f.uid), username: names.get(f.uid) || f.username }));
    notifyUid(uid, { type: 'presence:list', online: list });
  }

  async function broadcastChange(uid, isOnline) {
    const friends = await loadFriends(uid);
    const name = names.get(uid) || null;
    for (const friend of friends) {
      if (!online.has(friend.uid)) continue;
      notifyUid(friend.uid, {
        type: 'presence:update',
        uid,
        username: name || null,
        online: isOnline,
        playing: isOnline ? Boolean(isPlaying(uid)) : false,
      });
    }
  }

  async function notifyFrequentPartners(uid, wasAwayMs) {
    if (!sendPush || wasAwayMs < RETURN_GAP_MS) return;
    const db = getDb();
    if (!db) return;
    try {
      const snap = await db.collection('play_partners').doc(uid).get();
      const partners = frequentPartners(snap.data()?.counts);
      const name = names.get(uid) || snap.data()?.name || '';
      for (const partner of partners) {
        if (online.has(partner.uid)) continue;
        const key = `${partner.uid}:${uid}`;
        if (pairNotifiedAt.has(key) && now() - pairNotifiedAt.get(key) < PAIR_COOLDOWN_MS) continue;
        const result = await sendPush(partner.uid, 'partner_online', { name });
        if (result?.sent) pairNotifiedAt.set(key, now());
      }
    } catch (err) {
      logger.warn?.(`[🟢 PRESENCE] Ortak bildirimi hatası (${uid}): ${err.message}`);
    }
  }

  async function tick() {
    const current = currentOnline();
    const { next, cameOnline, wentOffline } = diffPresence(online, current, missingTicks);
    online = next;
    const nowMs = now();
    for (const uid of cameOnline) {
      // Sunucu yeni açıldıysa kimin ne zaman çıktığı bilinmez: toplu push yok.
      const awayMs = lastSeenAt.has(uid)
        ? nowMs - lastSeenAt.get(uid)
        : nowMs - startedAt;
      lastSeenAt.set(uid, nowMs);
      await loadFriends(uid, true); // Yeni bağlantıda güncel arkadaş listesi.
      await sendListTo(uid);
      await broadcastChange(uid, true);
      await notifyFrequentPartners(uid, awayMs);
    }
    for (const uid of wentOffline) {
      lastSeenAt.set(uid, nowMs);
      await broadcastChange(uid, false);
    }
    for (const uid of online) lastSeenAt.set(uid, nowMs);
  }

  let ticking = false;
  async function safeTick() {
    if (ticking) return;
    ticking = true;
    try {
      await tick();
    } catch (err) {
      logger.warn?.(`[🟢 PRESENCE] Tur hatası: ${err.message}`);
    } finally {
      ticking = false;
    }
  }

  /** İnsan-insan maçından sonra birlikte oynama sayaçlarını artırır. */
  async function recordMatch(players) {
    const db = getDb();
    const humans = (players || []).filter((p) => p && p.uid && !p.isBot);
    if (!db || humans.length !== 2) return;
    const [a, b] = humans;
    const nowMs = now();
    await Promise.all([[a, b], [b, a]].map(async ([self, other]) => {
      const ref = db.collection('play_partners').doc(self.uid);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const counts = bumpPartner(snap.data()?.counts, other.uid, other.name, nowMs);
        tx.set(ref, { counts, name: String(self.name || '').slice(0, 24), updatedAt: nowMs }, { merge: true });
      });
    }));
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(safeTick, TICK_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick: safeTick,
    sendListTo,
    recordMatch,
    rememberName(uid, name) {
      if (uid && name) names.set(uid, String(name).slice(0, 24));
    },
    invalidateFriends(uid) {
      friendsCache.delete(uid);
    },
    isOnline: (uid) => online.has(uid),
    onlineCount: () => online.size,
  };
}

module.exports = {
  TICK_MS,
  FREQUENT_MIN_MATCHES,
  RETURN_GAP_MS,
  PAIR_COOLDOWN_MS,
  diffPresence,
  frequentPartners,
  bumpPartner,
  createPresence,
};
