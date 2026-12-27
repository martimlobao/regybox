import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";

import {
  BOOKR_AUTH_COOKIE_NAME,
  BookrBookingError,
  BookrLoginError,
  BookrMutationVerificationError,
  BookrRefreshError,
  BookrSessionRefreshRequiredError,
  BookrSubscriptionError,
  createBookrClient,
  decodeBookrSession,
  encodeBookrSession,
  extractInitialSubscriptionId,
  isAllowedBookrRequest,
  loadBookrSession,
  normalizeBookrSession,
  parseBookrAuthCookie,
  runBookrOperation,
  saveBookrSession,
} from "../src/bookr.js";
import { errorPayload, safeErrorMessage } from "../src/failures.js";
import { createRunRecorder, readRun } from "../src/runs.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const sessionId = "11111111-1111-4111-8111-111111111111";
const subscriptionId = "22222222-2222-4222-8222-222222222222";

function authCookie(expiresAt = 2_000_000_000) {
  return encodeBookrSession({ access_token: "access-token", refresh_token: "refresh-token", expires_at: expiresAt });
}

function apiSession(overrides = {}) {
  return {
    id: sessionId,
    title: "WOD Rato",
    boxName: "Rato",
    startsAt: "2026-09-05T06:30:00.000Z",
    endsAt: "2026-09-05T07:20:00.000Z",
    timeZone: "Europe/Lisbon",
    capacity: 14,
    registeredParticipants: [],
    waitlistedParticipants: [],
    waitlistLimit: 4,
    currentUserBookingStatus: null,
    canBook: true,
    canCancel: false,
    registrationDeadlineReached: false,
    ...overrides,
  };
}

function memoryKv() {
  const values = new Map();
  return { values, get: async (key) => values.get(key) ?? null, put: async (key, value) => values.set(key, value) };
}

function jsonResponse(value, init = {}) {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function dashboardResponse(body = `initialSubscription:{"id":"${subscriptionId}"}`, init = {}) {
  return new Response(body, {
    ...init,
    headers: { "content-type": "text/html; charset=utf-8", ...(init.headers ?? {}) },
  });
}

test("Bookr cookie parsing accepts a complete logical cookie and rejects unsafe mixtures", () => {
  const cookie = authCookie();
  assert.equal(parseBookrAuthCookie(cookie).cookieHeader, cookie);
  const decoded = decodeBookrSession(cookie);
  assert.equal(decoded.accessToken, "access-token");
  assert.equal(decoded.refreshToken, "refresh-token");
  assert.throws(() => parseBookrAuthCookie(`${cookie}; PHPSESSID=not-bookr`), BookrLoginError);
  assert.throws(() => parseBookrAuthCookie(`${BOOKR_AUTH_COOKIE_NAME}.0=a; ${BOOKR_AUTH_COOKIE_NAME}.2=b`), BookrLoginError);
  assert.throws(() => parseBookrAuthCookie(`${BOOKR_AUTH_COOKIE_NAME}=a; ${BOOKR_AUTH_COOKIE_NAME}.0=b`), BookrLoginError);

  const chunked = encodeBookrSession({
    access_token: "a".repeat(4_000),
    refresh_token: "refresh-token",
    expires_at: 2_000_000_000,
  });
  const reversed = chunked.split("; ").reverse().join("; ");
  assert.equal(parseBookrAuthCookie(reversed).cookieHeader, chunked);
  assert.equal(decodeBookrSession(reversed).refreshToken, "refresh-token");
  assert.throws(
    () => parseBookrAuthCookie(`${BOOKR_AUTH_COOKIE_NAME}.0=a; ${BOOKR_AUTH_COOKIE_NAME}.16=b`),
    BookrLoginError,
  );
  assert.throws(
    () => parseBookrAuthCookie(`${BOOKR_AUTH_COOKIE_NAME}=${"a".repeat(3181)}`),
    /oversized auth-cookie chunk/,
  );
});

test("Bookr allowlists exact first-party method and path pairs", () => {
  assert.equal(isAllowedBookrRequest(new URL("https://bookr.fit/dashboard"), "GET"), true);
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-calendar/day?date=2026-09-05"), "GET"),
    true,
  );
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-class-bookings"), "POST"),
    true,
  );
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-class-bookings"), "DELETE"),
    true,
  );
  assert.equal(isAllowedBookrRequest(new URL("https://bookr.fit/dashboard"), "POST"), false);
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-calendar/day?date=2026-09-05"), "DELETE"),
    false,
  );
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-calendar/day?date=2026-09-05&extra=1"), "GET"),
    false,
  );
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-calendar/day?date=2026-09-05&date=2026-09-05"), "GET"),
    false,
  );
  assert.equal(
    isAllowedBookrRequest(new URL("https://bookr.fit/api/dashboard/athlete-calendar/day?date=2026-02-30"), "GET"),
    false,
  );
  assert.equal(isAllowedBookrRequest(new URL("https://example.test/dashboard"), "GET"), false);
  assert.equal(isAllowedBookrRequest(new URL("https://user:secret@bookr.fit/dashboard"), "GET"), false);
  assert.equal(isAllowedBookrRequest(new URL("https://bookr.fit/dashboard#fragment"), "GET"), false);
});

test("Bookr auth session is encrypted in KV and fails safely after secret rotation", async () => {
  const kv = memoryKv();
  const bootstrap = authCookie();
  const refreshed = authCookie(2_100_000_000);
  await saveBookrSession(kv, bootstrap, refreshed);
  assert.ok(kv.values.values().next().value.includes("ciphertext"));
  assert.ok(!kv.values.values().next().value.includes("access-token"));
  assert.equal((await loadBookrSession(kv, bootstrap)).cookieHeader, refreshed);
  assert.equal(await loadBookrSession(kv, `${BOOKR_AUTH_COOKIE_NAME}=different`), null);
});

test("Bookr subscription extraction is narrow and rejects missing or ambiguous dashboard data", () => {
  assert.equal(extractInitialSubscriptionId(`self.__next_f.push([1,'initialSubscription:{"id":"${subscriptionId}"}'])`), subscriptionId);
  assert.equal(
    extractInitialSubscriptionId(
      `self.__next_f.push([1,"{\\\"initialSubscription\\\":{\\\"id\\\":\\\"${subscriptionId}\\\"}}"]);`,
    ),
    subscriptionId,
  );
  assert.throws(() => extractInitialSubscriptionId("initialSubscription:null"), BookrSubscriptionError);
  assert.throws(() => extractInitialSubscriptionId(`initialSubscription:{"id":"${subscriptionId}"};initialSubscription:{"id":"33333333-3333-4333-8333-333333333333"}`), BookrSubscriptionError);
});

test("Bookr class normalization discards participant data and retains booking state", () => {
  const parsed = normalizeBookrSession(apiSession({
    registeredParticipants: [{ id: "a", name: "private" }], waitlistedParticipants: [{ id: "b", note: "private" }], currentUserBookingStatus: "waitlisted",
  }));
  assert.deepEqual(Object.keys(parsed).sort(), [
    "canCancel", "curCapacity", "date", "details", "end", "enrollmentDeadlineExpired", "enrollmentOpensAt", "id", "isFull", "isOpen", "isOver", "isOverbooked", "maxCapacity", "name", "start", "timeToEnroll", "timeToStart", "userIsBlocked", "userIsEnrolled", "userIsWaitlisted", "waitlistCount",
  ].sort());
  assert.equal(parsed.curCapacity, 1);
  assert.equal(parsed.userIsWaitlisted, true);
  assert.doesNotMatch(JSON.stringify(parsed), /private/);

  const unlimited = normalizeBookrSession(apiSession({
    capacity: null,
    waitlistLimit: null,
  }));
  assert.equal(unlimited.maxCapacity, null);
  assert.equal(unlimited.isFull, false);
  assert.equal(unlimited.isOverbooked, false);
});

