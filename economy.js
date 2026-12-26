'use strict';

const MINIMUM_MATCH_BALANCE = 100;
const WIN_REWARD = 180;
const LOSS_PENALTY = 100;
const EMOJI_COST = 10;

function canEnterMatch(balance) {
  return Number.isFinite(Number(balance)) && Number(balance) >= MINIMUM_MATCH_BALANCE;
}

// Klasik mod masaları. Eski uygulama masa göndermez: 'legacy' (+180 / −100).
const LEGACY_STAKE = Object.freeze({
  id: 'legacy', currency: 'coin', win: WIN_REWARD, loss: LOSS_PENALTY, minBalance: MINIMUM_MATCH_BALANCE,
});
const STAKES = Object.freeze({
  c100: Object.freeze({ id: 'c100', currency: 'coin', win: 180, loss: 100, minBalance: 100 }),
  c300: Object.freeze({ id: 'c300', currency: 'coin', win: 350, loss: 300, minBalance: 300 }),
  c500: Object.freeze({ id: 'c500', currency: 'coin', win: 550, loss: 500, minBalance: 500 }),
  d5: Object.freeze({ id: 'd5', currency: 'diamond', win: 10, loss: 5, minBalance: 5 }),
  d10: Object.freeze({ id: 'd10', currency: 'diamond', win: 20, loss: 10, minBalance: 10 }),
});

function stakeFor(id) {
  return (typeof id === 'string' && STAKES[id]) || LEGACY_STAKE;
}

/** Oyuncunun bu masaya girecek kadar altını / elması var mı? */
function canEnterStake(profile, stake) {
  const s = stake || LEGACY_STAKE;
  const balance = s.currency === 'diamond' ? profile?.diamond : profile?.coin;
  return Number.isFinite(Number(balance)) && Number(balance) >= s.minBalance;
}

function deltaFor(result, win, loss) {
  switch (result) {
    case 'WIN': return win;
    case 'LOSS': return -loss;
    case 'DRAW': return 0;
    default: throw new Error('INVALID_MATCH_RESULT');
  }
}

/**
 * Masaya göre maç sonucu: altın masasında altın, elmas masasında elmas değişir.
 */
function settleStake(result, balances, stake) {
  const s = stake || LEGACY_STAKE;
  const coins = Math.max(0, Math.trunc(Number(balances?.coin) || 0));
  const diamonds = Math.max(0, Math.trunc(Number(balances?.diamond) || 0));
  const isDiamond = s.currency === 'diamond';
  const coinOutcome = isDiamond
    ? { currentCoins: coins, netGoldDelta: 0, goldEarned: 0, goldLost: 0 }
    : coinsForResult(result, coins, s);
  const nextDiamonds = isDiamond ? Math.max(0, diamonds + deltaFor(result, s.win, s.loss)) : diamonds;
  const diamondDelta = nextDiamonds - diamonds;
  return {
    ...coinOutcome,
    stakeId: s.id,
    stakeCurrency: s.currency,
    currentDiamonds: nextDiamonds,
    diamondDelta,
    diamondsEarned: Math.max(0, diamondDelta),
    diamondsLost: Math.max(0, -diamondDelta),
  };
}

function coinsForResult(result, balance, stake = LEGACY_STAKE) {
  const current = Math.max(0, Math.trunc(Number(balance) || 0));
  let requestedDelta;
  switch (result) {
    case 'WIN':
      requestedDelta = stake.win;
      break;
    case 'LOSS':
      requestedDelta = -stake.loss;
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
  LEGACY_STAKE,
  STAKES,
  stakeFor,
  canEnterStake,
  settleStake,
  coinsAfterEmoji,
  cachedMatchEconomy,
};
