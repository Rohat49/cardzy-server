'use strict';

const DEFAULT_AD_CONFIG = Object.freeze({
  minimumInterstitialIntervalSeconds: 300,
  maximumInterstitialsPerSession: 2,
  maximumRewardedAdsPerSession: 5,
  recentResultWindow: 20,
  abandonmentCooldownSeconds: 900,
  lowSkillFloor: 800,
  experiencedPlayerMatches: 10,
});

const PLAYER_DEFAULTS = Object.freeze({
  avatar: null,
  totalLosses: 0,
  playerSkillRating: 1000,
  recentResults: [],
  averageMatchDuration: 0,
  totalMatchDuration: 0,
  gamesAbandoned: 0,
  lastMatchDuration: 0,
  lastActiveAt: null,
  currentSessionStartedAt: null,
  totalSessionDuration: 0,
  totalAdImpressions: 0,
  rewardedAdCount: 0,
  interstitialAdCount: 0,
  lastInterstitialAt: null,
  interstitialsThisSession: 0,
  rewardedAdsThisSession: 0,
  lastAdAt: null,
  totalAdRevenue: null,
  adCooldownUntil: null,
  totalSessions: 0,
  totalGamesStarted: 0,
  totalGamesCompleted: 0,
  consecutiveLosses: 0,
  consecutiveWins: 0,
  lastSessionAt: null,
  averageSessionDuration: 0,
  lastOpponentUid: null,
});