test("Bookr calendar parses an attended class alongside a bookable class", async () => {
  const client = createBookrClient({
    authCookie: authCookie(),
    now: () => Date.parse("2026-09-05T07:30:00.000Z"),
    fetchImpl: async () => jsonResponse({ selectedDaySessions: [
      apiSession({ currentUserBookingStatus: "attended", canBook: false }),
      apiSession({
        id: "33333333-3333-4333-8333-333333333333",
        startsAt: "2026-09-05T18:30:00.000Z",
        endsAt: "2026-09-05T19:20:00.000Z",
      }),
    ] }),
  });

  const classes = await client.listClasses("2026-09-05");
  assert.equal(classes.length, 2);
  assert.equal(classes[0].isOver, true);
  assert.equal(classes[0].userIsEnrolled, true);
  assert.equal(classes[0].userIsWaitlisted, false);
  assert.equal(classes[1].isOpen, true);
  assert.throws(() => normalizeBookrSession(apiSession({ currentUserBookingStatus: "unknown" })), /invalid booking status/);
});

test("Bookr client uses only expected endpoints, bootstraps subscription, and verifies booking mutation", async () => {
  const calls = [];
  let current = apiSession();
  const client = createBookrClient({
    authCookie: authCookie(), timezone: "Europe/Lisbon", kv: memoryKv(),
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), options });
      if (url === "https://bookr.fit/dashboard") return dashboardResponse();
      if (url.includes("athlete-calendar/day")) return jsonResponse({ selectedDaySessions: [current] });
      if (options.method === "POST") { current = apiSession({ currentUserBookingStatus: "booked", canBook: false, canCancel: true }); return jsonResponse({ status: "booked" }); }
      throw new Error(`unexpected ${url}`);
    },
  });
  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await client.enroll(selected);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ["/dashboard", "/api/dashboard/athlete-calendar/day", "/api/dashboard/athlete-class-bookings", "/api/dashboard/athlete-calendar/day"]);
  assert.deepEqual(JSON.parse(calls[2].options.body), { sessionId, subscriptionId });
  for (const { options } of calls) {
    assert.equal(options.redirect, "manual");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers["Cache-Control"], "no-store");
  }
  assert.doesNotMatch(JSON.stringify(calls), /access-token|refresh-token/);
});

test("Bookr authenticated bootstrap without a subscription still permits unenrollment", async () => {
  const calls = [];
  let current = apiSession({ currentUserBookingStatus: "booked", canBook: false, canCancel: true });
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url === "https://bookr.fit/dashboard") return dashboardResponse("dashboard without subscription");
      if (url.includes("athlete-calendar/day")) return jsonResponse({ selectedDaySessions: [current] });
      assert.equal(options.method, "DELETE");
      assert.deepEqual(JSON.parse(options.body), { sessionId });
      current = apiSession({ currentUserBookingStatus: null, canBook: true, canCancel: false });
      return jsonResponse({ status: "cancelled" });
    },
  });

  assert.deepEqual(await client.bootstrapSession(), { authenticated: true, subscriptionId: null });
  const selected = (await client.listClasses("2026-09-05"))[0];
  await client.unenroll(selected);
  assert.deepEqual(calls.map(({ options }) => options.method), ["GET", "GET", "DELETE", "GET"]);
});

test("Bookr authenticated bootstrap with an ambiguous subscription fails enrollment closed", async () => {
  let mutationCount = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      if (url === "https://bookr.fit/dashboard") {
        return dashboardResponse(
          `initialSubscription:{"id":"${subscriptionId}"};initialSubscription:{"id":"33333333-3333-4333-8333-333333333333"}`,
        );
      }
      if (url.includes("athlete-calendar/day")) return jsonResponse({ selectedDaySessions: [apiSession()] });
      mutationCount += 1;
      assert.fail(`unexpected ${options.method} mutation`);
    },
  });

  assert.deepEqual(await client.bootstrapSession(), { authenticated: true, subscriptionId: null });
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(() => client.enroll(selected), BookrSubscriptionError);
  assert.equal(mutationCount, 0);
});

test("Bookr rejects redirects before an authenticated request can leave its allowlist", async () => {
  const calls = [];
  const kv = memoryKv();
  const rotated = encodeBookrSession({
    access_token: "redirect-access",
    refresh_token: "redirect-refresh",
    expires_at: 2_100_000_000,
  });
  const client = createBookrClient({
    authCookie: authCookie(),
    kv,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://outside.example.test/collect",
          "set-cookie": `${rotated}; Path=/; Secure`,
        },
      });
    },
  });

  await assert.rejects(() => client.bootstrapSession(), /unexpected redirect/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(calls[0].options.cache, "no-store");
  assert.equal(calls[0].options.headers["Cache-Control"], "no-store");
  assert.equal(kv.values.size, 0);
});

