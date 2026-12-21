
// offscreen document：看不見的擴充功能頁面。每則訊息是一個獨立下載，可以同時進行。
import { downloadDash } from "./dash.js";
import { downloadHls, get } from "./hls.js";
import { merge } from "./merge.js";

const running = new Map<string, AbortController>();

chrome.runtime.onMessage.addListener((message) => {
  if (message.target !== "offscreen") return;
  if (message.revoke) return URL.revokeObjectURL(message.revoke);
  if (message.cancel) return running.get(message.cancel)?.abort();

  const { id, url, ext, isHls, name, headers } = message;
  const { signal } = running.set(id, new AbortController()).get(id)!;

  const progress = (percent: number) =>
    void chrome.runtime.sendMessage({ type: "progress", id, percent });

  const prepare = (urls: string[]) =>
    chrome.runtime.sendMessage({ type: "rules", headers, urls });

  async function run(): Promise<{ blob: Blob; ext: string }> {
    if (!isHls) {
      return { blob: await (await get(url, signal)).blob(), ext };
    }

    if (ext !== "mpd") {
      const { blobs: [video, audio], ext: kind } =
        await downloadHls(url, progress, prepare, signal);

      if (audio) {
        return { blob: await merge(video, audio), ext: "mp4" };
      }

      // HLS TS 本身包含影音，直接重新封裝成 MP4。
      if (kind === "ts") {
        return { blob: await merge(video), ext: "mp4" };
      }

      return { blob: video, ext: kind };
    }

    const [video, audio] = await downloadDash(url, progress, prepare, signal);

    return {
      blob: audio ? await merge(video, audio) : video,
      ext: "mp4",
    };
  }

  void (async () => {
    try {
      const result = await run();

      if (signal.aborted) return;

      await chrome.runtime.sendMessage({
        type: "save",
        id,
        url: URL.createObjectURL(result.blob),
        filename: `${name}.${result.ext}`,
      });
    } catch (error) {
      await chrome.runtime.sendMessage({
        type: "failed",
        id,
        error: (error as Error).message,
      });
    } finally {
      running.delete(id);
    }
  })();
});
