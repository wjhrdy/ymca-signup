const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const schedulerServicePath = require('node:path').join(__dirname, '..', 'server', 'services', 'schedulerService.js');

function loadSchedulerService({ loggerMock, classServiceMock, dbMock, autoRefreshMock }) {
  delete require.cache[require.resolve(schedulerServicePath)];

  const originalLoad = Module._load;
  Module._load = function mockLoad(request, parent, isMain) {
    if (request === '../logger') {
      return loggerMock;
    }
    if (request === './classService') {
      return classServiceMock;
    }
    if (request === '../database') {
      return dbMock;
    }
    if (request === './trackedClassAutoRefreshService') {
      return autoRefreshMock;
    }

    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(schedulerServicePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createLoggerMock() {
  return {
    info() {},
    warn() {},
    error() {},
    debug() {}
  };
}

function getCurrentWeekdayAndTime(minutesAhead = 10, baseDate = new Date()) {
  const target = new Date(baseDate.getTime() + minutesAhead * 60 * 1000);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const parts = {};
  for (const part of formatter.formatToParts(target)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  return {
    weekday: parts.weekday,
    time: `${parts.hour}:${parts.minute}`
  };
}

test('scheduler fallback fetch keeps location filtering enabled while broadening service scope', async () => {
  const fetchCalls = [];
  const { weekday, time } = getCurrentWeekdayAndTime(10);

  const tracked = {
    id: 11,
    service_id: '393',
    service_name: 'Yoga: Pilates Fusion (Hot)',
    trainer_id: '473',
    trainer_name: 'Cody T',
    location_id: '36',
    location_name: 'Poyner YMCA',
    day_of_week: weekday,
    start_time: time,
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 0
  };

  const fallbackMatch = {
    id: 576106,
    serviceId: 393,
    serviceName: 'Yoga: Pilates Fusion (Hot)',
    trainerId: 473,
    trainerName: 'Cody T',
    locationId: 36,
    locationName: 'Poyner YMCA',
    startTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    canSignup: false,
    canJoinWaitlist: false,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    restrictToBookInAdvanceHours: 46
  };

  const classServiceMock = {
    fetchClasses: async (_sessionCookie, filters) => {
      fetchCalls.push(filters);
      return fetchCalls.length === 1 ? [] : [fallbackMatch];
    },
    signupForClass: async () => {
      throw new Error('signup should not be attempted in this test');
    }
  };

  let autoRefreshCalls = 0;
  const autoRefreshMock = {
    maybeAutoRefreshTrackedClass: async (trackedClass, classes) => {
      autoRefreshCalls += 1;
      return {
        tracked: trackedClass,
        refreshed: false,
        matches: autoRefreshCalls === 1 ? [] : classes
      };
    }
  };

  const dbMock = {
    getAllTrackedClasses: async () => [tracked],
    getSignupLogs: async () => [],
    getSkippedOccurrences: async () => [],
    addSignupLog: async () => {}
  };

  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock,
    dbMock,
    autoRefreshMock
  });

  await schedulerService.checkAndSignup('session-a');

  assert.ok(fetchCalls.length >= 2);
  assert.deepEqual(fetchCalls[0].serviceIds, ['393']);
  assert.equal(fetchCalls[0].verifyBookings, false);
  assert.equal('skipLocationFilter' in fetchCalls[0], false);

  const broadFallbackCall = fetchCalls.find((filters, index) =>
    index > 0 && !('serviceIds' in filters)
  );
  assert.ok(broadFallbackCall, 'expected a broad fallback fetch without serviceIds');
  assert.equal(broadFallbackCall.verifyBookings, false);
  assert.equal('skipLocationFilter' in broadFallbackCall, false);
});

test('idle scheduler outside booking windows makes zero upstream calls and skips session login', async () => {
  const now = new Date('2026-06-01T14:00:00Z'); // Monday 10:00 EDT
  let ensureSessionCalls = 0;
  let fetchCalls = 0;

  const trackedFarOut = {
    id: 1,
    service_id: '100',
    service_name: 'Cycle',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Friday', // 4 days (96h) away; window is 46h
    start_time: '10:00',
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock: {
      fetchClasses: async () => {
        fetchCalls += 1;
        return [];
      },
      signupForClass: async () => {
        throw new Error('should not sign up');
      }
    },
    dbMock: {
      getAllTrackedClasses: async () => [trackedFarOut],
      getSignupLogs: async () => [],
      getSkippedOccurrences: async () => [],
      addSignupLog: async () => {}
    },
    autoRefreshMock: {
      maybeAutoRefreshTrackedClass: async (t) => ({ tracked: t, matches: [], refreshed: false })
    }
  });

  await schedulerService.checkAndSignup(async () => {
    ensureSessionCalls += 1;
    return 'session-a';
  }, { now });

  await schedulerService.checkAndSignup(async () => {
    ensureSessionCalls += 1;
    return 'session-a';
  }, { now });

  assert.equal(ensureSessionCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('priority ordering: books #1 and skips overlapping #2', async () => {
  const now = new Date('2026-06-01T14:00:00Z'); // Monday 10:00 EDT
  const classStart = '2026-06-02T14:00:00Z'; // Tuesday 10:00 EDT (24h ahead, inside 46h window)
  const signupAttempts = [];
  const logs = [];

  const tracked1 = {
    id: 1,
    priority: 1,
    service_id: '101',
    service_name: 'Cycle',
    trainer_id: '501',
    trainer_name: 'Coach Alice',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Tuesday',
    start_time: '10:00',
    match_trainer: 1,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  const tracked2 = {
    id: 2,
    priority: 2,
    service_id: '102',
    service_name: 'Yoga',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Tuesday',
    start_time: '10:00',
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  const occ1 = {
    id: 1001,
    serviceId: 101,
    serviceName: 'Cycle',
    trainerId: 501,
    trainerName: 'Coach Alice',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    restrictToBookInAdvanceHours: 48,
    lock_version: 3
  };

  const occ2 = {
    id: 1002,
    serviceId: 102,
    serviceName: 'Yoga',
    trainerId: 502,
    trainerName: 'Coach Bob',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    restrictToBookInAdvanceHours: 48,
    lock_version: 4
  };

  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock: {
      fetchClasses: async (_session, filters) => {
        if (filters.serviceIds?.length === 1) {
          return String(filters.serviceIds[0]) === '101' ? [occ1] : [occ2];
        }
        return [occ1, occ2];
      },
      getMyBookings: async () => ({ data: [] }),
      signupForClass: async (_session, occurrenceId) => {
        signupAttempts.push(occurrenceId);
        return { ok: true };
      }
    },
    dbMock: {
      getAllTrackedClasses: async () => [tracked1, tracked2],
      getSignupLogs: async () => logs,
      getSkippedOccurrences: async () => [],
      addSignupLog: async (entry) => logs.push(entry)
    },
    autoRefreshMock: {
      maybeAutoRefreshTrackedClass: async (t, classes) => ({
        tracked: t,
        refreshed: false,
        matches: classes.filter(c => String(c.serviceId) === String(t.service_id))
      })
    }
  });

  await schedulerService.checkAndSignup('session-a', { now });

  assert.deepEqual(signupAttempts, [1001]);
});

test('priority ordering: instructor mismatch on #1 falls back to #2 without broad fallback fetch', async () => {
  const now = new Date('2026-06-01T14:00:00Z'); // Monday 10:00 EDT
  const classStart = '2026-06-02T14:00:00Z'; // Tuesday 10:00 EDT
  const signupAttempts = [];
  const fetchCalls = [];

  const tracked1 = {
    id: 1,
    priority: 1,
    service_id: '101',
    service_name: 'Cycle',
    trainer_id: '501',
    trainer_name: 'Coach Alice',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Tuesday',
    start_time: '10:00',
    match_trainer: 1,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  const tracked2 = {
    id: 2,
    priority: 2,
    service_id: '102',
    service_name: 'Yoga',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Tuesday',
    start_time: '10:00',
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  // Cycle is taught by Coach Charlie instead of Coach Alice
  const occ1Sub = {
    id: 1001,
    serviceId: 101,
    serviceName: 'Cycle',
    trainerId: 599,
    trainerName: 'Coach Charlie',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    lock_version: 2
  };

  const occ2 = {
    id: 1002,
    serviceId: 102,
    serviceName: 'Yoga',
    trainerId: 502,
    trainerName: 'Coach Bob',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    lock_version: 4
  };

  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock: {
      fetchClasses: async (_session, filters) => {
        fetchCalls.push(filters);
        if (filters.serviceIds?.length === 1) {
          return String(filters.serviceIds[0]) === '101' ? [occ1Sub] : [occ2];
        }
        return [occ1Sub, occ2];
      },
      getMyBookings: async () => ({ data: [] }),
      signupForClass: async (_session, occurrenceId) => {
        signupAttempts.push(occurrenceId);
        return { ok: true };
      }
    },
    dbMock: {
      getAllTrackedClasses: async () => [tracked1, tracked2],
      getSignupLogs: async () => [],
      getSkippedOccurrences: async () => [],
      addSignupLog: async () => {}
    },
    autoRefreshMock: {
      maybeAutoRefreshTrackedClass: async (t, classes) => ({
        tracked: t,
        refreshed: false,
        matches: classes.filter(c =>
          String(c.serviceId) === String(t.service_id) &&
          (t.match_trainer !== 1 || String(c.trainerId) === String(t.trainer_id))
        )
      })
    }
  });

  await schedulerService.checkAndSignup('session-a', { now });

  assert.deepEqual(signupAttempts, [1002]);
  // Should not perform a broad fallback fetch without serviceIds because occ1Sub was already present for service 101
  assert.equal(fetchCalls.some(f => !f.serviceIds), false);
});

test('priority ordering: #2 defers when overlapping #1 matches but its booking window is not open yet', async () => {
  const now = new Date('2026-06-01T15:00:00Z'); // Monday 11:00 EDT (47h before Wednesday 10:00 EDT)
  const classStart = '2026-06-03T14:00:00Z'; // Wednesday 10:00 EDT
  const signupAttempts = [];

  const tracked1 = {
    id: 1,
    priority: 1,
    service_id: '101',
    service_name: 'Cycle',
    trainer_id: '501',
    trainer_name: 'Coach Alice',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Wednesday',
    start_time: '10:00',
    match_trainer: 1,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46 // Opens in 1 hour
  };

  const tracked2 = {
    id: 2,
    priority: 2,
    service_id: '102',
    service_name: 'Yoga',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Wednesday',
    start_time: '10:00',
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 48 // Already open
  };

  const occ1 = {
    id: 1001,
    serviceId: 101,
    serviceName: 'Cycle',
    trainerId: 501,
    trainerName: 'Coach Alice',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: false,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    restrictToBookInAdvanceHours: 46
  };

  const occ2 = {
    id: 1002,
    serviceId: 102,
    serviceName: 'Yoga',
    trainerId: 502,
    trainerName: 'Coach Bob',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    restrictToBookInAdvanceHours: 48,
    lock_version: 4
  };

  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock: {
      fetchClasses: async () => [occ1, occ2],
      getMyBookings: async () => ({ data: [] }),
      signupForClass: async (_session, occurrenceId) => {
        signupAttempts.push(occurrenceId);
        return { ok: true };
      }
    },
    dbMock: {
      getAllTrackedClasses: async () => [tracked1, tracked2],
      getSignupLogs: async () => [],
      getSkippedOccurrences: async () => [],
      addSignupLog: async () => {}
    },
    autoRefreshMock: {
      maybeAutoRefreshTrackedClass: async (t, classes) => ({
        tracked: t,
        refreshed: false,
        matches: classes.filter(c => String(c.serviceId) === String(t.service_id))
      })
    }
  });

  await schedulerService.checkAndSignup('session-a', { now });

  assert.deepEqual(signupAttempts, []);
});

test('priority ordering: #1 skipped occurrence or full-no-waitlist allows #2 to book', async () => {
  const now = new Date('2026-06-01T14:00:00Z');
  const classStart = '2026-06-02T14:00:00Z';
  const signupAttempts = [];

  const tracked1 = {
    id: 1,
    priority: 1,
    service_id: '101',
    service_name: 'Cycle',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Tuesday',
    start_time: '10:00',
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  const tracked2 = {
    id: 2,
    priority: 2,
    service_id: '102',
    service_name: 'Yoga',
    location_id: '15',
    location_name: 'Alexander Family YMCA',
    day_of_week: 'Tuesday',
    start_time: '10:00',
    match_trainer: 0,
    match_exact_time: 1,
    time_tolerance: 15,
    auto_signup: 1,
    signup_hours_before: 46
  };

  const occ1 = {
    id: 1001,
    serviceId: 101,
    serviceName: 'Cycle',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: false,
    lock_version: 1
  };

  const occ2 = {
    id: 1002,
    serviceId: 102,
    serviceName: 'Yoga',
    locationId: 15,
    locationName: 'Alexander Family YMCA',
    startTime: classStart,
    duration: 60,
    canSignup: true,
    isJoined: false,
    isWaited: false,
    fullGroup: false,
    waitingListEnabled: true,
    lock_version: 4
  };

  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock: {
      fetchClasses: async (_session, filters) => {
        if (filters.serviceIds?.length === 1) {
          return String(filters.serviceIds[0]) === '101' ? [occ1] : [occ2];
        }
        return [occ1, occ2];
      },
      getMyBookings: async () => ({ data: [] }),
      signupForClass: async (_session, occurrenceId) => {
        signupAttempts.push(occurrenceId);
        return { ok: true };
      }
    },
    dbMock: {
      getAllTrackedClasses: async () => [tracked1, tracked2],
      getSignupLogs: async () => [],
      getSkippedOccurrences: async () => [{ occurrence_id: '1001', service_name: 'Cycle', class_time: classStart }],
      addSignupLog: async () => {}
    },
    autoRefreshMock: {
      maybeAutoRefreshTrackedClass: async (t, classes) => ({
        tracked: t,
        refreshed: false,
        matches: classes.filter(c => String(c.serviceId) === String(t.service_id))
      })
    }
  });

  await schedulerService.checkAndSignup('session-a', { now });

  assert.deepEqual(signupAttempts, [1002]);
});

test('getNextOccurrence computes exact America/New_York UTC instant across EST and EDT', () => {
  const schedulerService = loadSchedulerService({
    loggerMock: createLoggerMock(),
    classServiceMock: {},
    dbMock: {},
    autoRefreshMock: {}
  });

  // Summer (EDT = UTC-4): Monday 2026-06-01 10:00 EDT = 14:00Z, target Tuesday 18:15 EDT = 22:15Z
  const edtNext = schedulerService.getNextOccurrence(
    { day_of_week: 'Tuesday', start_time: '18:15' },
    new Date('2026-06-01T14:00:00Z')
  );
  assert.equal(edtNext.toISOString(), '2026-06-02T22:15:00.000Z');

  // Winter (EST = UTC-5): Thursday 2026-12-17 10:00 EST = 15:00Z, target Thursday 18:15 EST = 23:15Z
  const estNext = schedulerService.getNextOccurrence(
    { day_of_week: 'Thursday', start_time: '18:15' },
    new Date('2026-12-17T15:00:00Z')
  );
  assert.equal(estNext.toISOString(), '2026-12-17T23:15:00.000Z');
});
