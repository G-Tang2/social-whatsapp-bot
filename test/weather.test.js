// test/weather.test.js
// Coverage for lib/weather.js: the daily 4pm forecast refresh (a specific
// start-time reading when !time parses to one, otherwise the day's
// min/max range) for each configured group's current list - see index.js
// for the actual daily setTimeout chain that drives
// updateAllGroupsWeather() in real use.
//
// Same scaffolding as test/autoNewlistScheduler.test.js - a fixed pool of
// pre-registered group ids (ALLOWED_GROUPS has to be known before
// store.js/lib/config.js are required), and TIMEZONE fixed to 'UTC'.
// global.fetch is stubbed per test (real Nominatim/Open-Meteo calls would
// make this suite flaky/slow and need network access) - restored after
// every test so other suites requiring this module later aren't affected.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlb-weather-test-'));
const GROUP_IDS = Array.from({ length: 16 }, (_, i) => `weather-test-${i + 1}@g.us`);
process.env.DATA_DIR = tmpDir;
process.env.ALLOWED_GROUPS = GROUP_IDS.join(',');
process.env.TIMEZONE = 'UTC';

const store = require('../store');
const { updateWeatherForGroup, updateAllGroupsWeather, iconForWeatherCode, GEOCODE_FAILURE_RETRY_MS, resetGeocodeCacheForTests } = require('../lib/weather');

// DEFAULT_WEATHER_LOCATION (lib/weather.js's fallback for an
// unresolvable !location) is a single fixed cache key nearly every test
// below ends up touching - reset before each test so one test caching it
// as a failure (or a particular coordinate pair) can't leak into another.
test.beforeEach(() => resetGeocodeCacheForTests());

let groupIdx = 0;
function freshGroupId() {
  const id = GROUP_IDS[groupIdx];
  groupIdx += 1;
  if (!id) throw new Error('ran out of pre-registered test group ids - add more to GROUP_IDS above');
  return id;
}

const realFetch = global.fetch;
let fetchImpl;
function jsonResponse(body, ok = true) {
  return { ok, json: async () => body };
}
// `handler(url)` returns the { ok, json } response for that URL - decide
// which endpoint it is (Nominatim geocoding vs. Open-Meteo forecast) by
// substring, same as a real caller would just read the URL it built itself.
function stubFetch(handler) {
  fetchImpl = handler;
  global.fetch = async (url) => fetchImpl(url);
}
test.afterEach(() => {
  global.fetch = realFetch;
});

test('iconForWeatherCode: maps representative WMO codes to a single emoji, and an undocumented code to null', () => {
  assert.equal(iconForWeatherCode(0), '☀️');
  assert.equal(iconForWeatherCode(2), '⛅');
  assert.equal(iconForWeatherCode(63), '🌧️');
  assert.equal(iconForWeatherCode(75), '❄️');
  assert.equal(iconForWeatherCode(95), '⛈️');
  assert.equal(iconForWeatherCode(12345), null);
});

test('updateWeatherForGroup: no date/location set at all - clears weather without making any network call', async () => {
  const groupId = freshGroupId();
  let called = false;
  stubFetch(() => {
    called = true;
    return jsonResponse({});
  });
  await updateWeatherForGroup(groupId);
  assert.equal(store.getCurrentEvent(groupId).weather, null);
  assert.equal(called, false);
});

test('updateWeatherForGroup: no !time set - falls back to the daily min/max range, both ROUNDED, stamped with this date/location', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'EBC Springvale');

  stubFetch((url) => {
    if (url.includes('nominatim')) {
      return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    }
    return jsonResponse({ daily: { time: ['2026-08-20'], weathercode: [2], temperature_2m_max: [23.6], temperature_2m_min: [18.2] } });
  });

  await updateWeatherForGroup(groupId);
  assert.deepEqual(store.getCurrentEvent(groupId).weather, {
    date: '2026-08-20',
    location: 'EBC Springvale',
    icon: '⛅',
    tempMinC: 18,
    tempMaxC: 24,
  });
});

