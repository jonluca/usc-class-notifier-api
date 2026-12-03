import { api } from "@/utils/api";
import { LinearProgress, TextField, Typography } from "@mui/material";
import React, { useMemo, useState } from "react";
import type { RouterOutputs } from "@/server/api";
import type { AgGridReactProps } from "ag-grid-react";
import dynamic from "next/dynamic";
import { getValidSemesters } from "@/utils/semester";
import { SettingEntry } from "@/components/SettingsEntry";
import { toast } from "react-toastify";
import PencilIcon from "@mui/icons-material/Edit";
import Close from "@mui/icons-material/Close";
import Save from "@mui/icons-material/Check";
import LinkIcon from "@mui/icons-material/Link";
import Cookies from "js-cookie";
import { cookieKey } from "@/server/auth";
import { buildPaymentHelpUrl, buildVenmoPaymentUrl, formatSemester, VENMO_HANDLE } from "@/utils/venmoPayment";
import { VenmoPaymentPanel } from "@/components/VenmoPaymentPanel";
import { formatPhoneNumberForDisplay, parsePhoneNumber, PHONE_NUMBER_ERROR } from "@/utils/phoneNumber";
import { watchedClassesQueryOptions } from "@/utils/queryOptions";
import { SectionSearch } from "./SectionSearch";
import { ChangeSectionButton } from "./ChangeSectionButton";
import { SendLoginEmail } from "./SendLoginEmail";
const WatchedClassesGrid = dynamic(() => import("./WatchedClassesGrid"), {
  ssr: false,
  loading: () => <LinearProgress aria-label="Loading watched classes table" />,
});
type Section = RouterOutputs["user"]["getWatchedClasses"][number];
type ColDef = AgGridReactProps<Section>["columnDefs"];
const defaultColDef: NonNullable<ColDef>[number] = {
  width: 130,
  sortable: true,
  filter: true,
};

const NotifyButton = ({ data }: { data: Section }) => {
  const utils = api.useUtils();
  const { mutateAsync, isPending } = api.user.continueReceivingNotificationsForSection.useMutation();
  const [currentYear] = useState(() => new Date().getFullYear());

  if (!data || !data.notified) {
    return null;
  }
  // check if it's in the past
  const semester = data.semester;
  if (semester) {
    const year = semester.slice(0, 4);
    // we could be smarter and do per semester but this is fine
    if (parseInt(year) < currentYear) {
      return null;
    }
  }
  const submit = async () => {
    await toast.promise(mutateAsync({ id: data.id }), {
      pending: "Re-notifying",
      success: "Re-notified",
      error: "Failed to re-notify",
    });
    await utils.user.getWatchedClasses.invalidate();
  };

  return (
    <button
      className="inline-flex py-1 items-center justify-center rounded-md bg-gray-900 px-3 text-sm font-medium text-gray-50 shadow-sm transition-colors hover:bg-gray-900/90 disabled:pointer-events-none disabled:opacity-50"
      disabled={isPending}
      onClick={submit}
    >
      Re-Notify
    </button>
  );
};

const StopWatchingButton = ({ data }: { data: Section }) => {
  const utils = api.useUtils();
  const { mutateAsync, isPending } = api.user.cancelWatchedClass.useMutation();
  const courseLabel = data.ClassInfo?.courseNumber || "this class";

  const submit = async () => {
    const didConfirm = window.confirm(
      `Stop watching ${courseLabel}, section ${data.section}? You will no longer receive alerts for it.`,
    );
    if (!didConfirm) {
      return;
    }

    await toast.promise(mutateAsync({ id: data.id }), {
      pending: "Stopping notifications",
      success: "Stopped watching",
      error: "Failed to stop watching",
    });
    await Promise.all([utils.user.getWatchedClasses.invalidate(), utils.user.getUserInfo.invalidate()]);
  };

  return (
    <button
      type="button"
      className="inline-flex items-center justify-center rounded-md border border-red-300 px-3 py-1 text-sm font-medium text-red-700 transition-colors hover:bg-red-50 disabled:pointer-events-none disabled:opacity-50"
      disabled={isPending}
      onClick={submit}
      aria-label={`Stop watching ${courseLabel}, section ${data.section}`}
    >
      Remove
    </button>
  );
};
const iconStyle = { fontSize: 14, cursor: "pointer" };

