const crypto = require('crypto');
const axios = require('axios');
const logger = require('../logger');
const config = require('../config');
const db = require('../database');

const API_BASE_URL = process.env.API_BASE_URL || 'https://ymca-triangle.fisikal.com/api/web';
const YMCA_URL = process.env.YMCA_URL || 'https://ymca-triangle.fisikal.com';

let cachedClientId = null;
let cachedClientIdFingerprint = null;
let cachedCsrfToken = null;
let cachedCsrfFingerprint = null;
let cachedClubConfig = null;
let cachedClubConfigFingerprint = null;
let cachedClubConfigAt = 0;
let cachedUserProfile = null;
let cachedUserProfileFingerprint = null;
let cachedUserProfileAt = 0;
const CLUB_CONFIG_TTL_MS = 60 * 60 * 1000; // refresh club settings at most hourly
const USER_PROFILE_TTL_MS = 60 * 60 * 1000; // refresh user profile at most hourly
const WEB_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function fingerprintSessionCookie(sessionCookie) {
  if (!sessionCookie) {
    return null;
  }

  return crypto.createHash('sha256').update(sessionCookie).digest('hex');
}

function invalidateCachedSessionState() {
  cachedClientId = null;
  cachedClientIdFingerprint = null;
  cachedCsrfToken = null;
  cachedCsrfFingerprint = null;
  cachedClubConfig = null;
  cachedClubConfigFingerprint = null;
  cachedClubConfigAt = 0;
  cachedUserProfile = null;
  cachedUserProfileFingerprint = null;
  cachedUserProfileAt = 0;
}

function getErrorPayload(error) {
  return error.response?.data;
}

function formatErrorPayload(error) {
  const payload = getErrorPayload(error);
  if (typeof payload === 'string') {
    return payload;
  }

  return JSON.stringify(payload, null, 2);
}

function extractErrorMessage(error) {
  const payload = getErrorPayload(error);
  if (typeof payload === 'string') {
    return payload;
  }

  return payload?.exception || payload?.error || error.message;
}

function isUpstreamAuthRejectedResponse(error) {
  if (error.response?.status !== 422) {
    return false;
  }

  const payload = getErrorPayload(error);
  const payloadText = typeof payload === 'string'
    ? payload
    : JSON.stringify(payload || '');
  const contentType = String(
    error.response?.headers?.['content-type'] ||
    error.response?.headers?.['Content-Type'] ||
    ''
  );

  return contentType.includes('text/html') ||
    payloadText.includes('The change you wanted was rejected') ||
    payloadText.includes('<!DOCTYPE html');
}

function createUpstreamAuthRejectedError(action, error) {
  const upstreamError = new Error(`YMCA rejected the ${action} request after session refresh.`);
  upstreamError.code = 'UPSTREAM_AUTH_REJECTED';
  upstreamError.status = 502;
  upstreamError.originalError = getErrorPayload(error) || error.message;
  return upstreamError;
}

async function withCsrfRefreshRetry(sessionCookie, action, requestFn) {
  try {
    return await requestFn({ forceRefresh: false });
  } catch (error) {
    if (!isUpstreamAuthRejectedResponse(error)) {
      throw error;
    }

    logger.warn(`Upstream rejected ${action} with HTML 422. Refreshing CSRF token and retrying once...`);

    try {
      return await requestFn({ forceRefresh: true });
    } catch (retryError) {
      if (isUpstreamAuthRejectedResponse(retryError)) {
        logger.error(`Upstream continued rejecting ${action} after CSRF refresh.`);
        throw createUpstreamAuthRejectedError(action, retryError);
      }

      throw retryError;
    }
  }
}

async function fetchLandingPageMetadata(sessionCookie) {
  if (!sessionCookie) {
    return { csrfToken: null, clubConfig: null };
  }

  const sessionFingerprint = fingerprintSessionCookie(sessionCookie);
  const response = await axios.get(YMCA_URL, {
    headers: {
      'Cookie': sessionCookie,
      'User-Agent': WEB_USER_AGENT
    }
  });

  const html = typeof response.data === 'string' ? response.data : '';
  const csrfMatch = html.match(/<meta name="csrf-token" content="([^"]+)"/);
  const csrfToken = csrfMatch ? csrfMatch[1] : null;
  if (csrfToken) {
    cachedCsrfToken = csrfToken;
    cachedCsrfFingerprint = sessionFingerprint;
  }

  let clubConfig = null;
  const bootstrap = extractBootstrapConfig(html);
  if (bootstrap) {
    clubConfig = normalizeClubConfig(bootstrap);
    cachedClubConfig = clubConfig;
    cachedClubConfigFingerprint = sessionFingerprint;
    cachedClubConfigAt = Date.now();
    logger.info(
      `Club config: enable_late_cancelling=${clubConfig.enableLateCancelling}, ` +
      `appointment_billing_time=${clubConfig.appointmentBillingTimeHours}h`
    );
  }

  return { csrfToken, clubConfig };
}

async function getCSRFToken(sessionCookie, options = {}) {
  const { forceRefresh = false } = options;
  const sessionFingerprint = fingerprintSessionCookie(sessionCookie);

  if (!forceRefresh && cachedCsrfToken && cachedCsrfFingerprint === sessionFingerprint) {
    return cachedCsrfToken;
  }

  if (!sessionCookie) {
    return null;
  }

  cachedCsrfToken = null;
  cachedCsrfFingerprint = sessionFingerprint;

  try {
    const { csrfToken } = await fetchLandingPageMetadata(sessionCookie);
    return csrfToken;
  } catch (error) {
    logger.warn('Could not fetch CSRF token:', error.message);
    return null;
  }
}

// The Fisikal SPA bootstraps its club configuration into the landing page as an
// escaped-JSON string argument to Opal's `configuration` component:
//   ...$component("configuration").$klass().$instance()["$configure!"]("{...}")
// We scrape that to learn the club-wide cancellation settings that govern late
// cancel — `enable_late_cancelling` and the default `appointment_billing_time`
// (hours) — which are not available from any /api/web JSON endpoint.
function extractBootstrapConfig(html) {
  if (typeof html !== 'string') {
    return null;
  }

  const markers = [
    '["$configure!"](',
    '$component("configuration")'
  ];
  let openIdx = -1;
  for (const marker of markers) {
    const at = html.indexOf(marker);
    if (at === -1) {
      continue;
    }
    // The argument is the first string literal after the call's "](".
    const call = html.indexOf('](', at);
    openIdx = html.indexOf('"', call === -1 ? at + marker.length : call);
    if (openIdx !== -1) {
      break;
    }
  }
  if (openIdx === -1) {
    return null;
  }

  // Walk to the matching unescaped closing quote of the JS string literal.
  let i = openIdx + 1;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') {
      break;
    }
  }
  if (html[i] !== '"') {
    return null;
  }

  const literal = html.slice(openIdx, i + 1); // includes both quotes
  try {
    const jsonText = JSON.parse(literal); // decode JS/JSON string literal -> inner JSON text
    return JSON.parse(jsonText);
  } catch (error) {
    return null;
  }
}

function normalizeClubConfig(bootstrap) {
  const settings = (bootstrap && bootstrap.current_club_settings) || {};
  const billingHours = Number(bootstrap && bootstrap.appointment_billing_time);
  return {
    enableLateCancelling: settings.enable_late_cancelling === true,
    appointmentBillingTimeHours: Number.isFinite(billingHours) ? billingHours : 0,
    timeZone: (bootstrap && bootstrap.time_zone_name) || null
  };
}

async function getClubConfiguration(sessionCookie, { forceRefresh = false } = {}) {
  const sessionFingerprint = fingerprintSessionCookie(sessionCookie);

  if (
    !forceRefresh &&
    cachedClubConfig &&
    cachedClubConfigFingerprint === sessionFingerprint &&
    (Date.now() - cachedClubConfigAt) < CLUB_CONFIG_TTL_MS
  ) {
    return cachedClubConfig;
  }

  if (!sessionCookie) {
    return null;
  }

  try {
    const { clubConfig } = await fetchLandingPageMetadata(sessionCookie);
    if (!clubConfig) {
      logger.warn('Could not locate club configuration bootstrap in landing page');
      return null;
    }
    return clubConfig;
  } catch (error) {
    logger.warn('Could not fetch club configuration:', error.message);
    return null;
  }
}