test("Bookr run operation preserves success, no-op, and not-open envelopes", async () => {
  const booked = normalizeBookrSession(apiSession({ currentUserBookingStatus: "booked", canBook: false }));
  const client = { timezone: "Europe/Lisbon", bootstrapSession: async () => {}, listClasses: async () => [booked] };
  assert.deepEqual(await runBookrOperation({ client, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato" }), { operation: "enroll", status: "noop", classType: "WOD Rato" });

  const late = normalizeBookrSession(apiSession({ canBook: false, bookingWindowOpensAt: "2030-01-01T00:00:00.000Z" }));
  const result = await runBookrOperation({ client: { ...client, listClasses: async () => [late] }, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato", notOpenIsNoop: true, now: () => Date.parse("2026-09-01T00:00:00.000Z") });
  assert.equal(result.cacheState, "not_open");
  assert.equal(result.status, "noop");

  const missingOpening = normalizeBookrSession(apiSession({ canBook: false }));
  const noOpenResult = await runBookrOperation({
    client: { ...client, listClasses: async () => [missingOpening] },
    classDate: "2026-09-05",
    classTime: "07:30",
    classType: "WOD Rato",
    notOpenIsNoop: true,
    now: () => Date.parse("2026-09-01T00:00:00.000Z"),
  });
  assert.deepEqual(noOpenResult, {
    operation: "enroll",
    status: "noop",
    classType: "WOD Rato",
    cacheState: "not_open",
    enrollmentOpensAt: null,
    lastCheckedAt: "2026-09-01T00:00:00.000Z",
  });

  const absent = normalizeBookrSession(apiSession());
  assert.deepEqual(
    await runBookrOperation({
      client: { ...client, listClasses: async () => [absent] },
      operation: "unenroll",
      classDate: "2026-09-05",
      classTime: "07:30",
      classType: "WOD Rato",
    }),
    { operation: "unenroll", status: "noop", classType: "WOD Rato" },
  );
});

test("Bookr submits immediately at a just-elapsed opening boundary", async () => {
  let clock = Date.parse("2026-09-05T06:30:00.000Z");
  const boundary = normalizeBookrSession(
    apiSession({ title: "WOD", canBook: false, bookingWindowOpensAt: "2026-09-05T06:29:59.000Z" }),
    { now: () => clock },
  );
  const open = normalizeBookrSession(apiSession({ title: "WOD", canBook: true }), { now: () => clock });
  const stale = normalizeBookrSession(
    apiSession({ canBook: false, bookingWindowOpensAt: "2026-09-05T06:29:29.000Z" }),
    { now: () => clock },
  );
  let reads = 0;
  let enrollCalls = 0;
  const waits = [];
  const result = await runBookrOperation({
    client: {
      listClasses: async () => [reads++ === 0 ? boundary : open],
      enroll: async () => { enrollCalls += 1; },
    },
    classDate: "2026-09-05",
    classTime: "07:30",
    classType: "WOD Rato",
    notOpenIsNoop: true,
    maxPolls: 2,
    now: () => clock,
    sleep: async (milliseconds) => { waits.push(milliseconds); clock += milliseconds; },
  });

  assert.equal(boundary.timeToEnroll, 0);
  assert.equal(stale.timeToEnroll, null);
  assert.deepEqual(result, { operation: "enroll", status: "success", classType: "WOD" });
  assert.equal(enrollCalls, 1);
  assert.deepEqual(waits, []);
  assert.equal(reads, 1);
});

test("Bookr books at the exact opening without a calendar round trip and preserves waitlist read-back", async () => {
  let clock = Date.parse("2026-09-01T17:29:59.673Z");
  const opening = Date.parse("2026-09-01T17:30:00.000Z");
  let bookingStatus = null;
  const calls = [];
  const client = createBookrClient({
    authCookie: authCookie(), now: () => clock,
    fetchImpl: async (url, options) => {
      calls.push({ path: new URL(url).pathname, at: clock });
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        return jsonResponse({ selectedDaySessions: [apiSession({
          canBook: false,
          bookingWindowOpensAt: new Date(opening).toISOString(),
          currentUserBookingStatus: bookingStatus,
        })] });
      }
      assert.equal(options.method, "POST");
      assert.equal(clock, opening);
      bookingStatus = "waitlisted";
      // The POST response is not authoritative; the calendar read-back is.
      return jsonResponse({ status: "booked" });
    },
  });
  await client.bootstrapSession();
  const waits = [];
  const trace = [];
  const result = await runBookrOperation({
    client, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato",
    now: () => clock,
    sleep: async (ms) => { waits.push(ms); clock += ms; },
    onTrace: async (event) => {
      trace.push(event);
      if (event.code === "enrollment_wait") clock += 100;
    },
  });
  assert.deepEqual(waits, [227]);
  assert.deepEqual(calls.map(({ path }) => path), [
    "/dashboard", "/api/dashboard/athlete-calendar/day",
    "/api/dashboard/athlete-class-bookings", "/api/dashboard/athlete-calendar/day",
  ]);
  assert.equal(result.userIsWaitlisted, true);
  assert.equal(result.status, "success");
  assert.match(trace.at(-1).message, /waitlist/);
  assert.equal(trace.at(-1).data.userIsWaitlisted, true);
});

test("Bookr waits locally for two minutes from its initial lookup without further calendar polling", async () => {
  let clock = Date.parse("2026-09-01T17:28:00Z");
  const opening = Date.parse("2026-09-01T17:30:00Z");
  const waits = [];
  const result = await runBookrOperation({
    client: {
      listClasses: async () => {
        clock += 500;
        return [normalizeBookrSession(apiSession({
          canBook: false, bookingWindowOpensAt: new Date(opening).toISOString(),
        }), { now: () => clock })];
      },
      enroll: async () => {
        assert.equal(clock, opening);
        return { userIsWaitlisted: false };
      },
    },
    classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato",
    maxPolls: 1,
    now: () => clock, sleep: async (ms) => { waits.push(ms); clock += ms; },
  });
  assert.equal(result.status, "success");
  assert.deepEqual(waits, [119500]);
});

test("retained Bookr traces show request latency, opening offset, capacity and waitlist outcome without private data", async () => {
  let clock = Date.parse("2026-09-01T17:29:59Z");
  const opening = Date.parse("2026-09-01T17:30:00Z");
  const kv = memoryKv();
  const recorder = await createRunRecorder({ kv, platform: "bookr", mode: "worker", now: () => clock });
  let booked = false;
  let reads = 0;
  const onTrace = async (event) => recorder.trace(event);
  const client = createBookrClient({
    authCookie: authCookie(), now: () => clock, onTrace,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (options.method === "POST") {
        clock += 900;
        booked = true;
        return jsonResponse({ status: "booked", private: "private-response" });
      }
      reads += 1;
      clock += 100;
      return jsonResponse({ selectedDaySessions: [apiSession({
        canBook: false, bookingWindowOpensAt: new Date(opening).toISOString(),
        registeredParticipants: booked ? Array.from({ length: 14 }, () => ({ name: "private-participant", email: "private@example.test" })) : [],
        waitlistedParticipants: booked ? [{ name: "private-user" }] : [],
        currentUserBookingStatus: booked ? "waitlisted" : null,
      })] });
    },
  });
  await client.bootstrapSession();
  await runBookrOperation({ client, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato", now: () => clock, sleep: async (ms) => { clock += ms; }, onTrace });
  await recorder.finalize({ operations: [{ operation: "enroll", outcome: "success" }] });
  const run = await readRun(kv, recorder.id);
  const sent = run.trace.find((event) => event.code === "bookr_request_started" && event.data.method === "POST");
  const received = run.trace.find((event) => event.code === "bookr_response_received" && event.data.requestId === sent.data.requestId);
  assert.equal(sent.data.openingOffsetMs, 0);
  assert.equal(received.data.durationMs, 900);
  assert.equal(received.data.httpStatus, 200);
  const verified = run.trace.find((event) => event.code === "mutation_verified");
  assert.equal(verified.data.capacity, 14);
  assert.equal(verified.data.registeredCount, 14);
  assert.equal(verified.data.waitlistCount, 1);
  assert.equal(verified.data.userIsWaitlisted, true);
  assert.equal(reads, 2); // Initial snapshot plus authoritative verification.
  assert.doesNotMatch(JSON.stringify(run), /private-participant|private-user|private-response|private@example|access-token|refresh-token|11111111-1111|\?date=/);
});

test("Bookr never submits past its timeout or through known booking restrictions", async () => {
  const clock = Date.parse("2026-09-01T17:29:59Z");
  for (const overrides of [
    {}, { packLimitReached: true }, { registrationDeadlineReached: true },
    { registeredParticipants: 14, waitlistedParticipants: 4 },
  ]) {
    let attempts = 0;
    await assert.rejects(runBookrOperation({
      client: {
        listClasses: async () => [normalizeBookrSession(apiSession({
          canBook: false, bookingWindowOpensAt: "2026-09-01T17:30:01Z", ...overrides,
        }), { now: () => clock })],
        enroll: async () => { attempts += 1; },
      },
      classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato",
      now: () => clock, timeoutSeconds: 1,
      sleep: async () => { assert.fail("must not wait beyond the timeout"); },
    }));
    assert.equal(attempts, 0);
  }
});

test("Bookr retries only explicit opening rejections and never replays ambiguous mutations", async () => {
  for (const reason of ["booking_window_not_open", "booking_restricted", "ambiguous"]) {
    let clock = Date.parse("2026-09-01T17:30:00Z");
    const selected = normalizeBookrSession(apiSession({
      canBook: false, bookingWindowOpensAt: new Date(clock).toISOString(),
    }), { now: () => clock });
    let attempts = 0;
    let reads = 0;
    const waits = [];
    const error = reason === "ambiguous" ? new BookrMutationVerificationError() : new BookrBookingError(reason);
    const operation = runBookrOperation({
      client: {
        listClasses: async () => { reads += 1; return [selected]; },
        enroll: async () => {
          attempts += 1;
          if (attempts === 1) throw error;
          return { userIsWaitlisted: false };
        },
      },
      classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato",
      maxPolls: 1,
      now: () => clock,
      sleep: async (ms) => { waits.push(ms); clock += ms; },
    });
    if (reason === "booking_window_not_open") {
      assert.equal((await operation).status, "success");
      assert.equal(attempts, 2);
      assert.equal(reads, 1);
      assert.deepEqual(waits, [500]);
    } else {
      await assert.rejects(operation, (caught) => caught === error);
      assert.equal(attempts, 1);
      assert.deepEqual(waits, []);
    }
  }
});

test("Bookr opening retries stop at the operation timeout or the bounded opening grace", async () => {
  for (const timeoutSeconds of [1.25, 900]) {
    let clock = Date.parse("2026-09-01T17:30:00Z");
    const startedAt = clock;
    const selected = normalizeBookrSession(apiSession({
      canBook: false, bookingWindowOpensAt: new Date(clock).toISOString(),
    }), { now: () => clock });
    const waits = [];
    let attempts = 0;
    await assert.rejects(runBookrOperation({
      client: {
        listClasses: async () => [selected],
        enroll: async () => {
          attempts += 1;
          throw new BookrBookingError("booking_window_not_open");
        },
      },
      classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato",
      timeoutSeconds, maxPolls: 1, now: () => clock,
      sleep: async (ms) => { waits.push(ms); clock += ms; },
    }), timeoutSeconds === 900 ? /remained closed/ : /Timed out/);
    assert.equal(clock - startedAt, Math.min(timeoutSeconds * 1000, 30_000));
    assert.equal(attempts, timeoutSeconds === 900 ? 60 : 3);
    assert.ok(waits.every((ms) => ms <= 500));
  }
});

test("Bookr client does not read back an explicit not-open rejection", async () => {
  const calls = [];
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/dashboard")) return dashboardResponse();
      return jsonResponse({ error: "booking_window_not_open" }, { status: 400 });
    },
  });
  await client.bootstrapSession();
  await assert.rejects(client.enroll(normalizeBookrSession(apiSession())),
    (error) => error instanceof BookrBookingError && error.reason === "booking_window_not_open");
  assert.deepEqual(calls, ["/dashboard", "/api/dashboard/athlete-class-bookings"]);
});

test("Bookr fails closed on ambiguous class matches across boxes", async () => {
  const sessions = [
    normalizeBookrSession(apiSession()),
    normalizeBookrSession(apiSession({
      id: "33333333-3333-4333-8333-333333333333",
      boxName: "Saldanha",
    })),
  ];
  await assert.rejects(
    () => runBookrOperation({
      client: { listClasses: async () => sessions },
      classDate: "2026-09-05",
      classTime: "07:30",
      classType: "WOD Rato",
    }),
    /ambiguous matching classes/,
  );
});

test("Bookr matching accepts legacy class rules with an exact box suffix", async () => {
  for (const title of ["WOD", "Open Box"]) {
    const session = normalizeBookrSession(apiSession({ title, boxName: "Rato" }));
    const client = { listClasses: async () => [session], enroll: async () => {} };
    const result = await runBookrOperation({
      client,
      classDate: "2026-09-05",
      classTime: "07:30",
      classType: `${title} Rato`,
    });
    assert.deepEqual(result, { operation: "enroll", status: "success", classType: title });
  }
});

test("Bookr ordered fallbacks do not let an ambiguous later backup mask a unique primary", async () => {
  const primary = normalizeBookrSession(apiSession({ title: "WOD", boxName: "Rato" }));
  const backupA = normalizeBookrSession(apiSession({
    id: "33333333-3333-4333-8333-333333333333",
    title: "Weekend WOD",
    boxName: "Rato",
  }));
  const backupB = normalizeBookrSession(apiSession({
    id: "44444444-4444-4444-8444-444444444444",
    title: "Weekend WOD",
    boxName: "Rato",
  }));
  const enrolled = [];
  const result = await runBookrOperation({
    client: {
      listClasses: async () => [primary, backupA, backupB],
      enroll: async (session) => enrolled.push(session.id),
    },
    classDate: "2026-09-05",
    classTime: "07:30",
    classType: "WOD Rato, Weekend WOD Rato",
  });

  assert.deepEqual(result, { operation: "enroll", status: "success", classType: "WOD" });
  assert.deepEqual(enrolled, [primary.id]);

  const bookedPrimary = normalizeBookrSession(apiSession({
    title: "WOD",
    boxName: "Rato",
    currentUserBookingStatus: "booked",
    canBook: false,
    canCancel: true,
  }));
  const cancelled = [];
  const cancellation = await runBookrOperation({
    client: {
      listClasses: async () => [bookedPrimary, backupA, backupB],
      unenroll: async (session) => cancelled.push(session.id),
    },
    operation: "unenroll",
    classDate: "2026-09-05",
    classTime: "07:30",
    classType: "WOD Rato, Weekend WOD Rato",
  });
  assert.deepEqual(cancellation, { operation: "unenroll", status: "success", classType: "WOD" });
  assert.deepEqual(cancelled, [bookedPrimary.id]);
});

test("Bookr matching does not strip a partial or unrelated box suffix", async () => {
  const session = normalizeBookrSession(apiSession({ title: "WOD", boxName: "Rato" }));
  const client = { listClasses: async () => [session] };
  await assert.rejects(
    () => runBookrOperation({ client, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Raton" }),
    /Unable to find class/,
  );
  await assert.rejects(
    () => runBookrOperation({ client, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Lisbon" }),
    /Unable to find class/,
  );
});

test("Bookr matching fails closed when an exact box suffix matches multiple sessions", async () => {
  const first = normalizeBookrSession(apiSession({ id: sessionId, title: "WOD", boxName: "Rato" }));
  const second = normalizeBookrSession(apiSession({ id: "33333333-3333-4333-8333-333333333333", title: "WOD", boxName: "Rato" }));
  const client = { listClasses: async () => [first, second] };
  await assert.rejects(
    () => runBookrOperation({ client, classDate: "2026-09-05", classTime: "07:30", classType: "WOD Rato" }),
    /ambiguous matching classes/,
  );
});

test("Bookr unenrollment searches fallback class names for an enrolled candidate", async () => {
  const primary = normalizeBookrSession(apiSession({ title: "WOD", boxName: "Rato" }));
  const fallback = normalizeBookrSession(apiSession({
    id: "33333333-3333-4333-8333-333333333333",
    title: "Weekend WOD",
    boxName: "Rato",
    currentUserBookingStatus: "booked",
    canCancel: true,
  }));
  const unenrolled = [];
  const client = {
    listClasses: async () => [primary, fallback],
    unenroll: async (session) => unenrolled.push(session.id),
    enroll: async (session) => unenrolled.push(`enroll:${session.id}`),
  };

  const result = await runBookrOperation({
    client,
    operation: "unenroll",
    classDate: "2026-09-05",
    classTime: "07:30",
    classType: "WOD Rato, Weekend WOD Rato",
  });
  assert.deepEqual(result, { operation: "unenroll", status: "success", classType: "Weekend WOD" });
  assert.deepEqual(unenrolled, [fallback.id]);

  const enrollCalls = [];
  const enrollResult = await runBookrOperation({
    client: {
      ...client,
      enroll: async (session) => enrollCalls.push(session.id),
    },
    operation: "enroll",
    classDate: "2026-09-05",
    classTime: "07:30",
    classType: "WOD Rato, Weekend WOD Rato",
  });
  assert.deepEqual(enrollResult, { operation: "enroll", status: "success", classType: "WOD" });
  assert.deepEqual(enrollCalls, [primary.id]);
});

test("Bookr listClasses uses the configured timezone when a session omits timeZone", async () => {
  const session = apiSession({ timeZone: undefined });
  const client = createBookrClient({
    authCookie: authCookie(),
    timezone: "America/New_York",
    fetchImpl: async (url) => url.endsWith("/dashboard")
      ? dashboardResponse()
      : jsonResponse({ selectedDaySessions: [session] }),
  });
  await client.bootstrapSession();
  const [parsed] = await client.listClasses("2026-09-05");
  assert.equal(parsed.date, "2026-09-05");
  assert.equal(parsed.start, "02:30");
});

test("Bookr session timeZone overrides the configured fallback timezone", () => {
  const parsed = normalizeBookrSession(apiSession({ timeZone: "Europe/Lisbon" }), { timezone: "America/New_York" });
  assert.equal(parsed.start, "07:30");
});

test("Bookr reuses bounded timezone formatters across repeated session normalization", () => {
  const original = Intl.DateTimeFormat;
  const zones = Intl.supportedValuesOf("timeZone").slice(0, 17);
  const constructed = [];
  Intl.DateTimeFormat = function (locale, options) {
    constructed.push(options.timeZone);
    return new original(locale, options);
  };
  try {
    const session = apiSession({ timeZone: zones[0] });
    const first = normalizeBookrSession(session);
    assert.deepEqual(normalizeBookrSession(session), first);
    assert.deepEqual(constructed, [zones[0]]);
    for (const timeZone of zones.slice(1)) normalizeBookrSession(apiSession({ timeZone }));
    assert.deepEqual(normalizeBookrSession(session), first);
    assert.equal(constructed.filter((zone) => zone === zones[0]).length, 2);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.throws(() => normalizeBookrSession(apiSession({ timeZone: "invalid/timezone" })), /invalid class timezone/);
    }
    assert.equal(constructed.filter((zone) => zone === "invalid/timezone").length, 2);
  } finally {
    Intl.DateTimeFormat = original;
  }
});

test("Bookr cached timezone formatters preserve daylight saving transitions", () => {
  const normalizeAt = (startsAt, endsAt) => normalizeBookrSession(apiSession({ startsAt, endsAt }));
  const spring = normalizeAt("2026-03-29T00:30:00.000Z", "2026-03-29T01:30:00.000Z");
  assert.equal(spring.start, "00:30");
  assert.equal(spring.end, "02:30");
  const autumn = normalizeAt("2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z");
  assert.equal(autumn.start, "01:30");
  assert.equal(autumn.end, "01:30");
});

test("Bookr reuses an encrypted subscription through token refresh but checks status live", async () => {
  const kv = memoryKv();
  const bootstrap = authCookie(1);
  await saveBookrSession(kv, bootstrap, bootstrap, subscriptionId);
  assert.ok(!JSON.stringify([...kv.values.values()]).includes(subscriptionId));
  const options = {
    authCookie: bootstrap, kv, now: () => 10_000,
    fetchImpl: async (url) => {
      assert.ok(url.includes("/auth/v1/token"));
      return jsonResponse({ access_token: "new", refresh_token: "rotated", expires_at: 2_100_000_000 });
    },
  };
  assert.equal((await createBookrClient(options).bootstrapSession()).subscriptionId, subscriptionId);
  const stored = await loadBookrSession(kv, bootstrap);
  assert.equal(stored.subscriptionId, subscriptionId);
  assert.notEqual(stored.cookieHeader, bootstrap);
  const probe = createBookrClient({ ...options, persistSession: false, fetchImpl: async () => dashboardResponse("initialSubscription:null") });
  assert.equal((await probe.bootstrapSession()).subscriptionId, null);
  assert.deepEqual(await loadBookrSession(kv, bootstrap), stored);
});

test("Bookr skips dashboard on cancellation even without a cached subscription", async () => {
  const client = createBookrClient({ authCookie: authCookie(), fetchImpl: async () => assert.fail("unexpected fetch") });
  await client.bootstrapSession({ needsSubscription: false });
});

for (const scenario of ["changed", "unchanged", "already booked", "read failed"]) {
  test("Bookr handles rejected cached subscription: " + scenario, async () => {
    const kv = memoryKv();
    const cookie = authCookie();
    const replacement = "33333333-3333-4333-8333-333333333333";
    await saveBookrSession(kv, cookie, cookie, subscriptionId);
    const posts = [];
    const client = createBookrClient({
      authCookie: cookie, kv,
      fetchImpl: async (url, options) => {
        if (options.method === "POST") {
          posts.push(JSON.parse(options.body).subscriptionId);
          if (posts.length === 1) return jsonResponse({ error: "subscription_not_valid_for_session" }, { status: 400 });
          return jsonResponse({ status: "booked" });
        }
        if (url.endsWith("/dashboard")) {
          const id = scenario === "changed" ? replacement : subscriptionId;
          return dashboardResponse('initialSubscription:{"id":"' + id + '"}');
        }
        if (scenario === "read failed") throw new Error("calendar unavailable");
        const booked = scenario === "already booked" || posts.length === 2;
        return jsonResponse({ selectedDaySessions: [apiSession({ currentUserBookingStatus: booked ? "booked" : null })] });
      },
    });
    await client.bootstrapSession();
    const booking = client.enroll({ id: sessionId, date: "2026-09-05", start: "06:30" });
    if (scenario === "unchanged") await assert.rejects(booking, BookrSubscriptionError);
    else if (scenario === "read failed") await assert.rejects(booking, /calendar unavailable/);
    else assert.equal((await booking).userIsEnrolled, true);
    assert.deepEqual(posts, scenario === "changed" ? [subscriptionId, replacement] : [subscriptionId]);
    assert.equal((await loadBookrSession(kv, cookie)).subscriptionId, scenario === "changed" ? replacement : null);
  });
}

test("Bookr persists bootstrap once and reuses durable credentials across polls and clients", async () => {
  const kv = memoryKv();
  const put = kv.put;
  let writes = 0;
  kv.put = async (...args) => { writes += 1; return put(...args); };
  const options = {
    authCookie: authCookie(), kv,
    fetchImpl: async (url) => url.endsWith("/dashboard")
      ? dashboardResponse()
      : jsonResponse({ selectedDaySessions: [apiSession()] }),
  };
  const client = createBookrClient(options);
  await client.bootstrapSession();
  assert.equal(writes, 1);
  await client.listClasses("2026-09-05");
  await client.listClasses("2026-09-05");
  await client.bootstrapSession();
  const next = createBookrClient({ ...options, fetchImpl: async () => assert.fail("unexpected dashboard request") });
  assert.equal((await next.bootstrapSession()).subscriptionId, subscriptionId);
  assert.equal(writes, 1);
});

test("Bookr persists each accepted rotation once before returning", async () => {
  const kv = memoryKv();
  const put = kv.put;
  let writes = 0;
  kv.put = async (...args) => { writes += 1; return put(...args); };
  const bootstrap = authCookie();
  const dashboardCookie = authCookie(2_100_000_000);
  const calendarCookie = authCookie(2_200_000_000);
  const client = createBookrClient({
    authCookie: bootstrap, kv,
    fetchImpl: async (url) => url.endsWith("/dashboard")
      ? dashboardResponse(undefined, { headers: { "set-cookie": `${dashboardCookie}; Path=/; Secure` } })
      : jsonResponse({ selectedDaySessions: [apiSession()] }, { headers: { "set-cookie": `${calendarCookie}; Path=/; Secure` } }),
  });
  await client.bootstrapSession();
  assert.equal(writes, 2);
  assert.deepEqual(await loadBookrSession(kv, bootstrap), { cookieHeader: dashboardCookie, subscriptionId });
  await client.listClasses("2026-09-05");
  assert.equal(writes, 3);
  assert.deepEqual(await loadBookrSession(kv, bootstrap), { cookieHeader: calendarCookie, subscriptionId });
  await client.listClasses("2026-09-05");
  assert.equal(writes, 3);
});

test("Bookr retries initial persistence after a failed write", async () => {
  const kv = memoryKv();
  const put = kv.put;
  let writes = 0;
  kv.put = async (...args) => {
    writes += 1;
    if (writes === 1) throw new Error("KV unavailable");
    return put(...args);
  };
  const bootstrap = authCookie();
  const client = createBookrClient({ authCookie: bootstrap, kv, fetchImpl: async () => dashboardResponse() });
  await assert.rejects(() => client.bootstrapSession(), /KV unavailable/);
  await client.bootstrapSession();
  assert.equal(writes, 2);
  assert.equal((await loadBookrSession(kv, bootstrap)).cookieHeader, bootstrap);
});

test("Bookr verifies an ambiguous booking result without replaying the mutation", async () => {
  let state = apiSession();
  let mutationCount = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) {
        return dashboardResponse();
      }
      if (url.includes("athlete-calendar/day")) {
        return jsonResponse({ selectedDaySessions: [state] });
      }
      if (options.method === "POST") {
        mutationCount += 1;
        state = apiSession({ currentUserBookingStatus: "booked", canBook: false, canCancel: true });
        throw new TypeError("connection closed after the server accepted the booking");
      }
      throw new Error("unexpected request");
    },
  });
  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  const verified = await client.enroll(selected);
  assert.equal(verified.userIsEnrolled, true);
  assert.equal(mutationCount, 1);
});

test("Bookr reports a successful mutation whose read-back still has the old state", async () => {
  let dayReads = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        return jsonResponse({ selectedDaySessions: [apiSession()] });
      }
      assert.equal(options.method, "POST");
      return jsonResponse({ status: "booked" });
    },
  });

  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.enroll(selected),
    (error) => error instanceof BookrMutationVerificationError,
  );
  assert.equal(dayReads, 2);
});

