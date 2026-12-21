import { findDash } from "./dash.js";
import { findHls } from "./hls.js";
import { useHeaders, type Headers } from "./referer.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const button = $<HTMLButtonElement>("download");
const status = $("status");
const videos = $<HTMLSelectElement>("videos");
const quality = $<HTMLSelectElement>("quality");

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const data = await chrome.storage.session.get([`file:${tab?.id}`, `hls:${tab?.id}`, `ref:${tab?.id}`, `info:${tab?.id}`]);
const files = (data[`file:${tab?.id}`] ?? []) as { url: string; ext: string; at: number }[];
const hls = (data[`hls:${tab?.id}`] ?? []) as { url: string; at: number }[];
const headers = data[`ref:${tab?.id}`] as Headers | undefined;
const info = data[`info:${tab?.id}`] as { thumb: string; height: number; duration: number } | undefined;

// 用網頁標題當檔名，移除檔名不允許的字元
const name =
  (tab?.title ?? "")
    .replace(/\.(mp4|webm)\b.*$/i, "")
    .replace(/[\\/:*?"<>|~\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .replace(/^[. ]+|[. ]+$/g, "") || "video";

type Candidate = {
  url: string;
  ext: string;
  isHls: boolean;
  at: number;
  duration: number;
  quality: string;
  error: string;
  choices: { label: string; url: string }[];
  protection?: string | string[];
  encryptionMethods?: string[];
  keyFormats?: string[];
  protectionSchemes?: string[];
};
let list: Candidate[] = [];

// 只讀影片檔的開頭資訊，取得長度與解析度
function probe(file: { url: string; ext: string; at: number }): Promise<Candidate> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const done = () => {
      clearTimeout(timer);
      resolve({
        ...file, isHls: false, error: "", choices: [],
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        quality: video.videoHeight ? `${video.videoHeight}p` : "",
      });
    };
    const timer = setTimeout(done, 5000);
    video.onloadedmetadata = video.onerror = done;
    video.preload = "metadata";
    video.src = file.url;
  });
}

const time = (s: number) => (s > 0 ? new Date(s * 1000).toISOString().slice(11, 19).replace(/^00:/, "") : "長度未知");
// 和網頁正在播的影片長度相符（太短的多半是廣告，不拿來比對）
const playing = (c: Candidate) => !!info && info.duration >= 90 && Math.abs(info.duration - c.duration) < 3;

// 網址裡常帶有畫質，例如 /720p/ 或 _480.mp4
const fromUrl = (url: string) => new URL(url).pathname.match(/(?<!\d)(2160|1440|1080|720|480|360|240)(?!\d)/)?.[1];

// 去掉側欄的短預覽，再把同長度、同格式的不同畫質併成一支
function tidy(all: Candidate[]): Candidate[] {
  const long = all.filter((c) => c.duration === 0 || c.duration >= 30);
  const kept = long.some((c) => c.duration >= 30) ? long : all;
  const result: Candidate[] = [];
  for (const c of kept) {
    const hint = fromUrl(c.url);
    const label = c.quality || (hint ? `${hint}p` : "");
    if (!c.choices.length && label) c.choices = [{ label, url: c.url }];
    const same = result.find((g) =>
      g.isHls === c.isHls && g.ext === c.ext && !g.error && !c.error && g.choices.length > 0 &&
      c.choices.length > 0 && c.duration > 0 && Math.abs(g.duration - c.duration) < 1);
    if (!same) result.push(c);
    else same.choices.push(...c.choices.filter((q) => !same.choices.some((x) => x.label === q.label)));
  }
  for (const c of result) {
    c.choices.sort((a, b) => parseInt(b.label) - parseInt(a.label)); // 第一個就是最高畫質
    c.quality = c.choices[0]?.label ?? c.quality;
  }
  return result;
}

// 同長度、同格式已有可選畫質的項目時，隱藏不能選的那個（通常是重複的子清單）
function prune(all: Candidate[]): Candidate[] {
  return all.filter((c) => c.choices.length > 1 || !all.some((g) =>
    g.choices.length > 1 && !g.error && g.isHls === c.isHls && g.ext === c.ext && Math.abs(g.duration - c.duration) < 1));
}

// 沒有影片畫面可用時，改截目前分頁的畫面
async function fallbackImage(c: Candidate): Promise<void> {
  const img = $<HTMLImageElement>("thumb");
  const same = info && Math.abs(info.duration - c.duration) < 3;
  const screenshot = () => chrome.tabs.captureVisibleTab({ format: "jpeg", quality: 60 });
  // 封面圖可能被網站拒絕（死圖），這時改截分頁畫面
  img.onerror = async () => {
    img.onerror = null;
    img.src = await screenshot();
  };
  if (same && info.thumb.startsWith("http")) await useHeaders(headers, [info.thumb]);
  img.src = same && info.thumb ? info.thumb : await screenshot();
  img.hidden = false;
}

