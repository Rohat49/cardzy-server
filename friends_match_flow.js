'use strict';

function getNextFriendsLevels(progressByUid, players) {
  if (!Array.isArray(players) || players.length !== 2) return null;

  const levels = {};
  for (const player of players) {
    const progress = progressByUid?.[player.uid];
    const nextLevel = Number(progress?.nextLevel);
    const remainingToday = Number(progress?.remainingToday);
    if (
      !Number.isInteger(nextLevel) ||
      nextLevel < 1 ||
      nextLevel > 10 ||
      !Number.isInteger(remainingToday) ||
      remainingToday <= 0
    ) {
      return null;
    }
    levels[player.uid] = nextLevel;
  }
  return levels;
}

module.exports = { getNextFriendsLevels };
