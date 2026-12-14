/**
 * Pure-function tests for the Calendly matching/decision helpers.
 * No DB or network — run with: npm run test:calendly  (from server/)
 *
 * These lock in the fixes for the two big "auto appointment check" bugs:
 *   1. Past events (Calendly still reports status=active) must resolve to
 *      'completed', not bounce a finished lot back to 'scheduled'.
 *   2. Opted-out lots are never overridden.
 */
const assert = require('assert');
const {
  normalizeEmail,
  eventHasEnded,
  reconcileTargetStatus,
  findLotHits,
  buildLotCalendlyEvent,
  matchLotsByAnswer,
  matchLotsByName,
  matchUnmatchedOccurrence,
  prepLotForMatch,
  occurrenceFromUnmatch,
  pickPrimaryOccurrence,
  shouldReopenCompleted,
  lotInviteeNote,
  eventTypeLocations,
  buildLocation,
  normalizeKind,
} = require('../../services/calendly');

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const HOUR = 3600 * 1000;
const now = Date.parse('2026-05-30T12:00:00Z');
const past = new Date(now - 48 * HOUR).toISOString();
const future = new Date(now + 48 * HOUR).toISOString();

console.log('normalizeEmail');
t('lowercases and trims', () => {
  assert.strictEqual(normalizeEmail('  Foo@Bar.COM '), 'foo@bar.com');
});
t('handles null/undefined', () => {
  assert.strictEqual(normalizeEmail(null), '');
  assert.strictEqual(normalizeEmail(undefined), '');
});

console.log('eventHasEnded');
t('past event (by end_time) has ended', () => {
  assert.strictEqual(eventHasEnded({ end_time: past }, now), true);
});
t('future event has not ended', () => {
  assert.strictEqual(eventHasEnded({ end_time: future }, now), false);
});
t('falls back to start_time when end_time missing', () => {
  assert.strictEqual(eventHasEnded({ start_time: past }, now), true);
  assert.strictEqual(eventHasEnded({ start_time: future }, now), false);
});
t('camelCase fields (stored Date) also work', () => {
  assert.strictEqual(eventHasEnded({ endTime: new Date(now - HOUR) }, now), true);
});
t('no time info → not ended (safe default)', () => {
  assert.strictEqual(eventHasEnded({}, now), false);
});

console.log('reconcileTargetStatus');
t('upcoming appointment → scheduled', () => {
  assert.strictEqual(reconcileTargetStatus('pending', { start_time: future }, now), 'scheduled');
  assert.strictEqual(reconcileTargetStatus('contacted', { end_time: future }, now), 'scheduled');
});
t('past appointment → completed (THE missed-appointment case)', () => {
  assert.strictEqual(reconcileTargetStatus('contacted', { end_time: past }, now), 'completed');
  assert.strictEqual(reconcileTargetStatus('scheduled', { start_time: past }, now), 'completed');
});
t('opted_out is never overridden', () => {
  assert.strictEqual(reconcileTargetStatus('opted_out', { start_time: future }, now), null);
  assert.strictEqual(reconcileTargetStatus('opted_out', { end_time: past }, now), null);
});
t('a completed lot with a future re-booking flips back to scheduled', () => {
  assert.strictEqual(reconcileTargetStatus('completed', { start_time: future }, now), 'scheduled');
});

console.log('findLotHits');
t('matches buyers across all roles, case-insensitively', () => {
  const occ = new Map([['jane@x.com', [{ eventUri: 'e1' }]]]);
  const lot = {
    buyers: [
      { role: 'buyer', email: 'NoMatch@x.com', name: 'A' },
      { role: 'coBuyer', email: 'JANE@x.com', name: 'Jane' },
    ],
  };
  const hits = findLotHits(lot, occ);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].role, 'coBuyer');
  assert.strictEqual(hits[0].email, 'jane@x.com');
});
t('no buyers / empty emails → no hits, no throw', () => {
  assert.deepStrictEqual(findLotHits({}, new Map()), []);
  assert.deepStrictEqual(findLotHits({ buyers: [{ role: 'buyer', email: '' }] }, new Map()), []);
});

