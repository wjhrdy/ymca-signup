/**
 * Multi-tier occurrence resolver for deep-link actions (?skip=, ?unskip=, ?book=).
 *
 * Fisikal does not expose a working GET /api/web/schedule/occurrences/:id
 * endpoint (it 404s). Instead, resolve occurrences from warm calendar cache,
 * user bookings, calendar feed generation, the 30-day schedule feed, or local
 * skipped_occurrences metadata.
 */
async function lookupOccurrenceDetails({
  occurrenceId,
  fresh = false,
  ensureSession,
  getCalendarCache,
  setCalendarCache,
  calendarCacheTtlMs,
  classService,
  calendarService,
  db,
  appConfig,
  logger
}) {
  const targetId = String(occurrenceId);
  const isSkipped = await db.isOccurrenceSkipped(targetId);
  const now = new Date();
  const nowMs = now.getTime();

  // Tier 1: Warm calendar cache
  const cache = typeof getCalendarCache === 'function' ? getCalendarCache() : null;
  const cachedMatch = cache?.occurrences?.find(cls => String(cls.id) === targetId);
  if (cachedMatch) {
    const cacheFresh = cache.generatedAt && (nowMs - cache.generatedAt) <= calendarCacheTtlMs;
    if ((!fresh && cacheFresh) || !cachedMatch.startTime || !cachedMatch.serviceId) {
      return classService.normalizeOccurrenceForClient(cachedMatch, { isSkipped, now, appConfig });
    }

    // Targeted 1-hour refresh for live spots/lock_version when ?fresh=1 or stale cache
    try {
      const sessionCookie = await ensureSession();
      const startMs = new Date(cachedMatch.startTime).getTime();
      const freshClasses = await classService.fetchClasses(sessionCookie, {
        startDate: new Date(startMs - 30 * 60 * 1000).toISOString(),
        endDate: new Date(startMs + 30 * 60 * 1000).toISOString(),
        serviceIds: [cachedMatch.serviceId],
        locationId: cachedMatch.locationId || undefined,
        verifyBookings: true
      });
      const freshMatch = freshClasses.find(cls => String(cls.id) === targetId);
      if (freshMatch) {
        return classService.normalizeOccurrenceForClient(freshMatch, { isSkipped, now, appConfig });
      }
    } catch (refreshError) {
      logger?.warn?.(`Targeted occurrence refresh failed for ${targetId}, using cached copy:`, refreshError.message);
    }

    return classService.normalizeOccurrenceForClient(cachedMatch, { isSkipped, now, appConfig });
  }

  const sessionCookie = await ensureSession();

  // Tier 2: User's bookings/waitlist
  let bookingsData = null;
  try {
    const bookingsResponse = await classService.getMyBookings(sessionCookie);
    bookingsData = bookingsResponse?.data || [];
    const bookingMatch = bookingsData.find(b => String(b.id) === targetId);
    if (bookingMatch) {
      const normalized = classService.normalizeBookingOccurrence(bookingMatch, appConfig);
      return classService.normalizeOccurrenceForClient(normalized, { isSkipped, now, appConfig });
    }
  } catch (bookingsError) {
    logger?.warn?.(`Occurrence lookup bookings check failed for ${targetId}:`, bookingsError.message);
  }

  // Tier 3: Build/refresh calendar feed cache (covers all future tracked occurrences)
  try {
    const occurrences = await calendarService.fetchCalendarOccurrences(sessionCookie);
    if (typeof setCalendarCache === 'function') {
      setCalendarCache({ occurrences, generatedAt: Date.now() });
    }
    const calendarMatch = occurrences.find(cls => String(cls.id) === targetId);
    if (calendarMatch) {
      return classService.normalizeOccurrenceForClient(calendarMatch, { isSkipped, now, appConfig });
    }
  } catch (calendarError) {
    logger?.warn?.(`Occurrence lookup calendar fetch failed for ${targetId}:`, calendarError.message);
  }

  // Tier 4: Broad 30-day schedule feed fallback
  try {
    const startDate = now.toISOString();
    const endDate = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    const classes = await classService.fetchClasses(sessionCookie, {
      startDate,
      endDate,
      verifyBookings: false
    });
    const scheduleMatch = classes.find(cls => String(cls.id) === targetId);
    if (scheduleMatch) {
      if (Array.isArray(bookingsData)) {
        classService.enrichClassesWithBookingsList([scheduleMatch], bookingsData, appConfig);
      }
      return classService.normalizeOccurrenceForClient(scheduleMatch, { isSkipped, now, appConfig });
    }
  } catch (scheduleError) {
    logger?.warn?.(`Occurrence lookup schedule fallback failed for ${targetId}:`, scheduleError.message);
  }

  // Tier 5: Local skipped_occurrences fallback (ensures ?unskip= always resolves)
  const skippedRow = await db.getSkippedOccurrence(targetId);
  if (skippedRow) {
    return classService.normalizeOccurrenceForClient(
      {
        id: targetId,
        serviceName: skippedRow.service_name || 'Tracked Class',
        startTime: skippedRow.class_time || null
      },
      { isSkipped: true, now, appConfig }
    );
  }

  return null;
}

module.exports = {
  lookupOccurrenceDetails
};
