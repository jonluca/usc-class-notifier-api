import type { Schedule } from "@/extension/scheduleDocument";
import {
  findOverlaps,
  readSectionMeetings,
  sectionRowName,
  sectionRowValue,
  sectionRows,
  type WeeklyMeeting,
  weeklyMeetings,
} from "@/extension/weekSchedule";
import $ from "jquery";
import { insertAllOverlap } from "./insert-class-info";

export { parseScheduleDocument } from "@/extension/scheduleDocument";
export type { Schedule, ScheduleEntry } from "@/extension/scheduleDocument";

function addConflictOverlay(row: HTMLElement, name: string) {
  const addToCourseBin = $(row).find(".addtomycb, .add-to-course-bin")[0];
  if (!addToCourseBin) {
    return;
  }
  const firstChild = $(row).children()[0];
  const surfaces = firstChild ? $([row, firstChild]) : $(row);
  surfaces.each(function () {
    const surface = $(this);
    if (!surface.hasClass("usc-helper-conflict-surface")) {
      surface
        .attr("data-usc-helper-conflict-original-style", surface.attr("style") ?? "")
        .addClass("usc-helper-conflict-surface");
    }
    surface.css("background-color", "rgba(255, 134, 47, 0.37)");
  });

  const button = $(addToCourseBin);
  if (!button.hasClass("usc-helper-conflict-button")) {
    button
      .attr("data-usc-helper-conflict-original-value", button.attr("value") ?? "")
      .attr("data-usc-helper-conflict-original-text", button.text())
      .attr("data-usc-helper-conflict-original-title", button.attr("title") ?? "")
      .attr("data-usc-helper-conflict-original-orig-name", button.attr("orig_name") ?? "")
      .addClass("usc-helper-conflict-button");
  }
  button.attr("value", `Overlaps ${name}`);
  // set text content of the button to "Overlaps with [class name]"
  button.text(`Overlaps ${name}`);
  button.attr("orig_name", `Overlaps ${name}`);
  button.attr("title", `This class overlaps with ${name}!`);
  button.addClass("warning");
}

export function parseSchedule(data: Schedule) {
  markScheduleOverlaps(weeklyMeetings(data));
}

export function markScheduleOverlaps(meetings: WeeklyMeeting[]) {
  //bail if no classes
  if (meetings.length === 0) {
    return;
  }
  //Iterate over every div. The layout of webreg is alternating divs for class name/code and then its content
  $(".accordion-content-area").each(function () {
    let doAllSectionsOverlap = true;
    let hasOverlap = false;
    const sections = $(this).find(".section");

    sections.each(function () {
      try {
        const rows = sectionRows(this);
        const { meetings: patterns } = readSectionMeetings(rows, (error) => console.error(error));
        if (!patterns.length) {
          doAllSectionsOverlap = false;
          return;
        }
        const name = sectionRowName(rows);
        // Keep calendar order even when the first conflict is in a later line of the section.
        const overlaps = new Set(
          patterns.flatMap((pattern) => findOverlaps({ name, type: undefined, ...pattern }, meetings)),
        );
        const firstOverlap = meetings.find((meeting) => overlaps.has(meeting));
        if (firstOverlap) {
          hasOverlap = true;
          addConflictOverlay(this, firstOverlap.course);
          return;
        }
        if (sectionRowValue(rows, "Type")?.startsWith("Lecture")) {
          doAllSectionsOverlap = false;
        }
      } catch (e) {
        doAllSectionsOverlap = false;
        console.error(e);
      }
    });
    if (hasOverlap && doAllSectionsOverlap) {
      insertAllOverlap(this);
    }
  });
  $(".usc-helper-conflict-button")
    .off(".usc-helper-conflict")
    .on("mouseenter.usc-helper-conflict", function () {
      // if it has the notify class, set the value to "Notify Me"
      const text = $(this).hasClass("notify") ? "Notify Me" : "Add Anyway";
      $(this).attr("value", text);
      $(this).text(text);
    })
    .on("mouseleave.usc-helper-conflict", function () {
      const original = $(this).attr("orig_name");
      if (original) {
        $(this).attr("value", original);
        $(this).text(original);
      }
    });
}
