import React, { useEffect, useState, useSyncExternalStore } from "react";
import { initExtension } from "@/extension/extension";
import { AppContext, context, useScheduleHelperContext } from "@/extension/context";
import { CssBaseline } from "@mui/material";
import { CacheProvider } from "@emotion/react";
import createCache from "@emotion/cache";
import NotificationModal from "@/extension/notification";
import FinalExamsModal from "@/extension/finalExamsModal";
import { useFinalExamsModalOpen } from "@/extension/finalExamsButton";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { trpc, trpcClient } from "@/extension/data";
import { ToastContainer } from "react-toastify";
import {
  darkModeStorage,
  extensionEnabledStorage,
  showConflictsStorage,
  showUnitsStorage,
  showWeekPreviewStorage,
  useStorageItem,
} from "@/extension/storage";
import { WeekPreview, isTopFrame, shouldShowWeekPreview } from "@/extension/WeekPreview";
import { shouldEnableDarkMode } from "@/extension/darkMode";
import { getCurrentTerm } from "@/extension/getCurrentTerm";
import { resetScheduleLoad, subscribeToScheduleTerm } from "@/extension/scheduleSource";

const LOCATION_CHANGE_EVENT = "usc-schedule-helper:locationchange";

type HistoryMethodName = "pushState" | "replaceState";
type HistoryMethod = History["pushState"];

function useLocationHref() {
  const [href, setHref] = useState(() => window.location.href);

  useEffect(() => {
    const updateHref = () => {
      const nextHref = window.location.href;
      setHref((currentHref) => (currentHref === nextHref ? currentHref : nextHref));
    };

    const patchHistoryMethod = (methodName: HistoryMethodName) => {
      const originalMethod: HistoryMethod = window.history[methodName];
      const callOriginalMethod = originalMethod.bind(window.history);

      const patchedHistoryMethod: HistoryMethod = (...args) => {
        const result = callOriginalMethod(...args);
        window.dispatchEvent(new Event(LOCATION_CHANGE_EVENT));
        return result;
      };
      window.history[methodName] = patchedHistoryMethod;

      return () => {
        window.history[methodName] = originalMethod;
      };
    };

    const restorePushState = patchHistoryMethod("pushState");
    const restoreReplaceState = patchHistoryMethod("replaceState");

    window.addEventListener(LOCATION_CHANGE_EVENT, updateHref);
    window.addEventListener("popstate", updateHref);
    window.addEventListener("hashchange", updateHref);

    return () => {
      restorePushState();
      restoreReplaceState();
      window.removeEventListener(LOCATION_CHANGE_EVENT, updateHref);
      window.removeEventListener("popstate", updateHref);
      window.removeEventListener("hashchange", updateHref);
    };
  }, []);

  return href;
}

const Providers = ({ children }: { children: React.ReactNode }) => {
  const [queryClient] = useState(() => new QueryClient());
  const [styleCache] = useState(() =>
    createCache({
      key: "wxt-mui-cache",
      prepend: true,
      container: document.head ?? document.documentElement,
    }),
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <CacheProvider value={styleCache}>
          <AppContext.Provider value={context}>{children}</AppContext.Provider>
        </CacheProvider>
      </QueryClientProvider>
    </trpc.Provider>
  );
};

const ExtensionLogic = () => {
  const [enabled, , enabledLoaded] = useStorageItem(extensionEnabledStorage, true);
  const [showConflicts, , showConflictsLoaded] = useStorageItem(showConflictsStorage, true);
  const [showUnits, , showUnitsLoaded] = useStorageItem(showUnitsStorage, true);
  const [darkMode, , darkModeLoaded] = useStorageItem(darkModeStorage, false);
  // Read here rather than passed through initExtension, so turning it on or off never re-runs the extension.
  const [showWeekPreview, , showWeekPreviewLoaded] = useStorageItem(showWeekPreviewStorage, true);
  const href = useLocationHref();
  const termId = useSyncExternalStore(subscribeToScheduleTerm, getCurrentTerm);
  const selectedClass = useScheduleHelperContext((state) => state.selectedClass);
  const finalExamsOpen = useFinalExamsModalOpen();

  // Drop the shared request even if the next page has no calendar consumers. Keep it across display changes.
  useEffect(() => resetScheduleLoad, [enabled, href, termId]);

  useEffect(() => {
    if (!enabledLoaded || !showConflictsLoaded || !showUnitsLoaded || !darkModeLoaded) {
      return;
    }

    return initExtension({
      enabled,
      showConflicts,
      showUnits,
      darkMode,
    });
  }, [
    darkMode,
    darkModeLoaded,
    enabled,
    enabledLoaded,
    href,
    termId,
    showConflicts,
    showConflictsLoaded,
    showUnits,
    showUnitsLoaded,
  ]);

  return (
    <>
      {selectedClass && <NotificationModal />}
      {finalExamsOpen && enabled && <FinalExamsModal />}
      {enabledLoaded &&
        showWeekPreviewLoaded &&
        darkModeLoaded &&
        shouldShowWeekPreview({ enabled, showWeekPreview, href, topFrame: isTopFrame() }) && (
          <WeekPreview key={termId} darkMode={shouldEnableDarkMode({ enabled, darkMode }, href)} href={href} />
        )}
    </>
  );
};

const ExtensionView = () => {
  useEffect(() => {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() {
      window.dataLayer.push(arguments); // oxlint-disable-line
    };
    window.gtag("js", new Date());
  }, []);
  return (
    <Providers>
      <CssBaseline />
      <ToastContainer />
      <ExtensionLogic />
    </Providers>
  );
};

export default ExtensionView;