test("Bookr reports an accepted mutation as unverified when read-back fails", async () => {
  let dayReads = 0;
  let mutationCount = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        if (dayReads === 1) return jsonResponse({ selectedDaySessions: [apiSession()] });
        throw new TypeError("read-back connection failed");
      }
      assert.equal(options.method, "POST");
      mutationCount += 1;
      return jsonResponse({ status: "booked" });
    },
  });

  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.enroll(selected),
    (error) => error instanceof BookrMutationVerificationError,
  );
  assert.equal(dayReads, 2);
  assert.equal(mutationCount, 1);
});

test("Bookr treats a failed KV write after a 2xx mutation as unverified", async () => {
  let puts = 0;
  let dayReads = 0;
  let mutationCount = 0;
  const rotated = encodeBookrSession({
    access_token: "persist-failed-access",
    refresh_token: "persist-failed-refresh",
    expires_at: 2_100_000_000,
  });
  const kv = {
    get: async () => null,
    put: async () => {
      puts += 1;
      if (puts === 2) throw new Error("KV persistence failed");
    },
  };
  const client = createBookrClient({
    authCookie: authCookie(),
    kv,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        return jsonResponse({ selectedDaySessions: [apiSession()] });
      }
      assert.equal(options.method, "POST");
      mutationCount += 1;
      return jsonResponse({ status: "booked" }, {
        headers: { "set-cookie": `${rotated}; Path=/; Secure` },
      });
    },
  });

  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.enroll(selected),
    (error) => error instanceof BookrMutationVerificationError,
  );
  assert.equal(dayReads, 2);
  assert.equal(mutationCount, 1);
  assert.equal(puts, 2);
});

