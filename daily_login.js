'use strict';

// ===========================================================================
// 7 GÜNLÜK GİRİŞ ÖDÜLÜ
// - Her gün (Türkiye tarihi) bir kez alınır; tek günler altın (100'den 50'şer
//   artar), çift günler elmas (2'den 2'şer artar), 7. gün sandıktan elmas çıkar.
// - Bir gün kaçırılırsa seri 1. günden başlar; 7. gün alındıktan sonra da
//   ertesi gün yeni tur 1. günden başlar.
// - Kullanıcı belgesinde: loginStreakDay (son alınan gün 1–7),
//   loginStreakDate (son alındığı gün, YYYY-AA-GG).
// ===========================================================================

const DAILY_LOGIN_REWARDS = Object.freeze([
  Object.freeze({ day: 1, gold: 100, diamonds: 0 }),
  Object.freeze({ day: 2, gold: 0, diamonds: 2 }),
  Object.freeze({ day: 3, gold: 150, diamonds: 0 }),
  Object.freeze({ day: 4, gold: 0, diamonds: 4 }),
  Object.freeze({ day: 5, gold: 200, diamonds: 0 }),
  Object.freeze({ day: 6, gold: 0, diamonds: 6 }),
  Object.freeze({ day: 7, gold: 0, diamonds: 8 }),
]);

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function previousDayKey(dayKey) {
  if (!DAY_KEY_RE.test(String(dayKey))) return '';
  const ms = Date.parse(`${dayKey}T00:00:00Z`) - 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Oyuncunun bugünkü durumu.
 * claimedCount: bu turda alınmış gün sayısı (0–7, paneldeki dolu daireler)
 * nextDay: bugün (alınmadıysa) ya da yarın alınacak gün (1–7)
 */
function loginStatus(data = {}, today) {
  const lastDate = typeof data.loginStreakDate === 'string' ? data.loginStreakDate : '';
  const rawDay = Math.floor(Number(data.loginStreakDay) || 0);
  const lastDay = rawDay >= 1 && rawDay <= 7 ? rawDay : 0;

  if (lastDay > 0 && lastDate === today) {
    return {
      claimedToday: true,
      claimedCount: lastDay,
      nextDay: lastDay >= 7 ? 1 : lastDay + 1,
    };
  }
  const continues = lastDay > 0 && lastDay < 7 && lastDate === previousDayKey(today);
  const claimedCount = continues ? lastDay : 0;
  return { claimedToday: false, claimedCount, nextDay: claimedCount + 1 };
}

/**
 * Ödüllü reklam izlenince: altın günleri 2 kat, elmas günleri +1 elmas.
 * 7. gün sandığında reklam yoktur.
 */
function doubledReward(reward) {
  if (reward.day >= 7) return reward;
  return {
    ...reward,
    gold: reward.gold * 2,
    diamonds: reward.diamonds > 0 ? reward.diamonds + 1 : 0,
  };
}

function rewardForDay(day) {
  return DAILY_LOGIN_REWARDS[Math.min(7, Math.max(1, day)) - 1];
}

/** Ödülü alırken yazılacak alanlar; bugün alındıysa hata fırlatır. */
function planClaim(data = {}, today, { doubled = false } = {}) {
  const status = loginStatus(data, today);
  if (status.claimedToday) throw new Error('LOGIN_ALREADY_CLAIMED');
  const day = status.nextDay;
  const base = rewardForDay(day);
  const isDoubled = doubled === true && day < 7;
  const reward = isDoubled ? doubledReward(base) : base;
  return {
    day,
    doubled: isDoubled,
    gold: reward.gold,
    diamonds: reward.diamonds,
    update: { loginStreakDay: day, loginStreakDate: today },
  };
}

module.exports = {
  DAILY_LOGIN_REWARDS,
  doubledReward,
  loginStatus,
  planClaim,
  previousDayKey,
  rewardForDay,
};
