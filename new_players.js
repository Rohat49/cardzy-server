'use strict';

// Günlük yeni oyuncu raporu: users koleksiyonunda createdAt'i o güne (Türkiye
// saati) düşen oyuncuları bulur ve dailyStats/{YYYY-MM-DD} dokümanına yazar.
// Firestore konsolunda tek dokümanı açınca o günün tüm yeni oyuncuları görünür.
// Admin SDK ile yazar; Firestore kurallarına dokunmaz.

const TR_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const MAX_LIST = 2000; // tek doküman 1 MB sınırını aşmasın

function turkeyDayKey(nowMs) {
  return new Date(nowMs + TR_OFFSET_MS).toISOString().slice(0, 10);
}

// Türkiye gününün UTC başlangıç/bitiş milisaniyesi.
function dayRange(dayKey) {
  const start = Date.parse(`${dayKey}T00:00:00Z`) - TR_OFFSET_MS;
  return { start, end: start + DAY_MS };
}

function toMillis(value) {
  if (!value) return null;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return null;
}

function hhmm(ms) {
  return new Date(ms + TR_OFFSET_MS).toISOString().slice(11, 16);
}

// Saf fonksiyon: kullanıcı ve bildirim kayıtlarından rapor üretir (test edilebilir).
function buildReport(dayKey, users, pushByUid = new Map(), nowMs = Date.now()) {
  const byPlatform = {};
  const byCountry = {};
  let played = 0;
  const players = users
    .map((u) => {
      const push = pushByUid.get(u.uid) || {};
      const platform = push.platform || 'bilinmiyor';
      const country = u.country || 'bilinmiyor';
      byPlatform[platform] = (byPlatform[platform] || 0) + 1;
      byCountry[country] = (byCountry[country] || 0) + 1;
      if (u.totalMatches > 0) played += 1;
      return {
        saat: hhmm(u.createdAtMs),
        kullaniciAdi: u.username || u.docId,
        ulke: country,
        platform,
        dil: push.lang || null,
        mac: u.totalMatches || 0,
        galibiyet: u.totalWins || 0,
        altin: u.coin ?? null,
        uid: u.uid || null,
      };
    })
    .sort((a, b) => a.saat.localeCompare(b.saat));
  return {
    gun: dayKey,
    yeniOyuncu: players.length,
    macOynayan: played,
    platformlar: byPlatform,
    ulkeler: byCountry,
    oyuncular: players.slice(0, MAX_LIST),
    listeKesildi: players.length > MAX_LIST,
    guncellendi: new Date(nowMs).toISOString(),
  };
}

function createNewPlayersReporter({ getDb, intervalMs = DEFAULT_INTERVAL_MS, log = console }) {
  let timer = null;
  let running = false;

  async function collect(dayKey) {
    const db = getDb();
    if (!db) return null;
    const { start, end } = dayRange(dayKey);
    const snap = await db
      .collection('users')
      .where('createdAt', '>=', new Date(start))
      .where('createdAt', '<', new Date(end))
      .select('uid', 'username', 'country', 'createdAt', 'totalMatches', 'totalWins', 'coin')
      .get();
    const users = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        docId: doc.id,
        uid: typeof d.uid === 'string' ? d.uid : null,
        username: d.username,
        country: typeof d.country === 'string' && d.country.trim() ? d.country.trim() : null,
        createdAtMs: toMillis(d.createdAt) ?? start,
        totalMatches: Number(d.totalMatches) || 0,
        totalWins: Number(d.totalWins) || 0,
        coin: typeof d.coin === 'number' ? d.coin : null,
      };
    });
    const pushByUid = new Map();
    const refs = users.filter((u) => u.uid).map((u) => db.collection('push_tokens').doc(u.uid));
    for (let i = 0; i < refs.length; i += 300) {
      const docs = await db.getAll(...refs.slice(i, i + 300));
      for (const doc of docs) {
        if (doc.exists) pushByUid.set(doc.id, doc.data() || {});
      }
    }
    const report = buildReport(dayKey, users, pushByUid);
    await db.collection('dailyStats').doc(dayKey).set(report);
    return report;
  }

  async function run(nowMs = Date.now()) {
    if (running) return;
    running = true;
    try {
      const today = turkeyDayKey(nowMs);
      const yesterday = turkeyDayKey(nowMs - DAY_MS);
      // Gece ilk 3 saatte dünü de tazele: gece yarısından önceki son kayıtlar kaçmasın.
      const trHour = new Date(nowMs + TR_OFFSET_MS).getUTCHours();
      const days = trHour < 3 ? [yesterday, today] : [today];
      for (const day of days) {
        const report = await collect(day);
        if (report && day === today) {
          log.log(`[YENİ OYUNCU] ${day}: ${report.yeniOyuncu} yeni oyuncu`);
        }
      }
    } catch (err) {
      log.warn(`[YENİ OYUNCU HATA] ${err.message}`);
    } finally {
      running = false;
    }
  }

  return {
    run,
    collect,
    start() {
      if (timer) return;
      setTimeout(() => run(), 15 * 1000).unref?.();
      timer = setInterval(() => run(), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createNewPlayersReporter, buildReport, dayRange, turkeyDayKey };