test("Bookr does not report success when a 2xx mutation KV write fails despite enrolled read-back", async () => {
  let puts = 0;
  let dayReads = 0;
  let mutationCount = 0;
  const rotated = encodeBookrSession({
    access_token: "durability-access",
    refresh_token: "durability-refresh",
    expires_at: 2_100_000_000,
  });
  const kv = {
    get: async () => null,
    put: async () => {
      puts += 1;
      if (puts === 2) throw new Error("KV persistence failed");
    },
  };
  const client = createBookrClient({
    authCookie: authCookie(),
    kv,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        return jsonResponse({ selectedDaySessions: [apiSession({
          currentUserBookingStatus: dayReads === 1 ? null : "booked",
          canBook: dayReads === 1,
          canCancel: dayReads > 1,
        })] });
      }
      assert.equal(options.method, "POST");
      mutationCount += 1;
      return jsonResponse({ status: "booked" }, {
        headers: { "set-cookie": `${rotated}; Path=/; Secure` },
      });
    },
  });

  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.enroll(selected),
    (error) => error instanceof BookrMutationVerificationError
      && errorPayload(error, { platform: "bookr" }).errorCode === "mutation_not_verified",
  );
  assert.equal(dayReads, 2);
  assert.equal(mutationCount, 1);
  assert.equal(puts, 2);
});