test('updateWeatherForGroup: a parseable !time start - shows that specific hour\'s reading (ROUNDED) instead of the daily range', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'EBC Springvale');
  store.setTime(groupId, '8PM start');

  stubFetch((url) => {
    if (url.includes('nominatim')) return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    return jsonResponse({
      daily: { time: ['2026-08-20'], weathercode: [3], temperature_2m_max: [23.6], temperature_2m_min: [18.2] },
      hourly: { time: ['2026-08-20T20:00'], weathercode: [63], temperature_2m: [17.6] },
    });
  });

  await updateWeatherForGroup(groupId);
  assert.deepEqual(store.getCurrentEvent(groupId).weather, {
    date: '2026-08-20',
    location: 'EBC Springvale',
    icon: '🌧️',
    tempC: 18,
  });
});

test('updateWeatherForGroup: !time parses but that exact hour isn\'t in the hourly series - falls back to the daily min/max range', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'EBC Springvale');
  store.setTime(groupId, '8PM start');

  stubFetch((url) => {
    if (url.includes('nominatim')) return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    return jsonResponse({
      daily: { time: ['2026-08-20'], weathercode: [1], temperature_2m_max: [25], temperature_2m_min: [15] },
      hourly: { time: ['2026-08-20T09:00'], weathercode: [0], temperature_2m: [10] }, // no 20:00 entry
    });
  });

  await updateWeatherForGroup(groupId);
  assert.deepEqual(store.getCurrentEvent(groupId).weather, {
    date: '2026-08-20',
    location: 'EBC Springvale',
    icon: '🌤️',
    tempMinC: 15,
    tempMaxC: 25,
  });
});

test('updateWeatherForGroup: !time set but not a parseable clock time (e.g. "TBC") - falls back to the daily min/max range', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'EBC Springvale');
  store.setTime(groupId, 'TBC');

  stubFetch((url) => {
    if (url.includes('nominatim')) return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    return jsonResponse({
      daily: { time: ['2026-08-20'], weathercode: [0], temperature_2m_max: [22], temperature_2m_min: [12] },
      hourly: { time: ['2026-08-20T20:00'], weathercode: [63], temperature_2m: [17] },
    });
  });

  await updateWeatherForGroup(groupId);
  assert.deepEqual(store.getCurrentEvent(groupId).weather, {
    date: '2026-08-20',
    location: 'EBC Springvale',
    icon: '☀️',
    tempMinC: 12,
    tempMaxC: 22,
  });
});

test('updateWeatherForGroup: geocoding finds nothing for the location, including the DEFAULT_WEATHER_LOCATION fallback - clears weather rather than guessing', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'somewhere made up');
  store.setWeather(groupId, { date: '2026-08-13', location: 'somewhere made up', icon: '☀️', tempC: 30 }); // a stale reading from a previous cycle

  stubFetch(() => jsonResponse([])); // every geocode call fails, fallback included

  await updateWeatherForGroup(groupId);
  assert.equal(store.getCurrentEvent(groupId).weather, null);
});

// Real request: an abbreviated/locally-known venue name (e.g. "EBC
// Springvale") that Nominatim can't geocode at all shouldn't leave the
// weather line blank - fall back to DEFAULT_WEATHER_LOCATION's
// coordinates instead (see lib/weather.js's own comment on that
// constant for why asking Gemini to guess the real address isn't a safe
// substitute here).
test('updateWeatherForGroup: the location itself can\'t be geocoded, but DEFAULT_WEATHER_LOCATION can - still resolves weather, stamped with the real location text', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'EBC Springvale');

  stubFetch((url) => {
    if (url.includes('nominatim')) {
      if (url.includes(encodeURIComponent('EBC Springvale'))) return jsonResponse([]); // the real location: unresolvable
      return jsonResponse([{ lat: '-37.97', lon: '145.18' }]); // the fallback: resolves fine
    }
    return jsonResponse({ daily: { time: ['2026-08-20'], weathercode: [0], temperature_2m_max: [28], temperature_2m_min: [20] } });
  });

  await updateWeatherForGroup(groupId);
  assert.deepEqual(store.getCurrentEvent(groupId).weather, {
    date: '2026-08-20',
    location: 'EBC Springvale',
    icon: '☀️',
    tempMinC: 20,
    tempMaxC: 28,
  });
});

