<script setup lang="ts">
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useI18n } from "vue-i18n";
import { useSettingStore } from "@/stores/setting";
import { useDownloadStore } from "@/stores/download";
import { useHistoryStore } from "@/stores/history";
import { usePendingStore } from "@/stores/pending";
import { useBatchRunner, type BatchRunSummary } from "@/composables/useBatchRunner";
import {
  MAX_BATCH_CONCURRENCY,
  MIN_BATCH_CONCURRENCY,
  extractUrlsFromText,
  filterMassUrls,
  summarizeDomains,
} from "@/utils/massLinks";
import type { MassLinkItem } from "@/types";

const batchInput = defineModel<string>("batchInput", { required: true });
const fastPlaylist = defineModel<boolean>("fastPlaylist", { required: true });

const props = defineProps<{
  disabled?: boolean;
}>();

const emit = defineEmits<{
  settings: [];
  openPending: [];
  openDownloads: [];
  runningChange: [running: boolean];
}>();

const { t } = useI18n();
const settingStore = useSettingStore();
const downloadStore = useDownloadStore();
const historyStore = useHistoryStore();
const pendingStore = usePendingStore();
const batchRunner = useBatchRunner();

const fileInputRef = ref<HTMLInputElement | null>(null);
const isDragging = ref(false);
const showFilters = ref(false);
const includeFilter = ref("");
const excludeFilter = ref("");
const consoleFilter = ref<"all" | "failed" | "done">("all");
const PREVIEW_LIMIT = 150;

watch(
  () => batchRunner.running.value,
  (isRunning) => emit("runningChange", isRunning),
);

const isBusy = computed(() => Boolean(props.disabled) || batchRunner.running.value);
const isQuick = computed(() => settingStore.homeDownloadBehavior === "quick");

const concurrencyOptions = Array.from(
  { length: MAX_BATCH_CONCURRENCY - MIN_BATCH_CONCURRENCY + 1 },
  (_, index) => {
    const value = MIN_BATCH_CONCURRENCY + index;
    return { label: String(value), value };
  },
);

const extracted = computed(() =>
  extractUrlsFromText(batchInput.value, {
    normalizeYouTubeWatch: settingStore.batchNormalizeYoutubeWatch,
  }),
);

const existingUrlSet = computed<Set<string>>(() => {
  const known = new Set<string>();
  for (const task of downloadStore.tasks) {
    if (task.status !== "error" && task.status !== "cancelled") {
      known.add(task.url);
    }
  }
  for (const url of historyStore.urls) {
    known.add(url);
  }
  return known;
});

const filtered = computed(() =>
  filterMassUrls(extracted.value.urls, {
    include: includeFilter.value,
    exclude: excludeFilter.value,
    skipUrls: settingStore.batchSkipExisting ? existingUrlSet.value : undefined,
  }),
);

const domainChips = computed(() => summarizeDomains(extracted.value.urls, 6));
const readyUrls = computed(() => filtered.value.urls);

const visibleConsoleItems = computed<MassLinkItem[]>(() => {
  const all = batchRunner.items.value;
  if (consoleFilter.value === "failed") {
    return all.filter((item) => item.status === "failed" || item.status === "cancelled");
  }
  if (consoleFilter.value === "done") {
    return all.filter((item) => item.status === "ready" || item.status === "queued");
  }
  return all;
});

const previewItems = computed(() => visibleConsoleItems.value.slice(0, PREVIEW_LIMIT));

const mergeExtractedUrls = (incomingUrls: readonly string[]): number => {
  if (incomingUrls.length === 0) return 0;
  const existing = extractUrlsFromText(batchInput.value, {
    normalizeYouTubeWatch: settingStore.batchNormalizeYoutubeWatch,
  }).urls;
  const merged = Array.from(new Set([...existing, ...incomingUrls]));
  batchInput.value = merged.join("\n");
  return incomingUrls.length;
};

const importFiles = async (fileList: FileList | File[]): Promise<void> => {
  const files = Array.from(fileList);
  if (files.length === 0) return;
  const contents = await Promise.all(files.map((file) => file.text().catch(() => "")));
  const combined = contents.join("\n");
  const parsed = extractUrlsFromText(combined, {
    normalizeYouTubeWatch: settingStore.batchNormalizeYoutubeWatch,
  });
  if (parsed.urls.length === 0) {
    window.$message.warning(t("home.batchNoUrlsInFile"));
    return;
  }
  mergeExtractedUrls(parsed.urls);
  window.$message.success(
    t("home.batchImportedFile", { count: parsed.urls.length, files: files.length }),
  );
};