function missingProfileFields(profile) {
  const missing = {};
  for (const [key, value] of Object.entries(PLAYER_DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(profile || {}, key)) {
      missing[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return missing;
}

function expectedScore(rating, opponentRating) {
  return 1 / (1 + 10 ** ((opponentRating - rating) / 400));
}

function calculateElo(rating, opponentRating, result, matchesPlayed = 0) {
  const actual = result === 'WIN' ? 1 : result === 'LOSS' ? 0 : 0.5;
  const k = matchesPlayed < 10 ? 40 : 24;
  return Math.max(100, Math.round(rating + k * (actual - expectedScore(rating, opponentRating))));
}

function appendRecentResult(results, result, limit = 20) {
  return [...(Array.isArray(results) ? results : []), result].slice(-limit);
}

function recordMatch(profile, {
  result,
  durationSeconds,
  opponentUid = null,
  opponentRating = 1000,
  abandoned = false,
  maxRecentResults = 20,
}) {
  const normalizedResult = result === 'WIN' ? 'WIN' : result === 'DRAW' ? 'DRAW' : 'LOSS';
  const duration = Math.max(0, Math.floor(durationSeconds || 0));
  const oldMatches = Math.max(0, Number(profile.totalMatches) || 0);
  const oldRating = Math.max(100, Number(profile.playerSkillRating) || 1000);
  const wins = normalizedResult === 'WIN';
  const losses = normalizedResult === 'LOSS';
  const oldWins = Math.max(0, Number(profile.consecutiveWins) || 0);
  const oldLosses = Math.max(0, Number(profile.consecutiveLosses) || 0);
  const totalDuration = Math.max(0, Number(profile.totalMatchDuration) || 0) + duration;
  const totalMatches = oldMatches + 1;

  return {
    totalMatches,
    totalWins: Math.max(0, Number(profile.totalWins) || 0) + (wins ? 1 : 0),
    totalLosses: Math.max(0, Number(profile.totalLosses) || 0) + (losses ? 1 : 0),
    winStreak: wins
      ? Math.max(0, Number(profile.winStreak) || 0) + 1
      : normalizedResult === 'DRAW'
        ? Math.max(0, Number(profile.winStreak) || 0)
        : 0,
    consecutiveWins: wins ? oldWins + 1 : 0,
    consecutiveLosses: losses ? oldLosses + 1 : 0,
    recentResults: appendRecentResult(profile.recentResults, normalizedResult, maxRecentResults),
    averageMatchDuration: Math.round(totalDuration / totalMatches),
    totalMatchDuration: totalDuration,
    lastMatchDuration: duration,
    totalGamesCompleted: Math.max(0, Number(profile.totalGamesCompleted) || 0) + (abandoned ? 0 : 1),
    gamesAbandoned: Math.max(0, Number(profile.gamesAbandoned) || 0) + (abandoned ? 1 : 0),
    playerSkillRating: calculateElo(oldRating, opponentRating, normalizedResult, oldMatches),
    lastOpponentUid: opponentUid,
  };
}

function resultWinRate(profile) {
  const recent = Array.isArray(profile.recentResults)
    ? profile.recentResults.slice(-20)
    : [];
  if (recent.length) {
    const points = recent.reduce((sum, result) => sum + (result === 'WIN' ? 1 : result === 'DRAW' ? 0.5 : 0), 0);
    return points / recent.length;
  }
  const total = Math.max(0, Number(profile.totalMatches) || 0);
  return total ? (Number(profile.totalWins) || 0) / total : 0;
}

function matchmakingTolerance(waitSeconds, config = {}) {
  const initial = config.initialRatingRange ?? 120;
  const perSecond = config.ratingRangePerWaitSecond ?? 8;
  const maximum = config.maximumRatingRange ?? 800;
  return Math.min(maximum, initial + Math.max(0, waitSeconds) * perSecond);
}

function matchCompatibility(a, b, now = Date.now(), config = {}) {
  if (a.uid && b.uid && a.uid === b.uid) return null;
  const aRating = Number(a.profile.playerSkillRating) || 1000;
  const bRating = Number(b.profile.playerSkillRating) || 1000;
  const aWait = Math.max(0, (now - a.queuedAt) / 1000);
  const bWait = Math.max(0, (now - b.queuedAt) / 1000);
  const tolerance = Math.max(
    matchmakingTolerance(aWait, config),
    matchmakingTolerance(bWait, config),
  );
  const ratingGap = Math.abs(aRating - bRating);
  if (ratingGap > tolerance) return null;

  const aMatches = Number(a.profile.totalMatches) || 0;
  const bMatches = Number(b.profile.totalMatches) || 0;
  const noviceMismatch = (aMatches < 10) !== (bMatches < 10);
  const aLeague = Number(a.profile.leagueIndex) || 0;
  const bLeague = Number(b.profile.leagueIndex) || 0;
  const leagueGap = Math.abs(aLeague - bLeague);
  if (noviceMismatch && Math.min(aWait, bWait) < (config.noviceGraceSeconds ?? 180)) return null;
  if (leagueGap >= 3 && Math.min(aWait, bWait) < (config.largeLeagueGapGraceSeconds ?? 300)) return null;
  const performanceGap = Math.abs(resultWinRate(a.profile) - resultWinRate(b.profile));
  const score = ratingGap + leagueGap * 100 + performanceGap * 80 + (noviceMismatch ? 120 : 0);
  return { score: score - Math.min(aWait, bWait) * 0.5, tolerance, ratingGap };
}

function findBestPair(queue, now = Date.now(), config = {}) {
  let best = null;
  for (let i = 0; i < queue.length; i += 1) {
    for (let j = i + 1; j < queue.length; j += 1) {
      const compatibility = matchCompatibility(queue[i], queue[j], now, config);
      if (compatibility && (!best || compatibility.score < best.compatibility.score)) {
        best = { firstIndex: i, secondIndex: j, compatibility };
      }
    }
  }
  return best;
}

function canShowInterstitial(profile, {
  now = Date.now(),
  matchFinished = false,
  config = DEFAULT_AD_CONFIG,
} = {}) {
  if (!matchFinished) return { allowed: false, reason: 'match_not_finished' };
  if ((Number(profile.interstitialsThisSession) || 0) >= config.maximumInterstitialsPerSession) {
    return { allowed: false, reason: 'session_limit' };
  }
  const losses = Number(profile.consecutiveLosses) || 0;
  if (losses >= 3) return { allowed: false, reason: 'recent_losses' };
  const millis = (value) => value instanceof Date
    ? value.getTime()
    : value && typeof value.toMillis === 'function'
      ? value.toMillis()
      : Number(value) || 0;
  const cooldownMs = millis(profile.adCooldownUntil);
  if (cooldownMs > now) return { allowed: false, reason: 'abandonment_cooldown' };
  const lastAd = millis(profile.lastInterstitialAt);
  if (lastAd && now - lastAd < config.minimumInterstitialIntervalSeconds * 1000) {
    return { allowed: false, reason: 'minimum_interval' };
  }
  return { allowed: true, reason: 'eligible' };
}

function recordAdShown(profile, type, shownAt = Date.now(), config = DEFAULT_AD_CONFIG) {
  const isRewarded = type === 'rewarded';
  if (isRewarded && (Number(profile.rewardedAdsThisSession) || 0) >= config.maximumRewardedAdsPerSession) {
    return { allowed: false, reason: 'session_limit', updates: null };
  }
  const updates = {
    totalAdImpressions: (Number(profile.totalAdImpressions) || 0) + 1,
    lastAdAt: new Date(shownAt),
  };
  if (isRewarded) {
    updates.rewardedAdCount = (Number(profile.rewardedAdCount) || 0) + 1;
    updates.rewardedAdsThisSession = (Number(profile.rewardedAdsThisSession) || 0) + 1;
  } else if (type === 'interstitial') {
    updates.interstitialAdCount = (Number(profile.interstitialAdCount) || 0) + 1;
    updates.interstitialsThisSession = (Number(profile.interstitialsThisSession) || 0) + 1;
    updates.lastInterstitialAt = new Date(shownAt);
  } else {
    return { allowed: false, reason: 'unknown_type', updates: null };
  }
  return { allowed: true, reason: 'recorded', updates };
}

function buildAnalytics(profiles, { matchRecords = [], now = Date.now() } = {}) {
  const rows = Array.isArray(profiles) ? profiles : [];
  const matches = Array.isArray(matchRecords) ? matchRecords : [];
  const sum = (field) => rows.reduce((total, row) => total + (Number(row[field]) || 0), 0);
  const totalMatches = sum('totalMatches');
  const totalWins = sum('totalWins');
  const totalAbandoned = sum('gamesAbandoned');
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const asMillis = (value) => value instanceof Date
    ? value.getTime()
    : value && typeof value.toMillis === 'function'
      ? value.toMillis()
      : Date.parse(value) || 0;
  const todaysMatches = matches.filter((match) => asMillis(match.startedAt) >= dayStart.getTime());
  const activeToday = rows.filter((profile) => asMillis(profile.lastActiveAt) >= dayStart.getTime()).length;
  const trustedRevenue = rows.reduce((total, row) => total + (Number(row.totalAdRevenue) || 0), 0);
  return {
    registeredPlayers: rows.length,
    dailyActivePlayers: activeToday,
    totalMatches,
    dailyGamesStarted: todaysMatches.length,
    dailyGamesCompleted: matches.filter((match) => asMillis(match.settledAt) >= dayStart.getTime()).length,
    totalGamesStarted: sum('totalGamesStarted'),
    totalGamesCompleted: sum('totalGamesCompleted'),
    averageMatchDuration: rows.length ? Math.round(sum('totalMatchDuration') / Math.max(1, totalMatches)) : 0,
    averageSessionDuration: rows.length ? Math.round(sum('totalSessionDuration') / Math.max(1, sum('totalSessions'))) : 0,
    averageMatchesPerPlayerToday: activeToday ? todaysMatches.length / activeToday : 0,
    averageWinRate: totalMatches ? totalWins / totalMatches : 0,
    abandonmentRate: totalMatches ? totalAbandoned / totalMatches : 0,
    returningPlayers: rows.filter((profile) => (Number(profile.totalSessions) || 0) > 1).length,
    returnRate: rows.length
      ? rows.filter((profile) => (Number(profile.totalSessions) || 0) > 1).length / rows.length
      : 0,
    totalAdImpressions: sum('totalAdImpressions'),
    averageAdsPerPlayer: rows.length ? sum('totalAdImpressions') / rows.length : 0,
    rewardedAdViews: sum('rewardedAdCount'),
    adRevenue: trustedRevenue || null,
  };
}

module.exports = {
  DEFAULT_AD_CONFIG,
  PLAYER_DEFAULTS,
  missingProfileFields,
  expectedScore,
  calculateElo,
  recordMatch,
  resultWinRate,
  matchmakingTolerance,
  matchCompatibility,
  findBestPair,
  canShowInterstitial,
  recordAdShown,
  buildAnalytics,
};
