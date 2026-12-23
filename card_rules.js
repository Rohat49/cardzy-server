'use strict';

// Kart kuralları (v2): JOKER, KARIŞTIR ve ıskartadan kart alma.
// Yalnızca iki oyuncunun da yeni sürümü olduğu odalarda açılır (room.cardsV2).

const SLOT_COUNT = 8;
const JOKER_COUNT = 2;
const SHUFFLE_COUNT = 2;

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

/** v2 destesine eklenen kartlar. */
function extraV2Cards() {
  const cards = [];
  for (let i = 0; i < JOKER_COUNT; i++) {
    cards.push({ type: 'JOKER', value: 0, color: 'WILD' });
  }
  for (let i = 0; i < SHUFFLE_COUNT; i++) {
    cards.push({ type: 'SHUFFLE', value: 0, color: 'WILD' });
  }
  return cards;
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
  if (!player || player.heldCard) return false;
  if (!Array.isArray(discardPile) || discardPile.length === 0) return false;
  const top = discardPile[discardPile.length - 1];
  return Boolean(top && top.type === 'NUMBER' && canPlaceAnywhere(player, top));
}

/**
 * KARIŞTIR: rakibin sakladığı özel kartları desteye karıştırır.
 * Kullanılan kart da desteye döner. Kaç kart gittiğini döndürür.
 */
function applyShuffle(room, opponent, usedCard, shuffleArray) {
  const removed = Array.isArray(opponent.savedSpecialCards)
    ? opponent.savedSpecialCards.splice(0)
    : [];
  room.deck.push(...removed);
  if (usedCard) room.deck.push(usedCard);
  shuffleArray(room.deck);
  return removed.length;
}

module.exports = {
  SLOT_COUNT,
  JOKER_COUNT,
  SHUFFLE_COUNT,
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