console.log('buildLotCalendlyEvent');
t('maps occurrence + email/role into the lot subdocument shape', () => {
  const occ = {
    eventName: 'Walkthrough',
    startTime: future,
    endTime: null,
    inviteeName: 'Jane',
    inviteeStatus: 'active',
    location: 'Zoom',
    rescheduleUrl: 'r',
    cancelUrl: 'c',
  };
  const ev = buildLotCalendlyEvent(occ, 'jane@x.com', 'coBuyer');
  assert.strictEqual(ev.name, 'Walkthrough');
  assert.strictEqual(ev.inviteeEmail, 'jane@x.com');
  assert.strictEqual(ev.matchedBuyerRole, 'coBuyer');
  assert.ok(ev.startTime instanceof Date);
  assert.strictEqual(ev.endTime, null);
  assert.ok(ev.lastSyncedAt instanceof Date);
});

// A prepared lot, as prepLotForMatch() would produce. `doc.tag` just lets the
// assertions identify which lot came back.
const prep = (projectName, lotNumber, buyers = []) => ({
  doc: { tag: `${projectName}/${lotNumber}` },
  lotNumber,
  projectName,
  buyers,
});

console.log('matchLotsByAnswer (typed project + lot number)');
t('matches when project AND lot number both appear (the "B2 - END Unit 6" case)', () => {
  const lots = [prep('B2', 'END Unit 6'), prep('A1', '12')];
  const hits = matchLotsByAnswer('B2 - END Unit 6', lots);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].projectName, 'B2');
});
t('requires BOTH signals — project name alone is not enough', () => {
  assert.deepStrictEqual(matchLotsByAnswer('B2 only', [prep('B2', '99')]), []);
});
t('short numeric lot numbers match as a whole token, not a substring', () => {
  assert.strictEqual(matchLotsByAnswer('B2 - 16', [prep('B2', '6')]).length, 0); // "6" ≠ "16"
  assert.strictEqual(matchLotsByAnswer('B2 - 6', [prep('B2', '6')]).length, 1);
});
t('ignores spacing/punctuation differences', () => {
  assert.strictEqual(matchLotsByAnswer('project b2, lot 12b', [prep('B2', '12-B')]).length, 1);
});
t('empty answer matches nothing', () => {
  assert.deepStrictEqual(matchLotsByAnswer('', [prep('B2', '6')]), []);
});

console.log('matchLotsByName (invitee first + last vs buyer names)');
t('matches a buyer name containing both first and last name', () => {
  const occ = { inviteeFirstName: 'John', inviteeLastName: 'Smith' };
  const hits = matchLotsByName(occ, [prep('P', '1', [{ role: 'buyer', name: 'John Smith' }])]);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].role, 'buyer');
});
t('a lone first name is too weak to match', () => {
  const occ = { inviteeName: 'Azhar' };
  assert.deepStrictEqual(matchLotsByName(occ, [prep('P', '1', [{ role: 'buyer', name: 'Azhar Ali' }])]), []);
});
t('falls back to splitting the full name when first/last are absent', () => {
  const occ = { inviteeName: 'Jane Doe' };
  const hits = matchLotsByName(occ, [prep('P', '1', [{ role: 'coBuyer', name: 'JANE DOE and Partner' }])]);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].role, 'coBuyer');
});

console.log('matchUnmatchedOccurrence (tiered, unambiguous-only)');
t('uses the typed answer when it pins exactly one lot', () => {
  const prepared = [prep('B2', 'END Unit 6'), prep('A1', '12')];
  const m = matchUnmatchedOccurrence({ answerText: 'B2 - END Unit 6', inviteeName: 'Azhar' }, prepared);
  assert.ok(m);
  assert.strictEqual(m.method, 'project/lot answer');
  assert.strictEqual(m.lot.tag, 'B2/END Unit 6');
});
t('returns null when the answer is ambiguous (2+ lots)', () => {
  const prepared = [prep('B2', '6'), prep('B2', '6')];
  assert.strictEqual(matchUnmatchedOccurrence({ answerText: 'B2 - 6' }, prepared), null);
});
t('falls through to buyer name when the answer matches nothing', () => {
  const prepared = [prep('Z9', '1', [{ role: 'buyer', name: 'John Smith' }])];
  const occ = { answerText: 'no idea', inviteeFirstName: 'John', inviteeLastName: 'Smith' };
  const m = matchUnmatchedOccurrence(occ, prepared);
  assert.ok(m);
  assert.strictEqual(m.method, 'buyer name');
  assert.strictEqual(m.lot.tag, 'Z9/1');
});
t('returns null when nothing matches', () => {
  assert.strictEqual(matchUnmatchedOccurrence({ answerText: 'xyz', inviteeName: 'No One' }, [prep('B2', '6')]), null);
});

