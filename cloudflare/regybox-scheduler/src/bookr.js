import {
  ClassIsOverbookedError,
  ClassNotFoundError,
  ClassNotOpenError,
  RegyboxTimeoutError,
  UnparseableError,
  parseClassTypes,
  defaultSleep,
} from "./regybox.js";

// The adapter deliberately only knows about these first-party endpoints.  In
// particular, it never follows a URL supplied by a Bookr response.
const BOOKR_ORIGIN = "https://bookr.fit";
const SUPABASE_ORIGIN = "https://jphimrpybgssduyuziaw.supabase.co";
// Public browser key shipped in Bookr.fit's own dashboard bundle. It identifies
// the Supabase project; authorization still comes exclusively from the user's
// access and refresh tokens.
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_JuWdfAk6mf9Yt75um1Gv6A_5sdMSIAk";
const AUTH_COOKIE = "sb-jphimrpybgssduyuziaw-auth-token";
const MAX_COOKIE_CHUNKS = 16;
const COOKIE_CHUNK_SIZE = 3180;
const MAX_API_BYTES = 512 * 1024;
const MAX_DASHBOARD_BYTES = 2 * 1024 * 1024;
const OPENING_BOUNDARY_GRACE_MS = 30_000;
const MAX_REFRESH_ATTEMPTS = 3;
const defaultRefreshBackoffMs = (attempt) => attempt * 250;
const AUTH_KV_KEY = "regybox:v2:bookr:auth";
const BOOKR_POST_RESPONSE_FAILURE = Symbol("bookrPostResponseFailure");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLASS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BOOKING_ERROR_CODES = new Set([
  "booking_daily_category_limit_exceeded",
  "booking_overlapping_session",
  "booking_pack_limit_exceeded",
  "booking_restricted",
  "booking_weekly_limit_exceeded",
  "booking_window_not_open",
  "cancellation_window_closed",
  "no_show_penalty_active",
  "registration_deadline_passed",
  "subscription_not_valid_for_session",
  "waitlist_full",
]);

export class BookrLoginError extends Error {
  constructor(message = "Unable to log in to Bookr.fit", status = null) {
    super(message);
    this.name = "BookrLoginError";
    this.status = Number.isInteger(status) ? status : null;
  }
}

export class BookrSessionRefreshRequiredError extends Error {
  constructor() {
    super("Bookr session is valid but needs refresh");
    this.name = "BookrSessionRefreshRequiredError";
  }
}

export class BookrRefreshError extends Error {
  constructor(status = null) {
    super(Number.isInteger(status)
      ? `Bookr session refresh failed with HTTP ${status}`
      : "Bookr session refresh failed before a response was received");
    this.name = "BookrRefreshError";
    this.status = Number.isInteger(status) ? status : null;
  }
}

export class BookrSubscriptionError extends Error {
  constructor(message = "Unable to determine an active Bookr subscription") {
    super(message);
    this.name = "BookrSubscriptionError";
  }
}

export class BookrBookingError extends Error {
  constructor(reason = "booking_restricted") {
    super(`Bookr.fit rejected the booking change (${reason})`);
    this.name = "BookrBookingError";
    this.reason = reason;
  }
}

export class BookrMutationVerificationError extends Error {
  constructor() {
    super("Bookr did not confirm the requested booking change");
    this.name = "BookrMutationVerificationError";
  }
}

function safeTrace(event) {
  // Keep all trace payloads metadata-only. This is intentionally exported as
  // a testable guard: callers must not leak response data, cookies, or IDs.
  const data = event?.data && typeof event.data === "object" ? event.data : undefined;
  return {
    ...event,
    data: data && Object.fromEntries(Object.entries(data).filter(([key]) =>
      !/(cookie|token|authorization|body|session|subscription|\bid\b|url|query)/i.test(key),
    )),
  };
}

function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const normal = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const padded = normal + "=".repeat((4 - (normal.length % 4)) % 4);
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
}

function cookiePairs(rawCookie) {
  if (typeof rawCookie !== "string" || !rawCookie.trim()) {
    throw new BookrLoginError("BOOKR_AUTH_COOKIE is required");
  }
  const pairs = rawCookie.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const index = part.indexOf("=");
    if (index < 1) throw new BookrLoginError("BOOKR_AUTH_COOKIE contains an invalid cookie pair");
    return [part.slice(0, index), part.slice(index + 1)];
  });
  if (pairs.length === 0) throw new BookrLoginError("BOOKR_AUTH_COOKIE is required");
  return pairs;
}

