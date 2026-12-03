import sendEmail from "@app/email-sender";
import type { NowWatchingEmailProps } from "@/emails/NowWatchingEmail";
import NowWatchingEmail, { watchAccountUrl } from "@/emails/NowWatchingEmail";
import { formatSemester } from "@/utils/venmoPayment";

export const nowWatchingEmail = async (props: NowWatchingEmailProps, deliverEmail = sendEmail) => {
  const { email, sectionEntry, classInfo } = props;
  const courseNumber = classInfo?.courseNumber || "Course";
  const details = `${courseNumber} · Section ${sectionEntry.section} · ${formatSemester(sectionEntry.semester)}`;
  const subject = props.phoneSetupWatchId ? `Add your phone number for ${details}` : `Watching ${details}`;
  await deliverEmail({
    EmailTemplate: NowWatchingEmail(props),
    recipient: email,
    subject,
    previewText: props.phoneSetupWatchId
      ? `You are watching ${details}. To finish setting up text alerts, enter your phone number before paying.\n\n${watchAccountUrl(props)}`
      : subject,
  });
};
