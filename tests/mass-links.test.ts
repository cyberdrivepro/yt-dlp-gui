import { beforeEach, describe, expect, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { invoke } from "@tauri-apps/api/core";
import {
  cleanExtractedUrl,
  extractUrlsFromText,
  filterMassUrls,
  runWithConcurrency,
  summarizeDomains,
} from "@/utils/massLinks";
import { usePendingStore } from "@/stores/pending";
import { useSettingStore } from "@/stores/setting";
import { useBatchRunner } from "@/composables/useBatchRunner";
import type { FetchedVideoData, VideoFormat } from "@/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => vi.fn()) }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setProgressBar: vi.fn() }),
  ProgressBarStatus: { None: "none", Normal: "normal" },
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
}));
vi.mock("@/locales", () => ({
  default: { global: { t: (key: string) => key } },
  resolveLocale: () => "en-US",
  setI18nLocale: vi.fn(),
}));
vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const makeFormat = (id: string, height: number): VideoFormat => ({
  format_id: id,
  ext: "mp4",
  resolution: `${height}p`,
  height,
  width: null,
  fps: 30,
  vcodec: "avc1",
  acodec: "none",
  filesize: null,
  filesize_approx: null,
  format_note: "",
  tbr: null,
  abr: null,
});

const sampleData = (url: string, title = "Sample"): FetchedVideoData => ({
  url,
  videoInfo: {
    title,
    thumbnail: "",
    duration: 60,
    uploader: "",
    view_count: 0,
    upload_date: "",
    description: "",
    formats: [],
    subtitles: {},
    automatic_captions: {},
  },
  videoFormats: [makeFormat("f1080", 1080), makeFormat("f720", 720)],
  audioFormats: [],
  isPlaylist: false,
  playlistEntries: [],
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "db_get_tasks" || command === "db_get_history") return [];
    if (command === "get_ffmpeg_status") return { installed: true, runnable: true };
    return undefined;
  });
  vi.stubGlobal("window", {
    $message: { warning: vi.fn(), error: vi.fn(), success: vi.fn() },
  });
});

describe("massLinks utilities", () => {
  test("extracts, cleans punctuation, and deduplicates over 50 URLs from messy text", () => {
    const generated = Array.from(
      { length: 120 },
      (_, i) => `Item ${i}: [watch](https://example.com/v/${i}), https://example.com/v/${i}.`,
    ).join("\n");
    const result = extractUrlsFromText(generated);
    expect(result.urls).toHaveLength(120);
    expect(result.duplicatesRemoved).toBe(120);
    expect(cleanExtractedUrl("https://example.com/foo_(bar)),")).toBe(
      "https://example.com/foo_(bar)",
    );
  });

  test("optionally cleans playlist context on YouTube watch URLs while keeping explicit playlists", () => {
    const input = `
      https://www.youtube.com/watch?v=abc&list=PL123&index=2
      https://www.youtube.com/playlist?list=PL123
    `;
    const result = extractUrlsFromText(input, { normalizeYouTubeWatch: true });
    expect(result.urls).toEqual([
      "https://www.youtube.com/watch?v=abc",
      "https://www.youtube.com/playlist?list=PL123",
    ]);
  });

  test("filters by include/exclude tokens, skips existing URLs, and summarizes domains", () => {
    const urls = [
      "https://www.youtube.com/watch?v=1",
      "https://www.youtube.com/shorts/2",
      "https://vimeo.com/3",
      "https://www.youtube.com/watch?v=4",
    ];
    const filtered = filterMassUrls(urls, {
      include: "youtube.com",
      exclude: "/shorts/",
      skipUrls: new Set(["https://www.youtube.com/watch?v=1"]),
    });
    expect(filtered.urls).toEqual(["https://www.youtube.com/watch?v=4"]);
    expect(filtered.skippedExisting).toBe(1);
    expect(filtered.filteredOut).toBe(2);
    expect(summarizeDomains(urls)).toEqual([
      { domain: "youtube.com", count: 3 },
      { domain: "vimeo.com", count: 1 },
    ]);
  });

  test("runWithConcurrency caps active workers and stops cleanly on AbortSignal", async () => {
    let active = 0;
    let peak = 0;
    const processed: number[] = [];
    const controller = new AbortController();

    await runWithConcurrency(
      [0, 1, 2, 3, 4, 5, 6, 7],
      3,
      async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        processed.push(item);
        active -= 1;
        if (processed.length >= 4) controller.abort();
      },
      controller.signal,
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(processed.length).toBeLessThan(8);
  });
});

