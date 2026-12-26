'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('./card_rules');

function player(openSlots = [], extra = {}) {
  const slots = [];
  for (let i = 1; i <= 8; i++) {
    const open = openSlots.includes(i);
    slots.push({
      slotIndex: i,
      revealed: open,
      card: { type: 'NUMBER', value: i, color: 'RED' },
    });
  }
  return { slots, heldCard: null, savedSpecialCards: [], ...extra };
}

const num = (value) => ({ type: 'NUMBER', value, color: 'BLUE' });
const JOKER = { type: 'JOKER', value: 0, color: 'WILD' };
const SHUFFLE = { type: 'SHUFFLE', value: 0, color: 'WILD' };

test('joker any closed slot, never an open one', () => {
  const p = player([1, 2, 3]);
  assert.deepEqual(rules.placeableSlots(p, JOKER), [4, 5, 6, 7, 8]);
  assert.equal(rules.canPlaceAt(p, JOKER, 2), false);
  assert.equal(rules.canPlaceAt(p, JOKER, 9), false);
});

test('number fits only its own slot, also when a joker sits there', () => {
  const p = player([3]);
  assert.equal(rules.canPlaceAt(p, num(3), 3), false);
  assert.equal(rules.canPlaceAt(p, num(4), 4), true);
  assert.equal(rules.canPlaceAt(p, num(4), 5), false);
  assert.equal(rules.canPlaceAnywhere(p, num(0)), false);
  assert.equal(rules.canPlaceAnywhere(p, num(9)), false);
  p.slots[2].card = JOKER;
  assert.equal(rules.canPlaceAt(p, num(3), 3), true, 'joker swap');
});

test('specials: flip and shuffle are keepable, joker is placed', () => {
  assert.equal(rules.isSpecialCard({ type: 'PLUS_ONE' }), true);
  assert.equal(rules.isSpecialCard({ type: 'PLUS_TWO' }), true);
  assert.equal(rules.isSpecialCard(SHUFFLE), true);
  assert.equal(rules.isSpecialCard(JOKER), false);
  assert.equal(rules.isSpecialCard(num(4)), false);
  assert.equal(rules.isSpecialCard(null), false);
});

test('take discard only when the top card fits and hand is empty', () => {
  const p = player([2]);
  assert.equal(rules.canTakeDiscard(p, []), false);
  assert.equal(rules.canTakeDiscard(p, [num(2)]), false);
  assert.equal(rules.canTakeDiscard(p, [num(2), num(5)]), true);
  assert.equal(rules.canTakeDiscard(p, [num(5), num(2)]), false, 'only top');
  assert.equal(rules.canTakeDiscard(p, [num(9)]), false);
  p.heldCard = num(1);
  assert.equal(rules.canTakeDiscard(p, [num(5)]), false);
});

test('shuffle sends opponent +1/+2 to deck, keeps their own shuffle, removes used one', () => {
  const room = { deck: [num(1)] };
  const opp = { savedSpecialCards: [{ type: 'PLUS_ONE' }, SHUFFLE, { type: 'PLUS_TWO' }] };
  const n = rules.applyShuffle(room, opp, SHUFFLE, (a) => a);
  assert.equal(n, 2);
  assert.deepEqual(opp.savedSpecialCards, [SHUFFLE]);
  assert.equal(room.deck.length, 3);
  const none = rules.applyShuffle(room, { savedSpecialCards: [] }, SHUFFLE, (a) => a);
  assert.equal(none, 0);
});

test('v2 extra cards: 6 joker, 1 shuffle, 2 PLUS_ONE, 2 PLUS_TWO', () => {
  const extra = rules.extraV2Cards();
  assert.equal(extra.filter((c) => c.type === 'JOKER').length, 6);
  assert.equal(extra.filter((c) => c.type === 'SHUFFLE').length, 1);
  assert.equal(extra.filter((c) => c.type === 'PLUS_ONE').length, 2);
  assert.equal(extra.filter((c) => c.type === 'PLUS_TWO').length, 2);
  const noPlus = rules.extraV2Cards({ plusOneEnabled: false, plusTwoEnabled: false });
  assert.equal(noPlus.filter((c) => c.type !== 'JOKER' && c.type !== 'SHUFFLE').length, 0);
  assert.deepEqual(rules.startingSpecials(), []);
});

