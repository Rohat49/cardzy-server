'use strict';

// Kart kuralları (v2): JOKER, KARIŞTIR, ıskartadan kart alma ve seri sınırı.
// Yalnızca iki oyuncunun da yeni sürümü olduğu odalarda açılır (room.cardsV2).
//
// Rekabet düzeni:
// - Bir turda en fazla 2 kart yerleştirilir (usta oyuncular 3). Sınıra gelince
//   açılan kart oyuncunun bir sonraki turuna saklanır; kimse kaybetmez.
// - Destede 6 joker, 12 adet +1 ve 8 adet +2 var (eskiden 2 / 4 / 4).
// - KARIŞTIR desteden çıkmaz: her oyuncu maça 1 KARIŞTIR hakkıyla başlar.

const SLOT_COUNT = 8;
const JOKER_COUNT = 6;
const SHUFFLE_COUNT = 0; // destede yok; herkes 1 hakla başlar
// Temel destedeki 4 adet +1 ve 4 adet +2'ye eklenir: toplam 12 adet +1, 8 adet +2.
const EXTRA_PLUS_ONE_COLORS = ['RED', 'YELLOW', 'GREEN', 'BLUE', 'RED', 'YELLOW', 'GREEN', 'BLUE'];
const EXTRA_PLUS_TWO_COLORS = ['RED', 'YELLOW', 'GREEN', 'BLUE'];

const CHAIN_LIMIT = 2;
const MASTER_CHAIN_LIMIT = 3;
const MASTER_MIN_MATCHES = 300;
const MASTER_MIN_RATING = 1300;

function isFlipCard(card) {
  return Boolean(card && (card.type === 'PLUS_ONE' || card.type === 'PLUS_TWO'));
}

function isShuffleCard(card) {
  return Boolean(card && card.type === 'SHUFFLE');
}

function isJokerCard(card) {
  return Boolean(card && card.type === 'JOKER');
}

/** Elde saklanabilen / yuvaya konmayan özel kartlar. */
function isSpecialCard(card) {
  return isFlipCard(card) || isShuffleCard(card);
}

/** v2 destesine eklenen kartlar (özel odada kapatılan kartlar eklenmez). */
function extraV2Cards(rules = null) {
  const cards = [];
  for (let i = 0; i < JOKER_COUNT; i++) {
    cards.push({ type: 'JOKER', value: 0, color: 'WILD' });
  }
  for (let i = 0; i < SHUFFLE_COUNT; i++) {
    cards.push({ type: 'SHUFFLE', value: 0, color: 'WILD' });
  }
  if (!rules || rules.plusOneEnabled !== false) {
    for (const color of EXTRA_PLUS_ONE_COLORS) {
      cards.push({ type: 'PLUS_ONE', value: 1, color });
    }
  }
  if (!rules || rules.plusTwoEnabled !== false) {
    for (const color of EXTRA_PLUS_TWO_COLORS) {
      cards.push({ type: 'PLUS_TWO', value: 2, color });
    }
  }
  return cards;
}

/** Her oyuncunun maça başladığı kartlar: 1 KARIŞTIR hakkı. */
function startingSpecials() {
  return [{ type: 'SHUFFLE', value: 0, color: 'WILD' }];
}

/** Usta oyuncu: çok maç oynamış ve yüksek beceri puanlı. */
function isMasterPlayer(player) {
  if (!player) return false;
  const matches = Number(player.totalMatches) || 0;
  const rating = Number(player.playerSkillRating) || 0;
  return matches >= MASTER_MIN_MATCHES && rating >= MASTER_MIN_RATING;
}

/** Bir turda en fazla kaç kart yerleştirilebilir. */
function chainLimitFor(player) {
  return isMasterPlayer(player) ? MASTER_CHAIN_LIMIT : CHAIN_LIMIT;
}

/** Saklama alanı doluysa çıkarılacak kart: en eski +1/+2 (KARIŞTIR korunur). */
function evictionIndex(savedCards) {
  if (!Array.isArray(savedCards)) return -1;
  const idx = savedCards.findIndex((c) => !isShuffleCard(c));
  return idx;
}

function slotAt(player, slotIndex) {
  if (!player || !Array.isArray(player.slots)) return null;
  if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > SLOT_COUNT) return null;
  return player.slots[slotIndex - 1] || null;
}

/** Kart bu yuvaya konabilir mi? Sayı kartı kendi yuvasına (kapalıysa ya da
 *  içinde joker varsa), joker herhangi bir kapalı yuvaya girer. */
function canPlaceAt(player, card, slotIndex) {
  const slot = slotAt(player, slotIndex);
  if (!slot || !card) return false;
  if (isJokerCard(card)) return !slot.revealed;
  if (card.type !== 'NUMBER') return false;
  if (card.value !== slotIndex) return false;
  return !slot.revealed || isJokerCard(slot.card);
}

/** Kartın konabileceği yuvalar (1..8). */
function placeableSlots(player, card) {
  const result = [];
  for (let i = 1; i <= SLOT_COUNT; i++) {
    if (canPlaceAt(player, card, i)) result.push(i);
  }
  return result;
}

function canPlaceAnywhere(player, card) {
  return placeableSlots(player, card).length > 0;
}

/** Iskartanın üstündeki kart oyuncunun işine yarıyor mu? */
function canTakeDiscard(player, discardPile) {
  if (!player || player.heldCard || player.carryCard) return false;
  if (!Array.isArray(discardPile) || discardPile.length === 0) return false;
  const top = discardPile[discardPile.length - 1];
  return Boolean(top && top.type === 'NUMBER' && canPlaceAnywhere(player, top));
}

/**
 * KARIŞTIR: rakibin sakladığı +1/+2 kartlarını desteye karıştırır. Rakibin
 * kendi KARIŞTIR hakkı elinde kalır; kullanılan KARIŞTIR oyundan çıkar.
 * Kaç kart gittiğini döndürür.
 */
function applyShuffle(room, opponent, usedCard, shuffleArray) {
  const saved = Array.isArray(opponent.savedSpecialCards)
    ? opponent.savedSpecialCards
    : [];
  const removed = saved.filter((c) => !isShuffleCard(c));
  opponent.savedSpecialCards = saved.filter((c) => isShuffleCard(c));
  room.deck.push(...removed);
  shuffleArray(room.deck);
  return removed.length;
}

module.exports = {
  SLOT_COUNT,
  JOKER_COUNT,
  SHUFFLE_COUNT,
  CHAIN_LIMIT,
  MASTER_CHAIN_LIMIT,
  startingSpecials,
  isMasterPlayer,
  chainLimitFor,
  evictionIndex,
  isFlipCard,
  isShuffleCard,
  isJokerCard,
  isSpecialCard,
  extraV2Cards,
  canPlaceAt,
  placeableSlots,
  canPlaceAnywhere,
  canTakeDiscard,
  applyShuffle,
};