console.log('prepLotForMatch');
t('flattens a lot doc into the shape the matchers read', () => {
  const out = prepLotForMatch({ lotNumber: '7', project: { name: 'Maple' }, buyers: [{ name: 'X' }] });
  assert.strictEqual(out.lotNumber, '7');
  assert.strictEqual(out.projectName, 'Maple');
  assert.strictEqual(out.buyers.length, 1);
  assert.ok(out.doc);
});

console.log('occurrenceFromUnmatch (queue row → occurrence)');
t('maps a stored CalendlyUnmatch row into the occurrence shape', () => {
  const occ = occurrenceFromUnmatch({
    eventUri: 'https://api.calendly.com/scheduled_events/abc',
    eventName: 'Genius Appointment',
    eventStartTime: new Date(past),
    inviteeEmail: 'jane@x.com',
    inviteeName: 'Jane Doe',
    inviteeFirstName: 'Jane',
    inviteeLastName: 'Doe',
    inviteeStatus: 'active',
    answer: 'Stonerose, Niagara Lot 41',
  });
  assert.strictEqual(occ.eventUri, 'https://api.calendly.com/scheduled_events/abc');
  assert.strictEqual(occ.eventName, 'Genius Appointment');
  assert.strictEqual(occ.answerText, 'Stonerose, Niagara Lot 41');
  assert.strictEqual(occ.inviteeName, 'Jane Doe');
});
t('the rebuilt occurrence drives the same matchers as a live sync', () => {
  const row = { answer: 'Stonerose, Niagara Lot 41', inviteeName: 'Jane Doe' };
  const prepared = [prep('Stonerose', '41'), prep('Other', '9')];
  const m = matchUnmatchedOccurrence(occurrenceFromUnmatch(row), prepared);
  assert.ok(m);
  assert.strictEqual(m.method, 'project/lot answer');
  assert.strictEqual(m.lot.tag, 'Stonerose/41');
});
t('a past queue row resolves to completed, an upcoming one to scheduled', () => {
  assert.strictEqual(
    reconcileTargetStatus('contacted', occurrenceFromUnmatch({ eventStartTime: new Date(past) }), now),
    'completed'
  );
  assert.strictEqual(
    reconcileTargetStatus('contacted', occurrenceFromUnmatch({ eventStartTime: new Date(future) }), now),
    'scheduled'
  );
});
t('handles an empty row without throwing', () => {
  const occ = occurrenceFromUnmatch({});
  assert.strictEqual(occ.answerText, '');
  assert.strictEqual(occ.startTime, null);
});

// ---- buildDuplicateWarning: only UPCOMING, non-canceled bookings count ----
{
  const { buildDuplicateWarning } = require('../../services/calendly');
  const now = new Date('2026-09-09T12:00:00Z').getTime();
  const past = { eventUri: 'e1', startTime: '2026-09-01T14:00:00Z', endTime: '2026-09-01T15:00:00Z' };
  const soon = { eventUri: 'e2', startTime: '2026-09-12T14:00:00Z', endTime: '2026-09-12T15:00:00Z' };
  const later = { eventUri: 'e3', startTime: '2026-09-14T18:00:00Z', endTime: '2026-09-14T19:00:00Z' };
  const canceled = { eventUri: 'e4', startTime: '2026-09-20T18:00:00Z', inviteeStatus: 'canceled' };

  assert.equal(buildDuplicateWarning([past, soon], now), '', 'a past booking plus one upcoming is not a duplicate');
  assert.equal(buildDuplicateWarning([soon, canceled], now), '', 'a canceled booking is not a duplicate');
  assert.equal(buildDuplicateWarning([soon, soon], now), '', 'same event via two buyer slots counts once');
  const w = buildDuplicateWarning([later, past, soon], now, 'America/New_York');
  assert.ok(w.startsWith('Invitee has 2 upcoming Calendly bookings'), w);
  assert.ok(w.includes('Sep 12, 2026, 10:00 AM'), w);
  assert.ok(w.includes('Sep 14, 2026, 2:00 PM'), w);
  assert.ok(w.indexOf('Sep 12') < w.indexOf('Sep 14'), 'dates listed in order');
  console.log('buildDuplicateWarning: ok');
}

