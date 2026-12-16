import { TRPCError, type TRPCRouterRecord } from "@trpc/server";
import { publicProcedure, publicProcedureWithUser } from "../trpc";
import { z } from "zod/v4";
import { v4 as uuid } from "uuid";
import { verificationEmail } from "@/emails/processors/verificationEmail";

import { validDepartments } from "@/utils/validDepartments";
import { nowWatchingEmail } from "@/emails/processors/nowWatchingEmail";
import {
  assertMatchingClassInfo,
  assertMonitoredSemester,
  notificationSemesterSchema,
} from "@/server/api/notificationSignup";
import {
  acquirePaidReferenceAllocationLock,
  generatePaidReferenceCandidates,
  needsPaidReferenceRotation,
  selectAvailablePaidReference,
} from "@/server/paidReference";
import { parsePhoneNumber, PHONE_NUMBER_ERROR } from "@/utils/phoneNumber";
import { emailAddressSchema, normalizeEmailAddress } from "@/utils/emailAddress";
import type { Prisma } from "@app/prisma";
import { cancelWatchedSection } from "@/server/api/watchedSectionCancellation";
import { getSavedNotificationPhone } from "@/server/notificationPhone";
import { getD1Executor } from "@/server/d1/executor";
import { createD1Watch, readdD1Watch } from "@/server/d1/criticalWrites";
import { resolveNotificationPhone } from "@/utils/notificationPhone";
import type { PrismaClientType } from "@/server/db";
import {
  changeWatchedSection,
  legacyNotificationHistory,
  serializeWatchedSection,
} from "@/server/api/watchedSectionChange";

const getProfileNotificationPhone = async (database: PrismaClientType, user: { id: string; phone: string | null }) =>
  resolveNotificationPhone({ accountPhone: user.phone }) ?? (await getSavedNotificationPhone(database, user.id));

// Another request can create the same profile or watch after our initial lookup.
// Only recover when the exact requested row now exists. Never retry a write.
async function createOrReadExisting<T>(insert: Promise<T>, find: () => Promise<T | null>) {
  try {
    return { row: await insert, inserted: true };
  } catch (error) {
    const uniqueConflict =
      error instanceof Error &&
      (("code" in error && error.code === "P2002") ||
        error.message.includes(
          "UNIQUE constraint failed: WatchedSection.semester, WatchedSection.studentId, WatchedSection.section",
        ));
    if (!uniqueConflict) {
      throw error;
    }
    const row = await find();
    if (!row) {
      throw error;
    }
    return { row, inserted: false };
  }
}

// Preserve the payment-free recovery state for older extension clients too.
const publicDuplicateWatch = (email: string) => ({
  alreadyWatching: true as const,
  loginRequired: true as const,
  email,
  isVerifiedAccount: true,
  isPaid: false,
  showVenmoInfo: false,
  paidId: "",
});

const optionalPhoneNumberSchema = z
  .string()
  .trim()
  .max(64)
  .transform((value, context) => {
    if (!value) {
      return undefined;
    }
    const parsed = parsePhoneNumber(value);
    if (!parsed) {
      context.addIssue({ code: "custom", message: PHONE_NUMBER_ERROR });
      return z.NEVER;
    }
    return parsed;
  })
  .optional();

const phoneNumberSchema = z
  .string()
  .trim()
  .max(64)
  .transform((value, context) => {
    const parsed = parsePhoneNumber(value);
    if (!parsed) {
      context.addIssue({ code: "custom", message: PHONE_NUMBER_ERROR });
      return z.NEVER;
    }
    return parsed;
  });

