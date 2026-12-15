const axios = require('axios');
const env = require('../config/env');
const Lot = require('../models/Lot');
// Registered for the .populate('project') calls below — standalone scripts
// (fixCalendlyUnmatched, reconcileCalendly) load this service without the rest
// of the app, so the model must be registered here, not just in the routes.
require('../models/Project');
const Setting = require('../models/Setting');
const MessageLog = require('../models/MessageLog');
const CalendlyUnmatch = require('../models/CalendlyUnmatch');
const { logStatusChange } = require('./lotEventLogger');

const API_BASE = 'https://api.calendly.com';

function client() {
  if (!env.calendly.token) return null;
  return axios.create({
    baseURL: API_BASE,
    headers: {
      Authorization: `Bearer ${env.calendly.token}`,
      'Content-Type': 'application/json',
    },
    timeout: 15_000,
  });
}

async function verifyCalendly() {
  const c = client();
  if (!c) return { ok: false, message: 'Calendly token not configured' };
  try {
    const { data } = await c.get('/users/me');
    return {
      ok: true,
      message: `Connected as ${data.resource?.name || 'unknown'}`,
      user: data.resource,
    };
  } catch (err) {
    return { ok: false, message: err.response?.data?.message || err.message };
  }
}

// Pull scheduled events for the given user URI, following pagination. Options:
//   minStart / maxStart — ISO bounds (Calendly's default window hides events)
//   status — 'active' | 'canceled' (omit to get every status)
// Shared by the live poll and the reconcile script.
async function listEvents(userUri, { minStart, maxStart, status } = {}) {
  const c = client();
  if (!c) return [];
  const params = new URLSearchParams();
  params.set('user', userUri);
  params.set('count', '100');
  if (minStart) params.set('min_start_time', minStart);
  if (maxStart) params.set('max_start_time', maxStart);
  if (status) params.set('status', status);
  const out = [];
  let url = `/scheduled_events?${params.toString()}`;
  while (url) {
    const { data } = await c.get(url);
    out.push(...(data.collection || []));
    url = data.pagination?.next_page ? data.pagination.next_page.replace(API_BASE, '') : null;
  }
  return out;
}

// The live poll only cares about active events from 30 days ago through a year
// ahead (recent + upcoming).
async function listActiveEvents(userUri) {
  const minStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const maxStart = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  return listEvents(userUri, { minStart, maxStart, status: 'active' });
}

async function listInvitees(eventUri) {
  const c = client();
  if (!c) return [];
  const eventId = eventUri.split('/').pop();
  const out = [];
  let url = `/scheduled_events/${eventId}/invitees?count=100`;
  // Follow pagination — a group event can have >100 invitees and we used to
  // silently keep only the first page.
  while (url) {
    const { data } = await c.get(url);
    out.push(...(data.collection || []));
    url = data.pagination?.next_page ? data.pagination.next_page.replace(API_BASE, '') : null;
  }
  return out;
}

// ---- Availability + booking (used by Aria's phone tools) ----

// Resolve the Event Type URI Aria offers over the phone: Settings → Aria
// first, then the env fallback. Returns '' when unset.
async function resolveEventTypeUri() {
  try {
    const setting = await Setting.getSingleton();
    if (setting.aria?.calendlyEventTypeUri) return setting.aria.calendlyEventTypeUri;
  } catch {
    /* fall through to env */
  }
  return env.calendly.eventTypeUri || '';
}

async function resolveTimezone() {
  try {
    const setting = await Setting.getSingleton();
    if (setting.aria?.timezone) return setting.aria.timezone;
  } catch {
    /* ignore */
  }
  return 'America/New_York';
}