// ---- Which booking a lot follows, and whether a completed lot takes a new one ----
{
  console.log('pickPrimaryOccurrence');
  const now = new Date('2026-10-20T12:00:00Z').getTime();
  const past = { eventUri: 'ev/past', startTime: '2026-10-10T13:30:00Z', endTime: '2026-10-10T14:30:00Z', inviteeStatus: 'active' };
  const soon = { eventUri: 'ev/soon', startTime: '2026-10-22T13:30:00Z', endTime: '2026-10-22T14:30:00Z', inviteeStatus: 'active' };
  const later = { eventUri: 'ev/later', startTime: '2026-12-01T14:30:00Z', endTime: '2026-12-01T15:30:00Z', inviteeStatus: 'active' };
  const canceled = { eventUri: 'ev/canceled', startTime: '2026-10-21T13:30:00Z', endTime: '2026-10-21T14:30:00Z', inviteeStatus: 'canceled' };

  t('a new upcoming booking beats an older past one listed first', () => {
    assert.strictEqual(pickPrimaryOccurrence([past, later], now), later);
  });
  t('the soonest upcoming booking wins when there are several', () => {
    assert.strictEqual(pickPrimaryOccurrence([later, past, soon], now), soon);
  });
  t('with only past bookings, the most recent one', () => {
    const older = { ...past, eventUri: 'ev/older', startTime: '2026-09-25T13:30:00Z', endTime: '2026-09-25T14:30:00Z' };
    assert.strictEqual(pickPrimaryOccurrence([older, past], now), past);
  });
  t('canceled invitees are skipped unless nothing else is left', () => {
    assert.strictEqual(pickPrimaryOccurrence([canceled, later], now), later);
    assert.strictEqual(pickPrimaryOccurrence([canceled], now), canceled);
    assert.strictEqual(pickPrimaryOccurrence([], now), null);
  });

  console.log('shouldReopenCompleted');
  const completedLot = {
    status: 'completed',
    calendlyEventUri: 'ev/past',
    calendlyEvent: { startTime: new Date(past.startTime), endTime: new Date(past.endTime) },
  };
  t('a new appointment booked after the last one ended reopens the lot', () => {
    assert.strictEqual(shouldReopenCompleted(completedLot, { ...later, bookedAt: '2026-10-20T10:00:00Z' }, now), true);
  });
  t('an old duplicate booked before the last appointment does not', () => {
    assert.strictEqual(shouldReopenCompleted(completedLot, { ...later, bookedAt: '2026-10-01T10:00:00Z' }, now), false);
  });
  t('a past event (Calendly still says active) never reopens it', () => {
    assert.strictEqual(shouldReopenCompleted(completedLot, { ...past, bookedAt: '2026-10-01T10:00:00Z' }, now), false);
    const otherPast = { ...past, eventUri: 'ev/other', bookedAt: '2026-10-11T10:00:00Z', startTime: '2026-10-15T13:00:00Z', endTime: '2026-10-15T14:00:00Z' };
    assert.strictEqual(shouldReopenCompleted(completedLot, otherPast, now), false);
  });
  t('the same event, a canceled invitee, or no booking time never reopen it', () => {
    assert.strictEqual(shouldReopenCompleted({ ...completedLot, calendlyEventUri: 'ev/later' }, { ...later, bookedAt: '2026-10-20T10:00:00Z' }, now), false);
    assert.strictEqual(shouldReopenCompleted(completedLot, { ...later, inviteeStatus: 'canceled', bookedAt: '2026-10-20T10:00:00Z' }, now), false);
    assert.strictEqual(shouldReopenCompleted(completedLot, { ...later }, now), false);
  });
  t('a lot completed by hand with no appointment on record is left alone', () => {
    assert.strictEqual(shouldReopenCompleted({ status: 'completed', calendlyEventUri: '', calendlyEvent: {} }, { ...later, bookedAt: '2026-10-20T10:00:00Z' }, now), false);
  });

  console.log('lotInviteeNote');
  const scheduledLot = { lotNumber: '12', status: 'scheduled', calendlyEventUri: 'ev/soon', calendlyEvent: { startTime: new Date(soon.startTime) } };
  t('no note for the booking the lot follows', () => {
    assert.strictEqual(lotInviteeNote(scheduledLot, soon), '');
  });
  t('another booking says which one the lot follows', () => {
    assert.strictEqual(lotInviteeNote(scheduledLot, later, 'America/Toronto'), 'Lot 12 follows its Oct 22, 2026, 9:30 AM booking.');
  });
  t('completed / opted-out lots and canceled invitees say why', () => {
    assert.strictEqual(lotInviteeNote({ ...completedLot, lotNumber: '12' }, later), 'Lot 12 is completed, so it was left as is.');
    assert.strictEqual(lotInviteeNote({ ...scheduledLot, status: 'opted_out' }, soon), 'Lot 12 is opted out, so it was left as is.');
    assert.strictEqual(lotInviteeNote(scheduledLot, { ...soon, inviteeStatus: 'canceled' }), 'The invitee canceled this booking.');
  });
}
console.log('eventTypeLocations');
t('reads the real Calendly field name (locations)', () => {
  const et = { locations: [{ kind: 'physical', location: '1621 Major Mackenzie Dr E, Richmond Hill, ON L4S 0A2, Canada' }] };
  assert.strictEqual(eventTypeLocations(et).length, 1);
  assert.strictEqual(eventTypeLocations(et)[0].kind, 'physical');
});
t('falls back to legacy names and tolerates null', () => {
  assert.strictEqual(eventTypeLocations({ location_configurations: [{ kind: 'custom' }] })[0].kind, 'custom');
  assert.deepStrictEqual(eventTypeLocations(null), []);
  assert.deepStrictEqual(eventTypeLocations({}), []);
});

