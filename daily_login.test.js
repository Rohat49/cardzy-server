'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loginStatus, planClaim, previousDayKey } = require('./daily_login');

test('previousDayKey ay ve yıl geçişleri', () => {
  assert.strictEqual(previousDayKey('2027-01-01'), '2026-12-31');
  assert.strictEqual(previousDayKey('2026-03-01'), '2026-02-28');
  assert.strictEqual(previousDayKey('bozuk'), '');
});

test('yeni oyuncu 1. günden başlar', () => {
  const s = loginStatus({}, '2026-12-24');
  assert.deepStrictEqual(s, { claimedToday: false, claimedCount: 0, nextDay: 1 });
  const p = planClaim({}, '2026-12-24');
  assert.strictEqual(p.day, 1);
  assert.strictEqual(p.gold, 100);
  assert.strictEqual(planClaim({ loginStreakDay: 1, loginStreakDate: '2026-12-23' }, '2026-12-24').diamonds, 2);
});

test('üst üste girişte seri ilerler, 7. gün elmas', () => {
  let data = {};
  const days = ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30'];
  let last;
  for (const d of days) {
    last = planClaim(data, d);
    data = { ...data, ...last.update };
  }
  assert.strictEqual(last.day, 7);
  assert.strictEqual(last.diamonds, 8);
  assert.strictEqual(last.gold, 0);
  // Ertesi gün yeni tur.
  assert.strictEqual(loginStatus(data, '2026-12-31').nextDay, 1);
  assert.strictEqual(loginStatus(data, '2026-12-31').claimedCount, 0);
});

test('aynı gün ikinci kez alınamaz', () => {
  const data = { loginStreakDay: 3, loginStreakDate: '2026-12-24' };
  assert.throws(() => planClaim(data, '2026-12-24'), /LOGIN_ALREADY_CLAIMED/);
  assert.deepStrictEqual(loginStatus(data, '2026-12-24'), {
    claimedToday: true, claimedCount: 3, nextDay: 4,
  });
});

test('bir gün kaçırılırsa seri sıfırlanır', () => {
  const data = { loginStreakDay: 5, loginStreakDate: '2026-12-22' };
  const s = loginStatus(data, '2026-12-24');
  assert.strictEqual(s.claimedCount, 0);
  assert.strictEqual(planClaim(data, '2026-12-24').day, 1);
});

test('reklamla 2 kat: altın 2 kat, elmas +1, 7. gün değişmez', () => {
  const day1 = planClaim({}, '2026-12-24', { doubled: true });
  assert.strictEqual(day1.gold, 200);
  assert.strictEqual(day1.doubled, true);
  const day2 = planClaim({ loginStreakDay: 1, loginStreakDate: '2026-12-23' }, '2026-12-24', { doubled: true });
  assert.strictEqual(day2.diamonds, 3);
  const day7 = planClaim({ loginStreakDay: 6, loginStreakDate: '2026-12-23' }, '2026-12-24', { doubled: true });
  assert.strictEqual(day7.diamonds, 8);
  assert.strictEqual(day7.doubled, false);
});
