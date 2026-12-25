'use strict';

// ===========================================================================
// GÜNLÜK GÖREVLER
// - Her gün (Türkiye tarihi) sıfırlanır. İlerlemeyi yalnızca sunucu yazar
//   (eşleşme ve bot maçları; arkadaş maçları sayılmaz).
// - Kullanıcı belgesinde: dailyQuests = { date, played, won, jokers, claimed: [] }
// ===========================================================================

const DAILY_QUESTS = Object.freeze([
  Object.freeze({ id: 'play3', stat: 'played', target: 3, gold: 100, diamonds: 0 }),
  Object.freeze({ id: 'win2', stat: 'won', target: 2, gold: 150, diamonds: 0 }),
  Object.freeze({ id: 'joker1', stat: 'jokers', target: 1, gold: 0, diamonds: 1 }),
]);

function count(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

/** Bugünün görev durumu (gün değiştiyse sıfırdan). */
function questState(data = {}, today) {
  const raw = data && typeof data.dailyQuests === 'object' && data.dailyQuests
    ? data.dailyQuests
    : {};
  if (raw.date !== today) {
    return { date: today, played: 0, won: 0, jokers: 0, claimed: [] };
  }
  const known = new Set(DAILY_QUESTS.map((q) => q.id));
  return {
    date: today,
    played: count(raw.played),
    won: count(raw.won),
    jokers: count(raw.jokers),
    claimed: Array.isArray(raw.claimed)
      ? [...new Set(raw.claimed.filter((id) => known.has(id)))]
      : [],
  };
}

/** Maç sonunda eklenecek ilerleme. */
function addProgress(data, today, { played = 0, won = 0, jokers = 0 } = {}) {
  const state = questState(data, today);
  return {
    ...state,
    played: state.played + count(played),
    won: state.won + count(won),
    jokers: state.jokers + count(jokers),
  };
}

function questById(id) {
  return DAILY_QUESTS.find((q) => q.id === id) || null;
}

/** Görev ödülünü alırken yazılacak durum; şart sağlanmadıysa hata fırlatır. */
function planQuestClaim(data, today, questId) {
  const quest = questById(questId);
  if (!quest) throw new Error('QUEST_UNKNOWN');
  const state = questState(data, today);
  if (state.claimed.includes(quest.id)) throw new Error('QUEST_ALREADY_CLAIMED');
  if (state[quest.stat] < quest.target) throw new Error('QUEST_NOT_DONE');
  return {
    quest,
    gold: quest.gold,
    diamonds: quest.diamonds,
    state: { ...state, claimed: [...state.claimed, quest.id] },
  };
}

module.exports = {
  DAILY_QUESTS,
  addProgress,
  planQuestClaim,
  questById,
  questState,
};