console.log('normalizeKind');
t('maps operator labels to Calendly kinds', () => {
  assert.strictEqual(normalizeKind('Physical'), 'physical');
  assert.strictEqual(normalizeKind('In-person'), 'physical');
  assert.strictEqual(normalizeKind('Phone call'), 'outbound_call');
  assert.strictEqual(normalizeKind('Zoom'), 'zoom_conference');
  assert.strictEqual(normalizeKind(''), '');
});

console.log('buildLocation');
const PHYSICAL_CFG = [{ kind: 'physical', location: '1621 Major Mackenzie Dr E, Richmond Hill, ON L4S 0A2, Canada' }];
t('physical: exact configured address wins over the operator-typed detail', () => {
  const loc = buildLocation(PHYSICAL_CFG, 'physical', '', '1621 Major Mackenzie Dr E, Richmond Hill, ON');
  assert.strictEqual(loc.kind, 'physical');
  // Must be Calendly's own string, or Create Invitee rejects with
  // "invalid location choice".
  assert.strictEqual(loc.location, PHYSICAL_CFG[0].location);
});
t('physical: operator detail used only when the event type exposes none', () => {
  const loc = buildLocation([], 'physical', '', '1621 Major Mackenzie Dr E, Richmond Hill, ON');
  assert.strictEqual(loc.kind, 'physical');
  assert.strictEqual(loc.location, '1621 Major Mackenzie Dr E, Richmond Hill, ON');
});
t('outbound_call: invitee phone becomes the location', () => {
  const loc = buildLocation([{ kind: 'outbound_call' }], '', '+16478211512', '');
  assert.strictEqual(loc.kind, 'outbound_call');
  assert.strictEqual(loc.location, '+16478211512');
});
t('zoom: kind only, no location detail needed', () => {
  const loc = buildLocation([{ kind: 'zoom_conference' }], '', '', '');
  assert.deepStrictEqual(loc, { kind: 'zoom_conference' });
});
t('no config and no override → null (omit the field)', () => {
  assert.strictEqual(buildLocation([], '', '', ''), null);
});

console.log(`\nAll ${passed} assertions passed ✅`);