// Human-friendly label for a slot, e.g. "Tue, Jul 8 at 2:00 PM EDT".
function formatSlotLabel(startTimeIso, timeZone = 'America/New_York') {
  const d = new Date(startTimeIso);
  if (!Number.isFinite(d.getTime())) return String(startTimeIso || '');
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
      timeZone,
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

// ---- Availability for the phone agent -------------------------------------
//
// Calendly's event_type_available_times endpoint only accepts a window of
// <= 7 days, so a 60-day horizon means up to nine requests. Doing those one
// after another is what made Aria's get_availability tool time out on a cold
// call (and then "work on the second try", once Calendly answered warm).
//
// So: the windows are fetched CONCURRENTLY in small waves, the whole lookup
// runs under a hard time budget and returns whatever it has when the budget
// is spent, and the result is cached briefly so a retry — or the mid-call
// tool hit right after the pre-call fetch — is instant.

const AVAIL_CHUNK_DAYS = 7;
// 5 windows at a time covers 35 days per round trip, so a 60-day horizon is
// two round trips even when the next opening is weeks out.
const AVAIL_WAVE = 5;
const AVAIL_CACHE_MAX = 12; // keep a few extra slots so a bigger limit still hits
const AVAIL_BUDGET_MS = 6_000; // stay well under the agent's tool timeout
// One slow window can never eat the whole budget.
const AVAIL_REQUEST_MAX_MS = 4_000;
// Don't start another wave on a sliver of budget — a wave that can't finish
// in time only delays the answer.
const AVAIL_MIN_WAVE_MS = 750;
// Stale-while-revalidate: inside FRESH we just answer; between FRESH and STALE
// we answer instantly AND refresh behind the scenes. Openings weeks out don't
// change minute to minute, and book_appointment re-validates with Calendly
// anyway (a slot taken in the meantime is already handled).
const AVAIL_FRESH_MS = 90_000;
const AVAIL_STALE_MS = 10 * 60_000;

const availabilityCache = new Map(); // `${uri}|${tz}` -> { at, slots, complete, days }
const availabilityRefreshing = new Set(); // keys with a background refresh in flight
// The last lookup that actually produced slots, for any event type. Used as a
// last resort when a fresh read is too slow — real times the agent can offer
// beat "the calendar took too long".
let lastGoodAvailability = null; // { at, slots }

function availabilityCacheKey(uri, tz) {
  return `${uri}|${tz}`;
}

// Chronological <=7-day windows covering `days` ahead. Starts 2 minutes out —
// Calendly rejects a start_time that isn't in the future.
function buildAvailabilityWindows(days = 60, now = Date.now()) {
  const out = [];
  const hardEnd = now + days * 24 * 60 * 60 * 1000;
  let start = now + 2 * 60 * 1000;
  while (start < hardEnd) {
    const end = Math.min(start + AVAIL_CHUNK_DAYS * 24 * 60 * 60 * 1000, hardEnd);
    out.push({ start: new Date(start), end: new Date(end) });
    start = end;
  }
  return out;
}

function clearAvailabilityCache() {
  availabilityCache.clear();
  availabilityRefreshing.clear();
  lastGoodAvailability = null;
}

// Pull real open slots from Calendly. Returns
// { ok, message, slots: [{ startTime, label, schedulingUrl }], partial, cached }.
// `partial` means the time budget ran out before the whole horizon was read,
// so there may be later openings we haven't seen — the slots returned are
// still real and still the soonest ones found.
//
// `now` only decides which calendar windows to ask Calendly for; the time
// budget and the cache always use the real clock. `fetchWindow` is injectable
// for tests; by default it hits Calendly.
async function listAvailableTimes({
  eventTypeUri,
  days = 60,
  limit = 6,
  timeZone,
  budgetMs = AVAIL_BUDGET_MS,
  refresh = false,
  now = Date.now(),
  fetchWindow = null,
} = {}) {
  const c = fetchWindow ? null : client();
  if (!fetchWindow && !c) return { ok: false, message: 'Calendly is not connected yet.', slots: [] };
  const uri = eventTypeUri || (await resolveEventTypeUri());
  if (!uri) {
    return {
      ok: false,
      message: 'No Calendly event type is configured for phone booking.',
      slots: [],
    };
  }
  const tz = timeZone || (await resolveTimezone());
  const key = availabilityCacheKey(uri, tz);

  // Serve from cache when it can answer this request: either it already holds
  // enough slots, or it read the whole horizon and that's all there is.
  const cached = availabilityCache.get(key);
  // "Complete" only counts for a horizon at least as wide as this request —
  // a fully-read week can't answer a question about the next two months.
  const cacheAnswers = cached && (cached.slots.length >= limit || (cached.complete && cached.days >= days));
  if (!refresh && cacheAnswers) {
    const age = Date.now() - cached.at;
    if (age < AVAIL_STALE_MS) {
      // Aging but usable: answer now, refresh behind the scenes so the next
      // caller gets fresh times without anyone waiting.
      if (age >= AVAIL_FRESH_MS) {
        refreshAvailabilityInBackground(key, { eventTypeUri: uri, days, limit, timeZone: tz, fetchWindow });
      }
      return {
        ok: true,
        slots: cached.slots.slice(0, limit),
        cached: true,
        stale: age >= AVAIL_FRESH_MS,
        partial: false,
      };
    }
  }

  const readWindow =
    fetchWindow ||
    (async (win, timeout) => {
      const params = new URLSearchParams({
        event_type: uri,
        start_time: win.start.toISOString(),
        end_time: win.end.toISOString(),
      });
      const { data } = await c.get(`/event_type_available_times?${params.toString()}`, { timeout });
      return data;
    });

  const windows = buildAvailabilityWindows(days, now);
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  const slots = [];
  let complete = true; // did we read the whole horizon?
  let firstError = null;
  let windowsRead = 0;

  try {
    for (let i = 0; i < windows.length; i += AVAIL_WAVE) {
      if (slots.length >= AVAIL_CACHE_MAX) {
        complete = false;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining < AVAIL_MIN_WAVE_MS) {
        complete = false;
        break;
      }
      const wave = windows.slice(i, i + AVAIL_WAVE);
      // A single slow window can never outlive the budget.
      const perRequest = Math.min(Math.max(1_500, remaining), AVAIL_REQUEST_MAX_MS);
      windowsRead += wave.length;
      const results = await Promise.all(
        wave.map((win) =>
          readWindow(win, perRequest).catch((err) => {
            if (!firstError) firstError = err;
            return null;
          })
        )
      );
      // Windows are chronological, so merging in wave order keeps the
      // soonest slots first.
      for (const data of results) {
        if (!data) {
          complete = false;
          continue;
        }
        for (const s of data.collection || []) {
          if (s.status && s.status !== 'available') continue;
          slots.push({
            startTime: s.start_time,
            label: formatSlotLabel(s.start_time, tz),
            schedulingUrl: s.scheduling_url || '',
          });
          if (slots.length >= AVAIL_CACHE_MAX) break;
        }
      }
      if (slots.length >= limit) {
        // We have what the caller asked for; anything beyond is unread.
        if (i + AVAIL_WAVE < windows.length) complete = false;
        break;
      }
    }
  } catch (err) {
    if (!slots.length) return availabilityFailure(err, cached, limit, startedAt);
    complete = false;
  }

  if (!slots.length && firstError) return availabilityFailure(firstError, cached, limit, startedAt);

  availabilityCache.set(key, { at: Date.now(), slots: slots.slice(0, AVAIL_CACHE_MAX), complete, days });
  if (slots.length) lastGoodAvailability = { at: Date.now(), slots: slots.slice(0, AVAIL_CACHE_MAX) };
  logAvailability(startedAt, windowsRead, slots.length, complete ? '' : ' (partial)');
  return { ok: true, slots: slots.slice(0, limit), partial: !complete, cached: false };
}

// Nothing readable this time. Fall back to whatever we last knew rather than
// telling the homeowner the calendar is broken — booking re-checks anyway.
function availabilityFailure(err, cached, limit, startedAt) {
  const message =
    err?.response?.data?.message || err?.message || 'Could not read Calendly availability.';
  if (cached && cached.slots.length) {
    logAvailability(startedAt, 0, cached.slots.length, ` (failed, served ${cached.slots.length} cached)`);
    return { ok: true, slots: cached.slots.slice(0, limit), cached: true, stale: true, partial: true };
  }
  logAvailability(startedAt, 0, 0, ` (failed: ${message})`);
  return { ok: false, message, slots: [] };
}

function logAvailability(startedAt, windowsRead, slotCount, note) {
  console.log(
    `[calendly] availability: ${Date.now() - startedAt} ms, ${windowsRead} window(s), ${slotCount} slot(s)${note}`
  );
}

// Refresh one cache entry without making anyone wait. At most one refresh per
// key is in flight.
function refreshAvailabilityInBackground(key, opts) {
  if (availabilityRefreshing.has(key)) return;
  availabilityRefreshing.add(key);
  listAvailableTimes({ ...opts, limit: AVAIL_CACHE_MAX, refresh: true })
    .catch(() => null)
    .finally(() => availabilityRefreshing.delete(key));
}

// The most recent slots we successfully read, for any event type. `maxAgeMs`
// guards against offering times from hours ago.
function lastKnownAvailability({ limit = 6, maxAgeMs = AVAIL_STALE_MS } = {}) {
  if (!lastGoodAvailability) return null;
  if (Date.now() - lastGoodAvailability.at > maxAgeMs) return null;
  return { ok: true, slots: lastGoodAvailability.slots.slice(0, limit), cached: true, stale: true };
}

// Warm the availability cache without making anyone wait — called when a call
// is dispatched so the agent's mid-call get_availability hit is instant.
function primeAvailability(opts = {}) {
  return listAvailableTimes({ ...opts, refresh: true }).catch(() => null);
}

// List the owner's Calendly event types so the UI can offer a picker instead
// of making the operator paste an API URI by hand. Resolves the user URI from
// Settings → Owner, the env fallback, or /users/me. Returns
// { ok, eventTypes: [{ uri, name, active, schedulingUrl, duration }] }.
async function listEventTypes() {
  const c = client();
  if (!c) return { ok: false, message: 'Calendly is not connected (missing CALENDLY_TOKEN).', eventTypes: [] };
  try {
    const setting = await Setting.getSingleton();
    let userUri = setting.owner?.calendlyUri || env.calendly.userUri;
    if (!userUri) {
      const me = await c.get('/users/me');
      userUri = me.data?.resource?.uri;
    }
    if (!userUri) {
      return { ok: false, message: 'Could not resolve your Calendly user. Set the Owner Calendly URI first.', eventTypes: [] };
    }
    const params = new URLSearchParams({ user: userUri, count: '100' });
    const out = [];
    let url = `/event_types?${params.toString()}`;
    while (url) {
      const { data } = await c.get(url);
      for (const e of data.collection || []) {
        const cfg = eventTypeLocations(e)[0] || {};
        out.push({
          uri: e.uri,
          name: e.name,
          active: e.active,
          schedulingUrl: e.scheduling_url || '',
          duration: e.duration || null,
          // Surface the configured location so the UI can auto-fill booking.
          locationKind: cfg.kind || '',
          locationDetail:
            cfg.location || cfg.additional_info || cfg.additonal_info || cfg.phone_number || '',
        });
      }
      url = data.pagination?.next_page ? data.pagination.next_page.replace(API_BASE, '') : null;
    }
    return { ok: true, eventTypes: out };
  } catch (err) {
    return { ok: false, message: err.response?.data?.message || err.message, eventTypes: [] };
  }
}

// The Calendly event type resource lists its configured locations under
// `locations` — NOT `location_configurations` (that name only appears in the
// API's *error* paths, e.g. "event.location_configuration.location"). We used
// to read the wrong field, got an empty list, and fell back to the
// operator-typed address, which Calendly rejects for `physical` events unless
// it exactly matches the configured choice ("invalid location choice").
// The legacy names are kept as fallbacks in case of older cached shapes.
function eventTypeLocations(et) {
  if (!et) return [];
  const list = et.locations || et.location_configurations || et.locationConfigurations || [];
  return Array.isArray(list) ? list : [];
}

// Fetch a single event type resource (includes its `locations`).
async function getEventType(uri) {
  const c = client();
  if (!c || !uri) return null;
  try {
    const { data } = await c.get(uri.replace(API_BASE, ''));
    return data?.resource || null;
  } catch {
    return null;
  }
}

// Calendly location kinds are lowercase snake_case. Normalize operator input
// (Settings → Aria) so "Physical", "In-person", "Phone call", etc. still map to
// a valid kind — case/label mistakes are the #1 cause of "invalid location
// choice".
function normalizeKind(k) {
  const s = String(k || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const map = {
    physical: 'physical',
    in_person: 'physical',
    inperson: 'physical',
    phone: 'outbound_call',
    phone_call: 'outbound_call',
    call: 'outbound_call',
    outbound: 'outbound_call',
    outbound_call: 'outbound_call',
    inbound_call: 'inbound_call',
    zoom: 'zoom_conference',
    zoom_conference: 'zoom_conference',
    google_meet: 'google_conference',
    google_conference: 'google_conference',
    meet: 'google_conference',
    teams: 'microsoft_teams_conference',
    microsoft_teams: 'microsoft_teams_conference',
    microsoft_teams_conference: 'microsoft_teams_conference',
    webex: 'webex_conference',
    gotomeeting: 'gotomeeting',
    ask: 'ask_invitee',
    ask_invitee: 'ask_invitee',
    custom: 'custom',
  };
  return map[s] || s;
}

// Kinds where Calendly's Create Event Invitee requires location.location.
const KINDS_NEEDING_DETAIL = ['outbound_call', 'inbound_call', 'ask_invitee', 'physical', 'custom'];

// Kinds where the invitee (not the host) supplies the detail — a phone number
// or their choice of place. Omitting `location` for these can never book, so
// the invalid-choice retry below skips them.
const KINDS_NEEDING_INVITEE_INPUT = ['outbound_call', 'ask_invitee'];

// Build the Create-Event-Invitee `location` object from the event type's
// configured locations. `kindOverride` (Settings → Aria) wins when set;
// `detailOverride` supplies the address/detail when the event type's config
// isn't exposed. Returns null when the event type needs no location (so we omit
// the field).
function buildLocation(cfgs, kindOverride, phone, detailOverride) {
  const list = Array.isArray(cfgs) ? cfgs : [];
  const overrideKind = kindOverride ? normalizeKind(kindOverride) : '';
  let cfg = null;
  if (overrideKind) cfg = list.find((c) => c.kind === overrideKind) || { kind: overrideKind };
  else cfg = list[0] || null;
  if (!cfg || !cfg.kind) return null;
  const kind = cfg.kind;
  // Calendly's field is misspelled "additonal_info" in some responses — probe both.
  const cfgDetail =
    cfg.location || cfg.additional_info || cfg.additonal_info || cfg.phone_number || cfg.address || '';
  const detail = cfgDetail || detailOverride || '';
  const loc = { kind };
  if (kind === 'outbound_call') loc.location = phone || detail || '';
  else if (KINDS_NEEDING_DETAIL.includes(kind)) {
    // physical / custom / inbound_call / ask_invitee all require a detail.
    loc.location = detail || (kind === 'ask_invitee' ? 'To be confirmed on the call' : '');
  }
  return loc;
}

// Actually book a slot on Calendly via the Scheduling API (Create Event
// Invitee). Creates a real scheduled event and triggers Calendly's own
// calendar invite/notifications. Requires a paid plan + a token whose account
// can schedule (host/admin PAT or OAuth). The location is derived from the
// event type automatically; `locationKind` overrides it. Returns
// { ok, eventUri, resource } or { ok:false, message, status }.
// Answer the event type's required custom questions from the lot context. The
// project/lot question gets "<project> Lot <n>"; a phone question gets the
// number; anything else required gets the project/lot string as a safe default.
function buildQuestionsAndAnswers(customQuestions, { projectName, lotNumber, phone }) {
  const projectLot = [projectName, lotNumber ? `Lot ${lotNumber}` : ''].filter(Boolean).join(' ').trim();
  const qa = [];
  for (const q of customQuestions || []) {
    if (q.enabled === false || !q.required) continue;
    const qName = q.name || q.question || '';
    const lname = qName.toLowerCase();
    let answer = '';
    if (/lot|project|community/.test(lname)) answer = projectLot;
    else if (/phone|text|mobile|cell|number/.test(lname)) answer = phone || projectLot;
    if (!answer) answer = projectLot || 'Provided during the call';
    qa.push({ question: qName, answer, position: q.position });
  }
  return qa;
}

async function bookOnCalendly({ eventTypeUri, startTimeIso, name, email, timezone, phone, locationKind, locationDetail, projectName, lotNumber }) {
  const c = client();
  if (!c) return { ok: false, message: 'Calendly is not connected.' };
  const uri = eventTypeUri || (await resolveEventTypeUri());
  if (!uri) return { ok: false, message: 'No Calendly event type is configured for phone booking.' };
  if (!email) return { ok: false, message: 'An email address is required to book.' };
  const start = new Date(startTimeIso);
  if (!Number.isFinite(start.getTime())) return { ok: false, message: 'Invalid start time.' };

  // Resolve the event type so location.kind matches and required questions get answered.
  const et = await getEventType(uri);
  const cfgs = eventTypeLocations(et);
  const location = buildLocation(cfgs, locationKind, phone, locationDetail);
  const qa = buildQuestionsAndAnswers(et?.custom_questions || et?.customQuestions || [], {
    projectName,
    lotNumber,
    phone,
  });

  const payload = {
    event_type: uri,
    start_time: start.toISOString(), // ISO 8601 UTC with trailing Z
    invitee: {
      name: name || email,
      email,
      timezone: timezone || 'America/New_York',
    },
  };
  if (location) payload.location = location;
  if (qa.length) payload.questions_and_answers = qa;

  const inviteeSuccess = (data) => {
    const resource = data?.resource || data || {};
    return {
      ok: true,
      resource,
      eventUri: resource.event || resource.scheduled_event?.uri || resource.uri || '',
      rescheduleUrl: resource.reschedule_url || '',
      cancelUrl: resource.cancel_url || '',
    };
  };

  try {
    const { data } = await c.post('/invitees', payload);
    return inviteeSuccess(data);
  } catch (err) {
    const body = err.response?.data || {};
    const detailMsg = Array.isArray(body.details) && body.details.length
      ? body.details.map((d) => `${d.parameter || ''} ${d.message || ''}`.trim()).join('; ')
      : '';
    let message = detailMsg || body.message || body.title || err.message;
    if (/location/i.test(message)) {
      // The location string we sent didn't match one of the event type's
      // configured choices. For host-set kinds (physical, custom, video
      // conferences) Calendly fills the location from the event type itself,
      // so retry once without the field. Invitee-supplied kinds
      // (outbound_call, ask_invitee) can't be omitted — skip the retry there.
      if (payload.location && !KINDS_NEEDING_INVITEE_INPUT.includes(payload.location.kind)) {
        try {
          const { location: _omit, ...retryPayload } = payload;
          const { data } = await c.post('/invitees', retryPayload);
          return inviteeSuccess(data);
        } catch {
          /* fall through to the original, more descriptive error */
        }
      }
      // Make a location mismatch actionable by listing the event type's
      // configured choices.
      const choices = cfgs
        .map((cc) => [cc.kind, cc.location].filter(Boolean).join(': '))
        .filter(Boolean);
      if (choices.length) message += ` (event type location${choices.length === 1 ? '' : 's'}: ${choices.join('; ')})`;
    }
    return { ok: false, status: err.response?.status, message };
  }
}

// Mint a single-use scheduling link for the event type. Used as the fallback
// confirmation link when a matched slot didn't carry its own scheduling_url.
// Returns the booking URL or ''.
async function createSchedulingLink(eventTypeUri) {
  const c = client();
  if (!c) return '';
  const uri = eventTypeUri || (await resolveEventTypeUri());
  if (!uri) return '';
  try {
    const { data } = await c.post('/scheduling_links', {
      owner: uri,
      owner_type: 'EventType',
      max_event_count: 1,
    });
    return data?.resource?.booking_url || '';
  } catch {
    return '';
  }
}

// ---- Pure helpers (no I/O — unit-tested in scripts/__tests__) ----

function normalizeEmail(s) {
  return String(s || '').toLowerCase().trim();
}

// Has this Calendly event already finished? Calendly keeps status='active' for
// past events, so time — not status — is what tells us an appointment happened.
// Falls back to start_time when end_time is absent.
function eventHasEnded(event, now = Date.now()) {
  if (!event) return false;
  const endRaw = event.end_time || event.endTime || event.start_time || event.startTime || null;
  if (!endRaw) return false;
  const end = endRaw instanceof Date ? endRaw : new Date(endRaw);
  return Number.isFinite(end.getTime()) && end.getTime() <= now;
}

// Short human date for warning text, e.g. "Sep 12, 2026, 10:00 AM".
function formatWhen(raw, timeZone = 'America/New_York') {
  if (!raw) return 'unknown time';
  const d = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(d.getTime())) return 'unknown time';
  try {
    return d.toLocaleString('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

// Warning text for an invitee who holds more than one UPCOMING booking.
// Past bookings are ignored (a homeowner who rebooked after a finished
// appointment is not a duplicate), as are canceled invitees. Returns '' when
// there is nothing to warn about, otherwise names every upcoming date so the
// owner can see which bookings collide. Pure.
function buildDuplicateWarning(occurrences, now = Date.now(), timeZone = 'America/New_York') {
  const upcoming = (occurrences || []).filter(
    (o) => o && !eventHasEnded(o, now) && String(o.inviteeStatus || '').toLowerCase() !== 'canceled'
  );
  // Same event reached through two buyer slots on one lot counts once.
  const seen = new Set();
  const distinct = [];
  for (const o of upcoming) {
    const key = o.eventUri || `${o.startTime}|${o.eventName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    distinct.push(o);
  }
  if (distinct.length <= 1) return '';
  distinct.sort((a, b) => new Date(a.startTime || 0) - new Date(b.startTime || 0));
  const dates = distinct.map((o) => formatWhen(o.startTime, timeZone)).join(', ');
  return `Invitee has ${distinct.length} upcoming Calendly bookings — check for duplicates: ${dates}.`;
}

// What status should a matched lot have, given the event and the lot's current
// status? Used by the reconcile script. Returns null when the lot should be
// left untouched (terminal/opted-out states).
function reconcileTargetStatus(currentStatus, event, now = Date.now()) {
  if (currentStatus === 'opted_out') return null; // never override an opt-out
  return eventHasEnded(event, now) ? 'completed' : 'scheduled';
}

// Build the lot.calendlyEvent subdocument from a matched occurrence. Shared by
// syncAll and the reconcile script so the shape never drifts between them.
function buildLotCalendlyEvent(occurrence, email, role) {
  return {
    name: occurrence.eventName || '',
    startTime: occurrence.startTime ? new Date(occurrence.startTime) : null,
    endTime: occurrence.endTime ? new Date(occurrence.endTime) : null,
    inviteeName: occurrence.inviteeName || '',
    inviteeEmail: email,
    inviteeStatus: occurrence.inviteeStatus || '',
    matchedBuyerRole: role || '',
    location: occurrence.location || '',
    rescheduleUrl: occurrence.rescheduleUrl || '',
    cancelUrl: occurrence.cancelUrl || '',
    lastSyncedAt: new Date(),
  };
}

// The booking a lot should follow when its buyers hold several: the next one
// coming up (soonest start that hasn't ended), else the most recent past one.
// Canceled invitees only count when nothing else is left. Taking the earliest
// booking instead used to pin a lot to an old (even finished) appointment and
// drop a new booking without a trace. Pure.
function pickPrimaryOccurrence(occurrences, now = Date.now()) {
  const all = (occurrences || []).filter(Boolean);
  const live = all.filter((o) => String(o.inviteeStatus || '').toLowerCase() !== 'canceled');
  const list = live.length ? live : all;
  const startOf = (o) => new Date(o.startTime || 0).getTime() || 0;
  const upcoming = list.filter((o) => !eventHasEnded(o, now)).sort((a, b) => startOf(a) - startOf(b));
  if (upcoming.length) return upcoming[0];
  return [...list].sort((a, b) => startOf(b) - startOf(a))[0] || null;
}

// Should a completed lot take this booking? Only a genuinely new appointment:
// still upcoming, a different event from the one on the lot, and booked after
// that appointment ended. A past event (Calendly keeps it 'active') or an old
// duplicate booked before the last appointment never reopens the lot; neither
// does anything on a lot completed by hand with no appointment on record. Pure.
function shouldReopenCompleted(lot, occ, now = Date.now()) {
  if (!lot || !occ || eventHasEnded(occ, now)) return false;
  if (String(occ.inviteeStatus || '').toLowerCase() === 'canceled') return false;
  if (lot.calendlyEventUri && lot.calendlyEventUri === occ.eventUri) return false;
  const prev = lot.calendlyEvent?.endTime || lot.calendlyEvent?.startTime;
  const prevEnd = prev ? new Date(prev).getTime() : NaN;
  const booked = occ.bookedAt ? new Date(occ.bookedAt).getTime() : NaN;
  return Number.isFinite(prevEnd) && Number.isFinite(booked) && booked > prevEnd;
}

// The note shown next to a matched booking on the Calendly page when the lot
// didn't take it ('' when it did). Pure.
function lotInviteeNote(lot, occ, timeZone = 'America/New_York') {
  const name = lot?.lotNumber ? `Lot ${lot.lotNumber}` : 'The lot';
  if (String(occ?.inviteeStatus || '').toLowerCase() === 'canceled') return 'The invitee canceled this booking.';
  if (lot?.status === 'opted_out') return `${name} is opted out, so it was left as is.`;
  if (lot?.calendlyEventUri && occ?.eventUri === lot.calendlyEventUri) return '';
  if (lot?.status === 'completed') return `${name} is completed, so it was left as is.`;
  if (lot?.calendlyEvent?.startTime) return `${name} follows its ${formatWhen(lot.calendlyEvent.startTime, timeZone)} booking.`;
  return '';
}

// Find every buyer on a lot whose email appears in the occurrence map. Pure.
function findLotHits(lot, emailOccurrences) {
  const hits = [];
  for (const b of lot.buyers || []) {
    const email = normalizeEmail(b.email);
    if (!email) continue;
    const occ = emailOccurrences.get(email);
    if (occ && occ.length) {
      hits.push({ email, role: b.role, name: b.name, occurrences: occ });
    }
  }
  return hits;
}

// Lowercased, whitespace-collapsed text for loose comparison.
function normalizeText(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Strip everything but letters/digits: "END Unit 6" -> "endunit6", "Lot #12-B"
// -> "lot12b". Lets us compare regardless of spacing/punctuation.
function compact(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// Split into alphanumeric tokens: "B2 - END Unit 6" -> ["b2","end","unit","6"].
function tokenize(s) {
  return normalizeText(s).split(/[^a-z0-9]+/i).filter(Boolean);
}

// Pull the free-text the invitee typed into the Calendly booking questions.
function extractAnswerText(occ) {
  if (!occ) return '';
  if (occ.answerText) return occ.answerText;
  const qa = occ.questionsAndAnswers || occ.questions_and_answers || [];
  return qa.map((q) => q.answer).filter(Boolean).join(' ');
}

// Is the lot's project name present in what the invitee typed? Projects are
// distinctive, so a compact substring match is enough (guard tiny names).
function answerHasProject(answerCompact, projectName) {
  const p = compact(projectName);
  return p.length >= 2 && answerCompact.includes(p);
}

// Is the lot number present? Short/numeric lot numbers ("6") must appear as a
// whole token so they don't match "16"/"60"; distinctive ones (>=3 chars) may
// match as a substring ("endunit6").
function answerHasLotNumber(answerCompact, answerTokens, lotNumber) {
  const c = compact(lotNumber);
  if (!c) return false;
  if (answerTokens.has(c)) return true;
  return c.length >= 3 && answerCompact.includes(c);
}

// Find lots whose project name AND lot number both appear in the invitee's
// typed answer. Requiring BOTH keeps this high-confidence — the caller only
// auto-matches when exactly one lot comes back. `lots` items expose
// { lotNumber, projectName }. Pure.
function matchLotsByAnswer(answer, lots) {
  const answerCompact = compact(answer);
  if (!answerCompact) return [];
  const answerTokens = new Set(tokenize(answer));
  const out = [];
  for (const lot of lots) {
    if (!lot.lotNumber || !lot.projectName) continue;
    if (!answerHasProject(answerCompact, lot.projectName)) continue;
    if (!answerHasLotNumber(answerCompact, answerTokens, lot.lotNumber)) continue;
    out.push(lot);
  }
  return out;
}

// Significant name tokens for an occurrence — prefer the structured
// first/last name, fall back to splitting the full name. Drops 1-char initials.
function nameTokens(occ) {
  let toks = [occ.inviteeFirstName, occ.inviteeLastName]
    .flatMap((p) => tokenize(p))
    .filter((t) => t.length >= 2);
  if (toks.length < 2) {
    toks = tokenize(occ.inviteeName || occ.name || '').filter((t) => t.length >= 2);
  }
  return toks;
}

// Find lots that have a buyer whose name contains BOTH the invitee's first and
// last name. Needs at least a first + last to fire (a lone first name is too
// weak). Returns [{ lot, role }]. Caller auto-matches only on a unique hit.
function matchLotsByName(occ, lots) {
  const toks = nameTokens(occ);
  if (toks.length < 2) return [];
  const first = toks[0];
  const last = toks[toks.length - 1];
  const out = [];
  for (const lot of lots) {
    for (const b of lot.buyers || []) {
      const bn = compact(b.name);
      if (bn && bn.includes(first) && bn.includes(last)) {
        out.push({ lot, role: b.role });
        break;
      }
    }
  }
  return out;
}

// Prepare a Mongoose lot doc for the pure matchers above: flatten the bits they
// read and keep a handle back to the doc so the caller can save it.
function prepLotForMatch(doc) {
  return {
    doc,
    lotNumber: doc.lotNumber,
    projectName: doc.project?.name || '',
    buyers: doc.buyers || [],
  };
}

// Pick the single best lot for an unmatched occurrence using the typed
// project/lot answer first, then the buyer name. Only returns a match when the
// signal is unambiguous (exactly one candidate). `prepared` is an array of
// prepLotForMatch() results. Returns { lot, method, role } or null. Pure.
function matchUnmatchedOccurrence(occ, prepared) {
  const byAnswer = matchLotsByAnswer(extractAnswerText(occ), prepared);
  if (byAnswer.length === 1) {
    return { lot: byAnswer[0].doc, method: 'project/lot answer', role: '' };
  }
  const byName = matchLotsByName(occ, prepared);
  if (byName.length === 1) {
    return { lot: byName[0].lot.doc, method: 'buyer name', role: byName[0].role };
  }
  return null;
}

// Walk every event, fetch its invitees, and index them by lowercased email →
// [occurrence]. Shared by syncAll and the reconcile script.
async function collectOccurrences(events) {
  const emailOccurrences = new Map();
  for (const ev of events) {
    let invitees = [];
    try {
      invitees = await listInvitees(ev.uri);
    } catch (err) {
      console.warn('[calendly] invitees fetch failed', ev.uri, err.message);
    }
    for (const inv of invitees) {
      const email = normalizeEmail(inv.email);
      if (!email) continue;
      const qa = Array.isArray(inv.questions_and_answers)
        ? inv.questions_and_answers.map((q) => ({ question: q.question || '', answer: q.answer || '' }))
        : [];
      const entry = {
        eventUri: ev.uri,
        eventName: ev.name,
        startTime: ev.start_time,
        endTime: ev.end_time,
        location: ev.location?.location || ev.location?.join_url || '',
        inviteeName: inv.name || '',
        inviteeFirstName: inv.first_name || '',
        inviteeLastName: inv.last_name || '',
        inviteeStatus: inv.status,
        // When the invitee booked — tells a new appointment apart from an old
        // duplicate on a lot that's already completed.
        bookedAt: inv.created_at || null,
        rescheduleUrl: inv.reschedule_url || '',
        cancelUrl: inv.cancel_url || '',
        // What the invitee typed into the booking questions (e.g. the
        // "project name and lot number" prompt). Used as a matching signal when
        // their email isn't on any lot.
        questionsAndAnswers: qa,
        answerText: qa.map((q) => q.answer).filter(Boolean).join(' '),
      };
      const arr = emailOccurrences.get(email) || [];
      arr.push(entry);
      emailOccurrences.set(email, arr);
    }
  }
  return emailOccurrences;
}

// Rebuild an occurrence (the shape the matchers/buildLotCalendlyEvent expect)
// from a stored CalendlyUnmatch row. Lets queued rows be re-matched straight
// from the DB — the event may have fallen out of the poller's sync window, so
// re-fetching it from the Calendly API isn't an option. Pure.
function occurrenceFromUnmatch(row) {
  return {
    eventUri: row.eventUri || '',
    eventName: row.eventName || '',
    startTime: row.eventStartTime || null,
    endTime: null,
    location: '',
    inviteeName: row.inviteeName || '',
    inviteeFirstName: row.inviteeFirstName || '',
    inviteeLastName: row.inviteeLastName || '',
    inviteeStatus: row.inviteeStatus || '',
    rescheduleUrl: '',
    cancelUrl: '',
    answerText: row.answer || '',
  };
}

// Re-match every queued 'unmatched' Calendly invitee against the CURRENT
// database. syncAll only resolves queue rows whose invitee reappears inside
// its sync window (30 days back), so a buyer imported AFTER their event synced
// — e.g. after the DB was wiped and re-seeded — stays "unmatched" forever even
// though their email is now on a lot. This walks the queue itself, no Calendly
// API needed: email → lot buyers first, then the typed project/lot answer,
// then the buyer name (unambiguous hits only, same rules as syncAll).
//
// Matched lots follow reconcileTargetStatus: 'scheduled' when the appointment
// is upcoming, 'completed' when it has already passed; opted_out lots keep
// their status but their queue rows still resolve to 'mapped'.
//
// With `ignoreStalePast`, rows that STILL match nothing and whose event has
// already passed are marked 'ignored' — they reference data that no longer
// exists (pre-wipe projects), so they can never auto-match and only clog the
// manual-mapping queue.
async function rematchUnmatchedQueue({ dryRun = false, ignoreStalePast = false, now = Date.now() } = {}) {
  const rows = await CalendlyUnmatch.find({ status: 'unmatched' });

  // Group by invitee — one person can have several queued events; they all
  // resolve to the same lot, with the most recent event attached to it.
  const byEmail = new Map();
  for (const row of rows) {
    const email = normalizeEmail(row.inviteeEmail);
    if (!email) continue;
    const arr = byEmail.get(email) || [];
    arr.push(row);
    byEmail.set(email, arr);
  }

  const stats = {
    rows: rows.length,
    invitees: byEmail.size,
    mappedByEmail: 0,
    mappedBySignal: 0,
    lotsScheduled: 0,
    lotsCompleted: 0,
    ignoredStalePast: 0,
    stillUnmatched: 0,
  };
  const changes = [];

  // Candidates for the answer/name passes — same restriction as syncAll: a
  // fuzzy signal must never steal a lot that is already scheduled/completed/
  // opted_out. Loaded once; email matches query directly instead.
  const candidates = await Lot.find({ status: { $in: ['pending', 'contacted'] } }).populate(
    'project',
    'name'
  );
  const prepared = candidates.map(prepLotForMatch);
  const usedLotIds = new Set();
  const matchedEmails = new Set();

  for (const [email, entries] of byEmail) {
    // Most recent event carries the appointment we attach to the lot.
    entries.sort((a, b) => new Date(b.eventStartTime || 0) - new Date(a.eventStartTime || 0));
    const occ = occurrenceFromUnmatch(entries[0]);

    // Pass 1 — email. The buyer may have been imported after the event synced.
    let lots = await Lot.find({ 'buyers.email': email }).populate('project', 'name');
    let method = 'email';
    let role = '';
    if (lots.length) {
      role = (lots[0].buyers.find((b) => normalizeEmail(b.email) === email) || {}).role || '';
    } else {
      // Pass 2 — the typed project/lot answer, then the buyer name.
      const m = matchUnmatchedOccurrence(occ, prepared);
      if (m && !usedLotIds.has(String(m.lot._id))) {
        lots = [m.lot];
        method = m.method;
        role = m.role;
        usedLotIds.add(String(m.lot._id));
      }
    }

    if (!lots.length) {
      stats.stillUnmatched += entries.length;
      continue;
    }

    matchedEmails.add(email);
    if (method === 'email') stats.mappedByEmail += entries.length;
    else stats.mappedBySignal += entries.length;

    for (const lot of lots) {
      const target = reconcileTargetStatus(lot.status, occ, now);
      if (target === null) continue; // opted_out — leave the lot alone entirely
      // Never replace a newer appointment already on the lot with an older one.
      const existingStart = lot.calendlyEvent?.startTime
        ? new Date(lot.calendlyEvent.startTime).getTime()
        : 0;
      const occStart = occ.startTime ? new Date(occ.startTime).getTime() : 0;
      const attach =
        !lot.calendlyEventUri || lot.calendlyEventUri === occ.eventUri || occStart >= existingStart;
      const statusChanges = target !== lot.status;
      const uriChanges = attach && lot.calendlyEventUri !== occ.eventUri;
      if (!statusChanges && !uriChanges) continue;

      if (statusChanges) {
        if (target === 'completed') stats.lotsCompleted += 1;
        else stats.lotsScheduled += 1;
      }
      changes.push({
        email,
        method,
        lot: lot.lotNumber,
        project: lot.project?.name || '',
        from: lot.status,
        to: target,
        when: occ.startTime
          ? new Date(occ.startTime).toISOString().slice(0, 16).replace('T', ' ')
          : '—',
      });
      if (dryRun) continue;

      const priorStatus = lot.status;
      lot.status = target;
      if (attach) {
        lot.calendlyEventUri = occ.eventUri || lot.calendlyEventUri;
        lot.calendlyEvent = buildLotCalendlyEvent(occ, email, role);
        lot.calendlyWarning = '';
      }
      await lot.save();

      const projectId = lot.project?._id || lot.project;
      await MessageLog.create({
        project: projectId,
        lot: lot._id,
        type: 'calendly',
        direction: 'in',
        to: email,
        subject: occ.eventName || 'Calendly event (queue re-match)',
        body: `Re-matched queued invitee ${email} to lot ${lot.lotNumber} by ${method} → ${lot.status} (event ${occ.eventUri})`,
        status: 'received',
        providerId: occ.eventUri,
        sentAt: new Date(),
      });
      if (priorStatus !== lot.status) {
        await logStatusChange({
          lot,
          project: projectId,
          fromStatus: priorStatus,
          toStatus: lot.status,
          actor: 'calendly_sync',
          message: `Calendly queue re-match: ${email} → ${occ.eventName || 'event'} by ${method}.`,
        });
      }
    }

    if (!dryRun) {
      await CalendlyUnmatch.updateMany(
        { _id: { $in: entries.map((e) => e._id) } },
        { $set: { status: 'mapped', mappedLot: lots[0]._id, mappedAt: new Date(), matchMethod: method } }
      );
    }
  }

  // Cleanup pass: past events that still match nothing reference data that no
  // longer exists — mark them ignored so the manual queue only shows rows a
  // human can actually act on.
  if (ignoreStalePast) {
    for (const [email, entries] of byEmail) {
      if (matchedEmails.has(email)) continue;
      for (const entry of entries) {
        if (!entry.eventStartTime || new Date(entry.eventStartTime).getTime() > now) continue;
        stats.ignoredStalePast += 1;
        stats.stillUnmatched -= 1;
        if (!dryRun) {
          await CalendlyUnmatch.updateOne(
            { _id: entry._id },
            { $set: { status: 'ignored', lastSeenAt: new Date() } }
          );
        }
      }
    }
  }

  return { stats, changes };
}

// Keep a row on the Calendly page for a booking that matched a lot, so it shows
// under Matched with how it matched and, when the lot didn't take it, why. A
// row someone ignored stays ignored; a hand mapping keeps saying "by hand".
async function recordInvitee(occ, email, { lotId, method, note = '' }) {
  if (!occ?.eventUri || !email || !lotId) return;
  const existing = await CalendlyUnmatch.findOne({ eventUri: occ.eventUri, inviteeEmail: email })
    .select('status matchMethod')
    .lean();
  if (existing?.status === 'ignored') return;
  const set = {
    status: 'mapped',
    mappedLot: lotId,
    note,
    lastSeenAt: new Date(),
    eventName: occ.eventName || '',
    eventStartTime: occ.startTime ? new Date(occ.startTime) : null,
    inviteeStatus: occ.inviteeStatus || '',
    answer: occ.answerText || '',
    inviteeName: occ.inviteeName || '',
    inviteeFirstName: occ.inviteeFirstName || '',
    inviteeLastName: occ.inviteeLastName || '',
  };
  if (!(existing?.status === 'mapped' && existing.matchMethod === 'manual')) set.matchMethod = method;
  if (existing?.status !== 'mapped') set.mappedAt = new Date();
  await CalendlyUnmatch.updateOne(
    { eventUri: occ.eventUri, inviteeEmail: email },
    { $set: set },
    { upsert: true }
  );
}

// Record every booking a lot's buyers hold. `held` is [{ occ, email }].
// Returns how many UPCOMING bookings the lot didn't take (for the sync
// summary; past ones the lot moved on from aren't news).
async function recordLotInvitees(lot, held, method, timeZone, now = Date.now()) {
  let notTaken = 0;
  for (const { occ, email } of held) {
    const note = lotInviteeNote(lot, occ, timeZone);
    if (note && !eventHasEnded(occ, now)) notTaken += 1;
    try {
      await recordInvitee(occ, email, { lotId: lot._id, method, note });
    } catch (err) {
      console.warn('[calendly] could not record matched invitee', email, err.message);
    }
  }
  return notTaken;
}

// Sync the single owner's Calendly events: pull scheduled_events, match
// invitees to lot buyers by email, flip matches to 'scheduled'. Anything
// unmatched goes into CalendlyUnmatch for manual mapping.
async function syncAll() {
  const c = client();
  if (!c) return { ok: false, message: 'Calendly not configured (missing CALENDLY_TOKEN)' };

  const setting = await Setting.getSingleton();
  const userUri = setting.owner?.calendlyUri || env.calendly.userUri;
  if (!userUri) {
    return {
      ok: false,
      message:
        'Owner Calendly URI not set. Open Settings → Owner and paste your Calendly user URI.',
    };
  }

  let events = [];
  try {
    events = await listActiveEvents(userUri);
  } catch (err) {
    setting.calendlyHealth = {
      ok: false,
      checkedAt: new Date(),
      message: err.response?.data?.message || err.message,
    };
    await setting.save();
    return { ok: false, message: err.response?.data?.message || err.message };
  }

  // Collect invitees: email → [{event info}]
  const emailOccurrences = await collectOccurrences(events);
  const timeZone = setting.aria?.timezone || 'America/New_York';

  const emails = Array.from(emailOccurrences.keys());
  const now = Date.now();
  const matchedEmails = new Set();
  // email → { lotId, method }, across both passes. Used at the end to clear
  // any stale rows this invitee left in the manual-mapping queue on a prior
  // sync.
  const matchedEmailToLot = new Map();
  const matched = [];
  const reMatched = [];
  // Matched bookings the lot didn't take (it's opted out / completed, or it
  // follows another of the buyer's bookings). Listed under Matched with why.
  let leftAsIs = 0;

  if (emails.length) {
    // Match against ALL buyer roles (buyer, coBuyer, thirdBuyer). The
    // BuyerSchema lowercases email on save, but findLotHits re-normalizes in
    // case any legacy rows have mixed-case values.
    const lots = await Lot.find({ 'buyers.email': { $in: emails } });
    for (const lot of lots) {
      const hits = findLotHits(lot, emailOccurrences);
      if (!hits.length) continue;

      // This invitee is accounted for, so it must never be flagged as
      // "unmatched" below — even when the guards that follow deliberately leave
      // the lot's status untouched.
      for (const h of hits) {
        matchedEmails.add(h.email.toLowerCase());
        matchedEmailToLot.set(h.email.toLowerCase(), { lotId: lot._id, method: 'email' });
      }

      // Every booking the lot's buyers hold, and the one the lot should follow:
      // the next one coming up, not simply the first Calendly listed.
      const held = hits.flatMap((h) => h.occurrences.map((occ) => ({ occ, email: h.email, role: h.role })));
      const primary = pickPrimaryOccurrence(held.map((x) => x.occ), now);
      const holder = held.find((x) => x.occ === primary) || held[0];

      // Never override an opt-out. A completed lot stays completed: a Calendly
      // event that has already happened STILL reports status=active, and
      // reverting on it would fight the completion tracker every run. The one
      // exception is a new appointment booked after the last one ended.
      const reopen = lot.status === 'completed' && shouldReopenCompleted(lot, primary, now);
      if (lot.status === 'opted_out' || (lot.status === 'completed' && !reopen)) {
        leftAsIs += await recordLotInvitees(lot, held, 'email', timeZone, now);
        continue;
      }

      const dupWarning = buildDuplicateWarning(
        held.map((x) => x.occ),
        now,
        timeZone
      );
      const multi = Boolean(dupWarning);
      const alreadyMatchedSameEvent =
        lot.calendlyEventUri && lot.calendlyEventUri === primary.eventUri;

      // Already scheduled against this exact event → nothing changed. Skip the
      // save + activity log entirely so the poll doesn't churn updatedAt or
      // spam the feed every cycle. The duplicate warning is the one thing that
      // can still move (a colliding booking got canceled or has passed), so
      // refresh it quietly when it differs.
      if (alreadyMatchedSameEvent && lot.status === 'scheduled') {
        if ((lot.calendlyWarning || '') !== dupWarning) {
          lot.calendlyWarning = dupWarning;
          await lot.save();
        }
        reMatched.push({ lotId: String(lot._id), email: holder.email });
        leftAsIs += await recordLotInvitees(lot, held, 'email', timeZone, now);
        continue;
      }

      const priorStatus = lot.status;
      lot.status = 'scheduled';
      lot.calendlyEventUri = primary.eventUri || lot.calendlyEventUri;
      lot.calendlyWarning = dupWarning;
      lot.calendlyEvent = buildLotCalendlyEvent(primary, holder.email, holder.role);
      await lot.save();

      await MessageLog.create({
        project: lot.project,
        lot: lot._id,
        type: 'calendly',
        direction: 'in',
        to: holder.email,
        subject: primary.eventName || 'Calendly event',
        body: `Matched invitee ${holder.email} (${holder.role}) in event ${primary.eventUri}`,
        status: 'received',
        providerId: primary.eventUri,
        sentAt: new Date(),
      });
      if (priorStatus !== 'scheduled') {
        await logStatusChange({
          lot,
          project: lot.project,
          fromStatus: priorStatus,
          toStatus: 'scheduled',
          actor: 'calendly_sync',
          message:
            priorStatus === 'completed'
              ? `Calendly: ${holder.email} booked a new appointment (${formatWhen(primary.startTime, timeZone)}) after the last one.`
              : `Calendly auto-matched ${holder.email} to ${primary.eventName || 'event'}.`,
        });
      }
      matched.push({ lotId: String(lot._id), email: holder.email, multi });
      leftAsIs += await recordLotInvitees(lot, held, 'email', timeZone, now);
    }
  }

  // Pass 2: invitees whose email isn't on any lot. Auto-schedule a UNIQUE
  // pending/contacted lot using the project + lot number they typed into the
  // booking question, then their buyer name. Lower confidence than email, so we
  // only act on an unambiguous hit and never touch a lot that's already
  // scheduled / completed / opted_out.
  let signalMatched = 0;
  const unresolved = emails.filter((e) => !matchedEmails.has(e));
  if (unresolved.length) {
    const candidates = await Lot.find({ status: { $in: ['pending', 'contacted'] } }).populate(
      'project',
      'name'
    );
    const prepared = candidates.map(prepLotForMatch);
    // Guard against two different unknown-email invitees both resolving to the
    // same lot in one run — the first wins; the rest stay unmatched for manual
    // review rather than silently overwriting each other.
    const usedLotIds = new Set();
    for (const email of unresolved) {
      const occurrences = emailOccurrences.get(email) || [];
      // The booking we'll attach to the lot: the next one coming up, else the
      // most recent.
      const occ = pickPrimaryOccurrence(occurrences, now);
      if (!occ) continue;
      const m = matchUnmatchedOccurrence(occ, prepared);
      if (!m) continue;
      const lot = m.lot;
      if (usedLotIds.has(String(lot._id))) continue;
      usedLotIds.add(String(lot._id));

      matchedEmails.add(email);
      matchedEmailToLot.set(email, { lotId: lot._id, method: m.method });

      const priorStatus = lot.status;
      lot.status = 'scheduled';
      lot.calendlyEventUri = occ.eventUri || lot.calendlyEventUri;
      lot.calendlyWarning = '';
      lot.calendlyEvent = buildLotCalendlyEvent(occ, email, m.role);
      await lot.save();

      const projectId = lot.project?._id || lot.project;
      await MessageLog.create({
        project: projectId,
        lot: lot._id,
        type: 'calendly',
        direction: 'in',
        to: email,
        subject: occ.eventName || 'Calendly event',
        body: `Matched invitee ${email} to lot ${lot.lotNumber} by ${m.method} (answer: "${extractAnswerText(occ)}")`,
        status: 'received',
        providerId: occ.eventUri,
        sentAt: new Date(),
      });
      await logStatusChange({
        lot,
        project: projectId,
        fromStatus: priorStatus,
        toStatus: 'scheduled',
        actor: 'calendly_sync',
        message: `Calendly matched ${email} to ${occ.eventName || 'event'} by ${m.method}.`,
      });
      matched.push({ lotId: String(lot._id), email, method: m.method });
      signalMatched += 1;
      leftAsIs += await recordLotInvitees(
        lot,
        occurrences.map((o) => ({ occ: o, email })),
        m.method,
        timeZone,
        now
      );
    }
  }

  // Anyone we matched (either pass) may still have stale rows in the
  // manual-mapping queue from an earlier sync — resolve them so the list
  // reflects reality (they show under "Mapped", linked to the lot).
  for (const [email, { lotId, method }] of matchedEmailToLot) {
    await CalendlyUnmatch.updateMany(
      { inviteeEmail: email, status: 'unmatched' },
      { $set: { status: 'mapped', mappedLot: lotId, mappedAt: new Date(), matchMethod: method } }
    );
  }

  // Persist unmatched invitees for manual mapping in the UI
  let unmatchedCount = 0;
  for (const [email, occurrences] of emailOccurrences) {
    if (matchedEmails.has(email)) continue;
    for (const occ of occurrences) {
      await CalendlyUnmatch.updateOne(
        { eventUri: occ.eventUri, inviteeEmail: email },
        {
          // Refresh the typed answer + name on every sync so existing rows get
          // backfilled and the UI can show what the invitee entered.
          $set: {
            lastSeenAt: new Date(),
            answer: occ.answerText || '',
            inviteeName: occ.inviteeName || '',
            inviteeFirstName: occ.inviteeFirstName || '',
            inviteeLastName: occ.inviteeLastName || '',
          },
          $setOnInsert: {
            eventUri: occ.eventUri,
            eventName: occ.eventName || '',
            eventStartTime: occ.startTime ? new Date(occ.startTime) : null,
            inviteeEmail: email,
            inviteeStatus: occ.inviteeStatus || '',
            status: 'unmatched',
          },
        },
        { upsert: true }
      );
      unmatchedCount += 1;
    }
  }

  // Self-heal the manual-mapping queue: rows whose invitee now matches data
  // imported AFTER the row was created. Their event may have left the sync
  // window entirely, so the passes above will never see that email again —
  // without this, a row stays "unmatched" forever even though its email is
  // right there on a lot.
  let queueRematch = { stats: {} };
  try {
    queueRematch = await rematchUnmatchedQueue();
  } catch (err) {
    console.warn('[calendly] queue re-match failed', err.message);
  }

  setting.lastCalendlySync = new Date();
  setting.calendlyHealth = {
    ok: true,
    checkedAt: new Date(),
    message: `Sync ran: ${events.length} events, ${emails.length} invitees`,
  };
  await setting.save();

  return {
    ok: true,
    events: events.length,
    emailsSeen: emails.length,
    matched,
    bySignal: signalMatched,
    reMatched: reMatched.length,
    leftAsIs,
    unmatched: unmatchedCount,
    queueRematched: queueRematch.stats,
  };
}

// Handle a single webhook payload from Calendly. The route forwards both
// invitee.created and invitee.canceled events here.
async function handleWebhook(payload) {
  const webhookType = payload?.event || payload?.type || '';
  const invitee = payload?.payload || {};
  const email = normalizeEmail(invitee.email);
  const eventUri = invitee.event || payload?.payload?.scheduled_event?.uri || '';
  const ev = payload?.payload?.scheduled_event || {};
  if (!email) return { matched: 0 };

  // A cancellation must NOT flip the lot to scheduled — revert it instead.
  if (webhookType.includes('cancel')) {
    return handleCancellation({ email, eventUri, invitee });
  }

  // The booking in the shape the poll's matchers and the Calendly page use.
  const qa = Array.isArray(invitee.questions_and_answers)
    ? invitee.questions_and_answers.map((q) => ({ question: q.question || '', answer: q.answer || '' }))
    : [];
  const occ = {
    eventUri,
    eventName: ev.name || '',
    startTime: ev.start_time,
    endTime: ev.end_time,
    location: ev.location?.location || ev.location?.join_url || '',
    inviteeName: invitee.name || '',
    inviteeFirstName: invitee.first_name || '',
    inviteeLastName: invitee.last_name || '',
    inviteeStatus: invitee.status || '',
    bookedAt: invitee.created_at || null,
    rescheduleUrl: invitee.reschedule_url || '',
    cancelUrl: invitee.cancel_url || '',
    questionsAndAnswers: qa,
    answerText: qa.map((q) => q.answer).filter(Boolean).join(' '),
  };
  const timeZone = (await Setting.getSingleton()).aria?.timezone || 'America/New_York';

  const lots = await Lot.find({ 'buyers.email': email });
  for (const lot of lots) {
    // Respect an explicit opt-out; never resurrect that lot from a booking.
    if (lot.status === 'opted_out') {
      await recordLotInvitees(lot, [{ occ, email }], 'email', timeZone);
      continue;
    }

    const alreadyMatchedSameEvent =
      lot.calendlyEventUri && eventUri && lot.calendlyEventUri === eventUri;

    const matchedRole = (lot.buyers.find((b) => normalizeEmail(b.email) === email) || {}).role || '';

    const priorStatus = lot.status;
    lot.status = 'scheduled';
    lot.calendlyEventUri = eventUri || lot.calendlyEventUri;
    lot.calendlyEvent = {
      name: ev.name || invitee.name || '',
      startTime: ev.start_time ? new Date(ev.start_time) : lot.calendlyEvent?.startTime || null,
      endTime: ev.end_time ? new Date(ev.end_time) : lot.calendlyEvent?.endTime || null,
      inviteeName: invitee.name || lot.calendlyEvent?.inviteeName || '',
      inviteeEmail: email,
      inviteeStatus: invitee.status || lot.calendlyEvent?.inviteeStatus || '',
      matchedBuyerRole: matchedRole,
      location: ev.location?.location || ev.location?.join_url || lot.calendlyEvent?.location || '',
      rescheduleUrl: invitee.reschedule_url || lot.calendlyEvent?.rescheduleUrl || '',
      cancelUrl: invitee.cancel_url || lot.calendlyEvent?.cancelUrl || '',
      lastSyncedAt: new Date(),
    };
    await lot.save();

    await recordLotInvitees(lot, [{ occ, email }], 'email', timeZone);

    if (!alreadyMatchedSameEvent) {
      await MessageLog.create({
        project: lot.project,
        lot: lot._id,
        type: 'calendly',
        direction: 'in',
        to: email,
        subject: invitee.name || 'Calendly invitee.created',
        body: JSON.stringify(invitee).slice(0, 2000),
        status: 'received',
        providerId: eventUri,
        sentAt: new Date(),
      });
      if (priorStatus !== 'scheduled') {
        await logStatusChange({
          lot,
          project: lot.project,
          fromStatus: priorStatus,
          toStatus: 'scheduled',
          actor: 'calendly_sync',
          message: `Calendly webhook matched ${email}.`,
        });
      }
    }
  }

  if (lots.length === 0 && eventUri) {
    // No email match — try the project/lot the invitee typed, then their name.
    const candidates = await Lot.find({ status: { $in: ['pending', 'contacted'] } }).populate(
      'project',
      'name'
    );
    const m = matchUnmatchedOccurrence(occ, candidates.map(prepLotForMatch));
    if (m) {
      const lot = m.lot;
      const priorStatus = lot.status;
      lot.status = 'scheduled';
      lot.calendlyEventUri = eventUri || lot.calendlyEventUri;
      lot.calendlyWarning = '';
      lot.calendlyEvent = buildLotCalendlyEvent(occ, email, m.role);
      await lot.save();

      const projectId = lot.project?._id || lot.project;
      await MessageLog.create({
        project: projectId,
        lot: lot._id,
        type: 'calendly',
        direction: 'in',
        to: email,
        subject: occ.eventName || 'Calendly invitee.created',
        body: `Webhook matched ${email} to lot ${lot.lotNumber} by ${m.method} (answer: "${extractAnswerText(occ)}")`,
        status: 'received',
        providerId: eventUri,
        sentAt: new Date(),
      });
      if (priorStatus !== 'scheduled') {
        await logStatusChange({
          lot,
          project: projectId,
          fromStatus: priorStatus,
          toStatus: 'scheduled',
          actor: 'calendly_sync',
          message: `Calendly webhook matched ${email} by ${m.method}.`,
        });
      }
      // Clear any stale queue rows for this invitee, and list this booking
      // under Matched.
      await CalendlyUnmatch.updateMany(
        { inviteeEmail: email, status: 'unmatched' },
        { $set: { status: 'mapped', mappedLot: lot._id, mappedAt: new Date(), matchMethod: m.method } }
      );
      await recordLotInvitees(lot, [{ occ, email }], m.method, timeZone);
      return { matched: 1, method: m.method };
    }

    await CalendlyUnmatch.updateOne(
      { eventUri, inviteeEmail: email },
      {
        $set: {
          lastSeenAt: new Date(),
          answer: occ.answerText || '',
          inviteeName: invitee.name || '',
          inviteeFirstName: invitee.first_name || '',
          inviteeLastName: invitee.last_name || '',
        },
        $setOnInsert: {
          eventUri,
          eventName: occ.eventName || '',
          eventStartTime: ev.start_time ? new Date(ev.start_time) : null,
          inviteeEmail: email,
          inviteeStatus: invitee.status || '',
          status: 'unmatched',
        },
      },
      { upsert: true }
    );
  }

  return { matched: lots.length };
}

// Revert a lot that was scheduled because of a now-cancelled Calendly event so
// it re-enters the follow-up flow. We act ONLY on the lot tied to exactly this
// event URI (and only while it's still 'scheduled'). That keeps us correct for
// reschedules — Calendly fires canceled(old) + created(new), and whichever
// arrives first, the cancel only ever touches the lot still pointing at the old
// event. completed / opted_out lots and lots already moved to a new event are
// left untouched.
async function handleCancellation({ email, eventUri }) {
  if (!eventUri) return { matched: 0, canceled: 0 };

  const lots = await Lot.find({ 'buyers.email': email, calendlyEventUri: eventUri });
  let reverted = 0;
  for (const lot of lots) {
    if (lot.status !== 'scheduled') continue; // only un-schedule a scheduled lot

    lot.status = 'contacted';
    // Clear the appointment so the "scheduled" card disappears from the lot;
    // the cancellation stays recorded in the activity timeline below.
    lot.calendlyEventUri = '';
    lot.calendlyWarning = '';
    lot.calendlyEvent = buildLotCalendlyEvent({}, '', '');
    await lot.save();

    await MessageLog.create({
      project: lot.project,
      lot: lot._id,
      type: 'calendly',
      direction: 'in',
      to: email,
      subject: 'Calendly appointment canceled',
      body: `Invitee ${email} canceled event ${eventUri}`,
      status: 'received',
      providerId: eventUri,
      sentAt: new Date(),
    });
    await logStatusChange({
      lot,
      project: lot.project,
      fromStatus: 'scheduled',
      toStatus: 'contacted',
      actor: 'calendly_sync',
      message: `Calendly appointment canceled by ${email}.`,
    });
    reverted += 1;
  }

  // Mark any matching unmatched-queue rows resolved so the cancelled event
  // doesn't linger in the "needs mapping" list.
  await CalendlyUnmatch.updateOne(
    { eventUri, inviteeEmail: email },
    { $set: { status: 'ignored', note: 'The invitee canceled this booking.', lastSeenAt: new Date() } }
  ).catch(() => {});

  return { matched: lots.length, canceled: reverted };
}

module.exports = {
  verifyCalendly,
  syncAll,
  handleWebhook,
  // availability + booking (Aria phone tools)
  resolveEventTypeUri,
  resolveTimezone,
  formatSlotLabel,
  listAvailableTimes,
  primeAvailability,
  buildAvailabilityWindows,
  clearAvailabilityCache,
  lastKnownAvailability,
  // Tests reach in to backdate entries; nothing in the app uses this.
  __availabilityCacheForTests: () => availabilityCache,
  createSchedulingLink,
  bookOnCalendly,
  getEventType,
  listEventTypes,
  // exported for the reconcile script + unit tests
  listEvents,
  listInvitees,
  collectOccurrences,
  occurrenceFromUnmatch,
  rematchUnmatchedQueue,
  findLotHits,
  pickPrimaryOccurrence,
  shouldReopenCompleted,
  lotInviteeNote,
  buildLotCalendlyEvent,
  eventHasEnded,
  buildDuplicateWarning,
  formatWhen,
  reconcileTargetStatus,
  normalizeEmail,
  // booking location helpers (unit-tested)
  eventTypeLocations,
  buildLocation,
  normalizeKind,
  // matching helpers (project/lot answer + buyer name)
  normalizeText,
  compact,
  tokenize,
  extractAnswerText,
  matchLotsByAnswer,
  matchLotsByName,
  matchUnmatchedOccurrence,
  prepLotForMatch,
};
