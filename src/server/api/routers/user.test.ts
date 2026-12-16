import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { TRPCError } from "@trpc/server";
import { PrismaClient, type ClassInfo, type Prisma, type Student, type WatchedSection } from "@app/prisma";
import { createUserRouter } from "./user";
import { createTRPCRouter } from "../trpc";
import { getValidSemesters } from "@/utils/semester";
import type { NowWatchingEmailProps } from "@/emails/NowWatchingEmail";

const semester = getValidSemesters()[0]!;
const student: Student = {
  id: "student-id",
  createdAt: null,
  updatedAt: null,
  email: "student@example.com",
  verificationKey: "verification-key",
  phone: null,
  validAccount: true,
  uscID: null,
};
const classInfo: ClassInfo = {
  id: "class-info-id",
  createdAt: null,
  updatedAt: null,
  department: "CSCI",
  section: "12345",
  courseNumber: "CSCI-104",
  courseTitle: "Data Structures",
  semester,
  instructor: null,
  type: null,
  prefix: "CSCI",
  units: null,
  day: null,
  session: null,
  location: null,
  isDistanceLearning: false,
  hasDClearance: false,
  isCancelled: false,
};
const section: WatchedSection & { ClassInfo: ClassInfo } = {
  id: "watched-section-id",
  createdAt: null,
  updatedAt: null,
  section: classInfo.section,
  semester,
  lastNotified: null,
  notificationCycle: 0,
  emailSentCycle: null,
  smsSentCycle: null,
  notificationClaimToken: null,
  notificationClaimUntil: null,
  notified: false,
  cancelledAt: null,
  paidId: "12345678",
  isPaid: false,
  paidNotified: false,
  phoneOverride: null,
  studentId: student.id,
  classInfoId: classInfo.id,
  ClassInfo: classInfo,
};
const signup = { sectionNumber: section.section, semester, email: student.email, department: "CSCI" };

function createTestClient(context: TestContext) {
  // An unexpected query can only target a closed local port, never the configured database.
  const client = new PrismaClient({
    adapter: new PrismaPg({
      host: "127.0.0.1",
      port: 1,
      user: "test",
      database: "test",
      connectionTimeoutMillis: 20,
    }),
  });
  context.after(() => client.$disconnect());
  return client;
}

test("verifies an account in one database statement and preserves the missing-account response", async (context) => {
  const client = createTestClient(context);
  const updates: Prisma.StudentUpdateManyArgs[] = [];
  Object.assign(client.student, {
    updateMany: async (args: Prisma.StudentUpdateManyArgs) => {
      updates.push(args);
      return { count: updates.length === 1 ? 1 : 0 };
    },
  });
  const caller = createTRPCRouter(createUserRouter()).createCaller({ prisma: client });

  assert.deepEqual(await caller.verifyByKey({ key: student.verificationKey }), {
    success: true,
    message: "Verification successful",
  });
  assert.deepEqual(await caller.verifyByKey({ key: "missing" }), { success: false, message: "User not found" });
  assert.deepEqual(updates, [
    { where: { verificationKey: student.verificationKey }, data: { validAccount: true } },
    { where: { verificationKey: "missing" }, data: { validAccount: true } },
  ]);
});

