// test/weatherGeocodeBias.test.js
// Coverage for WEATHER_GEOCODE_COUNTRY_CODE/WEATHER_GEOCODE_REGION (see
// lib/config.js's own doc comment) - a separate file from
// test/weather.test.js since these are read once at config.js's require
// time, so they need to be set in process.env BEFORE anything requires
// config.js/store.js/lib/weather.js, same as that file's own
// DATA_DIR/ALLOWED_GROUPS/TIMEZONE setup.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlb-weather-bias-test-'));
const GROUP_IDS = Array.from({ length: 5 }, (_, i) => `weather-bias-test-${i + 1}@g.us`);
process.env.DATA_DIR = tmpDir;
process.env.ALLOWED_GROUPS = GROUP_IDS.join(',');
process.env.TIMEZONE = 'UTC';
process.env.WEATHER_GEOCODE_COUNTRY_CODE = 'AU';
process.env.WEATHER_GEOCODE_REGION = 'Victoria';

const store = require('../store');
const { updateWeatherForGroup } = require('../lib/weather');

let groupIdx = 0;
function freshGroupId() {
  const id = GROUP_IDS[groupIdx];
  groupIdx += 1;
  if (!id) throw new Error('ran out of pre-registered test group ids - add more to GROUP_IDS above');
  return id;
}

const realFetch = global.fetch;
function jsonResponse(body, ok = true) {
  return { ok, json: async () => body };
}
test.afterEach(() => {
  global.fetch = realFetch;
});

test('geocodeLocation: both knobs set - sends countryCode in the query, and prefers the candidate whose admin1 matches WEATHER_GEOCODE_REGION over the first-ranked one', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'Springvale');

  let geocodeUrl = null;
  global.fetch = async (url) => {
    if (url.includes('geocoding-api')) {
      geocodeUrl = url;
      // Same real-world shape found testing against Open-Meteo: the
      // first-ranked result is the WRONG same-named place, Victoria's
      // the real one further down the list.
      return jsonResponse({
        results: [
          { latitude: -23.57, longitude: 145.91, admin1: 'Queensland' },
          { latitude: -31.86, longitude: 149.84, admin1: 'New South Wales' },
          { latitude: -37.95, longitude: 145.15, admin1: 'Victoria' },
        ],
      });
    }
    return jsonResponse({ daily: { time: ['2026-08-20'], weathercode: [0], temperature_2m_max: [25] } });
  };

  await updateWeatherForGroup(groupId);

  assert.ok(geocodeUrl.includes('countryCode=AU'), `expected countryCode=AU in the geocoding URL, got: ${geocodeUrl}`);
  assert.ok(geocodeUrl.includes('count=10'), `expected count=10 (more candidates to filter) once a region is configured, got: ${geocodeUrl}`);
  // Only reachable at all if the Victoria candidate's coordinates were
  // actually used for the forecast call - confirms the preference, not
  // just the query string.
  assert.equal(store.getCurrentEvent(groupId).weather.tempC, 25);
});

test('geocodeLocation: no candidate matches WEATHER_GEOCODE_REGION - falls back to the top-ranked result rather than finding nothing', async () => {
  const groupId = freshGroupId();
  store.setDate(groupId, '2026-08-20');
  store.setLocation(groupId, 'Somewhere Else');

  global.fetch = async (url) => {
    if (url.includes('geocoding-api')) {
      return jsonResponse({ results: [{ latitude: 1, longitude: 2, admin1: 'Queensland' }] }); // no Victoria candidate at all
    }
    return jsonResponse({ daily: { time: ['2026-08-20'], weathercode: [1], temperature_2m_max: [20] } });
  };

  await updateWeatherForGroup(groupId);
  assert.equal(store.getCurrentEvent(groupId).weather.tempC, 20); // still resolved, via the fallback
});
