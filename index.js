'use strict';

const http = require('http');
const WebSocket = require('ws');
const admin = require('firebase-admin');
const { getApps, initializeApp, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { randomUUID, createHash, createSign } = require('crypto');
const intelligence = require('./player_intelligence');
const economy = require('./economy');
const { insecureDevAuthAllowed, verifyClientIdentity } = require('./client_auth');
const { emojiErrorCode } = require('./emoji_errors');

let createBotSystem;
try {
  ({ createBotSystem } = require('./bot_manager'));
} catch (err) {
  console.warn(`⚠️ bot_manager.js yüklenemedi, bot sistemi KAPALI: ${err.message}`);
  createBotSystem = () => ({
    init: async () => {},
    scheduleFallback: () => {},
    onRoomBroadcast: () => {},
    onRoomFinished: () => {},
    recordMatchResult: async () => {},
    getPoolSize: () => 0,
  });
}

// iOS satın alma doğrulaması; dosya yüklenmemişse yalnızca iOS satın alma kapanır.
let verifyAppleTransaction = null;
try {
  ({ verifyAppleTransaction } = require('./apple_purchase'));
} catch (err) {
  console.error(`[!] apple_purchase.js yüklenemedi, iOS satın alma KAPALI: ${err.message}`);
}

// Bildirimler; dosya yüklenmemişse yalnızca bildirimler kapanır.
let createPushNotifier = null;
let getMessaging = null;
try {
  ({ createPushNotifier } = require('./push_notifier'));
  ({ getMessaging } = require('firebase-admin/messaging'));
} catch (err) {
  console.error(`[!] push_notifier.js yüklenemedi, bildirimler KAPALI: ${err.message}`);
}

// Günlük yeni oyuncu raporu (dailyStats/{gün}); dosya yoksa yalnızca rapor kapanır.
let newPlayersModule = null;
try {
  newPlayersModule = require('./new_players');
} catch (err) {
  console.error(`[!] new_players.js yüklenemedi, günlük yeni oyuncu raporu KAPALI: ${err.message}`);
}

// Arkadaşını davet et (1000 + 1000 altın); dosya yoksa yalnızca davet kapanır.
let referralModule = null;
try {
  referralModule = require('./referral');
} catch (err) {
  console.error(`[!] referral.js yüklenemedi, davet sistemi KAPALI: ${err.message}`);
}

// Çevrimiçi durumu + sık oynanan oyuncu bildirimi; dosya yoksa yalnızca bu kapanır.
let presenceModule = null;
try {
  presenceModule = require('./presence');
} catch (err) {
  console.error(`[!] presence.js yüklenemedi, çevrimiçi durumu KAPALI: ${err.message}`);
}

// Joker / Karıştır / ıskartadan alma kuralları; dosya yoksa yalnızca bunlar kapanır.
let cardRules = null;
try {
  cardRules = require('./card_rules');
} catch (err) {
  console.error(`[!] card_rules.js yüklenemedi, yeni kartlar KAPALI: ${err.message}`);
}

// 7 günlük giriş ödülü; dosya yoksa yalnızca bu kapanır.
let dailyLogin = null;
try {
  dailyLogin = require('./daily_login');
} catch (err) {
  console.error(`[!] daily_login.js yüklenemedi, 7 günlük giriş KAPALI: ${err.message}`);
}

// Günlük görevler; dosya yoksa yalnızca bu kapanır.
let dailyQuests = null;
try {
  dailyQuests = require('./daily_quests');
} catch (err) {
  console.error(`[!] daily_quests.js yüklenemedi, günlük görevler KAPALI: ${err.message}`);
}

// Ödüllü reklam sunucu doğrulaması (SSV); dosya yoksa yalnızca bu kapanır.
let adSsv = null;
try {
  adSsv = require('./ad_ssv');
} catch (err) {
  console.error(`[!] ad_ssv.js yüklenemedi, reklam doğrulama KAPALI: ${err.message}`);
}

// index.js ile birlikte yüklenmeyen eski dosyaları açılışta ve /health'te göster.
const OUTDATED_FILES = [
  'MINIMUM_MATCH_BALANCE',
  'canEnterMatch',
  'coinsForResult',
  'coinsAfterEmoji',
  'cachedMatchEconomy',
].filter((key) => economy[key] === undefined).map((key) => `economy.${key}`);
if (!verifyAppleTransaction) OUTDATED_FILES.push('apple_purchase.js');
if (!createPushNotifier) OUTDATED_FILES.push('push_notifier.js');
if (!referralModule) OUTDATED_FILES.push('referral.js');
if (!dailyLogin) OUTDATED_FILES.push('daily_login.js');
if (!presenceModule) OUTDATED_FILES.push('presence.js');
if (!cardRules) OUTDATED_FILES.push('card_rules.js');
if (!adSsv) OUTDATED_FILES.push('ad_ssv.js');
if (!dailyQuests) OUTDATED_FILES.push('daily_quests.js');
if (!newPlayersModule) OUTDATED_FILES.push('new_players.js');
if (OUTDATED_FILES.length) {
  console.error('[SERVER_FILES_OUTDATED]', OUTDATED_FILES.join(', '));
}

const PORT = process.env.PORT || 8080;
const HEARTBEAT_INTERVAL_MS = 20000;
const RECONNECT_GRACE_MS = 15000;
const MAX_NAME_LENGTH = 16;
const MATCH_DURATION_MS = 3 * 60 * 1000;
const MATCH_DURATION_V2_MIN = 4;
const TURN_DURATION_MS = 15 * 1000;
const INTRO_DELAY_MS = 7200;
const SLOT_COUNT = 8;
const CARD_COLORS = ['RED', 'YELLOW', 'GREEN', 'BLUE'];
const GAME_EMOJIS = new Set(['😄', '🔥', '👏', '😎', '😂', '😮', '💪', '❤️']);
const FRIENDS_DAILY_MATCH_LIMIT = 10;
const FRIENDS_COOLDOWN_HOURS = 10;
const FRIENDS_COOLDOWN_MS = FRIENDS_COOLDOWN_HOURS * 60 * 60 * 1000;
const FRIENDS_EXTRA_UNLOCK_DIAMONDS = 5;
const PROFILE_FRAME_IDS = new Set([
  'winter',
  'candy',
  'makine',
  'forest',
  'king',
  'witch',
  'sea',
  'train',
]);

// --- MAĞAZA ÜRÜN KATALOĞU VE GOOGLE PLAY AYARLARI ---
const ANDROID_PACKAGE_NAME = process.env.ANDROID_PACKAGE_NAME || 'com.kodvana.cardzy';
const IOS_BUNDLE_ID = process.env.IOS_BUNDLE_ID || 'com.kodvana.cardzy';

const STORE_CATALOG = Object.freeze({
  cardzy_gold_360000: { type: 'coin', amount: 360000 },
  cardzy_gold_120000: { type: 'coin', amount: 120000 },
  cardzy_gold_40000: { type: 'coin', amount: 40000 },
  cardzy_gold_18000: { type: 'coin', amount: 18000 },
  cardzy_diamond_3000: { type: 'diamond', amount: 3000 },
  cardzy_diamond_1320: { type: 'diamond', amount: 1320 },
  cardzy_diamond_520: { type: 'diamond', amount: 520 },
  cardzy_diamond_240: { type: 'diamond', amount: 240 },
});

// --- KLASİK MOD EKONOMİ SABİTLERİ ---
const MINIMUM_MATCH_BALANCE = economy.MINIMUM_MATCH_BALANCE;
const LEAGUE_BRACKET_SIZE = 50;
const AD_POLICY_CONFIG = Object.freeze({
  ...intelligence.DEFAULT_AD_CONFIG,
  minimumInterstitialIntervalSeconds: Number(process.env.AD_INTERSTITIAL_COOLDOWN_SECONDS) || intelligence.DEFAULT_AD_CONFIG.minimumInterstitialIntervalSeconds,
  maximumInterstitialsPerSession: Number(process.env.AD_MAX_INTERSTITIALS_PER_SESSION) || intelligence.DEFAULT_AD_CONFIG.maximumInterstitialsPerSession,
  maximumRewardedAdsPerSession: Number(process.env.AD_MAX_REWARDED_PER_SESSION) || intelligence.DEFAULT_AD_CONFIG.maximumRewardedAdsPerSession,
});

// --- REKLAMLA ALTIN (KURPİYER) AYARLARI ---
const AD_GOLD_REWARD = Number(process.env.AD_GOLD_REWARD) || 150;
const AD_GOLD_LOW_THRESHOLD = 1000;
const AD_GOLD_HIGH_THRESHOLD = 10000;
const AD_GOLD_LIMIT_LOW = 2;
const AD_GOLD_LIMIT_MID = 1;
const AD_GOLD_MIN_INTERVAL_MS = 15 * 1000;

// --- GÜNLÜK SANDIK (ÖDÜLLÜ REKLAM) AYARLARI ---
const CHEST_DAILY_LIMIT = 3;
const CHEST_DIAMOND_MIN = Number(process.env.CHEST_DIAMOND_MIN) || 1;
const CHEST_DIAMOND_MAX = Number(process.env.CHEST_DIAMOND_MAX) || 3;
const CHEST_GOLD_MIN = Number(process.env.CHEST_GOLD_MIN) || 50;
const CHEST_GOLD_MAX = Number(process.env.CHEST_GOLD_MAX) || 150;
const CHEST_MIN_INTERVAL_MS = 10 * 1000;

// --- HAFTALIK LİG TABLOSU ---
const LEAGUES = [
  { id: 'BRONZE', name: 'Bronz Lig', targetCoins: 3000, targetScore: 500, minScore: 0, medalWebp: '' },
  { id: 'SILVER', name: 'Gümüş Lig', targetCoins: 7500, targetScore: 1500, minScore: 400, medalWebp: '' },
  { id: 'GOLD', name: 'Altın Lig', targetCoins: 15000, targetScore: 3500, minScore: 1200, medalWebp: '' },
  { id: 'PLATINUM', name: 'Platin Lig', targetCoins: 30000, targetScore: 7000, minScore: 2800, medalWebp: '' },
  { id: 'DIAMOND', name: 'Elmas Lig', targetCoins: 60000, targetScore: 15000, minScore: 5500, medalWebp: '' },
];

const LEAGUE_RANK_REWARDS = Object.freeze({
  1: 5,
  2: 4,
  3: 3,
});

function calculateLeagueScore(data = {}) {
  const coin = Math.max(0, Number(data.coin) || 0);
  const totalMatches = Math.max(0, Number(data.totalMatches) || 0);
  const totalWins = Math.max(0, Number(data.totalWins) || 0);
  const winStreak = Math.max(0, Number(data.winStreak) || 0);
  const consecutiveWins = Math.max(0, Number(data.consecutiveWins) || 0);
  const skillRating = Math.max(0, Number(data.playerSkillRating) || 1000);
  const abandoned = Math.max(0, Number(data.gamesAbandoned) || 0);

  const activityPoints = totalMatches * 12;
  const winPoints = totalWins * 45;
  const streakPoints = (winStreak * 35) + (consecutiveWins * 15);
  const skillPoints = Math.max(0, skillRating - 1000) * 1.5;
  const coinPoints = Math.sqrt(coin) * 4;
  const abandonPenalty = abandoned * 30;

  return Math.max(
    0,
    Math.round(activityPoints + winPoints + streakPoints + skillPoints + coinPoints - abandonPenalty),
  );
}

// --- FIREBASE ADMIN / FIRESTORE BAŞLATMA ---
let db = null;
let firebaseAuth = null;
let authReady = false;

function parseServiceAccountEnv(rawEnv) {
  if (typeof rawEnv !== 'string' || !rawEnv.trim()) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON ortam değişkeni boş veya tanımlı değil.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawEnv.trim());
  } catch (_) {
    const sanitized = rawEnv.trim().replace(/\r?\n/g, '\\n');
    parsed = JSON.parse(sanitized);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON geçerli bir JSON nesnesi değil.');
  }

  if (typeof parsed.private_key === 'string' && parsed.private_key.length > 0) {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  } else {
    throw new Error('Service account içinde private_key alanı eksik veya geçersiz.');
  }

  if (typeof parsed.client_email !== 'string' || !parsed.client_email.trim()) {
    throw new Error('Service account içinde client_email alanı eksik.');
  }

  if (typeof parsed.project_id !== 'string' || !parsed.project_id.trim()) {
    throw new Error('Service account içinde project_id alanı eksik.');
  }

  return parsed;
}

try {
  const existingApps = typeof getApps === 'function'
    ? getApps()
    : (Array.isArray(admin?.apps) ? admin.apps : []);

  if (existingApps.length === 0) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const serviceAccount = parseServiceAccountEnv(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (typeof initializeApp === 'function' && typeof cert === 'function') {
        initializeApp({ credential: cert(serviceAccount) });
      } else {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      }
    } else if (typeof initializeApp === 'function') {
      initializeApp();
    } else {
      admin.initializeApp();
    }
  }

  firebaseAuth = typeof getAuth === 'function'
    ? getAuth()
    : (typeof admin?.auth === 'function' ? admin.auth() : null);
  authReady = Boolean(firebaseAuth && typeof firebaseAuth.verifyIdToken === 'function');

  db = typeof getFirestore === 'function'
    ? getFirestore()
    : (typeof admin?.firestore === 'function' ? admin.firestore() : null);

  console.log('✅ Firestore bağlantısı aktif (UID tabanlı oyuncu profilleri)');
} catch (err) {
  console.warn(`⚠️ Firestore başlatılamadı (bellek modu aktif): ${err.message}`);
  authReady = Boolean(firebaseAuth && typeof firebaseAuth.verifyIdToken === 'function');
}

const ServerTimestamp = () => (FieldValue ? FieldValue.serverTimestamp() : admin.firestore.FieldValue.serverTimestamp());

// Zorunlu güncelleme belgesi (app_config/version): yoksa açılışta bir kez,
// kimseyi zorlamayan değerlerle (min_build 0) oluşturulur. Var olan belgeye
// asla dokunulmaz; değerler Firebase konsolundan elle değiştirilir.
const IOS_STORE_URL = 'https://apps.apple.com/tr/app/cardzy-online-fast-card-duel/id6850221897?l=tr';

async function ensureAppConfigVersion() {
  if (!db) return;
  try {
    const ref = db.collection('app_config').doc('version');
    const created = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        // Mağaza linki eksikse yalnızca onu ekle (diğer alanlara dokunma).
        if (!snap.data()?.ios_store_url) {
          tx.update(ref, { ios_store_url: IOS_STORE_URL });
        }
        return false;
      }
      tx.set(ref, {
        android_min_build: 0,
        ios_min_build: 0,
        android_latest_version: '1.1.1',
        ios_latest_version: '1.1.1',
        ios_store_url: IOS_STORE_URL,
        createdAt: ServerTimestamp(),
      });
      return true;
    });
    if (created) console.log('🆕 app_config/version oluşturuldu (min_build 0)');
  } catch (err) {
    console.warn(`⚠️ app_config/version kontrol edilemedi: ${err.message}`);
  }
}
ensureAppConfigVersion();
const TimestampFromMillis = (ms) => (Timestamp ? Timestamp.fromMillis(ms) : admin.firestore.Timestamp.fromMillis(ms));

const memoryUserStore = new Map();

function getFriendsPairKey(uidA, uidB) {
  return [String(uidA || '').trim(), String(uidB || '').trim()]
    .filter(Boolean)
    .sort()
    .join('__');
}

function defaultFriendsSeriesDoc(pairKey, uidA, uidB, duration = 3, rules = null) {
  const sorted = [String(uidA || '').trim(), String(uidB || '').trim()].sort();
  return {
    pairKey,
    uidLow: sorted[0] || '',
    uidHigh: sorted[1] || '',
    winsLow: 0,
    winsHigh: 0,
    draws: 0,
    totalPlayed: 0,
    duration: duration === 5 ? 5 : 3,
    rules: rules || { plusOneEnabled: true, plusTwoEnabled: true },
  };
}

async function loadOrCreateFriendsSeries(uidA, uidB, duration = 3, rules = null) {
  const pairKey = getFriendsPairKey(uidA, uidB);
  const sorted = [String(uidA || '').trim(), String(uidB || '').trim()].sort();
  const base = defaultFriendsSeriesDoc(pairKey, uidA, uidB, duration, rules);

  if (!db) {
    const existing = friendsSeriesSessions.get(pairKey) || base;
    friendsSeriesSessions.set(pairKey, existing);
    return {
      seriesId: pairKey,
      pairKey,
      uidLow: sorted[0],
      uidHigh: sorted[1],
      winsLow: Number(existing.winsLow) || 0,
      winsHigh: Number(existing.winsHigh) || 0,
      draws: Number(existing.draws) || 0,
      totalPlayed: Number(existing.totalPlayed) || 0,
      duration: existing.duration === 5 ? 5 : 3,
      rules: existing.rules || base.rules,
    };
  }

  const ref = db.collection('friendsSeries').doc(pairKey);
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set(base, { merge: true });
    friendsSeriesSessions.set(pairKey, base);
    return { seriesId: pairKey, ...base };
  }
  const d = snap.data() || {};
  const loaded = {
    seriesId: pairKey,
    pairKey,
    uidLow: sorted[0],
    uidHigh: sorted[1],
    winsLow: Number(d.winsLow) || 0,
    winsHigh: Number(d.winsHigh) || 0,
    draws: Number(d.draws) || 0,
    totalPlayed: Number(d.totalPlayed) || 0,
    duration: Number(d.duration) === 5 ? 5 : (duration === 5 ? 5 : 3),
    rules: d.rules || rules || base.rules,
  };
  friendsSeriesSessions.set(pairKey, loaded);
  return loaded;
}

// Arkadaş skoru yalnızca iki oyuncu birlikte oynamaya devam ederken tutulur.
// Yeni oda, oyundan çıkış veya yeni 10 hak skoru 0-0'a döndürür.
async function resetFriendsSeries(pairKey, { ownerUid, guestUid, duration, rules } = {}) {
  const parts = String(pairKey || '').split('__');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return;
  const known = friendsSeriesSessions.get(pairKey) || {};
  const fresh = {
    ...defaultFriendsSeriesDoc(
      pairKey, parts[0], parts[1], duration ?? known.duration, rules || known.rules,
    ),
    ownerUid: ownerUid || known.ownerUid || null,
    guestUid: guestUid || known.guestUid || null,
  };
  friendsSeriesSessions.set(pairKey, fresh);
  for (const uid of parts) {
    if (openSeriesByUid.get(uid) === pairKey) openSeriesByUid.delete(uid);
  }
  if (db) {
    await db.collection('friendsSeries').doc(pairKey).set({ ...fresh, updatedAt: ServerTimestamp() });
  }
}

// Maç sonu ekranından çıkan oyuncunun açık skorunu siler.
async function leaveFriendsSeries(uid) {
  const pairKey = openSeriesByUid.get(uid);
  if (!pairKey) return;
  openSeriesByUid.delete(uid);
  const activeRoom = rooms.get(pairKey);
  if (activeRoom && !activeRoom.isFinished) return;
  try {
    await resetFriendsSeries(pairKey);
  } catch (err) {
    console.warn(`[!] Arkadaş skoru sıfırlanamadı (${pairKey}): ${err.message}`);
  }
}

function seriesWinsForUid(seriesObj, uid, ownerUid) {
  if (!seriesObj) return 0;
  if (typeof seriesObj.winsLow === 'number' && typeof seriesObj.winsHigh === 'number') {
    return uid === seriesObj.uidLow ? seriesObj.winsLow : seriesObj.winsHigh;
  }
  if (typeof seriesObj.ownerWins === 'number' && typeof seriesObj.guestWins === 'number') {
    return uid === ownerUid ? seriesObj.ownerWins : seriesObj.guestWins;
  }
  return 0;
}

function getLeagueIndex(leagueId) {
  const idx = LEAGUES.findIndex((l) => l.id === leagueId);
  return idx === -1 ? 0 : idx;
}

function getLeagueConfig(leagueId) {
  return LEAGUES[getLeagueIndex(leagueId)];
}

function getCurrentWeekKey(nowMs = Date.now()) {
  const trMs = nowMs + 3 * 60 * 60 * 1000;
  const d = new Date(trMs);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function calculateBracketRank(scoreOrCoins, leagueConfig, useScore = true) {
  const target = useScore
    ? (leagueConfig.targetScore || 500)
    : leagueConfig.targetCoins;
  const ratio = Math.max(0, Math.min(1.25, scoreOrCoins / target));
  const rawRank = Math.round(LEAGUE_BRACKET_SIZE - ratio * (LEAGUE_BRACKET_SIZE - 1));
  return Math.max(1, Math.min(LEAGUE_BRACKET_SIZE, rawRank));
}

async function computePlayerRankInTier(uid, tier, myScore) {
  if (!db) return 1;
  try {
    const snap = await db.collection('users')
      .where('leagueTier', '==', tier)
      // Ligdeki herkes sıralanır; yalnızca puan için gereken alanlar okunur.
      .select('uid', 'leagueScore', 'coin', 'totalMatches', 'totalWins', 'winStreak',
        'consecutiveWins', 'playerSkillRating', 'gamesAbandoned')
      .get();
    const list = [];
    for (const doc of snap.docs) {
      const d = doc.data() || {};
      list.push({
        uid: d.uid || doc.id,
        score: typeof d.leagueScore === 'number' ? d.leagueScore : calculateLeagueScore(d),
        wins: Number(d.totalWins) || 0,
        coin: Number(d.coin) || 0,
      });
    }
    if (!list.some((item) => item.uid === uid)) {
      list.push({ uid, score: myScore, wins: 0, coin: 0 });
    }
    list.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.wins !== a.wins) return b.wins - a.wins;
      return b.coin - a.coin;
    });
    const idx = list.findIndex((item) => item.uid === uid);
    return idx >= 0 ? idx + 1 : list.length;
  } catch (err) {
    console.warn(`[LİG SIRA HATA] (${uid}): ${err.message}`);
    return 10;
  }
}

