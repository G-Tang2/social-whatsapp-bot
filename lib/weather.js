// lib/weather.js
// Daily background refresh of a one-line weather forecast for each
// configured group's CURRENT list, shown in the posted list's header
// (see lib/helpers.js's formatEventHeader()) right under the date/
// location/time lines. When the list's own !time text has a
// recognizable start time (see dates.js's parseTimeOfDay()), this shows
// the forecast AT that specific hour, e.g. "⛅ 24°C" - otherwise (no
// !time set, or it's not a parseable clock time, e.g. "TBC") there's no
// single hour to show, so it falls back to the day's min/max range
// instead, e.g. "⛅ 18°C - 31°C".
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
// Geocodes the group's freeform !location text via Nominatim
// (https://nominatim.openstreetmap.org, OpenStreetMap's own search) -
// unlike Open-Meteo's own geocoder (used here originally, see git
// history), Nominatim indexes actual named places/venues - sports
// centres, clubs, businesses - not just populated places, so a real
// !location like "Energy badminton centre" resolves correctly instead of
// finding nothing. The forecast itself still comes from Open-Meteo,
// given the coordinates Nominatim resolved - that part already worked
// fine; only the geocoding step needed swapping. Both free, no API key
// required, so this works out of the box with no .env setup (Nominatim's
// usage policy just requires a real identifying User-Agent, set below,
// and caps public use to roughly 1 request/second - comfortably covered
// here since every location is geocoded at most once, then cached
// indefinitely, see geocodeCache below). A location that can't be
// geocoded at all falls back to DEFAULT_WEATHER_LOCATION below (a fixed
// nearby suburb) rather than showing nothing - see that constant's own
// comment. A date too far out for Open-Meteo's forecast horizon
// (currently up to 16 days ahead) to have an entry for yet still means no
// data is available - the field is cleared (clearWeather()) and
// formatEventHeader() simply omits the line, same as it already omits
// !location/!time when those are unset.

const { ALLOWED_GROUPS, TIMEZONE, WEATHER_GEOCODE_COUNTRY_CODE, WEATHER_GEOCODE_REGION } = require('./config');
const { getCurrentEvent, setWeather, clearWeather } = require('../store');
const { parseTimeOfDay } = require('../dates');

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

async function fetchJson(url, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null; // network error, timeout, or malformed JSON - all just "no data available right now"
  } finally {
    clearTimeout(timer);
  }
}

// Nominatim's usage policy (https://operations.osmfoundation.org/policies/nominatim/)
// asks for a real identifying User-Agent on every request to the public
// instance, rather than a generic/default one - deliberately a generic
// app name here, with no owner-identifying URL/contact details attached.
const NOMINATIM_USER_AGENT = 'WhatsAppSignupListBot/1.0';

// Real request: rather than showing no weather at all for a !location
// Nominatim can't geocode (e.g. a locally-known abbreviation like "EBC
// Springvale" that isn't a real indexed place/venue name - see git
// history for the investigation, including why asking Gemini to guess
// the address is NOT a safe substitute: it confidently invented a
// plausible-sounding but entirely wrong venue), fall back to this fixed
// suburb so the forecast is still roughly right for every group this bot
// moderates (all realistically in the same area) instead of blank.
const DEFAULT_WEATHER_LOCATION = 'Noble Park VIC 3174 Australia';

// In-memory only (not persisted) - a group's !location text rarely
// changes, so there's no need to re-geocode it every single day. A
// SUCCESSFUL lookup is cached indefinitely (until a bot restart clears
// it, which is harmless). A FAILED one is also cached (so a genuinely
// unresolvable location - a typo, or something with no real match at
// all - doesn't retry every single call), but only for
// GEOCODE_FAILURE_RETRY_MS: with !newlist and the on-startup refresh
// both now also calling this (not just the once-a-day 4pm sweep - see
// updateAllGroupsWeather()'s own doc comment), a single transient
// failure (Nominatim briefly down, a network blip) would otherwise get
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
  // anything to prefer among (see the state filter below) - limit=1
  // otherwise, same as before either knob existed.
  const limit = WEATHER_GEOCODE_REGION ? 10 : 1;
  let url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(location)}&format=json&limit=${limit}&addressdetails=1`;
  if (WEATHER_GEOCODE_COUNTRY_CODE) url += `&countrycodes=${encodeURIComponent(WEATHER_GEOCODE_COUNTRY_CODE.toLowerCase())}`;
  const data = await fetchJson(url, { 'User-Agent': NOMINATIM_USER_AGENT });
  const candidates = Array.isArray(data) ? data : [];
  // Nominatim's own default ranking (by "importance", roughly how
  // prominent a place is) already tends to prefer a real, well-known
  // place over an obscure same-named one, but isn't guaranteed to land
  // on the right COUNTRY/region - prefer whichever candidate's own
  // address.state contains the configured region, falling back to the
  // top (unfiltered) result if none match rather than returning nothing
  // at all.
  const preferred = WEATHER_GEOCODE_REGION
    ? candidates.find((r) => ((r.address && r.address.state) || '').toLowerCase().includes(WEATHER_GEOCODE_REGION.toLowerCase())) || candidates[0]
    : candidates[0];
  // lat/lon come back as strings, not numbers - see a real response
  // shape at https://nominatim.openstreetmap.org/search?q=...
  const result = preferred ? { lat: parseFloat(preferred.lat), lon: parseFloat(preferred.lon) } : null;
  geocodeCache.set(location, { result, failedAt: result ? null : Date.now() });
  return result;
}

// Fetches both the hourly and the daily-summary forecast for `isoDate` in
// one call - hourly to show the specific start-time reading when !time
// has one (see parseHourOfDay below), daily min/max as the fallback when
// it doesn't. Returns null if Open-Meteo has nothing for that exact date
// at all (either it's past the forecast horizon, or the call failed
// outright) - checked via the daily series since that's needed either
// way, and is present/absent together with the hourly one.
async function fetchForecast(lat, lon, isoDate) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=weathercode,temperature_2m&daily=weathercode,temperature_2m_max,temperature_2m_min&timezone=${encodeURIComponent(TIMEZONE)}&start_date=${isoDate}&end_date=${isoDate}`;
  const data = await fetchJson(url);
  const dailyIdx = data && data.daily && Array.isArray(data.daily.time) ? data.daily.time.indexOf(isoDate) : -1;
  if (dailyIdx === -1) return null;
  return {
    dailyCode: data.daily.weathercode[dailyIdx],
    tempMinC: data.daily.temperature_2m_min[dailyIdx],
    tempMaxC: data.daily.temperature_2m_max[dailyIdx],
    hourly: data.hourly,
  };
}