function buildApiHeaders(sessionCookie, csrfToken, extraHeaders = {}) {
  return {
    'Cookie': sessionCookie,
    'Accept': '*/*',
    'User-Agent': WEB_USER_AGENT,
    'X-Requested-With': 'XMLHttpRequest',
    'Referer': `${YMCA_URL}/`,
    'Origin': YMCA_URL,
    ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    ...extraHeaders
  };
}

async function getUserClientId(sessionCookie) {
  const sessionFingerprint = fingerprintSessionCookie(sessionCookie);

  if (cachedClientId && cachedClientIdFingerprint === sessionFingerprint) {
    return cachedClientId;
  }
  
  // Get from database (auto-populated during login)
  try {
    const dbClientId = await db.getClientId();
    if (dbClientId) {
      cachedClientId = dbClientId;
      cachedClientIdFingerprint = sessionFingerprint;
      logger.info(`Using auto-detected client_id: ${cachedClientId}`);
      return cachedClientId;
    }
  } catch (error) {
    logger.warn('Could not read client_id from database:', error.message);
  }
  
  logger.warn('⚠️  No client_id found');
  logger.warn('   Client ID is auto-detected during login');
  logger.warn('   Enrollment detection will be inaccurate without it');
  
  return null;
}

function enrichClassesWithBookingsList(classes, allBookings = [], appConfig = config.getConfig()) {
  if (!classes || classes.length === 0) {
    return classes;
  }

  const waitlistLimit = appConfig?.waitlistLimit ?? 5;
  const now = new Date();
  const enrolledOccurrenceIds = new Set(
    allBookings.filter(b => b.is_joined).map(b => String(b.id))
  );
  const waitlistedOccurrenceIds = new Set(
    allBookings.filter(b => b.is_waited).map(b => String(b.id))
  );

  logger.debug(`Found ${allBookings.length} bookings (${enrolledOccurrenceIds.size} enrolled, ${waitlistedOccurrenceIds.size} waitlisted)`);

  classes.forEach(cls => {
    const idKey = String(cls.id);
    const actuallyEnrolled = enrolledOccurrenceIds.has(idKey);
    const actuallyWaitlisted = waitlistedOccurrenceIds.has(idKey);

    if (actuallyEnrolled !== cls.isJoined) {
      logger.debug(`✓ Corrected enrollment for class ${cls.id} (${cls.serviceName}): was ${cls.isJoined}, now ${actuallyEnrolled}`);
    }

    if (actuallyWaitlisted !== cls.isWaited) {
      logger.debug(`✓ Corrected waitlist status for class ${cls.id} (${cls.serviceName}): was ${cls.isWaited}, now ${actuallyWaitlisted}`);
    }

    cls.isJoined = actuallyEnrolled;
    cls.isWaited = actuallyWaitlisted;

    const classStartTime = new Date(cls.startTime);
    const restrictHours = cls.restrictToBookInAdvanceHours || 0;
    const bookingWindowOpen = restrictHours === 0 ||
      (classStartTime.getTime() - now.getTime()) <= (restrictHours * 60 * 60 * 1000);

    cls.canSignup = !cls.isJoined &&
                   !cls.fullGroup &&
                   bookingWindowOpen &&
                   now < classStartTime &&
                   (cls.status === 'Scheduled' || cls.status === 'Rescheduled');

    const waitlistHasRoom = (cls.totalOnWaitingList || 0) < waitlistLimit;
    cls.canJoinWaitlist = !cls.isJoined &&
                         !cls.isWaited &&
                         cls.fullGroup &&
                         cls.waitingListEnabled &&
                         waitlistHasRoom &&
                         bookingWindowOpen &&
                         now < classStartTime &&
                         (cls.status === 'Scheduled' || cls.status === 'Rescheduled');
  });

  const joinedCount = classes.filter(c => c.isJoined).length;
  const waitedCount = classes.filter(c => c.isWaited).length;
  logger.debug(`Booking verification complete. Enrolled: ${joinedCount}, Waitlisted: ${waitedCount} out of ${classes.length} classes`);

  return classes;
}

