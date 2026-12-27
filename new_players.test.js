'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildReport, dayRange, turkeyDayKey, createNewPlayersReporter } = require('./new_players');

test('Türkiye günü: 21:30 UTC ertesi güne sayılır', () => {
  assert.strictEqual(turkeyDayKey(Date.parse('2026-12-26T21:30:00Z')), '2026-12-27');
  const { start, end } = dayRange('2026-12-27');
  assert.strictEqual(new Date(start).toISOString(), '2026-12-26T21:00:00.000Z');
  assert.strictEqual(end - start, 86400000);
});

test('rapor sayıları, platform ve ülke dağılımı', () => {
  const base = Date.parse('2026-12-26T21:00:00Z');
  const r = buildReport('2026-12-27', [
    { uid: 'b', username: 'Ali', country: 'TR', createdAtMs: base + 5 * 3600e3, totalMatches: 2 },
    { uid: 'a', username: 'Eva', country: null, createdAtMs: base + 3600e3, totalMatches: 0 },
  ], new Map([['b', { platform: 'ios', lang: 'tr' }]]));
  assert.strictEqual(r.yeniOyuncu, 2);
  assert.strictEqual(r.macOynayan, 1);
  assert.deepStrictEqual(r.platformlar, { ios: 1, bilinmiyor: 1 });
  assert.deepStrictEqual(r.ulkeler, { TR: 1, bilinmiyor: 1 });
  assert.deepStrictEqual(r.oyuncular.map((p) => p.saat), ['01:00', '05:00']);
  assert.strictEqual(r.oyuncular[1].platform, 'ios');
});

test('collect: sahte veritabanına dailyStats yazar', async () => {
  const written = {};
  const created = new Date('2026-12-27T08:00:00Z');
  const db = {
    collection(name) {
      const q = {
        where() { return q; },
        select() { return q; },
        async get() {
          return { docs: [{ id: 'Ali', data: () => ({ uid: 'u1', username: 'Ali', createdAt: { toMillis: () => created.getTime() }, totalMatches: 1 }) }] };
        },
        doc(id) {
          return { id, async set(v) { written[`${name}/${id}`] = v; } };
        },
      };
      return q;
    },
    async getAll(...refs) {
      return refs.map((r) => ({ id: r.id, exists: true, data: () => ({ platform: 'android' }) }));
    },
  };
  const rep = createNewPlayersReporter({ getDb: () => db, log: { log() {}, warn() {} } });
  await rep.collect('2026-12-27');
  const doc = written['dailyStats/2026-12-27'];
  assert.strictEqual(doc.yeniOyuncu, 1);
  assert.strictEqual(doc.oyuncular[0].platform, 'android');
  assert.strictEqual(doc.oyuncular[0].saat, '11:00');
});