// Looks up `hour` (24-hour, from parseTimeOfDay) within `hourly`'s own
// series (Open-Meteo's `time` entries are "YYYY-MM-DDTHH:00" in the
// requested timezone) - returns { code, tempC } or null if that hour
// isn't present (shouldn't normally happen for a date within the
// forecast horizon, since Open-Meteo returns all 24 hours, but a missing/
// malformed entry is still just "no specific-hour reading available"
// rather than something worth throwing over).
function hourlyReadingAt(hourly, isoDate, hour) {
  if (!hourly || !Array.isArray(hourly.time)) return null;
  const target = `${isoDate}T${String(hour).padStart(2, '0')}:00`;
  const idx = hourly.time.indexOf(target);
  if (idx === -1) return null;
  return { code: hourly.weathercode[idx], tempC: hourly.temperature_2m[idx] };
}

async function updateWeatherForGroup(groupId) {
  const event = getCurrentEvent(groupId);
  if (!event.date || !event.location) {
    clearWeather(groupId);
    return;
  }
  // Falls back to DEFAULT_WEATHER_LOCATION's coordinates when the real
  // !location text can't be geocoded at all - the stored weather is still
  // stamped with event.location (not the fallback), so it displays/hides
  // exactly as before once the list's own location changes.
  const geo = (await geocodeLocation(event.location)) || (await geocodeLocation(DEFAULT_WEATHER_LOCATION));
  if (!geo) {
    clearWeather(groupId);
    return;
  }
  const forecast = await fetchForecast(geo.lat, geo.lon, event.date);
  if (!forecast) {
    clearWeather(groupId);
    return;
  }

  // Prefer the specific start-time reading when !time actually parses to
  // one - falls through to the daily min/max range below whenever it
  // doesn't (unset, "TBC", or any other non-clock-time text).
  const startTime = parseTimeOfDay(event.time);
  const hourly = startTime && hourlyReadingAt(forecast.hourly, event.date, startTime.hour);
  const hourlyIcon = hourly && iconForWeatherCode(hourly.code);
  if (hourly && hourlyIcon && Number.isFinite(hourly.tempC)) {
    setWeather(groupId, {
      date: event.date,
      location: event.location,
      icon: hourlyIcon,
      tempC: Math.round(hourly.tempC),
    });
    return;
  }

  const dailyIcon = iconForWeatherCode(forecast.dailyCode);
  if (!dailyIcon || !Number.isFinite(forecast.tempMinC) || !Number.isFinite(forecast.tempMaxC)) {
    clearWeather(groupId);
    return;
  }
  setWeather(groupId, {
    date: event.date,
    location: event.location,
    icon: dailyIcon,
    tempMinC: Math.round(forecast.tempMinC),
    tempMaxC: Math.round(forecast.tempMaxC),
  });
}

// Shared by every caller that starts/edits a list and wants its weather
// refreshed right away rather than waiting for the next scheduled 4pm
// sweep - commands/admin.js's handleNewlist/handleDate/handleLocation/
// handleTime (a typed or AI-mapped admin command), and lib/
// scheduledListAdvance.js's advanceToFreshList (an automatic !autonewlist/
// !cancelsocial-resume advance - no admin involved at all, but just as
// much a fresh list as a typed !newlist is). Caught rather than awaited-
// and-left-to-throw, since a slow/failed Open-Meteo/Nominatim call should
// never be the reason one of those callers itself fails or stalls longer
// than necessary.
async function forceWeatherUpdate(groupId) {
  try {
    await updateWeatherForGroup(groupId);
  } catch (err) {
    console.error(`[weather] Failed to force-update weather for ${groupId}:`, err.message);
  }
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

// Test-only: clears the in-memory geocode cache. Needed because
// DEFAULT_WEATHER_LOCATION is a single fixed cache key that most tests
// touch indirectly (any test whose primary !location fails geocoding
// falls through to it) - without a way to reset it between tests, one
// test caching it as a failure (or a different coordinate pair) would
// silently leak into every later test sharing this module instance
// (i.e. within the same test file/process - see test/weather.test.js's
// use of this).
function resetGeocodeCacheForTests() {
  geocodeCache.clear();
}

module.exports = {
  updateAllGroupsWeather,
  updateWeatherForGroup,
  forceWeatherUpdate,
  iconForWeatherCode,
  WEATHER_UPDATE_HOUR,
  GEOCODE_FAILURE_RETRY_MS,
  resetGeocodeCacheForTests,
};