async function loadPlayerProfile(uid) {
  if (typeof uid !== 'string' || !uid) throw new Error('AUTH_REQUIRED');
  const currentWeek = getCurrentWeekKey();

  if (!db) {
    const existing = memoryUserStore.get(uid) || {
      ...intelligence.PLAYER_DEFAULTS,
      username: 'Player',
      coin: 1000,
      diamond: 1,
      uid,
      winStreak: 0,
      totalWins: 0,
      totalMatches: 0,
      totalLosses: 0,
      leagueTier: 'BRONZE',
      leagueWeekKey: currentWeek,
      playerSkillRating: 1000,
    };
    existing.leagueScore = calculateLeagueScore(existing);
    memoryUserStore.set(uid, existing);
    return existing;
  }

  const indexRef = db.collection('_player_index').doc(uid);
  const indexSnap = await indexRef.get();
  const indexedId = indexSnap.data()?.playerId;
  let playerDoc = null;
  if (typeof indexedId === 'string' && indexedId) {
    const indexed = await db.collection('users').doc(indexedId).get();
    if (indexed.exists && indexed.data()?.uid === uid) playerDoc = indexed;
  }
  if (!playerDoc) {
    const query = await db.collection('users').where('uid', '==', uid).limit(5).get();
    if (query.empty) throw new Error('PLAYER_PROFILE_NOT_FOUND');
    playerDoc = query.docs.find((doc) => doc.id === indexedId) || query.docs[0];
    await indexRef.set({ playerId: playerDoc.id }, { merge: true });
  }
  const userRef = playerDoc.ref;
  const snap = playerDoc;

  const raw = snap.data() || {};
  const missing = intelligence.missingProfileFields(raw);
  if (Object.keys(missing).length) {
    await db.runTransaction(async (tx) => {
      const latest = await tx.get(userRef);
      const latestData = latest.data() || {};
      const stillMissing = intelligence.missingProfileFields(latestData);
      if (Object.keys(stillMissing).length) {
        tx.set(userRef, stillMissing, { merge: true });
      }
    });
  }
  const profile = {
    uid,
    docId: playerDoc.id,
    username: raw.username || 'Player',
    avatar: typeof raw.avatar === 'string' && raw.avatar.trim()
      ? raw.avatar.trim()
      : null,
    profileFrame: PROFILE_FRAME_IDS.has(raw.profileFrame)
      ? raw.profileFrame
      : 'default',
    country: typeof raw.country === 'string' && raw.country.trim()
      ? raw.country.trim()
      : null,
    countryFlag: typeof raw.countryFlag === 'string' && raw.countryFlag.trim()
      ? raw.countryFlag.trim()
      : null,
    coin: typeof raw.coin === 'number' ? raw.coin : 1000,
    diamond: typeof raw.diamond === 'number' ? raw.diamond : 1,
    winStreak: typeof raw.winStreak === 'number' ? raw.winStreak : 0,
    totalWins: typeof raw.totalWins === 'number' ? raw.totalWins : 0,
    totalMatches: typeof raw.totalMatches === 'number' ? raw.totalMatches : 0,
    totalLosses: typeof raw.totalLosses === 'number' ? raw.totalLosses : 0,
    totalGamesStarted: typeof raw.totalGamesStarted === 'number' ? raw.totalGamesStarted : 0,
    totalGamesCompleted: typeof raw.totalGamesCompleted === 'number' ? raw.totalGamesCompleted : 0,
    playerSkillRating: typeof raw.playerSkillRating === 'number' ? raw.playerSkillRating : 1000,
    consecutiveWins: typeof raw.consecutiveWins === 'number' ? raw.consecutiveWins : 0,
    consecutiveLosses: typeof raw.consecutiveLosses === 'number' ? raw.consecutiveLosses : 0,
    recentResults: Array.isArray(raw.recentResults) ? raw.recentResults.slice(-20) : [],
    averageMatchDuration: typeof raw.averageMatchDuration === 'number' ? raw.averageMatchDuration : 0,
    totalMatchDuration: typeof raw.totalMatchDuration === 'number' ? raw.totalMatchDuration : 0,
    gamesAbandoned: typeof raw.gamesAbandoned === 'number' ? raw.gamesAbandoned : 0,
    leagueTier: typeof raw.leagueTier === 'string' ? raw.leagueTier : 'BRONZE',
    leagueWeekKey: typeof raw.leagueWeekKey === 'string' ? raw.leagueWeekKey : currentWeek,
    friends: Array.isArray(raw.friends) ? raw.friends : [],
    pendingLeagueResult: raw.pendingLeagueResult || null,
  };

  profile.leagueScore = calculateLeagueScore(profile);
  const updates = {};

  if (raw.leagueScore !== profile.leagueScore) {
    updates.leagueScore = profile.leagueScore;
  }

  if (profile.leagueWeekKey !== currentWeek) {
    const previousWeek = profile.leagueWeekKey;
    const oldTier = profile.leagueTier;
    const currentIdx = getLeagueIndex(oldTier);
    const currentCfg = LEAGUES[currentIdx];

    const finalRank = await computePlayerRankInTier(uid, oldTier, profile.leagueScore);
    const diamondReward = LEAGUE_RANK_REWARDS[finalRank] || 0;

    const passedByCoins = profile.coin >= currentCfg.targetCoins;
    const passedByScore = profile.leagueScore >= (currentCfg.targetScore || 500);
    const droppedByLowScore =
      currentIdx > 0 &&
      profile.leagueScore < (currentCfg.minScore || 0) &&
      finalRank > 3;

    let newTier = oldTier;
    let status = 'STAYED';

    if ((passedByCoins || passedByScore || finalRank <= 3) && currentIdx < LEAGUES.length - 1) {
      newTier = LEAGUES[currentIdx + 1].id;
      status = 'PROMOTED';
    } else if (droppedByLowScore) {
      newTier = LEAGUES[currentIdx - 1].id;
      status = 'DEMOTED';
    }

    profile.leagueTier = newTier;
    profile.leagueWeekKey = currentWeek;

    const pendingResult = {
      weekKey: previousWeek,
      status,
      oldTier,
      newTier,
      rank: finalRank,
      leagueScore: profile.leagueScore,
      diamondReward,
      claimed: false,
      createdAt: Date.now(),
    };

    profile.pendingLeagueResult = pendingResult;
    updates.leagueTier = newTier;
    updates.leagueWeekKey = currentWeek;
    updates.pendingLeagueResult = pendingResult;
  }

  if (Object.keys(updates).length > 0) {
    await userRef.set(updates, { merge: true });
  }

  profile.leagueIndex = getLeagueIndex(profile.leagueTier);
  return profile;
}

async function claimWeeklyLeagueReward(uid) {
  const profile = await loadPlayerProfile(uid);

  if (!db) {
    const pending = profile.pendingLeagueResult;
    if (!pending || pending.claimed) {
      return { ok: true, diamondsAdded: 0, alreadyClaimed: true };
    }
    const reward = Math.max(0, Number(pending.diamondReward) || 0);
    profile.diamond = Math.max(0, Number(profile.diamond) || 0) + reward;
    profile.pendingLeagueResult = null;
    memoryUserStore.set(uid, profile);
    return {
      ok: true,
      diamondsAdded: reward,
      currentDiamonds: profile.diamond,
      result: pending,
    };
  }

  const ref = db.collection('users').doc(profile.docId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data() || {};
    if (!snap.exists || data.uid !== uid) {
      throw new Error('PLAYER_PROFILE_NOT_FOUND');
    }

    const pending = data.pendingLeagueResult;
    if (!pending || pending.claimed) {
      return {
        ok: true,
        diamondsAdded: 0,
        currentDiamonds: Math.max(0, Number(data.diamond) || 0),
        alreadyClaimed: true,
      };
    }

    const reward = Math.max(0, Number(pending.diamondReward) || 0);
    const currentDiamonds = Math.max(0, Number(data.diamond) || 0);
    const nextDiamonds = currentDiamonds + reward;

    tx.set(
      ref,
      {
        diamond: nextDiamonds,
        pendingLeagueResult: FieldValue.delete(),
        lastLeagueRewardClaimedAt: ServerTimestamp(),
      },
      { merge: true },
    );

    return {
      ok: true,
      diamondsAdded: reward,
      currentDiamonds: nextDiamonds,
      result: pending,
    };
  });
}

/** Masaya göre maç sonucu (eski economy.js ile de çalışır). */
function stakeOutcome(room, result, data) {
  if (economy.settleStake && economy.stakeFor) {
    return economy.settleStake(result, { coin: data?.coin, diamond: data?.diamond }, economy.stakeFor(room?.stake));
  }
  return economy.coinsForResult(result, Math.max(0, Number(data?.coin) || 0));
}

/** Elmas masasında elmas da yazılır. */
function stakeBalanceUpdate(outcome) {
  const update = { coin: outcome.currentCoins };
  if (outcome.stakeCurrency === 'diamond') update.diamond = outcome.currentDiamonds;
  return update;
}

/** Maç sonu ekranına giden masa bilgisi. */
function stakeSummary(outcome) {
  if (!outcome.stakeId) return {};
  return {
    stakeId: outcome.stakeId,
    stakeCurrency: outcome.stakeCurrency,
    currentDiamonds: outcome.currentDiamonds,
    diamondDelta: outcome.diamondDelta,
    diamondsEarned: outcome.diamondsEarned,
    diamondsLost: outcome.diamondsLost,
  };
}

async function settleMatch(room, winnerId, reason) {
  if (Object.values(room.players).some((p) => p.isBot)) {
    return settleBotMatch(room, winnerId, reason);
  }
  const playerIds = Object.keys(room.players);
  const entries = playerIds.map((id) => {
    const player = room.players[id];
    const opponentId = playerIds.find((otherId) => otherId !== id);
    const result = winnerId ? (winnerId === id ? 'WIN' : 'LOSS') : 'DRAW';
    return { id, player, opponent: room.players[opponentId], result };
  });
  if (winnerId && !room.players[winnerId]) throw new Error('INVALID_WINNER');
  const durationSeconds = Math.max(0, Math.floor((Date.now() - room.startedAt) / 1000));
  const byUid = {};

  if (!db) {
    for (const entry of entries) {
      const profile = memoryUserStore.get(entry.player.uid) || entry.player.profile;
      const beforeCoins = Number(profile.coin) || 0;
      const isAbandoned = (reason === 'OPPONENT_LEFT' || reason === 'PLAYER_FORFEITED') && entry.result === 'LOSS';
      const stats = intelligence.recordMatch(profile, {
        result: entry.result,
        durationSeconds,
        opponentUid: entry.opponent.uid,
        opponentRating: entry.opponent.playerSkillRating,
        abandoned: isAbandoned,
      });
      const coinOutcome = stakeOutcome(room, entry.result, profile);
      const { currentCoins } = coinOutcome;
      Object.assign(profile, stats, stakeBalanceUpdate(coinOutcome));
      profile.leagueScore = calculateLeagueScore(profile);
      memoryUserStore.set(entry.player.uid, profile);
      byUid[entry.player.uid] = {
        currentCoins,
        leagueScore: profile.leagueScore,
        ...coinOutcome,
        completedThreeStreak: false,
        ...stats,
      };
    }
    return byUid;
  }

  const ledgerRef = db.collection('matchResults').doc(room.roomId);
  let leagueMoves = [];
  const settled = await db.runTransaction(async (tx) => {
    leagueMoves = [];
    const ledger = await tx.get(ledgerRef);
    const cachedEconomy = economy.cachedMatchEconomy(ledger.data());
    if (ledger.exists && cachedEconomy) return cachedEconomy;

    const indexRefs = entries.map(({ player }) =>
      db.collection('_player_index').doc(player.uid),
    );
    const indexSnapshots = await Promise.all(indexRefs.map((ref) => tx.get(ref)));
    const refs = entries.map(({ player }, index) => {
      const playerId = indexSnapshots[index].data()?.playerId || player.docId;
      return db.collection('users').doc(playerId);
    });
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    const profiles = snapshots.map((snap, index) => {
      if (!snap.exists || snap.data()?.uid !== entries[index].player.uid) {
        throw new Error('PLAYER_PROFILE_NOT_FOUND');
      }
      return snap.data();
    });
    const updated = [];
    for (let i = 0; i < entries.length; i += 1) {
      const { player, opponent, result } = entries[i];
      const data = profiles[i];
      const leagueCfg = getLeagueConfig(data.leagueTier || 'BRONZE');
      const beforeCoins = Math.max(0, Number(data.coin) || 0);
      const beforeScore = calculateLeagueScore(data);
      const oldStreak = Math.max(0, Number(data.winStreak) || 0);
      const nextStreak = result === 'WIN' ? oldStreak + 1 : 0;
      const coinOutcome = stakeOutcome(room, result, data);
      const { currentCoins, netGoldDelta, goldEarned, goldLost } = coinOutcome;
      const isAbandoned = (reason === 'OPPONENT_LEFT' || reason === 'PLAYER_FORFEITED') && result === 'LOSS';
      const stats = intelligence.recordMatch(data, {
        result,
        durationSeconds,
        opponentUid: opponent.uid,
        opponentRating: Number(profiles[1 - i].playerSkillRating) || 1000,
        abandoned: isAbandoned,
      });
      stats.winStreak = nextStreak;
      const nextScore = calculateLeagueScore({
        ...data,
        ...stats,
        coin: currentCoins,
      });
      const oldRank = calculateBracketRank(beforeScore, leagueCfg, true);
      const newRank = calculateBracketRank(nextScore, leagueCfg, true);
      const payload = {
        ...stats,
        ...stakeBalanceUpdate(coinOutcome),
        leagueScore: nextScore,
        leagueTier: data.leagueTier || 'BRONZE',
        lastMatchAt: ServerTimestamp(),
        lastMatchResult: result,
      };
      if (isAbandoned) {
        payload.adCooldownUntil = TimestampFromMillis(
          Date.now() + AD_POLICY_CONFIG.abandonmentCooldownSeconds * 1000,
        );
      }
      tx.set(refs[i], payload, { merge: true });
      leagueMoves.push({
        uid: player.uid,
        name: player.name,
        tier: payload.leagueTier,
        beforeScore,
        afterScore: nextScore,
      });
      const adDecision = intelligence.canShowInterstitial({
        ...data,
        consecutiveLosses: stats.consecutiveLosses,
        adCooldownUntil: isAbandoned
          ? Date.now() + AD_POLICY_CONFIG.abandonmentCooldownSeconds * 1000
          : data.adCooldownUntil,
      }, { matchFinished: true, config: AD_POLICY_CONFIG });
      updated.push({
        uid: player.uid,
        economy: {
          settlementConfirmed: true,
          username: player.name,
          leagueTier: payload.leagueTier,
          leagueName: leagueCfg.name,
          leagueTargetCoins: leagueCfg.targetCoins,
          leagueTargetScore: leagueCfg.targetScore,
          leagueScore: nextScore,
          preMatchCoins: beforeCoins,
          currentCoins,
          netGoldDelta,
          goldEarned,
          goldLost,
          ...stakeSummary(coinOutcome),
          completedThreeStreak: false,
          winStreak: nextStreak,
          playerSkillRating: stats.playerSkillRating,
          interstitialEligible: adDecision.allowed,
          oldRank,
          newRank,
          rankDelta: oldRank - newRank,
        },
      });
    }
    for (const item of updated) byUid[item.uid] = item.economy;
    tx.set(ledgerRef, {
      roomId: room.roomId,
      matchSource: room.matchSource || 'matchmaking',
      gameMode: room.gameMode || 'classic',
      privateRoomId: room.privateRoomId || null,
      reason,
      startedAt: TimestampFromMillis(room.startedAt),
      durationSeconds,
      settledAt: ServerTimestamp(),
      economyByUid: byUid,
    });
    return byUid;
  });
  notifyLeagueMoves(leagueMoves);
  if (presence) {
    presence.recordMatch(Object.values(room.players).map((p) => ({
      uid: p.uid,
      name: p.name,
      isBot: p.isBot,
    }))).catch((err) => console.warn(`[🟢 PRESENCE] Maç ortağı kaydedilemedi: ${err.message}`));
  }
  return settled;
}

async function settleBotMatch(room, winnerId, reason) {
  const entries = Object.keys(room.players).map((id) => ({ id, player: room.players[id] }));
  const human = entries.find((e) => !e.player.isBot);
  const bot = entries.find((e) => e.player.isBot);
  if (!human || !bot) throw new Error('INVALID_BOT_MATCH');
  if (winnerId && !room.players[winnerId]) throw new Error('INVALID_WINNER');

  const humanResult = winnerId ? (winnerId === human.id ? 'WIN' : 'LOSS') : 'DRAW';
  const botResult = winnerId ? (winnerId === bot.id ? 'WIN' : 'LOSS') : 'DRAW';
  const durationSeconds = Math.max(0, Math.floor((Date.now() - room.startedAt) / 1000));
  const isAbandoned = (reason === 'OPPONENT_LEFT' || reason === 'PLAYER_FORFEITED') && humanResult === 'LOSS';
  const humanUid = human.player.uid;

  if (!db) {
    const profile = memoryUserStore.get(humanUid) || human.player.profile;
    const beforeCoins = Number(profile.coin) || 0;
    const stats = intelligence.recordMatch(profile, {
      result: humanResult,
      durationSeconds,
      opponentUid: bot.player.uid,
      opponentRating: bot.player.playerSkillRating,
      abandoned: isAbandoned,
    });
    const coinOutcome = stakeOutcome(room, humanResult, profile);
    Object.assign(profile, stats, stakeBalanceUpdate(coinOutcome));
    profile.leagueScore = calculateLeagueScore(profile);
    memoryUserStore.set(humanUid, profile);
    botSystem.recordMatchResult(bot.player, botResult);
    return {
      [humanUid]: {
        currentCoins: coinOutcome.currentCoins,
        leagueScore: profile.leagueScore,
        ...coinOutcome,
        completedThreeStreak: false,
        ...stats,
      },
    };
  }

  const ledgerRef = db.collection('matchResults').doc(room.roomId);
  let leagueMoves = [];
  const result = await db.runTransaction(async (tx) => {
    leagueMoves = [];
    const ledger = await tx.get(ledgerRef);
    const cachedEconomy = economy.cachedMatchEconomy(ledger.data());
    if (ledger.exists && cachedEconomy) return cachedEconomy;

    const indexSnap = await tx.get(db.collection('_player_index').doc(humanUid));
    const playerId = indexSnap.data()?.playerId || human.player.docId;
    const ref = db.collection('users').doc(playerId);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data()?.uid !== humanUid) {
      throw new Error('PLAYER_PROFILE_NOT_FOUND');
    }
    const data = snap.data();

    const leagueCfg = getLeagueConfig(data.leagueTier || 'BRONZE');
    const beforeCoins = Math.max(0, Number(data.coin) || 0);
    const beforeScore = calculateLeagueScore(data);
    const oldStreak = Math.max(0, Number(data.winStreak) || 0);
    const nextStreak = humanResult === 'WIN' ? oldStreak + 1 : 0;
    const coinOutcome = stakeOutcome(room, humanResult, data);
    const { currentCoins, netGoldDelta, goldEarned, goldLost } = coinOutcome;
    const isAbandoned = (reason === 'OPPONENT_LEFT' || reason === 'PLAYER_FORFEITED') && humanResult === 'LOSS';
    const stats = intelligence.recordMatch(data, {
      result: humanResult,
      durationSeconds,
      opponentUid: bot.player.uid,
      opponentRating: Number(bot.player.playerSkillRating) || 1000,
      abandoned: isAbandoned,
    });
    stats.winStreak = nextStreak;
    const nextScore = calculateLeagueScore({
      ...data,
      ...stats,
      coin: currentCoins,
    });
    const oldRank = calculateBracketRank(beforeScore, leagueCfg, true);
    const newRank = calculateBracketRank(nextScore, leagueCfg, true);
    const payload = {
      ...stats,
      ...stakeBalanceUpdate(coinOutcome),
      leagueScore: nextScore,
      leagueTier: data.leagueTier || 'BRONZE',
      lastMatchAt: ServerTimestamp(),
      lastMatchResult: humanResult,
    };
    if (isAbandoned) {
      payload.adCooldownUntil = TimestampFromMillis(
        Date.now() + AD_POLICY_CONFIG.abandonmentCooldownSeconds * 1000,
      );
    }
    tx.set(ref, payload, { merge: true });
    leagueMoves.push({
      uid: humanUid,
      name: human.player.name,
      tier: payload.leagueTier,
      beforeScore,
      afterScore: nextScore,
    });

    const adDecision = intelligence.canShowInterstitial({
      ...data,
      consecutiveLosses: stats.consecutiveLosses,
      adCooldownUntil: isAbandoned
        ? Date.now() + AD_POLICY_CONFIG.abandonmentCooldownSeconds * 1000
        : data.adCooldownUntil,
    }, { matchFinished: true, config: AD_POLICY_CONFIG });

    const economySummary = {
      settlementConfirmed: true,
      username: human.player.name,
      leagueTier: payload.leagueTier,
      leagueName: leagueCfg.name,
      leagueTargetCoins: leagueCfg.targetCoins,
      leagueTargetScore: leagueCfg.targetScore,
      leagueScore: nextScore,
      preMatchCoins: beforeCoins,
      currentCoins,
      netGoldDelta,
      goldEarned,
      goldLost,
      ...stakeSummary(coinOutcome),
      completedThreeStreak: false,
      winStreak: nextStreak,
      playerSkillRating: stats.playerSkillRating,
      interstitialEligible: adDecision.allowed,
      oldRank,
      newRank,
      rankDelta: oldRank - newRank,
    };
    const byUid = { [humanUid]: economySummary };

    tx.set(ledgerRef, {
      roomId: room.roomId,
      matchSource: room.matchSource || 'matchmaking',
      gameMode: room.gameMode || 'classic',
      privateRoomId: null,
      botMatch: true,
      reason,
      startedAt: TimestampFromMillis(room.startedAt),
      durationSeconds,
      settledAt: ServerTimestamp(),
      economyByUid: byUid,
    });
    return byUid;
  });

  notifyLeagueMoves(leagueMoves);
  botSystem.recordMatchResult(bot.player, botResult).catch((err) => {
    console.warn(`[🤖 BOT] Sonuç kaydedilemedi: ${err.message}`);
  });
  return result;
}

async function unchangedMatchEconomy(room) {
  const result = {};
  for (const player of Object.values(room.players)) {
    if (player.isBot) continue;
    let currentCoins = Number(player.startingCoins) || 0;
    let currentScore = 0;
    if (db && player.uid) {
      try {
        const profile = await loadPlayerProfile(player.uid);
        currentCoins = Number(profile.coin) || 0;
        currentScore = Number(profile.leagueScore) || 0;
      } catch (error) {
        console.warn(`[!] Void maç bakiye okuma hatası (${player.uid}): ${error.message}`);
      }
    } else if (!db && player.uid) {
      const mem = memoryUserStore.get(player.uid);
      currentCoins = Number(mem?.coin) || currentCoins;
      currentScore = Number(mem?.leagueScore) || 0;
    }
    result[player.uid] = {
      settlementConfirmed: true,
      currentCoins,
      leagueScore: currentScore,
      netGoldDelta: 0,
      goldEarned: 0,
      goldLost: 0,
      winStreak: Number(player.careerWinStreak) || 0,
      completedThreeStreak: false,
      leagueTier: player.leagueTier || 'BRONZE',
      playerSkillRating: Number(player.playerSkillRating) || 1000,
      voided: true,
    };
  }
  return result;
}

// ===========================================================================
// KURPİYER: REKLAMLA ALTIN SİSTEMİ
// ===========================================================================

