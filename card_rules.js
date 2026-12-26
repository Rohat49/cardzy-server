'use strict';

// Kart kuralları (v2): JOKER, KARIŞTIR, ıskartadan kart alma ve seri sınırı.
// Yalnızca iki oyuncunun da yeni sürümü olduğu odalarda açılır (room.cardsV2).
//
// Oyun düzeni:
// - Çekilen kart bazen yuvaya oturur, bazen karavana olur (kenara atılır,
//   sıra geçer). Kart yerleşince altındaki kart açılır; o da işe yararsa seri
//   sürer. Üst üste 2 kart sık, 3 kart nadir, 4 kart hiç olmaz.
// - Çekiş tamamen ayarlı değildir: şans esastır, geride kalan ve uzun süredir
//   kart oturtamayan oyuncu biraz desteklenir; maç süre bitmeden sonuçlansın
//   diye zaman ilerledikçe isabet artar.
// - KARIŞTIR: rakibin sakladığı özel kartlar desteye karışır; rakipte özel
//   kart yoksa rakibin açık bir kartı kapanır. Sonra bir kart daha çekilir.
// - Destede 6 joker, 1 KARIŞTIR, 2 adet +1 ve 2 adet +2 var (maç boyunca).
//   Kimse maça elinde özel kartla başlamaz; kullanılan özel kart desteye
//   dönmez.
// - Tempo: bazı turlar "şanslı tur"dur (isabet ve seri ihtimali artar),
//   böylece oyun yer yer hızlanır, yer yer yavaşlar.

const SLOT_COUNT = 8;
const JOKER_COUNT = 6;
const SHUFFLE_COUNT = 1; // maç boyunca yalnızca 1 tane, sadece desteden gelir
// v2 destesinde +1 ve +2 yalnızca buradan gelir (temel destedekiler eklenmez).
const PLUS_ONE_COLORS = ['RED', 'BLUE'];
const PLUS_TWO_COLORS = ['YELLOW', 'GREEN'];
// Şanslı tur ihtimali (o turda isabet ve seri ihtimali artar).
const HOT_TURN_RATE = 0.25;
// KARIŞTIR maçın ilk yarısında, rastgele bir çekişte (4.–10.) bir kez gelir.
const SHUFFLE_MIN_DRAW = 4;
const SHUFFLE_DRAW_SPREAD = 7;

// Güvenlik sınırı: bir turda en fazla 3 kart (normalde seri karavanayla biter).
const CHAIN_LIMIT = 3;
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
    for (const color of PLUS_ONE_COLORS) {
      cards.push({ type: 'PLUS_ONE', value: 1, color });
    }
  }
  if (!rules || rules.plusTwoEnabled !== false) {
    for (const color of PLUS_TWO_COLORS) {
      cards.push({ type: 'PLUS_TWO', value: 2, color });
    }
  }
  return cards;
}

/** Maça elde özel kartla başlanmaz (KARIŞTIR yalnızca desteden gelir). */
function startingSpecials() {
  return [];
}

/**
 * KARIŞTIR'ın çekileceği an geldiyse destedeki yerini döner, yoksa -1.
 * Maç başına yalnızca bir kez döner (room.shuffleDealt).
 */
function shuffleDrawIndex(room, rng = Math.random, eligible = true) {
  if (!room || room.shuffleDealt || !Array.isArray(room.deck)) return -1;
  room.v2Draws = (Number(room.v2Draws) || 0) + 1;
  if (room.shuffleAtDraw == null) {
    room.shuffleAtDraw = SHUFFLE_MIN_DRAW + Math.floor(rng() * SHUFFLE_DRAW_SPREAD);
  }
  if (room.v2Draws < room.shuffleAtDraw) return -1;
  // Zamanı geldi ama bu oyuncunun sırası değil: diğer oyuncunun çekişini bekler.
  if (!eligible) return -1;
  room.shuffleDealt = true;
  return room.deck.findIndex(isShuffleCard);
}

/** Bu tur şanslı tur mu? (oyun ara sıra hızlansın) */
function rollHotTurn(rng = Math.random) {
  return rng() < HOT_TURN_RATE;
}

// ---------------------------------------------------------------------------
// ADALET AYARI (yalnızca online maç; arkadaş maçında kapalı)
// ---------------------------------------------------------------------------
// - Yeni oyuncu ilk 3 online maçını kazanır.
// - Kimse üst üste 4 maç kaybetmez: 3 kayıptan sonraki maç kazanılır.
// - Her kayıpta bir sonraki maçta şans artar (1 kayıp +, 2 kayıp ++).
// - Altını çok daha fazla olan oyuncunun şansı biraz düşer.
// - +1 ve +2 iki oyuncuya eşit dağılır (her birine 1'er tane); tek KARIŞTIR
//   şansı daha az olana (ya da eşitse çekene) gelir.