describe("pending bulk operations and batch runner", () => {
  test("pending store applies preset across all items and removes launched items", () => {
    const store = usePendingStore();
    const id1 = store.add(sampleData("https://example.com/1", "First"));
    const id2 = store.add(sampleData("https://example.com/2", "Second"), { activate: false });
    expect(store.activeId).toBe(id1);

    store.applyPresetToAll({
      downloadMode: "default",
      maxHeight: 720,
      embedSubs: true,
      embedThumbnail: true,
      embedMetadata: true,
      sponsorblockRemove: true,
      extractAudio: false,
      audioConvertFormat: "",
      remuxFormat: "",
    });

    expect(store.items[0].selectedVideoFormat).toBe("f720");
    expect(store.items[1].selectedVideoFormat).toBe("f720");
    expect(store.items[1].embedSubs).toBe(true);
    expect(store.items[1].sponsorblockRemove).toBe(true);

    store.removeMany([id1]);
    expect(store.items.map((item) => item.id)).toEqual([id2]);
    expect(store.activeId).toBe(id2);
  });

  test("batch runner processes >50 URLs concurrently, retains failed URLs, and retries only failed", async () => {
    const settings = useSettingStore();
    settings.batchConcurrency = 5;
    let shouldFailFourth = true;

    vi.mocked(invoke).mockImplementation(async (command, payload) => {
      if (command === "db_get_tasks" || command === "db_get_history") return [];
      if (command === "fetch_video_info") {
        const url = (payload as { url: string }).url;
        if (shouldFailFourth && url.endsWith("/3")) {
          throw new Error("HTTP Error 403");
        }
        return {
          info: { title: `Title ${url}`, formats: [makeFormat("f1080", 1080)] },
          playlistIncomplete: false,
        };
      }
      return undefined;
    });

    const runner = useBatchRunner();
    const urls = Array.from({ length: 65 }, (_, i) => `https://example.com/v/${i}`);
    const summary = await runner.startBatch(urls, {
      quick: false,
      instantQueue: false,
      fastPlaylist: false,
    });

    expect(summary.total).toBe(65);
    expect(summary.succeeded).toBe(64);
    expect(summary.failed).toBe(1);
    expect(runner.failedOrCancelledUrls.value).toEqual(["https://example.com/v/3"]);
    expect(usePendingStore().items).toHaveLength(64);

    shouldFailFourth = false;
    const retrySummary = await runner.retryFailed();
    expect(retrySummary?.succeeded).toBe(65);
    expect(retrySummary?.failed).toBe(0);
    expect(runner.failedOrCancelledUrls.value).toEqual([]);
  });

  test("instant queue mode dispatches directly to download store without calling fetch_video_info", async () => {
    const settings = useSettingStore();
    settings.downloadDir = "C:/Downloads";
    settings.quickDownloadMode = "default";
    settings.quickMaxHeight = 1080;

    const runner = useBatchRunner();
    const urls = Array.from({ length: 12 }, (_, i) => `https://example.com/fast/${i}`);
    const summary = await runner.startBatch(urls, {
      quick: true,
      instantQueue: true,
      fastPlaylist: false,
    });

    expect(summary.succeeded).toBe(12);
    expect(summary.failed).toBe(0);
    expect(invoke).not.toHaveBeenCalledWith("fetch_video_info", expect.anything());
    expect(invoke).toHaveBeenCalledWith(
      "start_download",
      expect.objectContaining({
        params: expect.objectContaining({ maxHeight: 1080 }),
      }),
    );
  });
});