function turkeyDateKey(nowMs = Date.now()) {
  return new Date(nowMs + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function dailyAdLimitForCoins(coin) {
  if (coin < AD_GOLD_LOW_THRESHOLD) return AD_GOLD_LIMIT_LOW;
  if (coin < AD_GOLD_HIGH_THRESHOLD) return AD_GOLD_LIMIT_MID;
  return 0;
}

async function readAdGoldState(uid) {
  const today = turkeyDateKey();
  const profile = await loadPlayerProfile(uid);
  let raw = profile;
  if (db) {
    const snap = await db.collection('users').doc(profile.docId).get();
    raw = snap.data() || {};
  }
  const coin = Math.max(0, Number(raw.coin) || 0);
  const limit = dailyAdLimitForCoins(coin);
  const used = raw.adGoldDate === today
    ? Math.max(0, Number(raw.adGoldCount) || 0)
    : 0;
  return { coin, limit, used, today };
}

async function getAdGoldOffer(uid) {
  const state = await readAdGoldState(uid);
  const remaining = Math.max(0, state.limit - state.used);
  return {
    eligible: remaining > 0 && !uidIsAlreadyPlaying(uid),
    coin: state.coin,
    dailyLimit: state.limit,
    usedToday: state.used,
    remaining,
    reward: AD_GOLD_REWARD,
  };
}

async function claimAdGoldReward(uid) {
  if (uidIsAlreadyPlaying(uid)) throw new Error('AD_REWARD_IN_MATCH');
  const now = Date.now();
  const today = turkeyDateKey(now);

  if (!db) {
    const profile = memoryUserStore.get(uid) || (await loadPlayerProfile(uid));
    const coin = Math.max(0, Number(profile.coin) || 0);
    const limit = dailyAdLimitForCoins(coin);
    const used = profile.adGoldDate === today
      ? Math.max(0, Number(profile.adGoldCount) || 0)
      : 0;
    if (limit <= 0) throw new Error('AD_REWARD_NOT_ELIGIBLE');
    if (used >= limit) throw new Error('AD_REWARD_LIMIT');
    if (now - (Number(profile.adGoldLastMs) || 0) < AD_GOLD_MIN_INTERVAL_MS) {
      throw new Error('AD_REWARD_TOO_FAST');
    }
    profile.coin = coin + AD_GOLD_REWARD;
    profile.adGoldDate = today;
    profile.adGoldCount = used + 1;
    profile.adGoldLastMs = now;
    profile.leagueScore = calculateLeagueScore(profile);
    memoryUserStore.set(uid, profile);
    return {
      reward: AD_GOLD_REWARD,
      currentCoins: profile.coin,
      remaining: Math.max(0, limit - (used + 1)),
    };
  }

  const profile = await loadPlayerProfile(uid);
  const ref = db.collection('users').doc(profile.docId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data();
    if (!snap.exists || data?.uid !== uid) throw new Error('PLAYER_PROFILE_NOT_FOUND');

    const coin = Math.max(0, Number(data.coin) || 0);
    const limit = dailyAdLimitForCoins(coin);
    const used = data.adGoldDate === today
      ? Math.max(0, Number(data.adGoldCount) || 0)
      : 0;

    if (limit <= 0) throw new Error('AD_REWARD_NOT_ELIGIBLE');
    if (used >= limit) throw new Error('AD_REWARD_LIMIT');
    if (now - (Number(data.adGoldLastMs) || 0) < AD_GOLD_MIN_INTERVAL_MS) {
      throw new Error('AD_REWARD_TOO_FAST');
    }

    const nextCoins = coin + AD_GOLD_REWARD;
    const nextScore = calculateLeagueScore({ ...data, coin: nextCoins });
    tx.set(ref, {
      coin: nextCoins,
      leagueScore: nextScore,
      adGoldDate: today,
      adGoldCount: used + 1,
      adGoldLastMs: now,
      lastAdGoldAt: ServerTimestamp(),
    }, { merge: true });

    return {
      reward: AD_GOLD_REWARD,
      currentCoins: nextCoins,
      remaining: Math.max(0, limit - (used + 1)),
    };
  });
}

function rollChestDiamonds() {
  const min = Math.max(1, CHEST_DIAMOND_MIN);
  const max = Math.max(min, CHEST_DIAMOND_MAX);
  return min + Math.floor(Math.random() * (max - min + 1));
}

function rollChestGold() {
  const min = Math.max(1, CHEST_GOLD_MIN);
  const max = Math.max(min, CHEST_GOLD_MAX);
  return min + Math.floor(Math.random() * (max - min + 1));
}

async function claimChestReward(uid) {
  if (uidIsAlreadyPlaying(uid)) throw new Error('CHEST_IN_MATCH');
  const now = Date.now();
  const today = turkeyDateKey(now);
  const giveDiamond = Math.random() < 0.5;
  const diamonds = giveDiamond ? rollChestDiamonds() : 0;
  const gold = giveDiamond ? 0 : rollChestGold();

  if (!db) {
    const profile = memoryUserStore.get(uid) || (await loadPlayerProfile(uid));
    const used = profile.chestDate === today
      ? Math.max(0, Number(profile.chestCount) || 0)
      : 0;
    if (used >= CHEST_DAILY_LIMIT) throw new Error('CHEST_LIMIT');
    if (now - (Number(profile.chestLastMs) || 0) < CHEST_MIN_INTERVAL_MS) {
      throw new Error('CHEST_TOO_FAST');
    }
    if (diamonds > 0) {
      profile.diamond = Math.max(0, Number(profile.diamond) || 0) + diamonds;
    }
    if (gold > 0) {
      profile.coin = Math.max(0, Number(profile.coin) || 0) + gold;
      profile.leagueScore = calculateLeagueScore(profile);
    }
    profile.chestDate = today;
    profile.chestCount = used + 1;
    profile.chestLastMs = now;
    memoryUserStore.set(uid, profile);
    return {
      diamonds,
      gold,
      currentDiamonds: Math.max(0, Number(profile.diamond) || 0),
      remaining: Math.max(0, CHEST_DAILY_LIMIT - (used + 1)),
    };
  }

  const profile = await loadPlayerProfile(uid);
  const ref = db.collection('users').doc(profile.docId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data();
    if (!snap.exists || data?.uid !== uid) throw new Error('PLAYER_PROFILE_NOT_FOUND');

    const used = data.chestDate === today
      ? Math.max(0, Number(data.chestCount) || 0)
      : 0;
    if (used >= CHEST_DAILY_LIMIT) throw new Error('CHEST_LIMIT');
    if (now - (Number(data.chestLastMs) || 0) < CHEST_MIN_INTERVAL_MS) {
      throw new Error('CHEST_TOO_FAST');
    }

    const currentDiamonds = Math.max(0, Number(data.diamond) || 0);
    const nextDiamonds = diamonds > 0 ? currentDiamonds + diamonds : currentDiamonds;
    const update = {
      chestDate: today,
      chestCount: used + 1,
      chestLastMs: now,
      lastChestAt: ServerTimestamp(),
    };
    if (diamonds > 0) update.diamond = nextDiamonds;
    if (gold > 0) {
      const nextCoins = Math.max(0, Number(data.coin) || 0) + gold;
      update.coin = nextCoins;
      update.leagueScore = calculateLeagueScore({ ...data, coin: nextCoins });
    }
    tx.set(ref, update, { merge: true });

    return {
      diamonds,
      gold,
      currentDiamonds: nextDiamonds,
      remaining: Math.max(0, CHEST_DAILY_LIMIT - (used + 1)),
    };
  });
}

// --- 7 GÜNLÜK GİRİŞ ÖDÜLÜ ---
async function claimDailyLogin(uid, { doubled = false } = {}) {
  if (!dailyLogin) throw new Error('LOGIN_UNAVAILABLE');
  if (uidIsAlreadyPlaying(uid)) throw new Error('LOGIN_IN_MATCH');
  const today = turkeyDateKey(Date.now());

  if (!db) {
    const profile = memoryUserStore.get(uid) || (await loadPlayerProfile(uid));
    const plan = dailyLogin.planClaim(profile, today, { doubled });
    profile.coin = Math.max(0, Number(profile.coin) || 0) + plan.gold;
    profile.diamond = Math.max(0, Number(profile.diamond) || 0) + plan.diamonds;
    Object.assign(profile, plan.update);
    profile.leagueScore = calculateLeagueScore(profile);
    memoryUserStore.set(uid, profile);
    return { day: plan.day, gold: plan.gold, diamonds: plan.diamonds, doubled: plan.doubled, surprise: plan.surprise === true };
  }

  const profile = await loadPlayerProfile(uid);
  const ref = db.collection('users').doc(profile.docId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data();
    if (!snap.exists || data?.uid !== uid) throw new Error('PLAYER_PROFILE_NOT_FOUND');
    const plan = dailyLogin.planClaim(data, today, { doubled });
    const update = { ...plan.update, lastLoginRewardAt: ServerTimestamp() };
    if (plan.gold > 0) {
      const nextCoins = Math.max(0, Number(data.coin) || 0) + plan.gold;
      update.coin = nextCoins;
      update.leagueScore = calculateLeagueScore({ ...data, coin: nextCoins });
    }
    if (plan.diamonds > 0) {
      update.diamond = Math.max(0, Number(data.diamond) || 0) + plan.diamonds;
    }
    tx.set(ref, update, { merge: true });
    console.log(`[🎁 GİRİŞ] ${profile.docId} ${plan.day}. gün${plan.doubled ? ' (2 KAT)' : ''}: +${plan.gold} altın +${plan.diamonds} elmas`);
    return { day: plan.day, gold: plan.gold, diamonds: plan.diamonds, doubled: plan.doubled, surprise: plan.surprise === true };
  });
}

// --- GÜNLÜK GÖREVLER ---
/** Maç bitince (eşleşme/bot) görev ilerlemesini yazar; maçı bekletmez. */
async function recordDailyQuestProgress(room, winnerId, leaverId) {
  const statesByUid = {};
  if (!dailyQuests || room.matchSource === 'friends') return statesByUid;
  const today = turkeyDateKey(Date.now());
  for (const [pid, p] of Object.entries(room.players)) {
    if (!p || p.isBot || !p.uid || pid === leaverId) continue;
    const progress = {
      played: 1,
      won: winnerId && winnerId === pid ? 1 : 0,
      jokers: Math.max(0, Number(p.jokersPlaced) || 0),
    };
    try {
      if (!db) {
        const profile = memoryUserStore.get(p.uid) || (await loadPlayerProfile(p.uid));
        profile.dailyQuests = dailyQuests.addProgress(profile, today, progress);
        memoryUserStore.set(p.uid, profile);
        statesByUid[p.uid] = profile.dailyQuests;
        continue;
      }
      const docId = p.docId || (await loadPlayerProfile(p.uid)).docId;
      const ref = db.collection('users').doc(docId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data()?.uid !== p.uid) return;
        const next = dailyQuests.addProgress(snap.data(), today, progress);
        tx.set(ref, { dailyQuests: next }, { merge: true });
        statesByUid[p.uid] = next;
      });
    } catch (err) {
      console.warn(`[!] Görev ilerlemesi yazılamadı (${p.uid}): ${err.message}`);
    }
  }
  return statesByUid;
}

async function claimDailyQuest(uid, questId) {
  if (!dailyQuests) throw new Error('QUEST_UNAVAILABLE');
  const today = turkeyDateKey(Date.now());
  const applyPlan = (data, plan) => {
    const update = { dailyQuests: plan.state };
    if (plan.gold > 0) {
      const nextCoins = Math.max(0, Number(data.coin) || 0) + plan.gold;
      update.coin = nextCoins;
      update.leagueScore = calculateLeagueScore({ ...data, coin: nextCoins });
    }
    if (plan.diamonds > 0) {
      update.diamond = Math.max(0, Number(data.diamond) || 0) + plan.diamonds;
    }
    return update;
  };

  if (!db) {
    const profile = memoryUserStore.get(uid) || (await loadPlayerProfile(uid));
    const plan = dailyQuests.planQuestClaim(profile, today, String(questId || ''));
    Object.assign(profile, applyPlan(profile, plan));
    memoryUserStore.set(uid, profile);
    return { questId: plan.quest.id, gold: plan.gold, diamonds: plan.diamonds };
  }

  const profile = await loadPlayerProfile(uid);
  const ref = db.collection('users').doc(profile.docId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data();
    if (!snap.exists || data?.uid !== uid) throw new Error('PLAYER_PROFILE_NOT_FOUND');
    const plan = dailyQuests.planQuestClaim(data, today, String(questId || ''));
    tx.set(ref, applyPlan(data, plan), { merge: true });
    console.log(`[🎯 GÖREV] ${profile.docId} ${plan.quest.id}: +${plan.gold} altın +${plan.diamonds} elmas`);
    return { questId: plan.quest.id, gold: plan.gold, diamonds: plan.diamonds };
  });
}

const AD_ERROR_MESSAGES = {
  QUEST_UNAVAILABLE: 'Görevler şu an kullanılamıyor.',
  QUEST_UNKNOWN: 'Böyle bir görev yok.',
  QUEST_NOT_DONE: 'Bu görev henüz tamamlanmadı.',
  QUEST_ALREADY_CLAIMED: 'Bu görevin ödülünü zaten aldın.',
  AD_NOT_VERIFIED: 'Reklam izlemesi doğrulanamadı, tekrar dene.',
  LOGIN_ALREADY_CLAIMED: 'Bugünkü giriş ödülünü zaten aldın.',
  LOGIN_UNAVAILABLE: 'Giriş ödülü şu an kullanılamıyor.',
  LOGIN_IN_MATCH: 'Maç sırasında giriş ödülü alınamaz.',
  CHEST_LIMIT: 'Bugünkü sandık haklarını kullandın.',
  CHEST_TOO_FAST: 'Çok hızlı denedin, birazdan tekrar dene.',
  CHEST_IN_MATCH: 'Maç sırasında sandık açılamaz.',
  MATCH_BONUS_UNAVAILABLE: 'Bu maç için bonus yok.',
  MATCH_BONUS_CLAIMED: 'Bu maçın bonusu zaten alındı.',
  AD_REWARD_NOT_ELIGIBLE: 'Şu an reklam ödülü için uygun değilsin.',
  AD_REWARD_LIMIT: 'Bugünkü reklam hakkın doldu.',
  AD_REWARD_TOO_FAST: 'Çok hızlı denedin, birazdan tekrar dene.',
  AD_REWARD_IN_MATCH: 'Maç sırasında ödül alınamaz.',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function authenticateHttpRequest(req) {
  const header = String(req.headers['authorization'] || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new Error('AUTH_REQUIRED');
  if (!authReady || !firebaseAuth) throw new Error('AUTH_UNAVAILABLE');
  const decoded = await firebaseAuth.verifyIdToken(match[1].trim());
  return decoded.uid;
}

// Maç sonu reklam bonusu: kazanana kazancı kadar, kaybedene kaybının yarısı.
// Tutarı maç kaydı belirler; aynı maç için bir kez verilir.
const MATCH_BONUS_WINDOW_MS = 30 * 60 * 1000;

async function claimMatchBonus(uid, roomId) {
  if (typeof roomId !== 'string' || !/^[\w-]{1,64}$/.test(roomId)) {
    throw new Error('MATCH_BONUS_UNAVAILABLE');
  }
  if (!db) throw new Error('MATCH_BONUS_UNAVAILABLE');
  const { docId } = await loadPlayerProfile(uid);
  const userRef = db.collection('users').doc(docId);
  const ledgerRef = db.collection('matchResults').doc(roomId);

  return db.runTransaction(async (tx) => {
    const [ledgerSnap, userSnap] = await Promise.all([tx.get(ledgerRef), tx.get(userRef)]);
    const ledger = ledgerSnap.data();
    const result = ledger?.economyByUid?.[uid];
    const data = userSnap.data();
    if (!result || ledger.matchSource === 'friends') throw new Error('MATCH_BONUS_UNAVAILABLE');
    if (!data || data.uid !== uid) throw new Error('PLAYER_PROFILE_NOT_FOUND');
    if (ledger.bonusByUid?.[uid] !== undefined) throw new Error('MATCH_BONUS_CLAIMED');
    if (Date.now() - (ledger.settledAt?.toMillis?.() || 0) > MATCH_BONUS_WINDOW_MS) {
      throw new Error('MATCH_BONUS_UNAVAILABLE');
    }

    // Elmas masası: kazanana kazancı kadar elmas, kaybedene kaybının yarısı.
    if (result.stakeCurrency === 'diamond') {
      const dEarned = Math.max(0, Number(result.diamondsEarned) || 0);
      const dLost = Math.max(0, Number(result.diamondsLost) || 0);
      const dReward = dEarned || Math.ceil(dLost / 2);
      if (dReward <= 0) throw new Error('MATCH_BONUS_UNAVAILABLE');
      const nextDiamonds = Math.max(0, Number(data.diamond) || 0) + dReward;
      tx.set(userRef, { diamond: nextDiamonds }, { merge: true });
      tx.set(ledgerRef, { bonusByUid: { [uid]: dReward } }, { merge: true });
      return {
        reward: dReward,
        currency: 'diamond',
        currentDiamonds: nextDiamonds,
        currentCoins: Math.max(0, Number(data.coin) || 0),
      };
    }

    const earned = Math.max(0, Number(result.goldEarned) || 0);
    const lost = Math.max(0, Number(result.goldLost) || 0);
    const reward = earned || Math.round(lost / 2);
    if (reward <= 0) throw new Error('MATCH_BONUS_UNAVAILABLE');

    const nextCoins = Math.max(0, Number(data.coin) || 0) + reward;
    tx.set(userRef, {
      coin: nextCoins,
      leagueScore: calculateLeagueScore({ ...data, coin: nextCoins }),
    }, { merge: true });
    tx.set(ledgerRef, { bonusByUid: { [uid]: reward } }, { merge: true });
    return { reward, currentCoins: nextCoins };
  });
}

// --- Ödüllü reklam doğrulama (SSV) ---
const ssvKeyStore = adSsv ? adSsv.createKeyStore() : null;
const memoryAdTokens = new Map();
const adTokenLedger = adSsv ? adSsv.createTokenLedger({
  async get(token) {
    if (!db) return memoryAdTokens.get(token) || null;
    const snap = await db.collection('adRewardTokens').doc(token).get();
    return snap.exists ? snap.data() : null;
  },
  async set(token, data) {
    if (!db) {
      memoryAdTokens.set(token, data);
      return;
    }
    await db.collection('adRewardTokens').doc(token).set(data);
  },
}) : null;

async function handleAdSsvCallback(req, res) {
  const rawQuery = (req.url || '').split('?').slice(1).join('?');
  try {
    let keys = await ssvKeyStore.get();
    let result = adSsv.verifySsvQuery(rawQuery, keys);
    if (!result.ok && result.reason === 'UNKNOWN_KEY') {
      keys = await ssvKeyStore.get(true);
      result = adSsv.verifySsvQuery(rawQuery, keys);
    }
    if (!result.ok) {
      console.warn(`[📺 SSV] reddedildi: ${result.reason}`);
      res.writeHead(400);
      res.end();
      return;
    }
    // Konsoldaki "Doğrula" testi custom_data göndermez; yine de 200 dön.
    if (result.token) await adTokenLedger.record(result);
    res.writeHead(200);
    res.end();
  } catch (err) {
    console.warn(`[📺 SSV] hata: ${err.message}`);
    res.writeHead(500);
    res.end();
  }
}

/**
 * Ödülden önce reklamın gerçekten izlendiğini kontrol eder.
 * AD_SSV_MODE=log (varsayılan): yalnızca kaydeder. enforce: doğrulanmazsa reddeder.
 */
async function checkAdToken(uid, token, purpose) {
  if (!adSsv || !adTokenLedger) return;
  const mode = adSsv.ssvMode();
  if (mode === 'off') return;
  const run = adSsv.waitForConsume(adTokenLedger, token, uid, purpose)
    .catch((err) => `ERROR:${err.message}`);
  if (mode === 'log') {
    run.then((status) => {
      console.log(`[📺 SSV] ${purpose} ${uid.slice(0, 6)} → ${status}`);
    });
    return;
  }
  const status = await run;
  console.log(`[📺 SSV] ${purpose} ${uid.slice(0, 6)} → ${status}`);
  if (status !== 'OK') throw new Error('AD_NOT_VERIFIED');
}

async function handleAdHttp(req, res, path) {
  let uid;
  try {
    uid = await authenticateHttpRequest(req);
  } catch (err) {
    sendJson(res, 401, {
      ok: false,
      code: 'AUTH_REQUIRED',
      message: 'Oturum doğrulanamadı.',
    });
    return;
  }

  try {
    if (path === '/ad-offer') {
      const offer = await getAdGoldOffer(uid);
      sendJson(res, 200, { ok: true, ...offer });
      return;
    }

    const body = req.method === 'POST' ? await readJsonBody(req).catch(() => ({})) : {};
    const adToken = typeof body?.adToken === 'string' ? body.adToken : null;

    if (path === '/chest-reward') {
      await checkAdToken(uid, adToken, 'sandik');
      const chest = await claimChestReward(uid);
      sendJson(res, 200, { ok: true, ...chest });
      return;
    }

    if (path === '/daily-login') {
      const doubled = body?.doubled === true;
      if (doubled) await checkAdToken(uid, adToken, 'giris_2kat');
      sendJson(res, 200, { ok: true, ...(await claimDailyLogin(uid, { doubled })) });
      return;
    }

    if (path === '/daily-quest') {
      sendJson(res, 200, { ok: true, ...(await claimDailyQuest(uid, body?.questId)) });
      return;
    }

    if (path === '/match-bonus') {
      const { roomId } = body || {};
      await checkAdToken(uid, adToken, 'mac_bonus');
      sendJson(res, 200, { ok: true, ...(await claimMatchBonus(uid, roomId)) });
      return;
    }

    await checkAdToken(uid, adToken, 'altin');
    const result = await claimAdGoldReward(uid);
    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    const known = AD_ERROR_MESSAGES[err.message];
    if (known) {
      sendJson(res, 409, { ok: false, code: err.message, message: known });
      return;
    }
    sendJson(res, 500, {
      ok: false,
      code: 'SERVER_ERROR',
      message: 'Sunucu hatası, tekrar dene.',
    });
  }
}

async function handleLeagueHttp(req, res, path) {
  let uid;
  try {
    uid = await authenticateHttpRequest(req);
  } catch (err) {
    sendJson(res, 401, {
      ok: false,
      code: 'AUTH_REQUIRED',
      message: 'Oturum doğrulanamadı.',
    });
    return;
  }

  try {
    if (path === '/league-status') {
      const profile = await loadPlayerProfile(uid);
      sendJson(res, 200, {
        ok: true,
        leagueTier: profile.leagueTier,
        leagueWeekKey: profile.leagueWeekKey,
        leagueScore: profile.leagueScore,
        pendingLeagueResult: profile.pendingLeagueResult || null,
      });
      return;
    }

    const claimed = await claimWeeklyLeagueReward(uid);
    sendJson(res, 200, claimed);
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      code: 'SERVER_ERROR',
      message: 'Lig bilgisi işlenemedi.',
    });
  }
}

// ===========================================================================
// MAĞAZA: GOOGLE PLAY SATIN ALMA DOĞRULAMA
// ===========================================================================

let cachedGoogleAccessToken = { token: null, expiresAt: 0 };

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getGooglePlayAccessToken() {
  const now = Date.now();
  if (cachedGoogleAccessToken.token && cachedGoogleAccessToken.expiresAt - 60000 > now) {
    return cachedGoogleAccessToken.token;
  }

  if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new Error('SERVICE_ACCOUNT_MISSING');
  }
  const credentials = parseServiceAccountEnv(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp,
  }));

  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = base64UrlEncode(signer.sign(credentials.private_key));
  const jwt = `${signingInput}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`,
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`GOOGLE_OAUTH_FAILED_${tokenRes.status}: ${errText}`);
  }

  const tokenData = await tokenRes.json();
  cachedGoogleAccessToken = {
    token: tokenData.access_token,
    expiresAt: now + (Number(tokenData.expires_in) || 3600) * 1000,
  };
  return tokenData.access_token;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 32 * 1024) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function verifyAndroidPurchaseWithGoogle(productId, purchaseToken) {
  const accessToken = await getGooglePlayAccessToken();
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(ANDROID_PACKAGE_NAME)}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;

  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`GOOGLE_PLAY_VERIFY_HTTP_${response.status}: ${errText}`);
  }

  const data = await response.json();
  if (data?.purchaseState !== 0) {
    throw new Error('PURCHASE_NOT_COMPLETED');
  }
  return data;
}

async function handleVerifyPurchaseHttp(req, res) {
  let uid;
  try {
    uid = await authenticateHttpRequest(req);
  } catch (err) {
    sendJson(res, 401, {
      ok: false,
      code: 'AUTH_REQUIRED',
      message: 'Oturum doğrulanamadı.',
    });
    return;
  }

  try {
    const body = await readJsonBody(req);
    const productId = String(body.productId || '').trim();
    const purchaseToken = String(body.purchaseToken || '').trim();
    const platform = String(body.platform || 'android').trim();

    const catalogItem = STORE_CATALOG[productId];
    if (!catalogItem) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_PRODUCT',
        message: 'Geçersiz ürün kimliği.',
      });
      return;
    }
    if (!purchaseToken) {
      sendJson(res, 400, {
        ok: false,
        code: 'MISSING_TOKEN',
        message: 'Satın alma fişi eksik.',
      });
      return;
    }

    // Her satın alma mağazasında doğrulanır; bilinmeyen platform reddedilir.
    let purchaseKey;
    if (platform === 'android') {
      await verifyAndroidPurchaseWithGoogle(productId, purchaseToken);
      purchaseKey = createHash('sha256').update(purchaseToken).digest('hex');
    } else if (platform === 'ios') {
      if (!verifyAppleTransaction) throw new Error('APPLE_VERIFIER_MISSING');
      const appleTx = verifyAppleTransaction(purchaseToken, { bundleId: IOS_BUNDLE_ID, productId });
      // Aynı işlem yeniden imzalanıp gelse de bir kez sayılır.
      purchaseKey = `apple_${appleTx.transactionId}`;
    } else {
      throw new Error('UNSUPPORTED_PLATFORM');
    }

    if (!db) {
      sendJson(res, 503, {
        ok: false,
        code: 'DB_UNAVAILABLE',
        message: 'Veritabanı hazır değil.',
      });
      return;
    }

    const purchaseRef = db.collection('processedPurchases').doc(purchaseKey);
    const profile = await loadPlayerProfile(uid);
    const userRef = db.collection('users').doc(profile.docId);

    const updatedBalance = await db.runTransaction(async (tx) => {
      const existingPurchase = await tx.get(purchaseRef);
      if (existingPurchase.exists) {
        throw new Error('ALREADY_PROCESSED');
      }

      const userSnap = await tx.get(userRef);
      const userData = userSnap.data() || {};
      const field = catalogItem.type;
      const currentVal = Math.max(0, Number(userData[field]) || 0);
      const nextVal = currentVal + catalogItem.amount;

      const userUpdate = { [field]: nextVal };
      if (field === 'coin') {
        userUpdate.leagueScore = calculateLeagueScore({ ...userData, coin: nextVal });
      }

      tx.set(purchaseRef, {
        uid,
        productId,
        platform,
        type: catalogItem.type,
        amount: catalogItem.amount,
        processedAt: ServerTimestamp(),
      });

      tx.set(userRef, userUpdate, { merge: true });
      return { [field]: nextVal };
    });

    sendJson(res, 200, { ok: true, added: catalogItem, balance: updatedBalance });
  } catch (err) {
    if (err.message === 'ALREADY_PROCESSED') {
      sendJson(res, 200, { ok: true, alreadyProcessed: true });
      return;
    }
    console.warn('[PURCHASE_REJECTED]', JSON.stringify({ code: err.message.slice(0, 80) }));
    sendJson(res, 400, {
      ok: false,
      code: 'VERIFY_FAILED',
      message: 'Satın alma doğrulanamadı.',
    });
  }
}