/** Parse only Bookr's logical Supabase session cookie, rejecting mixed headers. */
export function parseBookrAuthCookie(rawCookie) {
  const chunks = new Map();
  for (const [name, value] of cookiePairs(rawCookie)) {
    const match = name.match(new RegExp(`^${AUTH_COOKIE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.(\\d+))?$`));
    if (!match) throw new BookrLoginError("BOOKR_AUTH_COOKIE may contain only Bookr auth-cookie chunks");
    const index = match[1] === undefined ? null : Number(match[1]);
    if (index !== null && (!Number.isInteger(index) || index < 0 || index >= MAX_COOKIE_CHUNKS)) {
      throw new BookrLoginError("BOOKR_AUTH_COOKIE has an unsupported auth-cookie chunk index");
    }
    const key = index === null ? "base" : String(index);
    if (chunks.has(key) || !value) throw new BookrLoginError("BOOKR_AUTH_COOKIE contains duplicate or empty chunks");
    if (new TextEncoder().encode(value).byteLength > COOKIE_CHUNK_SIZE) {
      throw new BookrLoginError("BOOKR_AUTH_COOKIE contains an oversized auth-cookie chunk");
    }
    chunks.set(key, value);
  }
  if (chunks.has("base")) {
    if (chunks.size !== 1) throw new BookrLoginError("BOOKR_AUTH_COOKIE cannot mix unchunked and chunked values");
    return { cookieHeader: `${AUTH_COOKIE}=${chunks.get("base")}`, encoded: chunks.get("base") };
  }
  const count = chunks.size;
  if (count === 0 || !chunks.has("0") || count > MAX_COOKIE_CHUNKS) {
    throw new BookrLoginError("BOOKR_AUTH_COOKIE has incomplete auth-cookie chunks");
  }
  const values = [];
  for (let index = 0; index < count; index += 1) {
    if (!chunks.has(String(index))) throw new BookrLoginError("BOOKR_AUTH_COOKIE has non-contiguous auth-cookie chunks");
    values.push(chunks.get(String(index)));
  }
  return {
    cookieHeader: values.map((value, index) => `${AUTH_COOKIE}.${index}=${value}`).join("; "),
    encoded: values.join(""),
  };
}

/** Decode a Supabase SSR cookie without returning its raw serialized value. */
export function decodeBookrSession(rawCookie) {
  const { encoded } = parseBookrAuthCookie(rawCookie);
  let decoded;
  try {
    const source = decodeURIComponent(encoded);
    decoded = source.startsWith("base64-") ? base64UrlDecode(source.slice(7)) : source;
  } catch {
    throw new BookrLoginError("BOOKR_AUTH_COOKIE could not be decoded");
  }
  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new BookrLoginError("BOOKR_AUTH_COOKIE does not contain a valid session");
  }
  const session = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!session || typeof session !== "object" || typeof session.access_token !== "string" || typeof session.refresh_token !== "string") {
    throw new BookrLoginError("BOOKR_AUTH_COOKIE does not contain access and refresh tokens");
  }
  return {
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
    expiresAt: Number(session.expires_at ?? 0),
    session,
  };
}

export function encodeBookrSession(session) {
  if (!session || typeof session.access_token !== "string" || typeof session.refresh_token !== "string") {
    throw new BookrLoginError("Refreshed Bookr session is invalid");
  }
  const encoded = `base64-${base64UrlEncode(JSON.stringify(session))}`;
  const chunks = Array.from({ length: Math.ceil(encoded.length / COOKIE_CHUNK_SIZE) }, (_, index) =>
    encoded.slice(index * COOKIE_CHUNK_SIZE, (index + 1) * COOKIE_CHUNK_SIZE),
  );
  if (chunks.length > MAX_COOKIE_CHUNKS) throw new BookrLoginError("Refreshed Bookr session exceeds cookie limits");
  return chunks.length === 1
    ? `${AUTH_COOKIE}=${chunks[0]}`
    : chunks.map((chunk, index) => `${AUTH_COOKIE}.${index}=${chunk}`).join("; ");
}

function requireCrypto() {
  if (!globalThis.crypto?.subtle) throw new Error("Web Crypto is unavailable");
  return globalThis.crypto;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function authEncryptionKey(secret) {
  const crypto = requireCrypto();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function saveBookrSession(kv, bootstrapCookie, cookieHeader, subscriptionId = null) {
  if (!kv?.put) return;
  const crypto = requireCrypto();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await authEncryptionKey(bootstrapCookie);
  const plaintext = new TextEncoder().encode(JSON.stringify({ v: 1, cookieHeader, subscriptionId }));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  await kv.put(AUTH_KV_KEY, JSON.stringify({ v: 1, iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) }));
}

export async function loadBookrSession(kv, bootstrapCookie) {
  if (!kv?.get) return null;
  const stored = await kv.get(AUTH_KV_KEY);
  if (typeof stored !== "string") return null;
  try {
    const envelope = JSON.parse(stored);
    if (envelope?.v !== 1 || typeof envelope.iv !== "string" || typeof envelope.ciphertext !== "string") return null;
    const key = await authEncryptionKey(bootstrapCookie);
    const plaintext = await requireCrypto().subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(envelope.iv) }, key, base64ToBytes(envelope.ciphertext),
    );
    const value = JSON.parse(new TextDecoder().decode(plaintext));
    if (value?.v !== 1 || typeof value.cookieHeader !== "string") return null;
    parseBookrAuthCookie(value.cookieHeader);
    const subscriptionId = typeof value.subscriptionId === "string" && UUID_RE.test(value.subscriptionId)
      ? value.subscriptionId : null;
    return { cookieHeader: value.cookieHeader, subscriptionId };
  } catch {
    // A secret rotation must not make the Worker unusable; bootstrap again.
    return null;
  }
}

const MAX_DATE_FORMATTERS = 16;
const dateFormatters = new Map();

function formatterInZone(timezone) {
  let formatter = dateFormatters.get(timezone);
  if (!formatter) {
    // Construct before updating the cache so invalid zones still fail closed.
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    if (dateFormatters.size >= MAX_DATE_FORMATTERS) {
      dateFormatters.delete(dateFormatters.keys().next().value);
    }
    dateFormatters.set(timezone, formatter);
  }
  return formatter;
}

