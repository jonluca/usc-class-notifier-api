// One load of your WebReg calendar (myCalendar) per page initialization, shared by the course-page "Overlaps X"
// markers and the week preview, and checked against the term this tab is showing.
//
// Why the term check: WebReg keeps the selected term on the server, per session. If another tab switches to a
// different term, this tab's fetch of /Calendar returns that other term's classes. Using them here would mark the
// wrong overlaps, so a mismatch shows nothing instead (the same rule as CourseBinTermError for Final Exams).
import { getCurrentTerm } from "@/extension/getCurrentTerm";
import { parseScheduleDocument } from "@/extension/scheduleDocument";
import { readWeeklySchedule, type WeeklyMeeting } from "@/extension/weekSchedule";
import { parseSemesterTerm } from "@/utils/semester";

export const CALENDAR_URL = "https://webreg.usc.edu/Calendar";
// Generous on purpose: the old fetch had no limit, and /Calendar can be slow during registration rushes.
// The limit only exists so a hung request can't sit open for the life of the page.
export const CALENDAR_TIMEOUT_MS = 30_000;

export type ScheduleLoad =
  | { status: "ready"; termId: string; meetings: WeeklyMeeting[]; incomplete: boolean }
  /** The calendar came back for a different term than this tab shows (or for none we could read). */
  | { status: "termMismatch"; expectedTermId: string; fetchedTermId: string | undefined }
  | { status: "unavailable"; reason: "unknownTabTerm" | "requestFailed" | "unreadableCalendar" };

export interface ScheduleSourceDeps {
  /** The address this tab is showing; with the term, it decides which page a shared load belongs to. */
  pageHref(): string;
  /** The term this tab is showing, e.g. "20271"; "" when it can't be told. */
  currentTermId(): string;
  /** The /Calendar page's HTML. Rejects on network errors, timeouts, aborts and non-2xx responses. */
  fetchCalendarHtml(signal: AbortSignal): Promise<string>;
  parseHtml(html: string): Document;
}

export function createBrowserScheduleSourceDeps(timeoutMs = CALENDAR_TIMEOUT_MS): ScheduleSourceDeps {
  return {
    pageHref: () => window.location.href,
    currentTermId: getCurrentTerm,
    async fetchCalendarHtml(signal) {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      const timeoutId = setTimeout(abort, timeoutMs);
      try {
        const response = await fetch(CALENDAR_URL, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`WebReg returned ${response.status} for your calendar.`);
        }
        return await response.text();
      } finally {
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", abort);
      }
    },
    parseHtml: (html) => new DOMParser().parseFromString(html, "text/html"),
  };
}

export const browserScheduleSourceDeps = createBrowserScheduleSourceDeps();

/** WebReg can replace the active term label without changing the course-search URL. */
export function subscribeToScheduleTerm(notify: () => void) {
  if (window.location.hostname !== "webreg.usc.edu") {
    return () => {};
  }
  // Watch for a replaced tab as well as a text edit. Ignore changes to the course list and the drawer.
  const label = () => document.getElementById("activeTermTab")?.textContent;
  let previous = label();
  const observer = new MutationObserver(() => {
    const current = label();
    if (current !== previous) {
      previous = current;
      notify();
    }
  });
  observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  return () => observer.disconnect();
}

/** Fetches and checks the calendar once. Never rejects: every failure is a ScheduleLoad status. */
export async function fetchSchedule(
  deps: ScheduleSourceDeps,
  signal: AbortSignal = new AbortController().signal,
): Promise<ScheduleLoad> {
  try {
    return await fetchAndCheck(deps, signal);
  } catch (error) {
    // Nothing above should throw, but callers rely on "never rejects", so keep the promise that way.
    console.error("[USC Schedule Helper] couldn't load your calendar.", error);
    return { status: "unavailable", reason: "requestFailed" };
  }
}

async function fetchAndCheck(deps: ScheduleSourceDeps, signal: AbortSignal): Promise<ScheduleLoad> {
  // Read before fetching, so the comparison is against the term this tab showed when it asked.
  const expectedTermId = deps.currentTermId();
  if (!expectedTermId) {
    return { status: "unavailable", reason: "unknownTabTerm" };
  }
  let html: string;
  try {
    html = await deps.fetchCalendarHtml(signal);
  } catch {
    // Offline, timed out or a WebReg error page: same outcome as before this module existed (nothing marked).
    return { status: "unavailable", reason: "requestFailed" };
  }
  const fetchedTermId = parseSemesterTerm(deps.parseHtml(html).getElementById("activeTermTab")?.textContent);
  if (fetchedTermId !== expectedTermId) {
    return { status: "termMismatch", expectedTermId, fetchedTermId };
  }
  const schedule = parseScheduleDocument(html);
  if (!schedule) {
    return { status: "unavailable", reason: "unreadableCalendar" };
  }
  const { meetings, incomplete } = readWeeklySchedule(schedule);
  if (incomplete && !meetings.length) {
    return { status: "unavailable", reason: "unreadableCalendar" };
  }
  return { status: "ready", termId: expectedTermId, meetings, incomplete };
}

let pending: { key: string; load: Promise<ScheduleLoad>; controller: AbortController } | undefined;

/** Which page a load belongs to: the address plus the term the tab shows. */
function currentPageKey(deps: ScheduleSourceDeps) {
  return JSON.stringify([deps.pageHref(), deps.currentTermId()]);
}

/**
 * The calendar for the page this tab is showing. The first caller starts the request; every later caller on the
 * same page shares it, in any order (the Overlaps markers and the week preview start independently).
 * A different page (navigation, or a different term) cancels the old request and starts a new one.
 * Settings changes don't refetch: your calendar doesn't change when you toggle dark mode. A failed load is the
 * exception: it's forgotten once it settles, so the next caller retries.
 * Nothing is fetched until someone asks, so with conflicts and the preview both off there is no request.
 */
export function loadSchedule(deps: ScheduleSourceDeps = browserScheduleSourceDeps): Promise<ScheduleLoad> {
  const key = currentPageKey(deps);
  if (pending?.key !== key) {
    pending?.controller.abort();
    const controller = new AbortController();
    const load: Promise<ScheduleLoad> = fetchSchedule(deps, controller.signal).then((result) => {
      // A late response can still arrive after abort, or before React has seen a new term.
      if (controller.signal.aborted || currentPageKey(deps) !== key) {
        if (pending?.load === load) {
          pending = undefined;
        }
        return { status: "unavailable", reason: "requestFailed" };
      }
      // A failed load isn't kept, so the next caller (e.g. a settings change) tries again instead of
      // showing "couldn't load" for the rest of the page.
      if (result.status === "unavailable" && pending?.load === load) {
        pending = undefined;
      }
      return result;
    });
    pending = { key, controller, load };
  }
  return pending.load;
}

/** Drops the shared load and cancels its request if still running. The next loadSchedule() fetches again. */
export function resetScheduleLoad() {
  pending?.controller.abort();
  pending = undefined;
}
