import { cookieKey } from "@/server/auth";
import { prisma } from "@/server/db";
import { setCookie } from "@/server/utils/cookie";
import dayjs from "dayjs";
import type { GetServerSidePropsContext, GetServerSidePropsResult } from "next";

const findStudentByKey = (key: string): Promise<{ validAccount: boolean } | null> =>
  prisma.student.findUnique({
    where: { verificationKey: key },
    select: { validAccount: true },
  });

export async function loadDashboardPageProps(
  { query, res }: Pick<GetServerSidePropsContext, "query" | "res">,
  findStudent = findStudentByKey,
): Promise<GetServerSidePropsResult<{ phoneFor?: string }>> {
  const key = Array.isArray(query.key) ? query.key[0] : query.key;
  const phoneFor = Array.isArray(query.phoneFor) ? undefined : query.phoneFor;
  const props = phoneFor ? { phoneFor } : {};
  if (!key) {
    return { props };
  }

  const student = await findStudent(key);

  if (!student) {
    return { props: {} };
  }

  setCookie(res, cookieKey, key, {
    expires: dayjs().add(1, "year").toDate(),
    httpOnly: false,
    path: "/",
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });

  // Older "Now Watching" emails linked straight to the dashboard. Route
  // unverified recipients through verification so those existing links can
  // activate notifications too.
  if (!student.validAccount) {
    const params = new URLSearchParams({ key });
    if (phoneFor) {
      params.set("phoneFor", phoneFor);
    }
    return {
      redirect: {
        destination: `/verify?${params}`,
        permanent: false,
      },
    };
  }

  // Reload without the credential in the address bar. The cookie is already
  // present before any user-specific query can run.
  return {
    redirect: {
      destination: phoneFor ? `/dashboard?${new URLSearchParams({ phoneFor })}` : "/dashboard",
      permanent: false,
    },
  };
}
