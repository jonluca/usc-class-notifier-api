// Pure schedule model shared by the course-page "Overlaps X" markers and the week preview.
// No jQuery and no page writes: callers decide what to do with the results.
import { parseDays, parseTimeRange } from "@/extension/courseBinScrape";
import type { Schedule } from "@/extension/scheduleDocument";

const DAY_NAMES = new Map([
  ["MO", "Monday"],
  ["TU", "Tuesday"],
  ["WE", "Wednesday"],
  ["TH", "Thursday"],
  ["FR", "Friday"],
  ["SA", "Saturday"],
  ["SU", "Sunday"],
]);

/** Use the same WebReg tokens as calendar export. Never interpret part of an unknown code as a weekday. */
export function splitDays(days: string | undefined) {
  try {
    return [...new Set(parseDays(days).map((code) => DAY_NAMES.get(code)!))];
  } catch {
    return [];
  }
}

const USC_TIMEZONE = "America/Los_Angeles";
const uscDayFormatter = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  timeZone: USC_TIMEZONE,
});
const uscTimeFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: USC_TIMEZONE,
});

function parseScheduleDate(dateLike: string | Date) {
  if (dateLike instanceof Date) {
    return Number.isNaN(dateLike.getTime()) ? null : dateLike;
  }
  const microsoftJsonDateMatch = dateLike.match(/\/Date\((\d+)(?:[-+]\d+)?\)\//);
  if (microsoftJsonDateMatch) {
    const parsedDate = new Date(Number(microsoftJsonDateMatch[1]));
    return Number.isNaN(parsedDate.getTime()) ? null : parsedDate;
  }
  const parsedDate = new Date(dateLike);
  return Number.isNaN(parsedDate.getTime()) ? null : parsedDate;
}

function formatScheduleDayInLosAngeles(dateLike: string | Date) {
  const parsedDate = parseScheduleDate(dateLike);
  return parsedDate ? uscDayFormatter.format(parsedDate) : null;
}

function formatScheduleTimeInLosAngeles(dateLike: string | Date) {
  const parsedDate = parseScheduleDate(dateLike);
  return parsedDate ? uscTimeFormatter.format(parsedDate) : null;
}

/** One weekly meeting of a class on your calendar, in USC local time. */
export interface WeeklyMeeting {
  /** Course code as WebReg's calendar titles it, e.g. "CSCI-270". */
  course: string;
  /** Section number without the brackets and trailing letter, e.g. "29905" from "(29905R)". */
  section: string;
  /** Full weekday name, e.g. "Thursday". */
  day: string;
  /** "HH:mm", 24-hour. Fixed width, so strings compare in time order. */
  start: string;
  end: string;
  /** myCalendar's status, which sets its color there (and in the week preview). */
  status?: MeetingStatus;
}

export type MeetingStatus = "registered" | "scheduled" | "conflicted" | "other";

/** Most important first: a duplicate entry keeps the earliest of these. */
const STATUS_RANK: (MeetingStatus | undefined)[] = ["registered", "conflicted", "scheduled", "other", undefined];

function meetingStatus(status: string | undefined): MeetingStatus | undefined {
  if (status === undefined) {
    return undefined;
  }
  const lower = status.trim().toLowerCase();
  return lower === "registered" || lower === "scheduled" || lower === "conflicted" ? lower : "other";
}

/**
 * Turns WebReg's calendar entries (one per class occurrence) into weekly meetings.
 * Exact repeats (same course, section, weekday and times) are kept once, in first-appearance order.
 * A repeat can never be the first overlap when its first copy wasn't, so which class is reported is unchanged.
 */
export function readWeeklySchedule(data: Schedule | null | undefined) {
  const meetings: WeeklyMeeting[] = [];
  const seen = new Map<string, WeeklyMeeting>();
  let incomplete = false;
  for (const entry of data?.Data ?? []) {
    const day = formatScheduleDayInLosAngeles(entry.Start);
    const start = formatScheduleTimeInLosAngeles(entry.Start);
    const end = formatScheduleTimeInLosAngeles(entry.End);
    // Keep all five digits, including leading zeroes, whether or not WebReg prints the registration suffix.
    const title = entry.Title.trim().match(/^(.+?)\s+\(\s*(\d{5})\s*[A-Z]?\s*\)/i);
    if (!day || !start || !end || start >= end || !title) {
      incomplete = true;
      continue;
    }
    const status = meetingStatus(entry.Status);
    const meeting: WeeklyMeeting = { course: title[1]!, section: title[2]!, day, start, end };
    if (status) {
      meeting.status = status;
    }
    // JSON keeps the fields apart even when a title contains the separator a join would use.
    const key = JSON.stringify([meeting.course, meeting.section, day, start, end]);
    const earlier = seen.get(key);
    if (earlier) {
      // The same class listed twice keeps the status that matters most, whichever order myCalendar used.
      if (STATUS_RANK.indexOf(meeting.status) < STATUS_RANK.indexOf(earlier.status)) {
        earlier.status = meeting.status;
      }
      continue;
    }
    seen.set(key, meeting);
    meetings.push(meeting);
  }
  return { meetings, incomplete };
}

export function weeklyMeetings(data: Schedule | null | undefined) {
  return readWeeklySchedule(data).meetings;
}

/** What a course-page section row says about itself. */
export interface SectionRowInfo {
  /** e.g. "29905R"; empty when the row has no Section line. */
  name: string;
  /** e.g. "Lecture", "Lab"; undefined when the row has no Type line. */
  type: string | undefined;
  /** Full weekday names from the Days line. */
  days: string[];
  /** null for TBA or a missing Time line. A malformed time throws (from parseTimeRange) instead. */
  time: { start: string; end: string } | null;
}

/** The labelled `.section_row` lines of a WebReg course-page `.section` element. */
export function sectionRows(sectionElement: Element): HTMLElement[] {
  return Array.from(sectionElement.querySelectorAll<HTMLElement>(".section_row"));
}

// Text of a node with <br> as a line break, leaving out WebReg's small-screen labels ("Time: " and so on).
function textWithBreaks(node: Node): string {
  if (node.nodeType === 3) {
    return node.textContent ?? "";
  }
  if (node.nodeType === 1) {
    // SAFETY: nodeType 1 is the DOM's discriminator for Element nodes.
    const element = node as Element;
    if (element.classList.contains("table-headers-xsmall")) {
      return "";
    }
    if (element.tagName.toUpperCase() === "BR") {
      return "\n";
    }
  }
  return Array.from(node.childNodes, textWithBreaks).join("");
}

/**
 * The value of a section's "Label:" row, trimmed (lines joined with "\n"); undefined if there's no such row.
 *
 * WebReg puts each label in a `.table-headers-xsmall` span that Bootstrap hides at desktop widths, so this reads
 * the markup (textContent), never the rendered text (innerText, which drops hidden text and so the labels too).
 * Rows without that span (older markup) fall back to matching "Label:" in their text.
 */
export function sectionRowValue(rows: HTMLElement[], label: "Section" | "Type" | "Days" | "Time") {
  const labelled = rows.find(
    (row) => row.querySelector(".table-headers-xsmall")?.textContent?.trim().replace(/:\s*$/, "") === label,
  );
  const row = labelled ?? rows.find((element) => element.textContent?.trimStart().startsWith(`${label}:`));
  if (row) {
    const value = textWithBreaks(row).trimStart();
    return (labelled ? value : value.slice(label.length + 1))
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  }
  return undefined;
}

/**
 * A section's name, e.g. "29905R". WebReg prints it with a line break or space before the letter ("29905 R"),
 * which would show up in messages; the name never contains a space, so drop them all. "" if there's none.
 */
export function sectionRowName(rows: HTMLElement[]): string {
  return sectionRowValue(rows, "Section")?.replace(/\s+/g, "") ?? "";
}

export interface SectionMeeting {
  days: string[];
  time: { start: string; end: string };
}

/** Time and Days are parallel lists, one line per meeting. Keep provable conflicts even if one line is bad. */
export function readSectionMeetings(rows: HTMLElement[], onError?: (error: Error) => void) {
  const meetings: SectionMeeting[] = [];
  const times = sectionRowValue(rows, "Time")?.split("\n").filter(Boolean) ?? [];
  if (!times.length || times.every((time) => /^(TBA|TBD)$/i.test(time))) {
    return { meetings, unreadable: false };
  }
  const days = sectionRowValue(rows, "Days")?.split("\n").filter(Boolean) ?? [];
  if (days.length !== times.length) {
    return { meetings, unreadable: true };
  }
  for (const [index, rawTime] of times.entries()) {
    try {
      const time = /^TBD$/i.test(rawTime) ? null : parseTimeRange(rawTime);
      const names = splitDays(days[index]);
      if (time && names.length > 0) {
        meetings.push({ days: names, time });
      }
    } catch (error) {
      onError?.(error instanceof Error ? error : new Error("Unreadable section time"));
    }
  }
  return { meetings, unreadable: meetings.length !== times.length };
}

/** Reads every field of a WebReg course-page `.section` element. Throws on a malformed time. */
export function readSectionRow(sectionElement: Element): SectionRowInfo {
  const rows = sectionRows(sectionElement);
  const time = parseTimeRange(sectionRowValue(rows, "Time"));
  return {
    name: sectionRowName(rows),
    type: sectionRowValue(rows, "Type"),
    days: splitDays(sectionRowValue(rows, "Days")),
    time,
  };
}

/**
 * Calendar meetings that overlap a section, in calendar order. Your own copy of the section is skipped,
 * and touching endpoints (one ends as the other starts) don't overlap.
 */
export function findOverlaps(section: SectionRowInfo, meetings: WeeklyMeeting[]): WeeklyMeeting[] {
  const { time } = section;
  if (!time) {
    return [];
  }
  return meetings.filter(
    (meeting) =>
      !section.name.startsWith(meeting.section) &&
      section.days.includes(meeting.day) &&
      meeting.start < time.end &&
      time.start < meeting.end,
  );
}