const triggerFilePicker = (): void => {
  fileInputRef.value?.click();
};

const handleFileChange = async (event: Event): Promise<void> => {
  const input = event.target as HTMLInputElement;
  if (input.files && input.files.length > 0) {
    await importFiles(input.files);
    input.value = "";
  }
};

const handleDrop = async (event: DragEvent): Promise<void> => {
  isDragging.value = false;
  if (isBusy.value) return;
  const files = event.dataTransfer?.files;
  if (files && files.length > 0) {
    await importFiles(files);
    return;
  }
  const droppedText = event.dataTransfer?.getData("text/plain") ?? "";
  if (droppedText.trim()) {
    const parsed = extractUrlsFromText(droppedText, {
      normalizeYouTubeWatch: settingStore.batchNormalizeYoutubeWatch,
    });
    if (parsed.urls.length > 0) {
      mergeExtractedUrls(parsed.urls);
      window.$message.success(t("home.batchPasted", { count: parsed.urls.length }));
    }
  }
};

const handleCleanEditor = (): void => {
  const res = extracted.value;
  if (res.urls.length === 0) {
    window.$message.warning(t("home.batchEmpty"));
    return;
  }
  batchInput.value = res.urls.join("\n");
  window.$message.success(
    t("home.batchCleaned", { count: res.urls.length, removed: res.duplicatesRemoved }),
  );
};

const toggleDomainFilter = (domain: string): void => {
  includeFilter.value = includeFilter.value.trim() === domain ? "" : domain;
  showFilters.value = true;
};

const handleSummary = (summary: BatchRunSummary, quick: boolean, instantQueue: boolean): void => {
  if (summary.abortedReason === "missing-directory") {
    emit("settings");
    return;
  }
  if (summary.abortedReason === "missing-ffmpeg") {
    return;
  }
  if (summary.cancelled > 0) {
    window.$message.warning(
      t("home.batchCancelled", {
        succeeded: summary.succeeded,
        failed: summary.failed,
        cancelled: summary.cancelled,
      }),
    );
    return;
  }
  if (summary.succeeded === 0 && summary.failed > 0) {
    window.$message.error(t("home.batchAllFailed"));
    consoleFilter.value = "failed";
    return;
  }
  if (instantQueue && quick) {
    window.$message.success(
      t("home.batchInstantStarted", { queued: summary.succeeded, failed: summary.failed }),
    );
  } else if (summary.incompletePlaylists > 0) {
    window.$message.warning(
      t("home.batchWithIncompletePlaylists", {
        succeeded: summary.succeeded - summary.incompletePlaylists,
        partial: summary.incompletePlaylists,
        failed: summary.failed,
      }),
    );
  } else {
    window.$message.success(
      t("home.batchComplete", { succeeded: summary.succeeded, failed: summary.failed }),
    );
  }

  if (summary.failed === 0 && summary.succeeded > 0) {
    batchInput.value = "";
    if (quick) {
      emit("openDownloads");
    } else {
      emit("openPending");
    }
  } else if (summary.failed > 0) {
    consoleFilter.value = "failed";
  }
};

const startRun = async (): Promise<void> => {
  const targetUrls = readyUrls.value;
  if (targetUrls.length === 0) {
    window.$message.warning(t("home.batchEmpty"));
    return;
  }
  const quick = isQuick.value;
  if (quick && !settingStore.downloadDir) {
    window.$message.warning(t("detail.setDownloadDirFirst"));
    emit("settings");
    return;
  }
  const instantQueue = quick && settingStore.batchInstantQueue;
  consoleFilter.value = "all";
  const summary = await batchRunner.startBatch(targetUrls, {
    quick,
    instantQueue,
    fastPlaylist: !quick && fastPlaylist.value,
  });
  handleSummary(summary, quick, instantQueue);
};

const handleRetryFailed = async (): Promise<void> => {
  const summary = await batchRunner.retryFailed();
  if (!summary) return;
  const quick = isQuick.value;
  handleSummary(summary, quick, quick && settingStore.batchInstantQueue);
};

const handleCopyFailed = async (): Promise<void> => {
  const urls = batchRunner.failedOrCancelledUrls.value;
  if (urls.length === 0) return;
  try {
    await writeText(urls.join("\n"));
    window.$message.success(t("home.batchCopiedFailed", { count: urls.length }));
  } catch {
    window.$message.warning(t("clipboard.writeFailed"));
  }
};

