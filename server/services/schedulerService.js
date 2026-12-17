const logger = require('../logger');
const classService = require('./classService');
const db = require('../database');
const { maybeAutoRefreshTrackedClass } = require('./trackedClassAutoRefreshService');

const SCHEDULE_TIME_ZONE = 'America/New_York';
const PRE_WINDOW_LEAD_MINUTES = 5;
const WAITLIST_FULL_RETRY_MS = 15 * 60 * 1000;
const NO_MATCH_RETRY_MS = 60 * 60 * 1000;
const ERROR_RETRY_MS = 15 * 60 * 1000;

const DAY_INDEX_BY_NAME = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6
};

// In-memory per-slot backoff/resolution state keyed by `${trackedId}:${slotIsoMinute}`
const slotCheckState = new Map();

function resetState() {
  slotCheckState.clear();
}

function notifyTrackedClassesChanged() {
  slotCheckState.clear();
}

function normalizeComparableText(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

function getEasternDateTimeParts(date) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: SCHEDULE_TIME_ZONE,
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });

  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  return {
    weekday: parts.weekday,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

function getTimeZoneOffsetMs(utcMs) {
  const parts = getEasternDateTimeParts(new Date(utcMs));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - utcMs;
}

function zonedEasternDateTimeToUtc(year, month, day, hour, minute) {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset1 = getTimeZoneOffsetMs(utcGuess);
  const adjusted1 = utcGuess - offset1;
  const offset2 = getTimeZoneOffsetMs(adjusted1);
  return new Date(utcGuess - offset2);
}

/**
 * Estimate the next occurrence of a tracked class in America/New_York based on
 * day of week and start_time.
 */
function getNextOccurrence(tracked, fromDate = new Date()) {
  if (!tracked?.day_of_week || !tracked?.start_time) {
    return null;
  }

  const targetDay = DAY_INDEX_BY_NAME[tracked.day_of_week];
  if (targetDay === undefined) return null;

  const [hours, minutes] = String(tracked.start_time).split(':').map(Number);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;

  const nowParts = getEasternDateTimeParts(fromDate);
  const currentDay = DAY_INDEX_BY_NAME[nowParts.weekday];
  if (currentDay === undefined) return null;

  let daysUntil = (targetDay - currentDay + 7) % 7;
  const currentMinutes = nowParts.hour * 60 + nowParts.minute;
  const targetMinutes = hours * 60 + minutes;
  if (daysUntil === 0 && currentMinutes >= targetMinutes) {
    daysUntil = 7;
  }

  return zonedEasternDateTimeToUtc(
    nowParts.year,
    nowParts.month,
    nowParts.day + daysUntil,
    hours,
    minutes
  );
}

function getSlotKey(trackedId, date) {
  if (!trackedId || !date) return null;
  return `${trackedId}:${date.toISOString().slice(0, 16)}`;
}

function getOccurrenceInterval(cls) {
  if (!cls || !cls.startTime) return null;
  const startMs = new Date(cls.startTime).getTime();
  if (Number.isNaN(startMs)) return null;

  let endMs = cls.endTime ? new Date(cls.endTime).getTime() : NaN;
  if (Number.isNaN(endMs)) {
    const durationMinutes = Number(cls.duration) || 60;
    endMs = startMs + durationMinutes * 60 * 1000;
  }
  endMs = Math.max(endMs, startMs + 60 * 1000);
  return { startMs, endMs };
}

function intervalsOverlap(a, b) {
  return Boolean(a && b && a.startMs < b.endMs && b.startMs < a.endMs);
}

function isSlotHandledInLogsOrSkips(tracked, estimatedNextClassTime, allAutoTracked, signupLogs, skippedRows) {
  if (!estimatedNextClassTime) return false;
  const targetMs = estimatedNextClassTime.getTime();
  const toleranceMinutes = tracked.match_exact_time === 1 ? 0 : (tracked.time_tolerance || 0);
  const matchWindowMs = Math.max(toleranceMinutes, 15) * 60 * 1000;
  const trackedService = normalizeComparableText(tracked.service_name);
  const trackedTrainer = normalizeComparableText(tracked.trainer_name);

  const matchedSuccessLog = signupLogs.find(log => {
    if (log.status !== 'success' || !log.class_time) return false;
    if (normalizeComparableText(log.service_name) !== trackedService) return false;
    const logMs = new Date(log.class_time).getTime();
    if (Number.isNaN(logMs) || Math.abs(logMs - targetMs) > matchWindowMs) return false;
    if (tracked.match_trainer === 1 && trackedTrainer && log.trainer_name) {
      return normalizeComparableText(log.trainer_name) === trackedTrainer;
    }
    return true;
  });

  if (matchedSuccessLog) {
    return true;
  }

  // Only short-circuit from skipped_occurrences pre-fetch if this service has a
  // unique auto-signup rule (otherwise let the slot fetch once and check occurrence_id).
  const sameServiceCount = allAutoTracked.filter(
    item => normalizeComparableText(item.service_name) === trackedService
  ).length;
  if (sameServiceCount === 1) {
    const matchedSkip = skippedRows.find(row => {
      if (!row.class_time || normalizeComparableText(row.service_name) !== trackedService) return false;
      const skipMs = new Date(row.class_time).getTime();
      return !Number.isNaN(skipMs) && Math.abs(skipMs - targetMs) <= matchWindowMs;
    });
    if (matchedSkip) {
      return true;
    }
  }

  return false;
}

function hasServiceCandidateNearSlot(tracked, classes) {
  const trackedServiceId = String(tracked.service_id);
  const toleranceMinutes = tracked.match_exact_time === 1 ? 0 : (tracked.time_tolerance || 15);
  const maxDiffMinutes = Math.max(toleranceMinutes, 30);

  return classes.some(cls => {
    if (String(cls.serviceId) !== trackedServiceId || !cls.startTime) return false;
    const classDate = new Date(cls.startTime);
    if (Number.isNaN(classDate.getTime())) return false;
    const parts = getEasternDateTimeParts(classDate);
    if (tracked.day_of_week && parts.weekday !== tracked.day_of_week) return false;
    if (!tracked.start_time) return true;

    const [targetHour, targetMin] = String(tracked.start_time).split(':').map(Number);
    if (Number.isNaN(targetHour) || Number.isNaN(targetMin)) return true;

    const diff = Math.abs((parts.hour * 60 + parts.minute) - (targetHour * 60 + targetMin));
    return diff <= maxDiffMinutes;
  });
}

/**
 * Fetch fresh lock_version for a specific class right before signup.
 * Uses a narrow time window to minimize API payload while getting current data.
 */
async function getFreshLockVersion(sessionCookie, classToSignup) {
  try {
    const classTime = new Date(classToSignup.startTime);
    const startDate = new Date(classTime.getTime() - 30 * 60 * 1000);
    const endDate = new Date(classTime.getTime() + 30 * 60 * 1000);

    logger.debug(`  🔄 Fetching fresh lock_version for ${classToSignup.serviceName}...`);

    const freshClasses = await classService.fetchClasses(sessionCookie, {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      serviceIds: [classToSignup.serviceId],
      verifyBookings: false
    });

    const freshClass = freshClasses.find(c => String(c.id) === String(classToSignup.id));
    if (freshClass && freshClass.lock_version !== undefined) {
      logger.debug(`  ✓ Got fresh lock_version: ${freshClass.lock_version} (was: ${classToSignup.lock_version})`);
      return freshClass.lock_version;
    }

    logger.debug(`  ⚠️ Could not find fresh lock_version, using cached: ${classToSignup.lock_version}`);
    return classToSignup.lock_version;
  } catch (error) {
    logger.warn(`  ⚠️ Error fetching fresh lock_version: ${error.message}, using cached: ${classToSignup.lock_version}`);
    return classToSignup.lock_version;
  }
}

/**
 * Check for classes that need signup and attempt to book them in priority order.
 *
 * Only calls the YMCA API when at least one tracked auto-signup class is within
 * its booking window (plus a 5-minute pre-window lead) and not already resolved
 * or in backoff.
 */
async function checkAndSignup(sessionCookieOrProvider, options = {}) {
  try {
    const now = options.now instanceof Date ? options.now : new Date();
    const nowMs = now.getTime();
    const trackedClasses = await db.getAllTrackedClasses();
    const autoSignupClasses = trackedClasses.filter(c => c.auto_signup);

    if (autoSignupClasses.length === 0) {
      logger.debug('No auto-signup classes tracked. Skipping scheduler run.');
      return;
    }

    const existingLogs = await db.getSignupLogs(1000);
    const skippedRows = await db.getSkippedOccurrences();
    const skippedOccurrenceIds = new Set(skippedRows.map(s => String(s.occurrence_id)));

    const trackedSlotKeys = new Map();
    const trackedIdsNeedingCheck = new Set();
    let needsFetch = false;

    for (const tracked of autoSignupClasses) {
      const estimatedNextClassTime = getNextOccurrence(tracked, now);
      if (!estimatedNextClassTime) {
        continue;
      }

      const slotKey = getSlotKey(tracked.id, estimatedNextClassTime);
      trackedSlotKeys.set(tracked.id, slotKey);

      const userPreferredHours = tracked.signup_hours_before || 46;
      const toleranceMinutes = tracked.match_exact_time === 1 ? 0 : (tracked.time_tolerance || 0);
      const windowOpenMs =
        estimatedNextClassTime.getTime() - (userPreferredHours * 60 + toleranceMinutes) * 60 * 1000;
      const minutesUntilWindow = (windowOpenMs - nowMs) / (60 * 1000);

      if (minutesUntilWindow > PRE_WINDOW_LEAD_MINUTES) {
        continue;
      }

      if (isSlotHandledInLogsOrSkips(tracked, estimatedNextClassTime, autoSignupClasses, existingLogs, skippedRows)) {
        if (slotKey) {
          slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
        }
        continue;
      }

      const cachedState = slotKey ? slotCheckState.get(slotKey) : null;
      if (cachedState) {
        if (cachedState.status === 'resolved') {
          continue;
        }
        if (cachedState.nextEligibleAt && nowMs < cachedState.nextEligibleAt) {
          continue;
        }
      }

      needsFetch = true;
      trackedIdsNeedingCheck.add(tracked.id);
    }

    if (!needsFetch) {
      logger.debug('Scheduler: No booking windows active or eligible for check. Skipping API fetch.');
      return;
    }

    const sessionCookie = typeof sessionCookieOrProvider === 'function'
      ? await sessionCookieOrProvider()
      : sessionCookieOrProvider;

    if (!sessionCookie) {
      throw new Error('Unable to acquire YMCA session for scheduler check');
    }

    logger.info(`Checking ${autoSignupClasses.length} auto-signup classes (${trackedIdsNeedingCheck.size} due)...`);

    const fetchStartDate = now.toISOString();
    const endDate = new Date(nowMs);
    endDate.setDate(endDate.getDate() + 7);
    const fetchEndDate = endDate.toISOString();

    const serviceIds = [...new Set(autoSignupClasses.map(c => c.service_id).filter(Boolean))];
    logger.debug(`Fetching classes for ${serviceIds.length} services (trainer matching stays local)`);

    const allClasses = await classService.fetchClasses(sessionCookie, {
      startDate: fetchStartDate,
      endDate: fetchEndDate,
      serviceIds,
      verifyBookings: false
    });

    logger.info(`✅ Optimized fetch: Retrieved ${allClasses.length} classes (filtered by ${serviceIds.length} services)`);

    const bookedOccurrenceIds = new Set();
    const waitlistedOccurrenceIds = new Set();
    const occupiedIntervals = [];

    if (typeof classService.getMyBookings === 'function') {
      try {
        const bookingsResponse = await classService.getMyBookings(sessionCookie, {
          startDate: fetchStartDate,
          endDate: fetchEndDate
        });
        for (const booking of bookingsResponse?.data || []) {
          if (!booking.is_joined && !booking.is_waited) continue;
          if (booking.is_joined) bookedOccurrenceIds.add(String(booking.id));
          if (booking.is_waited) waitlistedOccurrenceIds.add(String(booking.id));
          const normalizedBooking = typeof classService.normalizeBookingOccurrence === 'function'
            ? classService.normalizeBookingOccurrence(booking)
            : {
                startTime: booking.occurs_at || booking.start_time,
                duration: booking.duration_in_minutes || booking.duration
              };
          const interval = getOccurrenceInterval(normalizedBooking);
          if (interval) {
            occupiedIntervals.push(interval);
          }
        }
      } catch (bookingsError) {
        logger.warn('Scheduler: Failed to fetch existing bookings for overlap detection, continuing with schedule flags:', bookingsError.message);
      }
    }

    for (const cls of allClasses) {
      if (cls.isJoined || cls.isWaited) {
        if (cls.isJoined) bookedOccurrenceIds.add(String(cls.id));
        if (cls.isWaited) waitlistedOccurrenceIds.add(String(cls.id));
        const interval = getOccurrenceInterval(cls);
        if (interval) {
          occupiedIntervals.push(interval);
        }
      }
    }

    const reservedIntervals = [];
    let broadFallbackClasses = null;

    for (const tracked of autoSignupClasses) {
      const slotKey = trackedSlotKeys.get(tracked.id);
      const isDueTracked = trackedIdsNeedingCheck.has(tracked.id);

      let resolvedTracked = await maybeAutoRefreshTrackedClass(tracked, allClasses, {
        source: 'scheduler'
      });

      if (
        resolvedTracked.matches.length === 0 &&
        isDueTracked &&
        !hasServiceCandidateNearSlot(tracked, allClasses)
      ) {
        if (!broadFallbackClasses) {
          logger.warn('Scheduler optimized fetch produced no match for a tracked class; fetching broad fallback schedule');
          broadFallbackClasses = await classService.fetchClasses(sessionCookie, {
            startDate: fetchStartDate,
            endDate: fetchEndDate,
            verifyBookings: false
          });
        }

        resolvedTracked = await maybeAutoRefreshTrackedClass(tracked, broadFallbackClasses, {
          source: 'scheduler broad fallback'
        });
      }

      const activeTracked = resolvedTracked.tracked;
      const matchingClasses = resolvedTracked.matches;

      logger.info(`\n📋 Checking tracked class: ${activeTracked.service_name}`);
      logger.debug(`   Service ID: ${activeTracked.service_id}, Trainer: ${activeTracked.trainer_name || 'any'}, Location: ${activeTracked.location_name}`);
      logger.debug(`   Day: ${activeTracked.day_of_week}, Time: ${activeTracked.start_time}`);
      logger.debug(`   Match settings: trainer=${activeTracked.match_trainer}, exactTime=${activeTracked.match_exact_time}, tolerance=${activeTracked.time_tolerance}min`);

      if (matchingClasses.length === 0) {
        if (isDueTracked && slotKey) {
          slotCheckState.set(slotKey, {
            status: 'no_match',
            lastCheckedAt: nowMs,
            nextEligibleAt: nowMs + NO_MATCH_RETRY_MS
          });
        }
        continue;
      }

      for (const classToSignup of matchingClasses) {
        const classTime = new Date(classToSignup.startTime);
        const hoursUntilClass = (classTime.getTime() - nowMs) / (60 * 60 * 1000);

        logger.debug(`\nEvaluating class: ${classToSignup.serviceName} at ${classTime.toISOString()}`);
        logger.debug(`  Hours until class: ${hoursUntilClass.toFixed(2)}`);

        if (nowMs >= classTime.getTime()) {
          logger.debug('  ⏱️  Skipping: Class has already started/passed');
          continue;
        }

        const userPreferredHours = activeTracked.signup_hours_before || 46;
        const ymcaRestrictionHours = classToSignup.restrictToBookInAdvanceHours || 0;
        const signupHoursBefore = ymcaRestrictionHours > 0
          ? Math.min(userPreferredHours, ymcaRestrictionHours)
          : userPreferredHours;

        const signupTime = new Date(classTime.getTime() - (signupHoursBefore * 60 * 60 * 1000));
        const hoursUntilSignupWindow = (signupTime.getTime() - nowMs) / (60 * 60 * 1000);

        const classInterval = getOccurrenceInterval(classToSignup);
        const isJoined = Boolean(classToSignup.isJoined || bookedOccurrenceIds.has(String(classToSignup.id)));
        const isWaited = Boolean(classToSignup.isWaited || waitlistedOccurrenceIds.has(String(classToSignup.id)));

        if (isJoined) {
          logger.debug('  ⏭️  Skipping: Already enrolled in this class');
          if (classInterval) occupiedIntervals.push(classInterval);
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          continue;
        }

        if (isWaited) {
          logger.debug('  ⏭️  Skipping: Already on waitlist for this class');
          if (classInterval) occupiedIntervals.push(classInterval);
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          continue;
        }

        const successfulSignup = existingLogs.find(log =>
          String(log.occurrence_id) === String(classToSignup.id) &&
          log.status === 'success'
        );
        if (successfulSignup) {
          logger.debug('  ⏭️  Skipping: Already signed up for this occurrence (won\'t re-book even if cancelled)');
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          continue;
        }

        const cancelledSignup = existingLogs.find(log =>
          String(log.occurrence_id) === String(classToSignup.id) &&
          log.status === 'cancelled'
        );
        if (cancelledSignup) {
          logger.debug('  ⏭️  Skipping: User cancelled this occurrence');
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          continue;
        }

        if (skippedOccurrenceIds.has(String(classToSignup.id))) {
          logger.debug('  ⏭️  Skipping: User skipped auto-signup for this occurrence');
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          continue;
        }

        if (classToSignup.fullGroup && !classToSignup.canSignup && !classToSignup.canJoinWaitlist) {
          const reason = !classToSignup.waitingListEnabled
            ? 'waitlist not enabled'
            : 'waitlist is full';
          logger.debug(`  ⏭️  Skipping: Class is full and ${reason}`);
          if (slotKey) {
            slotCheckState.set(
              slotKey,
              !classToSignup.waitingListEnabled
                ? { status: 'resolved', lastCheckedAt: nowMs }
                : { status: 'waitlist_full', lastCheckedAt: nowMs, nextEligibleAt: nowMs + WAITLIST_FULL_RETRY_MS }
            );
          }
          continue;
        }

        if (nowMs < signupTime.getTime()) {
          logger.debug(`  ⏰ Waiting: Signup window opens in ${hoursUntilSignupWindow.toFixed(2)} hours`);
          if (isDueTracked && slotKey) {
            slotCheckState.set(slotKey, {
              status: 'window_not_open',
              lastCheckedAt: nowMs,
              nextEligibleAt: Math.max(nowMs + 5 * 60 * 1000, signupTime.getTime() - PRE_WINDOW_LEAD_MINUTES * 60 * 1000)
            });
          }
          if (classInterval && !occupiedIntervals.some(occ => intervalsOverlap(occ, classInterval))) {
            reservedIntervals.push({
              ...classInterval,
              serviceName: activeTracked.service_name,
              trackedId: activeTracked.id
            });
          }
          continue;
        }

        if (classInterval && occupiedIntervals.some(occ => intervalsOverlap(occ, classInterval))) {
          logger.info(`  ⏭️  Skipping ${classToSignup.serviceName}: overlaps an already-booked or higher-priority class`);
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          continue;
        }

        if (classInterval && reservedIntervals.some(res => intervalsOverlap(res, classInterval))) {
          logger.info(`  ⏳ Deferring ${classToSignup.serviceName}: waiting for higher-priority overlapping class`);
          if (slotKey) {
            slotCheckState.set(slotKey, {
              status: 'deferred',
              lastCheckedAt: nowMs,
              nextEligibleAt: nowMs + NO_MATCH_RETRY_MS
            });
          }
          continue;
        }

        const failedAttempts = existingLogs.filter(log =>
          String(log.occurrence_id) === String(classToSignup.id) &&
          log.status === 'failed'
        );

        if (failedAttempts.length > 0) {
          const lastAttempt = failedAttempts[failedAttempts.length - 1];
          const lastAttemptTimestamp = lastAttempt.signup_time || lastAttempt.timestamp;
          const lastAttemptTime = lastAttemptTimestamp ? new Date(lastAttemptTimestamp) : null;
          const minutesSinceLastAttempt = lastAttemptTime && !Number.isNaN(lastAttemptTime.getTime())
            ? (nowMs - lastAttemptTime.getTime()) / (60 * 1000)
            : Infinity;
          logger.info(`  🔄 Retry attempt #${failedAttempts.length + 1}: Last attempt was ${Number.isFinite(minutesSinceLastAttempt) ? minutesSinceLastAttempt.toFixed(1) : 'unknown'} minutes ago`);
        }

        if (!classToSignup.canSignup) {
          logger.warn('  ⚠️  WARNING: In booking window but canSignup is false - attempting anyway');
        }

        logger.info(`  ✅ ATTEMPTING TO BOOK: ${classToSignup.serviceName} at ${classTime.toISOString()}`);

        const freshLockVersion = await getFreshLockVersion(sessionCookie, classToSignup);

        try {
          const result = await classService.signupForClass(
            sessionCookie,
            classToSignup.id,
            freshLockVersion,
            true,
            classToSignup.waitingListEnabled
          );

          const statusMessage = result.waitlisted ? 'Joined waitlist' : 'Successfully signed up';
          const logEntry = {
            occurrenceId: classToSignup.id,
            serviceName: classToSignup.serviceName,
            trainerName: classToSignup.trainerName,
            locationName: classToSignup.locationName,
            classTime: classToSignup.startTime,
            status: 'success',
            errorMessage: result.waitlisted ? 'Joined waitlist' : null
          };

          await db.addSignupLog(logEntry);
          existingLogs.push({
            occurrence_id: String(classToSignup.id),
            service_name: classToSignup.serviceName,
            trainer_name: classToSignup.trainerName,
            class_time: classToSignup.startTime,
            status: 'success',
            signup_time: now.toISOString()
          });

          if (classInterval) occupiedIntervals.push(classInterval);
          if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
          if (typeof options.onBookingChanged === 'function') {
            options.onBookingChanged();
          }

          logger.info(`  ✓ ${statusMessage}: ${classToSignup.serviceName}`);
        } catch (error) {
          if (error.code === 'ALREADY_ENROLLED') {
            logger.info(`  ℹ️  Already enrolled: ${classToSignup.serviceName}`);
            await db.addSignupLog({
              occurrenceId: classToSignup.id,
              serviceName: classToSignup.serviceName,
              trainerName: classToSignup.trainerName,
              locationName: classToSignup.locationName,
              classTime: classToSignup.startTime,
              status: 'success',
              errorMessage: 'Already enrolled'
            });
            if (classInterval) occupiedIntervals.push(classInterval);
            if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
            continue;
          }

          if (error.code === 'ALREADY_ON_WAITLIST') {
            logger.info(`  ℹ️  Already on waitlist: ${classToSignup.serviceName}`);
            await db.addSignupLog({
              occurrenceId: classToSignup.id,
              serviceName: classToSignup.serviceName,
              trainerName: classToSignup.trainerName,
              locationName: classToSignup.locationName,
              classTime: classToSignup.startTime,
              status: 'success',
              errorMessage: 'Already on waitlist'
            });
            if (classInterval) occupiedIntervals.push(classInterval);
            if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
            continue;
          }

          if (error.code === 'WAITLIST_FULL') {
            const lastAttempt = failedAttempts.length > 0 ? failedAttempts[failedAttempts.length - 1] : null;
            const lastAttemptTimestamp = lastAttempt?.signup_time || lastAttempt?.timestamp;
            const lastAttemptTime = lastAttemptTimestamp ? new Date(lastAttemptTimestamp) : null;
            const minutesSinceLastAttempt = lastAttemptTime && !Number.isNaN(lastAttemptTime.getTime())
              ? (nowMs - lastAttemptTime.getTime()) / (60 * 1000)
              : Infinity;

            logger.warn(`  ⚠️  Waitlist is full - will retry after backoff (attempt #${failedAttempts.length + 1})`);

            if (minutesSinceLastAttempt >= 4 || failedAttempts.length === 0) {
              await db.addSignupLog({
                occurrenceId: classToSignup.id,
                serviceName: classToSignup.serviceName,
                trainerName: classToSignup.trainerName,
                locationName: classToSignup.locationName,
                classTime: classToSignup.startTime,
                status: 'failed',
                errorMessage: 'Waitlist full - will retry'
              });
            }
            if (slotKey) {
              slotCheckState.set(slotKey, {
                status: 'waitlist_full',
                lastCheckedAt: nowMs,
                nextEligibleAt: nowMs + WAITLIST_FULL_RETRY_MS
              });
            }
            continue;
          }

          if (error.code === 'WAITLIST_NOT_AVAILABLE' || error.code === 'WAITLIST_NOT_ENABLED') {
            const message = error.code === 'WAITLIST_NOT_ENABLED'
              ? 'Class full, waitlist not enabled'
              : 'Class full, waitlist not available';
            logger.warn(`  ⚠️  ${message}: ${classToSignup.serviceName}`);
            await db.addSignupLog({
              occurrenceId: classToSignup.id,
              serviceName: classToSignup.serviceName,
              trainerName: classToSignup.trainerName,
              locationName: classToSignup.locationName,
              classTime: classToSignup.startTime,
              status: 'failed',
              errorMessage: message
            });
            if (slotKey) slotCheckState.set(slotKey, { status: 'resolved', lastCheckedAt: nowMs });
            continue;
          }

          if (error.code === 'UPSTREAM_AUTH_REJECTED') {
            const message = 'YMCA rejected signup after CSRF/session refresh';
            logger.error(`  ✗ Upstream session/authenticity failure for: ${classToSignup.serviceName}`);

            await db.addSignupLog({
              occurrenceId: classToSignup.id,
              serviceName: classToSignup.serviceName,
              trainerName: classToSignup.trainerName,
              locationName: classToSignup.locationName,
              classTime: classToSignup.startTime,
              status: 'failed',
              errorMessage: message
            });
            if (slotKey) {
              slotCheckState.set(slotKey, {
                status: 'error',
                lastCheckedAt: nowMs,
                nextEligibleAt: nowMs + ERROR_RETRY_MS
              });
            }
            continue;
          }

          logger.error(`  ✗ Failed to sign up for: ${classToSignup.serviceName}`, error.message);

          await db.addSignupLog({
            occurrenceId: classToSignup.id,
            serviceName: classToSignup.serviceName,
            trainerName: classToSignup.trainerName,
            locationName: classToSignup.locationName,
            classTime: classToSignup.startTime,
            status: 'failed',
            errorMessage: error.message
          });
          if (slotKey) {
            slotCheckState.set(slotKey, {
              status: 'error',
              lastCheckedAt: nowMs,
              nextEligibleAt: nowMs + ERROR_RETRY_MS
            });
          }
        }
      }
    }
  } catch (error) {
    logger.error('Scheduler check error:', error);
    throw error;
  }
}

module.exports = {
  checkAndSignup,
  notifyTrackedClassesChanged,
  resetState,
  getNextOccurrence,
  getOccurrenceInterval,
  intervalsOverlap
};