test("Bookr treats ambiguous mutation outcomes as unverified when read-back cannot prove success", async () => {
  const cases = [
    {
      name: "network mutation and network read-back failure",
      mutation: () => { throw new TypeError("mutation transport failed"); },
      verification: () => { throw new TypeError("read-back transport failed"); },
    },
    {
      name: "network mutation and auth read-back failure",
      mutation: () => { throw new TypeError("mutation transport failed"); },
      verification: () => new Response("unauthorized", { status: 401 }),
    },
    {
      name: "network mutation and schema read-back failure",
      mutation: () => { throw new TypeError("mutation transport failed"); },
      verification: () => jsonResponse({ selectedDaySessions: null }),
    },
    {
      name: "malformed successful mutation and network read-back failure",
      mutation: () => new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
      verification: () => { throw new TypeError("read-back transport failed"); },
    },
  ];

  for (const scenario of cases) {
    let dayReads = 0;
    let mutationCount = 0;
    const client = createBookrClient({
      authCookie: authCookie(),
      fetchImpl: async (url, options) => {
        if (url.endsWith("/dashboard")) return dashboardResponse();
        if (url.includes("athlete-calendar/day")) {
          dayReads += 1;
          if (dayReads === 1) return jsonResponse({ selectedDaySessions: [apiSession()] });
          return scenario.verification();
        }
        assert.equal(options.method, "POST", scenario.name);
        mutationCount += 1;
        return scenario.mutation();
      },
    });

    await client.bootstrapSession();
    const selected = (await client.listClasses("2026-09-05"))[0];
    await assert.rejects(
      () => client.enroll(selected),
      (error) => error instanceof BookrMutationVerificationError
        && errorPayload(error, { platform: "bookr" }).errorCode === "mutation_not_verified",
      scenario.name,
    );
    assert.equal(dayReads, 2, scenario.name);
    assert.equal(mutationCount, 1, scenario.name);
  }
});

test("Bookr reports an ambiguous mutation as unverified when read-back shows the old state", async () => {
  let dayReads = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        return jsonResponse({ selectedDaySessions: [apiSession()] });
      }
      throw new TypeError("connection closed after the server accepted the booking");
    },
  });

  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.enroll(selected),
    (error) => error instanceof BookrMutationVerificationError,
  );
  assert.equal(dayReads, 2);
});

test("Bookr client refreshes expiring sessions without exposing tokens to traces", async () => {
  const traces = [];
  const refreshOptions = [];
  const client = createBookrClient({
    authCookie: authCookie(1), timezone: "Europe/Lisbon", kv: memoryKv(), now: () => 10_000,
    supabasePublishableKey: "public-key", onTrace: async (event) => traces.push(event),
    fetchImpl: async (url, options) => {
      if (url.startsWith("https://jphimrpybgssduyuziaw.supabase.co/")) {
        refreshOptions.push(options);
        return jsonResponse({ access_token: "new-access", refresh_token: "new-refresh", expires_at: 2_000_000_000 });
      }
      if (url === "https://bookr.fit/dashboard") return dashboardResponse();
      throw new Error("unexpected request");
    },
  });
  await client.bootstrapSession();
  assert.equal(refreshOptions.length, 1);
  assert.equal(refreshOptions[0].redirect, "manual");
  assert.equal(refreshOptions[0].cache, "no-store");
  assert.equal(refreshOptions[0].headers["Cache-Control"], "no-store");
  assert.doesNotMatch(JSON.stringify(traces), /new-access|new-refresh|access-token|refresh-token/);
});