test('chain safety cap is 3 for everyone; chain odds: 2nd often, 3rd rare, 4th never', () => {
  assert.equal(rules.chainLimitFor({ totalMatches: 10, playerSkillRating: 1600 }), 3);
  assert.equal(rules.chainLimitFor({ totalMatches: 500, playerSkillRating: 1400 }), 3);
  assert.ok(rules.chainOdds(1) >= 0.33 && rules.chainOdds(1) <= 0.45);
  assert.ok(rules.chainOdds(1, { hot: true }) > rules.chainOdds(1));
  assert.ok(rules.chainOdds(2, { hot: true }) <= 0.15);
  assert.equal(rules.chainOdds(3, { hot: true, timeProgress: 1 }), 0);
  assert.ok(rules.chainOdds(2) <= 0.08);
  assert.ok(rules.chainOdds(2, { master: true }) > rules.chainOdds(2));
  assert.ok(rules.chainOdds(2, { timeProgress: 1 }) <= 0.35);
  assert.equal(rules.chainOdds(3), 0);
  assert.equal(rules.chainOdds(3, { timeProgress: 1 }), 0);
});

test('draw odds: luck-based, helps the trailing / dry player, rises with time', () => {
  const base = rules.drawOdds({ closedCount: 8 });
  assert.ok(base > 0.45 && base < 0.6);
  assert.ok(rules.drawOdds({ closedCount: 8, hot: true }) > base + 0.1);
  assert.ok(rules.drawOdds({ closedCount: 8, openDiff: 3 }) > base);
  assert.ok(rules.drawOdds({ closedCount: 8, openDiff: -3 }) < base);
  assert.ok(rules.drawOdds({ closedCount: 8, dryStreak: 2 }) > base);
  assert.ok(rules.drawOdds({ closedCount: 4, timeProgress: 0.9 }) > 0.85);
  assert.equal(rules.drawOdds({ closedCount: 0 }), 0);
});

test('pickDrawIndex honours useful / miss; steerRevealed swaps with the deck', () => {
  const p = player([1, 2, 3, 4, 5, 6, 7]); // yalnızca 8. yuva kapalı
  const deck = [num(8), num(9), num(0), { type: 'PLUS_ONE' }, JOKER];
  for (let i = 0; i < 20; i++) {
    const u = deck[rules.pickDrawIndex(deck, p, true)];
    assert.ok(rules.isUsefulCard(p, u));
    const m = deck[rules.pickDrawIndex(deck, p, false)];
    assert.ok(!rules.isUsefulCard(p, m));
  }
  const d2 = [num(9), num(8)];
  const out = rules.steerRevealed(d2, p, num(0), true, () => 0.99);
  assert.equal(out.value, 8);
  assert.ok(d2.some((c) => c.value === 0)); // değişen kart desteye döndü
  const d3 = [num(8), num(9)];
  const miss = rules.steerRevealed(d3, p, num(8), false, () => 0);
  assert.ok(!rules.isUsefulCard(p, miss));
  assert.equal(d3.filter((c) => c.value === 8).length, 2);
});

test('shuffle comes from the deck exactly once, early in the match', () => {
  const room = { deck: [num(1), SHUFFLE, num(2)] };
  let got = 0;
  for (let i = 0; i < 30; i++) {
    const idx = rules.shuffleDrawIndex(room, () => 0.5);
    if (idx >= 0) { got++; assert.equal(room.deck[idx].type, 'SHUFFLE'); assert.ok(i + 1 >= 4 && i + 1 <= 10); }
  }
  assert.equal(got, 1);
  const p = player([1, 2, 3]);
  for (let i = 0; i < 20; i++) {
    const m = [num(9), SHUFFLE, { type: 'PLUS_ONE' }][rules.pickDrawIndex([num(9), SHUFFLE, { type: 'PLUS_ONE' }], p, false, Math.random, 1)];
    assert.notEqual(m.type, 'SHUFFLE');
  }
});

test('shuffle fallback closes one open opponent card and refills it from the deck', () => {
  const room = { deck: [num(5), num(6)] };
  const opp = { slots: [{ slotIndex: 1, revealed: false, card: num(1) }, { slotIndex: 2, revealed: true, card: num(2) }] };
  const idx = rules.closeRandomOpenSlot(room, opp, (a) => a, () => 0);
  assert.equal(idx, 2);
  assert.equal(opp.slots[1].revealed, false);
  assert.equal(room.deck.length, 2);
  assert.ok(room.deck.some((c) => c.value === 2));
  assert.equal(rules.closeRandomOpenSlot(room, opp, (a) => a), -1);
});

