'use strict';

// ===========================================================================
// 7 GÜNLÜK GİRİŞ ÖDÜLÜ
// - Her gün (Türkiye tarihi) bir kez alınır; tek günler altın (100'den 50'şer
//   artar), çift günler elmas (2'den 2'şer artar), 7. gün sandıktan SÜRPRİZ
//   sayıda elmas çıkar (her seferinde farklı; 7 günü tamamladıkça artar).
// - Bir gün kaçırılırsa seri 1. günden başlar; 7. gün alındıktan sonra da
//   ertesi gün yeni tur 1. günden başlar.
// - Kullanıcı belgesinde: loginStreakDay (son alınan gün 1–7),
//   loginStreakDate (son alındığı gün, YYYY-AA-GG),
//   loginCyclesCompleted (tamamlanan 7 günlük tur sayısı).
// ===========================================================================

const DAILY_LOGIN_REWARDS = Object.freeze([
  Object.freeze({ day: 1, gold: 100, diamonds: 0 }),
  Object.freeze({ day: 2, gold: 0, diamonds: 2 }),
  Object.freeze({ day: 3, gold: 150, diamonds: 0 }),
  Object.freeze({ day: 4, gold: 0, diamonds: 4 }),
  Object.freeze({ day: 5, gold: 200, diamonds: 0 }),
  Object.freeze({ day: 6, gold: 0, diamonds: 6 }),
  // 7. gün: diamonds alt sınırdır, gerçek sayı surpriseDiamonds ile belirlenir.
  Object.freeze({ day: 7, gold: 0, diamonds: 6, surprise: true }),
]);

/**
 * 7. gün sürpriz elmas aralığı: ilk turda 6–12; her tamamlanan turla aralık
 * büyür (en fazla 4 tur sayılır → 10–20).
 */
function surpriseRange(cyclesCompleted = 0) {
  const c = Math.min(4, Math.max(0, Math.floor(Number(cyclesCompleted) || 0)));
  return { min: 6 + c, max: 12 + 2 * c };
}

function surpriseDiamonds(cyclesCompleted = 0, rng = Math.random) {
  const { min, max } = surpriseRange(cyclesCompleted);
  const roll = Math.min(0.999999, Math.max(0, Number(rng()) || 0));
  return min + Math.floor(roll * (max - min + 1));
}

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
function planClaim(data = {}, today, { doubled = false, rng = Math.random } = {}) {
  const status = loginStatus(data, today);
  if (status.claimedToday) throw new Error('LOGIN_ALREADY_CLAIMED');
  const day = status.nextDay;
  const base = rewardForDay(day);
  const isDoubled = doubled === true && day < 7;
  const reward = isDoubled ? doubledReward(base) : base;
  const update = { loginStreakDay: day, loginStreakDate: today };
  let diamonds = reward.diamonds;
  if (day === 7) {
    const cycles = Math.max(0, Math.floor(Number(data.loginCyclesCompleted) || 0));
    diamonds = surpriseDiamonds(cycles, rng);
    update.loginCyclesCompleted = cycles + 1;
  }
  return {
    day,
    doubled: isDoubled,
    surprise: day === 7,
    gold: reward.gold,
    diamonds,
    update,
  };
}

module.exports = {
  DAILY_LOGIN_REWARDS,
  doubledReward,
  loginStatus,
  planClaim,
  previousDayKey,
  rewardForDay,
  surpriseDiamonds,
  surpriseRange,
};