const handleKeepFailedInBox = (): void => {
  const urls = batchRunner.failedOrCancelledUrls.value;
  if (urls.length === 0) return;
  batchInput.value = urls.join("\n");
};

const statusTagType = (status: MassLinkItem["status"]) => {
  if (status === "ready" || status === "queued") return "success";
  if (status === "failed") return "error";
  if (status === "parsing") return "info";
  if (status === "cancelled") return "warning";
  return "default";
};

const statusLabel = (status: MassLinkItem["status"]): string => {
  switch (status) {
    case "parsing":
      return t("home.batchStatusParsing");
    case "ready":
      return t("home.batchStatusReady");
    case "queued":
      return t("home.batchStatusQueued");
    case "failed":
      return t("home.batchStatusFailed");
    case "cancelled":
      return t("home.batchStatusCancelled");
    default:
      return t("home.batchStatusPending");
  }
};

defineExpose({
  startRun,
});
</script>

<template>
  <div class="mass-panel">
    <input
      ref="fileInputRef"
      type="file"
      multiple
      accept=".txt,.csv,.json,.md,.html,.htm,.log,.urls"
      style="display: none"
      @change="handleFileChange"
    />

    <div
      class="drop-zone"
      :class="{ 'is-dragging': isDragging }"
      @dragover.prevent="isDragging = true"
      @dragleave.prevent="isDragging = false"
      @drop.prevent="handleDrop"
    >
      <n-input
        v-model:value="batchInput"
        type="textarea"
        :placeholder="$t('home.batchPlaceholder')"
        :autosize="{ minRows: 4, maxRows: 8 }"
        :disabled="isBusy"
        @keydown.ctrl.enter.prevent="startRun"
      />
      <div v-if="isDragging" class="drop-overlay">
        <n-icon size="20"><icon-mdi-file-outline /></n-icon>
        <span>{{ $t("home.batchDropHint") }}</span>
      </div>
    </div>

    <div class="toolbar-row">
      <n-flex :size="6" wrap align="center">
        <n-button size="tiny" secondary round :disabled="isBusy" @click="triggerFilePicker">
          <template #icon>
            <n-icon size="14"><icon-mdi-file-outline /></n-icon>
          </template>
          {{ $t("home.batchImportFile") }}
        </n-button>
        <n-button
          size="tiny"
          secondary
          round
          :disabled="isBusy || !batchInput.trim()"
          @click="handleCleanEditor"
        >
          <template #icon>
            <n-icon size="14"><icon-mdi-check /></n-icon>
          </template>
          {{ $t("home.batchClean") }}
        </n-button>
        <n-button
          size="tiny"
          secondary
          round
          :type="showFilters || includeFilter || excludeFilter ? 'primary' : 'default'"
          @click="showFilters = !showFilters"
        >
          <template #icon>
            <n-icon size="14"><icon-mdi-filter-outline /></n-icon>
          </template>
          {{ $t("home.batchFilters") }}
        </n-button>
        <n-button
          v-if="batchInput.trim()"
          size="tiny"
          quaternary
          round
          :disabled="isBusy"
          @click="batchInput = ''"
        >
          {{ $t("common.clear") }}
        </n-button>
      </n-flex>

      <n-flex :size="6" wrap align="center">
        <n-tag size="small" round :bordered="false" type="primary">
          {{ $t("home.batchStatsReady", { count: readyUrls.length }) }}
        </n-tag>
        <n-tag v-if="extracted.duplicatesRemoved > 0" size="small" round :bordered="false">
          {{ $t("home.batchStatsDupes", { count: extracted.duplicatesRemoved }) }}
        </n-tag>
        <n-tag
          v-if="filtered.skippedExisting > 0"
          size="small"
          round
          :bordered="false"
          type="warning"
        >
          {{ $t("home.batchStatsSkipped", { count: filtered.skippedExisting }) }}
        </n-tag>
        <n-tag v-if="filtered.filteredOut > 0" size="small" round :bordered="false" type="info">
          {{ $t("home.batchStatsFiltered", { count: filtered.filteredOut }) }}
        </n-tag>
      </n-flex>
    </div>

    <div v-if="domainChips.length > 0" class="domain-chips">
      <n-tag
        v-for="chip in domainChips"
        :key="chip.domain"
        size="small"
        round
        checkable
        :checked="includeFilter.trim() === chip.domain"
        @update:checked="() => toggleDomainFilter(chip.domain)"
      >
        {{ chip.domain }} ({{ chip.count }})
      </n-tag>
    </div>

    <n-collapse-transition :show="showFilters">
      <div class="filters-box">
        <n-input
          v-model:value="includeFilter"
          size="small"
          clearable
          :placeholder="$t('home.batchIncludePlaceholder')"
          :disabled="isBusy"
        />
        <n-input
          v-model:value="excludeFilter"
          size="small"
          clearable
          :placeholder="$t('home.batchExcludePlaceholder')"
          :disabled="isBusy"
        />
      </div>
    </n-collapse-transition>

    <n-flex :size="14" wrap align="center" class="options-row">
      <n-checkbox v-model:checked="settingStore.batchSkipExisting" size="small" :disabled="isBusy">
        {{ $t("home.batchSkipExisting") }}
      </n-checkbox>
      <n-checkbox
        v-model:checked="settingStore.batchNormalizeYoutubeWatch"
        size="small"
        :disabled="isBusy"
      >
        {{ $t("home.batchCleanWatch") }}
      </n-checkbox>
      <n-tooltip v-if="isQuick">
        <template #trigger>
          <n-checkbox
            v-model:checked="settingStore.batchInstantQueue"
            size="small"
            :disabled="isBusy"
          >
            {{ $t("home.batchInstantQueue") }}
          </n-checkbox>
        </template>
        {{ $t("home.batchInstantQueueHint") }}
      </n-tooltip>
      <n-flex v-if="!(isQuick && settingStore.batchInstantQueue)" align="center" :size="6">
        <n-text depth="3" style="font-size: 12px">{{ $t("home.batchWorkers") }}</n-text>
        <n-select
          v-model:value="settingStore.batchConcurrency"
          :options="concurrencyOptions"
          size="tiny"
          :disabled="isBusy"
          style="width: 64px"
        />
      </n-flex>
    </n-flex>

    <div class="submit-row">
      <div class="submit-left">
        <DownloadBehaviorControls
          v-model="settingStore.homeDownloadBehavior"
          @settings="emit('settings')"
        />
      </div>

      <n-flex :size="8" align="center">
        <n-button
          v-if="batchRunner.running.value"
          type="error"
          strong
          secondary
          round
          @click="batchRunner.cancelBatch"
        >
          <template #icon>
            <n-icon><icon-mdi-stop /></n-icon>
          </template>
          {{ $t("home.batchStop") }}
        </n-button>
        <n-button
          type="primary"
          strong
          secondary
          round
          :loading="batchRunner.running.value"
          :disabled="readyUrls.length === 0 || isBusy"
          @click="startRun"
        >
          <template #icon>
            <n-icon>
              <icon-mdi-lightning-bolt v-if="isQuick && settingStore.batchInstantQueue" />
              <icon-mdi-download v-else-if="isQuick" />
              <icon-mdi-magnify v-else />
            </n-icon>
          </template>
          {{
            isQuick
              ? $t("home.batchStartQuick", { count: readyUrls.length })
              : $t("home.parseBatch", { count: readyUrls.length })
          }}
        </n-button>
      </n-flex>
    </div>

    <n-card
      v-if="batchRunner.items.value.length > 0"
      size="small"
      class="batch-console-card"
      :bordered="true"
    >
      <template #header>
        <n-flex align="center" :size="8" wrap>
          <n-text strong style="font-size: 13px">
            {{
              $t("home.batchRunning", {
                done: batchRunner.processedCount.value,
                total: batchRunner.totalCount.value,
              })
            }}
          </n-text>
          <n-tag size="tiny" round :bordered="false" type="success">
            {{ batchRunner.succeededCount.value }}
          </n-tag>
          <n-tag
            v-if="batchRunner.failedCount.value > 0"
            size="tiny"
            round
            :bordered="false"
            type="error"
          >
            {{ batchRunner.failedCount.value }}
          </n-tag>
        </n-flex>
      </template>

      <template #header-extra>
        <n-flex :size="6" wrap>
          <n-button
            v-if="!batchRunner.running.value && batchRunner.failedOrCancelledUrls.value.length > 0"
            size="tiny"
            type="primary"
            secondary
            @click="handleRetryFailed"
          >
            <template #icon>
              <n-icon size="14"><icon-mdi-refresh /></n-icon>
            </template>
            {{
              $t("home.batchRetryFailed", {
                count: batchRunner.failedOrCancelledUrls.value.length,
              })
            }}
          </n-button>
          <n-button
            v-if="!batchRunner.running.value && batchRunner.failedOrCancelledUrls.value.length > 0"
            size="tiny"
            secondary
            @click="handleCopyFailed"
          >
            <template #icon>
              <n-icon size="14"><icon-mdi-content-copy /></n-icon>
            </template>
            {{ $t("home.batchCopyFailed") }}
          </n-button>
          <n-button
            v-if="!batchRunner.running.value && batchRunner.failedOrCancelledUrls.value.length > 0"
            size="tiny"
            secondary
            @click="handleKeepFailedInBox"
          >
            {{ $t("home.batchKeepFailed") }}
          </n-button>
          <n-button
            v-if="!batchRunner.running.value && batchRunner.succeededCount.value > 0"
            size="tiny"
            type="info"
            secondary
            @click="isQuick ? emit('openDownloads') : emit('openPending')"
          >
            {{
              isQuick
                ? $t("home.batchGoDownloads")
                : $t("home.batchGoPending", { count: pendingStore.items.length })
            }}
          </n-button>
          <n-button
            v-if="!batchRunner.running.value"
            size="tiny"
            quaternary
            @click="batchRunner.clearResults"
          >
            {{ $t("home.batchClearLog") }}
          </n-button>
        </n-flex>
      </template>

      <n-progress
        type="line"
        :percentage="batchRunner.progressPercent.value"
        :status="
          batchRunner.failedCount.value > 0 && !batchRunner.running.value ? 'warning' : 'default'
        "
        :processing="batchRunner.running.value"
        style="margin-bottom: 10px"
      />

      <n-flex :size="6" style="margin-bottom: 8px">
        <n-button
          size="tiny"
          round
          :secondary="consoleFilter !== 'all'"
          :type="consoleFilter === 'all' ? 'primary' : 'default'"
          @click="consoleFilter = 'all'"
        >
          {{ $t("home.batchFilterAll", { count: batchRunner.totalCount.value }) }}
        </n-button>
        <n-button
          size="tiny"
          round
          :secondary="consoleFilter !== 'failed'"
          :type="consoleFilter === 'failed' ? 'error' : 'default'"
          @click="consoleFilter = 'failed'"
        >
          {{
            $t("home.batchFilterFailed", {
              count: batchRunner.failedCount.value + batchRunner.cancelledCount.value,
            })
          }}
        </n-button>
        <n-button
          size="tiny"
          round
          :secondary="consoleFilter !== 'done'"
          :type="consoleFilter === 'done' ? 'success' : 'default'"
          @click="consoleFilter = 'done'"
        >
          {{ $t("home.batchFilterDone", { count: batchRunner.succeededCount.value }) }}
        </n-button>
      </n-flex>

      <n-scrollbar style="max-height: 220px">
        <div class="console-list">
          <div
            v-for="(item, index) in previewItems"
            :key="`${index}-${item.url}`"
            class="console-row"
          >
            <n-tag
              size="tiny"
              round
              :bordered="false"
              :type="statusTagType(item.status)"
              style="flex-shrink: 0"
            >
              {{ statusLabel(item.status) }}
            </n-tag>
            <div class="console-row-body">
              <div class="console-row-title">{{ item.title || item.url }}</div>
              <div v-if="item.title" class="console-row-url">{{ item.url }}</div>
              <div v-if="item.error" class="console-row-error">{{ item.error }}</div>
            </div>
          </div>
        </div>
      </n-scrollbar>

      <n-text
        v-if="visibleConsoleItems.length > PREVIEW_LIMIT"
        depth="3"
        style="display: block; margin-top: 6px; font-size: 11px"
      >
        {{
          $t("home.batchTruncatedPreview", {
            shown: previewItems.length,
            total: visibleConsoleItems.length,
          })
        }}
      </n-text>
    </n-card>
  </div>
</template>

<style scoped lang="scss">
.mass-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}

.drop-zone {
  position: relative;
  border-radius: 8px;
  transition: outline 0.15s ease;

  &.is-dragging {
    outline: 2px dashed var(--n-color-target, #18a058);
    outline-offset: 2px;
  }
}

.drop-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: rgba(24, 160, 88, 0.12);
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  pointer-events: none;
}

.toolbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.domain-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.filters-box {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.options-row {
  padding: 2px 0;
}

.submit-row {
  min-height: 34px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.submit-left {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.batch-console-card {
  margin-top: 4px;
}

.console-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 8px;
}

.console-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(128, 128, 128, 0.06);
  font-size: 12px;
}

.console-row-body {
  min-width: 0;
  flex: 1;
}

.console-row-title {
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.console-row-url {
  font-size: 11px;
  opacity: 0.65;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.console-row-error {
  margin-top: 2px;
  font-size: 11px;
  color: #d03050;
  word-break: break-word;
}
</style>
