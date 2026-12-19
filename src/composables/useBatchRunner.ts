import { useI18n } from "vue-i18n";
import { createPendingItem, usePendingStore } from "@/stores/pending";
import { useSettingStore } from "@/stores/setting";
import { useHistoryStore } from "@/stores/history";
import { useVideoStore } from "@/stores/video";
import { useDownloadLauncher } from "@/composables/useDownloadLauncher";
import { clampBatchConcurrency, runWithConcurrency } from "@/utils/massLinks";
import type { MassLinkItem } from "@/types";

export interface BatchRunOptions {
  quick: boolean;
  instantQueue: boolean;
  fastPlaylist: boolean;
}

export interface BatchRunSummary {
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  incompletePlaylists: number;
  abortedReason?: "missing-directory" | "missing-ffmpeg";
}

/**
 * Parallel mass-link runner supporting concurrent metadata parsing, instant direct queueing,
 * cancellation, and zero-loss recovery/retry of failed URLs.
 */
export const useBatchRunner = () => {
  const { t } = useI18n();
  const settingStore = useSettingStore();
  const videoStore = useVideoStore();
  const pendingStore = usePendingStore();
  const historyStore = useHistoryStore();
  const { launchDownload, launchDirectUrl } = useDownloadLauncher();

  const running = ref(false);
  const items = ref<MassLinkItem[]>([]);
  const incompletePlaylists = ref(0);
  const lastOptions = ref<BatchRunOptions>({
    quick: false,
    instantQueue: false,
    fastPlaylist: false,
  });

  let activeController: AbortController | null = null;

  const totalCount = computed(() => items.value.length);
  const succeededCount = computed(
    () => items.value.filter((item) => item.status === "ready" || item.status === "queued").length,
  );
  const failedCount = computed(() => items.value.filter((item) => item.status === "failed").length);
  const cancelledCount = computed(
    () => items.value.filter((item) => item.status === "cancelled").length,
  );
  const processedCount = computed(
    () =>
      items.value.filter((item) => item.status !== "pending" && item.status !== "parsing").length,
  );
  const progressPercent = computed(() =>
    totalCount.value > 0 ? Math.round((processedCount.value / totalCount.value) * 100) : 0,
  );
  const failedOrCancelledUrls = computed(() =>
    items.value
      .filter((item) => item.status === "failed" || item.status === "cancelled")
      .map((item) => item.url),
  );

  const cancelBatch = (): void => {
    activeController?.abort();
  };

  const clearResults = (): void => {
    if (running.value) return;
    items.value = [];
    incompletePlaylists.value = 0;
  };

  const processIndices = async (
    indices: number[],
    options: BatchRunOptions,
  ): Promise<BatchRunSummary> => {
    const controller = new AbortController();
    activeController = controller;
    running.value = true;
    lastOptions.value = { ...options };

    let abortedReason: "missing-directory" | "missing-ffmpeg" | undefined;
    const customArgs = options.quick
      ? settingStore.quickCustomArgs || settingStore.defaultCustomArgs
      : settingStore.defaultCustomArgs;
    const concurrency =
      options.quick && options.instantQueue
        ? 4
        : clampBatchConcurrency(settingStore.batchConcurrency);

    try {
      await runWithConcurrency(
        indices,
        concurrency,
        async (itemIndex) => {
          if (controller.signal.aborted) return;
          const entry = items.value[itemIndex];
          if (!entry) return;
          entry.status = "parsing";
          entry.error = undefined;

          if (options.quick && options.instantQueue) {
            const launchResult = await launchDirectUrl(entry.url);
            if (launchResult === "started" || launchResult === "queued") {
              entry.status = "queued";
              historyStore.add(entry.url);
            } else if (launchResult === "missing-directory" || launchResult === "missing-ffmpeg") {
              entry.status = "failed";
              entry.error = t(
                launchResult === "missing-directory"
                  ? "detail.setDownloadDirFirst"
                  : "errors.err_ffmpeg_not_installed",
              );
              abortedReason = launchResult;
              controller.abort();
            } else {
              entry.status = "failed";
              entry.error = t("detail.startDownloadFailed");
            }
            return;
          }

          let lastFetchError = "";
          const fetchedData = await videoStore.fetchVideoInfo(entry.url, {
            silent: true,
            fastPlaylist: !options.quick && options.fastPlaylist,
            customArgs,
            onError: (message) => {
              lastFetchError = message;
            },
          });

          if (!fetchedData) {
            entry.status = "failed";
            entry.error = lastFetchError || t("home.quickPrepareFailed");
            return;
          }

          entry.title = fetchedData.videoInfo.title || entry.url;
          historyStore.add(entry.url, fetchedData.videoInfo.title);

          if (options.quick) {
            const launchResult = await launchDownload(createPendingItem(fetchedData, true));
            if (launchResult === "started" || launchResult === "queued") {
              entry.status = "queued";
              if (fetchedData.playlistIncomplete) incompletePlaylists.value += 1;
            } else if (launchResult === "missing-directory" || launchResult === "missing-ffmpeg") {
              entry.status = "failed";
              entry.error = t(
                launchResult === "missing-directory"
                  ? "detail.setDownloadDirFirst"
                  : "errors.err_ffmpeg_not_installed",
              );
              abortedReason = launchResult;
              controller.abort();
            } else {
              entry.status = "failed";
              entry.error = t("detail.startDownloadFailed");
            }
          } else {
            pendingStore.add(fetchedData, { activate: false });
            entry.status = "ready";
            if (fetchedData.playlistIncomplete) incompletePlaylists.value += 1;
          }
        },
        controller.signal,
      );

      for (const entry of items.value) {
        if (entry.status === "pending") {
          entry.status = "cancelled";
        }
      }
    } finally {
      running.value = false;
      if (activeController === controller) {
        activeController = null;
      }
    }

    return {
      total: items.value.length,
      succeeded: succeededCount.value,
      failed: failedCount.value,
      cancelled: cancelledCount.value,
      incompletePlaylists: incompletePlaylists.value,
      abortedReason,
    };
  };

  const startBatch = async (
    urls: readonly string[],
    options: BatchRunOptions,
  ): Promise<BatchRunSummary> => {
    incompletePlaylists.value = 0;
    items.value = urls.map((url) => ({ url, status: "pending" }));
    const indices = items.value.map((_, index) => index);
    return processIndices(indices, options);
  };

  const retryFailed = async (): Promise<BatchRunSummary | null> => {
    if (running.value) return null;
    const retryIndices: number[] = [];
    items.value.forEach((item, index) => {
      if (item.status === "failed" || item.status === "cancelled") {
        item.status = "pending";
        item.error = undefined;
        retryIndices.push(index);
      }
    });
    if (retryIndices.length === 0) return null;
    return processIndices(retryIndices, lastOptions.value);
  };

  return {
    running,
    items,
    totalCount,
    succeededCount,
    failedCount,
    cancelledCount,
    processedCount,
    progressPercent,
    failedOrCancelledUrls,
    startBatch,
    retryFailed,
    cancelBatch,
    clearResults,
  };
};
