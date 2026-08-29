(function initCoraUrlProfiles(global) {
  "use strict";

  const PROFILE_ALLOWED_HOSTS = new Set([
    "www.google.com",
    "mail.google.com",
    "calendar.google.com",
    "www.youtube.com",
    "www.amazon.com",
    "drive.google.com",
  ]);

  const AMAZON_SORT_MAP = Object.freeze({
    featured: null,
    price_low_to_high: "price-asc-rank",
    price_high_to_low: "price-desc-rank",
    average_customer_review: "review-rank",
    newest_arrivals: "date-desc-rank",
    best_sellers: "exact-aware-popularity-rank",
  });

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function requireArgs(args) {
    if (!isPlainObject(args)) throw new Error("Profile arguments must be an object");
    return args;
  }

  function assertAllowedKeys(args, allowed) {
    requireArgs(args);
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(args)) {
      if (!allowedSet.has(key)) throw new Error(`Unsupported profile argument: ${key}`);
    }
  }

  function requireString(value, label) {
    if (typeof value !== "string") throw new Error(`${label} must be a string`);
  }

  function requireNonEmptyString(value, label) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${label} must be a non-empty string`);
    }
  }

  function requireBooleanIfDefined(value, label) {
    if (value !== undefined && typeof value !== "boolean") {
      throw new Error(`${label} must be a boolean`);
    }
  }

  function requireStringArray(value, label) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
      throw new Error(`${label} must be an array of non-empty strings`);
    }
  }

  function validateEmail(value) {
    if (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      throw new Error(`Invalid email address: ${value}`);
    }
    return value.trim();
  }

  function isRealIsoDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }

  function requireIsoDate(value, label) {
    if (!isRealIsoDate(value)) throw new Error(`Invalid ${label}: ${value}`);
  }

  function requireZonedDateTime(value, label) {
    requireNonEmptyString(value, label);
    const match = value.match(/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i);
    if (!match || !isRealIsoDate(match[1]) || Number.isNaN(new Date(value).getTime())) {
      throw new Error(`${label} must be an ISO datetime with a timezone offset`);
    }
  }

  function requireIanaTimezone(value, label) {
    requireNonEmptyString(value, label);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).format(new Date());
    } catch (_) {
      throw new Error(`${label} must be a valid IANA timezone`);
    }
  }

  function assertAllowedProfileUrl(rawUrl) {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") throw new Error("Profile URL must use HTTPS");
    if (!PROFILE_ALLOWED_HOSTS.has(url.hostname)) {
      throw new Error(`Profile URL host is not allowed: ${url.hostname}`);
    }
    return url;
  }

  function profileResult(profileId, url, summary, args) {
    assertAllowedProfileUrl(url.toString());
    return {
      profile_id: profileId,
      url: url.toString(),
      summary,
      resolved_arguments: args,
    };
  }

  function buildGoogleMapsSearchPlacesUrl(args) {
    assertAllowedKeys(args, ["query", "query_place_id"]);
    requireNonEmptyString(args.query, "query");
    const resolved = { query: args.query.trim() };
    const url = new URL("https://www.google.com/maps/search/");
    url.searchParams.set("api", "1");
    url.searchParams.set("query", resolved.query);
    if (args.query_place_id !== undefined && args.query_place_id !== null) {
      requireNonEmptyString(args.query_place_id, "query_place_id");
      resolved.query_place_id = args.query_place_id.trim();
      url.searchParams.set("query_place_id", resolved.query_place_id);
    }
    return profileResult("google_maps.search_places.v1", url, `Opened Google Maps search for ${resolved.query}.`, resolved);
  }

  function buildGoogleMapsDirectionsUrl(args) {
    const allowedKeys = [
      "origin", "destination", "travel_mode", "origin_place_id", "destination_place_id",
      "waypoints", "waypoint_place_ids", "avoid", "navigate",
    ];
    assertAllowedKeys(args, allowedKeys);
    requireNonEmptyString(args.destination, "destination");
    const modes = new Set(["driving", "walking", "bicycling", "transit", "two-wheeler"]);
    const avoidValues = new Set(["tolls", "highways", "ferries"]);
    if (args.origin !== undefined) requireNonEmptyString(args.origin, "origin");
    if (args.travel_mode !== undefined && !modes.has(args.travel_mode)) throw new Error("Unsupported travel_mode");
    if (args.origin_place_id != null) {
      requireNonEmptyString(args.origin_place_id, "origin_place_id");
      if (!args.origin) throw new Error("origin_place_id requires origin");
    }
    if (args.destination_place_id != null) requireNonEmptyString(args.destination_place_id, "destination_place_id");
    if (args.waypoints !== undefined) requireStringArray(args.waypoints, "waypoints");
    if (args.waypoint_place_ids !== undefined) {
      requireStringArray(args.waypoint_place_ids, "waypoint_place_ids");
      if (!Array.isArray(args.waypoints) || args.waypoint_place_ids.length !== args.waypoints.length) {
        throw new Error("waypoint_place_ids must match waypoints");
      }
    }
    if (args.avoid !== undefined) {
      requireStringArray(args.avoid, "avoid");
      for (const item of args.avoid) if (!avoidValues.has(item)) throw new Error(`Unsupported avoid value: ${item}`);
    }
    requireBooleanIfDefined(args.navigate, "navigate");

    const resolved = { ...args, destination: args.destination.trim() };
    const url = new URL("https://www.google.com/maps/dir/");
    url.searchParams.set("api", "1");
    if (args.origin) url.searchParams.set("origin", args.origin.trim());
    url.searchParams.set("destination", resolved.destination);
    if (args.origin_place_id) url.searchParams.set("origin_place_id", args.origin_place_id.trim());
    if (args.destination_place_id) url.searchParams.set("destination_place_id", args.destination_place_id.trim());
    if (args.travel_mode) url.searchParams.set("travelmode", args.travel_mode);
    if (args.waypoints?.length) url.searchParams.set("waypoints", args.waypoints.join("|"));
    if (args.waypoint_place_ids?.length) url.searchParams.set("waypoint_place_ids", args.waypoint_place_ids.join("|"));
    if (args.avoid?.length) url.searchParams.set("avoid", args.avoid.join(","));
    if (args.navigate === true) url.searchParams.set("dir_action", "navigate");
    return profileResult("google_maps.directions.v1", url, `Opened directions to ${resolved.destination}.`, resolved);
  }

  function normalizeEmailList(value) {
    if (value === undefined || value === null) return "";
    const list = Array.isArray(value) ? value : [value];
    return list.map(validateEmail).join(",");
  }

  function buildGmailPrepareEmailUrl(args) {
    assertAllowedKeys(args, ["to", "cc", "bcc", "subject", "body", "account_index"]);
    const accountIndex = args.account_index ?? 0;
    if (!Number.isInteger(accountIndex) || accountIndex < 0) throw new Error("account_index must be a nonnegative integer");
    const url = new URL(`https://mail.google.com/mail/u/${accountIndex}/`);
    url.searchParams.set("view", "cm");
    url.searchParams.set("fs", "1");
    const to = normalizeEmailList(args.to);
    const cc = normalizeEmailList(args.cc);
    const bcc = normalizeEmailList(args.bcc);
    if (to) url.searchParams.set("to", to);
    if (cc) url.searchParams.set("cc", cc);
    if (bcc) url.searchParams.set("bcc", bcc);
    if (args.subject !== undefined) { requireString(args.subject, "subject"); url.searchParams.set("su", args.subject); }
    if (args.body !== undefined) { requireString(args.body, "body"); url.searchParams.set("body", args.body); }
    return profileResult("gmail.prepare_email.v1", url, "Opened a prefilled Gmail compose window for review.", { ...args, account_index: accountIndex });
  }

  function toCalendarUtcDateTime(value) {
    return new Date(value).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  }

  function toCalendarDate(value) {
    return value.replaceAll("-", "");
  }

  function buildGoogleCalendarPrepareEventUrl(args) {
    assertAllowedKeys(args, [
      "title", "all_day", "start", "end", "start_date", "end_date", "timezone",
      "description", "location", "attendees",
    ]);
    requireNonEmptyString(args.title, "title");
    requireBooleanIfDefined(args.all_day, "all_day");
    let dates;
    if (args.all_day === true) {
      if (args.start !== undefined || args.end !== undefined) throw new Error("All-day events cannot include timed start or end values");
      requireIsoDate(args.start_date, "start_date");
      requireIsoDate(args.end_date, "end_date");
      if (args.end_date <= args.start_date) throw new Error("All-day end date must be after start date");
      dates = `${toCalendarDate(args.start_date)}/${toCalendarDate(args.end_date)}`;
    } else {
      if (args.start_date !== undefined || args.end_date !== undefined) throw new Error("Timed events cannot include all-day dates");
      requireZonedDateTime(args.start, "start");
      requireZonedDateTime(args.end, "end");
      if (new Date(args.end) <= new Date(args.start)) throw new Error("Event end must be after start");
      dates = `${toCalendarUtcDateTime(args.start)}/${toCalendarUtcDateTime(args.end)}`;
    }
    if (args.timezone !== undefined) requireIanaTimezone(args.timezone, "timezone");
    if (args.description !== undefined) requireString(args.description, "description");
    if (args.location !== undefined) requireString(args.location, "location");
    if (args.attendees !== undefined && !Array.isArray(args.attendees)) throw new Error("attendees must be an array");
    const url = new URL("https://calendar.google.com/calendar/render");
    url.searchParams.set("action", "TEMPLATE");
    url.searchParams.set("text", args.title.trim());
    url.searchParams.set("dates", dates);
    if (args.description) url.searchParams.set("details", args.description);
    if (args.location) url.searchParams.set("location", args.location);
    if (args.timezone) url.searchParams.set("ctz", args.timezone);
    for (const attendee of args.attendees || []) url.searchParams.append("add", validateEmail(attendee));
    return profileResult("google_calendar.prepare_event.v1", url, `Opened a prepared calendar event titled ${args.title}.`, args);
  }

  function buildYouTubeSearchVideosUrl(args) {
    assertAllowedKeys(args, ["query"]);
    requireNonEmptyString(args.query, "query");
    const query = args.query.trim();
    const url = new URL("https://www.youtube.com/results");
    url.searchParams.set("search_query", query);
    return profileResult("youtube.search_videos.v1", url, `Opened YouTube results for ${query}.`, { query });
  }

  function buildAmazonSearchProductsUrl(args) {
    assertAllowedKeys(args, ["query", "brand", "min_price", "max_price", "category", "sort", "page"]);
    requireNonEmptyString(args.query, "query");
    if (args.brand !== undefined && args.brand !== null) requireNonEmptyString(args.brand, "brand");
    if (args.category !== undefined && args.category !== null) requireNonEmptyString(args.category, "category");
    const hasMin = args.min_price !== undefined && args.min_price !== null;
    const hasMax = args.max_price !== undefined && args.max_price !== null;
    if (hasMin && !hasMax) throw new Error("max_price is required when min_price is supplied in v1");
    const normalizedMinPrice = hasMax ? (hasMin ? args.min_price : 0) : null;
    const normalizedMaxPrice = hasMax ? args.max_price : null;
    if (hasMax) {
      if (!Number.isFinite(normalizedMinPrice) || !Number.isFinite(normalizedMaxPrice) || normalizedMinPrice < 0 || normalizedMaxPrice < 0 || normalizedMinPrice > normalizedMaxPrice) {
        throw new Error("Invalid price range");
      }
    }
    if (args.page !== undefined && args.page !== null && (!Number.isInteger(args.page) || args.page < 1)) {
      throw new Error("page must be a positive integer");
    }
    if (args.sort !== undefined && args.sort !== null && !(args.sort in AMAZON_SORT_MAP)) {
      throw new Error(`Unsupported Amazon sort: ${args.sort}`);
    }
    const query = args.query.trim();
    const url = new URL("https://www.amazon.com/s");
    url.searchParams.set("k", query);
    if (args.category) url.searchParams.set("i", args.category.trim());
    const refinements = [];
    if (args.brand) refinements.push(`p_89:${args.brand.trim()}`);
    if (hasMax) refinements.push(`p_36:${Math.round(normalizedMinPrice * 100)}-${Math.round(normalizedMaxPrice * 100)}`);
    if (refinements.length) url.searchParams.set("rh", refinements.join(","));
    const sortValue = args.sort ? AMAZON_SORT_MAP[args.sort] : null;
    if (sortValue) url.searchParams.set("s", sortValue);
    if (args.page > 1) url.searchParams.set("page", String(args.page));
    const resolvedArguments = { ...args, query };
    if (hasMax) {
      resolvedArguments.min_price = normalizedMinPrice;
      resolvedArguments.max_price = normalizedMaxPrice;
    }
    return profileResult("amazon.search_products.v1", url, `Opened Amazon results for ${query}.`, resolvedArguments);
  }

  function formatFlightDate(value) {
    requireIsoDate(value, "flight date");
    const [year, month, day] = value.split("-").map(Number);
    return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
      .format(new Date(Date.UTC(year, month - 1, day)));
  }

  function buildPassengerPhrase(args) {
    const parts = [];
    if (args.adults !== undefined && args.adults !== null) {
      if (!Number.isInteger(args.adults) || args.adults < 1) throw new Error("adults must be positive");
      parts.push(`${args.adults} ${args.adults === 1 ? "adult" : "adults"}`);
    }
    if (args.children !== undefined && args.children !== null) {
      if (!Number.isInteger(args.children) || args.children < 0) throw new Error("children must be nonnegative");
      if (args.children > 0) parts.push(`${args.children} ${args.children === 1 ? "child" : "children"}`);
    }
    return parts.length ? ` for ${parts.join(" and ")}` : "";
  }

  function buildCabinPhrase(args) {
    if (args.cabin_class === undefined || args.cabin_class === null || args.cabin_class === "") return "";
    const allowed = new Set(["economy", "premium_economy", "business", "first"]);
    if (!allowed.has(args.cabin_class)) throw new Error("Unsupported cabin_class");
    return ` ${args.cabin_class.replaceAll("_", " ")}`;
  }

  function buildGoogleFlightsSearchUrl(args) {
    assertAllowedKeys(args, [
      "trip_type", "origin", "destination", "departure_date", "return_date", "segments",
      "adults", "children", "cabin_class", "currency", "locale",
    ]);
    requireNonEmptyString(args.trip_type, "trip_type");
    const currency = args.currency ?? "USD";
    const locale = args.locale ?? "en";
    if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw new Error("currency must be a three-letter uppercase code");
    if (typeof locale !== "string" || !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(locale)) throw new Error("locale is invalid");
    const passengerPhrase = buildPassengerPhrase(args);
    const cabinPhrase = buildCabinPhrase(args);
    let query;
    if (args.trip_type === "one_way") {
      requireNonEmptyString(args.origin, "origin");
      requireNonEmptyString(args.destination, "destination");
      query = `one way${cabinPhrase} flights${passengerPhrase} from ${args.origin} to ${args.destination} on ${formatFlightDate(args.departure_date)}`;
    } else if (args.trip_type === "round_trip") {
      requireNonEmptyString(args.origin, "origin");
      requireNonEmptyString(args.destination, "destination");
      requireIsoDate(args.departure_date, "departure_date");
      requireIsoDate(args.return_date, "return_date");
      if (args.return_date < args.departure_date) throw new Error("return_date cannot be before departure_date");
      query = `round trip${cabinPhrase} flights${passengerPhrase} from ${args.origin} to ${args.destination} from ${formatFlightDate(args.departure_date)} to ${formatFlightDate(args.return_date)}`;
    } else if (args.trip_type === "multi_city") {
      if (!Array.isArray(args.segments) || args.segments.length < 2) throw new Error("multi_city requires at least two segments");
      let previousDate = null;
      const segmentText = args.segments.map((segment, index) => {
        if (!isPlainObject(segment)) throw new Error(`segments[${index}] must be an object`);
        assertAllowedKeys(segment, ["origin", "destination", "departure_date"]);
        requireNonEmptyString(segment.origin, `segments[${index}].origin`);
        requireNonEmptyString(segment.destination, `segments[${index}].destination`);
        requireIsoDate(segment.departure_date, `segments[${index}].departure_date`);
        if (previousDate && segment.departure_date < previousDate) throw new Error("multi_city segment dates must be chronological");
        previousDate = segment.departure_date;
        return `${index === 0 ? "" : "then "}from ${segment.origin} to ${segment.destination} on ${formatFlightDate(segment.departure_date)}`;
      }).join(", ");
      query = `multi-city${cabinPhrase} flights${passengerPhrase}: ${segmentText}`;
    } else {
      throw new Error("Unsupported trip_type");
    }
    const url = new URL("https://www.google.com/travel/flights");
    url.searchParams.set("q", query);
    url.searchParams.set("hl", locale);
    url.searchParams.set("curr", currency);
    return profileResult("google_flights.search_flights.v1", url, "Opened a Google Flights search.", { ...args, currency, locale, generated_query: query });
  }

  function buildGoogleDriveSearchFilesUrl(args) {
    assertAllowedKeys(args, ["query", "account_index"]);
    requireNonEmptyString(args.query, "query");
    const accountIndex = args.account_index ?? 0;
    if (!Number.isInteger(accountIndex) || accountIndex < 0) throw new Error("account_index must be a nonnegative integer");
    const query = args.query.trim();
    const url = new URL(`https://drive.google.com/drive/u/${accountIndex}/search`);
    url.searchParams.set("q", query);
    return profileResult("google_drive.search_files.v1", url, `Opened Google Drive results for ${query}.`, { query, account_index: accountIndex });
  }

  const URL_PROFILE_REGISTRY = Object.freeze({
    "google_maps.search_places.v1": { profileId: "google_maps.search_places.v1", description: "Search Google Maps for a place, address, business, or category.", stability: "official", requiredArguments: ["query"], optionalArguments: ["query_place_id"], build: buildGoogleMapsSearchPlacesUrl },
    "google_maps.directions.v1": { profileId: "google_maps.directions.v1", description: "Open Google Maps directions between locations.", stability: "official", requiredArguments: ["destination"], optionalArguments: ["origin", "travel_mode", "origin_place_id", "destination_place_id", "waypoints", "waypoint_place_ids", "avoid", "navigate"], build: buildGoogleMapsDirectionsUrl },
    "gmail.prepare_email.v1": { profileId: "gmail.prepare_email.v1", description: "Open Gmail with a prefilled email for user review.", stability: "maintained", requiredArguments: [], optionalArguments: ["to", "cc", "bcc", "subject", "body", "account_index"], build: buildGmailPrepareEmailUrl },
    "google_calendar.prepare_event.v1": { profileId: "google_calendar.prepare_event.v1", description: "Open a prefilled Google Calendar event form for review.", stability: "maintained", requiredArguments: ["title"], optionalArguments: ["all_day", "start", "end", "start_date", "end_date", "timezone", "description", "location", "attendees"], build: buildGoogleCalendarPrepareEventUrl },
    "youtube.search_videos.v1": { profileId: "youtube.search_videos.v1", description: "Search YouTube for videos.", stability: "maintained", requiredArguments: ["query"], optionalArguments: [], build: buildYouTubeSearchVideosUrl },
    "amazon.search_products.v1": { profileId: "amazon.search_products.v1", description: "Search Amazon with supported product filters. max_price may be supplied alone and automatically uses min_price 0; min_price requires max_price. Include sort only when the user explicitly requests ordering. Canonical sort values: featured, price_low_to_high, price_high_to_low, average_customer_review, newest_arrivals, best_sellers.", stability: "maintained", requiredArguments: ["query"], optionalArguments: ["brand", "min_price", "max_price", "category", "sort", "page"], build: buildAmazonSearchProductsUrl },
    "google_flights.search_flights.v1": { profileId: "google_flights.search_flights.v1", description: "Search Google Flights using a deterministic natural-language query.", stability: "experimental", requiredArguments: ["trip_type"], optionalArguments: ["origin", "destination", "departure_date", "return_date", "segments", "adults", "children", "cabin_class", "currency", "locale"], build: buildGoogleFlightsSearchUrl },
    "google_drive.search_files.v1": { profileId: "google_drive.search_files.v1", description: "Open Google Drive search results for a file query.", stability: "maintained", requiredArguments: ["query"], optionalArguments: ["account_index"], build: buildGoogleDriveSearchFilesUrl },
  });

  function getUrlProfileCatalog() {
    return Object.values(URL_PROFILE_REGISTRY).map(({ profileId, description, requiredArguments, optionalArguments }) => ({
      profile_id: profileId,
      description,
      required_arguments: [...requiredArguments],
      optional_arguments: [...optionalArguments],
    }));
  }

  function buildUrlProfile(profileId, args) {
    const profile = URL_PROFILE_REGISTRY[profileId];
    if (!profile) throw new Error(`Unknown URL profile: ${profileId}`);
    return profile.build(requireArgs(args));
  }

  const api = Object.freeze({
    PROFILE_ALLOWED_HOSTS,
    URL_PROFILE_REGISTRY,
    getUrlProfileCatalog,
    buildUrlProfile,
    assertAllowedProfileUrl,
    validateEmail,
    isRealIsoDate,
  });

  global.CoraUrlProfiles = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);