const PhoneOverride = ({ data, setup = false }: { data: Section; setup?: boolean }) => {
  const [isEdit, setIsEdit] = useState(setup);
  const [phone, setPhone] = useState(setup ? data.phoneOverride || "" : data.notificationPhone || "");
  const utils = api.useUtils();
  const { mutate, isPending } = api.user.changePhoneNumberForSection.useMutation({
    onSuccess: async () => {
      await Promise.all([utils.user.getWatchedClasses.invalidate(), utils.user.getUserInfo.invalidate()]);
      setIsEdit(false);
      toast.success(`Phone number saved for section ${data.section}.`);
    },
    onError: () => toast.error("Could not save the phone number. Please try again."),
  });

  if (isEdit) {
    return (
      <form
        className={`flex items-center gap-2 ${setup ? "flex-wrap" : ""}`}
        onSubmit={(event) => {
          event.preventDefault();
          if (isPending) {
            return;
          }
          const parsedPhone = parsePhoneNumber(phone);
          if (!parsedPhone) {
            toast.error(PHONE_NUMBER_ERROR);
            return;
          }
          mutate({ id: data.id, phoneNumber: parsedPhone });
        }}
      >
        <input
          type="tel"
          aria-label={`Phone number for section ${data.section}`}
          placeholder="Phone number"
          autoComplete="tel"
          inputMode="tel"
          maxLength={35}
          required
          disabled={isPending}
          className={setup ? "rounded-lg border border-gray-400 px-3 py-2" : "min-w-0 flex-1 border-b"}
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
        />
        <button
          type="submit"
          aria-label={`Save phone number for section ${data.section}`}
          disabled={isPending}
          className={setup ? "rounded-lg bg-gray-900 px-4 py-2 font-semibold text-white disabled:opacity-50" : ""}
        >
          {setup ? isPending ? "Saving…" : "Save phone number" : <Save sx={iconStyle} />}
        </button>
        {!setup && (
          <button type="button" aria-label="Cancel phone edit" disabled={isPending} onClick={() => setIsEdit(false)}>
            <Close sx={iconStyle} />
          </button>
        )}
      </form>
    );
  }
  return (
    <span className={`flex h-full gap-2 items-center ${setup ? "flex-wrap" : ""}`}>
      <span>
        {setup && "Saved "}
        {data.notificationPhone ? formatPhoneNumberForDisplay(data.notificationPhone) : ""}
      </span>
      <button
        type="button"
        aria-label={`Edit phone number for section ${data.section}`}
        onClick={() => {
          setPhone(data.notificationPhone || "");
          setIsEdit(true);
        }}
      >
        <PencilIcon sx={iconStyle} />
      </button>
      {setup && !data.isPaid && (
        <>
          {hasValidPaymentNote(data.paidId) && (
            <a
              className="font-semibold underline"
              href={buildVenmoPaymentUrl(data.paidId)}
              target="_blank"
              rel="noopener noreferrer"
            >
              Pay {VENMO_HANDLE} $1.00 on Venmo
            </a>
          )}
          <a className="font-semibold underline" href={`#payment-${data.id}`}>
            View payment instructions
          </a>
        </>
      )}
    </span>
  );
};

const isCurrentPaymentSemester = (semester: string) => getValidSemesters().includes(semester);
const hasValidPaymentNote = (paidId: string) => /^\d{8}$/.test(paidId);

