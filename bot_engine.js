'use strict';

const { randomUUID } = require('crypto');

// Gerçekçi Türk & Global oyuncu isim havuzu
const BOT_NAMES = [
  'EmreK', 'Zeynep_34', 'KaanBey', 'Mertcan', 'ElifNur', 'Burak06',
  'Selinay', 'Arda_TR', 'Denizhan', 'EceSu', 'OnurCan', 'Berke99',
  'Melis_', 'YigitHan', 'CerenK', 'Tolga35', 'Aslihan', 'Batuhan',
  'AlexM', 'LunaStar', 'MaxPower', 'Nova77', 'LeoKing', 'Mia_Play',
  'Ruzgar', 'Derin_X', 'Kuzey34', 'IremSu', 'Baris_G', 'ErenPro',
];

// Oyundaki mevcut avatar ve çerçeve ID'leri
const BOT_AVATARS = ['kedi', 'kaplan', 'foxboy', 'default'];
const BOT_FRAMES_BY_LEAGUE = {
  BRONZE: ['default', 'forest'],
  SILVER: ['forest', 'winter', 'candy'],
  GOLD: ['winter', 'king', 'makine'],
  PLATINUM: ['king', 'witch', 'sea'],
  DIAMOND: ['king', 'train', 'witch'],
};