test("Bookr transient refresh failures preserve status without replacing the saved cookie", async () => {
  for (const status of [429, 500, 503]) {
    const kv = memoryKv();
    const original = authCookie(1);
    let refreshCalls = 0;
    const waits = [];
    const client = createBookrClient({
      authCookie: original,
      kv,
      now: () => 10_000,
      supabasePublishableKey: "public-key",
      refreshSleep: async (milliseconds) => waits.push(milliseconds),
      fetchImpl: async () => {
        refreshCalls += 1;
        return new Response('{"error":"private-body","token":"secret-token"}', { status });
      },
    });

    await assert.rejects(
      () => client.bootstrapSession(),
      (error) => error instanceof BookrRefreshError
        && !(error instanceof BookrLoginError)
        && error.status === status,
    );
    assert.equal(refreshCalls, 3);
    assert.deepEqual(waits, [250, 500]);
    assert.equal(kv.values.size, 0);

    const payload = errorPayload(new BookrRefreshError(status), { platform: "bookr" });
    assert.equal(payload.errorCode, "session_refresh_failed");
    assert.match(payload.userNextSteps.join(" "), /Retry/);
    assert.doesNotMatch(JSON.stringify(payload), /private-body|secret-token|https?:\/\//);
    assert.equal(safeErrorMessage(new BookrRefreshError(status), { platform: "bookr" }),
      `Bookr.fit error (session_refresh_failed HTTP ${status})`);
  }
});

test("Bookr auth refresh rejection remains a login error", async () => {
  for (const status of [400, 401, 403]) {
    let refreshCalls = 0;
    const client = createBookrClient({
      authCookie: authCookie(1),
      now: () => 10_000,
      supabasePublishableKey: "public-key",
      fetchImpl: async () => {
        refreshCalls += 1;
        return new Response("unauthorized", { status });
      },
    });

    await assert.rejects(
      () => client.bootstrapSession(),
      (error) => error instanceof BookrLoginError
        && !(error instanceof BookrRefreshError)
        && error.status === status,
    );
    assert.equal(refreshCalls, 1);
  }
});

test("Bookr rejects Supabase redirects without following or persisting them", async () => {
  const calls = [];
  const kv = memoryKv();
  const client = createBookrClient({
    authCookie: authCookie(1),
    kv,
    now: () => 10_000,
    supabasePublishableKey: "public-key",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (!url.startsWith("https://jphimrpybgssduyuziaw.supabase.co/")) {
        throw new Error(`unexpected redirected target ${url}`);
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://evil.example.test/collect",
          "set-cookie": "sb-jphimrpybgssduyuziaw-auth-token=attacker; Path=/",
        },
      });
    },
  });

  await assert.rejects(
    () => client.bootstrapSession(),
    (error) => error instanceof BookrRefreshError && error.status === 302,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(kv.values.size, 0);
});

test("Bookr network refresh failures are provider-safe and non-login errors", async () => {
  let refreshCalls = 0;
  const client = createBookrClient({
    authCookie: authCookie(1),
    now: () => 10_000,
    supabasePublishableKey: "public-key",
    refreshSleep: async () => {},
    fetchImpl: async () => {
      refreshCalls += 1;
      throw new Error("network failed at https://supabase.invalid/private?token=secret-token");
    },
  });

  await assert.rejects(
    () => client.bootstrapSession(),
    (error) => error instanceof BookrRefreshError
      && !(error instanceof BookrLoginError)
      && error.status === null
      && !error.message.includes("secret-token")
      && !error.message.includes("https://"),
  );
  assert.equal(refreshCalls, 3);
});

test("Bookr retries a pre-response refresh failure and persists the successful rotation", async () => {
  const kv = memoryKv();
  const put = kv.put;
  let writes = 0;
  kv.put = async (...args) => { writes += 1; return put(...args); };
  const original = authCookie(1);
  const rotated = encodeBookrSession({
    access_token: "recovered-access",
    refresh_token: "recovered-refresh",
    expires_at: 2_100_000_000,
  });
  let refreshCalls = 0;
  const waits = [];
  const client = createBookrClient({
    authCookie: original,
    kv,
    now: () => 10_000,
    supabasePublishableKey: "public-key",
    refreshSleep: async (milliseconds) => waits.push(milliseconds),
    fetchImpl: async (url) => {
      if (url.startsWith("https://jphimrpybgssduyuziaw.supabase.co/")) {
        refreshCalls += 1;
        if (refreshCalls === 1) throw new TypeError("connection closed before refresh response");
        return jsonResponse({ access_token: "recovered-access", refresh_token: "recovered-refresh", expires_at: 2_100_000_000 });
      }
      assert.equal(url, "https://bookr.fit/dashboard");
      return dashboardResponse();
    },
  });

  await client.bootstrapSession();
  assert.equal(refreshCalls, 2);
  assert.deepEqual(waits, [250]);
  assert.equal(writes, 2);
  assert.deepEqual(await loadBookrSession(kv, original), { cookieHeader: rotated, subscriptionId });
});

test("Bookr retries transient refresh statuses but never retries auth rejections", async () => {
  const waits = [];
  let refreshCalls = 0;
  const client = createBookrClient({
    authCookie: authCookie(1),
    now: () => 10_000,
    supabasePublishableKey: "public-key",
    refreshSleep: async (milliseconds) => waits.push(milliseconds),
    fetchImpl: async (url) => {
      if (url.startsWith("https://jphimrpybgssduyuziaw.supabase.co/")) {
        refreshCalls += 1;
        if (refreshCalls === 1) return new Response("temporarily unavailable", { status: 503 });
        return jsonResponse({ access_token: "status-recovered-access", refresh_token: "status-recovered-refresh", expires_at: 2_100_000_000 });
      }
      assert.equal(url, "https://bookr.fit/dashboard");
      return dashboardResponse();
    },
  });

  await client.bootstrapSession();
  assert.equal(refreshCalls, 2);
  assert.deepEqual(waits, [250]);
});

test("Bookr persists a complete refreshed auth cookie returned by the dashboard", async () => {
  const kv = memoryKv();
  const bootstrap = authCookie();
  const refreshed = authCookie(2_100_000_000);
  const client = createBookrClient({
    authCookie: bootstrap,
    kv,
    fetchImpl: async (url) => {
      assert.equal(url, "https://bookr.fit/dashboard");
      return dashboardResponse(undefined, {
        headers: { "set-cookie": `${refreshed}; Path=/; Secure; SameSite=Lax` },
      });
    },
  });

  await client.bootstrapSession();
  assert.equal((await loadBookrSession(kv, bootstrap)).cookieHeader, refreshed);
});

test("Bookr persists an accepted auth-cookie rotation from a calendar response", async () => {
  const kv = memoryKv();
  const bootstrap = authCookie();
  const rotated = encodeBookrSession({
    access_token: "rotated-access",
    refresh_token: "rotated-refresh",
    expires_at: 2_100_000_000,
  });
  const client = createBookrClient({
    authCookie: bootstrap,
    kv,
    fetchImpl: async (url) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        return jsonResponse({ selectedDaySessions: [apiSession()] }, {
          headers: { "set-cookie": `${rotated}; Path=/; Secure; SameSite=Lax` },
        });
      }
      throw new Error("unexpected request");
    },
  });

  await client.bootstrapSession();
  await client.listClasses("2026-09-05");
  assert.equal((await loadBookrSession(kv, bootstrap)).cookieHeader, rotated);
});