const PaymentNoteCell = ({ data }: { data: Section }) => {
  if (!data) {
    return null;
  }

  const isCurrentSemester = isCurrentPaymentSemester(data.semester);
  const validPaymentNote = hasValidPaymentNote(data.paidId);
  const helpUrl = buildPaymentHelpUrl({
    paidId: data.paidId,
    section: data.section,
    semester: data.semester,
    courseNumber: data.ClassInfo?.courseNumber,
  });

  return (
    <span className="flex h-full items-center gap-2">
      <span className="font-mono text-xs font-semibold tracking-wide">
        {validPaymentNote ? data.paidId : "Unavailable"}
      </span>
      {data.isPaid ? (
        <span className="rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-bold text-green-800">Paid</span>
      ) : isCurrentSemester && validPaymentNote ? (
        <a
          className="inline-flex items-center gap-1 rounded-full bg-gray-900 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-gray-700"
          href={buildVenmoPaymentUrl(data.paidId)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Pay ${VENMO_HANDLE} $1 for section ${data.section}`}
        >
          Pay {VENMO_HANDLE} $1
          <LinkIcon sx={{ fontSize: 12 }} />
        </a>
      ) : isCurrentSemester ? (
        <a
          className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900 underline"
          href={helpUrl}
          aria-label={`Get payment help for section ${data.section}`}
        >
          Get help
        </a>
      ) : (
        <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-bold text-gray-500">Expired</span>
      )}
    </span>
  );
};

const LegacyPaymentHelpCard = ({ data }: { data: Section }) => {
  const helpUrl = buildPaymentHelpUrl({
    paidId: data.paidId,
    section: data.section,
    semester: data.semester,
    courseNumber: data.ClassInfo?.courseNumber,
  });

  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-2xl border border-amber-300 bg-white p-4 text-gray-900 shadow-sm">
      <div>
        <p className="text-sm font-bold text-amber-900">Payment note needs to be updated</p>
        <p className="text-xs text-gray-600">
          {data.ClassInfo?.courseNumber ? `${data.ClassInfo.courseNumber} · ` : ""}Section {data.section} ·{` `}
          {formatSemester(data.semester)}
        </p>
      </div>
      <p className="text-sm leading-6">
        This section has an older payment reference that Venmo cannot safely match. Do not send a payment using the old
        reference.
      </p>
      <a
        className="inline-flex min-h-11 items-center justify-center rounded-lg bg-gray-900 px-4 py-2.5 text-center font-bold text-white hover:bg-gray-700"
        href={helpUrl}
      >
        Recover a payment or get an updated note
      </a>
    </article>
  );
};

const columns = [
  // { headerName: "Department", field: "ClassInfo.department" },
  { headerName: "Section", field: "section", width: 100 },
  { headerName: "Course", field: "ClassInfo.courseNumber", width: 120 },
  { headerName: "Semester", field: "semester", initialSort: "desc", width: 137 },
  { headerName: "Notified", field: "notified", width: 90, filter: false },
  { headerName: "Payment note", field: "paidId", width: 220, cellRenderer: PaymentNoteCell },
  { headerName: "Phone", field: "notificationPhone", cellRenderer: PhoneOverride, width: 160 },
  { headerName: "Paid", field: "isPaid", width: 80, filter: false },
  { headerName: "Notify", field: "notified", cellRenderer: NotifyButton },
  {
    headerName: "Actions",
    cellRenderer: StopWatchingButton,
    width: 120,
    sortable: false,
    filter: false,
  },
] satisfies NonNullable<ColDef>;

const EditPhoneGlobal = () => {
  const { data: userInfo } = api.user.getUserInfo.useQuery();

  const [isEdit, setIsEdit] = useState(false);
  const [phone, setPhone] = useState(userInfo?.notificationPhone || "");
  const { mutateAsync } = api.user.changePhoneNumberForAccount.useMutation();
  const utils = api.useUtils();

  if (isEdit) {
    return (
      <span className={"flex items-center gap-2"}>
        <Close sx={iconStyle} onClick={() => setIsEdit(false)} />
        <Save
          sx={iconStyle}
          onClick={async () => {
            const parsedPhone = parsePhoneNumber(phone);
            if (!parsedPhone) {
              toast.error(PHONE_NUMBER_ERROR);
              return;
            }
            await toast.promise(mutateAsync({ phoneNumber: parsedPhone }), {
              pending: "Saving",
              success: "Saved",
              error: "Failed to save",
            });
            await Promise.all([utils.user.getUserInfo.invalidate(), utils.user.getWatchedClasses.invalidate()]);
            setIsEdit(false);
          }}
        />
        <input
          type="tel"
          aria-label="Account phone number"
          autoComplete="tel"
          inputMode="tel"
          maxLength={35}
          value={phone}
          className="w-full h-12 px-4 text-sm text-gray-900 placeholder-gray-500 bg-gray-100 border-2 border-gray-100 rounded-lg"
          onChange={(e) => {
            setPhone(e.target.value);
          }}
        />
      </span>
    );
  }

  if (!userInfo) {
    return null;
  }
  return (
    <span className={"flex h-full gap-2 items-center"}>
      {userInfo.notificationPhone ? formatPhoneNumberForDisplay(userInfo.notificationPhone) : ""}
      <PencilIcon
        sx={iconStyle}
        onClick={() => {
          setPhone(userInfo.notificationPhone || "");
          setIsEdit(true);
        }}
      />
    </span>
  );
};

const AdminEmailSetter = () => {
  const [email, setEmail] = useState("");
  const { mutateAsync } = api.admin.getUserKey.useMutation();
  const utils = api.useUtils();

  return (
    <div className="flex flex-col items-center gap-4 bg-gray-100 rounded-xl p-2 w-[400px]">
      <Typography variant="body2" className="font-bold text-neutral-400 text-xs ml-4 -mb-3 w-full">
        Email
      </Typography>
      <TextField
        className={`flex w-full bg-white rounded-xl`}
        size="small"
        variant="outlined"
        sx={{
          ".MuiOutlinedInput-notchedOutline": { border: 0 },
          ".MuiOutlinedInput-root": { paddingY: 0.3 },
          ".MuiInputBase-input": { fontSize: 16, fontWeight: "bold" },
        }}
        placeholder={"Email"}
        onChange={(e) => {
          // Ensure the length isn't over 35 characters
          if (e.target.value.length > 35) {
            return;
          }
          setEmail(e.target.value);
        }}
        onKeyDown={async (e) => {
          // Handle enter key
          if (e.key === "Enter") {
            const data = await mutateAsync({ email });
            if (!data) {
              alert("No user found");
              return;
            }
            // set document.cookie of key to users verification key and refresh all

            Cookies.set(cookieKey, data.verificationKey, {
              path: "/",
            });
            await utils.invalidate();

            return;
          }
        }}
        value={email}
      />
    </div>
  );
};
export default function Dashboard({
  isAdmin,
  didSucceedInWatchingSection,
  section,
  phoneFor,
}: {
  didSucceedInWatchingSection?: boolean;
  section?: string;
  isAdmin?: boolean;
  phoneFor?: string;
}) {
  const { data: hasUser } = api.user.hasUser.useQuery();
  const { data, isLoading, isError, refetch } = api.user.getWatchedClasses.useQuery(undefined, {
    ...watchedClassesQueryOptions,
    enabled: Boolean(hasUser),
  });
  const { data: userInfo } = api.user.getUserInfo.useQuery(undefined, { enabled: Boolean(hasUser) });
  const [showOldSemesters, setShowOldSemesters] = useState(false);
  const { mutateAsync, isPending } = api.user.setAccountLevelPhoneToAllSections.useMutation();
  const utils = api.useUtils();
  const currentSemesters = useMemo(() => new Set(getValidSemesters()), []);

  const setAccountLevelPhoneToAllSections = async () => {
    await toast.promise(mutateAsync(), {
      pending: "Setting phone number",
      success: "Set phone number",
      error: "Failed to set phone number",
    });
    await utils.user.getWatchedClasses.invalidate();
  };
  const filteredData = useMemo(() => {
    if (showOldSemesters) {
      return data || [];
    }
    return data?.filter((section) => currentSemesters.has(section.semester)) || [];
  }, [currentSemesters, data, showOldSemesters]);
  const unpaidCurrentSections = useMemo(
    () =>
      data?.filter((watchedSection) => !watchedSection.isPaid && currentSemesters.has(watchedSection.semester)) || [],
    [currentSemesters, data],
  );

  const matchingSection = data?.find((s) => s.id === section);
  const phoneSection = phoneFor ? data?.find((s) => s.id === phoneFor && currentSemesters.has(s.semester)) : null;
  if (hasUser === false) {
    return (
      <div className="space-y-6 py-8">
        <h1 className="text-3xl font-bold">Your class alerts</h1>
        {phoneFor && <p>Open the setup link in your signup email to add your phone number.</p>}
        <SendLoginEmail />
        <SectionSearch />
      </div>
    );
  }
  return (
    <div className={"flex flex-col h-full py-4 gap-4"}>
      {isLoading && <LinearProgress />}
      {isAdmin && <AdminEmailSetter />}
      {userInfo && <h1>Welcome, {userInfo.email}</h1>}
      {hasUser && phoneFor && !data && isError && (
        <p role="alert">
          Could not load your section.{" "}
          <button type="button" className="underline" onClick={() => void refetch()}>
            Try again
          </button>
        </p>
      )}
      {hasUser && phoneFor && data && (
        <section className="space-y-3 rounded-2xl border border-gray-300 p-4 sm:p-5">
          {phoneSection ? (
            <>
              <h2 className="text-2xl font-bold">
                Set up text alerts for {phoneSection.ClassInfo?.courseNumber} section {phoneSection.section}
              </h2>
              <p>
                Enter the number where you want to receive availability texts for{" "}
                {formatSemester(phoneSection.semester)}.
              </p>
              <PhoneOverride key={phoneSection.id} data={phoneSection} setup />
            </>
          ) : (
            <p role="status">This section is no longer on your list of current alerts.</p>
          )}
        </section>
      )}
      <div className="rounded-2xl border border-gray-200 p-4 sm:p-5">
        <SectionSearch />
      </div>
      {section && (
        <>
          {didSucceedInWatchingSection ? (
            <div className={"flex flex-col bg-green-200 rounded-lg p-1 w-fit"}>
              <div className="space-y-2 ">
                <h1 className="text-3xl font-bold">Success</h1>
                <p className="max-w-md">
                  You will continue receiving notifications for{" "}
                  {matchingSection?.ClassInfo?.courseNumber || "this class"}
                </p>
              </div>
            </div>
          ) : (
            <div className={"flex flex-col justify-center bg-red-200 rounded-lg p-1 w-fit"}>
              <div className={"text-xl"}>Error</div>
              There was an issue watching section - please reach out to usc-schedule-helper@jonlu.ca for more help:{" "}
              {section}
            </div>
          )}
        </>
      )}
      {userInfo && (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2">
              Default phone: <EditPhoneGlobal />
            </div>
            {userInfo.notificationPhone && (
              <button
                className="inline-flex py-1 items-center justify-center rounded-md bg-gray-900 px-3 text-sm font-medium text-gray-50 shadow-sm transition-colors hover:bg-gray-900/90 disabled:pointer-events-none disabled:opacity-50"
                disabled={isPending}
                onClick={setAccountLevelPhoneToAllSections}
              >
                Use for all classes
              </button>
            )}
          </div>
          {userInfo.notificationPhone && !parsePhoneNumber(userInfo.phone || "") && (
            <p className="text-sm text-gray-600">
              Using a number saved on another section. You can set a different default above.
            </p>
          )}
        </div>
      )}
      <div className={"flex"}>
        <SettingEntry
          checked={showOldSemesters}
          onChange={() => setShowOldSemesters(!showOldSemesters)}
          title="Show Old Semesters"
          subtitle="Show classes from previous semesters"
        />
      </div>

      {filteredData.some((entry) => entry.isPaid && currentSemesters.has(entry.semester)) && (
        <section className="rounded-2xl border border-gray-200 p-4 sm:p-5" aria-labelledby="paid-alerts-heading">
          <h2 id="paid-alerts-heading" className="text-2xl font-bold">
            Your paid text alerts
          </h2>
          <p className="mt-1 text-sm leading-6 text-gray-600">
            Paid for the wrong section? Move your payment to another section in the same semester before your first
            availability text is sent.
          </p>
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            {filteredData
              .filter((entry) => entry.isPaid && currentSemesters.has(entry.semester))
              .map((entry) => (
                <article key={entry.id} className="flex flex-col items-start gap-2 rounded-xl bg-gray-50 p-4">
                  <h3 className="font-semibold">
                    {entry.ClassInfo?.courseNumber || "Class"} · Section {entry.section}
                  </h3>
                  <p className="text-sm text-gray-600">{formatSemester(entry.semester)} · Paid</p>
                  {!entry.notificationPhone && (
                    <p className="text-sm font-semibold text-amber-800">
                      Add your phone number above to receive paid text alerts for this section.
                    </p>
                  )}
                  <p className="text-sm text-gray-700">
                    {entry.canChangeSection
                      ? "No availability text sent yet. Your payment can move with you."
                      : entry.changeSectionUnavailableReason}
                  </p>
                  <ChangeSectionButton section={entry} />
                </article>
              ))}
          </div>
        </section>
      )}

      {unpaidCurrentSections.length > 0 && (
        <section
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:p-5"
          aria-labelledby="text-payment-heading"
        >
          <div className="mb-4 max-w-3xl space-y-1">
            <p className="text-xs font-bold uppercase tracking-wider text-[#990000]">Optional text notifications</p>
            <h2 id="text-payment-heading" className="text-2xl font-bold tracking-tight text-gray-950">
              Activate texts for each section
            </h2>
            <p className="text-sm leading-6 text-gray-700">
              Email availability alerts are free. Text alerts cost $1 per section per semester, and each section has its
              own required 8-digit payment note.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {unpaidCurrentSections.map((watchedSection) => {
              const hasPhoneNumber = Boolean(watchedSection.notificationPhone);

              return (
                <div
                  id={`payment-${watchedSection.id}`}
                  key={watchedSection.id}
                  className="flex min-w-0 flex-col gap-2"
                >
                  {!hasPhoneNumber && (
                    <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800">
                      Add your phone number above before paying so this section can send text alerts.
                    </p>
                  )}
                  {hasValidPaymentNote(watchedSection.paidId) ? (
                    <VenmoPaymentPanel
                      courseNumber={watchedSection.ClassInfo?.courseNumber}
                      paidId={watchedSection.paidId}
                      section={watchedSection.section}
                      semester={watchedSection.semester}
                      showQr
                    />
                  ) : (
                    <LegacyPaymentHelpCard data={watchedSection} />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div style={{ height: "600px", width: "100%" }}>
        <WatchedClassesGrid
          key={`${userInfo?.id}`}
          loading={isLoading}
          rowData={filteredData}
          columnDefs={columns}
          defaultColDef={defaultColDef}
        />
      </div>
    </div>
  );
}