test("new watch signup only writes its own linked section and reuses its metadata for email", async (context) => {
  const client = createTestClient(context);
  const queries: string[] = [];
  const emails: NowWatchingEmailProps[] = [];
  const studentRead = Promise.withResolvers<void>();
  Object.assign(client.classInfo, {
    findUnique: async () => {
      queries.push("classInfo");
      // The independent student lookup must start while class metadata is still loading.
      await studentRead.promise;
      return { id: classInfo.id };
    },
  });
  Object.assign(client.student, {
    findUnique: async () => {
      queries.push("student");
      studentRead.resolve();
      return student;
    },
  });
  Object.assign(client.watchedSection, {
    findUnique: async (args: Prisma.WatchedSectionFindUniqueArgs) => {
      queries.push("existing-watch");
      assert.deepEqual(args.where, {
        semester_studentId_section: { semester, studentId: student.id, section: section.section },
      });
      return null;
    },
  });
  Object.assign(client, {
    $transaction: async (action: (transaction: Prisma.TransactionClient) => Promise<WatchedSection>) => action(client),
  });
  Object.assign(client, {
    $executeRaw: async (query: TemplateStringsArray) => {
      queries.push("allocation-lock");
      assert.match(query.join("?"), /^SELECT pg_advisory_xact_lock\(/);
      return 1;
    },
  });
  Object.assign(client.watchedSection, {
    findMany: async (args: Prisma.WatchedSectionFindManyArgs) => {
      queries.push(args.select?.phoneOverride ? "saved-phone-check" : "paid-reference-check");
      return [];
    },
  });
  Object.assign(client.watchedSection, {
    create: async (args: Prisma.WatchedSectionCreateArgs) => {
      queries.push("create-watch");
      assert.equal(args.data.classInfoId, classInfo.id);
      assert.equal(args.data.studentId, student.id);
      return section;
    },
  });
  const caller = createTRPCRouter(
    createUserRouter(async (email) => {
      emails.push(email);
    }),
  ).createCaller({ prisma: client });

  const result = await caller.addWatchedClass(signup);

  assert.equal(result.alreadyWatching, false);
  assert.deepEqual(queries, [
    "classInfo",
    "student",
    "existing-watch",
    "saved-phone-check",
    "allocation-lock",
    "paid-reference-check",
    "create-watch",
  ]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0]?.classInfo, classInfo);
});