async function enrichClassesWithBookingStatus(sessionCookie, classes, clientId) {
  if (!classes || classes.length === 0) {
    return classes;
  }

  // Get waitlist limit from config
  const appConfig = config.getConfig();
  const waitlistLimit = appConfig.waitlistLimit ?? 5;

  if (!clientId) {
    logger.debug('No client ID available, using is_joined flags from occurrences API');
    const now = new Date();

    classes.forEach(cls => {
      const classStartTime = new Date(cls.startTime);
      const restrictHours = cls.restrictToBookInAdvanceHours || 0;
      const bookingWindowOpen = restrictHours === 0 ||
        (classStartTime.getTime() - now.getTime()) <= (restrictHours * 60 * 60 * 1000);

      cls.canSignup = !cls.isJoined &&
                     !cls.fullGroup &&
                     bookingWindowOpen &&
                     now < classStartTime &&
                     (cls.status === 'Scheduled' || cls.status === 'Rescheduled');

      // Check if waitlist has room (totalOnWaitingList < waitlistLimit)
      const waitlistHasRoom = (cls.totalOnWaitingList || 0) < waitlistLimit;
      cls.canJoinWaitlist = !cls.isJoined &&
                           !cls.isWaited &&
                           cls.fullGroup &&
                           cls.waitingListEnabled &&
                           waitlistHasRoom &&
                           bookingWindowOpen &&
                           now < classStartTime &&
                           (cls.status === 'Scheduled' || cls.status === 'Rescheduled');
    });

    const joinedCount = classes.filter(c => c.isJoined).length;
    logger.debug(`Classes with isJoined=true: ${joinedCount} out of ${classes.length}`);
    
    return classes;
  }

  // Fetch user's enrolled classes using the bookings endpoint
  try {
    logger.debug(`Fetching enrolled classes for client_id: ${clientId}...`);
    
    const now = new Date();
    const endDate = new Date();
    endDate.setDate(endDate.getDate() + 30);
    
    const filterObj = {
      filter: [
        { by: 'status', with: ['Rescheduled', 'Scheduled', 'Reminded', 'Completed', 'Requested', 'Counted', 'Verified'] },
        { by: 'since', with: now.toISOString() },
        { by: 'till', with: endDate.toISOString() }
      ]
    };
    
    // OPTIMIZATION: Filter by service IDs to reduce payload when checking specific classes
    const uniqueServiceIds = [...new Set(classes.map(c => c.serviceId).filter(Boolean))];
    if (uniqueServiceIds.length > 0 && uniqueServiceIds.length < 20) {
      // Only add service_id filter if we have a reasonable number of services
      // This dramatically reduces the response size for targeted queries
      filterObj.filter.push({ by: 'service_id', with: uniqueServiceIds });
      logger.debug(`Optimized booking check: Filtering by ${uniqueServiceIds.length} service IDs`);
    }
    
    const jsonParam = encodeURIComponent(JSON.stringify(filterObj));
    const url = `${API_BASE_URL}/schedule/occurrences/bookings?json=${jsonParam}`;
    
    const response = await axios.get(url, {
      headers: {
        'Cookie': sessionCookie,
        'Accept': '*/*',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });
    
    const allBookings = response.data?.data || [];
    return enrichClassesWithBookingsList(classes, allBookings, appConfig);
  } catch (error) {
    logger.error('Failed to fetch enrolled classes:', error.message);
    logger.warn('Falling back to is_joined flags from initial query');
    return classes;
  }
}

async function fetchClasses(sessionCookie, filters = {}) {
  try {
    const appConfig = config.getConfig();
    const today = new Date();
    const nextWeek = new Date();
    nextWeek.setDate(nextWeek.getDate() + 7);

    const requestedServiceIds = (filters.serviceIds || []).map(String);
    const requestedTrainerIds = (filters.trainerIds || []).map(String);

    const createFilterObject = ({ includeServiceFilter = true, includeTrainerFilter = true } = {}) => {
      const filterObj = {
        filter: [
          { by: 'status', with: ['Rescheduled', 'Scheduled', 'Reminded', 'Completed', 'Requested', 'Counted', 'Verified'] },
          { by: 'since', with: filters.startDate || today.toISOString() },
          ...(filters.endDate === null ? [] : [{ by: 'till', with: filters.endDate || nextWeek.toISOString() }])
        ]
      };

      if (filters.skipLocationFilter) {
        logger.debug('Skipping location filter (skipLocationFilter=true)');
      } else if (filters.locationId) {
        logger.debug(`Using explicit locationId filter: ${filters.locationId}`);
        filterObj.filter.push({ by: 'location_id', with: [filters.locationId] });
      } else if (appConfig.preferredLocations && appConfig.preferredLocations.length > 0) {
        logger.debug(`Applying preferred locations from config: ${appConfig.preferredLocations.join(', ')}`);
        filterObj.filter.push({ by: 'location_id', with: appConfig.preferredLocations });
      } else {
        logger.debug('No location filter applied - fetching from ALL locations');
      }

      if (includeServiceFilter && requestedServiceIds.length > 0) {
        logger.debug(`Applying service_id filter: ${requestedServiceIds.join(', ')}`);
        filterObj.filter.push({ by: 'service_id', with: requestedServiceIds });
      }

      if (includeTrainerFilter && requestedTrainerIds.length > 0) {
        logger.debug(`Applying trainer_id filter: ${requestedTrainerIds.join(', ')}`);
        filterObj.filter.push({ by: 'trainer_id', with: requestedTrainerIds });
      }

      if (filters.limit && filters.limit > 0) {
        const start = filters.offset || 0;
        filterObj.limit = { start: start, count: filters.limit };
        logger.debug(`Applying pagination: start=${start}, count=${filters.limit}`);
      }

      filterObj.sorters = {
        occurs_at: true,
        location_name: true,
        service_title: true
      };

      return filterObj;
    };

    const fetchOccurrences = async (filterObj) => {
      const csrfToken = await getCSRFToken(sessionCookie);
      const headers = buildApiHeaders(sessionCookie, csrfToken);
      const occurrences = [];
      let offset = 0;
      do {
        const pageFilter = filters.allPages
          ? { ...filterObj, limit: { start: offset, count: 500 } }
          : filterObj;
        const jsonParam = encodeURIComponent(JSON.stringify(pageFilter));
        const url = `${API_BASE_URL}/schedule/occurrences?all_service_categories=true&json=${jsonParam}`;
        const response = await axios.get(url, { headers });
        const page = response.data?.data || response.data?.occurrences || [];
        occurrences.push(...page);
        if (!filters.allPages || page.length < 500) break;
        offset += page.length;
      } while (true);
      logger.debug('Occurrences count:', occurrences.length);
      return occurrences;
    };

    logger.debug('Config loaded:', JSON.stringify(appConfig, null, 2));
    logger.debug('Filters provided:', JSON.stringify(filters, null, 2));
    let occurrences = await fetchOccurrences(createFilterObject());

    if (
      occurrences.length === 0 &&
      (requestedServiceIds.length > 0 || requestedTrainerIds.length > 0)
    ) {
      logger.warn('Optimized schedule query returned 0 classes. Retrying without upstream service/trainer filters and filtering locally.');
      occurrences = await fetchOccurrences(
        createFilterObject({ includeServiceFilter: false, includeTrainerFilter: false })
      );
    }

    if (occurrences.length > 0) {
      logger.debug('Sample occurrence data:', JSON.stringify(occurrences[0], null, 2));
      
      // Log lap lane occurrences for debugging
      const lapLanes = occurrences.filter(o => o.service_title?.includes('Lap Lane'));
      if (lapLanes.length > 0) {
        logger.debug('Lap Lane occurrence data:', JSON.stringify(lapLanes[0], null, 2));
      }
      
      let classes = occurrences.map((occurrence, index) => {
        try {
          const startTime = occurrence.occurs_at || occurrence.start_time;
          const duration = occurrence.duration_in_minutes || occurrence.duration || 0;
          
          let endTime = null;
          if (startTime && duration) {
            const startDate = new Date(startTime);
            const endDate = new Date(startDate.getTime() + duration * 60000);
            endTime = endDate.toISOString();
          }
          
          const now = new Date();
          const classStartTime = new Date(startTime);
          const restrictHours = occurrence.restrict_to_book_in_advance_time_in_hours || 0;
          const bookingWindowOpen = restrictHours === 0 || 
            (classStartTime.getTime() - now.getTime()) <= (restrictHours * 60 * 60 * 1000);
          
          const canSignup = !occurrence.is_joined &&
                           !occurrence.full_group &&
                           bookingWindowOpen &&
                           now < classStartTime &&
                           (occurrence.status === 'Scheduled' || occurrence.status === 'Rescheduled');

          // Can join waitlist if class is full but waitlist is enabled and has room
          const waitlistLimit = appConfig.waitlistLimit ?? 5;
          const waitlistHasRoom = (occurrence.total_on_waiting_list || 0) < waitlistLimit;
          const canJoinWaitlist = !occurrence.is_joined &&
                                  !occurrence.is_waited &&
                                  occurrence.full_group &&
                                  occurrence.waiting_list_enabled &&
                                  waitlistHasRoom &&
                                  bookingWindowOpen &&
                                  now < classStartTime &&
                                  (occurrence.status === 'Scheduled' || occurrence.status === 'Rescheduled');

          const spotsTotal = occurrence.service_group_size || 0;
          const attendedCount = occurrence.attended_clients_count || 0;
          const spotsAvailable = Math.max(0, spotsTotal - attendedCount);
          
          return {
            id: occurrence.id,
            serviceId: occurrence.service_id || occurrence.service?.id,
            serviceName: occurrence.service_title || occurrence.service?.name,
            serviceCategoryId: occurrence.service_category_id,
            serviceCategoryName: occurrence.service_category_name,
            serviceType: occurrence.service_type,
            trainerId: occurrence.trainer_id || occurrence.trainer?.id,
            trainerName: occurrence.trainer_name || occurrence.trainer?.name,
            locationId: occurrence.location_id || occurrence.location?.id,
            locationName: occurrence.location_name || occurrence.location?.name,
            subLocationName: occurrence.sub_location_name || occurrence.subLocationName || null,
            startTime,
            endTime,
            duration,
            spotsAvailable,
            spotsTotal,
            status: occurrence.status,
            isJoined: occurrence.is_joined,
            isWaited: occurrence.is_waited,
            isReadonly: occurrence.is_readonly,
            fullGroup: occurrence.full_group,
            waitingListEnabled: occurrence.waiting_list_enabled,
            positionOnWaitingList: occurrence.position_on_waiting_list,
            totalOnWaitingList: occurrence.total_on_waiting_list,
            canSignup,
            canJoinWaitlist,
            restrictToBookInAdvanceHours: occurrence.restrict_to_book_in_advance_time_in_hours,
            appointmentCancelTimeHours: occurrence.appointment_cancel_time_in_hours,
            appointmentCancelTimeMinutes: occurrence.appointment_cancel_time_in_minutes,
            lock_version: occurrence.lock_version
          };
        } catch (error) {
          logger.error(`Error processing occurrence at index ${index}:`, error.message);
          logger.error('Occurrence data:', JSON.stringify(occurrence, null, 2));
          return null;
        }
      }).filter(c => c !== null);

      if (requestedServiceIds.length > 0) {
        classes = classes.filter(cls => requestedServiceIds.includes(String(cls.serviceId)));
      }

      if (requestedTrainerIds.length > 0) {
        classes = classes.filter(cls => requestedTrainerIds.includes(String(cls.trainerId)));
      }
      
      // Filter out readonly services (lap lanes, pool reservations, etc.)
      const filteredClasses = classes.filter(c => !c.isReadonly);
      const readonlyCount = classes.length - filteredClasses.length;
      if (readonlyCount > 0) {
        logger.debug(`Filtered out ${readonlyCount} readonly services (pool lanes, etc.)`);
      }
      
      const verifyBookings = filters.verifyBookings !== false;
      if (verifyBookings) {
        const clientId = await getUserClientId(sessionCookie);
        return await enrichClassesWithBookingStatus(sessionCookie, filteredClasses, clientId);
      }
      
      return filteredClasses;
    }

    logger.debug('No occurrences found in response, returning empty array');
    return [];
  } catch (error) {
    logger.error('Error fetching classes:', error.response?.data || error.message);
    logger.error('Error details:', {
      status: error.response?.status,
      statusText: error.response?.statusText,
      headers: error.response?.headers
    });
    throw error;
  }
}

async function getOccurrenceDetails(sessionCookie, occurrenceId) {
  try {
    const response = await axios.get(
      `${API_BASE_URL}/schedule/occurrences/${occurrenceId}`,
      {
        headers: buildApiHeaders(sessionCookie, await getCSRFToken(sessionCookie))
      }
    );
    return response.data;
  } catch (error) {
    logger.error('Error fetching occurrence details:', error.response?.data || error.message);
    return null;
  }
}

async function signupForClass(sessionCookie, occurrenceId, lockVersion = null, tryWaitlist = true, waitingListEnabled = true) {
  try {
    // Try to get lock_version if not provided, but don't fail if we can't get it
    if (lockVersion === null || lockVersion === undefined) {
      try {
        const details = await getOccurrenceDetails(sessionCookie, occurrenceId);
        if (details?.occurrence?.lock_version !== undefined) {
          lockVersion = details.occurrence.lock_version;
          logger.debug(`Fetched lock_version from details: ${lockVersion}`);
        } else {
          logger.debug('⚠️  lock_version not available from API, attempting signup anyway...');
        }
      } catch (error) {
        logger.debug(`⚠️  Could not fetch occurrence details (${error.message}), attempting signup without lock_version...`);
      }
    } else {
      logger.debug(`Using provided lock_version: ${lockVersion}`);
    }
    
    const payload = (lockVersion !== null && lockVersion !== undefined) ? { lock_version: lockVersion } : {};
    const response = await withCsrfRefreshRetry(
      sessionCookie,
      'signup',
      async ({ forceRefresh = false } = {}) => {
        const csrfToken = await getCSRFToken(sessionCookie, { forceRefresh });

        if (!csrfToken) {
          logger.warn('No CSRF token available, attempting without it...');
        }

        const formData = new URLSearchParams();
        formData.append('json', JSON.stringify(payload));

        logger.info(`Attempting to join occurrence ${occurrenceId} with payload:`, payload);

        return axios.post(
          `${API_BASE_URL}/schedule/occurrences/${occurrenceId}/join`,
          formData.toString(),
          {
            headers: buildApiHeaders(sessionCookie, csrfToken, {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
            })
          }
        );
      }
    );

    logger.info('✓ Successfully joined class');
    logger.debug('Response data:', JSON.stringify(response.data, null, 2));
    return response.data;
  } catch (error) {
    if (error.code === 'UPSTREAM_AUTH_REJECTED') {
      throw error;
    }

    const errorData = getErrorPayload(error);
    const errorMessage = extractErrorMessage(error);
    const status = error.response?.status;
    
    logger.error(`Join request failed with status ${status}:`, errorMessage);
    logger.error('Full error response:', formatErrorPayload(error));
    
    // Check if already enrolled
    if (status === 422) {
      if (errorMessage && (errorMessage.includes('already') || errorMessage.includes('enrolled') || errorMessage.includes('joined'))) {
        logger.info('ℹ️  Already enrolled in this class');
        const alreadyEnrolledError = new Error('Already enrolled in this class');
        alreadyEnrolledError.code = 'ALREADY_ENROLLED';
        throw alreadyEnrolledError;
      }
      
      // Class is full, try waitlist if enabled
      if (tryWaitlist && waitingListEnabled) {
        logger.info('Class full, trying waitlist...');
        try {
          return await joinWaitlist(sessionCookie, occurrenceId, lockVersion);
        } catch (waitlistError) {
          // If waitlist fails with 404, might mean already enrolled or waitlist disabled
          if (waitlistError.response?.status === 404) {
            logger.warn('⚠️  Waitlist endpoint not found (404) - might be already enrolled or waitlist disabled');
            const notAvailableError = new Error('Class full and waitlist not available');
            notAvailableError.code = 'WAITLIST_NOT_AVAILABLE';
            throw notAvailableError;
          }
          throw waitlistError;
        }
      } else if (tryWaitlist && !waitingListEnabled) {
        logger.warn('⚠️  Class is full but waitlist is not enabled');
        const notAvailableError = new Error('Class full and waitlist not enabled');
        notAvailableError.code = 'WAITLIST_NOT_ENABLED';
        throw notAvailableError;
      }
    }
    throw error;
  }
}

async function joinWaitlist(sessionCookie, occurrenceId, lockVersion = null) {
  try {
    const sendWaitlistRequest = async (payload, forceRefresh = false) => {
      const csrfToken = await getCSRFToken(sessionCookie, { forceRefresh });

      if (!csrfToken) {
        logger.warn('No CSRF token available, attempting without it...');
      }

      const formData = new URLSearchParams();
      formData.append('json', JSON.stringify(payload));

      logger.info(`Attempting to join waitlist for occurrence ${occurrenceId} with payload:`, payload);

      return axios.put(
        `${API_BASE_URL}/schedule/occurrences/${occurrenceId}/wait`,
        formData.toString(),
        {
          headers: buildApiHeaders(sessionCookie, csrfToken, {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
          })
        }
      );
    };

    const initialPayload = (lockVersion !== null && lockVersion !== undefined)
      ? { lock_version: lockVersion }
      : {};

    // YMCA uses PUT for waitlist, not POST
    const response = await withCsrfRefreshRetry(
      sessionCookie,
      'waitlist join',
      async ({ forceRefresh = false } = {}) => sendWaitlistRequest(initialPayload, forceRefresh)
    );

    logger.info('✓ Successfully joined waitlist');
    return { ...response.data, waitlisted: true };
  } catch (error) {
    if (error.code === 'UPSTREAM_AUTH_REJECTED') {
      throw error;
    }

    const errorData = getErrorPayload(error);
    const errorMessage = extractErrorMessage(error);
    const status = error.response?.status;
    
    if (status === 404) {
      logger.warn('⚠️  Waitlist endpoint not found (404) - waitlist may be disabled or you may already be enrolled');
      const notAvailableError = new Error('Waitlist not available');
      notAvailableError.code = 'WAITLIST_NOT_AVAILABLE';
      throw notAvailableError;
    } else if (status === 422) {
      if (lockVersion !== null && lockVersion !== undefined) {
        logger.warn('⚠️  Waitlist request rejected with lock_version, retrying without lock_version');
        try {
          const retryResponse = await sendWaitlistRequest({});
          logger.info('✓ Successfully joined waitlist (retry without lock_version)');
          return { ...retryResponse.data, waitlisted: true };
        } catch (retryError) {
          logger.warn('Retry without lock_version failed:', retryError.response?.data || retryError.message);
        }
      }
      if (errorMessage && errorMessage.toLowerCase().includes('full')) {
        logger.warn('⚠️  Waitlist is full - will retry');
        const fullError = new Error('Waitlist is full');
        fullError.code = 'WAITLIST_FULL';
        throw fullError;
      } else if (errorMessage && (errorMessage.toLowerCase().includes('already') || errorMessage.toLowerCase().includes('waited'))) {
        logger.info('ℹ️  Already on waitlist');
        const alreadyError = new Error('Already on waitlist');
        alreadyError.code = 'ALREADY_ON_WAITLIST';
        throw alreadyError;
      }
    }
    
    logger.error('Failed to join waitlist:', errorData || error.message);
    throw error;
  }
}

async function getMyBookings(sessionCookie, filters = {}) {
  try {
    // The bookings endpoint requires a status filter to work properly
    const filterObj = {
      filter: [
        {
          by: 'status',
          with: ['Rescheduled', 'Scheduled', 'Reminded', 'Completed', 'Requested', 'Counted', 'Verified']
        }
      ]
    };
    
    if (filters.startDate) {
      filterObj.filter.push({ by: 'since', with: filters.startDate });
    }
    
    if (filters.endDate) {
      filterObj.filter.push({ by: 'till', with: filters.endDate });
    }
    
    if (filters.locationId) {
      filterObj.filter.push({ by: 'location_id', with: [filters.locationId] });
    }

    const jsonParam = encodeURIComponent(JSON.stringify(filterObj));
    const url = `${API_BASE_URL}/schedule/occurrences/bookings?json=${jsonParam}`;
    
    const response = await axios.get(url, {
      headers: buildApiHeaders(sessionCookie, await getCSRFToken(sessionCookie))
    });

    return response.data;
  } catch (error) {
    logger.error('Error fetching bookings:', error.response?.data || error.message);
    throw error;
  }
}

async function cancelBooking(sessionCookie, occurrenceId) {
  try {
    logger.info(`Attempting to cancel occurrence ${occurrenceId}...`);
    logger.debug(`Session cookie: ${sessionCookie.substring(0, 50)}...`);

    const response = await withCsrfRefreshRetry(
      sessionCookie,
      'cancel booking',
      async ({ forceRefresh = false } = {}) => {
        const csrfToken = await getCSRFToken(sessionCookie, { forceRefresh });
        logger.debug(`CSRF token obtained: ${csrfToken ? csrfToken.substring(0, 20) + '...' : 'NONE'}`);

        if (!csrfToken) {
          throw new Error('Failed to obtain CSRF token. Session may be invalid.');
        }

        const formData = new URLSearchParams();
        formData.append('json', JSON.stringify({}));

        logger.debug(`Making DELETE request to: ${API_BASE_URL}/schedule/occurrences/${occurrenceId}/cancel`);

        return axios.delete(
          `${API_BASE_URL}/schedule/occurrences/${occurrenceId}/cancel`,
          {
            headers: buildApiHeaders(sessionCookie, csrfToken, {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
            }),
            data: formData.toString()
          }
        );
      }
    );

    logger.info('✓ Successfully cancelled booking');
    return response.data;
  } catch (error) {
    if (error.code === 'UPSTREAM_AUTH_REJECTED') {
      throw error;
    }

    const errorData = getErrorPayload(error);
    const status = error.response?.status;

    let errorMessage = 'Failed to cancel booking';

    if (status === 400 && errorData?.exception) {
      errorMessage = `Cannot cancel this class. The YMCA API returned: ${errorData.exception}. This may mean you're not enrolled, the class has started, or the cancellation deadline has passed.`;
    } else if (status === 404) {
      errorMessage = 'Class not found or you are not enrolled in this class.';
    } else if (status === 422) {
      errorMessage = 'Cannot cancel this class. You may not have permission or the class cannot be cancelled at this time.';
    } else if (errorData) {
      errorMessage = `Failed to cancel booking: ${JSON.stringify(errorData)}`;
    } else {
      errorMessage = `Failed to cancel booking: ${error.message}`;
    }

    logger.error(errorMessage);
    const err = new Error(errorMessage);
    err.status = status;
    err.originalError = errorData;
    throw err;
  }
}

async function lateCancelBooking(sessionCookie, occurrenceId) {
  try {
    logger.info(`Attempting to late cancel occurrence ${occurrenceId}...`);

    const response = await withCsrfRefreshRetry(
      sessionCookie,
      'late cancel booking',
      async ({ forceRefresh = false } = {}) => {
        const csrfToken = await getCSRFToken(sessionCookie, { forceRefresh });

        if (!csrfToken) {
          throw new Error('Failed to obtain CSRF token. Session may be invalid.');
        }

        const formData = new URLSearchParams();
        formData.append('json', JSON.stringify({}));

        logger.debug(`Making DELETE request to: ${API_BASE_URL}/schedule/occurrences/${occurrenceId}/late_cancel`);

        return axios.delete(
          `${API_BASE_URL}/schedule/occurrences/${occurrenceId}/late_cancel`,
          {
            headers: buildApiHeaders(sessionCookie, csrfToken, {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
            }),
            data: formData.toString()
          }
        );
      }
    );

    logger.info('✓ Successfully late cancelled booking');
    return response.data;
  } catch (error) {
    if (error.code === 'UPSTREAM_AUTH_REJECTED') {
      throw error;
    }

    const errorData = getErrorPayload(error);
    const status = error.response?.status;

    let errorMessage = 'Failed to late cancel booking';

    if (status === 400 && errorData?.exception) {
      errorMessage = `Cannot late cancel this class. The YMCA API returned: ${errorData.exception}.`;
    } else if (status === 404) {
      errorMessage = 'Class not found or you are not enrolled in this class.';
    } else if (status === 422) {
      errorMessage = 'Late cancellation is not available for this class right now.';
    } else if (errorData) {
      errorMessage = `Failed to late cancel booking: ${JSON.stringify(errorData)}`;
    } else {
      errorMessage = `Failed to late cancel booking: ${error.message}`;
    }

    logger.error(errorMessage);
    const err = new Error(errorMessage);
    err.status = status;
    err.originalError = errorData;
    throw err;
  }
}

async function leaveWaitlist(sessionCookie, occurrenceId) {
  try {
    logger.info(`Attempting to leave waitlist for occurrence ${occurrenceId}...`);

    const response = await withCsrfRefreshRetry(
      sessionCookie,
      'leave waitlist',
      async ({ forceRefresh = false } = {}) => {
        const csrfToken = await getCSRFToken(sessionCookie, { forceRefresh });

        if (!csrfToken) {
          throw new Error('Failed to obtain CSRF token. Session may be invalid.');
        }

        const formData = new URLSearchParams();
        formData.append('json', JSON.stringify({}));

        logger.debug(`Making DELETE request to: ${API_BASE_URL}/schedule/occurrences/${occurrenceId}/leave`);

        return axios.delete(
          `${API_BASE_URL}/schedule/occurrences/${occurrenceId}/leave`,
          {
            headers: buildApiHeaders(sessionCookie, csrfToken, {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
            }),
            data: formData.toString()
          }
        );
      }
    );

    logger.info('✓ Successfully left waitlist');
    return response.data;
  } catch (error) {
    if (error.code === 'UPSTREAM_AUTH_REJECTED') {
      throw error;
    }

    const errorData = getErrorPayload(error);
    const status = error.response?.status;

    let errorMessage = 'Failed to leave waitlist';

    if (status === 400 && errorData?.exception) {
      errorMessage = `Cannot leave waitlist: ${errorData.exception}`;
    } else if (status === 404) {
      errorMessage = 'Class not found or you are not on the waitlist.';
    } else if (status === 422) {
      errorMessage = 'Cannot leave waitlist for this class.';
    } else if (errorData) {
      errorMessage = `Failed to leave waitlist: ${JSON.stringify(errorData)}`;
    } else {
      errorMessage = `Failed to leave waitlist: ${error.message}`;
    }

    logger.error(errorMessage);
    const err = new Error(errorMessage);
    err.status = status;
    err.originalError = errorData;
    throw err;
  }
}

async function getLocations(sessionCookie) {
  try {
    const filterObj = {
      filter: [
        { by: 'parent_id', with: null },
        { by: 'hidden', with: false }
      ],
      limit: { start: 0, count: 50 }
    };

    const jsonParam = encodeURIComponent(JSON.stringify(filterObj));
    const url = `${API_BASE_URL}/locations/lookup?json=${jsonParam}`;
    
    const response = await axios.get(url, {
      headers: {
        'Cookie': sessionCookie,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });

    return response.data;
  } catch (error) {
    logger.error('Error fetching locations:', error.response?.data || error.message);
    throw error;
  }
}

async function getServices(sessionCookie) {
  try {
    const filterObj = {
      filter: [
        { by: 'disabled', with: false }
      ],
      limit: { start: 0, count: 100 }
    };

    const jsonParam = encodeURIComponent(JSON.stringify(filterObj));
    const url = `${API_BASE_URL}/services/services/lookup?json=${jsonParam}`;
    
    const response = await axios.get(url, {
      headers: {
        'Cookie': sessionCookie,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });

    return response.data;
  } catch (error) {
    logger.error('Error fetching services:', error.response?.data || error.message);
    throw error;
  }
}

/**
 * Create a class profile for auto-booking
 * @param {Object} occurrence - The class occurrence object
 * @param {Object} options - Optional matching criteria
 * @param {boolean} options.matchTrainer - Whether to match specific trainer (default: false)
 * @param {boolean} options.matchExactTime - Whether to match exact time or allow tolerance (default: false)
 * @param {number} options.timeToleranceMinutes - Minutes of tolerance for time matching (default: 15)
 * @param {boolean} options.matchSubLocation - Whether to match specific room/studio (default: false)
 */
function createClassProfile(occurrence, options = {}) {
  const {
    matchTrainer = false,
    matchExactTime = false,
    timeToleranceMinutes = 15,
    matchSubLocation = false
  } = options;

  const occursAt = new Date(occurrence.occurs_at);
  const dayOfWeek = occursAt.getUTCDay();
  const timeString = occursAt.toISOString().substring(11, 19);

  const profile = {
    serviceId: occurrence.service_id,
    serviceTitle: occurrence.service_title,
    locationId: occurrence.location_id,
    locationName: occurrence.location_name,
    dayOfWeek,
    time: timeString,
    durationMinutes: occurrence.duration_in_minutes,
    
    // Optional matching criteria
    matchTrainer,
    trainerId: matchTrainer ? occurrence.trainer_id : null,
    trainerName: matchTrainer ? occurrence.trainer_name : null,
    
    matchExactTime,
    timeToleranceMinutes: matchExactTime ? 0 : timeToleranceMinutes,
    
    matchSubLocation,
    subLocationName: matchSubLocation ? occurrence.sub_location_name : null
  };

  return profile;
}

/**
 * Check if an occurrence matches a class profile
 * @param {Object} occurrence - The class occurrence to check
 * @param {Object} profile - The class profile to match against
 * @returns {boolean} - True if the occurrence matches the profile
 */
function matchesClassProfile(occurrence, profile) {
  // Must match: service_id, location_id, day of week
  if (occurrence.service_id !== profile.serviceId) {
    return false;
  }
  
  if (occurrence.location_id !== profile.locationId) {
    return false;
  }

  const occursAt = new Date(occurrence.occurs_at);
  const dayOfWeek = occursAt.getUTCDay();
  if (dayOfWeek !== profile.dayOfWeek) {
    return false;
  }

  // Time matching with optional tolerance
  const timeString = occursAt.toISOString().substring(11, 19);
  if (profile.matchExactTime) {
    if (timeString !== profile.time) {
      return false;
    }
  } else if (profile.timeToleranceMinutes > 0) {
    const profileTime = new Date(`1970-01-01T${profile.time}Z`);
    const occurrenceTime = new Date(`1970-01-01T${timeString}Z`);
    const diffMinutes = Math.abs((occurrenceTime - profileTime) / 1000 / 60);
    
    if (diffMinutes > profile.timeToleranceMinutes) {
      return false;
    }
  }

  // Optional: trainer matching
  if (profile.matchTrainer && occurrence.trainer_id !== profile.trainerId) {
    return false;
  }

  // Optional: sub-location (room/studio) matching
  if (profile.matchSubLocation && occurrence.sub_location_name !== profile.subLocationName) {
    return false;
  }

  return true;
}

/**
 * Find matching class occurrences based on a profile
 * @param {Array} occurrences - Array of class occurrences
 * @param {Object} profile - Class profile to match
 * @returns {Array} - Matching occurrences
 */
function findMatchingClasses(occurrences, profile) {
  return occurrences.filter(occurrence => matchesClassProfile(occurrence, profile));
}

/**
 * Auto-book a class based on a profile
 * @param {string} sessionCookie - Session cookie for authentication
 * @param {Object} profile - Class profile to match and book
 * @param {Object} options - Booking options
 * @param {Date} options.startDate - Start date for search window
 * @param {Date} options.endDate - End date for search window
 * @param {boolean} options.tryWaitlist - Whether to join waitlist if class is full
 * @returns {Object} - Booking result
 */
async function autoBookClass(sessionCookie, profile, options = {}) {
  const {
    startDate = new Date(),
    endDate = (() => {
      const date = new Date();
      date.setDate(date.getDate() + 7);
      return date;
    })(),
    tryWaitlist = true
  } = options;

  try {
    // Fetch available classes in the time window
    const filterObj = {
      filter: [
        { by: 'status', with: ['Rescheduled', 'Scheduled', 'Reminded', 'Completed', 'Requested', 'Counted', 'Verified'] },
        { by: 'since', with: startDate.toISOString() },
        { by: 'till', with: endDate.toISOString() },
        { by: 'location_id', with: [profile.locationId] }
      ]
    };

    const jsonParam = encodeURIComponent(JSON.stringify(filterObj));
    const url = `${API_BASE_URL}/schedule/occurrences?all_service_categories=true&json=${jsonParam}`;
    
    const response = await axios.get(url, {
      headers: {
        'Cookie': sessionCookie,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });

    const occurrences = response.data?.data || [];
    
    // Find matching classes
    const matchingClasses = findMatchingClasses(occurrences, profile);
    
    if (matchingClasses.length === 0) {
      return {
        success: false,
        error: 'No matching classes found',
        profile
      };
    }

    // Filter out already booked classes
    const unbookedClasses = matchingClasses.filter(c => !c.is_joined);
    
    if (unbookedClasses.length === 0) {
      return {
        success: true,
        alreadyBooked: true,
        message: 'Already booked matching class(es)',
        matchedClasses: matchingClasses.length
      };
    }

    // Book the first matching unbooked class
    const classToBook = unbookedClasses[0];
    logger.info(`Auto-booking class: ${classToBook.service_title} at ${classToBook.occurs_at}`);
    
    const bookingResult = await signupForClass(sessionCookie, classToBook.id, tryWaitlist);
    
    return {
      success: true,
      booked: true,
      class: {
        id: classToBook.id,
        title: classToBook.service_title,
        trainer: classToBook.trainer_name,
        location: classToBook.location_name,
        subLocation: classToBook.sub_location_name,
        time: classToBook.occurs_at
      },
      bookingResult,
      totalMatches: matchingClasses.length
    };
  } catch (error) {
    logger.error('Error in auto-booking:', error.message);
    return {
      success: false,
      error: error.message,
      profile
    };
  }
}

async function getUserProfile(sessionCookie, { forceRefresh = false } = {}) {
  const sessionFingerprint = fingerprintSessionCookie(sessionCookie);

  if (
    !forceRefresh &&
    cachedUserProfile &&
    cachedUserProfileFingerprint === sessionFingerprint &&
    (Date.now() - cachedUserProfileAt) < USER_PROFILE_TTL_MS
  ) {
    return cachedUserProfile;
  }

  try {
    const response = await axios.get(`${API_BASE_URL}/users/clients/linked?include_self=true&json=${encodeURIComponent(JSON.stringify({ limit: { start: 0, count: 10 } }))}`, {
      headers: {
        'Cookie': sessionCookie,
        'Accept': '*/*',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });
    
    const clients = response.data?.data || response.data?.clients || [];
    if (clients.length > 0) {
      const user = clients[0];
      
      // API returns title (full name), description (email), image_url
      const fullName = user.title || '';
      const nameParts = fullName.trim().split(/\s+/);
      const firstName = nameParts[0] || 'User';
      const lastName = nameParts.slice(1).join(' ') || '';
      
      const profile = {
        id: user.id,
        firstName,
        lastName,
        email: user.description || '',
        imageUrl: user.image_url || null
      };
      cachedUserProfile = profile;
      cachedUserProfileFingerprint = sessionFingerprint;
      cachedUserProfileAt = Date.now();
      return profile;
    }
    
    return null;
  } catch (error) {
    logger.error('Error fetching user profile:', error.message);
    return null;
  }
}

function normalizeComparableText(value) {
  if (value === null || value === undefined) {
    return null;
  }

  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeTimeString(value) {
  if (!value) {
    return null;
  }

  return String(value).trim().slice(0, 5);
}

function buildTrackedMatchDiagnostics(tracked, cls, options = {}) {
  const { ignoreLocation = false } = options;
  const diagnostics = {
    serviceId: {
      tracked: tracked.service_id,
      actual: cls.serviceId,
      matches: String(cls.serviceId) === String(tracked.service_id)
    }
  };

  if (!diagnostics.serviceId.matches) {
    return diagnostics;
  }

  if (tracked.location_id || tracked.location_name) {
    const trackedLocationName = normalizeComparableText(tracked.location_name);
    const classLocationName = normalizeComparableText(cls.locationName);
    const locationNameMatch = trackedLocationName && classLocationName &&
      trackedLocationName === classLocationName;
    const locationIdMatch = !trackedLocationName && tracked.location_id && cls.locationId &&
      String(cls.locationId) === String(tracked.location_id);

    diagnostics.location = {
      trackedId: tracked.location_id,
      actualId: cls.locationId,
      trackedName: tracked.location_name,
      actualName: cls.locationName,
      matchSource: locationNameMatch ? 'name' : locationIdMatch ? 'id' : 'none',
      matches: Boolean(locationIdMatch || locationNameMatch)
    };

    if (!diagnostics.location.matches && !ignoreLocation) {
      return diagnostics;
    }
  }

  const classDate = new Date(cls.startTime);
  const classDayOfWeek = classDate.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/New_York' });
  diagnostics.dayOfWeek = {
    tracked: tracked.day_of_week,
    actual: classDayOfWeek,
    matches: classDayOfWeek === tracked.day_of_week
  };

  if (!diagnostics.dayOfWeek.matches) {
    return diagnostics;
  }

  if (tracked.match_trainer === 1) {
    const trackedTrainerName = normalizeComparableText(tracked.trainer_name);
    const classTrainerName = normalizeComparableText(cls.trainerName);
    const trainerIdMatch = tracked.trainer_id && cls.trainerId &&
      String(cls.trainerId) === String(tracked.trainer_id);
    const trainerNameMatch = trackedTrainerName && classTrainerName &&
      trackedTrainerName === classTrainerName;

    diagnostics.trainer = {
      trackedId: tracked.trainer_id,
      actualId: cls.trainerId,
      trackedName: tracked.trainer_name,
      actualName: cls.trainerName,
      matches: Boolean(trainerIdMatch || trainerNameMatch)
    };

    if (!diagnostics.trainer.matches) {
      return diagnostics;
    }
  }

  const classTime = normalizeTimeString(
    classDate.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'America/New_York'
    })
  );
  const trackedTime = normalizeTimeString(tracked.start_time);

  if (tracked.match_exact_time === 1) {
    diagnostics.time = {
      mode: 'exact',
      tracked: trackedTime,
      actual: classTime,
      matches: classTime === trackedTime
    };

    return diagnostics;
  }

  if (tracked.time_tolerance !== undefined && tracked.time_tolerance !== null && trackedTime && classTime) {
    const [targetHour, targetMin] = trackedTime.split(':').map(Number);
    const targetMinutes = targetHour * 60 + targetMin;
    const [classHour, classMin] = classTime.split(':').map(Number);
    const classMinutes = classHour * 60 + classMin;
    const diff = Math.abs(classMinutes - targetMinutes);

    diagnostics.time = {
      mode: 'tolerance',
      tracked: trackedTime,
      actual: classTime,
      tolerance: tracked.time_tolerance,
      diff,
      matches: diff <= tracked.time_tolerance
    };
  }

  return diagnostics;
}

/**
 * Match a tracked class record (snake_case DB fields) against an array of
 * class occurrences from fetchClasses() (camelCase). Returns all matching
 * occurrences sorted by startTime ascending.
 */
function matchTrackedClassToOccurrences(tracked, occurrences) {
  const matching = occurrences.filter(cls => {
    const diagnostics = buildTrackedMatchDiagnostics(tracked, cls);
    return Object.values(diagnostics).every(detail => detail.matches !== false);
  });

  matching.sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
  return matching;
}

function buildTrackedClassRefreshUpdates(tracked, cls) {
  const updates = {};

  if (cls.serviceName && normalizeComparableText(cls.serviceName) !== normalizeComparableText(tracked.service_name)) {
    updates.service_name = cls.serviceName;
  }

  if (cls.locationName && normalizeComparableText(cls.locationName) !== normalizeComparableText(tracked.location_name)) {
    updates.location_name = cls.locationName;
  }

  const trackedLocationId = tracked.location_id === null || tracked.location_id === undefined
    ? null
    : String(tracked.location_id);
  const classLocationId = cls.locationId === null || cls.locationId === undefined
    ? null
    : String(cls.locationId);
  if (trackedLocationId !== classLocationId) {
    updates.location_id = classLocationId;
  }

  if (tracked.match_trainer === 1) {
    if (cls.trainerName && normalizeComparableText(cls.trainerName) !== normalizeComparableText(tracked.trainer_name)) {
      updates.trainer_name = cls.trainerName;
    }

    const trackedTrainerId = tracked.trainer_id === null || tracked.trainer_id === undefined
      ? null
      : String(tracked.trainer_id);
    const classTrainerId = cls.trainerId === null || cls.trainerId === undefined
      ? null
      : String(cls.trainerId);
    if (trackedTrainerId !== classTrainerId) {
      updates.trainer_id = classTrainerId;
    }
  }

  return updates;
}

function planTrackedClassAutoRefresh(tracked, occurrences) {
  const refreshableCandidates = occurrences.filter((cls) => {
    const diagnostics = buildTrackedMatchDiagnostics(tracked, cls, { ignoreLocation: true });
    return Object.entries(diagnostics).every(([key, detail]) => key === 'location' || detail.matches !== false);
  });

  if (refreshableCandidates.length === 0) {
    return null;
  }

  refreshableCandidates.sort((a, b) => new Date(a.startTime) - new Date(b.startTime));

  const refreshPlans = new Map();

  for (const candidate of refreshableCandidates) {
    const updates = buildTrackedClassRefreshUpdates(tracked, candidate);
    const refreshSignature = JSON.stringify({
      service_name: updates.service_name ?? tracked.service_name ?? null,
      location_id: updates.location_id ?? tracked.location_id ?? null,
      location_name: updates.location_name ?? tracked.location_name ?? null,
      trainer_id: updates.trainer_id ?? tracked.trainer_id ?? null,
      trainer_name: updates.trainer_name ?? tracked.trainer_name ?? null
    });

    if (!refreshPlans.has(refreshSignature)) {
      refreshPlans.set(refreshSignature, {
        candidate,
        updates,
        candidateCount: 1
      });
    } else {
      refreshPlans.get(refreshSignature).candidateCount += 1;
    }
  }

  if (refreshPlans.size !== 1) {
    return null;
  }

  const [plan] = refreshPlans.values();
  if (Object.keys(plan.updates).length === 0) {
    return null;
  }

  return {
    candidate: plan.candidate,
    updates: plan.updates,
    candidateCount: refreshableCandidates.length
  };
}

function normalizeBookingOccurrence(booking, appConfig = config.getConfig()) {
  const startTime = booking.occurs_at || booking.start_time;
  const duration = booking.duration_in_minutes || booking.duration || 0;
  const waitlistLimit = appConfig.waitlistLimit ?? 5;
  const now = new Date();
  const classStartTime = new Date(startTime);
  const restrictHours = booking.restrict_to_book_in_advance_time_in_hours || 0;
  const bookingWindowOpen = restrictHours === 0 ||
    (classStartTime.getTime() - now.getTime()) <= (restrictHours * 60 * 60 * 1000);
  const waitlistHasRoom = (booking.total_on_waiting_list || 0) < waitlistLimit;
  const spotsTotal = booking.service_group_size || 0;
  const attendedCount = booking.attended_clients_count || 0;

  return {
    id: booking.id,
    serviceId: booking.service_id || booking.service?.id,
    serviceName: booking.service_title || booking.service?.name,
    trainerId: booking.trainer_id || booking.trainer?.id,
    trainerName: booking.trainer_name || booking.trainer?.name,
    locationId: booking.location_id || booking.location?.id,
    locationName: booking.location_name || booking.location?.name,
    subLocationName: booking.sub_location_name || null,
    startTime,
    endTime: duration ? new Date(classStartTime.getTime() + duration * 60000).toISOString() : null,
    duration,
    spotsAvailable: Math.max(0, spotsTotal - attendedCount),
    spotsTotal,
    status: booking.status,
    isJoined: booking.is_joined,
    isWaited: booking.is_waited,
    isReadonly: booking.is_readonly,
    fullGroup: booking.full_group,
    waitingListEnabled: booking.waiting_list_enabled,
    positionOnWaitingList: booking.position_on_waiting_list,
    totalOnWaitingList: booking.total_on_waiting_list,
    canSignup: !booking.is_joined &&
      !booking.full_group &&
      bookingWindowOpen &&
      now < classStartTime &&
      (booking.status === 'Scheduled' || booking.status === 'Rescheduled'),
    canJoinWaitlist: !booking.is_joined &&
      !booking.is_waited &&
      booking.full_group &&
      booking.waiting_list_enabled &&
      waitlistHasRoom &&
      bookingWindowOpen &&
      now < classStartTime &&
      (booking.status === 'Scheduled' || booking.status === 'Rescheduled'),
    restrictToBookInAdvanceHours: booking.restrict_to_book_in_advance_time_in_hours,
    appointmentCancelTimeHours: booking.appointment_cancel_time_in_hours,
    appointmentCancelTimeMinutes: booking.appointment_cancel_time_in_minutes,
    lock_version: booking.lock_version
  };
}

// Effective free-cancel window (in minutes) for an occurrence, mirroring the
// Fisikal client: cancellation_period = appointment_cancel_time || club default
// `appointment_billing_time`. appointment_cancel_time counts only when BOTH the
// hours AND minutes fields are present (0 counts as present → a real 0 window);
// if either is null it is treated as unset and the club default applies.
// Returns 0 when the club has late cancelling disabled, so callers can treat
// "window > 0" as "late cancel can apply here".
function effectiveCancelWindowMinutes(hours, minutes, clubConfig) {
  if (!clubConfig || clubConfig.enableLateCancelling !== true) {
    return 0;
  }
  if (hours != null && minutes != null) {
    return (Number(hours) || 0) * 60 + (Number(minutes) || 0);
  }
  const billingHours = Number.isFinite(clubConfig.appointmentBillingTimeHours)
    ? clubConfig.appointmentBillingTimeHours
    : 0;
  return billingHours * 60;
}

function normalizeOccurrenceForClient(occurrence, options = {}) {
  const { isSkipped = false, now = new Date(), appConfig = config.getConfig() } = options;
  const startTime = occurrence.startTime ?? occurrence.occurs_at ?? occurrence.start_time ?? null;
  const duration = occurrence.duration ?? occurrence.duration_in_minutes ?? 0;
  const restrictHours = occurrence.restrictToBookInAdvanceHours ?? occurrence.restrict_to_book_in_advance_time_in_hours ?? 0;
  const isJoined = Boolean(occurrence.isJoined ?? occurrence.is_joined);
  const isWaited = Boolean(occurrence.isWaited ?? occurrence.is_waited);
  const fullGroup = Boolean(occurrence.fullGroup ?? occurrence.full_group);
  const waitingListEnabled = Boolean(occurrence.waitingListEnabled ?? occurrence.waiting_list_enabled);
  const totalOnWaitingList = occurrence.totalOnWaitingList ?? occurrence.total_on_waiting_list ?? 0;
  const status = occurrence.status ?? 'Scheduled';

  const spotsTotal = occurrence.spotsTotal ?? occurrence.service_group_size ?? 0;
  const spotsAvailable = occurrence.spotsAvailable !== undefined
    ? occurrence.spotsAvailable
    : Math.max(0, spotsTotal - (occurrence.attended_clients_count || 0));

  const classStartTime = startTime ? new Date(startTime) : null;
  const hasFutureStart = Boolean(classStartTime && !Number.isNaN(classStartTime.getTime()) && now < classStartTime);
  const bookingWindowOpen = Boolean(
    hasFutureStart &&
    (restrictHours === 0 || (classStartTime.getTime() - now.getTime()) <= (restrictHours * 60 * 60 * 1000))
  );
  const bookableStatus = status === 'Scheduled' || status === 'Rescheduled';

  const canSignup = !isJoined &&
    !fullGroup &&
    bookingWindowOpen &&
    hasFutureStart &&
    bookableStatus;

  const waitlistLimit = appConfig?.waitlistLimit ?? 5;
  const waitlistHasRoom = totalOnWaitingList < waitlistLimit;
  const canJoinWaitlist = !isJoined &&
    !isWaited &&
    fullGroup &&
    waitingListEnabled &&
    waitlistHasRoom &&
    bookingWindowOpen &&
    hasFutureStart &&
    bookableStatus;

  return {
    id: occurrence.id,
    serviceId: occurrence.serviceId ?? occurrence.service_id ?? occurrence.service?.id ?? null,
    serviceName: occurrence.serviceName ?? occurrence.service_title ?? occurrence.service?.name ?? 'Tracked Class',
    trainerId: occurrence.trainerId ?? occurrence.trainer_id ?? occurrence.trainer?.id ?? null,
    trainerName: occurrence.trainerName ?? occurrence.trainer_name ?? occurrence.trainer?.name ?? null,
    locationId: occurrence.locationId ?? occurrence.location_id ?? occurrence.location?.id ?? null,
    locationName: occurrence.locationName ?? occurrence.location_name ?? occurrence.location?.name ?? null,
    startTime,
    duration,
    spotsAvailable,
    spotsTotal,
    status,
    isJoined,
    isWaited,
    fullGroup,
    waitingListEnabled,
    positionOnWaitingList: occurrence.positionOnWaitingList ?? occurrence.position_on_waiting_list ?? null,
    totalOnWaitingList,
    canSignup,
    canJoinWaitlist,
    isSkipped: Boolean(isSkipped),
    lock_version: occurrence.lock_version,
    restrictToBookInAdvanceHours: restrictHours
  };
}

module.exports = {
  fetchClasses,
  enrichClassesWithBookingsList,
  enrichClassesWithBookingStatus,
  getUserClientId,
  getUserProfile,
  getCSRFToken,
  getOccurrenceDetails,
  signupForClass,
  joinWaitlist,
  leaveWaitlist,
  getMyBookings,
  cancelBooking,
  lateCancelBooking,
  effectiveCancelWindowMinutes,
  getClubConfiguration,
  extractBootstrapConfig,
  getLocations,
  getServices,
  createClassProfile,
  matchesClassProfile,
  findMatchingClasses,
  autoBookClass,
  matchTrackedClassToOccurrences,
  buildTrackedMatchDiagnostics,
  planTrackedClassAutoRefresh,
  normalizeBookingOccurrence,
  normalizeOccurrenceForClient,
  fingerprintSessionCookie,
  invalidateCachedSessionState
};