function partsInZone(timestamp, timezone) {
  const parts = Object.fromEntries(formatterInZone(timezone).formatToParts(new Date(timestamp)).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function count(value) { return Array.isArray(value) ? value.length : Number.isInteger(value) && value >= 0 ? value : null; }

/** Project Bookr's PII-rich object to the small internal class representation. */
export function normalizeBookrSession(value, { now = () => Date.now(), timezone = "Europe/Lisbon" } = {}) {
  if (!value || typeof value !== "object" || !UUID_RE.test(String(value.id ?? "")) || typeof value.title !== "string" || typeof value.startsAt !== "string") {
    throw new UnparseableError("Bookr returned an invalid class session");
  }
  const startsAt = Date.parse(value.startsAt);
  const endsAt = Date.parse(value.endsAt);
  const sessionTimezone = typeof value.timeZone === "string" && value.timeZone.trim()
    ? value.timeZone.trim()
    : timezone;
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) throw new UnparseableError("Bookr returned invalid class times");
  let start; let end;
  try { start = partsInZone(startsAt, sessionTimezone); end = partsInZone(endsAt, sessionTimezone); } catch { throw new UnparseableError("Bookr returned an invalid class timezone"); }
  const registered = count(value.registeredParticipants);
  const waitlisted = count(value.waitlistedParticipants);
  const capacity = value.capacity === null
    ? null
    : Number.isInteger(value.capacity) && value.capacity >= 0
      ? value.capacity
      : undefined;
  if (registered === null || waitlisted === null || capacity === undefined) throw new UnparseableError("Bookr returned invalid class capacity");
  const bookingStatus = value.currentUserBookingStatus;
  if (bookingStatus !== null && bookingStatus !== "booked" && bookingStatus !== "waitlisted" && bookingStatus !== "attended") throw new UnparseableError("Bookr returned an invalid booking status");
  const openingAt = value.bookingWindowOpensAt ? Date.parse(value.bookingWindowOpensAt) : NaN;
  const observedAt = now();
  const waitlistLimit = value.waitlistLimit === null || value.waitlistLimit === undefined
    ? null
    : Number.isInteger(value.waitlistLimit) && value.waitlistLimit >= 0
      ? value.waitlistLimit
      : undefined;
  if (waitlistLimit === undefined) throw new UnparseableError("Bookr returned an invalid waitlist limit");
  const isFull = capacity !== null && registered >= capacity;
  return {
    id: value.id,
    name: value.title.trim(),
    details: typeof value.boxName === "string" ? value.boxName.trim() : "",
    date: start.date,
    start: start.time,
    end: end.time,
    maxCapacity: capacity,
    curCapacity: registered,
    waitlistCount: waitlisted,
    isFull,
    isOverbooked: isFull && waitlistLimit !== null && waitlisted >= waitlistLimit,
    isOpen: Boolean(value.canBook),
    canCancel: Boolean(value.canCancel),
    enrollmentDeadlineExpired: Boolean(value.registrationDeadlineReached),
    isOver: endsAt <= observedAt,
    userIsBlocked: Boolean(value.outsideSubscriptionPeriod || value.packLimitReached || value.dailyCategoryLimitReached || value.weeklyLimitReached || value.overlappingSession || value.noShowPenaltyActive),
    userIsEnrolled: bookingStatus === "booked" || bookingStatus === "waitlisted" || bookingStatus === "attended",
    userIsWaitlisted: bookingStatus === "waitlisted",
    enrollmentOpensAt: Number.isFinite(openingAt) ? new Date(openingAt).toISOString() : null,
    timeToStart: null,
    // Keep a just-elapsed opening boundary as an immediate poll when the
    // server has not flipped canBook yet; null means no usable opening signal.
    timeToEnroll: Number.isFinite(openingAt) && openingAt >= observedAt - OPENING_BOUNDARY_GRACE_MS
      ? Math.max(0, Math.ceil((openingAt - observedAt) / 1000))
      : null,
  };
}

function extractSetCookieHeaders(response) {
  const combined = response.headers.get("set-cookie");
  const values = response.headers.getSetCookie?.() ?? (
    combined ? combined.split(/,(?=\s*sb-jphimrpybgssduyuziaw-auth-token(?:\.\d+)?=)/) : []
  );
  const cookies = [];
  for (const value of values) {
    const pair = String(value).split(";", 1)[0];
    if (pair.startsWith(`${AUTH_COOKIE}=`) || new RegExp(`^${AUTH_COOKIE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+=`).test(pair)) cookies.push(pair);
  }
  return cookies;
}

function mergeAuthCookies(current, response) {
  const replacements = extractSetCookieHeaders(response);
  if (replacements.length === 0) return current;
  // Supabase's SSR setAll callback emits the complete logical cookie. Start
  // from an empty set so stale chunks cannot survive a shorter replacement.
  const merged = new Map();
  for (const replacement of replacements) {
    const [name, value] = cookiePairs(replacement)[0];
    if (value) merged.set(name, value);
    else merged.delete(name);
  }
  return parseBookrAuthCookie(
    [...merged.entries()].map(([name, value]) => `${name}=${value}`).join("; "),
  ).cookieHeader;
}

function validClassDate(value) {
  const date = String(value ?? "");
  if (!CLASS_DATE_RE.test(date)) return false;
  const timestamp = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

function isMutationTransportError(error) {
  // Fetch rejects with TypeError when no authoritative HTTP response exists.
  // HTTP and response-validation failures are deterministic and must retain
  // their original, more specific diagnosis.
  return error instanceof TypeError;
}

function postResponseFailure() {
  const error = new Error("Bookr mutation response could not be durably processed");
  Object.defineProperty(error, BOOKR_POST_RESPONSE_FAILURE, { value: true });
  return error;
}

function isPostResponseFailure(error) {
  return error?.[BOOKR_POST_RESPONSE_FAILURE] === true;
}

/** Return whether a request is one of the fixed Bookr API method/path pairs. */
export function isAllowedBookrRequest(url, method) {
  const resolvedMethod = String(method ?? "").toUpperCase();
  if (
    !(url instanceof URL) ||
    url.origin !== BOOKR_ORIGIN ||
    url.username ||
    url.password ||
    url.hash
  ) return false;
  if (url.pathname === "/dashboard") {
    return resolvedMethod === "GET" && !url.search;
  }
  if (url.pathname === "/api/dashboard/athlete-calendar/day") {
    const dateValues = url.searchParams.getAll("date");
    return resolvedMethod === "GET" &&
      url.searchParams.size === 1 &&
      dateValues.length === 1 &&
      validClassDate(dateValues[0]);
  }
  return url.pathname === "/api/dashboard/athlete-class-bookings" &&
    !url.search &&
    (resolvedMethod === "POST" || resolvedMethod === "DELETE");
}

async function responseText(response, maxBytes) {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) throw new UnparseableError("Bookr response exceeded size limit");
  const reader = response.body?.getReader?.();
  if (!reader) {
    // Keep compatibility with minimal response doubles and empty responses.
    const text = await response.text();
    const responseBytes = new TextEncoder().encode(text).byteLength;
    if (responseBytes > maxBytes) throw new UnparseableError("Bookr response exceeded size limit");
    return { text, responseBytes };
  }
  const decoder = new TextDecoder();
  const parts = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch { /* cancellation is best effort */ }
        throw new UnparseableError("Bookr response exceeded size limit");
      }
      parts.push(decoder.decode(chunk, { stream: true }));
    }
    parts.push(decoder.decode());
    return { text: parts.join(""), responseBytes: totalBytes };
  } finally {
    reader.releaseLock?.();
  }
}

