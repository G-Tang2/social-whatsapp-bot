// lib/weather.js
// Daily background refresh of a one-line weather forecast (icon +
// temperature only) for each configured group's CURRENT list, shown in
// the posted list's header (see lib/helpers.js's formatEventHeader()) -
// e.g. "⛅ 24°C" right under the date/location/time lines.
//
// Deliberately NOT its own message: this only ever writes to store.js
// (setWeather() below) - the forecast just shows up in the next time the
// list happens to get posted/reposted for some other reason (!list, a
// fresh !newlist, an admin change, ...), never a dedicated "today's
// weather is..." broadcast. See index.js for the daily setTimeout chain
// that drives updateAllGroupsWeather() - same "fixed wall-clock time,
// reschedules itself" pattern as lib/inactivityCheck.js's daily sweep,
// except this one needs no WhatsApp socket at all (no message is ever
// sent from here), so there's no `currentSock` gating to worry about.
//
// Uses Open-Meteo (https://open-meteo.com) for both geocoding the
// group's freeform !location text into coordinates and the forecast
// itself - free, no API key required, so this works out of the box with
// no .env setup. A location that can't be geocoded, or a date too far
// out for Open-Meteo's forecast horizon (currently up to 16 days ahead)
// to have an entry for yet, both mean no data is available - the field
// is cleared (clearWeather()) rather than guessed at, and
// formatEventHeader() simply omits the line, same as it already omits
// !location/!time when those are unset.

const { ALLOWED_GROUPS, TIMEZONE, WEATHER_GEOCODE_COUNTRY_CODE, WEATHER_GEOCODE_REGION } = require('./config');
const { getCurrentEvent, setWeather, clearWeather } = require('../store');

// Local hour (in the configured TIMEZONE) the daily refresh runs at -
// 4pm, per the actual feature request this implements.
const WEATHER_UPDATE_HOUR = 16;

// How long to wait on either Open-Meteo call before giving up on this
// group for today - same "never let one slow/hanging network call stall
// an unattended background job forever" reasoning as RESYNC_FETCH_
// TIMEOUT_SECONDS (lib/config.js), just not worth its own env var here.
const FETCH_TIMEOUT_MS = 10 * 1000;

// Open-Meteo's WMO weather-code -> single display emoji. Grouped by the
// icon they share rather than listing every code Open-Meteo documents -
// "just the icon and temperature" doesn't need finer distinctions than
// this (e.g. light vs. heavy rain both just read as 🌧️).
function iconForWeatherCode(code) {
  if (code === 0) return '☀️';
  if (code === 1) return '🌤️';
  if (code === 2) return '⛅';
  if (code === 3) return '☁️';
  if (code === 45 || code === 48) return '🌫️';
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return '🌧️';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return '❄️';
  if (code === 95 || code === 96 || code === 99) return '⛈️';
  return null; // an undocumented/future code - no icon worth guessing at, treated as "no data" by the caller
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null; // network error, timeout, or malformed JSON - all just "no data available right now"
  } finally {
    clearTimeout(timer);
  }
}

// In-memory only (not persisted) - a group's !location text rarely
// changes, so there's no need to re-geocode it every single day. A
// SUCCESSFUL lookup is cached indefinitely (until a bot restart clears
// it, which is harmless). A FAILED one is also cached (so a genuinely
// unresolvable location - a typo, or something too vague for Open-
// Meteo's geocoder - doesn't retry every single call), but only for
// GEOCODE_FAILURE_RETRY_MS: with !newlist and the on-startup refresh
// both now also calling this (not just the once-a-day 4pm sweep - see
// updateAllGroupsWeather()'s own doc comment), a single transient
// failure (Open-Meteo briefly down, a network blip) would otherwise get
// treated the same as a permanently bad location and silently poison
// every later attempt until a restart, even for a perfectly valid one.
const geocodeCache = new Map();
const GEOCODE_FAILURE_RETRY_MS = 24 * 60 * 60 * 1000;

async function geocodeLocation(location) {
  const cached = geocodeCache.get(location);
  if (cached && (cached.result || Date.now() - cached.failedAt < GEOCODE_FAILURE_RETRY_MS)) {
    return cached.result;
  }
  // WEATHER_GEOCODE_REGION needs more than one candidate back to have
  // anything to prefer among (see the admin1 filter below) - count=1
  // otherwise, same as before either knob existed.
  const count = WEATHER_GEOCODE_REGION ? 10 : 1;
  let url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=${count}&language=en&format=json`;
  if (WEATHER_GEOCODE_COUNTRY_CODE) url += `&countryCode=${encodeURIComponent(WEATHER_GEOCODE_COUNTRY_CODE)}`;
  const data = await fetchJson(url);
  const candidates = data && Array.isArray(data.results) ? data.results : [];
  // Open-Meteo's own default ranking doesn't necessarily put the
  // intended same-named place first even within one country (e.g.
  // "Springvale" restricted to Australia still returns several NSW/
  // Queensland ones before the actual Melbourne, Victoria one) - prefer
  // whichever candidate's own `admin1` (state/province) contains the
  // configured region, falling back to the top (unfiltered) result if
  // none match rather than returning nothing at all.
  const preferred = WEATHER_GEOCODE_REGION
    ? candidates.find((r) => (r.admin1 || '').toLowerCase().includes(WEATHER_GEOCODE_REGION.toLowerCase())) || candidates[0]
    : candidates[0];
  const result = preferred ? { lat: preferred.latitude, lon: preferred.longitude } : null;
  geocodeCache.set(location, { result, failedAt: result ? null : Date.now() });
  return result;
}

// Returns { code, tempC } for `isoDate` specifically, or null if
// Open-Meteo has nothing for that exact date (either it's past the
// forecast horizon, or the call failed outright).
async function fetchDailyWeather(lat, lon, isoDate) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=weathercode,temperature_2m_max&timezone=${encodeURIComponent(TIMEZONE)}&start_date=${isoDate}&end_date=${isoDate}`;
  const data = await fetchJson(url);
  const idx = data && data.daily && Array.isArray(data.daily.time) ? data.daily.time.indexOf(isoDate) : -1;
  if (idx === -1) return null;
  return { code: data.daily.weathercode[idx], tempC: data.daily.temperature_2m_max[idx] };
}

async function updateWeatherForGroup(groupId) {
  const event = getCurrentEvent(groupId);
  if (!event.date || !event.location) {
    clearWeather(groupId);
    return;
  }
  const geo = await geocodeLocation(event.location);
  if (!geo) {
    clearWeather(groupId);
    return;
  }
  const result = await fetchDailyWeather(geo.lat, geo.lon, event.date);
  const icon = result && iconForWeatherCode(result.code);
  if (!result || !icon || !Number.isFinite(result.tempC)) {
    clearWeather(groupId);
    return;
  }
  setWeather(groupId, {
    date: event.date,
    location: event.location,
    icon,
    tempC: Math.round(result.tempC),
  });
}

// Fire-and-forget, one group's failure logged and skipped rather than
// aborting the whole sweep - same isolation as lib/vacancyReminder.js's
// checkVacancyReminders()/lib/autoNewlistScheduler.js's checkAutoNewlist().
async function updateAllGroupsWeather() {
  for (const groupId of ALLOWED_GROUPS) {
    try {
      await updateWeatherForGroup(groupId);
    } catch (err) {
      console.error(`[weather] Failed updating ${groupId}:`, err.message);
    }
  }
}

module.exports = {
  updateAllGroupsWeather,
  updateWeatherForGroup,
  iconForWeatherCode,
  WEATHER_UPDATE_HOUR,
  GEOCODE_FAILURE_RETRY_MS,
};
