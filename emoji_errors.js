'use strict';

const EXPECTED = new Set([
  'INSUFFICIENT_COINS',
  'PLAYER_PROFILE_NOT_FOUND',
  'INVALID_COIN_BALANCE',
]);

// gRPC: 1 CANCELLED, 4 DEADLINE_EXCEEDED, 7 PERMISSION_DENIED,
// 8 RESOURCE_EXHAUSTED (kota), 10 ABORTED, 13 INTERNAL, 14 UNAVAILABLE,
// 16 UNAUTHENTICATED
const FIRESTORE_CODES = new Set([1, 4, 7, 8, 10, 13, 14, 16]);

/// İstemciye gönderilecek açık hata kodunu belirler.
function emojiErrorCode(error) {
  if (EXPECTED.has(error?.message)) return error.message;
  if (FIRESTORE_CODES.has(error?.code)) return 'ECONOMY_UNAVAILABLE';
  if (Number.isInteger(error?.code)) return `FIRESTORE_${error.code}`;
  if (error instanceof TypeError && /is not a function/.test(error.message)) {
    return 'SERVER_FILES_OUTDATED';
  }
  return 'INTERNAL_ERROR';
}

module.exports = { emojiErrorCode };