function rejectRedirectResponse(response, error) {
  const status = Number(response?.status);
  const hasRedirectStatus = Number.isInteger(status) && status >= 300 && status <= 399;
  const hasLocation = Boolean(response?.headers?.get?.("location"));
  if (hasRedirectStatus || hasLocation) throw error;
}

async function responseJson(response) {
  const contentType = response.headers.get("content-type");
  if (!contentType?.toLowerCase().includes("application/json")) {
    throw new UnparseableError("Bookr returned an unexpected response type");
  }
  const { text } = await responseText(response, MAX_API_BYTES);
  try { return JSON.parse(text); } catch { throw new UnparseableError("Bookr returned invalid JSON"); }
}

async function responseDocument(response) {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/html") && !contentType.includes("text/x-component")) {
    throw new UnparseableError("Bookr returned an unexpected dashboard response type");
  }
  return responseText(response, MAX_DASHBOARD_BYTES);
}

async function bookrResponseError(response) {
  let reason = null;
  try {
    const payload = await responseJson(response);
    const candidates = [payload?.error, payload?.code, payload?.message];
    reason = candidates.find((value) => BOOKING_ERROR_CODES.has(value)) ?? null;
  } catch {
    // Error bodies are untrusted and optional. The status remains sufficient.
  }
  if (reason === "waitlist_full") return new ClassIsOverbookedError();
  if (response.status >= 400 && response.status < 500 && reason === "subscription_not_valid_for_session") return new BookrSubscriptionError();
  if (reason) return new BookrBookingError(reason);
  return new Error(`Bookr request failed with HTTP ${response.status}`);
}

