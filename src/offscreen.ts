
// offscreen document：看不見的擴充功能頁面。每則訊息是一個獨立下載，可以同時進行。
import { openDash } from "./dash.js";
import { downloadTracks, meter, openHls, streamTracks } from "./hls.js";
import { merge } from "./merge.js";
import { discard, discardStale } from "./opfs.js";

const running = new Map<string, AbortController>();
const outputs = new Map<string, string>(); // blob 網址 → 最終檔案在 OPFS 的名稱
void discardStale();

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.target !== "offscreen") return;

  // 背景程式確認 Offscreen 是否已準備好接收訊息。
  if (message.ping) {
    respond({ ready: true });
    return;
  }

  if (message.revoke) {
    URL.revokeObjectURL(message.revoke);
    void discard(outputs.get(message.revoke)); // 下載結束，刪掉最終檔案
    outputs.delete(message.revoke);
    return;
  }
  if (message.cancel) return running.get(message.cancel)?.abort();

  const { id, url, ext, isHls, name, headers } = message;
  const { signal } = running.set(id, new AbortController()).get(id)!;

  // 進度與速度：每秒回報一次，速度取最近約 10 秒的平均
  const traffic = meter(signal);
  const samples: { t: number; bytes: number }[] = [];
  let status = "下載片段 0%";
  let reported = 0;
  let downloading = true; // 下載階段才顯示速度
  const report = () => {
    const now = Date.now();
    reported = now;
    samples.push({ t: now, bytes: traffic.bytes });
    while (samples.length > 2 && now - samples[0].t > 10_000) samples.shift();
    const first = samples[0];
    const speed = now > first.t ? (traffic.bytes - first.bytes) / ((now - first.t) / 1000) : 0; // 位元組/秒
    const suffix = downloading && speed > 0 ? ` · ${(speed / 1048576).toFixed(1)} MB/s` : "";
    void chrome.runtime.sendMessage({ type: "progress", id, text: status + suffix });
  };
  const timer = setInterval(report, 1000);
  const progress = (label: string) => (percent: number) => {
    downloading = true;
    status = `${label} ${percent}%`;
  };
  const step = (text: string) => {
    downloading = false;
    status = text;
    if (Date.now() - reported >= 1000) report(); // 轉檔很忙時計時器會延後，這裡主動回報
  };

  const prepare = (urls: string[]) =>
    chrome.runtime.sendMessage({ type: "rules", headers, urls });

  let stage = "準備下載";
  const temp = new Set<string>(); // 這次下載建立的暫存檔

  // 記下暫存檔，不論成功、失敗或取消都清得掉
  const track = (files: File[]) => {
    for (const file of files) temp.add(file.name);
    signal.throwIfAborted();
    return files;
  };

  async function run(): Promise<{ blob: File; ext: string }> {
    if (!isHls) {
      stage = "下載影片檔";
      const [file] = track(await downloadTracks([[{ url }]], ext, progress("下載片段"), signal));
      return { blob: file, ext };
    }

    const type = ext === "mpd" ? "DASH" : "HLS";
    stage = `下載 ${type} 片段`;
    const { tracks, starts, ext: kind } = await (ext === "mpd" ? openDash : openHls)(url, prepare);

    // 每一節有影片，或影像加聲音
    const perSection = tracks.length / starts.length;
    const sections = <T>(media: T[]) =>
      starts.map((start, i) => ({ start, video: media[i * perSection], audio: perSection > 1 ? media[i * perSection + 1] : undefined }));

    // 只有一軌的 MP4 不需要重新封裝
    if (tracks.length === 1 && kind === "mp4") {
      const [file] = track(await downloadTracks(tracks, kind, progress("下載片段"), signal));
      return { blob: file, ext: kind };
    }

    // 邊下載邊封裝成 MP4，不必先存暫存檔再整部重讀（單一完整檔案的索引可能在最後面，不適用）
    if (tracks.every((items) => items.length > 1)) {
      try {
        const media = streamTracks(tracks, progress("下載並轉檔"), signal, perSection);
        return { blob: await merge(step, sections(media)), ext: "mp4" };
      } catch (error) {
        // 聲音長時間中斷時，影像會被擠出快取（evicted），改為先完整下載再封裝；其他錯誤重抓也沒用
        if (!(error as Error).message.includes("evicted")) throw error;
        console.warn("改用暫存檔方式", error);
      }
    }

    const media = track(await downloadTracks(tracks, kind, progress("下載片段"), signal));
    stage = `封裝 ${type} 為 MP4`;
    return { blob: await merge(step, sections(media)), ext: "mp4" };
  }

  void (async () => {
    try {
      const result = await run().finally(() => clearInterval(timer)); // 先停止回報進度，才不會蓋掉後面的訊息
      temp.add(result.blob.name);
      signal.throwIfAborted();

      // 輸入的暫存檔已讀完，可以刪了；最終檔案要等 Chrome 下載完才能刪
      const final = result.blob.name;
      for (const name of temp) if (name !== final) await discard(name);
      temp.clear();

      stage = "建立下載網址";
      const blobUrl = URL.createObjectURL(result.blob);
      outputs.set(blobUrl, final);

      stage = "交付 Chrome 下載";
      await chrome.runtime.sendMessage({
        type: "save",
        id,
        url: blobUrl,
        filename: `${name}.${result.ext}`,
      });
    } catch (error) {
      for (const name of temp) await discard(name); // 失敗或取消：全部清掉
      await chrome.runtime.sendMessage({
        type: "failed",
        id,
        error: `${stage}：${(error as Error).message}`,
      });
    } finally {
      running.delete(id);
    }
  })();
});