export const createUserRouter = (
  sendNowWatchingEmail = nowWatchingEmail,
  sendVerificationEmail = verificationEmail,
) => ({
  verifyByKey: publicProcedure
    .input(
      z.object({
        key: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const update = await ctx.prisma.student.updateMany({
        where: {
          verificationKey: input.key,
        },
        data: { validAccount: true },
      });
      if (!update.count) {
        return {
          success: false,
          message: "User not found",
        };
      }
      return {
        success: true,
        message: "Verification successful",
      };
    }),
  hasUser: publicProcedure.query(async ({ ctx }) => {
    return Boolean(ctx.user);
  }),
  getDepartments: publicProcedure.query(async () => {
    return validDepartments;
  }),
  getWatchedClasses: publicProcedureWithUser.query(async ({ ctx }) => {
    const user = ctx.user;
    if (!user) {
      throw new Error("User not found");
    }
    const [sections, profilePhone] = await Promise.all([
      ctx.prisma.watchedSection.findMany({
        where: {
          studentId: user.id,
          cancelledAt: null,
        },
        include: {
          ClassInfo: true,
          NotificationSent: legacyNotificationHistory,
        },
      }),
      getProfileNotificationPhone(ctx.prisma, user),
    ]);
    return sections.map((section) => ({
      ...serializeWatchedSection(section),
      notificationPhone: resolveNotificationPhone({ sectionPhone: section.phoneOverride, accountPhone: profilePhone }),
    }));
  }),
  getUserInfo: publicProcedureWithUser.query(async ({ ctx }) => {
    const user = ctx.user;
    return { ...user, notificationPhone: await getProfileNotificationPhone(ctx.prisma, user) };
  }),
  addWatchedClass: publicProcedure
    .input(
      z.object({
        sectionNumber: z.string(),
        email: emailAddressSchema,
        department: z.string(),
        phone: optionalPhoneNumberSchema,
        uscId: z.string().optional(),
        semester: notificationSemesterSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertMonitoredSemester(input.semester);
      // The dashboard submits the signed-in profile's saved address. Keep its
      // identity even if a legacy address would now receive a typo correction.
      const email = ctx.user && input.email === normalizeEmailAddress(ctx.user.email) ? ctx.user.email : input.email;
      const d1 = getD1Executor(ctx.prisma);

      const [classInfo, foundStudent] = await Promise.all([
        ctx.prisma.classInfo.findUnique({
          where: {
            section_semester: {
              section: input.sectionNumber,
              semester: input.semester,
            },
          },
          select: { id: true, isCancelled: true },
        }),
        ctx.prisma.student.findUnique({
          where: {
            email,
          },
        }),
      ]);
      assertMatchingClassInfo(classInfo, input.sectionNumber, input.semester);

      let existingStudent = foundStudent;
      let student = existingStudent;
      if (!student) {
        if (d1) {
          const now = Date.now();
          const inserted = await d1.query<{ id: string }>(
            `INSERT INTO Student(id, createdAt, updatedAt, email, verificationKey, uscID)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING RETURNING id`,
            [uuid(), now, now, email, uuid(), input.uscId ?? null],
          );
          student = await ctx.prisma.student.findUniqueOrThrow({ where: { email } });
          // A concurrent creator owns the saved profile; the public caller must
          // not gain permission to install its own phone override on that row.
          if (!inserted.length) {
            existingStudent = student;
          }
        } else {
          const result = await createOrReadExisting(
            ctx.prisma.student.create({ data: { email, verificationKey: uuid(), uscID: input.uscId } }),
            () => ctx.prisma.student.findUnique({ where: { email } }),
          );
          student = result.row;
          if (!result.inserted) {
            existingStudent = student;
          }
        }
      }
      const watchWhere = {
        semester_studentId_section: { section: input.sectionNumber, studentId: student.id, semester: input.semester },
      };
      const section = await ctx.prisma.watchedSection.findUnique({
        where: watchWhere,
        select: { id: true, cancelledAt: true },
      });
      const ownsStudent = ctx.user?.id === student.id;

      if (section) {
        if (!ownsStudent) {
          return publicDuplicateWatch(email);
        }
        const updatedSection = d1
          ? await (async () => {
              await readdD1Watch(d1, {
                id: section.id,
                studentId: student.id,
                section: input.sectionNumber,
                semester: input.semester,
                classInfoId: classInfo.id,
                phoneOverride: input.phone,
              });
              return ctx.prisma.watchedSection.findUniqueOrThrow({
                where: { id: section.id },
                include: { ClassInfo: true },
              });
            })()
          : await ctx.prisma.$transaction(async (transaction) => {
              // Serialize and reload before deciding whether a legacy reference
              // needs rotation. Concurrent re-adds must return the same final code.
              await acquirePaidReferenceAllocationLock(transaction);
              const currentSection = await transaction.watchedSection.findUnique({
                where: { id: section.id },
              });
              if (!currentSection) {
                throw new TRPCError({ code: "NOT_FOUND", message: "Section not found" });
              }
              if (
                currentSection.section !== input.sectionNumber ||
                currentSection.semester !== input.semester ||
                currentSection.studentId !== student.id
              ) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "This alert changed while you were signing up. Refresh the page and try again.",
                });
              }

              let paidId = currentSection.paidId;
              if (needsPaidReferenceRotation(currentSection.paidId, currentSection.isPaid)) {
                // A small number of legacy rows have 1-7 digit references. Rotate
                // only unpaid rows when their user returns.
                const candidates = generatePaidReferenceCandidates();
                const matchingSections = await transaction.watchedSection.findMany({
                  where: { paidId: { in: candidates } },
                  select: { paidId: true },
                });
                const availablePaidId = selectAvailablePaidReference(
                  candidates,
                  matchingSections.map((matchingSection) => matchingSection.paidId),
                );
                if (!availablePaidId) {
                  throw new Error("Please try again later. We are currently at capacity.");
                }
                paidId = availablePaidId;
              }

              const sectionUpdate: Prisma.WatchedSectionUncheckedUpdateInput = {
                cancelledAt: null,
                paidId,
                classInfoId: classInfo.id,
              };
              if (ownsStudent) {
                sectionUpdate.notified = false;
                sectionUpdate.notificationCycle = { increment: 1 };
                if (input.phone) {
                  sectionUpdate.phoneOverride = input.phone;
                }
              }

              return transaction.watchedSection.update({
                where: {
                  id: section.id,
                  section: input.sectionNumber,
                  semester: input.semester,
                  studentId: student.id,
                },
                data: sectionUpdate,
                include: { ClassInfo: true },
              });
            });

        // Re-adding from an authenticated dashboard is a safe resend/recovery path.
        const shouldShowVenmoInfo =
          Boolean(
            resolveNotificationPhone({ sectionPhone: updatedSection.phoneOverride }) ||
            (await getProfileNotificationPhone(ctx.prisma, student)),
          ) && !updatedSection.isPaid;
        await sendNowWatchingEmail({
          verificationKey: student.verificationKey,
          email: student.email,
          sectionEntry: updatedSection,
          classInfo: updatedSection.ClassInfo || null,
          isVerifiedAccount: student.validAccount,
          showVenmoInfo: shouldShowVenmoInfo,
        });
        return {
          ...updatedSection,
          alreadyWatching: !section.cancelledAt,
          isVerifiedAccount: student.validAccount,
          showVenmoInfo: shouldShowVenmoInfo,
          email,
        };
      }

      const profilePhone = await getProfileNotificationPhone(ctx.prisma, student);
      // The account owner can add a different number through the watch email.
      // A public signup must not install a phone that other sections could inherit.
      const phoneSetupRequired = Boolean(
        existingStudent && !ownsStudent && input.phone && input.phone !== profilePhone,
      );
      // Inherited numbers stay dynamic. Never copy them into an override or
      // return a private saved number to an unauthenticated signup caller.
      const submittedPhone = ownsStudent || !existingStudent ? input.phone : undefined;
      const showVenmoInfo = !phoneSetupRequired && Boolean(submittedPhone || profilePhone);

      const insert = d1
        ? (async () => {
            const id = await createD1Watch(d1, {
              studentId: student.id,
              section: input.sectionNumber,
              semester: input.semester,
              classInfoId: classInfo.id,
              phoneOverride: submittedPhone,
            });
            return ctx.prisma.watchedSection.findUniqueOrThrow({ where: { id }, include: { ClassInfo: true } });
          })()
        : ctx.prisma.$transaction(async (transaction) => {
            // The schema's uniqueness constraint includes semester, but Venmo receipts
            // contain only paidId. Serialize allocation across every API instance so a
            // reference can never be reused by a different semester.
            await acquirePaidReferenceAllocationLock(transaction);

            const candidates = generatePaidReferenceCandidates();
            const matchingSections = await transaction.watchedSection.findMany({
              where: {
                paidId: {
                  in: candidates,
                },
              },
              select: { paidId: true },
            });
            const paidId = selectAvailablePaidReference(
              candidates,
              matchingSections.map((matchingSection) => matchingSection.paidId),
            );

            if (!paidId) {
              throw new Error("Please try again later. We are currently at capacity.");
            }

            return transaction.watchedSection.create({
              data: {
                section: input.sectionNumber,
                studentId: student.id,
                phoneOverride: submittedPhone,
                semester: input.semester,
                paidId,
                classInfoId: classInfo.id,
              },
              include: {
                ClassInfo: true,
              },
            });
          });
      const { row: created, inserted } = await createOrReadExisting(insert, () =>
        ctx.prisma.watchedSection.findUnique({ where: watchWhere, include: { ClassInfo: true } }),
      );
      if (!inserted) {
        if (!ownsStudent) {
          return publicDuplicateWatch(email);
        }
        return {
          ...created,
          alreadyWatching: true as const,
          isVerifiedAccount: student.validAccount,
          showVenmoInfo:
            !created.isPaid &&
            Boolean(resolveNotificationPhone({ sectionPhone: created.phoneOverride, accountPhone: profilePhone })),
          email,
        };
      }
      await sendNowWatchingEmail({
        verificationKey: student.verificationKey,
        email: student.email,
        sectionEntry: created,
        classInfo: created.ClassInfo || null,
        isVerifiedAccount: student.validAccount,
        showVenmoInfo,
        phoneSetupWatchId: phoneSetupRequired ? created.id : undefined,
      });
      return {
        ...created,
        paidId: phoneSetupRequired ? "" : created.paidId,
        alreadyWatching: false,
        isVerifiedAccount: student.validAccount,
        showVenmoInfo,
        email,
      };
    }),

  cancelWatchedClass: publicProcedureWithUser
    .input(
      z.object({
        id: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await cancelWatchedSection(ctx.prisma.watchedSection, input.id, ctx.user.id, new Date());
    }),

  changeWatchedClass: publicProcedureWithUser
    .input(
      z.object({
        id: z.string().min(1),
        sectionNumber: z
          .string()
          .trim()
          .regex(/^\d{5}$/, "Enter a five-digit section number, including leading zeros."),
        semester: notificationSemesterSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => changeWatchedSection(ctx.prisma, ctx.user.id, input)),

  continueReceivingNotificationsForSection: publicProcedureWithUser
    .input(
      z.object({
        id: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const update = await ctx.prisma.watchedSection.updateMany({
        where: {
          id: input.id,
          studentId: ctx.user.id,
          cancelledAt: null,
        },
        data: {
          notified: false,
          notificationCycle: { increment: 1 },
        },
      });
      if (update.count !== 1) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Section not found" });
      }
    }),
  setAccountLevelPhoneToAllSections: publicProcedureWithUser.mutation(async ({ ctx }) => {
    const phoneNumber = await getProfileNotificationPhone(ctx.prisma, ctx.user);
    if (!phoneNumber) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Add a valid phone number before applying it to all sections.",
      });
    }
    await ctx.prisma.watchedSection.updateMany({
      where: {
        studentId: ctx.user.id,
        cancelledAt: null,
      },
      data: {
        phoneOverride: phoneNumber,
      },
    });
  }),
  changePhoneNumberForSection: publicProcedureWithUser
    .input(
      z.object({
        id: z.string(),
        phoneNumber: phoneNumberSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const update = await ctx.prisma.watchedSection.updateMany({
        where: {
          id: input.id,
          studentId: ctx.user.id,
          cancelledAt: null,
        },
        data: {
          phoneOverride: input.phoneNumber,
        },
      });
      if (update.count !== 1) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Section not found" });
      }
    }),
  changePhoneNumberForAccount: publicProcedureWithUser
    .input(
      z.object({
        phoneNumber: phoneNumberSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) {
        throw new Error("User not found");
      }
      await ctx.prisma.student.update({
        where: {
          id: ctx.user.id,
        },
        data: {
          phone: input.phoneNumber,
        },
      });
    }),
  sendLoginEmail: publicProcedure
    .input(
      z.object({
        email: emailAddressSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let student = await ctx.prisma.student.findUnique({
        where: {
          email: input.email,
        },
      });
      if (!student) {
        // create user
        student = await ctx.prisma.student.create({
          data: {
            email: input.email,
            verificationKey: uuid(),
          },
        });
      }
      const isVerifiedAlready = student.validAccount;
      await sendVerificationEmail({ email: student.email, isVerifiedAlready, key: student.verificationKey });
      return { email: student.email };
    }),
  updatePhoneNumberForUser: publicProcedureWithUser
    .input(
      z.object({
        key: z.string(),
        phoneNumber: phoneNumberSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.prisma.student.update({
        where: {
          id: ctx.user.id,
        },
        data: {
          phone: input.phoneNumber,
        },
      });
    }),
});

export const userRouter = createUserRouter() satisfies TRPCRouterRecord;
