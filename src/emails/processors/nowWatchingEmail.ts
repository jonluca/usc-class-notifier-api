import sendEmail from "@app/email-sender";
import type { NowWatchingEmailProps } from "@/emails/NowWatchingEmail";
import NowWatchingEmail, { watchAccountUrl } from "@/emails/NowWatchingEmail";
import { buildVenmoPaymentUrl, formatSemester, VENMO_HANDLE } from "@/utils/venmoPayment";

export const nowWatchingEmail = async (props: NowWatchingEmailProps, deliverEmail = sendEmail) => {
  const { email, sectionEntry, classInfo } = props;
  const courseNumber = classInfo?.courseNumber || "Course";
  const details = `${courseNumber} · Section ${sectionEntry.section} · ${formatSemester(sectionEntry.semester)}`;
  const subject = props.phoneSetupWatchId ? `Add your phone number for ${details}` : `Watching ${details}`;
  let previewText = subject;
  if (props.phoneSetupWatchId) {
    previewText = `You are watching ${details}. To finish setting up text alerts, enter your phone number before paying.\n\n${watchAccountUrl(props)}`;
  } else if (props.showVenmoInfo) {
    previewText = [
      subject,
      `For optional text alerts, send $1.00 to ${VENMO_HANDLE} on Venmo with the payment note ${sectionEntry.paidId}.`,
      buildVenmoPaymentUrl(sectionEntry.paidId),
      `${props.isVerifiedAccount ? "View your dashboard" : "Verify your email to activate alerts"}\n${watchAccountUrl(props)}`,
    ].join("\n\n");
  }
  await deliverEmail({
    EmailTemplate: NowWatchingEmail(props),
    recipient: email,
    subject,
    previewText,
  });
};