test("re-adding a legacy watch repairs only that section's class relation", async (context) => {
  const client = createTestClient(context);
  const updates: Prisma.WatchedSectionUpdateArgs[] = [];
  const emails: NowWatchingEmailProps[] = [];
  Object.assign(client.classInfo, { findUnique: async () => ({ id: classInfo.id }) });
  Object.assign(client.student, { findUnique: async () => student });
  Object.assign(client.watchedSection, {
    findUnique: async () => ({
      ...section,
      classInfoId: null,
      cancelledAt: new Date(0),
    }),
  });
  Object.assign(client, {
    $transaction: async (action: (transaction: Prisma.TransactionClient) => Promise<WatchedSection>) => action(client),
  });
  Object.assign(client, {
    $executeRaw: async (query: TemplateStringsArray) => {
      assert.match(query.join("?"), /^SELECT pg_advisory_xact_lock\(/);
      return 1;
    },
  });
  Object.assign(client.watchedSection, {
    findMany: async () => [],
    update: async (args: Prisma.WatchedSectionUpdateArgs) => {
      updates.push(args);
      return section;
    },
  });
  const caller = createTRPCRouter(
    createUserRouter(async (email) => {
      emails.push(email);
    }),
  ).createCaller({ prisma: client, user: student });

  const result = await caller.addWatchedClass(signup);

  assert.equal(result.alreadyWatching, false);
  assert.equal(emails[0]?.classInfo, classInfo);
  assert.deepEqual(updates, [
    {
      where: { id: section.id, section: section.section, semester, studentId: student.id },
      data: {
        cancelledAt: null,
        paidId: section.paidId,
        classInfoId: classInfo.id,
        notified: false,
        notificationCycle: { increment: 1 },
      },
      include: { ClassInfo: true },
    },
  ]);
});

test("a concurrent section move prevents re-add from attaching the former section's metadata", async (context) => {
  const client = createTestClient(context);
  let reads = 0;
  Object.assign(client.classInfo, { findUnique: async () => ({ id: classInfo.id }) });
  Object.assign(client.student, { findUnique: async () => student });
  Object.assign(client.watchedSection, {
    findUnique: async () => {
      reads += 1;
      return reads === 1 ? section : { ...section, section: "54321" };
    },
    update: async () => assert.fail("a moved watch must not be modified by a stale re-add"),
  });
  Object.assign(client, {
    $transaction: async (action: (transaction: Prisma.TransactionClient) => Promise<WatchedSection>) => action(client),
    $executeRaw: async () => 1,
  });
  const caller = createTRPCRouter(createUserRouter(async () => assert.fail("no email should be sent"))).createCaller({
    prisma: client,
    user: student,
  });
  await assert.rejects(caller.addWatchedClass(signup), /alert changed while you were signing up/);
});

function createSignupFixture(
  context: TestContext,
  {
    newProfile = false,
    email = student.email,
    accountPhone = null,
    savedPhone = "+12135550100",
  }: {
    newProfile?: boolean;
    email?: string;
    accountPhone?: string | null;
    savedPhone?: string | null;
  } = {},
) {
  const client = createTestClient(context);
  const profile = { ...student, email, phone: accountPhone, validAccount: !newProfile };
  const creates: Prisma.WatchedSectionCreateArgs[] = [];
  const studentCreates: Prisma.StudentCreateArgs[] = [];
  const studentLookups: Prisma.StudentFindUniqueArgs[] = [];
  const emails: NowWatchingEmailProps[] = [];
  Object.assign(client.classInfo, { findUnique: async () => ({ id: classInfo.id }) });
  Object.assign(client.student, {
    findUnique: async (args: Prisma.StudentFindUniqueArgs) => {
      studentLookups.push(args);
      return newProfile ? null : profile;
    },
    create: async (args: Prisma.StudentCreateArgs) => {
      studentCreates.push(args);
      return profile;
    },
  });
  Object.assign(client.watchedSection, {
    findUnique: async () => null,
    findMany: async (args: Prisma.WatchedSectionFindManyArgs) => {
      if (args.select?.phoneOverride) {
        assert.equal(args.where?.studentId, profile.id, "fallback lookup must remain on the supplied profile");
        return savedPhone ? [{ phoneOverride: savedPhone, cancelledAt: null }] : [];
      }
      assert.ok(args.select?.paidId);
      return [];
    },
    create: async (args: Prisma.WatchedSectionCreateArgs) => {
      creates.push(args);
      return { ...section, phoneOverride: args.data.phoneOverride ?? null };
    },
  });
  Object.assign(client, {
    $transaction: async (action: (transaction: Prisma.TransactionClient) => Promise<WatchedSection>) => action(client),
    $executeRaw: async () => 1,
  });
  const router = createTRPCRouter(
    createUserRouter(async (email) => {
      emails.push(email);
    }),
  );
  return {
    client,
    profile,
    creates,
    studentCreates,
    studentLookups,
    emails,
    caller: (user?: Student) => router.createCaller({ prisma: client, user }),
  };
}

test("signup corrects bounced domains before looking up, creating and emailing an account", async (context) => {
  for (const [submitted, email] of [
    [" student @ USC.DU ", "student@usc.edu"],
    ["student@gamil.com", "student@gmail.com"],
  ]) {
    for (const newProfile of [true, false]) {
      const fixture = createSignupFixture(context, { email, newProfile, savedPhone: null });
      const result = await fixture.caller().addWatchedClass({ ...signup, email: submitted! });

      assert.deepEqual(fixture.studentLookups, [{ where: { email } }]);
      assert.equal(fixture.studentCreates.length, newProfile ? 1 : 0);
      if (newProfile) {
        assert.equal(fixture.studentCreates[0]?.data.email, email);
      }
      assert.equal(fixture.creates[0]?.data.studentId, fixture.profile.id);
      assert.equal(result.email, email);
      assert.equal(fixture.emails.length, 1);
      assert.equal(fixture.emails[0]?.email, email);
      assert.equal(fixture.emails[0]?.verificationKey, fixture.profile.verificationKey);
    }
  }
});

test("authenticated signup keeps a legacy profile even when the corrected address belongs to another account", async (context) => {
  for (const email of ["student@usc.du", "student@USC.EDU"]) {
    const fixture = createSignupFixture(context, { email, savedPhone: null });
    const otherStudent = {
      ...student,
      id: "canonical-student-id",
      email: "student@usc.edu",
      verificationKey: "canonical-verification-key",
    };
    const lookups: Prisma.StudentFindUniqueArgs[] = [];
    Object.assign(fixture.client.student, {
      findUnique: async (args: Prisma.StudentFindUniqueArgs) => {
        lookups.push(args);
        return args.where.email === email ? fixture.profile : otherStudent;
      },
    });

    const result = await fixture.caller(fixture.profile).addWatchedClass({ ...signup, email });

    assert.deepEqual(lookups, [{ where: { email } }]);
    assert.equal(fixture.studentCreates.length, 0);
    assert.equal(fixture.creates[0]?.data.studentId, fixture.profile.id);
    assert.equal(result.email, email);
    assert.equal(fixture.emails[0]?.email, email);
    assert.equal(fixture.emails[0]?.verificationKey, fixture.profile.verificationKey);
  }
});

test("login corrects the address before account lookup and creation, and sends only that account's key", async (context) => {
  for (const [submitted, email] of [
    [" student @ USC.EFU ", "student@usc.edu"],
    ["student@gmal.com", "student@gmail.com"],
  ]) {
    for (const newProfile of [true, false]) {
      const client = createTestClient(context);
      const profile = { ...student, email: email!, validAccount: !newProfile };
      const lookups: Prisma.StudentFindUniqueArgs[] = [];
      const creates: Prisma.StudentCreateArgs[] = [];
      const emails: { email: string; isVerifiedAlready: boolean; key: string }[] = [];
      Object.assign(client.student, {
        findUnique: async (args: Prisma.StudentFindUniqueArgs) => {
          lookups.push(args);
          return newProfile ? null : profile;
        },
        create: async (args: Prisma.StudentCreateArgs) => {
          creates.push(args);
          return profile;
        },
      });
      const caller = createTRPCRouter(
        createUserRouter(
          async () => assert.fail("login must not send a watch confirmation"),
          async (message) => {
            emails.push(message);
          },
        ),
      ).createCaller({ prisma: client });

      assert.deepEqual(await caller.sendLoginEmail({ email: submitted! }), { email });
      assert.deepEqual(lookups, [{ where: { email } }]);
      assert.equal(creates.length, newProfile ? 1 : 0);
      if (newProfile) {
        assert.equal(creates[0]?.data.email, email);
        assert.ok(creates[0]?.data.verificationKey);
      }
      assert.deepEqual(emails, [{ email, isVerifiedAlready: !newProfile, key: profile.verificationKey }]);
    }
  }
});

test("login preserves valid domain casing to find the existing account after logout", async (context) => {
  for (const email of ["Student@USC.EDU", "Student@GMAIL.COM"]) {
    const client = createTestClient(context);
    const profile = { ...student, email };
    const emails: { email: string; isVerifiedAlready: boolean; key: string }[] = [];
    Object.assign(client.student, {
      findUnique: async (args: Prisma.StudentFindUniqueArgs) => {
        assert.equal(args.where.email, email, "lookup must preserve the existing stored address");
        return args.where.email === email ? profile : null;
      },
      create: async () => assert.fail("logging back in must not create a second account"),
    });
    const caller = createTRPCRouter(
      createUserRouter(
        async () => assert.fail("login must not send a watch confirmation"),
        async (message) => {
          emails.push(message);
        },
      ),
    ).createCaller({ prisma: client });

    assert.deepEqual(await caller.sendLoginEmail({ email }), { email });
    assert.deepEqual(emails, [{ email, isVerifiedAlready: true, key: profile.verificationKey }]);
  }
});

test("invalid signup and login addresses are rejected before database access or email delivery", async (context) => {
  const client = createTestClient(context);
  let effects = 0;
  const unexpectedEffect = async () => {
    effects += 1;
    assert.fail("invalid email must be rejected before any side effect");
  };
  Object.assign(client.student, { findUnique: unexpectedEffect, create: unexpectedEffect });
  Object.assign(client.classInfo, { findUnique: unexpectedEffect });
  const caller = createTRPCRouter(createUserRouter(unexpectedEffect, unexpectedEffect)).createCaller({
    prisma: client,
  });

  for (const email of [
    "",
    "student",
    "student@@usc.edu",
    "student@usc.edu,another@gmail.com",
    "student@gmail.com\r\nBcc:other@gmail.com",
  ]) {
    await assert.rejects(
      caller.sendLoginEmail({ email }),
      (error) => error instanceof TRPCError && error.code === "BAD_REQUEST",
    );
    await assert.rejects(
      caller.addWatchedClass({ ...signup, email }),
      (error) => error instanceof TRPCError && error.code === "BAD_REQUEST",
    );
  }
  assert.equal(effects, 0);
});

test("public signup inherits a saved phone for payment eligibility without persisting or revealing it", async (context) => {
  const fixture = createSignupFixture(context);
  const result = await fixture.caller().addWatchedClass(signup);
  assert.equal(result.showVenmoInfo, true);
  assert.equal(fixture.emails[0]?.showVenmoInfo, true);
  assert.equal(fixture.creates[0]?.data.phoneOverride, undefined);
  assert.equal("phoneOverride" in result && result.phoneOverride, null);
  assert.equal("notificationPhone" in result, false);
  assert.equal(JSON.stringify(result).includes("2135550100"), false);
  assert.equal(JSON.stringify(result).includes(student.verificationKey), false);
});

test("anonymous signup can reuse the saved default without an additional setup step", async (context) => {
  const fixture = createSignupFixture(context);
  const result = await fixture.caller().addWatchedClass({ ...signup, phone: "(213) 555-0100" });
  assert.equal(result.showVenmoInfo, true);
  assert.equal(result.paidId, section.paidId);
  assert.equal(fixture.emails[0]?.phoneSetupWatchId, undefined);
  assert.equal(fixture.creates[0]?.data.phoneOverride, undefined);
  assert.equal("phoneOverride" in result && result.phoneOverride, null);
});

test("a first or different phone on a public watch starts email alerts and directs only the owner to phone setup", async (context) => {
  const anotherStudent = {
    ...student,
    id: "another-student",
    email: "someone-else@example.com",
    verificationKey: "other-key",
  };
  for (const options of [{ savedPhone: null }, { savedPhone: "+12135550100" }, { accountPhone: "+12135550101" }]) {
    for (const caller of [undefined, anotherStudent]) {
      const fixture = createSignupFixture(context, options);
      const result = await fixture.caller(caller).addWatchedClass({ ...signup, phone: "(213) 555-0199" });

      assert.equal(result.alreadyWatching, false);
      assert.equal(result.email, student.email);
      assert.equal(result.isPaid, false);
      assert.equal(result.showVenmoInfo, false);
      assert.equal(result.paidId, "");
      assert.doesNotMatch(JSON.stringify(result), /21355501|verification-key|other-key/);
      assert.equal(fixture.creates.length, 1);
      assert.equal(fixture.creates[0]?.data.studentId, student.id);
      assert.equal(fixture.creates[0]?.data.phoneOverride, undefined);
      assert.equal(fixture.emails.length, 1);
      const [email] = fixture.emails;
      assert.equal(email?.email, student.email);
      assert.equal(email?.verificationKey, student.verificationKey);
      assert.equal(email?.phoneSetupWatchId, section.id);
      assert.equal(email?.showVenmoInfo, false);
      assert.doesNotMatch(JSON.stringify(email), /21355501|other-key/);
    }
  }
});

test("a public retry with a phone cannot edit an existing watch or resend an owner's setup link", async (context) => {
  const fixture = createSignupFixture(context);
  Object.assign(fixture.client.watchedSection, { findUnique: async () => section });
  const result = await fixture.caller().addWatchedClass({ ...signup, phone: "(213) 555-0199" });
  assert.equal("loginRequired" in result && result.loginRequired, true);
  assert.equal(result.showVenmoInfo, false);
  assert.equal(result.paidId, "");
  assert.equal(fixture.creates.length, 0);
  assert.equal(fixture.emails.length, 0);
});

test("a concurrent profile creation does not give the second signup permission to set a phone", async (context) => {
  const fixture = createSignupFixture(context, { savedPhone: null });
  let reads = 0;
  Object.assign(fixture.client.student, {
    findUnique: async () => (reads++ === 0 ? null : fixture.profile),
    create: async () => {
      throw Object.assign(new Error("Duplicate email"), { code: "P2002" });
    },
  });
  const result = await fixture.caller().addWatchedClass({ ...signup, phone: "(213) 555-0199" });
  assert.equal(result.paidId, "");
  assert.equal(fixture.creates[0]?.data.phoneOverride, undefined);
  assert.equal(fixture.emails[0]?.phoneSetupWatchId, section.id);
});

test("a concurrent watch insert uses the owner's existing alert and propagates unrelated collisions", async (context) => {
  const fixture = createSignupFixture(context, { savedPhone: null });
  let competingWatch: typeof section | null = null;
  Object.assign(fixture.client.watchedSection, {
    findUnique: async (args: Prisma.WatchedSectionFindUniqueArgs) => (args.include ? competingWatch : null),
    create: async () => {
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    },
  });
  const caller = fixture.caller(fixture.profile);
  await assert.rejects(caller.addWatchedClass(signup), /Unique constraint failed/);
  competingWatch = { ...section, isPaid: true };
  const result = await caller.addWatchedClass(signup);
  assert.equal(result.alreadyWatching, true);
  assert.equal(result.isPaid, true);
  assert.equal(result.paidId, section.paidId);
  assert.equal(fixture.emails.length, 0);
});

test("authenticated signup retains a supplied section override over account and sibling numbers", async (context) => {
  const fixture = createSignupFixture(context, { accountPhone: "+12135550101" });
  const result = await fixture.caller(fixture.profile).addWatchedClass({ ...signup, phone: "(213) 555-0199" });
  assert.equal(fixture.creates[0]?.data.phoneOverride, "+12135550199");
  assert.equal("phoneOverride" in result && result.phoneOverride, "+12135550199");
  assert.equal(result.showVenmoInfo, true);
});

test("first signup can save an explicit phone while a phone-less new profile remains email-only", async (context) => {
  const fixture = createSignupFixture(context, { newProfile: true, savedPhone: null });
  const result = await fixture.caller().addWatchedClass({ ...signup, phone: "(213) 555-0199" });
  assert.equal(fixture.studentCreates.length, 1);
  assert.equal(fixture.creates[0]?.data.phoneOverride, "+12135550199");
  assert.equal(result.showVenmoInfo, true);
  assert.equal(result.isVerifiedAccount, false);

  const phoneLess = createSignupFixture(context, { newProfile: true, savedPhone: null });
  const noPhoneResult = await phoneLess.caller().addWatchedClass(signup);
  assert.equal(phoneLess.creates[0]?.data.phoneOverride, undefined);
  assert.equal(noPhoneResult.showVenmoInfo, false);
});

test("authenticated profile and section queries expose the effective phone with explicit choices taking priority", async (context) => {
  const client = createTestClient(context);
  const profiles = [student, { ...student, phone: "+12135550101" }];
  const watches = [
    { ...section, NotificationSent: [] },
    { ...section, id: "override-watch", phoneOverride: "(213) 555-0102", NotificationSent: [] },
  ];
  Object.assign(client.watchedSection, {
    findMany: async (args: Prisma.WatchedSectionFindManyArgs) => {
      assert.equal(args.where?.studentId, student.id);
      return args.select?.phoneOverride ? [{ phoneOverride: "+12135550100", cancelledAt: null }] : watches;
    },
  });
  const router = createTRPCRouter(createUserRouter());
  for (const profile of profiles) {
    const caller = router.createCaller({ prisma: client, user: profile });
    const expectedDefault = profile.phone ?? "+12135550100";
    const info = await caller.getUserInfo();
    assert.equal(info.notificationPhone, expectedDefault);
    assert.equal(info.phone, profile.phone, "inferred defaults must not masquerade as stored account numbers");
    const results = await caller.getWatchedClasses();
    assert.equal(results[0]?.notificationPhone, expectedDefault);
    assert.equal(results[0]?.phoneOverride, null);
    assert.equal(results[1]?.notificationPhone, "+12135550102");
  }
  const anonymous = router.createCaller({ prisma: client });
  await assert.rejects(anonymous.getUserInfo(), (error) => error instanceof TRPCError && error.code === "UNAUTHORIZED");
  await assert.rejects(
    anonymous.getWatchedClasses(),
    (error) => error instanceof TRPCError && error.code === "UNAUTHORIZED",
  );
});

test("applying the default phone uses a saved sibling and refuses to clear numbers when none is valid", async (context) => {
  const client = createTestClient(context);
  const updates: Prisma.WatchedSectionUpdateManyArgs[] = [];
  let savedPhone: string | null = "+12135550100";
  Object.assign(client.watchedSection, {
    findMany: async () => (savedPhone ? [{ phoneOverride: savedPhone, cancelledAt: null }] : []),
    updateMany: async (args: Prisma.WatchedSectionUpdateManyArgs) => {
      updates.push(args);
      return { count: 1 };
    },
  });
  const caller = createTRPCRouter(createUserRouter()).createCaller({ prisma: client, user: student });
  await caller.setAccountLevelPhoneToAllSections();
  assert.deepEqual(updates, [
    { where: { studentId: student.id, cancelledAt: null }, data: { phoneOverride: "+12135550100" } },
  ]);
  savedPhone = "invalid";
  await assert.rejects(caller.setAccountLevelPhoneToAllSections(), /Add a valid phone number/);
  savedPhone = null;
  await assert.rejects(caller.setAccountLevelPhoneToAllSections(), /Add a valid phone number/);
  assert.equal(updates.length, 1, "missing or invalid fallback must never clear existing overrides");
});
