const test = require('node:test');
const assert = require('node:assert/strict');

const calendarService = require(require('node:path').join(__dirname, '..', 'server', 'services', 'calendarService.js'));

const NOW = new Date('2026-06-01T12:00:00Z');

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test('booked upcoming class with a cancel window gets a cancel-deadline reminder', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 1,
        serviceName: 'Yoga',
        startTime: '2026-06-02T12:00:00Z',
        duration: 60,
        locationName: 'Poyner YMCA',
        isJoined: true,
        isWaited: false,
        cancelWindowMinutes: 120
      }
    ],
    'https://app.example.com',
    NOW
  );

  assert.ok(ics.includes('UID:ymca-1@ymca-signup'));
  assert.ok(ics.includes('SUMMARY:[Booked] Yoga'));

  assert.equal(countOccurrences(ics, 'SUMMARY:[Cancel Deadline] Yoga'), 1);
  assert.ok(ics.includes('UID:ymca-1-cancel-deadline@ymca-signup'));
  // Deadline = start - 120m = 10:00Z; reminder is the 15 min before it.
  assert.ok(ics.includes('DTSTART:20260602T094500Z'));
  assert.ok(ics.includes('DTEND:20260602T100000Z'));
  assert.ok(ics.includes('TRANSP:TRANSPARENT'));
});

test('a sub-hour window positions the reminder correctly', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 5,
        serviceName: 'Swim',
        startTime: '2026-06-02T12:00:00Z',
        duration: 60,
        isJoined: true,
        isWaited: false,
        cancelWindowMinutes: 30
      }
    ],
    'https://app.example.com',
    NOW
  );

  // Deadline = start - 30m = 11:30Z; reminder runs 11:15Z -> 11:30Z.
  assert.ok(ics.includes('UID:ymca-5-cancel-deadline@ymca-signup'));
  assert.ok(ics.includes('DTSTART:20260602T111500Z'));
  assert.ok(ics.includes('DTEND:20260602T113000Z'));
});

test('no reminder when late cancel does not apply (window = 0)', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 4,
        serviceName: 'Cycle: Force',
        startTime: '2026-06-02T12:00:00Z',
        duration: 60,
        isJoined: true,
        isWaited: false,
        cancelWindowMinutes: 0
      }
    ],
    'https://app.example.com',
    NOW
  );

  assert.ok(ics.includes('SUMMARY:[Booked] Cycle: Force'));
  assert.ok(!ics.includes('ymca-4-cancel-deadline@ymca-signup'));
  assert.equal(countOccurrences(ics, '[Cancel Deadline]'), 0);
});

test('no reminder once the cancel deadline has already passed', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 2,
        serviceName: 'Spin',
        // Starts 1h after NOW; with a 120m window the deadline is already in the past.
        startTime: '2026-06-01T13:00:00Z',
        duration: 60,
        isJoined: true,
        isWaited: false,
        cancelWindowMinutes: 120
      }
    ],
    'https://app.example.com',
    NOW
  );

  assert.ok(ics.includes('UID:ymca-2@ymca-signup'));
  assert.ok(!ics.includes('ymca-2-cancel-deadline@ymca-signup'));
  assert.equal(countOccurrences(ics, '[Cancel Deadline]'), 0);
});

test('waitlisted (not booked) classes do not get a cancel-deadline reminder', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 3,
        serviceName: 'Pilates',
        startTime: '2026-06-05T12:00:00Z',
        duration: 60,
        isJoined: false,
        isWaited: true,
        cancelWindowMinutes: 120
      }
    ],
    'https://app.example.com',
    NOW
  );

  assert.ok(ics.includes('SUMMARY:[Waitlist] Pilates'));
  assert.ok(!ics.includes('ymca-3-cancel-deadline@ymca-signup'));
  assert.equal(countOccurrences(ics, '[Cancel Deadline]'), 0);
});

test('pending (tracked, not booked) class gets skip + book links', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 10,
        serviceName: 'Spin',
        startTime: '2026-06-10T12:00:00Z',
        duration: 60,
        isJoined: false,
        isWaited: false,
        isCancelled: false,
        isSkipped: false
      }
    ],
    'https://app.example.com',
    NOW
  );

  assert.ok(ics.includes('SUMMARY:Spin'));
  assert.ok(!ics.includes('[Skipped]'));
  // ical-generator escapes the URL line; assert on the path fragment.
  assert.ok(ics.includes('skip=10'));
  assert.ok(ics.includes('book=10'));
});

test('skipped class is relabeled [Skipped], transparent, and offers an unskip link', () => {
  const ics = calendarService.generateCalendar(
    [
      {
        id: 11,
        serviceName: 'Spin',
        startTime: '2026-06-10T12:00:00Z',
        duration: 60,
        isJoined: false,
        isWaited: false,
        isCancelled: false,
        isSkipped: true
      }
    ],
    'https://app.example.com',
    NOW
  );

  assert.ok(ics.includes('SUMMARY:[Skipped] Spin'));
  assert.ok(ics.includes('TRANSP:TRANSPARENT'));
  assert.ok(ics.includes('unskip=11'));
  // A skipped event should not advertise the plain "skip again" link
  // (?unskip=11 legitimately contains the substring skip=11, so anchor on ?skip=).
  assert.ok(!ics.includes('?skip=11'));
});