test('updateWeatherForGroup: the date is past Open-Meteo\'s forecast horizon (no matching entry in daily.time) - clears weather', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-12-25');
  store.setLocation(groupId, 'EBC Springvale');

  stubFetch((url) => {
    if (url.includes('nominatim')) return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    return jsonResponse({ daily: { time: [], weathercode: [], temperature_2m_max: [] } }); // nothing that far out yet
  });

  await updateWeatherForGroup(groupId);
  assert.equal(store.getCurrentEvent(groupId).weather, null);
});

test('updateWeatherForGroup: a network/HTTP failure on either call is treated as "no data", never thrown', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'EBC Springvale');

  stubFetch(() => jsonResponse({}, false)); // !ok on every call
  await assert.doesNotReject(updateWeatherForGroup(groupId));
  assert.equal(store.getCurrentEvent(groupId).weather, null);
});

// Real concern: with !newlist and the on-startup refresh now ALSO calling
// updateWeatherForGroup() (not just the once-a-day 4pm sweep), a single
// transient geocoding failure shouldn't poison every later attempt for a
// perfectly valid location until a restart - see geocodeLocation's own
// doc comment in lib/weather.js.
test('a failed geocode is retried after GEOCODE_FAILURE_RETRY_MS, but NOT before it - unlike a successful one, which is never re-fetched at all', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'retry test location');

  let geocodeCalls = 0;
  stubFetch((url) => {
    if (url.includes('nominatim')) {
      // Only count/fail the PRIMARY location's own geocode calls - the
      // DEFAULT_WEATHER_LOCATION fallback (see lib/weather.js) always
      // succeeds here, so it doesn't interfere with this test's own
      // retry-count assertions below.
      if (url.includes(encodeURIComponent('retry test location'))) {
        geocodeCalls += 1;
        return jsonResponse([]); // always fails
      }
      return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    }
    return jsonResponse({ daily: { time: ['2026-08-20'], weathercode: [0], temperature_2m_max: [20], temperature_2m_min: [10] } });
  });

  await updateWeatherForGroup(groupId);
  assert.equal(geocodeCalls, 1);
  // Still resolved overall, via the DEFAULT_WEATHER_LOCATION fallback -
  // this test only cares that the PRIMARY location's own failure is
  // retried on schedule, not that the whole lookup stays failed.
  assert.equal(store.getCurrentEvent(groupId).weather.location, 'retry test location');

  await updateWeatherForGroup(groupId); // immediately again - should use the cached failure
  assert.equal(geocodeCalls, 1);

  const realDateNow = Date.now;
  Date.now = () => realDateNow() + GEOCODE_FAILURE_RETRY_MS + 1000;
  try {
    await updateWeatherForGroup(groupId);
  } finally {
    Date.now = realDateNow;
  }
  assert.equal(geocodeCalls, 2); // the TTL passed, so it actually retried
});

test('updateAllGroupsWeather: one group throwing is logged and skipped, the rest still update', async () => {
  const groupA = freshGroupId();
  const groupB = freshGroupId();
  store.setDate(groupA, '2026-08-20');
  store.setLocation(groupA, 'throws');
  store.setDate(groupB, '2026-08-20');
  store.setLocation(groupB, 'EBC Springvale');

  stubFetch((url) => {
    if (url.includes('q=throws')) throw new Error('boom');
    if (url.includes('nominatim')) return jsonResponse([{ lat: '-37.95', lon: '145.15' }]);
    return jsonResponse({ daily: { time: ['2026-08-20'], weathercode: [0], temperature_2m_max: [30], temperature_2m_min: [15] } });
  });

  await assert.doesNotReject(updateAllGroupsWeather());
  assert.equal(store.getCurrentEvent(groupB).weather.icon, '☀️');
});