const server = http.createServer((req, res) => {
  const path = (req.url || '').split('?')[0];

  if (path === '/' || path === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'cardzy-game-server',
      revision: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7),
      authReady,
      firestoreReady: Boolean(db),
      outdatedFiles: OUTDATED_FILES,
    }));
    return;
  }

  if (path === '/admob-ssv' && req.method === 'GET') {
    if (adSsv) {
      handleAdSsvCallback(req, res);
    } else {
      res.writeHead(503);
      res.end();
    }
    return;
  }

  if (path === '/ad-offer' && req.method === 'GET') {
    handleAdHttp(req, res, path);
    return;
  }

  if (['/ad-reward', '/chest-reward', '/match-bonus', '/daily-login', '/daily-quest'].includes(path) && req.method === 'POST') {
    handleAdHttp(req, res, path);
    return;
  }

  if (path === '/league-status' && req.method === 'GET') {
    handleLeagueHttp(req, res, path);
    return;
  }

  if (path === '/claim-league-reward' && req.method === 'POST') {
    handleLeagueHttp(req, res, path);
    return;
  }

  if ((path === '/referral-status' && req.method === 'GET')
    || (['/referral-claim', '/referral-progress'].includes(path) && req.method === 'POST')) {
    handleReferralHttp(req, res, path);
    return;
  }

  if (path === '/verify-purchase' && req.method === 'POST') {
    handleVerifyPurchaseHttp(req, res);
    return;
  }

  res.writeHead(404);
  res.end();
});

const wss = new WebSocket.Server({ server, maxPayload: 16 * 1024 });