const BOT_DIFFICULTY = {
  BRONZE: {
    thinkMinMs: 1400,
    thinkMaxMs: 2800,
    useSpecialChance: 0.45,
    emojiChance: 0.12,
    optimalFlipChance: 0.40,
  },
  SILVER: {
    thinkMinMs: 1200,
    thinkMaxMs: 2400,
    useSpecialChance: 0.65,
    emojiChance: 0.16,
    optimalFlipChance: 0.60,
  },
  GOLD: {
    thinkMinMs: 1000,
    thinkMaxMs: 2100,
    useSpecialChance: 0.80,
    emojiChance: 0.20,
    optimalFlipChance: 0.78,
  },
  PLATINUM: {
    thinkMinMs: 900,
    thinkMaxMs: 1800,
    useSpecialChance: 0.90,
    emojiChance: 0.22,
    optimalFlipChance: 0.90,
  },
  DIAMOND: {
    thinkMinMs: 800,
    thinkMaxMs: 1500,
    useSpecialChance: 0.96,
    emojiChance: 0.25,
    optimalFlipChance: 0.98,
  },
};

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randomBetween(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

/**
 * Gerçek oyuncunun ligine ve puanına uygun sanal bot profili üretir.
 * Firestore'a yazılmaz, sıralamaya etki etmez.
 */
function createVirtualBot(targetPlayer) {
  const league = targetPlayer?.profile?.leagueTier || 'BRONZE';
  const baseRating = Number(targetPlayer?.profile?.playerSkillRating) || 1000;
  const ratingOffset = randomBetween(-65, 65);
  const botId = `bot_${randomUUID()}`;

  let name = pickRandom(BOT_NAMES);
  if (name.toLowerCase() === String(targetPlayer?.playerName || '').toLowerCase()) {
    name = `${name}_2`;
  }

  const frames = BOT_FRAMES_BY_LEAGUE[league] || BOT_FRAMES_BY_LEAGUE.BRONZE;

  // Sahte WebSocket nesnesi: server.js mesaj gönderdiğinde yakalar, hiç hata vermez
  const virtualWs = {
    id: botId,
    uid: botId,
    playerName: name,
    avatar: pickRandom(BOT_AVATARS),
    roomId: null,
    privateRoomId: null,
    readyState: 1, // WebSocket.OPEN
    isBot: true,
    send() {},
    ping() {},
    terminate() {},
  };

  return {
    ws: virtualWs,
    playerName: name,
    uid: botId,
    isBot: true,
    queuedAt: Date.now(),
    profile: {
      uid: botId,
      docId: null,
      username: name,
      avatar: virtualWs.avatar,
      profileFrame: pickRandom(frames),
      coin: randomBetween(350, 4500),
      diamond: randomBetween(1, 25),
      winStreak: randomBetween(0, 3),
      leagueTier: league,
      playerSkillRating: Math.max(800, baseRating + ratingOffset),
      isBot: true,
    },
  };
}

/**
 * Sıra bottaysa insansı bekleme süresiyle bir sonraki hamleyi planlar.
 */
function scheduleBotTurnIfNeeded(room, actions, extraDelayMs = 0) {
  if (!room || room.isFinished) return;

  const activeId = room.turnPlayerId;
  const botPlayer = room.players[activeId];
  if (!botPlayer || !botPlayer.isBot) return;

  if (botPlayer.botActionTimer) {
    clearTimeout(botPlayer.botActionTimer);
    botPlayer.botActionTimer = null;
  }

  const cfg = BOT_DIFFICULTY[botPlayer.leagueTier] || BOT_DIFFICULTY.BRONZE;
  const delay = extraDelayMs + randomBetween(cfg.thinkMinMs, cfg.thinkMaxMs);

  botPlayer.botActionTimer = setTimeout(() => {
    botPlayer.botActionTimer = null;
    executeBotStep(room, activeId, actions, cfg);
  }, delay);
}

function executeBotStep(room, botId, actions, cfg) {
  if (!room || room.isFinished || room.turnPlayerId !== botId) return;

  const bot = room.players[botId];
  const oppId = Object.keys(room.players).find((id) => id !== botId);
  const opp = room.players[oppId];
  if (!bot || !opp) return;

  // 1) Rakibin açık kartını kapatma hakkı varsa en mantıklı kartı seç
  if ((bot.pendingFlipCount || 0) > 0) {
    const openSlots = opp.slots.filter((s) => s.revealed);
    if (openSlots.length > 0) {
      let chosen = pickRandom(openSlots);
      // Zorluk yüksekse, rakibin henüz kapalı olan en kritik numaralarına göre akıllı seçim yap
      if (Math.random() < cfg.optimalFlipChance) {
        chosen = openSlots[openSlots.length - 1];
      }
      actions.handleGameAction(bot.ws, {
        action: 'FLIP_OPPONENT_SLOT',
        slotIndex: chosen.slotIndex,
      });
      scheduleBotTurnIfNeeded(room, actions, 250);
    }
    return;
  }

  // 2) Elde kart yoksa: önce kaydedilmiş +1/+2 özel kartı kullanmayı değerlendir, yoksa desteden çek
  if (!bot.heldCard) {
    const saved = bot.savedSpecialCards || [];
    const oppOpenCount = opp.slots.filter((s) => s.revealed).length;

    if (saved.length > 0 && oppOpenCount > 0 && Math.random() < cfg.useSpecialChance) {
      actions.handleGameAction(bot.ws, {
        action: 'ACTIVATE_SPECIAL_CARD',
        source: 'SAVED',
        cardIndex: saved.length - 1,
      });
      scheduleBotTurnIfNeeded(room, actions, 300);
      return;
    }

    actions.handleGameAction(bot.ws, { action: 'DRAW_CARD' });
    scheduleBotTurnIfNeeded(room, actions, 250);
    return;
  }

  // 3) Elde +1 veya +2 özel kart varsa
  const held = bot.heldCard;
  if (held.type === 'PLUS_ONE' || held.type === 'PLUS_TWO') {
    const oppOpenCount = opp.slots.filter((s) => s.revealed).length;
    if (oppOpenCount > 0 && Math.random() < cfg.useSpecialChance) {
      actions.handleGameAction(bot.ws, {
        action: 'ACTIVATE_SPECIAL_CARD',
        source: 'HELD',
      });
      scheduleBotTurnIfNeeded(room, actions, 300);
    } else {
      actions.handleGameAction(bot.ws, { action: 'KEEP_SPECIAL_CARD' });
    }
    return;
  }

  // 4) Elde sayı kartı varsa: kendi yuvası kapalıysa yerleştir, değilse ıskartaya at
  if (held.type === 'NUMBER') {
    const val = held.value;
    const targetSlot = val >= 1 && val <= bot.slots.length ? bot.slots[val - 1] : null;
    if (targetSlot && !targetSlot.revealed) {
      actions.handleGameAction(bot.ws, {
        action: 'PLACE_CARD',
        slotIndex: val,
      });
      // Yerleştirince alttan yeni kart çıktı, sıra hala botta -> devam et
      scheduleBotTurnIfNeeded(room, actions, 250);
    } else {
      // Bazen ıskartaya atarken gerçekçi emoji gönder
      if (Math.random() < cfg.emojiChance) {
        const emojis = ['😄', '😮', '😂', '🔥', '👏'];
        actions.broadcastRoomState(room, {
          kind: 'PLAYER_EMOJI',
          actorId: botId,
          emoji: pickRandom(emojis),
        });
      }
      actions.handleGameAction(bot.ws, { action: 'DISCARD_CARD' });
    }
  }
}

module.exports = {
  createVirtualBot,
  scheduleBotTurnIfNeeded,
};
