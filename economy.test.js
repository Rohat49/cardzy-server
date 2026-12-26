'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const economy = require('./economy');

test('match entry requires at least 100 coins and never charges an entry fee', () => {
  assert.equal(economy.canEnterMatch(99), false);
  assert.equal(economy.canEnterMatch(100), true);
  assert.equal(economy.coinsForResult('DRAW', 100).currentCoins, 100);
});

test('winner receives exactly 180 coins and loser loses exactly 100', () => {
  assert.deepEqual(economy.coinsForResult('WIN', 500), {
    currentCoins: 680,
    netGoldDelta: 180,
    goldEarned: 180,
    goldLost: 0,
  });
  assert.deepEqual(economy.coinsForResult('LOSS', 300), {
    currentCoins: 200,
    netGoldDelta: -100,
    goldEarned: 0,
    goldLost: 100,
  });
});

test('a 100 coin loser reaches zero without going negative', () => {
  assert.deepEqual(economy.coinsForResult('LOSS', 100), {
    currentCoins: 0,
    netGoldDelta: -100,
    goldEarned: 0,
    goldLost: 100,
  });
});

test('sending an emoji deducts exactly 10 coins and allows spending the last 10', () => {
  assert.equal(economy.coinsAfterEmoji(35), 25);
  assert.equal(economy.coinsAfterEmoji(10), 0);
});

test('sending an emoji is rejected when fewer than 10 coins remain', () => {
  assert.throws(() => economy.coinsAfterEmoji(9), {
    message: 'INSUFFICIENT_COINS',
  });
});

test('unknown or cancelled outcomes cannot settle coins', () => {
  assert.throws(() => economy.coinsForResult('CANCELLED', 500), {
    message: 'INVALID_MATCH_RESULT',
  });
});

test('an existing match ledger is returned instead of applying coins again', () => {
  const stored = { alice: { currentCoins: 680, netGoldDelta: 180 } };
  const secondAttempt = economy.cachedMatchEconomy({ economyByUid: stored });
  assert.equal(secondAttempt, stored);
  assert.equal(economy.cachedMatchEconomy({}), null);
});

test('stake tables: gold tables pay their own amounts, legacy keeps +180/-100', () => {
  const economy = require('./economy');
  const c300 = economy.stakeFor('c300');
  const win = economy.settleStake('WIN', { coin: 400, diamond: 3 }, c300);
  assert.equal(win.currentCoins, 750);
  assert.equal(win.currentDiamonds, 3);
  const loss = economy.settleStake('LOSS', { coin: 400, diamond: 3 }, economy.stakeFor('c500'));
  assert.equal(loss.currentCoins, 0);
  assert.equal(economy.settleStake('WIN', { coin: 100 }, economy.stakeFor('c100')).netGoldDelta, 100);
  assert.equal(economy.stakeFor('nope').id, 'legacy');
  assert.equal(economy.settleStake('WIN', { coin: 100 }, economy.stakeFor()).netGoldDelta, 180);
  assert.equal(economy.canEnterStake({ coin: 299 }, c300), false);
  assert.equal(economy.canEnterStake({ coin: 300 }, c300), true);
});

test('diamond table: +10 / -5 diamonds, gold untouched', () => {
  const economy = require('./economy');
  const d5 = economy.stakeFor('d5');
  const win = economy.settleStake('WIN', { coin: 50, diamond: 6 }, d5);
  assert.equal(win.currentDiamonds, 16);
  assert.equal(win.currentCoins, 50);
  assert.equal(win.netGoldDelta, 0);
  const loss = economy.settleStake('LOSS', { coin: 50, diamond: 6 }, d5);
  assert.equal(loss.currentDiamonds, 1);
  assert.equal(loss.diamondsLost, 5);
  assert.equal(economy.canEnterStake({ diamond: 4, coin: 9999 }, d5), false);
  assert.equal(economy.settleStake('DRAW', { coin: 50, diamond: 6 }, d5).diamondDelta, 0);
});
