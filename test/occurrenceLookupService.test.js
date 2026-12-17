const test = require('node:test');
const assert = require('node:assert/strict');
const { lookupOccurrenceDetails } = require('../server/services/occurrenceLookupService');
const classService = require('../server/services/classService');

function makeDeps(overrides = {}) {
  let cache = overrides.initialCache ?? null;
  let ensureSessionCalls = 0;

  return {
    getEnsureSessionCalls: () => ensureSessionCalls,
    getCache: () => cache,
    deps: {
      occurrenceId: '555',
      fresh: false,
      ensureSession: async () => {
        ensureSessionCalls += 1;
        return 'session-cookie';
      },
      getCalendarCache: () => cache,
      setCalendarCache: (next) => {
        cache = next;
      },
      calendarCacheTtlMs: 30 * 60 * 1000,
      classService: {
        ...classService,
        fetchClasses: async () => [],
        getMyBookings: async () => ({ data: [] }),
        ...(overrides.classService || {})
      },
      calendarService: {
        fetchCalendarOccurrences: async () => [],
        ...(overrides.calendarService || {})
      },
      db: {
        isOccurrenceSkipped: async () => false,
        getSkippedOccurrence: async () => null,
        ...(overrides.db || {})
      },
      appConfig: { waitlistLimit: 5 },
      logger: { warn() {} }
    }
  };
}

test('Tier 1: returns warm calendarCache hit with zero upstream calls when fresh=false', async () => {
  const futureStart = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const ctx = makeDeps({
    initialCache: {
      generatedAt: Date.now(),
      occurrences: [
        {
          id: 555,
          serviceId: 101,
          serviceName: 'Spin',
          locationId: 15,
          locationName: 'Alexander Family YMCA',
          startTime: futureStart,
          duration: 45,
          status: 'Scheduled',
          isJoined: false,
          isWaited: false
        }
      ]
    },
    db: {
      isOccurrenceSkipped: async () => true
    }
  });

  const result = await lookupOccurrenceDetails(ctx.deps);
  assert.equal(ctx.getEnsureSessionCalls(), 0);
  assert.equal(result.id, 555);
  assert.equal(result.serviceName, 'Spin');
  assert.equal(result.isSkipped, true);
});

test('Tier 1 with fresh=true performs targeted 1-hour fetch for live spots/lock_version', async () => {
  const futureStart = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const fetchArgs = [];
  const ctx = makeDeps({
    initialCache: {
      generatedAt: Date.now(),
      occurrences: [
        {
          id: 555,
          serviceId: 101,
          serviceName: 'Spin',
          locationId: 15,
          startTime: futureStart,
          spotsAvailable: 10,
          spotsTotal: 20,
          lock_version: 1
        }
      ]
    },
    classService: {
      fetchClasses: async (_session, filters) => {
        fetchArgs.push(filters);
        return [
          {
            id: 555,
            serviceId: 101,
            serviceName: 'Spin',
            locationId: 15,
            startTime: futureStart,
            spotsAvailable: 3,
            spotsTotal: 20,
            status: 'Scheduled',
            isJoined: false,
            isWaited: false,
            fullGroup: false,
            lock_version: 7
          }
        ];
      }
    }
  });

  const result = await lookupOccurrenceDetails({ ...ctx.deps, fresh: true });
  assert.equal(ctx.getEnsureSessionCalls(), 1);
  assert.equal(fetchArgs.length, 1);
  assert.deepEqual(fetchArgs[0].serviceIds, [101]);
  assert.equal(result.spotsAvailable, 3);
  assert.equal(result.lock_version, 7);
});

test('Tier 2: resolves booked occurrence from getMyBookings when cache is empty', async () => {
  const futureStart = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const ctx = makeDeps({
    classService: {
      getMyBookings: async () => ({
        data: [
          {
            id: 555,
            service_id: 101,
            service_title: 'Yoga',
            occurs_at: futureStart,
            duration_in_minutes: 60,
            status: 'Scheduled',
            is_joined: true,
            is_waited: false
          }
        ]
      })
    }
  });

  const result = await lookupOccurrenceDetails(ctx.deps);
  assert.equal(result.id, 555);
  assert.equal(result.serviceName, 'Yoga');
  assert.equal(result.isJoined, true);
});

test('Tier 3: warms calendarCache via calendarService when occurrence is unbooked tracked class', async () => {
  const futureStart = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const ctx = makeDeps({
    calendarService: {
      fetchCalendarOccurrences: async () => [
        {
          id: 555,
          serviceId: 202,
          serviceName: 'BodyPump',
          startTime: futureStart,
          duration: 60,
          status: 'Scheduled',
          isJoined: false,
          isWaited: false
        }
      ]
    }
  });

  const result = await lookupOccurrenceDetails(ctx.deps);
  assert.equal(result.id, 555);
  assert.equal(result.serviceName, 'BodyPump');
  assert.ok(ctx.getCache());
  assert.equal(ctx.getCache().occurrences.length, 1);
});

test('Tier 4: falls back to 30-day fetchClasses when not in bookings or calendar occurrences', async () => {
  const futureStart = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const ctx = makeDeps({
    classService: {
      fetchClasses: async () => [
        {
          id: 555,
          serviceId: 303,
          serviceName: 'Pilates',
          startTime: futureStart,
          duration: 45,
          status: 'Scheduled',
          isJoined: false,
          isWaited: false
        }
      ]
    }
  });

  const result = await lookupOccurrenceDetails(ctx.deps);
  assert.equal(result.id, 555);
  assert.equal(result.serviceName, 'Pilates');
});

test('Tier 5: resolves skipped occurrence from local DB even if missing upstream (so ?unskip= works)', async () => {
  const ctx = makeDeps({
    db: {
      isOccurrenceSkipped: async () => true,
      getSkippedOccurrence: async () => ({
        occurrence_id: '555',
        service_name: 'Skipped Spin',
        class_time: '2026-06-10T12:00:00Z'
      })
    }
  });

  const result = await lookupOccurrenceDetails(ctx.deps);
  assert.equal(result.id, '555');
  assert.equal(result.serviceName, 'Skipped Spin');
  assert.equal(result.isSkipped, true);
});

test('returns null when occurrence is not found in any tier', async () => {
  const ctx = makeDeps();
  const result = await lookupOccurrenceDetails(ctx.deps);
  assert.equal(result, null);
});