const NEW_PLAYER_WIN_MATCHES = 3;
const MAX_LOSS_STREAK = 3;
const FLIP_SHARE_PER_PLAYER = 1; // her oyuncuya 1 adet +1 ve 1 adet +2

/** Oyuncunun bu maçtaki şans ihtiyacı (0 = normal, 1 = kazanmalı). */
function fairnessNeed(p) {
  if (!p || p.isBot || (p.ws && p.ws.isBot)) return 0;
  const matches = Math.max(0, Number(p.totalMatches) || 0);
  const losses = Math.max(0, Number(p.consecutiveLosses) || 0);
  if (matches < NEW_PLAYER_WIN_MATCHES || losses >= MAX_LOSS_STREAK) return 1;
  if (losses === 2) return 0.3;
  if (losses === 1) return 0.15;
  return 0;
}

/** Altın farkı: çok zengin olana küçük fren, fakir olana küçük destek. */
function coinEdge(myCoins, oppCoins) {
  const ratio = Math.log2((Math.max(0, Number(myCoins) || 0) + 200) / (Math.max(0, Number(oppCoins) || 0) + 200));
  return -0.04 * Math.max(-1, Math.min(1, ratio / 2));
}

/**
 * Maç başında iki oyuncunun şans ayarını yazar:
 * luckEdge (−1..1), mustWin (kazanmalı), againstMustWin (rakibi kazanmalı).
 */
function assignFairness(a, b) {
  if (!a || !b) return;
  const na = fairnessNeed(a);
  const nb = fairnessNeed(b);
  const ca = Number(a.startingCoins ?? a.coin) || 0;
  const cb = Number(b.startingCoins ?? b.coin) || 0;
  const clamp = (x) => Math.max(-1, Math.min(1, x));
  a.mustWin = na >= 1 && nb < 1;
  b.mustWin = nb >= 1 && na < 1;
  a.againstMustWin = b.mustWin;
  b.againstMustWin = a.mustWin;
  a.luckEdge = clamp(na - nb + coinEdge(ca, cb));
  b.luckEdge = clamp(nb - na + coinEdge(cb, ca));
  a.flipsReceived = {};
  b.flipsReceived = {};
}

/** Bu oyuncu bu özel kartı çekebilir mi? (+1/+2 eşit paylaşım) */
function specialAllowed(player, card) {
  if (!player || !card || !isFlipCard(card)) return true;
  if (player.againstMustWin && (player.isBot || (player.ws && player.ws.isBot))) return false;
  const got = (player.flipsReceived && player.flipsReceived[card.type]) || 0;
  return got < FLIP_SHARE_PER_PLAYER;
}

/**
 * Payını henüz almamış oyuncuya +1/+2 verilir (az karavana çeken oyuncu da
 * özel kart alsın). Rakibin açık kartı yokken verilmez. Destedeki yerini,
 * yoksa -1 döner.
 */
function owedFlipIndex(deck, player, oppOpen, timeProgress = 0, rng = Math.random) {
  if (!Array.isArray(deck) || !player || player.againstMustWin) return -1;
  if (oppOpen < 2) return -1;
  const t = Math.min(1, Math.max(0, timeProgress));
  if (t > 0.7) return -1; // son dakikada kart kapatılıp maç uzamasın
  if (rng() >= 0.08 + t * 0.2) return -1;
  const owed = [];
  for (let i = 0; i < deck.length; i++) {
    if (isFlipCard(deck[i]) && specialAllowed(player, deck[i])) owed.push(i);
  }
  return owed.length ? owed[Math.floor(rng() * owed.length)] : -1;
}