test('fairness: new players and 3-loss streaks must win; losses raise luck', () => {
  const vet = { totalMatches: 50, consecutiveLosses: 0, startingCoins: 500 };
  const fresh = { totalMatches: 1, consecutiveLosses: 0, startingCoins: 500 };
  rules.assignFairness(fresh, vet);
  assert.equal(fresh.mustWin, true);
  assert.equal(vet.againstMustWin, true);
  assert.ok(fresh.luckEdge > 0.9 && vet.luckEdge < -0.9);
  const l3 = { totalMatches: 40, consecutiveLosses: 3 };
  const v2 = { totalMatches: 40, consecutiveLosses: 0 };
  rules.assignFairness(l3, v2);
  assert.equal(l3.mustWin, true);
  const bot = { totalMatches: 0, ws: { isBot: true } };
  assert.equal(rules.fairnessNeed(bot), 0);
  assert.ok(rules.fairnessNeed({ totalMatches: 40, consecutiveLosses: 2 }) > rules.fairnessNeed({ totalMatches: 40, consecutiveLosses: 1 }));
  const a = { totalMatches: 10, consecutiveLosses: 1 }, b = { totalMatches: 10, consecutiveLosses: 1 };
  rules.assignFairness(a, b);
  assert.equal(a.mustWin, false);
  assert.ok(Math.abs(a.luckEdge) < 0.01);
  const rich = { totalMatches: 10, startingCoins: 20000 }, poor = { totalMatches: 10, startingCoins: 300 };
  rules.assignFairness(rich, poor);
  assert.ok(rich.luckEdge < 0 && poor.luckEdge > 0);
  assert.ok(rules.drawOdds({ edge: 0.3 }) > rules.drawOdds({}));
  assert.ok(rules.drawOdds({ closedCount: 2, againstMustWin: true }) < 0.1);
  assert.equal(rules.chainOdds(1, { againstMustWin: true, closedCount: 2 }), 0);
});

test('fairness: +1 and +2 are shared one each per player', () => {
  const p = { flipsReceived: {} };
  const plus1 = { type: 'PLUS_ONE' };
  assert.equal(rules.specialAllowed(p, plus1), true);
  rules.noteDrawn(p, plus1);
  assert.equal(rules.specialAllowed(p, plus1), false);
  assert.equal(rules.specialAllowed(p, { type: 'PLUS_TWO' }), true);
  const deck = [num(1), plus1, { type: 'PLUS_TWO' }];
  const idx = rules.owedFlipIndex(deck, p, 3, 0.5, () => 0);
  assert.equal(rules.owedFlipIndex(deck, p, 3, 0.9, () => 0), -1);
  assert.equal(deck[idx].type, 'PLUS_TWO');
  assert.equal(rules.owedFlipIndex(deck, p, 0, 1, () => 0), -1);
  const botAgainst = { ws: { isBot: true }, againstMustWin: true, flipsReceived: {} };
  assert.equal(rules.specialAllowed(botAgainst, plus1), false);
});

test('natural odds: first draw always fits, deck state drives luck, long dry spells are rare', () => {
  assert.equal(rules.drawOdds({ firstDraw: true }), 1);
  assert.ok(rules.drawOdds({ natural: 0.75 }) > rules.drawOdds({ natural: 0.2 }));
  assert.ok(rules.drawOdds({ natural: 0.75 }) > 0.6);
  assert.ok(rules.drawOdds({ natural: 0.1, dryStreak: 3 }) >= 0.88);
  const p = player([1, 2, 3, 4, 5, 6, 7]);
  const deck = [num(8), num(9), num(1), JOKER];
  assert.equal(rules.naturalOdds(deck, p), 0.5);
  assert.equal(rules.naturalOdds([], p), 0.5);
});

test('hot turns are occasional', () => {
  assert.equal(rules.rollHotTurn(() => 0.1), true);
  assert.equal(rules.rollHotTurn(() => 0.9), false);
  assert.ok(rules.HOT_TURN_RATE > 0.1 && rules.HOT_TURN_RATE < 0.4);
});

test('eviction keeps shuffle; carry card blocks taking discard', () => {
  assert.equal(rules.evictionIndex([SHUFFLE, { type: 'PLUS_ONE' }]), 1);
  assert.equal(rules.evictionIndex([SHUFFLE]), -1);
  const p = player([1]);
  p.carryCard = num(4);
  assert.equal(rules.canTakeDiscard(p, [num(2)]), false);
});
