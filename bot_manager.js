'use strict';

/**
 * CARDZY BOT SİSTEMİ
 *
 * - Botlar Firestore'da `bots` koleksiyonunda tutulur (`users` koleksiyonuna ASLA yazılmaz).
 *   Böylece lig sıralaması, arkadaş arama, kullanıcı adı indeksi gibi `users` sorgularını etkilemez.
 * - Bot, oyun odasında gerçek bir oyuncu gibi (sahte bir websocket nesnesiyle) yer alır ve
 *   hamlelerini sunucudaki handleGameAction üzerinden yapar. Yani kurallara kesinlikle uyar.
 * - Gerçek oyuncu kuyrukta belli bir süre (7-16 sn) rakip bulamazsa, kendi ligine ve
 *   seviyesine yakın bir bot eşleştirilir.
 * - Zorluk: botun liginden gelir; oyuncunun son seri sonuçlarına göre hafifçe ayarlanır.
 */

// ---------------------------------------------------------------------------
// AYARLAR
// ---------------------------------------------------------------------------

// Joker / Karıştır kuralları (dosya yoksa bot eski kurallarla oynar).
let cardRules = null;
try {
  cardRules = require('./card_rules');
} catch (_) {
  cardRules = null;
}

const LEAGUE_ORDER = ['BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND'];

// Havuzdaki botların lig dağılımı (alt liglerde daha çok oyuncu olması doğal).
const LEAGUE_WEIGHTS = { BRONZE: 24, SILVER: 16, GOLD: 10, PLATINUM: 6, DIAMOND: 4 };

// Liglere göre bot profili aralıkları.
const LEAGUE_PROFILES = {
  BRONZE: { coin: [300, 2800], rating: [880, 1040], matches: [12, 120], diamond: [0, 40] },
  SILVER: { coin: [3200, 7200], rating: [1000, 1120], matches: [80, 260], diamond: [5, 120] },
  GOLD: { coin: [7800, 14500], rating: [1080, 1220], matches: [150, 420], diamond: [20, 220] },
  PLATINUM: { coin: [15500, 29000], rating: [1180, 1330], matches: [260, 650], diamond: [40, 380] },
  DIAMOND: { coin: [30500, 58000], rating: [1280, 1450], matches: [400, 900], diamond: [80, 600] },
};

// Ligine göre botun temel beceri düzeyi (0 = acemi, 1 = usta).
const LEAGUE_BASE_SKILL = { BRONZE: 0.25, SILVER: 0.4, GOLD: 0.55, PLATINUM: 0.7, DIAMOND: 0.85 };

// Avatar kimlikleri
const BOT_AVATAR_POOL = ['kedi', 'kaplan', 'foxboy'];

// Çerçeveler: 'default' daha sık çıksın.
const BOT_FRAME_POOL = [
  'default', 'default', 'default', 'default', 'default',
  'winter', 'candy', 'makine', 'forest', 'king', 'witch', 'sea', 'train',
];

const BASE_NAMES = [
  'Elif', 'Mert', 'Kaan', 'Zeynep', 'Burak', 'Ece', 'Emre', 'Selin', 'Can', 'Deniz',
  'Defne', 'Arda', 'Mina', 'Alp', 'Ada', 'Baran', 'Yagiz', 'Nehir', 'Ozan', 'Irmak',
  'Ahmet', 'Ayse', 'Fatma', 'Mehmet', 'Hasan', 'Merve', 'Oguz', 'Cem', 'Gizem', 'Tuna',
  'Alex', 'Lucas', 'Mia', 'Noah', 'Emma', 'Liam', 'Sofia', 'Leo', 'Chloe', 'Max',
  'Anna', 'Tom', 'Ivan', 'Lena', 'Marco', 'Sara', 'Nico', 'Eva', 'Jonas', 'Luca',
  'Berk', 'Duru', 'Ceren', 'Tolga', 'Pelin', 'Onur', 'Sena', 'Eren', 'Asya', 'Kerem',
];
const NAME_SUFFIXES = [
  '', '', '', '_34', '35', '_gamer', 'x', '07', '_tr', '99', '.m', '_oyun', '2000',
  '_pro', '01', '_42', '58', '_x', '88', 'xd', '_1', '21', 'TR', '_06',
];