/** Çekilen özel kartı oyuncunun payına yazar. */
function noteDrawn(player, card) {
  if (!player || !card || !isFlipCard(card)) return;
  if (!player.flipsReceived) player.flipsReceived = {};
  player.flipsReceived[card.type] = (player.flipsReceived[card.type] || 0) + 1;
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

// ---------------------------------------------------------------------------
// ÇEKİŞ AYARI (v2)
// ---------------------------------------------------------------------------

/** Kart şu an işe yarar mı? (kapalı yuvasına giden sayı ya da joker) */
function isUsefulCard(player, card) {
  if (!card) return false;
  if (isJokerCard(card)) return (player.slots || []).some((s) => !s.revealed);
  return card.type === 'NUMBER' && canPlaceAnywhere(player, card);
}

/**
 * Desteden çekilen kartın işe yarama ihtimali.
 * timeProgress: maçın geçen kısmı (0–1); openDiff: rakibin açık kartı − benim.
 */
function drawOdds({
  closedCount = 8, openDiff = 0, dryStreak = 0, timeProgress = 0, hot = false,
  edge = 0, mustWin = false, againstMustWin = false,
  natural = 0.5, firstDraw = false,
} = {}) {
  if (closedCount <= 0) return 0;
  // Maçın ilk çekişi her zaman işe yarar (ilk elde karavana yok).
  if (firstDraw) return 1;
  // Yarısı destenin gerçek durumu (doğal şans), yarısı oyun dengesi.
  // Böylece başta kartlar sık oturur, yuvalar doldukça doğal olarak zorlaşır.
  const nat = Math.max(0, Math.min(1, Number(natural) || 0));
  const dry = Math.min(0.45, Math.max(0, dryStreak) * 0.15);
  // Rakibi kazanmalıysa: zaman desteği yok, bitişe yaklaşınca fren.
  if (againstMustWin) {
    if (closedCount <= 2) return 0.05;
    let q = nat * 0.5 + 0.12 + (hot ? 0.1 : 0) + dry * 0.5;
    if (openDiff > 2) q += 0.08; // çok gerideyse oyun tek taraflı olmasın
    if (closedCount <= 4 && openDiff < 0) q -= 0.12;
    return Math.max(0.1, Math.min(0.7, q));
  }
  let p = nat * 0.5 + 0.27;
  // Şans ayarı: kayıp serisinde / yeni oyuncuda artar, zenginde biraz düşer.
  p += Math.max(-0.12, Math.min(0.2, edge * 0.2));
  if (mustWin) p += 0.12;
  if (hot) p += 0.15;
  // Geride kalana biraz destek, öndekine biraz fren (sürekli biri kazanmasın).
  if (openDiff > 0) p += Math.min(0.15, openDiff * 0.05);
  if (openDiff < 0) p -= Math.min(0.09, -openDiff * 0.03);
  // Üst üste karavana çeken oyuncu takip edilir: 3. karavana nadir olur,
  // 4. karavana neredeyse hiç.
  p += dry;
  if (dryStreak >= 3) p = Math.max(p, 0.88);
  // Maç süreden bitmesin: zaman ilerledikçe isabet artar, son dakikada çok artar.
  const t = Math.min(1, Math.max(0, timeProgress));
  if (t > 0.15) p += ((t - 0.15) / 0.85) * 0.65;
  if (t > 0.6) p += 0.2;
  if (t > 0.75) p += 0.2;
  // Son yuvalar doğal olarak zor gelir; oyun orada sürünmesin.
  if (closedCount <= 3) p += 0.08;
  return Math.max(0.15, Math.min(0.95, p));
}

/** Destedeki kartların ne kadarı bu oyuncunun işine yarar (0–1). */
function naturalOdds(deck, player) {
  if (!Array.isArray(deck) || !deck.length) return 0.5;
  let useful = 0;
  for (const c of deck) if (isUsefulCard(player, c)) useful++;
  return useful / deck.length;
}

/**
 * Kart yerleşince altından açılan kartın da işe yarama ihtimali.
 * placed: bu turda yerleşen kart sayısı (1 = ilk kart yeni yerleşti).
 */
function chainOdds(placed, {
  master = false, timeProgress = 0, hot = false,
  edge = 0, againstMustWin = false, closedCount = 8,
} = {}) {
  const late = timeProgress > 0.4 ? (Math.min(1, timeProgress) - 0.4) / 0.6 : 0;
  if (againstMustWin) {
    if (placed >= 2 || closedCount <= 2) return 0;
    return 0.22;
  }
  if (placed <= 1) {
    // 2. kart: sık; şanslı turda ve şans ayarında daha sık.
    const bonus = Math.max(-0.06, Math.min(0.1, edge * 0.1));
    return Math.min(hot ? 0.8 : 0.72, 0.36 + late * 0.4 + (hot ? 0.15 : 0) + bonus);
  }
  if (placed === 2) {
    // 3. kart: nadir; şanslı turda ve son dakikada biraz artar.
    const lastMinute = timeProgress > 0.75 ? (Math.min(1, timeProgress) - 0.75) / 0.25 : 0;
    return Math.min(0.35, (master ? 0.10 : 0.06) + (hot ? 0.03 : 0) + late * 0.05 + lastMinute * 0.2);
  }
  return 0; // 4. kart: hiç
}

/** Karavanada özel kart payı: maçın sonuna doğru azalır (maç uzamasın). */
function missSpecialShare(timeProgress = 0) {
  const t = Math.min(1, Math.max(0, timeProgress));
  // Destede az özel kart var; maça yayılsın diye karavanada payı düşük.
  return t < 0.5 ? 0.22 : Math.max(0.04, 0.22 - (t - 0.5) * 0.5);
}

/**
 * Desteden çekilecek kartın yeri. wantUseful'a uyan kartlar arasından
 * rastgele seçilir; karavanada özel kart (+1/+2/KARIŞTIR) payı sınırlıdır.
 */
function pickDrawIndex(deck, player, wantUseful, rng = Math.random, specialShare = 0.38, allowSpecial = null) {
  const useful = [];
  const missNumbers = [];
  const missSpecials = [];
  for (let i = 0; i < deck.length; i++) {
    const c = deck[i];
    if (!c) continue;
    if (isUsefulCard(player, c)) useful.push(i);
    else if (c.type === 'NUMBER') missNumbers.push(i);
    else if (!isShuffleCard(c) && (!allowSpecial || allowSpecial(c))) {
      missSpecials.push(i); // KARIŞTIR ayrı zamanlanır; +1/+2 eşit paylaşılır
    }
  }
  const any = (list) => list[Math.floor(rng() * list.length)];
  if (wantUseful && useful.length) return any(useful);
  if (!wantUseful) {
    const preferSpecial = rng() < specialShare;
    if (preferSpecial && missSpecials.length) return any(missSpecials);
    if (missNumbers.length) return any(missNumbers);
    if (missSpecials.length) return any(missSpecials);
  }
  // Son çare: sayı kartı (izin verilmeyen özel kart gelmesin).
  for (let i = deck.length - 1; i >= 0; i--) {
    if (deck[i] && deck[i].type === 'NUMBER') return i;
  }
  return deck.length - 1;
}

/**
 * Yuvanın altından açılacak kartı ayarlar: istenen sonuca uymuyorsa desteden
 * uygun bir sayı kartıyla yer değiştirir (yuva kartları her zaman sayıdır).
 * Açılacak kartı döndürür. Yuva önceden açık sayılmalıdır.
 */
function steerRevealed(deck, player, card, wantUseful, rng = Math.random) {
  if (!card || card.type !== 'NUMBER') return card;
  if (isUsefulCard(player, card) === wantUseful) return card;
  const options = [];
  for (let i = 0; i < deck.length; i++) {
    const c = deck[i];
    if (c && c.type === 'NUMBER' && isUsefulCard(player, c) === wantUseful) options.push(i);
  }
  if (!options.length) return card;
  const idx = options[Math.floor(rng() * options.length)];
  const replacement = deck[idx];
  deck[idx] = card;
  return replacement;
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

/**
 * KARIŞTIR yedek etkisi: rakibin elinde özel kart yoksa rakibin açık
 * kartlarından rastgele biri kapanır; kart desteye karışır, yuvaya desteden
 * yeni bir sayı kartı girer. Kapanan yuvanın numarasını, yoksa -1 döner.
 */
function closeRandomOpenSlot(room, opponent, shuffleArray, rng = Math.random) {
  const open = (opponent && Array.isArray(opponent.slots) ? opponent.slots : [])
    .filter((s) => s && s.revealed);
  if (!open.length) return -1;
  const slot = open[Math.floor(rng() * open.length)];
  if (slot.card) {
    room.deck.push(slot.card);
    shuffleArray(room.deck);
    const fresh = room.deck.findIndex((c) => c && c.type === 'NUMBER');
    if (fresh !== -1) [slot.card] = room.deck.splice(fresh, 1);
  }
  slot.revealed = false;
  return slot.slotIndex;
}

module.exports = {
  fairnessNeed,
  assignFairness,
  specialAllowed,
  owedFlipIndex,
  noteDrawn,
  NEW_PLAYER_WIN_MATCHES,
  MAX_LOSS_STREAK,
  closeRandomOpenSlot,
  SLOT_COUNT,
  JOKER_COUNT,
  SHUFFLE_COUNT,
  CHAIN_LIMIT,
  MASTER_CHAIN_LIMIT,
  startingSpecials,
  rollHotTurn,
  shuffleDrawIndex,
  HOT_TURN_RATE,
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
  isUsefulCard,
  drawOdds,
  naturalOdds,
  chainOdds,
  pickDrawIndex,
  missSpecialShare,
  steerRevealed,
};