test("Bookr keeps the last known-good cookie after a rejected response", async () => {
  const bootstrap = authCookie();
  const rotated = encodeBookrSession({
    access_token: "rejected-access",
    refresh_token: "rejected-refresh",
    expires_at: 2_100_000_000,
  });
  const seenCookies = [];
  let calendarRequests = 0;
  const client = createBookrClient({
    authCookie: bootstrap,
    fetchImpl: async (url, options) => {
      seenCookies.push(options.headers.Cookie);
      if (url.endsWith("/dashboard")) return dashboardResponse();
      calendarRequests += 1;
      if (calendarRequests === 1) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "set-cookie": `${rotated}; Path=/; Secure; SameSite=Lax` },
        });
      }
      return jsonResponse({ selectedDaySessions: [apiSession()] });
    },
  });

  await client.bootstrapSession();
  await assert.rejects(() => client.listClasses("2026-09-05"), BookrLoginError);
  await client.listClasses("2026-09-05");
  assert.deepEqual(seenCookies, [bootstrap, bootstrap, bootstrap]);
});

test("Bookr status-style client never rotates an expiring session or writes KV", async () => {
  const kv = memoryKv();
  let requestCount = 0;
  const client = createBookrClient({
    authCookie: authCookie(1),
    kv,
    now: () => 10_000,
    persistSession: false,
    fetchImpl: async () => {
      requestCount += 1;
      throw new Error("unexpected request");
    },
  });

  await assert.rejects(() => client.bootstrapSession(), BookrSessionRefreshRequiredError);
  assert.equal(requestCount, 0);
  assert.equal(kv.values.size, 0);
});

test("Bookr accepts dashboard HTML up to 2 MiB and traces only the byte count", async () => {
  const events = [];
  const now = () => Date.parse("2026-09-05T06:00:00Z");
  const dashboard = `Café initialSubscription:{"id":"${subscriptionId}"}`;
  const limit = 2 * 1024 * 1024;
  const body = " ".repeat(limit - Buffer.byteLength(dashboard)) + dashboard;
  const client = createBookrClient({
    now,
    authCookie: authCookie(),
    fetchImpl: async () => dashboardResponse(body, { headers: { "content-length": String(limit) } }),
    onTrace: (event) => events.push(event),
  });
  assert.equal((await client.bootstrapSession()).subscriptionId, subscriptionId);
  assert.deepEqual(events.find((event) => event.code === "bookr_dashboard_read").data, { responseBytes: limit });

  const oversized = createBookrClient({
    now,
    authCookie: authCookie(),
    fetchImpl: async () => dashboardResponse(body + " "),
  });
  await assert.rejects(() => oversized.bootstrapSession(), /size limit/);
});

test("Bookr bounds chunked response reads and cancels an oversized body", async () => {
  let pulls = 0;
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new TextEncoder().encode(pulls === 1 ? "a".repeat(400_000) : "b".repeat(200_000)));
    },
    cancel() { canceled = true; },
  });
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url) => url.endsWith("/dashboard")
      ? dashboardResponse()
      : new Response(body, { headers: { "content-type": "application/json" } }),
  });

  await client.bootstrapSession();
  await assert.rejects(() => client.listClasses("2026-09-05"), (error) => error?.name === "UnparseableError");
  assert.equal(canceled, true);
  assert.ok(pulls >= 2);
});

test("Bookr parses a normal chunked response without Content-Length", async () => {
  const json = '{"selectedDaySessions":[]}';
  const chunks = [
    new TextEncoder().encode(json.slice(0, 9)),
    new TextEncoder().encode(json.slice(9)),
  ];
  const body = new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url) => url.endsWith("/dashboard")
      ? dashboardResponse()
      : new Response(body, { headers: { "content-type": "application/json" } }),
  });

  await client.bootstrapSession();
  assert.deepEqual(await client.listClasses("2026-09-05"), []);
});

test("Bookr rejects oversized or unauthenticated API responses without retaining bodies", async () => {
  const dashboard = `initialSubscription:{"id":"${subscriptionId}"}`;
  const oversized = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url) => url.endsWith("/dashboard")
      ? dashboardResponse(dashboard)
      : jsonResponse({}, { headers: { "content-length": String(512 * 1024 + 1) } }),
  });
  await oversized.bootstrapSession();
  await assert.rejects(() => oversized.listClasses("2026-09-05"), /size limit/);

  const rejected = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async () => new Response("unauthorized", { status: 401 }),
  });
  await assert.rejects(() => rejected.bootstrapSession(), BookrLoginError);

  const invalidDate = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async () => {
      throw new Error("fetch must not be called for an invalid class date");
    },
  });
  await assert.rejects(() => invalidDate.listClasses("2026-02-30"), /YYYY-MM-DD/);

  for (const response of [
    new Response("<html>not json</html>", { headers: { "content-type": "text/html" } }),
    jsonResponse({ selectedDaySessions: "not-an-array" }),
  ]) {
    const malformed = createBookrClient({
      authCookie: authCookie(),
      fetchImpl: async (url) => url.endsWith("/dashboard")
        ? dashboardResponse(dashboard)
        : response.clone(),
    });
    await malformed.bootstrapSession();
    await assert.rejects(() => malformed.listClasses("2026-09-05"), /unexpected response type|invalid class calendar/);
  }
});

test("Bookr maps booking restrictions and prevents cancellation after the window closes", async () => {
  let enrollCalls = 0;
  const deadlineReached = normalizeBookrSession(apiSession({
    canBook: true,
    registrationDeadlineReached: true,
  }));
  await assert.rejects(
    () => runBookrOperation({
      client: {
        listClasses: async () => [deadlineReached],
        enroll: async () => { enrollCalls += 1; },
      },
      operation: "enroll",
      classDate: "2026-09-05",
      classTime: "07:30",
      classType: "WOD Rato",
    }),
    (error) => error instanceof BookrBookingError && error.reason === "registration_deadline_passed",
  );
  assert.equal(enrollCalls, 0);

  const booked = normalizeBookrSession(apiSession({
    currentUserBookingStatus: "booked",
    canBook: false,
    canCancel: false,
  }));
  await assert.rejects(
    () => runBookrOperation({
      client: { listClasses: async () => [booked] },
      operation: "unenroll",
      classDate: "2026-09-05",
      classTime: "07:30",
      classType: "WOD Rato",
    }),
    (error) => error instanceof BookrBookingError && error.reason === "cancellation_window_closed",
  );

  let dayReads = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        return jsonResponse({ selectedDaySessions: [apiSession({
          currentUserBookingStatus: "booked",
          canBook: false,
          canCancel: true,
        })] });
      }
      if (options.method === "DELETE") {
        return jsonResponse({ error: "cancellation_window_closed" }, { status: 400 });
      }
      throw new Error("unexpected request");
    },
  });
  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.unenroll(selected),
    (error) => error instanceof BookrBookingError && error.reason === "cancellation_window_closed",
  );
  assert.equal(dayReads, 2);
});

test("Bookr recognizes the generic booking_restricted API error", async () => {
  let dayReads = 0;
  const client = createBookrClient({
    authCookie: authCookie(),
    fetchImpl: async (url, options) => {
      if (url.endsWith("/dashboard")) return dashboardResponse();
      if (url.includes("athlete-calendar/day")) {
        dayReads += 1;
        return jsonResponse({ selectedDaySessions: [apiSession()] });
      }
      assert.equal(options.method, "POST");
      return jsonResponse({ error: "booking_restricted" }, { status: 400 });
    },
  });

  await client.bootstrapSession();
  const selected = (await client.listClasses("2026-09-05"))[0];
  await assert.rejects(
    () => client.enroll(selected),
    (error) => error instanceof BookrBookingError && error.reason === "booking_restricted",
  );
  assert.equal(dayReads, 2);
});