let matchmakingQueue = [];
const rooms = new Map();
const privateRooms = new Map();
const privateInvites = new Map();
const friendsSeriesSessions = new Map();
const openSeriesByUid = new Map(); // maç sonu ekranındaki oyuncu -> pairKey
const memoryFriendRequests = new Map();
const pendingDisconnectTimers = new Map();
// Bağlantısı kopukken biten maçın sonucu (geri bağlanınca gösterilir).
const RECENT_GAME_OVER_MS = 3 * 60 * 1000;
const recentGameOverByUid = new Map();
function rememberGameOver(uid, payload) {
  if (!uid) return;
  const now = Date.now();
  if (recentGameOverByUid.size > 2000) {
    for (const [key, entry] of recentGameOverByUid) {
      if (now - entry.at >= RECENT_GAME_OVER_MS) recentGameOverByUid.delete(key);
    }
  }
  recentGameOverByUid.set(uid, { payload, at: now });
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Cardzy Oyun Sunucusu ${PORT} portunda çalışıyor...`);
});

// --- BİLDİRİMLER ---
function isUidOnline(uid) {
  for (const client of wss.clients) {
    if (client.uid === uid && client.readyState === WebSocket.OPEN) return true;
  }
  return false;
}

const pushNotifier = createPushNotifier && getMessaging
  ? createPushNotifier({
      getDb: () => db,
      getMessaging: () => {
        try {
          return db ? getMessaging() : null;
        } catch (_) {
          return null;
        }
      },
      isOnline: isUidOnline,
      Timestamp: { fromMillis: TimestampFromMillis },
      FieldValue: FieldValue || admin.firestore.FieldValue,
    })
  : null;
if (pushNotifier) {
  pushNotifier.start();
  console.log('🔔 Bildirim sistemi aktif');
}

const newPlayersReporter = newPlayersModule && db
  ? newPlayersModule.createNewPlayersReporter({ getDb: () => db })
  : null;
if (newPlayersReporter) {
  newPlayersReporter.start();
  console.log('📈 Günlük yeni oyuncu raporu aktif (dailyStats)');
}

const referralService = referralModule
  ? referralModule.createReferralService({
      getDb: () => db,
      FieldValue: FieldValue || admin.firestore.FieldValue,
      Timestamp: { fromMillis: TimestampFromMillis },
      calculateLeagueScore,
      onReferrerRewarded: async (referrerUid, { name, gold }) => {
        for (const client of wss.clients) {
          if (client.uid === referrerUid && client.readyState === WebSocket.OPEN) {
            safeSend(client, { type: 'referral:rewarded', name, gold });
          }
        }
        if (pushNotifier) await pushNotifier.sendToUid(referrerUid, 'referral_reward', { name });
      },
    })
  : null;

const presence = presenceModule
  ? presenceModule.createPresence({
      getDb: () => db,
      listClients: () => [...wss.clients].filter((c) => c.readyState === WebSocket.OPEN),
      notifyUid: (uid, payload) => notifyUid(uid, payload),
      isPlaying: (uid) => uidIsAlreadyPlaying(uid),
      sendPush: pushNotifier
        ? (uid, kind, vars) => pushNotifier.sendToUid(uid, kind, vars)
        : null,
    })
  : null;
if (presence) {
  presence.start();
  console.log('🟢 Çevrimiçi durumu aktif');
}

async function handleReferralHttp(req, res, path) {
  let uid;
  try {
    uid = await authenticateHttpRequest(req);
  } catch (err) {
    sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', message: 'Oturum doğrulanamadı.' });
    return;
  }
  if (!referralService) {
    sendJson(res, 503, { ok: false, code: 'REFERRAL_UNAVAILABLE', message: 'Davet sistemi kapalı.' });
    return;
  }
  try {
    if (path === '/referral-status') {
      sendJson(res, 200, { ok: true, ...(await referralService.status(uid)) });
      return;
    }
    const body = await readJsonBody(req);
    if (path === '/referral-claim') {
      sendJson(res, 200, { ok: true, ...(await referralService.claim(uid, body?.code)) });
      return;
    }
    const event = ['ad', 'check', 'seen'].includes(body?.event) ? body.event : 'check';
    sendJson(res, 200, { ok: true, ...(await referralService.progress(uid, event)) });
  } catch (err) {
    const known = referralModule.REFERRAL_ERROR_MESSAGES[err.message];
    if (known) {
      sendJson(res, 409, { ok: false, code: err.message, message: known });
      return;
    }
    console.warn(`[🎁 DAVET] ${path} hatası (${uid}): ${err.message}`);
    sendJson(res, 500, { ok: false, code: 'SERVER_ERROR', message: 'Sunucu hatası, tekrar dene.' });
  }
}

function notifyLeagueMoves(moves) {
  if (!pushNotifier || !Array.isArray(moves) || moves.length === 0) return;
  pushNotifier.notifyLeagueOvertakes(moves).catch((err) => {
    console.warn(`[🔔 PUSH] Lig bildirimi hatası: ${err.message}`);
  });
}

const botSystem = createBotSystem({
  getDb: () => db,
  WebSocket,
  randomUUID,
  economy,
  rooms,
  SLOT_COUNT,
  INTRO_DELAY_MS,
  emojis: [...GAME_EMOJIS],
  TimestampFromMillis,
  ServerTimestamp,
  createMatchRoom,
  handleGameAction,
  broadcastRoomState,
  removeFromQueue,
  isQueued: (entry) => matchmakingQueue.includes(entry),
});
botSystem.init().catch((err) => {
  console.error(`[🤖 BOT] Havuz hazırlanamadı: ${err.message}`);
});

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createFullDeck(rules = null, cardsV2 = false) {
  const deck = [];
  for (let copy = 0; copy < 2; copy++) {
    for (const color of CARD_COLORS) {
      for (let value = 0; value <= 9; value++) {
        deck.push({ type: 'NUMBER', value, color });
      }
    }
  }
  // v2: +1/+2 yalnızca extraV2Cards'tan gelir (maç boyunca 2'şer tane).
  const v2Deck = Boolean(cardsV2 && cardRules);
  for (const color of v2Deck ? [] : CARD_COLORS) {
    if (!rules || rules.plusOneEnabled !== false) {
      deck.push({ type: 'PLUS_ONE', value: 1, color });
    }
    if (!rules || rules.plusTwoEnabled !== false) {
      deck.push({ type: 'PLUS_TWO', value: 2, color });
    }
  }
  if (v2Deck) {
    deck.push(...cardRules.extraV2Cards(rules));
  }
  return shuffleArray(deck);
}

function isSpecialCard(card) {
  if (cardRules) return cardRules.isSpecialCard(card);
  return card && (card.type === 'PLUS_ONE' || card.type === 'PLUS_TWO');
}

/** İki oyuncu da yeni kartları destekliyor mu? (botlar her zaman destekler) */
function supportsCardsV2(ws) {
  return Boolean(cardRules && ws && (ws.isBot || ws.cardsV2 === true));
}

function ensureDeckHasCards(room) {
  if (room.deck.length > 0) return;

  if (room.discardPile.length > 1) {
    const topCard = room.discardPile.pop();
    room.deck = shuffleArray([...room.discardPile]);
    room.discardPile = [topCard];
  } else {
    // Kartlar tükendi: yalnızca sayı kartı ekle ki joker/+1/+2 çoğalmasın.
    room.deck = createFullDeck(room.rules, false).filter((c) => c.type === 'NUMBER');
  }
}

function calculateUsefulDrawChance(room, player) {
  const openCount = player.slots.filter((s) => s.revealed).length;
  const closedCount = SLOT_COUNT - openCount;
  if (closedCount <= 0) return 0;

  const now = Date.now();
  const activeStart = (room.startedAt || now) + INTRO_DELAY_MS;
  const totalDuration = Math.max(30000, (room.endsAt || now) - activeStart);
  const elapsed = Math.max(0, now - activeStart);
  const timeProgress = Math.min(1, elapsed / totalDuration);

  let chance = 0.46;

  if (closedCount <= 2) {
    chance += 0.14;
  } else if (closedCount <= 4) {
    chance += 0.08;
  }

  const dryStreak = Math.max(0, Number(player.dryStreak) || 0);
  chance += Math.min(0.28, dryStreak * 0.11);

  if (timeProgress > 0.35) {
    chance += ((timeProgress - 0.35) / 0.65) * 0.26;
  }

  const hits = Math.max(0, Number(player.consecutiveHits) || 0);
  if (hits >= 4) {
    chance -= Math.min(0.22, (hits - 3) * 0.07);
  }

  if (room.cardsV2) {
    // v2: daha az şans, daha çok strateji; özel kartlar da gelebilsin.
    return Math.max(0.12, Math.min(0.5, chance * 0.35));
  }
  return Math.max(0.22, Math.min(0.86, chance));
}

/** Maçın geçen kısmı (0–1), tanıtım süresi hariç. */
function matchTimeProgress(room) {
  const now = Date.now();
  const activeStart = (room.startedAt || now) + INTRO_DELAY_MS;
  const total = Math.max(30000, (room.endsAt || now) - activeStart);
  return Math.min(1, Math.max(0, now - activeStart) / total);
}

function drawRandomCard(room, player = null) {
  ensureDeckHasCards(room);

  // v2: şans esaslı çekiş; geride kalan ve karavana serisindeki oyuncu biraz
  // desteklenir, zaman ilerledikçe isabet artar (maç süreden bitmesin).
  if (room.cardsV2 && cardRules && cardRules.drawOdds && player && Array.isArray(player.slots)) {
    const opp = Object.values(room.players || {}).find((p) => p && p !== player);
    const myOpen = player.slots.filter((s) => s.revealed).length;
    const oppOpen = opp ? opp.slots.filter((s) => s.revealed).length : myOpen;
    // KARIŞTIR: maç başına bir kez, zamanı gelince desteden gelir.
    if (cardRules.shuffleDrawIndex) {
      // Tek KARIŞTIR şansı daha az olana (eşitse çekene) gelir.
      const shuffleOk = !player.againstMustWin
        && (!opp || (Number(player.luckEdge) || 0) >= (Number(opp.luckEdge) || 0) - 0.06);
      const si = cardRules.shuffleDrawIndex(room, Math.random, shuffleOk);
      if (si >= 0) {
        const [sh] = room.deck.splice(si, 1);
        if (sh) return sh;
      }
    }
    const progress = matchTimeProgress(room);
    // +1/+2 iki oyuncuya eşit: payını almamış oyuncuya ara sıra verilir.
    if (room.fairness && cardRules.owedFlipIndex && player.drawsMade > 0) {
      const fi = cardRules.owedFlipIndex(room.deck, player, oppOpen, progress, Math.random);
      if (fi >= 0) {
        const [flip] = room.deck.splice(fi, 1);
        if (flip) {
          cardRules.noteDrawn(player, flip);
          return flip;
        }
      }
    }
    const odds = cardRules.drawOdds({
      closedCount: SLOT_COUNT - myOpen,
      openDiff: oppOpen - myOpen,
      dryStreak: Number(player.dryStreak) || 0,
      timeProgress: progress,
      hot: Boolean(player.hotTurn),
      edge: Number(player.luckEdge) || 0,
      mustWin: Boolean(player.mustWin),
      againstMustWin: Boolean(player.againstMustWin),
      natural: cardRules.naturalOdds ? cardRules.naturalOdds(room.deck, player) : 0.5,
      firstDraw: !(player.drawsMade > 0),
    });
    player.drawsMade = (Number(player.drawsMade) || 0) + 1;
    const idx = cardRules.pickDrawIndex(
      room.deck,
      player,
      Math.random() < odds,
      Math.random,
      cardRules.missSpecialShare ? cardRules.missSpecialShare(progress) : 0.38,
      cardRules.specialAllowed ? (c) => cardRules.specialAllowed(player, c) : null,
    );
    const [picked] = room.deck.splice(idx, 1);
    if (picked && cardRules.noteDrawn) cardRules.noteDrawn(player, picked);
    if (picked) return picked;
  }

  if (player && Array.isArray(player.slots)) {
    const neededSlots = new Set();
    for (const s of player.slots) {
      if (!s.revealed) neededSlots.add(s.slotIndex);
    }

    if (neededSlots.size > 0) {
      const usefulChance = calculateUsefulDrawChance(room, player);

      if (Math.random() < usefulChance) {
        const matchingIndices = [];
        for (let i = 0; i < room.deck.length; i++) {
          const c = room.deck[i];
          if (c && c.type === 'NUMBER' && neededSlots.has(c.value)) {
            matchingIndices.push(i);
          }
        }

        if (matchingIndices.length > 0) {
          const chosenDeckIdx =
            matchingIndices[Math.floor(Math.random() * matchingIndices.length)];
          const [pickedCard] = room.deck.splice(chosenDeckIdx, 1);
          return pickedCard;
        }
      }
    }
  }

  return room.deck.pop();
}

function createInitialSlots(deck) {
  const slots = [];
  for (let i = 1; i <= SLOT_COUNT; i++) {
    const idx = deck.findIndex((c) => c.type === 'NUMBER');
    let card;
    if (idx !== -1) {
      [card] = deck.splice(idx, 1);
    } else {
      card = { type: 'NUMBER', value: Math.floor(Math.random() * 10), color: 'RED' };
    }
    slots.push({
      slotIndex: i,
      card,
      revealed: false,
    });
  }
  return slots;
}

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function cleanName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return 'Oyuncu';
  return name.slice(0, MAX_NAME_LENGTH);
}

function normalizeUsername(raw) {
  return cleanName(raw).toLocaleLowerCase('tr-TR');
}

function canPlaceCard(playerState, card) {
  if (cardRules) return cardRules.canPlaceAnywhere(playerState, card);
  if (!card || card.type !== 'NUMBER') return false;
  const val = card.value;
  if (val < 1 || val > SLOT_COUNT) return false;
  const targetSlot = playerState.slots[val - 1];
  return Boolean(targetSlot && !targetSlot.revealed);
}

function scheduleTurnTimer(room, extraDelayMs = 0) {
  if (!room || room.isFinished) return;
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }

  const duration = TURN_DURATION_MS + extraDelayMs;
  room.turnDurationMs = TURN_DURATION_MS;
  room.turnEndsAt = Date.now() + duration;

  room.turnTimer = setTimeout(() => {
    handleTurnTimeout(room.roomId);
  }, duration);
}

function handleTurnTimeout(roomId) {
  const room = rooms.get(roomId);
  if (!room || room.isFinished) return;

  const activeId = room.turnPlayerId;
  const player = room.players[activeId];
  const opponentId = Object.keys(room.players).find((id) => id !== activeId);
  const opponent = room.players[opponentId];
  if (!player || !opponent) return;

  let discardedCard = null;
  if (player.heldCard) {
    discardedCard = player.heldCard;
    if (discardedCard.type === 'NUMBER') {
      room.discardPile.push(discardedCard);
    } else {
      room.deck.push(discardedCard);
      shuffleArray(room.deck);
    }
    player.heldCard = null;
  }

  player.pendingFlipCount = 0;
  player.specialFromHeld = false;
  player.placedThisTurn = false;
  player.consecutiveHits = 0;
  player.placementsThisTurn = 0;
  room.turnPlayerId = opponentId;

  scheduleTurnTimer(room, 0);
  broadcastRoomState(room, {
    kind: discardedCard && discardedCard.type === 'NUMBER'
      ? 'CARD_DISCARDED'
      : 'TURN_TIMEOUT',
    actorId: activeId,
    card: discardedCard,
    nextTurnPlayerId: opponentId,
  });
}

function broadcastRoomState(room, eventMeta = null) {
  if (!room || room.isFinished) return;

  const now = Date.now();
  const remainingMs = Math.max(0, room.endsAt - now);
  const turnRemainingMs = Math.max(0, (room.turnEndsAt || now) - now);
  const playerIds = Object.keys(room.players);

  // Özel kartlar (joker, KARIŞTIR, +1, +2) gizlidir: rakip ne çektiğini ve
  // elinde ne sakladığını görmez; yalnızca kullanınca etkisini görür.
  const isSecretCard = (c) => Boolean(c && c.type !== 'NUMBER');
  const SECRET_EVENTS = new Set(['CARD_DRAWN', 'SPECIAL_KEPT', 'TURN_TIMEOUT']);
  const eventFor = (pid) => {
    if (!eventMeta || String(eventMeta.actorId) === String(pid)) return eventMeta;
    if (SECRET_EVENTS.has(eventMeta.kind) && isSecretCard(eventMeta.card)) {
      return { ...eventMeta, card: null, hiddenSpecial: true };
    }
    return eventMeta;
  };

  playerIds.forEach((pid) => {
    const me = room.players[pid];
    const oppId = playerIds.find((id) => id !== pid);
    const opp = room.players[oppId];

    const sanitizeSlots = (slots) =>
      slots.map((s) => ({
        slotIndex: s.slotIndex,
        revealed: s.revealed,
        card: s.revealed ? s.card : null,
      }));

    safeSend(me.ws, {
      type: 'GAME_STATE_UPDATE',
      roomId: room.roomId,
      isYourTurn: room.turnPlayerId === pid,
      remainingMs,
      turnRemainingMs,
      turnDurationMs: room.turnDurationMs || TURN_DURATION_MS,
      deckCount: room.deck.length,
      cardsV2: room.cardsV2 === true,
      serverTime: now,
      topDiscard: room.discardPile.length > 0
        ? room.discardPile[room.discardPile.length - 1]
        : null,
      you: {
        id: pid,
        name: me.name,
        avatar: me.avatar || null,
        profileFrame: me.profileFrame || 'default',
        countryFlag: me.countryFlag || null,
        heldCard: me.heldCard,

        savedSpecialCards: me.savedSpecialCards || [],
        hasCarryCard: Boolean(me.carryCard),
        chainLimit: room.cardsV2 && cardRules ? cardRules.chainLimitFor(me) : 0,
        placementsThisTurn: me.placementsThisTurn || 0,
        pendingFlipCount: me.pendingFlipCount || 0,
        mustDiscard: me.heldCard && me.heldCard.type === 'NUMBER'
          ? !canPlaceCard(me, me.heldCard)
          : false,
        openCount: me.slots.filter((s) => s.revealed).length,
        slots: sanitizeSlots(me.slots),
      },
      opponent: {
        id: oppId,
        name: opp.name,
        avatar: opp.avatar || null,
        profileFrame: opp.profileFrame || 'default',
        countryFlag: opp.countryFlag || null,
        heldCard: isSecretCard(opp.heldCard) ? null : opp.heldCard,
        heldHidden: isSecretCard(opp.heldCard),

        savedSpecialCards: [],
        savedSpecialCount: (opp.savedSpecialCards || []).length,
        hasCarryCard: Boolean(opp.carryCard),
        chainLimit: room.cardsV2 && cardRules ? cardRules.chainLimitFor(opp) : 0,
        pendingFlipCount: opp.pendingFlipCount || 0,
        openCount: opp.slots.filter((s) => s.revealed).length,
        slots: sanitizeSlots(opp.slots),
      },
      event: eventFor(pid),
    });
  });

  botSystem.onRoomBroadcast(room, eventMeta);
}

async function handleSendEmoji(ws, data) {
  if (!ws.uid) {
    try {
      ws.uid = await verifyClientAuth(data);
    } catch (_) {
      safeSend(ws, {
        type: 'EMOJI_SEND_FAILED',
        code: 'AUTH_REQUIRED',
      });
      return;
    }
  }

  let room = rooms.get(ws.roomId);
  if (!room) {
    room = [...rooms.values()].find(
      (r) => !r.isFinished && r.players && r.players[ws.id],
    );
    if (room) ws.roomId = room.roomId;
  }

  const player = room?.players?.[ws.id];
  if (!room || room.isFinished || !player) {
    safeSend(ws, {
      type: 'EMOJI_SEND_FAILED',
      code: 'MATCH_NOT_AVAILABLE',
    });
    return;
  }

  if (typeof data.emoji !== 'string' || !GAME_EMOJIS.has(data.emoji)) {
    safeSend(ws, { type: 'EMOJI_SEND_FAILED', code: 'INVALID_EMOJI' });
    return;
  }

  if (player.emojiSendInFlight) {
    safeSend(ws, { type: 'EMOJI_SEND_FAILED', code: 'SEND_IN_PROGRESS' });
    return;
  }

  player.emojiSendInFlight = true;
  let remainingCoins;
  try {
    remainingCoins = await chargeForEmoji(ws.uid, player);
  } catch (error) {
    const code = emojiErrorCode(error);
    const errorId = randomUUID().slice(0, 8);
    const details = JSON.stringify({
      errorId,
      code,
      roomId: room.roomId,
      hasBot: Boolean(room.hasBot),
      firestoreCode: error?.code ?? null,
      reason: error?.message,
    });
    if (code === 'INSUFFICIENT_COINS') {
      console.warn('[EMOJI_SEND_FAILED]', details);
    } else {
      console.error('[EMOJI_SEND_FAILED]', details, error);
    }
    safeSend(ws, { type: 'EMOJI_SEND_FAILED', code, errorId });
    return;
  } finally {
    player.emojiSendInFlight = false;
  }

  safeSend(ws, { type: 'EMOJI_SENT', remainingCoins });
  // Ödeme sırasında soket yenilenmiş olabilir; oyuncunun güncel kimliğini kullan.
  const actorId = Object.keys(room.players).find((id) => room.players[id] === player) || ws.id;
  broadcastRoomState(room, { kind: 'PLAYER_EMOJI', actorId, emoji: data.emoji });
}

// Sunucuda eski economy.js kalsa bile emoji ücreti (10 altın) çalışsın.
const coinsAfterEmoji = economy.coinsAfterEmoji || ((balance) => {
  const numericBalance = Number(balance);
  if (!Number.isFinite(numericBalance)) throw new Error('INVALID_COIN_BALANCE');
  const current = Math.max(0, Math.trunc(numericBalance));
  if (current < 10) throw new Error('INSUFFICIENT_COINS');
  return current - 10;
});

async function chargeForEmoji(uid, player) {
  if (!db) {
    const memProfile = memoryUserStore.get(uid) || { coin: 1000 };
    memProfile.coin = coinsAfterEmoji(memProfile.coin);
    memoryUserStore.set(uid, memProfile);
    return memProfile.coin;
  }

  // docId maç kurulurken yüklendi; profili yeniden yükleyip yazmaya gerek yok.
  const playerDocId = player.docId || (await loadPlayerProfile(uid)).docId;
  return db.runTransaction(async (tx) => {
    const indexSnap = await tx.get(db.collection('_player_index').doc(uid));
    const resolvedDocId = indexSnap.data()?.playerId || playerDocId;
    if (typeof resolvedDocId !== 'string' || !resolvedDocId) {
      throw new Error('PLAYER_PROFILE_NOT_FOUND');
    }

    const playerRef = db.collection('users').doc(resolvedDocId);
    const playerSnap = await tx.get(playerRef);
    const profile = playerSnap.data();
    if (!playerSnap.exists || (profile?.uid && profile.uid !== uid)) {
      throw new Error('PLAYER_PROFILE_NOT_FOUND');
    }

    const nextCoins = coinsAfterEmoji(profile.coin ?? 0);
    tx.set(playerRef, { uid, coin: nextCoins }, { merge: true });
    return nextCoins;
  });
}

const LEAVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const FREQUENT_LEAVES_24H = 3;

/** Maçtan ayrılmayı kaydeder; son 24 saatteki ayrılma sayısını döndürür. */
async function recordMatchLeave(player) {
  const fallback = { leaves24h: 1, frequent: false };
  if (!player || player.isBot || !db || !player.docId) return fallback;
  try {
    const now = Date.now();
    const ref = db.collection('users').doc(player.docId);
    const snap = await ref.get();
    const prev = Array.isArray(snap.data()?.recentLeaves) ? snap.data().recentLeaves : [];
    const recent = [
      ...prev.filter((t) => typeof t === 'number' && now - t < 7 * LEAVE_WINDOW_MS),
      now,
    ].slice(-20);
    const leaves24h = recent.filter((t) => now - t < LEAVE_WINDOW_MS).length;
    const frequent = leaves24h >= FREQUENT_LEAVES_24H;
    await ref.set(
      {
        recentLeaves: recent,
        leaveCount: (FieldValue || admin.firestore.FieldValue).increment(1),
        frequentLeaver: frequent,
        lastLeaveAt: ServerTimestamp(),
      },
      { merge: true },
    );
    if (frequent) {
      console.warn(`[🚪 AYRILAN] ${player.name || player.uid} son 24 saatte ${leaves24h} kez maçtan ayrıldı`);
    }
    return { leaves24h, frequent };
  } catch (err) {
    console.warn(`[!] Ayrılma kaydedilemedi (${player.uid}): ${err.message}`);
    return fallback;
  }
}

async function finishMatch(room, winnerId, reason) {
  if (!room || room.isFinished) return;
  room.isFinished = true;
  room.finishReason = reason;
  botSystem.onRoomFinished(room);

  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }

  const playerIds = Object.keys(room.players);
  const isForfeitOrLeave = reason === 'OPPONENT_LEFT' || reason === 'PLAYER_FORFEITED';
  let economyByUid = {};
  let friendsProgressByUid = {};
  let effectiveWinnerId = winnerId;
  let seriesSession = null;

  if (room.matchSource === 'friends') {
    economyByUid = await unchangedMatchEconomy(room);
    if (!isForfeitOrLeave) {
      try {
        friendsProgressByUid = await recordFriendsMatchProgress(room);
      } catch (error) {
        console.error(`[!] Arkadaş maç ilerlemesi kaydedilemedi (${room.roomId}): ${error.message}`);
        friendsProgressByUid = {};
      }
    }

    const pList = Object.entries(room.players).map(([pid, p]) => ({ pid, ...p }));
    const ownerPlayer = pList.find((p) => p.uid === room.ownerUid) || pList[0];
    const guestPlayer = pList.find((p) => p.uid !== ownerPlayer.uid) || pList[1];
    const pairKey = getFriendsPairKey(ownerPlayer?.uid, guestPlayer?.uid) || (room.privateRoomId || room.roomId);
    const sortedUids = [ownerPlayer?.uid, guestPlayer?.uid].filter(Boolean).sort();
    const uidLow = sortedUids[0] || '';
    const uidHigh = sortedUids[1] || '';

    const currentSeries = await loadOrCreateFriendsSeries(
      ownerPlayer?.uid,
      guestPlayer?.uid,
      room.duration || 3,
      room.rules,
    );

    let winsLow = Number(currentSeries.winsLow) || 0;
    let winsHigh = Number(currentSeries.winsHigh) || 0;
    let draws = Number(currentSeries.draws) || 0;
    let totalPlayed = Number(currentSeries.totalPlayed) || 0;

    // Ayrılan (buton, oyunu kapatma ya da bağlantı kopması) her durumda
    // kaybetmiş sayılır; skor tabloya işlenir.
    {
      totalPlayed += 1;
      const winnerUid = effectiveWinnerId ? room.players[effectiveWinnerId]?.uid : null;
      if (winnerUid && winnerUid === uidLow) {
        winsLow += 1;
      } else if (winnerUid && winnerUid === uidHigh) {
        winsHigh += 1;
      } else {
        draws += 1;
      }

      const updatedSeriesDoc = {
        pairKey,
        ownerUid: ownerPlayer?.uid,
        guestUid: guestPlayer?.uid,
        uidLow,
        uidHigh,
        winsLow,
        winsHigh,
        draws,
        totalPlayed,
        duration: room.duration || 3,
        rules: room.rules || { plusOneEnabled: true, plusTwoEnabled: true },
      };

      friendsSeriesSessions.set(pairKey, updatedSeriesDoc);
      if (db && pairKey) {
        try {
          await db.collection('friendsSeries').doc(pairKey).set(
            {
              ...updatedSeriesDoc,
              updatedAt: ServerTimestamp(),
            },
            { merge: true },
          );
        } catch (err) {
          console.warn(`[!] Arkadaş skoru kaydedilemedi (${pairKey}): ${err.message}`);
        }
      }
    }

    seriesSession = {
      seriesId: pairKey,
      pairKey,
      ownerUid: ownerPlayer?.uid,
      guestUid: guestPlayer?.uid,
      uidLow,
      uidHigh,
      winsLow,
      winsHigh,
      draws,
      totalPlayed,
    };
  } else {
    try {
      economyByUid = await settleMatch(room, effectiveWinnerId, reason);
    } catch (err) {
      try {
        const saved = db
          ? await db.collection('matchResults').doc(room.roomId).get()
          : null;
        if (saved?.exists && saved.data()?.economyByUid) {
          economyByUid = saved.data().economyByUid;
        } else {
          effectiveWinnerId = null;
          economyByUid = await unchangedMatchEconomy(room);
        }
      } catch (_) {
        effectiveWinnerId = null;
        economyByUid = await unchangedMatchEconomy(room);
      }
    }
  }

  // Maçı yarıda bırakanı kaydet; sık ayrılanlar işaretlenir.
  let leaverId = null;
  let leavePenalty = null;
  if (isForfeitOrLeave && effectiveWinnerId) {
    leaverId = playerIds.find((id) => id !== effectiveWinnerId) || null;
    if (leaverId) leavePenalty = await recordMatchLeave(room.players[leaverId]);
  }
  // Maç sonu ekranı görev ilerlemesini göstersin (en fazla 2,5 sn beklenir).
  let questStatesByUid = {};
  try {
    questStatesByUid = await Promise.race([
      recordDailyQuestProgress(room, effectiveWinnerId, leaverId),
      new Promise((resolve) => setTimeout(() => resolve({}), 2500)),
    ]);
  } catch (_) {
    questStatesByUid = {};
  }

  for (const pid of playerIds) {
    const me = room.players[pid];
    if (me.uid) clearPendingDisconnectForUid(me.uid);
    const oppId = playerIds.find((id) => id !== pid);
    const opp = room.players[oppId];

    const myOpen = me.slots.filter((s) => s.revealed).length;
    const oppOpen = opp.slots.filter((s) => s.revealed).length;

    let result = 'DRAW';
    if (effectiveWinnerId) {
      result = effectiveWinnerId === pid ? 'WIN' : 'LOSE';
    }

    const economySummary = economyByUid[me.uid] || null;
    const isOwner = seriesSession ? seriesSession.ownerUid === me.uid : false;
    const yourSeriesWins = seriesSession
      ? seriesWinsForUid(seriesSession, me.uid, seriesSession.ownerUid)
      : 0;
    const oppSeriesWins = seriesSession
      ? seriesWinsForUid(seriesSession, opp.uid, seriesSession.ownerUid)
      : 0;

    const gameOverPayload = {
      type: 'GAME_OVER',
      roomId: room.roomId,
      seriesId: seriesSession?.seriesId || room.privateRoomId || room.roomId,
      matchSource: room.matchSource || 'matchmaking',
      gameMode: room.gameMode || 'classic',
      result,
      reason,
      yourOpenCount: myOpen,
      opponentOpenCount: oppOpen,
      yourSlots: me.slots,
      opponentSlots: opp.slots,
      economy: economySummary,
      friendsProgress: friendsProgressByUid[me.uid] || null,
      friendsSeries: seriesSession
        ? {
            seriesId: seriesSession.seriesId,
            isOwner,
            totalPlayed: seriesSession.totalPlayed,
            yourWins: yourSeriesWins,
            opponentWins: oppSeriesWins,
            draws: seriesSession.draws,
          }
        : null,
      leagues: LEAGUES,
      leavePenalty: pid === leaverId ? leavePenalty : null,
      dailyQuests: questStatesByUid[me.uid] || null,
      yourTotalMatches: Number.isFinite(Number(me.totalMatches)) ? Number(me.totalMatches) : null,
    };
    safeSend(me.ws, gameOverPayload);
    if (me.uid && !me.isBot) rememberGameOver(me.uid, gameOverPayload);

    if (me.ws) {
      me.ws.roomId = null;
    }
    if (seriesSession && me.uid) openSeriesByUid.set(me.uid, seriesSession.pairKey);
  }

  rooms.delete(room.roomId);

  console.log(`[🏆] Oda ${room.roomId} tamamlandı. Kazanan: ${winnerId || 'BERABERE'} (${reason})`);
}

async function handleFriendsRematchStart(ws, request) {
  if (!ws.uid) return privateRoomError(ws, 'AUTH_REQUIRED', 'Oturum doğrulanamadı.');
  const requestedSeriesId = String(request?.seriesId || '').trim();
  let session = friendsSeriesSessions.get(requestedSeriesId);

  if (!session && requestedSeriesId.includes('__')) {
    const parts = requestedSeriesId.split('__');
    if (parts.length === 2 && parts.includes(ws.uid)) {
      const otherUid = parts[0] === ws.uid ? parts[1] : parts[0];
      session = await loadOrCreateFriendsSeries(ws.uid, otherUid);
      session.ownerUid = ws.uid;
      session.guestUid = otherUid;
    }
  }

  if (!session) {
    return privateRoomError(ws, 'SERIES_NOT_FOUND', 'Arkadaş oyun oturumu sona ermiş.');
  }

  if (!session.ownerUid || !session.guestUid) {
    const parts = String(session.pairKey || requestedSeriesId).split('__');
    if (parts.length === 2) {
      session.ownerUid = ws.uid;
      session.guestUid = parts[0] === ws.uid ? parts[1] : parts[0];
    }
  }

  if (session.ownerUid !== ws.uid) {
    return privateRoomError(ws, 'NOT_ROOM_OWNER', 'Sadece odayı kuran oyuncu başlatabilir.');
  }

  const ownerWs = [...wss.clients].find(
    (c) => c.readyState === WebSocket.OPEN && c.uid === session.ownerUid,
  );
  const guestWs = [...wss.clients].find(
    (c) => c.readyState === WebSocket.OPEN && c.uid === session.guestUid,
  );

  if (!ownerWs || !guestWs) {
    return privateRoomError(ws, 'OPPONENT_OFFLINE', 'Arkadaşın şu an çevrimdışı.');
  }

  // Oyunculardan biri online sırada bekliyor ya da online maçtaysa arkadaş
  // maçını başlatma: aksi halde iki maç birbirine karışıyordu.
  const busyOnline = [session.ownerUid, session.guestUid].some((u) =>
    matchmakingQueue.some((e) => e.uid === u) ||
    [...rooms.values()].some((r) => !r.isFinished && r.matchSource !== 'friends' &&
      Object.values(r.players).some((p) => p?.uid === u)),
  );
  if (busyOnline) {
    return privateRoomError(ws, 'ALREADY_IN_MATCH', 'Oyunculardan biri zaten bir maçta.');
  }

  for (const activeRoom of [...rooms.values()]) {
    if (activeRoom.isFinished) continue;
    const hasOwner = Object.values(activeRoom.players).some((p) => p.uid === session.ownerUid);
    const hasGuest = Object.values(activeRoom.players).some((p) => p.uid === session.guestUid);
    if ((hasOwner || hasGuest) && activeRoom.matchSource === 'friends') {
      activeRoom.isFinished = true;
      if (activeRoom.timer) clearTimeout(activeRoom.timer);
      if (activeRoom.turnTimer) clearTimeout(activeRoom.turnTimer);
      rooms.delete(activeRoom.roomId);
      ownerWs.roomId = null;
      guestWs.roomId = null;
    }
  }

  if (ownerWs.roomId || guestWs.roomId) {
    return privateRoomError(ws, 'ALREADY_IN_MATCH', 'Oyunculardan biri zaten bir maçta.');
  }

  try {
    const ownerProgress = await checkFriendsDailyLimit(session.ownerUid);
    const guestProgress = await getFriendsProgress(session.guestUid);

    const ownerProfile = await loadPlayerProfile(session.ownerUid);
    const guestProfile = await loadPlayerProfile(session.guestUid);

    const pairKey = getFriendsPairKey(session.ownerUid, session.guestUid) || session.seriesId;
    await loadOrCreateFriendsSeries(session.ownerUid, session.guestUid, session.duration, session.rules);

    const p1 = {
      ws: ownerWs,
      playerName: cleanName(ownerProfile.username),
      uid: session.ownerUid,
      profile: ownerProfile,
    };
    const p2 = {
      ws: guestWs,
      playerName: cleanName(guestProfile.username),
      uid: session.guestUid,
      profile: guestProfile,
    };

    const match = createMatchRoom(p1, p2, {
      roomId: pairKey,
      ownerUid: session.ownerUid,
      duration: session.duration,
      rules: session.rules,
      friendsLevelByUid: {
        [session.ownerUid]: ownerProgress.level,
        [session.guestUid]: guestProgress.level,
      },
      isFriendsContinuation: true,
    });

    safeSend(ownerWs, {
      ...buildMatchFoundPayload(ownerWs, guestWs, match),
      type: 'private_room:started',
      privateRoomCode: pairKey,
      seriesId: pairKey,
      isOwner: true,
    });
    safeSend(guestWs, {
      ...buildMatchFoundPayload(guestWs, ownerWs, match),
      type: 'private_room:started',
      privateRoomCode: pairKey,
      seriesId: pairKey,
      isOwner: false,
      opponentName: p1.playerName,
    });
  } catch (err) {
    privateRoomError(
      ws,
      err.message === 'FRIENDS_DAILY_LIMIT' ? 'FRIENDS_DAILY_LIMIT' : 'REMATCH_FAILED',
      err.message === 'FRIENDS_DAILY_LIMIT'
        ? `10 arkadaş maç hakkı doldu! ${FRIENDS_COOLDOWN_HOURS} saat sonra yenilenir veya ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas ile 10 hak daha açabilirsin.`
        : 'Yeni maç başlatılamadı.',
    );
  }
}

const unlockExtraInFlight = new Set();

function friendsLimitReached(raw, nowMs = Date.now()) {
  if (resolveCooldownUntilMs(raw, nowMs) > nowMs) return true;
  return raw.friendsMatchesDate === utcDateKey(new Date(nowMs)) &&
    (Number(raw.friendsMatchesToday) || 0) >= FRIENDS_DAILY_MATCH_LIMIT;
}

async function handleFriendsUnlockExtra(ws, request) {
  if (!ws.uid) return privateRoomError(ws, 'AUTH_REQUIRED', 'Oturum doğrulanamadı.');
  const seriesId = String(request?.seriesId || '').trim();
  let session = friendsSeriesSessions.get(seriesId);
  let targetUid = ws.uid;

  if (!session && seriesId.includes('__')) {
    const parts = seriesId.split('__');
    if (parts.length === 2 && parts.includes(ws.uid)) {
      const otherUid = parts[0] === ws.uid ? parts[1] : parts[0];
      session = await loadOrCreateFriendsSeries(ws.uid, otherUid);
    }
  }

  if (session?.ownerUid && session.ownerUid !== ws.uid) {
    return privateRoomError(ws, 'NOT_ROOM_OWNER', `Sadece oda sahibi ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas ile kilidi açabilir.`);
  }

  if (unlockExtraInFlight.has(targetUid)) return;
  unlockExtraInFlight.add(targetUid);
  try {
    const ownerProfile = await loadPlayerProfile(targetUid);
    let nextDiamonds = Math.max(0, Number(ownerProfile.diamond) || 0);

    if (db) {
      const ownerRef = db.collection('users').doc(ownerProfile.docId);

      await db.runTransaction(async (tx) => {
        const ownerSnap = await tx.get(ownerRef);
        const ownerData = ownerSnap.data() || {};
        if (!friendsLimitReached(ownerData)) throw new Error('UNLOCK_NOT_NEEDED');
        const currentDiamonds = Math.max(0, Number(ownerData.diamond) || 0);
        if (currentDiamonds < FRIENDS_EXTRA_UNLOCK_DIAMONDS) {
          throw new Error('INSUFFICIENT_DIAMONDS');
        }

        nextDiamonds = currentDiamonds - FRIENDS_EXTRA_UNLOCK_DIAMONDS;
        tx.set(
          ownerRef,
          {
            diamond: nextDiamonds,
            friendsMatchesToday: 0,
            friendsMatchesDate: utcDateKey(),
            friendsLevel: 1,
            friendsCooldownUntilMs: 0,
            friendsCooldownUntil: FieldValue.delete(),
          },
          { merge: true },
        );
      });
    } else {
      if (!friendsLimitReached(ownerProfile)) throw new Error('UNLOCK_NOT_NEEDED');
      if ((ownerProfile.diamond || 0) < FRIENDS_EXTRA_UNLOCK_DIAMONDS) {
        throw new Error('INSUFFICIENT_DIAMONDS');
      }
      nextDiamonds = (ownerProfile.diamond || 0) - FRIENDS_EXTRA_UNLOCK_DIAMONDS;
      ownerProfile.diamond = nextDiamonds;
      ownerProfile.friendsMatchesToday = 0;
      ownerProfile.friendsLevel = 1;
      ownerProfile.friendsCooldownUntilMs = 0;
      memoryUserStore.set(targetUid, ownerProfile);
    }

    // Yeni 10 hak yeni bir skor demektir.
    if (session && seriesId.split('__').includes(ws.uid)) {
      try {
        await resetFriendsSeries(seriesId, session);
      } catch (err) {
        console.warn(`[!] Arkadaş skoru sıfırlanamadı (${seriesId}): ${err.message}`);
      }
    }

    safeSend(ws, {
      type: 'friends_series:unlocked',
      seriesId,
      cost: FRIENDS_EXTRA_UNLOCK_DIAMONDS,
      addedMatches: FRIENDS_DAILY_MATCH_LIMIT,
      remainingToday: FRIENDS_DAILY_MATCH_LIMIT,
      currentDiamonds: nextDiamonds,
      cooldownUntilMs: 0,
      remainingCooldownMs: 0,
    });
  } catch (err) {
    const messages = {
      INSUFFICIENT_DIAMONDS: `Yetersiz Elmas! 10 hak daha kazanmak için ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas gerekiyor.`,
      UNLOCK_NOT_NEEDED: 'Arkadaş maç hakkın zaten var.',
    };
    const code = messages[err.message] ? err.message : 'UNLOCK_FAILED';
    if (code === 'UNLOCK_FAILED') console.error('[UNLOCK_EXTRA_FAILED]', err);
    privateRoomError(ws, code, messages[err.message] || 'Ek hak açılamadı.');
  } finally {
    unlockExtraInFlight.delete(targetUid);
  }
}

wss.on('connection', (ws) => {
  ws.id = randomUUID();
  ws.roomId = null;
  ws.isAlive = true;
  ws.superseded = false;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (rawMessage) => {
    let data;
    try {
      data = JSON.parse(rawMessage.toString());
    } catch (e) {
      return;
    }

    if (!data || typeof data !== 'object') return;

    if (data.cardsV2 === true) ws.cardsV2 = true;

    switch (data.type) {
      case 'AUTHENTICATE':
        handleSocketAuthentication(ws, data);
        break;

      case 'private_room:create':
        handlePrivateRoomCreate(ws, data);
        break;

      case 'private_room:join':
        handlePrivateRoomJoin(ws, data);
        break;

      case 'private_room:start':
        handlePrivateRoomStart(ws, data);
        break;

      case 'private_room:rematch_start':
        handleFriendsRematchStart(ws, data);
        break;

      case 'private_room:series_leave':
        if (ws.uid && openSeriesByUid.get(ws.uid) === data.seriesId) {
          leaveFriendsSeries(ws.uid);
        }
        break;

      case 'private_room:unlock_extra':
        handleFriendsUnlockExtra(ws, data);
        break;

      case 'private_room:invite':
        handlePrivateRoomInvite(ws, data);
        break;

      case 'private_room:accept_invite':
        handlePrivateRoomAcceptInvite(ws, data);
        break;

      case 'private_room:decline_invite':
        handlePrivateRoomDeclineInvite(ws, data);
        break;

      case 'private_room:cancel':
      case 'private_room:leave':
        handlePrivateRoomLeave(ws, data);
        break;

      case 'friend_request:send':
        handleFriendRequestSend(ws, data);
        break;

      case 'friend_request:accept':
        handleFriendRequestAccept(ws, data);
        break;

      case 'friend_request:decline':
        handleFriendRequestDecline(ws, data);
        break;

      case 'FIND_MATCH':
        handleFindMatch(ws, data);
        break;

      case 'CANCEL_MATCH':
        removeFromQueue(ws);
        safeSend(ws, { type: 'CANCELLED' });
        break;

      case 'FORFEIT_MATCH':
        handleDisconnectInRoom(ws, 'PLAYER_FORFEITED', true);
        break;

      case 'LEAVE_ROOM':
        if (data.roomId && ws.roomId && String(data.roomId) !== String(ws.roomId)) {
          break;
        }
        handleDisconnectInRoom(ws, 'OPPONENT_LEFT', true);
        break;

      case 'GAME_ACTION':
        handleGameAction(ws, data);
        break;

      case 'SEND_EMOJI':
        handleSendEmoji(ws, data);
        break;

      case 'REQUEST_STATE': {
        let room = rooms.get(ws.roomId);
        if (!room && ws.uid) {
          rebindPlayerSocket(ws, ws.uid, false);
          room = rooms.get(ws.roomId);
        }
        if (room) {
          broadcastRoomState(room, { kind: 'SYNC' });
        } else if (ws.uid && data.roomId) {
          // Bağlantı koptuğu sırada biten maçın sonucunu yeniden gönder.
          const recent = recentGameOverByUid.get(ws.uid);
          if (recent && recent.payload.roomId === String(data.roomId)
              && Date.now() - recent.at < RECENT_GAME_OVER_MS) {
            safeSend(ws, recent.payload);
          } else {
            safeSend(ws, { type: 'NO_ACTIVE_ROOM', roomId: String(data.roomId) });
          }
        }
        break;
      }

      // Uygulama arka plana geçti / geri geldi; arkadaşlara çevrimiçi durumu.
      case 'presence:away':
        ws.presenceAway = true;
        break;
      case 'presence:back':
        ws.presenceAway = false;
        break;
      case 'presence:query':
        if (ws.uid && presence) {
          ws.presenceAway = false;
          presence.sendListTo(ws.uid).catch(() => {});
        }
        break;
      // Ana ekrandaki "X oyuncu çevrimiçi" rozeti (gerçek oyuncular, bot yok).
      case 'presence:count':
        // Eski presence.js yüklüyse çökmek yerine sessizce geçer.
        if (presence && typeof presence.onlineCount === 'function') {
          safeSend(ws, { type: 'presence:count', count: presence.onlineCount() });
        }
        break;
      // Lig gibi listelerde (arkadaş olmayanlar da) çevrimiçi durumu.
      case 'presence:check':
        if (ws.uid && presence && Array.isArray(data.uids)) {
          const uids = data.uids.filter((u) => typeof u === 'string' && u).slice(0, 100);
          safeSend(ws, {
            type: 'presence:status',
            online: uids
              .filter((u) => presence.isOnline(u))
              .map((u) => ({ uid: u, playing: Boolean(uidIsAlreadyPlaying(u)) })),
          });
        }
        break;

      case 'GET_PLAYER_PROFILE': {
        if (!ws.uid) {
          safeSend(ws, { type: 'ERROR', code: 'AUTH_REQUIRED' });
          break;
        }
        loadPlayerProfile(ws.uid)
          .then((profile) => {
            const leagueCfg = getLeagueConfig(profile.leagueTier);
            safeSend(ws, {
              type: 'PLAYER_PROFILE',
              profile,
              league: leagueCfg,
              rank: calculateBracketRank(profile.leagueScore, leagueCfg, true),
              leagues: LEAGUES,
            });
          })
          .catch((err) => {
            safeSend(ws, { type: 'ERROR', message: err.message });
          });
        break;
      }
    }
  });

  ws.on('close', () => {
    if (ws.superseded) return;
    removeFromQueue(ws);
    handlePrivateRoomLeave(ws);
    handleDisconnectInRoom(ws, 'OPPONENT_LEFT', false);
    const uid = ws.uid;
    if (uid && openSeriesByUid.has(uid)) {
      // Kısa bağlantı kopmasında skor korunur; uygulama kapandıysa silinir.
      setTimeout(() => {
        const online = [...wss.clients].some(
          (c) => c.readyState === WebSocket.OPEN && c.uid === uid,
        );
        if (!online) leaveFriendsSeries(uid);
      }, RECONNECT_GRACE_MS);
    }
  });

  ws.on('error', (err) => {
    console.error(`[!] Soket hatası (${ws.id}): ${err.message}`);
  });
});

const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => clearInterval(heartbeat));

async function verifyClientAuth(request) {
  try {
    return await verifyClientIdentity(request, {
      firebaseAuth: authReady ? firebaseAuth : null,
      allowInsecure: insecureDevAuthAllowed(),
    });
  } catch (err) {
    console.warn('[AUTH_REJECTED]', JSON.stringify({
      code: err.message,
      requestType: request?.type || null,
      cause: err.cause?.code || null,
    }));
    throw err;
  }
}

function clearPendingDisconnectForUid(uid) {
  const timer = pendingDisconnectTimers.get(uid);
  if (timer) {
    clearTimeout(timer);
    pendingDisconnectTimers.delete(uid);
  }
}

// Bir oyuncu aynı anda yalnızca TEK maçta olabilir. Yarım kalmış eski odalar
// (ör. arkadaş maçından çıkıp online'a geçince) yeni maçın mesajlarını ve
// hamlelerini karıştırıyordu. Eski odada oyuncu "ayrıldı" sayılır, rakibi
// kazanır; ayrılan oyuncunun soketine o odadan artık hiçbir mesaj gitmez.
function retireOtherRoomsForUid(uid, keepRoomId) {
  if (!uid) return;
  for (const oldRoom of [...rooms.values()]) {
    if (oldRoom.isFinished || oldRoom.roomId === keepRoomId) continue;
    const pid = Object.keys(oldRoom.players).find(
      (id) => oldRoom.players[id]?.uid === uid,
    );
    if (!pid) continue;
    oldRoom.players[pid].ws = null;
    const oppId = Object.keys(oldRoom.players).find((id) => id !== pid);
    console.log(`[TEK ODA] ${uid} yeni maçta; eski oda ${oldRoom.roomId} kapatılıyor.`);
    finishMatch(oldRoom, oppId || null, 'OPPONENT_LEFT').catch((err) => {
      console.error(`[TEK ODA HATA] ${oldRoom.roomId}: ${err.message}`);
    });
  }
}

function rebindPlayerSocket(newWs, uid, sendMatchFoundAgain = false) {
  if (!uid) return false;
  clearPendingDisconnectForUid(uid);

  // Birden fazla açık odası varsa yalnızca en yenisine bağlan, eskileri kapat.
  const openRooms = [...rooms.values()].filter(
    (r) => !r.isFinished && Object.values(r.players).some((p) => p?.uid === uid),
  );
  if (openRooms.length > 1) {
    openRooms.sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0));
    retireOtherRoomsForUid(uid, openRooms[0].roomId);
  }

  for (const client of wss.clients) {
    if (client !== newWs && client.uid === uid) {
      client.superseded = true;
      client.roomId = null;
      client.privateRoomId = null;
      try {
        client.terminate();
      } catch (_) {}
    }
  }

  const queued = matchmakingQueue.find((entry) => entry.uid === uid);
  if (queued && queued.ws !== newWs) {
    queued.ws = newWs;
  }

  for (const room of rooms.values()) {
    if (room.isFinished) continue;
    const oldPlayerId = Object.keys(room.players).find(
      (pid) => room.players[pid]?.uid === uid,
    );
    if (!oldPlayerId) continue;

    const playerState = room.players[oldPlayerId];
    const oppId = Object.keys(room.players).find((pid) => pid !== oldPlayerId);
    const oppState = room.players[oppId];

    if (oldPlayerId !== newWs.id) {
      room.players[newWs.id] = playerState;
      delete room.players[oldPlayerId];
      if (room.turnPlayerId === oldPlayerId) {
        room.turnPlayerId = newWs.id;
      }
    }

    playerState.ws = newWs;
    newWs.roomId = room.roomId;
    newWs.privateRoomId = null;
    newWs.playerName = playerState.name;
    newWs.avatar = playerState.avatar || null;

    if (oppState) {
      if (sendMatchFoundAgain) {
        sendMatchFound(newWs, oppState.ws || { id: oppId, playerName: oppState.name }, room);
      }
      broadcastRoomState(room, { kind: 'SYNC' });
    }
    return true;
  }

  return false;
}

async function handleSocketAuthentication(ws, request) {
  try {
    const uid = await verifyClientAuth(request);
    ws.uid = uid;
    const reboundToRoom = rebindPlayerSocket(ws, uid, false);

    let economySummary = null;
    try {
      const profile = await loadPlayerProfile(uid);
      economySummary = {
        coin: profile.coin,
        diamond: profile.diamond,
        leagueTier: profile.leagueTier,
        leagueScore: profile.leagueScore,
        winStreak: profile.winStreak,
      };
    } catch (_) {}

    safeSend(ws, {
      type: 'AUTHENTICATED',
      uid,
      economy: economySummary,
      coin: economySummary?.coin,
      diamond: economySummary?.diamond,
      reconnected: reboundToRoom,
    });
    notifyPendingFriendRequests(ws).catch(() => {});
  } catch (err) {
    safeSend(ws, {
      type: 'ERROR',
      code: 'AUTH_REQUIRED',
      reason: err.message,
      message: `Oyuncu oturumu doğrulanamadı: ${err.message}`,
    });
  }
}

function privateRoomError(ws, code, message, extra = null) {
  safeSend(ws, { type: 'private_room:error', code, message, ...(extra || {}) });
}

function uidIsAlreadyPlaying(uid) {
  return [...rooms.values()].some((room) =>
    !room.isFinished &&
    Object.values(room.players).some((player) => player.uid === uid),
  );
}

async function resolveUsername(username) {
  const clean = typeof username === 'string' ? username.trim() : '';
  if (!clean) return null;
  if (!db) {
    for (const [uid, profile] of memoryUserStore.entries()) {
      if (String(profile.username || '').toLowerCase() === clean.toLowerCase()) {
        return { uid, profile: { ...profile, uid } };
      }
    }
    return null;
  }
  const normalized = normalizeUsername(clean);
  const normalizedSnap = await db.collection('_username_index').doc(normalized).get();
  if (normalizedSnap.exists) {
    const uid = normalizedSnap.data()?.uid;
    if (uid) {
      const profile = await loadPlayerProfile(uid);
      return { uid, profile };
    }
  }
  const indexSnap = await db.collection('_username_index').doc(clean).get();
  if (indexSnap.exists) {
    const uid = indexSnap.data()?.uid;
    if (uid) {
      const profile = await loadPlayerProfile(uid);
      return { uid, profile };
    }
  }
  const direct = await db.collection('users').doc(clean).get();
  if (direct.exists) {
    const data = direct.data();
    if (data?.uid) return { uid: data.uid, profile: await loadPlayerProfile(data.uid) };
  }
  return null;
}

function friendEntry(profile) {
  return {
    uid: profile.uid,
    username: profile.username,
    avatar: profile.avatar || null,
    profileFrame: profile.profileFrame || 'default',
    countryFlag: profile.countryFlag || null,
  };
}

function hasFriend(profile, uid) {
  return Array.isArray(profile?.friends) &&
    profile.friends.some((friend) =>
      friend && typeof friend === 'object' && friend.uid === uid,
    );
}

function notifyUid(uid, payload) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.uid === uid) {
      safeSend(client, payload);
    }
  }
}

function utcDateKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function resolveCooldownUntilMs(raw = {}, nowMs = Date.now()) {
  if (typeof raw.friendsCooldownUntilMs === 'number' && raw.friendsCooldownUntilMs > nowMs) {
    return raw.friendsCooldownUntilMs;
  }
  if (raw.friendsCooldownUntil && typeof raw.friendsCooldownUntil.toMillis === 'function') {
    const ms = raw.friendsCooldownUntil.toMillis();
    if (ms > nowMs) return ms;
  }
  return 0;
}

async function getFriendsProgress(uid) {
  const nowMs = Date.now();
  const today = utcDateKey(new Date(nowMs));
  const profile = await loadPlayerProfile(uid);
  let raw = profile;
  if (db) {
    const snap = await db.collection('users').doc(profile.docId).get();
    raw = snap.data() || {};
  }

  let matchesToday = raw.friendsMatchesDate === today
    ? Math.max(0, Number(raw.friendsMatchesToday) || 0)
    : 0;
  let cooldownUntilMs = resolveCooldownUntilMs(raw, nowMs);

  // 10 maç dolmuşsa ve 10 saatlik geri sayım bitmişse hakları otomatik yenile
  if (matchesToday >= FRIENDS_DAILY_MATCH_LIMIT && cooldownUntilMs > 0 && nowMs >= cooldownUntilMs) {
    matchesToday = 0;
    cooldownUntilMs = 0;
    if (db) {
      await db.collection('users').doc(profile.docId).set({
        friendsMatchesToday: 0,
        friendsMatchesDate: today,
        friendsLevel: 1,
        friendsCooldownUntilMs: 0,
        friendsCooldownUntil: FieldValue.delete(),
      }, { merge: true });
    } else {
      profile.friendsMatchesToday = 0;
      profile.friendsMatchesDate = today;
      profile.friendsLevel = 1;
      profile.friendsCooldownUntilMs = 0;
      memoryUserStore.set(uid, profile);
    }
  }

  const remainingCooldownMs = cooldownUntilMs > nowMs ? cooldownUntilMs - nowMs : 0;
  const remainingToday = remainingCooldownMs > 0
    ? 0
    : Math.max(0, FRIENDS_DAILY_MATCH_LIMIT - matchesToday);

  return {
    matchesToday,
    remainingToday,
    level: Math.min(FRIENDS_DAILY_MATCH_LIMIT, Math.max(1, matchesToday + 1)),
    date: today,
    cooldownHours: FRIENDS_COOLDOWN_HOURS,
    cooldownUntilMs,
    remainingCooldownMs,
    unlockCostDiamonds: FRIENDS_EXTRA_UNLOCK_DIAMONDS,
  };
}

async function checkFriendsDailyLimit(uid) {
  const progress = await getFriendsProgress(uid);
  if (progress.remainingToday <= 0) {
    const err = new Error('FRIENDS_DAILY_LIMIT');
    err.progress = progress;
    throw err;
  }
  return progress;
}

async function recordFriendsMatchProgress(room) {
  const nowMs = Date.now();
  const today = utcDateKey(new Date(nowMs));
  const ownerOnlyIds = Object.keys(room.players).filter(
    (id) => room.players[id]?.uid === room.ownerUid,
  );
  const playerIds = ownerOnlyIds.length > 0 ? ownerOnlyIds : [Object.keys(room.players)[0]];
  const progressByUid = {};
  if (!db) {
    for (const id of playerIds) {
      const player = room.players[id];
      const profile = memoryUserStore.get(player.uid) || player.profile || {};
      let current = profile.friendsMatchesDate === today
        ? Math.max(0, Number(profile.friendsMatchesToday) || 0)
        : 0;
      let cooldownUntilMs = resolveCooldownUntilMs(profile, nowMs);
      if (current >= FRIENDS_DAILY_MATCH_LIMIT && cooldownUntilMs > 0 && nowMs >= cooldownUntilMs) {
        current = 0;
        cooldownUntilMs = 0;
      }
      const matchesToday = Math.min(FRIENDS_DAILY_MATCH_LIMIT, current + 1);
      if (matchesToday >= FRIENDS_DAILY_MATCH_LIMIT) {
        cooldownUntilMs = nowMs + FRIENDS_COOLDOWN_MS;
      }
      profile.friendsMatchesDate = today;
      profile.friendsMatchesToday = matchesToday;
      profile.friendsLevel = Math.min(FRIENDS_DAILY_MATCH_LIMIT, matchesToday);
      profile.friendsCooldownUntilMs = cooldownUntilMs;
      memoryUserStore.set(player.uid, profile);
      const remainingCooldownMs = cooldownUntilMs > nowMs ? cooldownUntilMs - nowMs : 0;
      progressByUid[player.uid] = {
        matchesToday,
        remainingToday: remainingCooldownMs > 0 ? 0 : (FRIENDS_DAILY_MATCH_LIMIT - matchesToday),
        completedLevel: Math.min(FRIENDS_DAILY_MATCH_LIMIT, matchesToday),
        nextLevel: Math.min(FRIENDS_DAILY_MATCH_LIMIT, matchesToday + 1),
        isFinalLevel: matchesToday >= FRIENDS_DAILY_MATCH_LIMIT,
        cooldownHours: FRIENDS_COOLDOWN_HOURS,
        cooldownUntilMs,
        remainingCooldownMs,
        unlockCostDiamonds: FRIENDS_EXTRA_UNLOCK_DIAMONDS,
      };
    }
    return progressByUid;
  }

  const ledgerRef = db.collection('matchResults').doc(room.roomId);
  const refs = playerIds.map((id) =>
    db.collection('users').doc(room.players[id].docId),
  );
  return db.runTransaction(async (tx) => {
    const ledger = await tx.get(ledgerRef);
    if (ledger.exists && ledger.data()?.friendsProgressByUid) {
      return ledger.data().friendsProgressByUid;
    }
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    const updates = [];
    for (let i = 0; i < playerIds.length; i += 1) {
      const player = room.players[playerIds[i]];
      const raw = snapshots[i].data() || {};
      let current = raw.friendsMatchesDate === today
        ? Math.max(0, Number(raw.friendsMatchesToday) || 0)
        : 0;
      let cooldownUntilMs = resolveCooldownUntilMs(raw, nowMs);
      if (current >= FRIENDS_DAILY_MATCH_LIMIT && cooldownUntilMs > 0 && nowMs >= cooldownUntilMs) {
        current = 0;
        cooldownUntilMs = 0;
      }
      if (current >= FRIENDS_DAILY_MATCH_LIMIT && cooldownUntilMs > nowMs) {
        throw new Error('FRIENDS_DAILY_LIMIT');
      }
      const matchesToday = Math.min(FRIENDS_DAILY_MATCH_LIMIT, current + 1);
      if (matchesToday >= FRIENDS_DAILY_MATCH_LIMIT) {
        cooldownUntilMs = nowMs + FRIENDS_COOLDOWN_MS;
      }
      const remainingCooldownMs = cooldownUntilMs > nowMs ? cooldownUntilMs - nowMs : 0;
      const progress = {
        matchesToday,
        remainingToday: remainingCooldownMs > 0 ? 0 : (FRIENDS_DAILY_MATCH_LIMIT - matchesToday),
        completedLevel: Math.min(FRIENDS_DAILY_MATCH_LIMIT, matchesToday),
        nextLevel: Math.min(FRIENDS_DAILY_MATCH_LIMIT, matchesToday + 1),
        isFinalLevel: matchesToday >= FRIENDS_DAILY_MATCH_LIMIT,
        cooldownHours: FRIENDS_COOLDOWN_HOURS,
        cooldownUntilMs,
        remainingCooldownMs,
        unlockCostDiamonds: FRIENDS_EXTRA_UNLOCK_DIAMONDS,
      };
      progressByUid[player.uid] = progress;
      const docUpdate = {
        friendsMatchesDate: today,
        friendsMatchesToday: matchesToday,
        friendsLevel: progress.nextLevel,
        friendsCooldownUntilMs: cooldownUntilMs,
        lastFriendsMatchAt: ServerTimestamp(),
      };
      if (cooldownUntilMs > 0) {
        docUpdate.friendsCooldownUntil = TimestampFromMillis(cooldownUntilMs);
      }
      updates.push({
        ref: refs[i],
        data: docUpdate,
      });
    }
    for (const update of updates) tx.set(update.ref, update.data, { merge: true });
    tx.set(ledgerRef, {
      roomId: room.roomId,
      matchSource: 'friends',
      reason: room.finishReason || 'COMPLETED',
      friendsProgressByUid: progressByUid,
      completedAt: ServerTimestamp(),
    }, { merge: true });
    return progressByUid;
  });
}

async function notifyPendingFriendRequests(ws) {
  if (!db || !ws.uid) return;
  const snapshot = await db.collection('friendRequests')
    .where('toUid', '==', ws.uid)
    .get();
  for (const doc of snapshot.docs) {
    const request = doc.data();
    if (request.status !== 'pending') continue;
    safeSend(ws, {
      type: 'friend_request:received',
      requestId: doc.id,
      fromUid: request.fromUid,
      fromUsername: request.fromUsername,
      fromAvatar: request.fromAvatar || null,
      fromProfileFrame: request.fromProfileFrame || 'default',
      fromCountryFlag: request.fromCountryFlag || null,
    });
  }
}

async function handleFriendRequestSend(ws, request) {
  if (!ws.uid) return privateRoomError(ws, 'AUTH_REQUIRED', 'Oyuncu oturumu doğrulanamadı.');
  try {
    const sender = await loadPlayerProfile(ws.uid);
    const target = await resolveUsername(request?.username);
    if (!target) return privateRoomError(ws, 'USER_NOT_FOUND', 'Bu kullanıcı adı bulunamadı.');
    if (target.uid === ws.uid) return privateRoomError(ws, 'INVALID_TARGET', 'Kendine istek gönderemezsin.');
    if (hasFriend(sender, target.uid)) {
      safeSend(ws, { type: 'friend_request:sent', status: 'already_friends' });
      return;
    }

    const requests = db ? db.collection('friendRequests') : null;
    const pending = db
      ? await Promise.all([
          requests.where('fromUid', '==', ws.uid).get(),
          requests.where('toUid', '==', ws.uid).get(),
        ])
      : null;
    let existing = pending
      ? pending.flatMap((snapshot) => snapshot.docs).find((doc) => {
          const item = doc.data();
          const isOutgoing = item.fromUid === ws.uid && item.toUid === target.uid;
          const isIncoming = item.fromUid === target.uid && item.toUid === ws.uid;
          return (isOutgoing || isIncoming) && item.status === 'pending';
        })
      : null;
    if (!db) {
      const memoryExisting = [...memoryFriendRequests.entries()].find(([, item]) => {
        if (item.status !== 'pending') return false;
        return (item.fromUid === ws.uid && item.toUid === target.uid) ||
          (item.fromUid === target.uid && item.toUid === ws.uid);
      });
      if (memoryExisting) {
        existing = { id: memoryExisting[0], data: () => memoryExisting[1] };
      }
    }
    if (existing) {
      const existingData = existing.data();
      if (existingData.fromUid === ws.uid) {
        notifyUid(target.uid, {
          type: 'friend_request:received',
          requestId: existing.id,
          fromUid: ws.uid,
          fromUsername: sender.username,
          fromAvatar: sender.avatar || null,
          fromProfileFrame: sender.profileFrame || 'default',
          fromCountryFlag: sender.countryFlag || null,
        });
      } else {
        notifyUid(ws.uid, {
          type: 'friend_request:received',
          requestId: existing.id,
          fromUid: target.uid,
          fromUsername: target.profile.username,
          fromAvatar: target.profile.avatar || null,
          fromProfileFrame: target.profile.profileFrame || 'default',
          fromCountryFlag: target.profile.countryFlag || null,
        });
      }
      safeSend(ws, { type: 'friend_request:sent', status: 'already_pending' });
      return;
    }

    const requestId = randomUUID();
    const payload = {
      fromUid: ws.uid,
      fromUsername: sender.username,
      fromAvatar: sender.avatar || null,
      fromProfileFrame: sender.profileFrame || 'default',
      fromCountryFlag: sender.countryFlag || null,
      toUid: target.uid,
      toUsername: target.profile.username,
      status: 'pending',
      createdAt: ServerTimestamp(),
    };
    if (db) {
      await requests.doc(requestId).create(payload);
    } else {
      memoryFriendRequests.set(requestId, {
        ...payload,
        createdAt: Date.now(),
      });
    }
    notifyUid(target.uid, {
      type: 'friend_request:received',
      requestId,
      fromUid: ws.uid,
      fromUsername: sender.username,
      fromAvatar: sender.avatar || null,
      fromProfileFrame: sender.profileFrame || 'default',
      fromCountryFlag: sender.countryFlag || null,
    });
    safeSend(ws, { type: 'friend_request:sent', status: 'sent', username: target.profile.username });
  } catch (error) {
    privateRoomError(ws, 'FRIEND_REQUEST_FAILED', 'Arkadaşlık isteği gönderilemedi.');
  }
}

async function handleFriendRequestAccept(ws, request) {
  if (!ws.uid) return privateRoomError(ws, 'AUTH_REQUIRED', 'Oyuncu oturumu doğrulanamadı.');
  const requestId = String(request?.requestId || '');
  try {
    let requestData;
    let requestRef;
    if (db) {
      requestRef = db.collection('friendRequests').doc(requestId);
      const requestSnap = await requestRef.get();
      requestData = requestSnap.exists ? requestSnap.data() : null;
    } else {
      requestData = memoryFriendRequests.get(requestId) || null;
    }
    if (!requestData || requestData.toUid !== ws.uid || requestData.status !== 'pending') {
      return privateRoomError(ws, 'FRIEND_REQUEST_INVALID', 'Arkadaşlık isteği artık geçerli değil.');
    }

    const sender = await loadPlayerProfile(requestData.fromUid);
    const receiver = await loadPlayerProfile(ws.uid);
    if (db) {
      const senderRef = db.collection('users').doc(sender.docId);
      const receiverRef = db.collection('users').doc(receiver.docId);
      await db.runTransaction(async (tx) => {
        const [latestRequest, senderSnap, receiverSnap] = await Promise.all([
          tx.get(requestRef),
          tx.get(senderRef),
          tx.get(receiverRef),
        ]);
        if (!latestRequest.exists || latestRequest.data()?.status !== 'pending' ||
            latestRequest.data()?.toUid !== ws.uid) {
          throw new Error('FRIEND_REQUEST_INVALID');
        }
        const senderFriends = Array.isArray(senderSnap.data()?.friends)
          ? [...senderSnap.data().friends]
          : [];
        const receiverFriends = Array.isArray(receiverSnap.data()?.friends)
          ? [...receiverSnap.data().friends]
          : [];
        if (!senderFriends.some((friend) => friend?.uid === ws.uid)) {
          senderFriends.push(friendEntry(receiver));
        }
        if (!receiverFriends.some((friend) => friend?.uid === sender.uid)) {
          receiverFriends.push(friendEntry(sender));
        }
        tx.update(senderRef, { friends: senderFriends });
        tx.update(receiverRef, { friends: receiverFriends });
        tx.update(requestRef, { status: 'accepted', processedAt: ServerTimestamp() });
      });
    } else {
      const senderFriends = Array.isArray(sender.friends) ? sender.friends : [];
      const receiverFriends = Array.isArray(receiver.friends) ? receiver.friends : [];
      if (!senderFriends.some((friend) => friend?.uid === ws.uid)) senderFriends.push(friendEntry(receiver));
      if (!receiverFriends.some((friend) => friend?.uid === sender.uid)) receiverFriends.push(friendEntry(sender));
      sender.friends = senderFriends;
      receiver.friends = receiverFriends;
      memoryUserStore.set(sender.uid, sender);
      memoryUserStore.set(receiver.uid, receiver);
      memoryFriendRequests.set(requestId, { ...requestData, status: 'accepted' });
    }

    if (presence) {
      presence.invalidateFriends(ws.uid);
      presence.invalidateFriends(sender.uid);
    }
    const accepted = { type: 'friend_request:accepted', username: sender.username };
    safeSend(ws, accepted);
    notifyUid(sender.uid, {
      type: 'friend_request:accepted',
      username: receiver.username,
    });
  } catch (error) {
    privateRoomError(ws, 'FRIEND_REQUEST_ACCEPT_FAILED', 'Arkadaşlık isteği kabul edilemedi.');
  }
}

async function handleFriendRequestDecline(ws, request) {
  if (!ws.uid) return privateRoomError(ws, 'AUTH_REQUIRED', 'Oyuncu oturumu doğrulanamadı.');
  const requestId = String(request?.requestId || '');
  try {
    if (db) {
      const requestRef = db.collection('friendRequests').doc(requestId);
      await db.runTransaction(async (tx) => {
        const snapshot = await tx.get(requestRef);
        const data = snapshot.data();
        if (!snapshot.exists || data?.toUid !== ws.uid || data.status !== 'pending') {
          throw new Error('FRIEND_REQUEST_INVALID');
        }
        tx.update(requestRef, { status: 'declined', processedAt: ServerTimestamp() });
      });
    } else {
      const item = memoryFriendRequests.get(requestId);
      if (!item || item.toUid !== ws.uid || item.status !== 'pending') {
        throw new Error('FRIEND_REQUEST_INVALID');
      }
      memoryFriendRequests.set(requestId, { ...item, status: 'declined' });
    }
    safeSend(ws, { type: 'friend_request:declined' });
  } catch (error) {
    privateRoomError(ws, 'FRIEND_REQUEST_DECLINE_FAILED', 'İstek reddedilemedi.');
  }
}

function generatePrivateRoomId() {
  let roomId;
  do {
    roomId = String(Math.floor(100000 + Math.random() * 900000));
  } while (privateRooms.has(roomId));
  return roomId;
}

async function handlePrivateRoomCreate(ws, request) {
  if (!ws.uid) {
    try {
      ws.uid = await verifyClientAuth(request);
    } catch (_) {
      privateRoomError(ws, 'AUTH_REQUIRED', 'Oyuncu oturumu doğrulanamadı.');
      return;
    }
  }
  if (ws.roomId || ws.privateRoomId || uidIsAlreadyPlaying(ws.uid)) {
    privateRoomError(ws, 'ALREADY_IN_ROOM', 'Zaten aktif bir maçın veya odan var.');
    return;
  }
  if ([...privateRooms.values()].some((room) => room.ownerUid === ws.uid || room.guestUid === ws.uid)) {
    privateRoomError(ws, 'ALREADY_IN_PRIVATE_ROOM', 'Zaten bir özel odadasın.');
    return;
  }

  let profile;
  let ownerProgress;
  try {
    profile = await loadPlayerProfile(ws.uid);
    ownerProgress = await checkFriendsDailyLimit(ws.uid);
  } catch (error) {
    const prog = error.progress || null;
    privateRoomError(
      ws,
      error.message === 'FRIENDS_DAILY_LIMIT'
        ? 'FRIENDS_DAILY_LIMIT'
        : 'PROFILE_LOAD_FAILED',
      error.message === 'FRIENDS_DAILY_LIMIT'
        ? `10 arkadaş maç hakkın doldu! ${FRIENDS_COOLDOWN_HOURS} saat sonra yenilenir veya ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas ile 10 hak daha kazanabilirsin.`
        : 'Oyuncu profili yüklenemedi.',
      prog ? { progress: prog, unlockCostDiamonds: FRIENDS_EXTRA_UNLOCK_DIAMONDS } : null,
    );
    return;
  }
  const duration = Number(request?.duration) === 5 ? 5 : 3;
  const rules = {
    plusOneEnabled: request?.rules?.plusOneEnabled !== false,
    plusTwoEnabled: request?.rules?.plusTwoEnabled !== false,
  };
  const roomId = generatePrivateRoomId();
  const room = {
    roomId,
    ownerUid: ws.uid,
    ownerWs: ws,
    ownerName: cleanName(profile.username),
    ownerAvatar: profile.avatar || null,
    guestUid: null,
    guestWs: null,
    guestName: null,
    guestAvatar: null,
    guestProgress: null,
    duration,
    rules,
    ownerProgress,
    status: 'waiting',
    createdAt: Date.now(),
  };
  ws.privateRoomId = roomId;
  privateRooms.set(roomId, room);
  ws.avatar = profile.avatar || null;
  ws.playerName = room.ownerName;
  safeSend(ws, {
    type: 'private_room:created',
    roomId,
    ownerName: room.ownerName,
    ownerAvatar: room.ownerAvatar,
    duration,
    rules,
    progress: room.ownerProgress,
  });
}

async function handlePrivateRoomJoin(ws, request) {
  if (!ws.uid) {
    try {
      ws.uid = await verifyClientAuth(request);
    } catch (_) {
      privateRoomError(ws, 'AUTH_REQUIRED', 'Oyuncu oturumu doğrulanamadı.');
      return;
    }
  }
  const roomId = String(request?.roomId || '').trim();
  const room = privateRooms.get(roomId);
  if (!room) return privateRoomError(ws, 'ROOM_NOT_FOUND', 'Oda bulunamadı.');
  if (room.status !== 'waiting') return privateRoomError(ws, 'ROOM_NOT_WAITING', 'Oda başlamış veya dolu.');
  if (room.ownerUid === ws.uid) return privateRoomError(ws, 'OWNER_CANNOT_JOIN', 'Oda sahibin katılamazsın.');
  if (room.guestUid) return privateRoomError(ws, 'ROOM_FULL', 'Oda dolu.');
  if (
    ws.roomId ||
    ws.privateRoomId ||
    uidIsAlreadyPlaying(ws.uid) ||
    [...privateRooms.values()].some((active) =>
      active.ownerUid === ws.uid || active.guestUid === ws.uid,
    )
  ) {
    return privateRoomError(ws, 'ALREADY_MATCHING', 'Zaten aktif bir maçın var.');
  }

  let profile;
  let guestProgress;
  try {
    profile = await loadPlayerProfile(ws.uid);
    guestProgress = await checkFriendsDailyLimit(ws.uid);
  } catch (error) {
    const prog = error.progress || null;
    privateRoomError(
      ws,
      error.message === 'FRIENDS_DAILY_LIMIT'
        ? 'FRIENDS_DAILY_LIMIT'
        : 'PROFILE_LOAD_FAILED',
      error.message === 'FRIENDS_DAILY_LIMIT'
        ? `Oyuncunun 10 arkadaş maç hakkı dolmuş (${FRIENDS_COOLDOWN_HOURS} saat bekleme veya ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas).`
        : 'Oyuncu profili yüklenemedi.',
      prog ? { progress: prog, unlockCostDiamonds: FRIENDS_EXTRA_UNLOCK_DIAMONDS } : null,
    );
    return;
  }
  if (room.status !== 'waiting' || room.guestUid) {
    return privateRoomError(ws, 'ROOM_FULL', 'Oda dolu.');
  }
  room.guestUid = ws.uid;
  room.guestWs = ws;
  room.guestName = cleanName(profile.username);
  room.guestAvatar = profile.avatar || null;
  room.guestProgress = guestProgress;
  ws.privateRoomId = roomId;
  ws.playerName = room.guestName;
  ws.avatar = room.guestAvatar;

  await loadOrCreateFriendsSeries(room.ownerUid, room.guestUid, room.duration, room.rules);

  safeSend(room.ownerWs, {
    type: 'private_room:player_joined',
    roomId,
    guestName: room.guestName,
    guestAvatar: room.guestAvatar,
    duration: room.duration,
    rules: room.rules,
    progress: room.ownerProgress,
  });
  safeSend(ws, {
    type: 'private_room:joined',
    roomId,
    ownerName: room.ownerName,
    ownerAvatar: room.ownerAvatar,
    guestName: room.guestName,
    guestAvatar: room.guestAvatar,
    duration: room.duration,
    rules: room.rules,
    progress: guestProgress,
  });
}

async function handlePrivateRoomStart(ws, request) {
  const roomId = String(request?.roomId || ws.privateRoomId || '').trim();
  const room = privateRooms.get(roomId);
  if (!room || room.ownerUid !== ws.uid) {
    return privateRoomError(ws, 'ROOM_NOT_FOUND', 'Oda bulunamadı.');
  }
  if (room.status !== 'waiting') {
    return privateRoomError(ws, 'ROOM_NOT_WAITING', 'Oda zaten başlatıldı.');
  }
  if (!room.guestUid || !room.guestWs || room.guestWs.readyState !== WebSocket.OPEN) {
    return privateRoomError(ws, 'PLAYER_NOT_READY', 'Başlatmak için arkadaşının katılmasını bekle.');
  }
  try {
    await checkFriendsDailyLimit(room.ownerUid);
    await checkFriendsDailyLimit(room.guestUid);
  } catch (_) {
    return privateRoomError(ws, 'FRIENDS_DAILY_LIMIT', `Oyunculardan birinin 10 arkadaş maç hakkı dolmuş (${FRIENDS_COOLDOWN_HOURS} saat bekleme veya ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas).`);
  }
  startPrivateRoom(room);
}

async function handlePrivateRoomInvite(ws, request) {
  const roomId = String(request?.roomId || '').trim();
  const room = privateRooms.get(roomId);
  if (!room || room.ownerUid !== ws.uid) return privateRoomError(ws, 'ROOM_NOT_FOUND', 'Oda bulunamadı.');
  if (room.status !== 'waiting' || room.guestUid) return privateRoomError(ws, 'ROOM_NOT_AVAILABLE', 'Oda artık davet almıyor.');

  try {
    const resolved = await resolveUsername(request?.username);
    if (!resolved) return privateRoomError(ws, 'USER_NOT_FOUND', 'Kullanıcı bulunamadı.');
    if (resolved.uid === ws.uid) return privateRoomError(ws, 'INVALID_TARGET', 'Kendini davet edemezsin.');
    const ownerProfile = await loadPlayerProfile(ws.uid);
    if (!hasFriend(ownerProfile, resolved.uid)) {
      return privateRoomError(ws, 'NOT_FRIENDS', 'Önce arkadaşlık isteği gönderip kabul edilmesini bekle.');
    }
    if (uidIsAlreadyPlaying(resolved.uid)) return privateRoomError(ws, 'TARGET_IN_MATCH', 'Oyuncu zaten bir maçta.');
    await checkFriendsDailyLimit(resolved.uid);

    const inviteId = randomUUID();
    privateInvites.set(inviteId, {
      inviteId,
      roomId,
      senderUid: ws.uid,
      senderName: room.ownerName,
      targetUid: resolved.uid,
      expiresAt: Date.now() + 60 * 1000,
    });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN && client.uid === resolved.uid) {
        safeSend(client, {
          type: 'private_room:invite_received',
          inviteId,
          roomId,
          inviterName: room.ownerName,
          inviterAvatar: ownerProfile.avatar || null,
          inviterFrame: ownerProfile.profileFrame || 'default',
          inviterCountryFlag: ownerProfile.countryFlag || null,
          duration: room.duration,
          rules: room.rules,
          expiresAt: Date.now() + 60 * 1000,
        });
      }
    }
    safeSend(ws, { type: 'private_room:invite_sent', inviteId, roomId, username: resolved.profile.username });
  } catch (error) {
    return privateRoomError(
      ws,
      error.message === 'FRIENDS_DAILY_LIMIT' ? 'FRIENDS_DAILY_LIMIT' : 'USER_LOOKUP_FAILED',
      error.message === 'FRIENDS_DAILY_LIMIT'
        ? `Arkadaşının 10 arkadaş maç hakkı dolmuş (${FRIENDS_COOLDOWN_HOURS} saat bekleme veya ${FRIENDS_EXTRA_UNLOCK_DIAMONDS} Elmas).`
        : 'Arkadaş oyuncu doğrulanamadı.',
    );
  }
}

function handlePrivateRoomAcceptInvite(ws, request) {
  const invite = privateInvites.get(String(request?.inviteId || ''));
  if (!invite) return privateRoomError(ws, 'INVITE_INVALID', 'Geçersiz davet.');
  if (invite.targetUid !== ws.uid) return privateRoomError(ws, 'INVITE_INVALID', 'Bu davet sana ait değil.');
  if (Date.now() > invite.expiresAt) {
    privateInvites.delete(invite.inviteId);
    return privateRoomError(ws, 'INVITE_EXPIRED', 'Davetin süresi doldu.');
  }
  privateInvites.delete(invite.inviteId);
  handlePrivateRoomJoin(ws, { roomId: invite.roomId, uid: ws.uid });
}

function handlePrivateRoomDeclineInvite(ws, request) {
  const invite = privateInvites.get(String(request?.inviteId || ''));
  if (!invite) return;
  privateInvites.delete(invite.inviteId);
  const room = privateRooms.get(invite.roomId);
  if (room?.ownerWs) {
    safeSend(room.ownerWs, {
      type: 'private_room:invite_declined',
      inviteId: invite.inviteId,
      roomId: invite.roomId,
    });
  }
}

function handlePrivateRoomLeave(ws) {
  const roomId = ws.privateRoomId;
  if (!roomId) return;
  const room = privateRooms.get(roomId);
  if (!room) return;
  if (room.ownerUid === ws.uid) {
    if (room.status === 'waiting') {
      if (room.guestWs) safeSend(room.guestWs, { type: 'private_room:error', code: 'ROOM_CANCELLED', message: 'Oda sahibi odayı iptal etti.' });
      privateRooms.delete(roomId);
      ws.privateRoomId = null;
    }
  } else if (room.guestUid === ws.uid && room.status === 'waiting') {
    room.guestUid = null;
    room.guestWs = null;
    room.guestName = null;
    room.guestAvatar = null;
    ws.privateRoomId = null;
    safeSend(room.ownerWs, { type: 'private_room:player_left', roomId });
  }
}

async function handleFindMatch(ws, request) {
  if (!ws.uid) {
    try {
      ws.uid = await verifyClientAuth(request);
    } catch (err) {
      safeSend(ws, {
        type: 'ERROR',
        code: 'AUTH_REQUIRED',
        message: 'Oyuncu oturumu doğrulanamadı.',
      });
      return;
    }
  }

  for (const activeRoom of [...rooms.values()]) {
    if (activeRoom.isFinished || activeRoom.matchSource !== 'friends') continue;
    const pid = Object.keys(activeRoom.players).find(
      (id) => activeRoom.players[id]?.uid === ws.uid,
    );
    if (pid) {
      const oppId = Object.keys(activeRoom.players).find((id) => id !== pid);
      await finishMatch(activeRoom, oppId || null, 'OPPONENT_LEFT');
      ws.roomId = null;
    }
  }

  if (rebindPlayerSocket(ws, ws.uid, true)) {
    return;
  }

  if (ws.roomId || ws.privateRoomId) {
    safeSend(ws, { type: 'ERROR', code: 'ALREADY_IN_ROOM', message: 'ALREADY_IN_ROOM' });
    return;
  }

  // Oyuncu başka masa seçtiyse eski masanın sırasından çıkar (aksi halde
  // elmas masası seçen oyuncu eski altın masasında eşleşiyordu).
  const wantedStakeId = economy.stakeFor
    ? (economy.stakeFor(request?.stake)?.id || 'legacy')
    : 'legacy';
  for (let i = matchmakingQueue.length - 1; i >= 0; i--) {
    const q = matchmakingQueue[i];
    if ((q.ws.id === ws.id || q.uid === ws.uid) && (q.stake || 'legacy') !== wantedStakeId) {
      matchmakingQueue.splice(i, 1);
    }
  }

  const existingQueueEntry = matchmakingQueue.find(
    (p) => p.ws.id === ws.id || p.uid === ws.uid,
  );
  if (existingQueueEntry) {
    existingQueueEntry.ws = ws;
    safeSend(ws, {
      type: 'SEARCHING',
      coin: existingQueueEntry.profile?.coin ?? 0,
      winStreak: existingQueueEntry.profile?.winStreak ?? 0,
      leagueTier: existingQueueEntry.profile?.leagueTier ?? 'BRONZE',
      leagueScore: existingQueueEntry.profile?.leagueScore ?? 0,
    });
    return;
  }

  try {
    const profile = await loadPlayerProfile(ws.uid);
    const playerName = cleanName(request?.playerName || profile.username);
    ws.playerName = playerName;
    ws.avatar = profile.avatar || null;

    // Masa: yeni uygulama seçtiği masayı gönderir, eski uygulama göndermez.
    const stake = economy.stakeFor ? economy.stakeFor(request?.stake) : null;
    if (stake && stake.currency === 'diamond' && !economy.canEnterStake(profile, stake)) {
      safeSend(ws, {
        type: 'INSUFFICIENT_DIAMONDS',
        requiredDiamonds: stake.minBalance,
        currentDiamonds: profile.diamond,
        stake: stake.id,
        message: `Bu masa için en az ${stake.minBalance} elmas gerekiyor.`,
      });
      return;
    }
    if (stake ? !economy.canEnterStake(profile, stake) : !economy.canEnterMatch(profile.coin)) {
      const required = stake ? stake.minBalance : MINIMUM_MATCH_BALANCE;
      safeSend(ws, {
        type: 'INSUFFICIENT_COINS',
        requiredCoins: required,
        currentCoins: profile.coin,
        stake: stake ? stake.id : 'legacy',
        message: `Bu masa için en az ${required} Altın gerekiyor.`,
      });
      return;
    }

    const uidAlreadyPlaying = [...rooms.values()].some(
      (room) =>
        !room.isFinished &&
        Object.values(room.players).some((player) => player.uid === ws.uid),
    );
    const uidAlreadyQueued = matchmakingQueue.find((player) => player.uid === ws.uid);
    if (uidAlreadyPlaying) {
      rebindPlayerSocket(ws, ws.uid, true);
      return;
    }
    if (uidAlreadyQueued) {
      uidAlreadyQueued.ws = ws;
      safeSend(ws, {
        type: 'SEARCHING',
        coin: profile.coin,
        winStreak: profile.winStreak,
        leagueTier: profile.leagueTier,
        leagueScore: profile.leagueScore,
      });
      return;
    }

    if (ws.readyState !== WebSocket.OPEN) return;

    const queueEntry = {
      ws, playerName, uid: ws.uid, profile, queuedAt: Date.now(),
      stake: stake ? stake.id : 'legacy',
    };
    matchmakingQueue.push(queueEntry);
    botSystem.scheduleFallback(queueEntry);
    safeSend(ws, {
      type: 'SEARCHING',
      coin: profile.coin,
      winStreak: profile.winStreak,
      leagueTier: profile.leagueTier,
      leagueScore: profile.leagueScore,
    });

    tryMatch();
  } catch (err) {
    safeSend(ws, { type: 'ERROR', code: 'PROFILE_LOAD_FAILED', message: 'PROFILE_LOAD_FAILED' });
  }
}

function tryMatch() {
  matchmakingQueue = matchmakingQueue.filter((p) => p.ws && p.ws.readyState === WebSocket.OPEN);

  while (matchmakingQueue.length >= 2) {
    const pair = intelligence.findBestPair(matchmakingQueue, Date.now());
    if (!pair) return;

    const highIndex = Math.max(pair.firstIndex, pair.secondIndex);
    const lowIndex = Math.min(pair.firstIndex, pair.secondIndex);

    const player2 = matchmakingQueue.splice(highIndex, 1)[0];
    const player1 = matchmakingQueue.splice(lowIndex, 1)[0];

    if (player1 && player2) {
      createMatchRoom(player1, player2);
    }
  }
}

function createMatchRoom(p1, p2, privateConfig = null) {
  const roomId = randomUUID().slice(0, 8);
  const firstPlayer = Math.random() < 0.5 ? p1 : p2;
  const now = Date.now();
  const cardsV2 = supportsCardsV2(p1.ws) && supportsCardsV2(p2.ws);
  // Yeni kurallarda maç uzadı: eşleşme maçı 4 dk (eski sürümler 3 dk görür).
  const durationMinutes = privateConfig?.duration || (cardsV2 ? MATCH_DURATION_V2_MIN : 3);
  const matchDurationMs = privateConfig ? durationMinutes * 60 * 1000
    : (cardsV2 ? MATCH_DURATION_V2_MIN * 60 * 1000 : MATCH_DURATION_MS);
  const endsAt = now + matchDurationMs + INTRO_DELAY_MS;
  const deck = createFullDeck(privateConfig?.rules || null, cardsV2);

  const p1Slots = createInitialSlots(deck);
  const p2Slots = createInitialSlots(deck);
  const pairKey = privateConfig
    ? (getFriendsPairKey(p1.profile.uid, p2.profile.uid) || privateConfig.roomId)
    : null;

  const roomState = {
    roomId,
    matchSource: privateConfig ? 'friends' : 'matchmaking',
    gameMode: privateConfig ? 'private_room' : 'classic',
    privateRoomId: pairKey,
    ownerUid: privateConfig?.ownerUid || p1.profile.uid || null,
    duration: durationMinutes,
    rules: privateConfig?.rules || null,
    friendsLevelByUid: privateConfig?.friendsLevelByUid || null,
    isFriendsContinuation: privateConfig?.isFriendsContinuation === true,
    cardsV2,
    deck,
    discardPile: [],
    turnPlayerId: firstPlayer.ws.id,
    startedAt: now,
    endsAt,
    turnEndsAt: now + INTRO_DELAY_MS + TURN_DURATION_MS,
    turnDurationMs: TURN_DURATION_MS,
    isFinished: false,
    timer: null,
    turnTimer: null,
    players: {
      [p1.ws.id]: {
        ws: p1.ws,
        name: p1.playerName,
        avatar: p1.profile.avatar || null,
        profileFrame: p1.profile.profileFrame || 'default',
        countryFlag: p1.profile.countryFlag || null,
        uid: p1.profile.uid || '',

        docId: p1.profile.docId,
        startingCoins: Number(p1.profile.coin) || 0,
        playerSkillRating: p1.profile.playerSkillRating || 1000,
        careerWinStreak: p1.profile.winStreak || 0,
        leagueTier: p1.profile.leagueTier || 'BRONZE',
        totalMatches: Number(p1.profile.totalMatches) || 0,
        consecutiveLosses: Number(p1.profile.consecutiveLosses) || 0,
        heldCard: null,
        carryCard: null,
        placementsThisTurn: 0,
        savedSpecialCards: [],
        pendingFlipCount: 0,
        specialFromHeld: false,
        dryStreak: 0,
        consecutiveHits: 0,
        placedThisTurn: false,
        slots: p1Slots,
      },
      [p2.ws.id]: {
        ws: p2.ws,
        name: p2.playerName,
        avatar: p2.profile.avatar || null,
        profileFrame: p2.profile.profileFrame || 'default',
        countryFlag: p2.profile.countryFlag || null,
        uid: p2.profile.uid || '',

        docId: p2.profile.docId,
        startingCoins: Number(p2.profile.coin) || 0,
        playerSkillRating: p2.profile.playerSkillRating || 1000,
        careerWinStreak: p2.profile.winStreak || 0,
        leagueTier: p2.profile.leagueTier || 'BRONZE',
        totalMatches: Number(p2.profile.totalMatches) || 0,
        consecutiveLosses: Number(p2.profile.consecutiveLosses) || 0,
        heldCard: null,
        carryCard: null,
        placementsThisTurn: 0,
        savedSpecialCards: [],
        pendingFlipCount: 0,
        specialFromHeld: false,
        dryStreak: 0,
        consecutiveHits: 0,
        placedThisTurn: false,
        slots: p2Slots,
      },
    },
  };

  roomState.timer = setTimeout(() => {
    handleMatchTimeout(roomId);
  }, matchDurationMs + INTRO_DELAY_MS);

  scheduleTurnTimer(roomState, INTRO_DELAY_MS);

  roomState.stake = privateConfig ? null : (p1.stake || 'legacy');

  // Adalet ayarı: yalnızca online maçta (arkadaş maçında kapalı).
  if (!privateConfig && cardsV2 && cardRules && cardRules.assignFairness) {
    const [pa, pb] = Object.values(roomState.players);
    cardRules.assignFairness(pa, pb);
    roomState.fairness = true;
  }

  for (const p of [p1, p2]) {
    const uid = p.profile?.uid || p.ws?.uid;
    if (!uid || p.isBot || p.ws?.isBot) continue;
    retireOtherRoomsForUid(uid, roomId);
    if (privateConfig) {
      // Arkadaş maçı başladı: online sırada bekliyorsa sıradan çıkar.
      for (let i = matchmakingQueue.length - 1; i >= 0; i--) {
        if (matchmakingQueue[i]?.uid === uid) matchmakingQueue.splice(i, 1);
      }
    }
  }

  p1.ws.roomId = roomId;
  p2.ws.roomId = roomId;
  p1.ws.privateRoomId = null;
  p2.ws.privateRoomId = null;
  rooms.set(roomId, roomState);

  sendMatchFound(p1.ws, p2.ws, roomState);
  sendMatchFound(p2.ws, p1.ws, roomState);
  return roomState;
}

function startPrivateRoom(room) {
  if (!room || room.status !== 'waiting') return;
  room.status = 'starting';
  const payload = {
    type: 'private_room:starting',
    matchSource: 'friends',
    gameMode: 'private_room',
    roomId: room.roomId,
    duration: room.duration,
    rules: room.rules,
    ownerName: room.ownerName,
    guestName: room.guestName,
  };
  safeSend(room.ownerWs, payload);
  safeSend(room.guestWs, payload);

  setTimeout(async () => {
    if (!privateRooms.has(room.roomId)) return;
    let ownerProfile;
    let guestProfile;
    try {
      ownerProfile = await loadPlayerProfile(room.ownerUid);
      guestProfile = await loadPlayerProfile(room.guestUid);
      await resetFriendsSeries(getFriendsPairKey(room.ownerUid, room.guestUid), room);
    } catch (err) {
      privateRoomError(room.ownerWs, 'PROFILE_LOAD_FAILED', 'Maç başlatılamadı.');
      privateRoomError(room.guestWs, 'PROFILE_LOAD_FAILED', 'Maç başlatılamadı.');
      privateRooms.delete(room.roomId);
      return;
    }
    const p1 = {
      ws: room.ownerWs,
      playerName: room.ownerName,
      uid: room.ownerUid,
      profile: ownerProfile,
    };
    const p2 = {
      ws: room.guestWs,
      playerName: room.guestName,
      uid: room.guestUid,
      profile: guestProfile,
    };
    room.status = 'started';
    const pairKey = getFriendsPairKey(room.ownerUid, room.guestUid) || room.roomId;

    const match = createMatchRoom(p1, p2, {
      roomId: pairKey,
      ownerUid: room.ownerUid,
      duration: room.duration,
      rules: room.rules,
      friendsLevelByUid: {
        [room.ownerUid]: room.ownerProgress.level,
        [room.guestUid]: room.guestProgress?.level || 1,
      },
    });
    privateRooms.delete(room.roomId);
    const ownerRoomPayload = {
      ...buildMatchFoundPayload(room.ownerWs, room.guestWs, match),
      type: 'private_room:started',
      privateRoomCode: pairKey,
      seriesId: pairKey,
      isOwner: true,
    };
    const guestRoomPayload = {
      ...buildMatchFoundPayload(room.guestWs, room.ownerWs, match),
      type: 'private_room:started',
      privateRoomCode: pairKey,
      seriesId: pairKey,
      isOwner: false,
      opponentName: room.ownerName,
    };
    safeSend(room.ownerWs, ownerRoomPayload);
    safeSend(room.guestWs, guestRoomPayload);
  }, 700);
}

function buildMatchFoundPayload(targetWs, opponentWs, roomState) {
  const me = roomState.players[targetWs.id];
  const opp = roomState.players[opponentWs.id];
  const now = Date.now();

  return {
    type: 'MATCH_FOUND',
    roomId: roomState.roomId,
    matchSource: roomState.matchSource,
    gameMode: roomState.gameMode,
    privateRoomId: roomState.privateRoomId,
    seriesId: roomState.privateRoomId || roomState.roomId,
    isOwner: roomState.ownerUid === me.uid,
    duration: roomState.duration,
    rules: roomState.rules,
    yourId: targetWs.id,
    yourName: me.name,
    yourAvatar: me.avatar || null,
    yourFrame: me.profileFrame || 'default',
    yourCountryFlag: me.countryFlag || null,
    opponentName: opponentWs.playerName,
    opponentAvatar: opp.avatar || null,
    opponentFrame: opp.profileFrame || 'default',
    opponentCountryFlag: opp.countryFlag || null,

    friendsLevel: roomState.friendsLevelByUid?.[me.uid] || 1,
    isFriendsContinuation: roomState.isFriendsContinuation === true,
    isYourTurn: roomState.turnPlayerId === targetWs.id,
    remainingMs: Math.max(0, roomState.endsAt - now),
    turnRemainingMs: Math.max(0, roomState.turnEndsAt - now),
    turnDurationMs: TURN_DURATION_MS,
    deckCount: roomState.deck.length,
    slotCount: SLOT_COUNT,
    coin: me.startingCoins,
    yourWinStreak: me.careerWinStreak,
    yourLeagueTier: me.leagueTier,
    yourSlots: me.slots.map((s) => ({ slotIndex: s.slotIndex, revealed: false, card: null })),
    opponentSlots: opp.slots.map((s) => ({ slotIndex: s.slotIndex, revealed: false, card: null })),
  };
}

function sendMatchFound(targetWs, opponentWs, roomState) {
  safeSend(targetWs, buildMatchFoundPayload(targetWs, opponentWs, roomState));
}

function handleMatchTimeout(roomId) {
  const room = rooms.get(roomId);
  if (!room || room.isFinished) return;

  const [p1Id, p2Id] = Object.keys(room.players);
  const p1Open = room.players[p1Id].slots.filter((s) => s.revealed).length;
  const p2Open = room.players[p2Id].slots.filter((s) => s.revealed).length;

  let winnerId = null;
  if (p1Open > p2Open) {
    winnerId = p1Id;
  } else if (p2Open > p1Open) {
    winnerId = p2Id;
  }

  finishMatch(room, winnerId, 'TIME_UP');
}

function handleGameAction(ws, data) {
  let room = rooms.get(ws.roomId);
  if (!room && ws.uid && !ws.isBot) {
    rebindPlayerSocket(ws, ws.uid, false);
    room = rooms.get(ws.roomId);
  }
  if (!room || room.isFinished) return;

  if (room.turnPlayerId !== ws.id) {
    safeSend(ws, {
      type: 'INVALID_MOVE',
      code: 'NOT_YOUR_TURN',
      message: 'Sıra sende değil.',
    });
    return;
  }

  const player = room.players[ws.id];
  const opponentId = Object.keys(room.players).find((id) => id !== ws.id);
  const opponent = room.players[opponentId];
  if (!player || !opponent) return;

  if (player.pendingFlipCount > 0 && data.action !== 'FLIP_OPPONENT_SLOT') {
    safeSend(ws, {
      type: 'INVALID_MOVE',
      code: 'MUST_SELECT_OPPONENT_CARD',
      message: `Önce rakibin ${player.pendingFlipCount} açık kartını seçmelisin!`,
    });
    return;
  }

  switch (data.action) {
    case 'DRAW_CARD': {
      if (player.heldCard !== null) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'ALREADY_HOLDING_CARD',
          message: 'Önce elindeki kartı tamamlamalısın.',
        });
        return;
      }

      // Seri sınırında saklanan kart varsa önce o gelir.
      const fromCarry = Boolean(player.carryCard);
      // v2: tur başında şanslı tur zarı (oyun ara sıra hızlansın).
      if (room.cardsV2 && cardRules && cardRules.rollHotTurn && !player.placedThisTurn
          && !(player.placementsThisTurn > 0)) {
        player.hotTurn = cardRules.rollHotTurn(Math.random);
      }
      const drawnCard = fromCarry ? player.carryCard : drawRandomCard(room, player);
      player.carryCard = null;
      player.heldCard = drawnCard;
      player.placedThisTurn = false;

      broadcastRoomState(room, {
        kind: 'CARD_DRAWN',
        actorId: ws.id,
        card: drawnCard,
        fromCarry,
      });
      break;
    }

    case 'TAKE_DISCARD': {
      if (!room.cardsV2 || !cardRules) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NOT_SUPPORTED',
          message: 'Bu hamle bu maçta kapalı.',
        });
        return;
      }
      if (!cardRules.canTakeDiscard(player, room.discardPile)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'DISCARD_NOT_USEFUL',
          message: 'Iskartadaki kart işine yaramıyor, desteden çek.',
        });
        return;
      }

      const takenCard = room.discardPile.pop();
      player.heldCard = takenCard;
      player.placedThisTurn = false;

      broadcastRoomState(room, {
        kind: 'DISCARD_TAKEN',
        actorId: ws.id,
        card: takenCard,
      });
      break;
    }

    case 'KEEP_SPECIAL_CARD': {
      const held = player.heldCard;
      if (!isSpecialCard(held)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NOT_SPECIAL_CARD',
          message: 'Sadece +1 ve +2 kartları elde tutulabilir.',
        });
        return;
      }

      if (!Array.isArray(player.savedSpecialCards)) {
        player.savedSpecialCards = [];
      }

      if (player.savedSpecialCards.length >= 5) {
        const evictAt = cardRules ? cardRules.evictionIndex(player.savedSpecialCards) : 0;
        const [oldest] = evictAt >= 0 ? player.savedSpecialCards.splice(evictAt, 1) : [];
        if (oldest) {
          room.deck.push(oldest);
          shuffleArray(room.deck);
        }
      }

      player.savedSpecialCards.push(held);
      player.heldCard = null;
      player.placedThisTurn = false;
      player.consecutiveHits = 0;
      player.placementsThisTurn = 0;

      room.turnPlayerId = opponentId;
      scheduleTurnTimer(room, 0);

      broadcastRoomState(room, {
        kind: 'SPECIAL_KEPT',
        actorId: ws.id,
        card: held,
        nextTurnPlayerId: opponentId,
      });
      break;
    }

    case 'ACTIVATE_SPECIAL_CARD': {
      const source = data.source === 'SAVED' ? 'SAVED' : 'HELD';
      const savedList = player.savedSpecialCards || [];
      const cardIndex = Number.isInteger(Number(data.cardIndex))
        ? Number(data.cardIndex)
        : savedList.length - 1;

      const card = source === 'SAVED'
        ? savedList[cardIndex]
        : player.heldCard;

      if (!isSpecialCard(card)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NO_SPECIAL_CARD',
          message: 'Kullanılacak +1 veya +2 kartın yok.',
        });
        return;
      }

      if (source === 'SAVED' && player.heldCard !== null) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'RESOLVE_HELD_FIRST',
          message: 'Önce ortadaki açık kartını oyna.',
        });
        return;
      }

      // KARIŞTIR: rakibin sakladığı özel kartlar desteye döner, sıra sende
      // kalır ve bir kart daha çekersin.
      if (cardRules && cardRules.isShuffleCard(card)) {
        if (source === 'SAVED') {
          player.savedSpecialCards.splice(cardIndex, 1);
        } else {
          player.heldCard = null;
        }
        player.specialFromHeld = false;
        player.pendingFlipCount = 0;
        const removedCount = cardRules.applyShuffle(room, opponent, card, shuffleArray);
        // Rakipte özel kart yoksa rakibin açık bir kartı kapanır.
        const closedSlotIndex = removedCount === 0 && cardRules.closeRandomOpenSlot
          ? cardRules.closeRandomOpenSlot(room, opponent, shuffleArray, Math.random)
          : -1;
        scheduleTurnTimer(room, 0);
        broadcastRoomState(room, {
          kind: 'SHUFFLE_USED',
          actorId: ws.id,
          targetPlayerId: opponentId,
          card,
          removedCount,
          closedSlotIndex,
        });
        break;
      }

      const oppOpenCount = opponent.slots.filter((s) => s.revealed).length;
      if (oppOpenCount === 0) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NO_OPPONENT_OPEN_CARDS',
          message: 'Rakibin kapatılacak açık kartı yok!',
        });
        return;
      }

      const neededFlips = card.type === 'PLUS_TWO' ? 2 : 1;
      const actualFlips = Math.min(neededFlips, oppOpenCount);

      if (source === 'SAVED') {
        player.savedSpecialCards.splice(cardIndex, 1);
        player.specialFromHeld = false;
      } else {
        player.heldCard = null;
        player.specialFromHeld = true;
      }

      // v2: kullanılan +1/+2 oyundan çıkar (maç boyunca 2'şer tane).
      if (!room.cardsV2) {
        room.deck.push(card);
        shuffleArray(room.deck);
      }

      player.pendingFlipCount = actualFlips;

      broadcastRoomState(room, {
        kind: 'SPECIAL_ACTIVATED',
        actorId: ws.id,
        card,
        remainingFlips: actualFlips,
      });
      break;
    }

    case 'FLIP_OPPONENT_SLOT': {
      if ((player.pendingFlipCount || 0) <= 0) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NO_PENDING_FLIP',
          message: 'Şu an rakip kartı seçme hakkın yok.',
        });
        return;
      }

      const targetSlotIndex = Number(data.slotIndex);
      if (!Number.isInteger(targetSlotIndex) || targetSlotIndex < 1 || targetSlotIndex > SLOT_COUNT) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'INVALID_SLOT',
          message: 'Geçersiz kart yuvası.',
        });
        return;
      }

      const targetSlot = opponent.slots[targetSlotIndex - 1];
      if (!targetSlot || !targetSlot.revealed) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'SLOT_ALREADY_CLOSED',
          message: 'Bu kart zaten kapalı, açık bir kart seç!',
        });
        return;
      }

      if (targetSlot.card) {
        // Kapanan kart desteye döner, yuvaya desteden yeni bir sayı kartı
        // girer (aynı kart hem yuvada hem destede kalmasın).
        room.deck.push(targetSlot.card);
        shuffleArray(room.deck);
        const freshIdx = room.deck.findIndex((c) => c && c.type === 'NUMBER');
        if (freshIdx !== -1) {
          [targetSlot.card] = room.deck.splice(freshIdx, 1);
        }
      }

      targetSlot.revealed = false;
      player.pendingFlipCount -= 1;

      const remainingOppOpen = opponent.slots.filter((s) => s.revealed).length;
      if (remainingOppOpen === 0) {
        player.pendingFlipCount = 0;
      }

      if (player.pendingFlipCount === 0 && player.specialFromHeld) {
        player.specialFromHeld = false;
        player.consecutiveHits = 0;
        player.placementsThisTurn = 0;
        room.turnPlayerId = opponentId;
        scheduleTurnTimer(room, 0);
      }

      broadcastRoomState(room, {
        kind: 'OPPONENT_CARD_FLIPPED',
        actorId: ws.id,
        targetPlayerId: opponentId,
        slotIndex: targetSlotIndex,
        remainingFlips: player.pendingFlipCount,
      });
      break;
    }

    case 'PLACE_CARD': {
      const held = player.heldCard;
      if (!held) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NO_HELD_CARD',
          message: 'Önce desteden kart çekmelisin.',
        });
        return;
      }

      const isJoker = Boolean(room.cardsV2 && cardRules && cardRules.isJokerCard(held));

      if (held.type !== 'NUMBER' && !isJoker) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'SPECIAL_CANNOT_BE_PLACED',
          message: '+1 ve +2 kartları yuvaya konmaz; kullan veya elde tut.',
        });
        return;
      }

      const targetSlotIndex = Number(data.slotIndex);
      if (!Number.isInteger(targetSlotIndex) || targetSlotIndex < 1 || targetSlotIndex > SLOT_COUNT) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'INVALID_SLOT',
          message: 'Geçersiz kart yuvası.',
        });
        return;
      }

      if (!isJoker && (held.value < 1 || held.value > SLOT_COUNT)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'MUST_DISCARD_CARD',
          message: 'Bu kart yuvaya konamaz, kenara atmalısın.',
        });
        return;
      }

      if (!isJoker && targetSlotIndex !== held.value) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'WRONG_SLOT',
          expectedSlot: held.value,
          message: `Bu kart sadece ${held.value}. yuvaya konabilir.`,
        });
        return;
      }

      const slot = player.slots[targetSlotIndex - 1];
      const fitsSlot = room.cardsV2 && cardRules
        ? cardRules.canPlaceAt(player, held, targetSlotIndex)
        : !slot.revealed;
      if (!fitsSlot) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'SLOT_ALREADY_OPEN',
          message: isJoker
            ? 'Joker sadece kapalı bir yuvaya konabilir.'
            : 'Bu yuva zaten açık, kartı kenara atmalısın.',
        });
        return;
      }

      let revealedUnderneathCard = slot.card;
      if (isJoker) player.jokersPlaced = (player.jokersPlaced || 0) + 1;
      slot.card = held;
      slot.revealed = true;
      // v2: altından açılan kart. 2. kart sık, 3. kart nadir, 4. kart hiç
      // (işe yaramazsa eskisi gibi kenara atılır ve sıra geçer).
      if (room.cardsV2 && cardRules && cardRules.chainOdds) {
        const placedSoFar = (player.placementsThisTurn || 0) + 1;
        const chainP = cardRules.chainOdds(placedSoFar, {
          master: cardRules.isMasterPlayer(player),
          timeProgress: matchTimeProgress(room),
          hot: Boolean(player.hotTurn),
          edge: Number(player.luckEdge) || 0,
          againstMustWin: Boolean(player.againstMustWin),
          closedCount: player.slots.filter((s) => !s.revealed).length,
        });
        revealedUnderneathCard = cardRules.steerRevealed(
          room.deck,
          player,
          revealedUnderneathCard,
          Math.random() < chainP,
        );
      }
      player.heldCard = revealedUnderneathCard;
      player.placedThisTurn = true;
      player.dryStreak = 0;
      player.consecutiveHits = (player.consecutiveHits || 0) + 1;

      const allOpened = player.slots.every((s) => s.revealed);
      if (allOpened) {
        player.heldCard = null;
        broadcastRoomState(room, {
          kind: 'CARD_PLACED',
          actorId: ws.id,
          slotIndex: targetSlotIndex,
          placedCard: held,
          revealedCard: null,
        });
        finishMatch(room, ws.id, 'ALL_SLOTS_OPENED');
        return;
      }

      // Seri sınırı (v2): bir turda en fazla 2 kart (usta oyuncu 3).
      player.placementsThisTurn = (player.placementsThisTurn || 0) + 1;
      const chainLimit = room.cardsV2 && cardRules ? cardRules.chainLimitFor(player) : Infinity;
      if (player.placementsThisTurn >= chainLimit && player.heldCard) {
        // Güvenlik sınırı (çok nadir): kart saklanmaz, kenara atılır.
        const next = player.heldCard;
        const keep = false;
        if (keep) {
          player.carryCard = next;
        } else {
          room.discardPile.push(next);
        }
        player.heldCard = null;
        player.placedThisTurn = false;
        player.placementsThisTurn = 0;
        room.turnPlayerId = opponentId;
        scheduleTurnTimer(room, 0);
        broadcastRoomState(room, {
          kind: 'CHAIN_LIMIT',
          actorId: ws.id,
          slotIndex: targetSlotIndex,
          placedCard: held,
          revealedCard: next,
          carried: keep,
          limit: chainLimit,
          nextTurnPlayerId: opponentId,
        });
        break;
      }

      scheduleTurnTimer(room, 0);

      broadcastRoomState(room, {
        kind: 'CARD_PLACED',
        actorId: ws.id,
        slotIndex: targetSlotIndex,
        placedCard: held,
        revealedCard: revealedUnderneathCard,
      });
      break;
    }

    case 'DISCARD_CARD': {
      const held = player.heldCard;
      if (!held) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'NO_HELD_CARD',
          message: 'Atılacak bir kartın yok.',
        });
        return;
      }

      if (isSpecialCard(held)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'SPECIAL_CANNOT_DISCARD',
          message: '+1 veya +2 kartını kullanabilir ya da elde tutabilirsin.',
        });
        return;
      }

      if (cardRules && cardRules.isJokerCard(held)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'JOKER_MUST_BE_PLACED',
          message: 'Jokeri istediğin kapalı yuvaya koy.',
        });
        return;
      }

      if (canPlaceCard(player, held)) {
        safeSend(ws, {
          type: 'INVALID_MOVE',
          code: 'MUST_PLACE_IN_MATCHING_SLOT',
          expectedSlot: held.value,
          message: `Önce bu kartı ${held.value}. yuvaya yerleştirmelisin.`,
        });
        return;
      }

      if (!player.placedThisTurn) {
        player.dryStreak = (player.dryStreak || 0) + 1;
        player.consecutiveHits = 0;
      } else {
        player.dryStreak = 0;
      }
      player.placedThisTurn = false;

      room.discardPile.push(held);
      player.heldCard = null;
      player.placementsThisTurn = 0;
      room.turnPlayerId = opponentId;

      scheduleTurnTimer(room, 0);

      broadcastRoomState(room, {
        kind: 'CARD_DISCARDED',
        actorId: ws.id,
        card: held,
        nextTurnPlayerId: opponentId,
      });
      break;
    }
  }
}

function removeFromQueue(ws) {
  matchmakingQueue = matchmakingQueue.filter(
    (p) => p.ws.id !== ws.id && (!ws.uid || p.uid !== ws.uid),
  );
}

function handleDisconnectInRoom(ws, reason = 'OPPONENT_LEFT', immediate = false) {
  if (!ws.roomId) return;

  const roomId = ws.roomId;
  const wsId = ws.id;
  const uid = ws.uid;
  ws.roomId = null;

  const room = rooms.get(roomId);
  if (!room || room.isFinished) return;

  const finalizeDisconnect = () => {
    if (uid) pendingDisconnectTimers.delete(uid);
    const activeRoom = rooms.get(roomId);
    if (!activeRoom || activeRoom.isFinished) return;

    const currentPlayerId = uid
      ? Object.keys(activeRoom.players).find(
          (id) => activeRoom.players[id]?.uid === uid,
        )
      : wsId;
    if (!currentPlayerId) return;

    const playerEntry = activeRoom.players[currentPlayerId];
    if (
      !immediate &&
      playerEntry?.ws &&
      playerEntry.ws.readyState === WebSocket.OPEN &&
      playerEntry.ws.id !== wsId
    ) {
      return;
    }

    const opponentId = Object.keys(activeRoom.players).find(
      (id) => id !== currentPlayerId,
    );
    if (opponentId) {
      finishMatch(activeRoom, opponentId, reason);
    } else {
      if (activeRoom.timer) clearTimeout(activeRoom.timer);
      if (activeRoom.turnTimer) clearTimeout(activeRoom.turnTimer);
      rooms.delete(activeRoom.roomId);
    }
  };

  if (immediate || !uid) {
    finalizeDisconnect();
    return;
  }

  clearPendingDisconnectForUid(uid);
  const timer = setTimeout(finalizeDisconnect, RECONNECT_GRACE_MS);
  pendingDisconnectTimers.set(uid, timer);
}