/** Extract only the active subscription UUID from a Next Flight response. */
export function extractInitialSubscriptionId(document) {
  const values = new Set();
  const normalized = String(document).replace(/\\+(?=["'])/g, "");
  const re = /initialSubscription["']?\s*[:=]\s*\{([\s\S]{0,8192}?)\}/g;
  for (const match of normalized.matchAll(re)) {
    const id = match[1].match(/["']id["']\s*:\s*["']([0-9a-f-]{36})["']/i)?.[1];
    if (id && UUID_RE.test(id)) values.add(id);
  }
  if (values.size !== 1) throw new BookrSubscriptionError();
  return [...values][0];
}

function bookrResult(operation, status, classType, extra = {}) { return { operation, status, classType, ...extra }; }

function openingNoop(classType, session, now) {
  return bookrResult("enroll", "noop", classType, {
    cacheState: "not_open",
    enrollmentOpensAt: session.timeToEnroll === null ? null : session.enrollmentOpensAt ?? new Date(now() + session.timeToEnroll * 1000).toISOString(),
    lastCheckedAt: new Date(now()).toISOString(),
  });
}

export function createBookrClient({
  authCookie,
  kv,
  fetchImpl = fetch,
  timezone = "Europe/Lisbon",
  now = () => Date.now(),
  onTrace = async () => {},
  supabasePublishableKey = SUPABASE_PUBLISHABLE_KEY,
  persistSession = true,
  refreshSleep = defaultSleep,
  refreshBackoffMs = defaultRefreshBackoffMs,
} = {}) {
  if (!authCookie) throw new BookrLoginError("BOOKR_AUTH_COOKIE is required");
  const bootstrapCookie = parseBookrAuthCookie(authCookie).cookieHeader;
  let cookieHeader = bootstrapCookie;
  let persisted = null;
  let lastWriteAt = 0;
  let usingCachedSubscription = false;
  let subscriptionId = null;
  let requestSequence = 0;
  const initialDays = new Map();
  const trace = async (event) => { try { await onTrace(safeTrace(event)); } catch { /* tracing is best effort */ } };

  async function persistCredentials() {
    if (!persistSession || !kv?.put || (cookieHeader === persisted?.cookieHeader && subscriptionId === persisted.subscriptionId)) return;
    // A token rotation must be durable immediately. A subsequent dashboard
    // lookup can change the ID within KV's one-write-per-key-per-second limit.
    const delay = lastWriteAt + 1000 - Date.now();
    if (delay > 0) await defaultSleep(delay);
    const snapshot = { cookieHeader, subscriptionId };
    const persistenceStartedAt = now();
    await trace({ level: "info", scope: "session", code: "bookr_credentials_write_started", message: "Persisting encrypted Bookr credentials" });
    try {
      await saveBookrSession(kv, bootstrapCookie, snapshot.cookieHeader, snapshot.subscriptionId);
      lastWriteAt = Date.now();
    } catch (error) {
      await trace({ level: "error", scope: "session", code: "bookr_credentials_write_failed", message: "Encrypted Bookr credential persistence failed", data: { durationMs: now() - persistenceStartedAt } });
      throw error;
    }
    await trace({ level: "info", scope: "session", code: "bookr_credentials_written", message: "Encrypted Bookr credentials persisted", data: { durationMs: now() - persistenceStartedAt } });
    // A failed KV write must remain retryable and must never imply durability.
    persisted = snapshot;
  }

  async function request(path, { method = "GET", body, mutation = false, openingAt, context = {} } = {}) {
    const resolvedMethod = String(method).toUpperCase();
    const url = new URL(path, BOOKR_ORIGIN);
    if (!isAllowedBookrRequest(url, resolvedMethod)) throw new Error("Bookr request used a disallowed endpoint");
    const requestId = ++requestSequence;
    const requestStartedAt = now();
    const openingMs = Date.parse(openingAt ?? "");
    const requestData = { ...context, requestId, method: resolvedMethod, endpointPath: url.pathname, ...(Number.isFinite(openingMs) ? { openingOffsetMs: requestStartedAt - openingMs } : {}) };
    await trace({ level: "info", scope: "http", code: "bookr_request_started", message: `Bookr ${resolvedMethod} request started`, data: requestData });
    let response;
    try {
      response = await fetchImpl(url.href, {
        method: resolvedMethod,
        // Do not follow a first-party redirect with a manually supplied Cookie
        // header: the endpoint allowlist must remain true for the complete hop.
        // Cloudflare Workers rejects redirect:"error" before issuing the fetch;
        // manual lets us inspect and reject the response ourselves.
        redirect: "manual",
        cache: "no-store",
        headers: {
          Accept: resolvedMethod === "GET" ? "application/json, text/html;q=0.9" : "application/json",
          Cookie: cookieHeader,
          "Cache-Control": "no-store",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      await trace({ level: "error", scope: "http", code: "bookr_request_failed", message: "Bookr request failed before an HTTP response", data: { ...requestData, durationMs: now() - requestStartedAt } });
      throw error;
    }
    await trace({ level: response.ok ? "info" : "warn", scope: "http", code: "bookr_response_received", message: `Bookr ${resolvedMethod} request returned HTTP ${response.status}`, data: { ...requestData, httpStatus: response.status, durationMs: now() - requestStartedAt } });
    // Reject before inspecting Set-Cookie or the body. A redirect is never
    // allowed to establish state, even when it happens to include a location
    // on the same origin.
    rejectRedirectResponse(response, new UnparseableError("Bookr returned an unexpected redirect"));
    // An authentication rejection must not replace the last known-good cookie,
    // even if a stale or malicious Set-Cookie header accompanies the response.
    if (response.status !== 401 && response.status !== 403) {
      try {
        const mergedCookieHeader = mergeAuthCookies(cookieHeader, response);
        const didRotateCookie = mergedCookieHeader !== cookieHeader;
        cookieHeader = mergedCookieHeader;
        // Every accepted first-party rotation is durable before an isolate can
        // be reclaimed. A failed write after a successful mutation response
        // leaves the mutation outcome ambiguous.
        if (didRotateCookie) await persistCredentials();
      } catch (error) {
        if (mutation && response.ok) throw postResponseFailure();
        throw error;
      }
    }
    if (response.status === 401 || response.status === 403) throw new BookrLoginError();
    if (!response.ok) throw await bookrResponseError(response);
    return response;
  }

  async function refreshIfNeeded() {
    const decoded = decodeBookrSession(cookieHeader);
    if (!decoded.expiresAt || decoded.expiresAt * 1000 > now() + 60_000) return;
    // A status-page health check is deliberately non-mutating. Supabase refresh
    // tokens rotate when used, so refreshing without persisting the replacement
    // would invalidate the Worker's durable session.
    if (!persistSession) throw new BookrSessionRefreshRequiredError();
    if (!supabasePublishableKey) throw new BookrLoginError("Bookr session needs refresh but the public auth configuration is unavailable");
    let lastStatus = null;
    for (let attempt = 1; attempt <= MAX_REFRESH_ATTEMPTS; attempt += 1) {
      let response;
      const refreshStartedAt = now();
      await trace({ level: "info", scope: "session", code: "bookr_refresh_started", message: "Refreshing Bookr login", data: { attempt } });
      try {
        response = await fetchImpl(`${SUPABASE_ORIGIN}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          // The refresh body contains the rotation credential; never follow a
          // redirect to a different origin and never cache either request or body.
          // See the first-party request above for why this is manual.
          redirect: "manual",
          cache: "no-store",
          headers: {
            apikey: supabasePublishableKey,
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
          body: JSON.stringify({ refresh_token: decoded.refreshToken }),
        });
      } catch {
        await trace({ level: "warn", scope: "session", code: "bookr_refresh_transport_failed", message: "Bookr login refresh failed before an HTTP response", data: { attempt, durationMs: now() - refreshStartedAt } });
        if (attempt === MAX_REFRESH_ATTEMPTS) throw new BookrRefreshError();
        const delayMs = Number(refreshBackoffMs(attempt));
        if (Number.isFinite(delayMs) && delayMs > 0) await refreshSleep(delayMs);
        continue;
      }
      await trace({ level: response.ok ? "info" : "warn", scope: "session", code: "bookr_refresh_response", message: `Bookr login refresh returned HTTP ${response.status}`, data: { attempt, httpStatus: response.status, durationMs: now() - refreshStartedAt } });
      // Do not treat a redirect as a refresh response: it must not be retried,
      // parsed, or allowed to replace the durable auth cookie.
      rejectRedirectResponse(response, new BookrRefreshError(response.status));
      lastStatus = Number.isInteger(response.status) ? response.status : null;
      if (response.ok) {
        const refreshed = await responseJson(response);
        const refreshedCookie = encodeBookrSession(refreshed);
        // Only replace and persist the durable cookie after the response has
        // passed JSON and session-shape validation.
        cookieHeader = refreshedCookie;
        await persistCredentials();
        return;
      }
      if ([400, 401, 403].includes(response.status)) throw new BookrLoginError(undefined, response.status);
      const transient = response.status === 429 || (response.status >= 500 && response.status <= 599);
      if (!transient || attempt === MAX_REFRESH_ATTEMPTS) throw new BookrRefreshError(lastStatus);
      const delayMs = Number(refreshBackoffMs(attempt));
      if (Number.isFinite(delayMs) && delayMs > 0) await refreshSleep(delayMs);
    }
    throw new BookrRefreshError(lastStatus);
  }

  async function listClasses(classDate, { reason = "lookup" } = {}) {
    if (!validClassDate(classDate)) throw new UnparseableError("Bookr class date must use YYYY-MM-DD");
    await refreshIfNeeded();
    const response = await request(`/api/dashboard/athlete-calendar/day?date=${encodeURIComponent(classDate)}`, { context: { classDate, reason } });
    const payload = await responseJson(response);
    if (!payload || !Array.isArray(payload.selectedDaySessions)) throw new UnparseableError("Bookr returned an invalid class calendar");
    return payload.selectedDaySessions.map((session) => normalizeBookrSession(session, { now, timezone }));
  }

  async function initialClassesForDate(classDate) {
    if (!initialDays.has(classDate)) initialDays.set(classDate, listClasses(classDate));
    return initialDays.get(classDate);
  }

  async function bootstrapSession({ needsSubscription = true } = {}) {
    // A status probe may safely read the worker's current encrypted session, but
    // persistSession controls all writes and refresh persistence.
    persisted = await loadBookrSession(kv, bootstrapCookie);
    if (persisted) cookieHeader = persisted.cookieHeader;
    subscriptionId = persisted?.subscriptionId ?? null;
    usingCachedSubscription = subscriptionId !== null;
    await refreshIfNeeded();
    // Read-only status checks always validate the live dashboard.
    if (persistSession && (!needsSubscription || subscriptionId)) return { subscriptionId };
    await readSubscription();
    await persistCredentials();
    return { authenticated: true, subscriptionId };
  }

  async function readSubscription() {
    usingCachedSubscription = false;
    subscriptionId = null;
    const response = await request("/dashboard");
    const { text: document, responseBytes } = await responseDocument(response);
    await trace({ level: "info", scope: "bookr", code: "bookr_dashboard_read", message: "Bookr dashboard read", data: { responseBytes } });
    try {
      subscriptionId = extractInitialSubscriptionId(document);
    } catch (error) {
      // Authentication is established by the successful dashboard response.
      // Subscription data is only required for enrollment, while unenrollment
      // needs only the session id and can proceed without it.
      if (!(error instanceof BookrSubscriptionError)) throw error;
      subscriptionId = null;
    }
  }

  async function verify(sessionId, expected) {
    const verificationStartedAt = now();
    await trace({ level: "info", scope: "bookr", code: "mutation_verification_started", message: "Reading Bookr calendar once to verify the booking change", data: { operation: expected.operation } });
    let sessions;
    try {
      sessions = await listClasses(expected.date, { reason: "verification" });
    } catch (error) {
      await trace({ level: "error", scope: "bookr", code: "mutation_verification_failed", message: "Could not read Bookr state to verify the booking change", data: { operation: expected.operation, durationMs: now() - verificationStartedAt, reason: "read_back_failed" } });
      throw error;
    }
    initialDays.set(expected.date, Promise.resolve(sessions));
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (!session) {
      await trace({ level: "error", scope: "bookr", code: "mutation_verification_failed", message: "Bookr read-back did not include the changed class", data: { operation: expected.operation, durationMs: now() - verificationStartedAt, reason: "class_missing" } });
      throw new UnparseableError("Bookr did not return the changed class");
    }
    const actual = expected.operation === "enroll" ? session.userIsEnrolled : !session.userIsEnrolled;
    if (!actual && expected.allowUnbooked && !session.userIsWaitlisted) return null;
    if (!actual) {
      await trace({ level: "error", scope: "bookr", code: "mutation_verification_failed", message: "Bookr read-back did not confirm the requested booking state", data: { operation: expected.operation, durationMs: now() - verificationStartedAt, reason: "state_not_confirmed", userIsEnrolled: session.userIsEnrolled, userIsWaitlisted: session.userIsWaitlisted } });
      throw new BookrMutationVerificationError();
    }
    await trace({ level: "info", scope: "bookr", code: "mutation_verified", message: session.userIsWaitlisted ? "Bookr read-back confirms waitlist placement" : "Bookr read-back confirms the booking change", data: { operation: expected.operation, durationMs: now() - verificationStartedAt, userIsEnrolled: session.userIsEnrolled, userIsWaitlisted: session.userIsWaitlisted, capacity: session.maxCapacity, registeredCount: session.curCapacity, waitlistCount: session.waitlistCount } });
    return session;
  }

  async function mutate(operation, selected) {
    if (!UUID_RE.test(selected?.id ?? "")) throw new UnparseableError("Bookr class identifier is invalid");
    if (operation === "enroll" && !subscriptionId) throw new BookrSubscriptionError();
    let response;
    try {
      response = await request("/api/dashboard/athlete-class-bookings", {
        method: operation === "enroll" ? "POST" : "DELETE",
        mutation: true,
        context: { operation, classDate: selected.date, classTime: selected.start },
        openingAt: operation === "enroll" ? selected.enrollmentOpensAt : undefined,
        body: operation === "enroll" ? { sessionId: selected.id, subscriptionId } : { sessionId: selected.id },
      });
      // Validate success JSON, but authoritative success is the read-back below.
      await responseJson(response);
    } catch (error) {
      // This explicit rejection guarantees no booking occurred. Let the caller
      // retry an opening-boundary race without another calendar round trip.
      if (error instanceof BookrBookingError && error.reason === "booking_window_not_open") throw error;
      // Only replay an explicitly rejected cached ID after confirming no
      // booking exists and finding a different active subscription.
      if (operation === "enroll" && usingCachedSubscription && error instanceof BookrSubscriptionError) {
        const rejected = subscriptionId;
        usingCachedSubscription = false;
        subscriptionId = null;
        try {
          const booked = await verify(selected.id, { operation, date: selected.date, allowUnbooked: true });
          if (booked) return booked;
          await readSubscription();
        } finally {
          if (subscriptionId === rejected) subscriptionId = null;
          await persistCredentials();
        }
        if (!subscriptionId) throw error;
        return mutate(operation, selected);
      }
      // A lost transport has no authoritative response, and a successful HTTP
      // status with an unreadable body may still mean Bookr applied the change.
      // Both outcomes are ambiguous; deterministic 4xx/auth/restriction errors
      // remain authoritative and retain their original diagnosis.
      const postResponseError = isPostResponseFailure(error);
      const ambiguousMutation = isMutationTransportError(error) || postResponseError ||
        (response?.ok === true && error instanceof UnparseableError);
      // Network ambiguity is safe only when the read-back proves the result.
      try {
        const verified = await verify(selected.id, { operation, date: selected.date });
        // A rotated in-memory cookie is not enough when its durable KV write
        // failed: the next invocation could send the stale refresh token.
        if (postResponseError) throw new BookrMutationVerificationError();
        return verified;
      } catch (verificationError) {
        // A completed read-back showing the old state is stronger evidence
        // than the transport error: report the mutation as unverified.
        if (ambiguousMutation) throw new BookrMutationVerificationError();
        throw error;
      }
    }
    try {
      return await verify(selected.id, { operation, date: selected.date });
    } catch (verificationError) {
      // Once Bookr has accepted the mutation, a failed read-back cannot prove
      // whether it completed. Keep the result stable and prevent callers from
      // replaying a potentially completed booking change.
      if (verificationError instanceof BookrMutationVerificationError) throw verificationError;
      throw new BookrMutationVerificationError();
    }
  }

  return { timezone, bootstrapSession, listClasses, initialClassesForDate, enroll: (session) => mutate("enroll", session), unenroll: (session) => mutate("unenroll", session) };
}

/**
 * Bookr returns the class title and box separately, while legacy calendar
 * rules commonly include both (for example, "WOD Rato"). Match that legacy
 * spelling only when the suffix is the complete, exact box name.
 */
function matchesBookrClassType(session, requestedType) {
  const requested = String(requestedType ?? "").trim().toUpperCase();
  const name = String(session.name ?? "").trim().toUpperCase();
  if (requested === name) return true;
  const box = String(session.details ?? "").trim().toUpperCase();
  if (!box || !requested.endsWith(` ${box}`)) return false;
  return requested.slice(0, -(box.length + 1)).trim() === name;
}

function selectSession(sessions, { classDate, classTime, classTypes, operation = "enroll" }) {
  const matchesByType = classTypes.map((classType) => sessions.filter((session) =>
      session.date === classDate &&
      session.start === classTime &&
      matchesBookrClassType(session, classType),
    ));
  if (operation === "unenroll") {
    const enrolled = new Map();
    for (const matches of matchesByType) {
      for (const session of matches) {
        if (session.userIsEnrolled) enrolled.set(session.id, session);
      }
    }
    if (enrolled.size > 1) throw new UnparseableError("Bookr returned ambiguous matching classes");
    if (enrolled.size === 1) return enrolled.values().next().value;
  }
  for (const matches of matchesByType) {
    // Fallbacks are ordered: a later ambiguous fallback must not mask an
    // earlier unique candidate that already satisfies the request.
    if (matches.length > 1) throw new UnparseableError("Bookr returned ambiguous matching classes");
    if (matches.length === 1) return matches[0];
  }
  throw new ClassNotFoundError({ classType: classTypes[0], classTime, classDate });
}

/** Bookr equivalent of Regybox runOperation: same result envelope and no-op semantics. */
export async function runBookrOperation({ client, operation = "enroll", classDate, classTime, classType, timeoutSeconds = 900, notOpenIsNoop = false, now = () => Date.now(), sleep = defaultSleep, maxPolls = 40, onTrace = async () => {} } = {}) {
  if (!client || !classDate || !classTime) throw new Error("client, classDate, and classTime are required");
  if (operation !== "enroll" && operation !== "unenroll") throw new Error(`Unsupported operation: ${operation}`);
  const classTypes = parseClassTypes(classType);
  if (classTypes.length === 0) throw new Error("classType must include at least one class name");
  const normalizedTime = String(classTime).padStart(5, "0");
  const trace = async (event) => { try { await onTrace(safeTrace(event)); } catch { /* best effort */ } };
  const startedAt = now();
  const operationDeadline = startedAt + timeoutSeconds * 1000;
  if (maxPolls < 1 || now() >= operationDeadline) throw new RegyboxTimeoutError(timeoutSeconds);
  // Read the provider calendar once. Its absolute opening timestamp is enough
  // to wait locally; only a mutation read-back needs another calendar request.
  const selected = selectSession(await (client.initialClassesForDate ?? client.listClasses)(classDate), { classDate, classTime: normalizedTime, classTypes, operation });
  const stateData = (session) => ({
    isOpen: session.isOpen, userIsEnrolled: session.userIsEnrolled,
    userIsWaitlisted: session.userIsWaitlisted, capacity: session.maxCapacity,
    registeredCount: session.curCapacity, waitlistCount: session.waitlistCount,
  });
  await trace({ level: "info", scope: "bookr", code: "class_state_observed", message: "Initial Bookr class lookup completed", data: { fetchCount: 1, ...stateData(selected), enrollmentOpensAt: selected.enrollmentOpensAt } });
  if (operation === "unenroll") {
    if (!selected.userIsEnrolled) return bookrResult("unenroll", "noop", selected.name);
    if (!selected.canCancel) throw new BookrBookingError("cancellation_window_closed");
    await client.unenroll(selected);
    return bookrResult("unenroll", "success", selected.name);
  }
  if (selected.userIsEnrolled) return bookrResult("enroll", "noop", selected.name, selected.userIsWaitlisted ? { userIsWaitlisted: true } : {});
  if (selected.isOverbooked) throw new ClassIsOverbookedError();
  if (selected.enrollmentDeadlineExpired) throw new BookrBookingError("registration_deadline_passed");
  if (selected.userIsBlocked) throw new BookrBookingError("booking_restricted");
  const openingMs = Date.parse(selected.enrollmentOpensAt ?? "");
  if (!selected.isOpen) {
    if (selected.timeToEnroll === null || !Number.isFinite(openingMs) || openingMs >= operationDeadline) {
      if (notOpenIsNoop) return openingNoop(selected.name, selected, now);
      if (Number.isFinite(openingMs) && openingMs >= operationDeadline) throw new RegyboxTimeoutError(timeoutSeconds, { timeToEnroll: selected.timeToEnroll });
      throw new ClassNotOpenError();
    }
    await trace({ level: "info", scope: "bookr", code: "enrollment_wait", message: "Waiting locally until Bookr opens; no calendar polling", data: { enrollmentOpensAt: selected.enrollmentOpensAt, waitSeconds: Math.max(0, openingMs - now()) / 1000 } });
    // Logging overhead must not move the target time later.
    if (openingMs > now()) await sleep(Math.max(0, openingMs - now()));
  }
  const retryDeadline = Math.min(operationDeadline, now() + OPENING_BOUNDARY_GRACE_MS);
  let attempt = 0;
  while (now() < retryDeadline) {
    attempt += 1;
    const attemptStartedAt = now();
    await trace({ level: "info", scope: "bookr", code: "enrollment_attempt", message: `Submitting Bookr booking attempt ${attempt}`, data: { attempt, ...(Number.isFinite(openingMs) ? { openingOffsetMs: attemptStartedAt - openingMs } : {}) } });
    try {
      const verified = await client.enroll(selected);
      const waitlisted = verified?.userIsWaitlisted === true;
      await trace({ level: "info", scope: "bookr", code: "enrollment_success", message: waitlisted ? "Joined the Bookr waitlist; a class place is not confirmed" : "Bookr enrollment confirmed", data: { attempt, durationMs: now() - attemptStartedAt, ...stateData(verified ?? selected), userIsWaitlisted: waitlisted } });
      return bookrResult("enroll", "success", selected.name, waitlisted ? { userIsWaitlisted: true } : {});
    } catch (error) {
      const retryable = error instanceof BookrBookingError && error.reason === "booking_window_not_open";
      const waitMs = Math.min(500, Math.max(0, retryDeadline - now()));
      await trace({ level: "warn", scope: "bookr", code: "enrollment_attempt_failed", message: retryable ? "Bookr still reports not open; retrying the booking directly" : "Bookr booking attempt failed; it will not be replayed", data: { attempt, durationMs: now() - attemptStartedAt, reason: retryable ? "booking_window_not_open" : error instanceof BookrMutationVerificationError ? "mutation_unverified" : "booking_failed", ...(retryable ? { nextRetryMs: waitMs } : {}) } });
      if (!retryable) throw error;
      if (waitMs > 0) await sleep(waitMs);
    }
  }
  await trace({ level: "error", scope: "bookr", code: "opening_retry_exhausted", message: "Bookr opening retry budget exhausted", data: { attempt, durationMs: now() - startedAt } });
  if (now() >= operationDeadline) throw new RegyboxTimeoutError(timeoutSeconds);
  throw new ClassNotOpenError("Bookr enrollment remained closed after the opening retry window");
}

export const BOOKR_AUTH_COOKIE_NAME = AUTH_COOKIE;
