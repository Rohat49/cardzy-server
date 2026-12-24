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

test('v2 extra cards: 6 joker, +8 PLUS_ONE, +4 PLUS_TWO, no shuffle in deck', () => {
  const extra = rules.extraV2Cards();
  assert.equal(extra.filter((c) => c.type === 'JOKER').length, 6);
  assert.equal(extra.filter((c) => c.type === 'SHUFFLE').length, 0);
  assert.equal(extra.filter((c) => c.type === 'PLUS_ONE').length, 8);
  assert.equal(extra.filter((c) => c.type === 'PLUS_TWO').length, 4);
  const noPlus = rules.extraV2Cards({ plusOneEnabled: false, plusTwoEnabled: false });
  assert.equal(noPlus.filter((c) => c.type !== 'JOKER').length, 0);
  assert.deepEqual(rules.startingSpecials().map((c) => c.type), ['SHUFFLE']);
});

test('chain limit: 2 normally, 3 for masters', () => {
  assert.equal(rules.chainLimitFor({ totalMatches: 10, playerSkillRating: 1600 }), 2);
  assert.equal(rules.chainLimitFor({ totalMatches: 500, playerSkillRating: 1100 }), 2);
  assert.equal(rules.chainLimitFor({ totalMatches: 500, playerSkillRating: 1400 }), 3);
});

test('eviction keeps shuffle; carry card blocks taking discard', () => {
  assert.equal(rules.evictionIndex([SHUFFLE, { type: 'PLUS_ONE' }]), 1);
  assert.equal(rules.evictionIndex([SHUFFLE]), -1);
  const p = player([1]);
  p.carryCard = num(4);
  assert.equal(rules.canTakeDiscard(p, [num(2)]), false);
});