// ---------------------------------------------------------------------------
// YARDIMCILAR
// ---------------------------------------------------------------------------

const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
const randRange = (range) => rand(range[0], range[1]);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function createBotSystem(ctx) {
  const ENABLED = process.env.BOTS_ENABLED !== 'false';
  const POOL_SIZE = clamp(Number(process.env.BOT_POOL_SIZE) || 60, 10, 400);
  const WAIT_MIN = Number(process.env.BOT_WAIT_MIN_MS) || 4000;
  const WAIT_MAX = Math.max(WAIT_MIN + 1000, Number(process.env.BOT_WAIT_MAX_MS) || 8000);

  let pool = [];
  const busyBots = new Set(); // şu an maçta olan botlar
  const recentBots = new Map(); // oyuncu uid -> son karşılaştığı botlar

  // -------------------------------------------------------------------------
  // BOT PROFİLİ ÜRETİMİ
  // -------------------------------------------------------------------------

  function makeName() {
    let base = pick(BASE_NAMES);
    if (Math.random() < 0.25) base = base.toLowerCase();
    let name = base + pick(NAME_SUFFIXES);
    if (Math.random() < 0.12) name = base + rand(1, 99);
    return name.slice(0, 16);
  }

  async function uniqueName(used, db) {
    for (let i = 0; i < 40; i += 1) {
      const name = makeName();
      const key = name.toLowerCase();
      if (used.has(key)) continue;
      if (db) {
        try {
          const snap = await db
            .collection('_username_index')
            .doc(name.toLocaleLowerCase('tr-TR'))
            .get();
          if (snap.exists) continue;
        } catch (_) {
          /* kontrol edilemezse devam */
        }
      }
      used.add(key);
      return name;
    }
    const fallback = `${pick(BASE_NAMES)}${rand(100, 9999)}`.slice(0, 16);
    used.add(fallback.toLowerCase());
    return fallback;
  }

  async function generateBot(league, used, db) {
    const prof = LEAGUE_PROFILES[league];
    const uid = `bot_${ctx.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const totalMatches = randRange(prof.matches);
    const winRate = 0.4 + Math.random() * 0.22;
    const totalWins = Math.round(totalMatches * winRate);
    const totalLosses = Math.max(
      0,
      totalMatches - totalWins - rand(0, Math.floor(totalMatches * 0.05)),
    );
    const recentResults = Array.from(
      { length: Math.min(12, totalMatches) },
      () => (Math.random() < winRate ? 'WIN' : 'LOSS'),
    );
    let winStreak = 0;
    for (let i = recentResults.length - 1; i >= 0 && recentResults[i] === 'WIN'; i -= 1) {
      winStreak += 1;
    }
    const skill = clamp(LEAGUE_BASE_SKILL[league] + (Math.random() - 0.5) * 0.2, 0.1, 0.95);

    return {
      uid,
      docId: uid,
      username: await uniqueName(used, db),
      avatar: pick(BOT_AVATAR_POOL),
      profileFrame: pick(BOT_FRAME_POOL),
      coin: randRange(prof.coin),
      diamond: randRange(prof.diamond),
      leagueTier: league,
      playerSkillRating: randRange(prof.rating),
      totalMatches,
      totalWins,
      totalLosses,
      winStreak,
      recentResults,
      botSkill: Math.round(skill * 100) / 100,
      botSpeed: Math.round((0.85 + Math.random() * 0.5) * 100) / 100,
      botEmojiRate: Math.round((0.02 + Math.random() * 0.07) * 100) / 100,
      createdAtMs: Date.now() - rand(5, 150) * 86400000,
    };
  }

  function leagueSlots(count) {
    const total = Object.values(LEAGUE_WEIGHTS).reduce((a, b) => a + b, 0);
    const slots = [];
    for (const league of LEAGUE_ORDER) {
      const n = Math.round((count * LEAGUE_WEIGHTS[league]) / total);
      for (let i = 0; i < n; i += 1) slots.push(league);
    }
    while (slots.length < count) slots.push('BRONZE');
    return slots.slice(0, count);
  }

  async function generatePool(count, used, db) {
    const bots = [];
    for (const league of leagueSlots(count)) {
      bots.push(await generateBot(league, used, db));
    }
    return bots;
  }

  function toDoc(bot) {
    return {
      uid: bot.uid,
      username: bot.username,
      avatar: bot.avatar,
      profileFrame: bot.profileFrame,
      coin: bot.coin,
      diamond: bot.diamond,
      leagueTier: bot.leagueTier,
      playerSkillRating: bot.playerSkillRating,
      totalMatches: bot.totalMatches,
      totalWins: bot.totalWins,
      totalLosses: bot.totalLosses,
      winStreak: bot.winStreak,
      recentResults: bot.recentResults,
      isBot: true,
      botSkill: bot.botSkill,
      botSpeed: bot.botSpeed,
      botEmojiRate: bot.botEmojiRate,
      createdAt: ctx.TimestampFromMillis(bot.createdAtMs),
      lastActiveAt: ctx.ServerTimestamp(),
    };
  }

  function normalizeDoc(doc) {
    const x = doc.data();
    if (!x || typeof x.username !== 'string' || !x.username.trim()) return null;
    return {
      uid: x.uid || doc.id,
      docId: doc.id,
      username: x.username,
      avatar: x.avatar || pick(BOT_AVATAR_POOL),
      profileFrame: x.profileFrame || 'default',
      coin: Number(x.coin) || 500,
      diamond: Number(x.diamond) || 0,
      leagueTier: LEAGUE_ORDER.includes(x.leagueTier) ? x.leagueTier : 'BRONZE',
      playerSkillRating: Number(x.playerSkillRating) || 1000,
      totalMatches: Number(x.totalMatches) || 0,
      totalWins: Number(x.totalWins) || 0,
      totalLosses: Number(x.totalLosses) || 0,
      winStreak: Number(x.winStreak) || 0,
      recentResults: Array.isArray(x.recentResults) ? x.recentResults.slice(-20) : [],
      botSkill: Number(x.botSkill) || 0.4,
      botSpeed: Number(x.botSpeed) || 1,
      botEmojiRate: Number(x.botEmojiRate) || 0.04,
    };
  }

  async function init() {
    if (!ENABLED) {
      console.log('🤖 Bot sistemi kapalı (BOTS_ENABLED=false).');
      return;
    }
    const db = ctx.getDb();
    if (!db) {
      pool = await generatePool(POOL_SIZE, new Set(), null);
      console.log(`🤖 Bot havuzu hazır (bellek modu): ${pool.length} bot`);
      return;
    }

    const snap = await db.collection('bots').get();
    const existing = snap.docs.map(normalizeDoc).filter(Boolean);
    const used = new Set(existing.map((b) => b.username.toLowerCase()));
    const need = Math.max(0, POOL_SIZE - existing.length);
    const created = need > 0 ? await generatePool(need, used, db) : [];

    if (created.length > 0) {
      const batch = db.batch();
      for (const bot of created) {
        batch.set(db.collection('bots').doc(bot.docId), toDoc(bot));
      }
      await batch.commit();
    }
    pool = [...existing, ...created];
    console.log(`🤖 Bot havuzu hazır: ${pool.length} bot (${created.length} yeni oluşturuldu)`);
  }

  // -------------------------------------------------------------------------
  // BOT SEÇİMİ + ZORLUK
  // -------------------------------------------------------------------------

  function pickBot(profile, humanUid) {
    if (!pool.length) return null;
    const tier = LEAGUE_ORDER.includes(profile?.leagueTier) ? profile.leagueTier : 'BRONZE';
    const tierIdx = LEAGUE_ORDER.indexOf(tier);
    const recent = recentBots.get(humanUid) || [];
    const free = (b) => !busyBots.has(b.uid) && !recent.includes(b.uid);

    let candidates = pool.filter((b) => b.leagueTier === tier && free(b));
    if (!candidates.length) {
      candidates = pool.filter(
        (b) => Math.abs(LEAGUE_ORDER.indexOf(b.leagueTier) - tierIdx) <= 1 && free(b),
      );
    }
    if (!candidates.length) candidates = pool.filter((b) => !busyBots.has(b.uid));
    if (!candidates.length) return null;

    const rating = Number(profile?.playerSkillRating) || 1000;
    candidates.sort(
      (a, b) =>
        Math.abs(a.playerSkillRating - rating) - Math.abs(b.playerSkillRating - rating),
    );
    const bot = pick(candidates.slice(0, Math.min(6, candidates.length)));
    recentBots.set(humanUid, [...recent, bot.uid].slice(-3));
    return bot;
  }

  function buildCfg(bot, humanProfile) {
    const losses = Math.max(0, Number(humanProfile?.consecutiveLosses) || 0);
    const wins = Math.max(0, Number(humanProfile?.consecutiveWins) || 0);
    const adjust = clamp(wins * 0.04, 0, 0.12) - clamp(losses * 0.05, 0, 0.15);
    // Yeni oyuncu (ilk 3 maç) ya da 3 kayıp serisi: bot zayıf oynar.
    const matches = Math.max(0, Number(humanProfile?.totalMatches) || 0);
    const mustWin = matches < 3 || losses >= 3;
    const skill = mustWin
      ? 0.08
      : clamp((Number(bot.botSkill) || 0.4) + adjust, 0.05, 0.95);
    return {
      skill,
      speed: clamp((Number(bot.botSpeed) || 1) * (1.3 - skill * 0.4), 0.7, 1.4),
      useThreshold: skill > 0.6 ? 3 : 2,
      mistakeRate: (1 - skill) * 0.18,
      afkRate: 0, // Bot hiçbir turda donmasın, her tur mutlaka oynasın
      emojiRate: Number(bot.botEmojiRate) || 0.04,
      endgameAware: skill > 0.45,
    };
  }

  // -------------------------------------------------------------------------
  // SAHTE WEBSOCKET (bot oyuncusu)
  // -------------------------------------------------------------------------

  function makeBotWs(bot) {
    const botWs = {
      id: ctx.randomUUID(),
      uid: bot.uid,
      playerName: bot.username,
      avatar: bot.avatar,
      roomId: null,
      privateRoomId: null,
      isBot: true,
      readyState: ctx.WebSocket.OPEN,
      send(raw) {
        try {
          const msg = JSON.parse(raw);
          if (msg && msg.type === 'INVALID_MOVE') handleInvalid(botWs);
        } catch (_) {
          /* yoksay */
        }
      },
    };
    return botWs;
  }

  function findBotPlayer(room) {
    if (!room || !room.players) return null;
    for (const [id, player] of Object.entries(room.players)) {
      if (player && player.isBot) return { id, player };
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // HAMLE KARARI
  // -------------------------------------------------------------------------

  function pickSavedIndex(saved, oppOpen) {
    const want = oppOpen >= 2 ? 'PLUS_TWO' : 'PLUS_ONE';
    const idx = saved.findIndex((c) => c.type === want);
    if (idx >= 0) return idx;
    for (let i = saved.length - 1; i >= 0; i--) {
      if (saved[i].type === 'PLUS_ONE' || saved[i].type === 'PLUS_TWO') return i;
    }
    return -1;
  }

  // Jokeri, gerçek kartı en zor gelecek kapalı yuvaya koy (o sayıdan
  // ıskartada ve açık yuvalarda en çok görülen). Acemi bot rastgele seçer.
  function pickJokerSlot(room, me, opp, cfg) {
    const closed = me.slots.filter((s) => !s.revealed).map((s) => s.slotIndex);
    if (!closed.length) return null;
    if (cfg.skill < 0.45 || Math.random() > cfg.skill) return pick(closed);
    const seen = {};
    const count = (c) => {
      if (c && c.type === 'NUMBER') seen[c.value] = (seen[c.value] || 0) + 1;
    };
    (room.discardPile || []).forEach(count);
    opp.slots.forEach((s) => s.revealed && count(s.card));
    let best = closed[0];
    for (const idx of closed) {
      if ((seen[idx] || 0) > (seen[best] || 0)) best = idx;
    }
    return best;
  }

  function decide(room, me, safe) {
    const cfg = me.bot.cfg;
    const oppEntry = Object.entries(room.players).find(([id]) => id !== me.ws.id);
    if (!oppEntry) return null;
    const opp = oppEntry[1];

    const oppOpenSlots = opp.slots.filter((s) => s.revealed);
    const oppOpen = oppOpenSlots.length;
    const myOpen = me.slots.filter((s) => s.revealed).length;
    const remainingMs = Math.max(0, room.endsAt - Date.now());
    const endgame = cfg.endgameAware && remainingMs < 35000 && oppOpen >= myOpen;
    const mistake = !safe && Math.random() < cfg.mistakeRate;
    const saved = me.savedSpecialCards || [];
    const held = me.heldCard;

    // 1) +1 / +2 sonrası rakibin açık kartını kapatma
    if ((me.pendingFlipCount || 0) > 0) {
      if (!oppOpenSlots.length) return null;
      return { action: 'FLIP_OPPONENT_SLOT', slotIndex: pick(oppOpenSlots).slotIndex };
    }

    // 2) Elde kart yok: saklı özel kartı kullan veya desteden çek
    if (held === null || held === undefined) {
      const v2 = room.cardsV2 === true && cardRules;
      // Rakip çok özel kart biriktirdiyse Karıştır ile dağıt.
      // Karıştır yalnızca rakibin +1/+2 kartlarını götürür (onun Karıştır'ı kalır).
      const oppSaved = (opp.savedSpecialCards || []).filter((c) => c.type !== 'SHUFFLE').length;
      const shuffleIdx = v2 ? saved.findIndex((c) => c.type === 'SHUFFLE') : -1;
      if (shuffleIdx >= 0 && (oppSaved >= 2 || (endgame && oppSaved >= 1)) && !mistake) {
        return { action: 'ACTIVATE_SPECIAL_CARD', source: 'SAVED', cardIndex: shuffleIdx };
      }
      // Iskartadaki kart işine yarıyorsa onu al (beceri arttıkça daha sık fark eder).
      if (v2 && cardRules.canTakeDiscard(me, room.discardPile) && Math.random() < 0.35 + cfg.skill * 0.6) {
        return { action: 'TAKE_DISCARD' };
      }
      const flipIdx = pickSavedIndex(saved, oppOpen);
      const flipCount = saved.filter((c) => c.type === 'PLUS_ONE' || c.type === 'PLUS_TWO').length;
      if (flipIdx >= 0 && oppOpen > 0) {
        let want =
          oppOpen >= cfg.useThreshold ||
          endgame ||
          oppOpen >= 6 ||
          (flipCount >= 3 && oppOpen >= 1);
        if (mistake) want = !want;
        if (want && oppOpen > 0) {
          return {
            action: 'ACTIVATE_SPECIAL_CARD',
            source: 'SAVED',
            cardIndex: flipIdx,
          };
        }
      }
      return { action: 'DRAW_CARD' };
    }

    // 3) Sayı kartı: sunucu kuralı gereği uygun yuva kapalıysa yerleştirmek zorunlu
    if (held.type === 'NUMBER') {
      const v = held.value;
      const fits = cardRules && room.cardsV2
        ? cardRules.canPlaceAt(me, held, v)
        : v >= 1 && v <= ctx.SLOT_COUNT && me.slots[v - 1] && !me.slots[v - 1].revealed;
      if (fits) {
        return { action: 'PLACE_CARD', slotIndex: v };
      }
      return { action: 'DISCARD_CARD' };
    }

    // Joker: en mantıklı kapalı yuvaya
    if (held.type === 'JOKER') {
      const slotIndex = pickJokerSlot(room, me, opp, cfg);
      return slotIndex ? { action: 'PLACE_CARD', slotIndex } : null;
    }

    // Karıştır: elden kullanmak fazladan kart çekmek demek; neredeyse her zaman kullan.
    if (held.type === 'SHUFFLE') {
      const oppSaved = (opp.savedSpecialCards || []).filter((c) => c.type !== 'SHUFFLE').length;
      if (oppSaved === 0 && saved.length < 4 && cfg.skill > 0.6 && Math.random() < 0.3) {
        return { action: 'KEEP_SPECIAL_CARD' };
      }
      return { action: 'ACTIVATE_SPECIAL_CARD', source: 'HELD' };
    }

    // 4) Özel kart (+1 / +2) elde: hemen kullan ya da sakla
    let use =
      oppOpen >= cfg.useThreshold + 1 ||
      oppOpen >= 6 ||
      saved.length >= 4 ||
      (endgame && oppOpen > 0);
    if (cfg.skill < 0.4 && oppOpen >= 1 && Math.random() < 0.6) use = true;
    if (mistake) use = !use;
    if (use && oppOpen > 0) return { action: 'ACTIVATE_SPECIAL_CARD', source: 'HELD' };
    return { action: 'KEEP_SPECIAL_CARD' };
  }

  function thinkDelay(action, cfg) {
    const ranges = {
      DRAW_CARD: [900, 2100],
      PLACE_CARD: [800, 1800],
      DISCARD_CARD: [700, 1600],
      KEEP_SPECIAL_CARD: [1100, 2400],
      ACTIVATE_SPECIAL_CARD: [1200, 2600],
      TAKE_DISCARD: [1000, 2200],
      FLIP_OPPONENT_SLOT: [900, 2000],
    };
    const [a, b] = ranges[action] || [900, 1900];
    let d = (a + Math.random() * (b - a)) * cfg.speed;
    if (Math.random() < 0.05) d += 1000 + Math.random() * 1500;
    return Math.round(d);
  }

  // -------------------------------------------------------------------------
  // SIRA YÖNETİMİ
  // -------------------------------------------------------------------------

  function clearBotTimer(st) {
    if (st && st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
  }

  function scheduleStep(room, opts = {}) {
    if (!room || room.isFinished) return;
    const found = findBotPlayer(room);
    if (!found) return;
    const { id, player } = found;
    const st = player.bot;
    if (!st) return;

    if (room.turnPlayerId !== id) {
      clearBotTimer(st);
      return;
    }

    if (opts.force) {
      clearBotTimer(st);
    }
    if (st.timer) return;

    const safe = opts.safe === true;
    const decision = decide(room, player, safe);
    if (!decision) return;

    if (!safe && st.cfg.afkRate > 0 && decision.action === 'DRAW_CARD' && Math.random() < st.cfg.afkRate) {
      return;
    }

    const introLeft = Math.max(0, room.startedAt + ctx.INTRO_DELAY_MS - Date.now());
    const wanted = introLeft + thinkDelay(decision.action, st.cfg);
    const turnLeft = Math.max(800, (room.turnEndsAt || Date.now() + 10000) - Date.now());
    const delay = Math.max(450, Math.min(wanted, turnLeft - 1500));

    st.timer = setTimeout(() => {
      st.timer = null;
      runStep(room.roomId, id, safe);
    }, delay);
  }

  function runStep(roomId, botId, safe) {
    const room = ctx.rooms.get(roomId);
    if (!room || room.isFinished) return;
    const player = room.players[botId];
    if (!player || room.turnPlayerId !== botId) return;

    if (!player.ws.roomId) {
      player.ws.roomId = roomId;
    }

    const decision = decide(room, player, safe);
    if (!decision) return;

    try {
      ctx.handleGameAction(player.ws, decision);
    } catch (err) {
      console.error(`[🤖 BOT] Hamle hatası (${roomId}): ${err.message}`);
      scheduleStep(room, { safe: true, force: true });
      return;
    }

    // Hala sıra bottaysa ve bir sonraki adım planlanmadıysa garanti planla
    if (!room.isFinished && room.turnPlayerId === botId && player.bot && !player.bot.timer) {
      scheduleStep(room, { safe });
    }

    // Ara sıra emoji gönder (en fazla 3 kez, jeton harcamaz).
    const st = player.bot;
    if (
      st &&
      decision.action === 'PLACE_CARD' &&
      st.emojiSent < 3 &&
      Math.random() < st.cfg.emojiRate
    ) {
      st.emojiSent += 1;
      st.emojiTimer = setTimeout(() => {
        st.emojiTimer = null;
        const live = ctx.rooms.get(roomId);
        if (!live || live.isFinished) return;
        ctx.broadcastRoomState(live, {
          kind: 'PLAYER_EMOJI',
          actorId: botId,
          emoji: pick(ctx.emojis),
        });
      }, rand(700, 1600));
    }
  }

  function handleInvalid(botWs) {
    const room = ctx.rooms.get(botWs.roomId);
    if (!room || room.isFinished) return;
    const found = findBotPlayer(room);
    if (!found) return;
    const st = found.player.bot;
    if (!st) return;
    st.invalid += 1;
    if (st.invalid > 5) return;
    clearBotTimer(st);
    st.timer = setTimeout(() => {
      st.timer = null;
      scheduleStep(room, { safe: true, force: true });
    }, 350);
  }

  // ---- index.js'in çağırdığı kancalar ----

  function onRoomBroadcast(room, eventMeta) {
    if (!room || !room.hasBot) return;
    if (eventMeta && eventMeta.kind === 'PLAYER_EMOJI') return;
    const found = findBotPlayer(room);
    if (found && found.player.bot) {
      found.player.bot.invalid = 0;
    }
    scheduleStep(room);
  }

  function onRoomFinished(room) {
    if (!room || !room.hasBot) return;
    const found = findBotPlayer(room);
    if (!found) return;
    const st = found.player.bot;
    if (st) {
      if (st.timer) clearTimeout(st.timer);
      if (st.emojiTimer) clearTimeout(st.emojiTimer);
      st.timer = null;
      st.emojiTimer = null;
      busyBots.delete(st.uid);
    }
  }

  // -------------------------------------------------------------------------
  // KUYRUK YEDEĞİ: oyuncu rakip bulamazsa bot eşleştir
  // -------------------------------------------------------------------------

  function scheduleFallback(entry) {
    if (!ENABLED) return;
    setTimeout(() => tryStartBotMatch(entry, 0), rand(WAIT_MIN, WAIT_MAX));
  }

  function tryStartBotMatch(entry, attempt) {
    const ws = entry.ws;
    if (!ws || ws.readyState !== ctx.WebSocket.OPEN) return;
    if (!ctx.isQueued(entry)) return;
    const bot = pickBot(entry.profile, entry.uid);
    if (!bot) {
      if (attempt < 5) setTimeout(() => tryStartBotMatch(entry, attempt + 1), 3000);
      return;
    }
    startBotMatch(entry, bot);
  }

  function startBotMatch(entry, bot) {
    const cfg = buildCfg(bot, entry.profile);
    const botWs = makeBotWs(bot);

    ctx.removeFromQueue(entry.ws);
    busyBots.add(bot.uid);

    const botEntry = {
      ws: botWs,
      playerName: bot.username,
      uid: bot.uid,
      isBot: true,
      profile: {
        uid: bot.uid,
        docId: bot.docId,
        username: bot.username,
        avatar: bot.avatar,
        profileFrame: bot.profileFrame,
        coin: bot.coin,
        winStreak: bot.winStreak || 0,
        leagueTier: bot.leagueTier,
        playerSkillRating: bot.playerSkillRating,
      },
    };

    let room;
    try {
      room = ctx.createMatchRoom(entry, botEntry);
    } catch (err) {
      busyBots.delete(bot.uid);
      console.error(`[🤖 BOT] Oda kurulamadı: ${err.message}`);
      return;
    }

    botWs.roomId = room.roomId;
    room.hasBot = true;
    const botPlayer = room.players[botWs.id];
    botPlayer.isBot = true;
    botPlayer.bot = {
      uid: bot.uid,
      cfg,
      timer: null,
      emojiTimer: null,
      invalid: 0,
      emojiSent: 0,
    };

    console.log(
      `[🤖 BOT] ${entry.playerName} ↔ ${bot.username} (${bot.leagueTier}, beceri ${cfg.skill.toFixed(2)}) | Oda: ${room.roomId}`,
    );
    scheduleStep(room, { force: true });
  }

  // -------------------------------------------------------------------------
  // MAÇ SONU: bot profilini güncelle (bots koleksiyonu)
  // -------------------------------------------------------------------------

  async function recordMatchResult(botPlayer, result) {
    const bot = pool.find((b) => b.uid === botPlayer.uid);
    if (!bot) return;

    bot.totalMatches = (bot.totalMatches || 0) + 1;
    if (result === 'WIN') {
      bot.totalWins = (bot.totalWins || 0) + 1;
      bot.winStreak = (bot.winStreak || 0) + 1;
    } else if (result === 'LOSS') {
      bot.totalLosses = (bot.totalLosses || 0) + 1;
      bot.winStreak = 0;
    }
    bot.recentResults = [...(bot.recentResults || []), result].slice(-20);

    try {
      const outcome = ctx.economy.coinsForResult(result, bot.coin);
      const range = LEAGUE_PROFILES[bot.leagueTier].coin;
      bot.coin = clamp(Number(outcome.currentCoins) || bot.coin, range[0], range[1]);
    } catch (_) {
      /* ekonomi hesaplanamazsa altın aynı kalsın */
    }
    const ratingRange = LEAGUE_PROFILES[bot.leagueTier].rating;
    bot.playerSkillRating = clamp(
      bot.playerSkillRating + (result === 'WIN' ? 8 : result === 'LOSS' ? -8 : 0),
      ratingRange[0] - 40,
      ratingRange[1] + 40,
    );

    const db = ctx.getDb();
    if (!db) return;
    try {
      await db.collection('bots').doc(bot.docId).update({
        coin: bot.coin,
        playerSkillRating: bot.playerSkillRating,
        totalMatches: bot.totalMatches,
        totalWins: bot.totalWins || 0,
        totalLosses: bot.totalLosses || 0,
        winStreak: bot.winStreak || 0,
        recentResults: bot.recentResults,
        lastActiveAt: ctx.ServerTimestamp(),
      });
    } catch (err) {
      console.warn(`[🤖 BOT] Profil güncellenemedi (${bot.docId}): ${err.message}`);
    }
  }

  return {
    init,
    scheduleFallback,
    onRoomBroadcast,
    onRoomFinished,
    recordMatchResult,
    getPoolSize: () => pool.length,
    __test: { decide, buildCfg, pickBot, generatePool, startBotMatch },
  };
}

module.exports = { createBotSystem };
