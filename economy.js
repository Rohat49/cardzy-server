'use strict';

const MINIMUM_MATCH_BALANCE = 100;
const WIN_REWARD = 180;
const LOSS_PENALTY = 100;
const EMOJI_COST = 10;

function canEnterMatch(balance) {
  return Number.isFinite(Number(balance)) && Number(balance) >= MINIMUM_MATCH_BALANCE;
}

function coinsForResult(result, balance) {
  const current = Math.max(0, Math.trunc(Number(balance) || 0));
  let requestedDelta;
  switch (result) {
    case 'WIN':
      requestedDelta = WIN_REWARD;
      break;
    case 'LOSS':
      requestedDelta = -LOSS_PENALTY;
      break;
    case 'DRAW':
      requestedDelta = 0;
      break;
    default:
      throw new Error('INVALID_MATCH_RESULT');
  }
  const next = Math.max(0, current + requestedDelta);
  const netGoldDelta = next - current;
  return {
    currentCoins: next,
    netGoldDelta,
    goldEarned: Math.max(0, netGoldDelta),
    goldLost: Math.max(0, -netGoldDelta),
  };
}

function coinsAfterEmoji(balance) {
  const numericBalance = Number(balance);
  if (!Number.isFinite(numericBalance)) {
    throw new Error('INVALID_COIN_BALANCE');
  }
  const current = Math.max(0, Math.trunc(numericBalance));
  if (current < EMOJI_COST) throw new Error('INSUFFICIENT_COINS');
  return current - EMOJI_COST;
}

function cachedMatchEconomy(ledger) {
  return ledger && ledger.economyByUid && typeof ledger.economyByUid === 'object'
    ? ledger.economyByUid
    : null;
}

module.exports = {
  MINIMUM_MATCH_BALANCE,
  WIN_REWARD,
  LOSS_PENALTY,
  EMOJI_COST,
  canEnterMatch,
  coinsForResult,
  coinsAfterEmoji,
  cachedMatchEconomy,
};