const Module = require('node:module');
const { fetchCalendarOccurrences, generateCalendar } = require('../server/services/calendarService');

for (const bookingsFail of [false, true]) {
  test(`calendar includes unbooked future tracked classes when bookings ${bookingsFail ? 'fail' : 'succeed'}`, async () => {
    const future = new Date(Date.now() + 90 * 86400000).toISOString();
    const occurrence = { id: 1, serviceId: 254, serviceName: 'Dance', startTime: future, isJoined: false };
    const tracked = { id: 17, service_id: 254, location_id: '42', auto_signup: 0 };
    const fetches = [];
    const originalLoad = Module._load;
    Module._load = function(request, parent, isMain) {
      if (parent?.filename.endsWith('/calendarService.js')) {
        if (request === '../database') return {
          getAllTrackedClasses: async () => [tracked, tracked],
          getSignupLogs: async () => [{ occurrence_id: '2', status: 'cancelled' }],
          getSkippedOccurrences: async () => [{ occurrence_id: '2' }]
        };
        if (request === '../logger') return { warn() {} };
        if (request === './trackedClassAutoRefreshService') return {
          maybeAutoRefreshTrackedClass: async (_tracked, classes) => ({
            matches: classes.filter(cls => cls.serviceId === 254)
          })
        };
        if (request === './classService') return {
          getClubConfiguration: async () => ({}),
          effectiveCancelWindowMinutes: () => 120,
          fetchClasses: async (_session, filters) => {
            fetches.push(filters);
            return [occurrence, { ...occurrence, id: 2 },
              { ...occurrence, id: 3, startTime: '2020-01-01T00:00:00Z' },
              { ...occurrence, id: 4, serviceId: 999 }];
          },
          getMyBookings: async () => {
            if (bookingsFail) throw new Error('Unavailable');
            return { data: [{ ...occurrence, id: '2', is_joined: true },
              { ...occurrence, id: 5, is_waited: true }] };
          },
          normalizeBookingOccurrence: b => ({ ...b, isJoined: !!b.is_joined, isWaited: !!b.is_waited })
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    let occurrences;
    try {
      occurrences = await fetchCalendarOccurrences('session');
    } finally {
      Module._load = originalLoad;
    }
    assert.deepEqual(fetches.map(f => f.locationId), [undefined, '42']);
    assert.ok(fetches.every(f => f.endDate === null && f.allPages && !f.skipLocationFilter));
    assert.deepEqual(occurrences.map(cls => String(cls.id)), bookingsFail ? ['1', '2'] : ['1', '2', '5']);
    const ics = generateCalendar(occurrences, 'https://example.com').replace(/\r\n[ \t]/g, '');
    assert.match(ics, /SUMMARY:Dance/);
    assert.match(ics, /STATUS:TENTATIVE/);
    assert.match(ics, /Book now: https:\/\/example.com\/\?book=1/);
    assert.equal((ics.match(/UID:ymca-2@ymca-signup/g) || []).length, 1);
    assert.equal(occurrences[1].isSkipped, bookingsFail);
    if (!bookingsFail) {
      assert.match(ics, /SUMMARY:\[Booked\] Dance/);
      assert.match(ics, /SUMMARY:\[Waitlist\] Dance/);
      assert.equal(occurrences[1].isCancelled, false);
      assert.equal(occurrences[1].isSkipped, false);
      assert.match(ics, /UID:ymca-2-cancel-deadline@ymca-signup/);
    }
  });
}

test('fetchCalendarOccurrences deduplicates location fetch when tracked location is already in preferredLocations', async () => {
  const future = new Date(Date.now() + 90 * 86400000).toISOString();
  const occurrence = { id: 1, serviceId: 254, serviceName: 'Dance', startTime: future, isJoined: false };
  const trackedInPreferred = { id: 17, service_id: 254, location_id: '15', auto_signup: 0 };
  const fetches = [];
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (parent?.filename.endsWith('/calendarService.js')) {
      if (request === '../database') return {
        getAllTrackedClasses: async () => [trackedInPreferred],
        getSignupLogs: async () => [],
        getSkippedOccurrences: async () => []
      };
      if (request === '../config') return {
        getConfig: () => ({ preferredLocations: [15, 24, 25] })
      };
      if (request === '../logger') return { warn() {} };
      if (request === './trackedClassAutoRefreshService') return {
        maybeAutoRefreshTrackedClass: async (_tracked, classes) => ({
          matches: classes.filter(cls => cls.serviceId === 254)
        })
      };
      if (request === './classService') return {
        getClubConfiguration: async () => ({}),
        effectiveCancelWindowMinutes: () => 0,
        fetchClasses: async (_session, filters) => {
          fetches.push(filters);
          return [occurrence];
        },
        getMyBookings: async () => ({ data: [] }),
        normalizeBookingOccurrence: b => b
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    await fetchCalendarOccurrences('session');
  } finally {
    Module._load = originalLoad;
  }

  assert.deepEqual(fetches.map(f => f.locationId), [undefined]);
});