function show(): void {
  const c = list[videos.selectedIndex];
  if (!c) return;
  quality.replaceChildren(...c.choices.map((q) => new Option(q.label, q.url)));
  quality.hidden = !c.choices.length;
  quality.disabled = c.choices.length < 2;
  $("title").textContent = name;
  const q = c.quality || (playing(c) ? `${info!.height}p` : "畫質未知");
  $("meta").textContent = [q, time(c.duration), c.ext === "mpd" ? "DASH" : c.isHls ? "HLS" : c.ext.toUpperCase()].join(" · ");
  const preview = $<HTMLVideoElement>("preview");
  $("thumb").hidden = true;
  preview.hidden = c.isHls;
  if (c.isHls) void fallbackImage(c);
  else {
    // 影片在 popup 裡載不出來時，換成圖片
    preview.onerror = () => {
      preview.hidden = true;
      void fallbackImage(c);
    };
    preview.src = `${c.choices[0]?.url ?? c.url}#t=6`; // 從第 6 秒顯示
  }
  status.textContent = c.error ? `無法下載：${c.error}` : "偵測到影片";
  button.disabled = !!c.error;
}

type JobView = { name: string; text: string; active: boolean };
const clearButton = $<HTMLButtonElement>("clear");
clearButton.onclick = () => void chrome.runtime.sendMessage({ type: "clear" });

function el(tag: string, className: string, text = ""): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

async function showJobs(): Promise<void> {
  const jobs = ((await chrome.storage.session.get("jobs")).jobs ?? {}) as Record<string, JobView>;
  const entries = Object.entries(jobs);
  $("history").hidden = !entries.length;
  clearButton.disabled = entries.every(([, j]) => j.active);
  // 下載中的一定顯示，再加最近幾筆
  const shown = entries.filter(([, j], i) => j.active || i >= entries.length - 5);
  $("jobs").replaceChildren(
    ...shown.map(([id, j]) => {
      const li = el("li", "job");
      const info = el("div", "info");
      info.append(el("div", "name", j.name), el("div", "state", j.text));
      const cancel = el("button", "cancel") as HTMLButtonElement;
      cancel.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
      cancel.title = j.active ? "取消下載" : "移除紀錄";
      cancel.setAttribute("aria-label", cancel.title);
      cancel.onclick = () => void chrome.runtime.sendMessage({ type: "cancel", id });
      li.append(info, cancel);
      return li;
    }),
  );
}
chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.jobs) void showJobs();
});
void showJobs();

videos.addEventListener("change", show);
button.addEventListener("click", () => {
  const c = list[videos.selectedIndex];
  if (!c) return;
  const url = c.choices.length ? quality.value : c.url;
  void chrome.runtime.sendMessage({ type: "start", task: { url, ext: c.ext, isHls: c.isHls, name, headers } });
  button.disabled = true;
  setTimeout(() => (button.disabled = false), 1500); // 避免連點
});

{
  await useHeaders(headers, [...hls, ...files].map((x) => x.url));
  const manifests = hls.map((h) => h.url);
  const [found, dash, probed] = await Promise.all([findHls(manifests), findDash(manifests), Promise.all(files.map(probe))]);
  const at = new Map(hls.map((h) => [h.url, h.at]));
  const all: Candidate[] = [...found.map((f) => ({ ...f, ext: "m3u8", isHls: true, at: at.get(f.url)! })), ...dash.map((f) => ({ ...f, ext: "mpd", isHls: true, at: at.get(f.url)! })), ...probed];
  // 排序：正在播放的 > 較長的；同為正在播放時取最新
  const sorted = all.sort((a, b) =>
    Number(playing(b)) - Number(playing(a)) || (playing(a) ? b.at - a.at : b.duration - a.duration || b.at - a.at));
  const render = () => {
    const selected = list[videos.selectedIndex]?.url;
    list = prune(list);
    videos.replaceChildren(...list.map((c, i) => new Option(`影片 ${i + 1}：${time(c.duration)}`, c.url)));
    if (selected) videos.value = selected;
    videos.hidden = list.length < 2;
    if (list.length) show();
    else status.textContent = "尚未偵測到影片。請重新整理頁面並播放。";
  };
  list = tidy(sorted);
  render(); // 先顯示已偵測到的，不讓使用者等

  // 再補其他畫質：只併入已偵測到的影片，不新增項目
  const known = new Set([...hls, ...files].map((x) => x.url));
  const scanned: string[] = await chrome.tabs.sendMessage(tab!.id!, { type: "scan" }).catch(() => []) ?? [];
  const extra = scanned.filter((u) => !known.has(u));
  if (extra.length && list.length) {
    await useHeaders(headers, extra);
    const isList = (u: string) => new URL(u).pathname.endsWith(".m3u8");
    const [moreHls, moreFiles] = await Promise.all([
      findHls(extra.filter(isList)),
      Promise.all(extra.filter((u) => !isList(u)).map((url) =>
        probe({ url, ext: new URL(url).pathname.split(".").pop()!.toLowerCase(), at: 0 }))),
    ]);
    const heads = new Set(list.map((c) => c.url));
    list = tidy([...list, ...moreHls.map((f) => ({ ...f, ext: "m3u8", isHls: true, at: 0 })), ...moreFiles])
      .filter((c) => heads.has(c.url));
    render();
  }
}
