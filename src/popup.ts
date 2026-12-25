import { findDash, sizeDash } from "./dash.js";
import { findHls, remoteSize, sizeHls } from "./hls.js";
import { useHeaders, type Headers } from "./referer.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const button = $<HTMLButtonElement>("download");
const status = $("status");
const videos = $<HTMLSelectElement>("videos");
const quality = $<HTMLSelectElement>("quality");

type FileItem = { url: string; ext: string; at: number; duration?: number; height?: number };

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const data = await chrome.storage.session.get([`file:${tab?.id}`, `hls:${tab?.id}`, `ref:${tab?.id}`, `info:${tab?.id}`]);
const files = (data[`file:${tab?.id}`] ?? []) as FileItem[];
const hls = (data[`hls:${tab?.id}`] ?? []) as { url: string; at: number }[];
const refs = (data[`ref:${tab?.id}`] ?? {}) as Record<string, Headers>;
// 找出某個網址該帶的 Referer：優先用同網域的紀錄，沒有就用最近一筆，再沒有就用目前的網頁
const page: Headers | undefined = tab?.url?.startsWith("http") ? { referer: `${new URL(tab.url).origin}/` } : undefined;
const working: Record<string, Headers> = {}; // 換過標頭才讀得到的網域
const hdr = (url: string): Headers | undefined => working[new URL(url).hostname] ?? refs[new URL(url).hostname] ?? Object.values(refs).at(-1) ?? page;
// 逐一設定各網址自己的標頭（最後設定的那組同時是通用規則）
async function applyHeaders(urls: string[]): Promise<void> {
  for (const u of urls) {
    const h = hdr(u);
    if (h) await useHeaders(h, [u]);
  }
}
const info = data[`info:${tab?.id}`] as { thumb: string; height: number; duration: number } | undefined;

// 整理檔名：移除檔名不允許的字元
const clean = (text: string) =>
  text
    .replace(/\.(mp4|webm)\b.*$/i, "")
    .replace(/[\\/:*?"<>|~\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .replace(/^[. ]+|[. ]+$/g, "");

// 網頁標題常帶有網站名稱（例如「片名 | 某某網」），把含網站名稱的段落去掉
function titleToName(title: string, host: string): string {
  const site = host.replace(/^www\./, "").split(".").slice(-2, -1)[0]?.toLowerCase() ?? "";
  const parts = title.split(/\s+[|｜–—-]\s+/);
  const kept = site.length >= 4 ? parts.filter((p) => !p.toLowerCase().replace(/\s/g, "").includes(site)) : parts;
  return clean((kept.length ? kept : parts).join(" - "));
}
const host = new URL(tab?.url ?? "about:blank").hostname;
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
const name = titleToName(tab?.title ?? "", host) || `${host || "video"}-${stamp}`;
const fileInput = $<HTMLInputElement>("filename");

const fmt = (bytes: number) =>
  bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 2 ** 20))} MB`;

type Candidate = {
  url: string;
  ext: string;
  isHls: boolean;
  at: number;
  duration: number;
  quality: string;
  error: string;
  choices: { label: string; url: string; bandwidth?: number }[];
  protection?: string | string[];
  encryptionMethods?: string[];
  keyFormats?: string[];
  protectionSchemes?: string[];
};
let list: Candidate[] = [];
let note = ""; // 附加提醒：有影片清單讀取失敗

// 只讀影片檔的開頭資訊，取得長度與解析度
function probe(file: FileItem): Promise<Candidate> {
  if (file.duration) { // 網頁播放時已回報過
    return Promise.resolve({
      url: file.url, ext: file.ext, at: file.at, duration: file.duration,
      isHls: false, error: "", choices: [], quality: file.height ? `${file.height}p` : "",
    });
  }
  return new Promise<Candidate>((resolve) => {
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

// 滑鼠移過縮圖時播放的預覽通常只有幾秒
const SHORT = 30;
const isShort = (c: Candidate) => c.duration > 0 && c.duration < SHORT;
// 網頁正在播長片：這時偵測到的短片一定不是正片
const expectLong = !!info && info.duration >= SHORT;

// 網址裡常帶有畫質，例如 /720p/ 或 _480.mp4
const fromUrl = (url: string) => new URL(url).pathname.match(/(?<!\d)(2160|1440|1080|720|480|360|240)(?!\d)/)?.[1];

// 去掉側欄的短預覽，再把同長度、同格式的不同畫質併成一支
function tidy(all: Candidate[]): Candidate[] {
  const kept = expectLong || all.some((c) => c.duration >= SHORT) ? all.filter((c) => !isShort(c)) : all;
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
  if (same && info.thumb.startsWith("http")) await useHeaders(hdr(info.thumb), [info.thumb]);
  img.src = same && info.thumb ? info.thumb : await screenshot();
  img.hidden = false;
}

// 已算過的大小，跟著分頁保存，重開 popup 不必重新詢問
const sizeKey = `size:${tab?.id}`;
const sizes = ((await chrome.storage.session.get(sizeKey))[sizeKey] ?? {}) as Record<string, number>;

// 只看得到 Chrome 所在硬碟的空間（暫存檔放這裡），看不到下載資料夾，所以只提醒、不阻擋
const { quota = Infinity, usage = 0 } = await navigator.storage.estimate();
const free = quota - usage;
const measuring: Record<string, Promise<number | undefined>> = {}; // 避免重複詢問

async function measure(c: Candidate, url: string): Promise<number | undefined> {
  if (!c.isHls) return remoteSize(url);
  const headers = hdr(c.url);
  const prepare = async (urls: string[]) => headers && useHeaders(headers, urls);
  return (c.ext === "mpd" ? sizeDash : sizeHls)(url, prepare).catch(() => undefined);
}

// 顯示預估大小：用實際檔案或片段的大小推算，問不到才用清單標示的流量
async function renderSize(): Promise<void> {
  const c = list[videos.selectedIndex];
  const box = $("size");
  box.hidden = true;
  if (!c || c.error) return;
  const url = c.choices.length ? quality.value : c.url;
  if (!sizes[url]) {
    box.textContent = "預估大小計算中…";
    box.hidden = false;
    const measured = await (measuring[url] ??= measure(c, url));
    if (measured) {
      sizes[url] = measured;
      void chrome.storage.session.set({ [sizeKey]: sizes });
    }
    // 等待期間使用者可能已改選其他影片或畫質
    const now = list[videos.selectedIndex];
    if (!now || url !== (now.choices.length ? quality.value : now.url)) return;
  }
  const bandwidth = c.choices.find((q) => q.url === url)?.bandwidth;
  const size = sizes[url] ?? ((bandwidth ?? 0) * c.duration) / 8;
  box.textContent = `預估大小約 ${fmt(size)}`;
  if (c.isHls && free < size * 2) box.textContent += `\n⚠ Chrome 所在硬碟剩約 ${fmt(free)}，可能不夠（下載時暫時需要約兩倍空間）`;
  box.hidden = !size;
}

function show(): void {
  const c = list[videos.selectedIndex];
  if (!c) return;
  quality.replaceChildren(...c.choices.map((q) => new Option(q.label, q.url)));
  quality.hidden = !c.choices.length;
  quality.disabled = c.choices.length < 2;
  if (!fileInput.value) fileInput.value = name;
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
  void renderSize();
  // 不能確定短片是不是正片，所以仍可下載，但要提醒
  status.textContent = (c.error ? `無法下載：${c.error}` : isShort(c)
    ? `⚠ 只偵測到 ${Math.round(c.duration)} 秒的短片。如果不是你要的，請先播放正片，再重新打開這裡。`
    : "偵測到影片") + note;
  button.disabled = !!c.error;
}

type JobView = { name: string; text: string; active: boolean; downloadId?: number };
const clearButton = $<HTMLButtonElement>("clear");
clearButton.onclick = () => void chrome.runtime.sendMessage({ type: "clear" });

function el(tag: string, className: string, text = ""): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

let refresh: ReturnType<typeof setTimeout> | undefined;

// 交給 Chrome 之後的進度：popup 開著時每秒查一次
async function chromeProgress(id: number): Promise<string> {
  clearTimeout(refresh);
  refresh = setTimeout(() => void showJobs(), 1000);
  const [d] = await chrome.downloads.search({ id });
  return d?.totalBytes > 0 ? ` ${Math.floor((d.bytesReceived / d.totalBytes) * 100)}%` : "";
}

async function showJobs(): Promise<void> {
  const jobs = ((await chrome.storage.session.get("jobs")).jobs ?? {}) as Record<string, JobView>;
  const entries = Object.entries(jobs);
  $("history").hidden = !entries.length;
  clearButton.disabled = entries.every(([, j]) => j.active);
  // 下載中的一定顯示，再加最近幾筆
  const shown = entries.filter(([, j], i) => j.active || i >= entries.length - 5);
  const rows = await Promise.all(
    shown.map(async ([id, j]) => {
      const finished = !j.active && j.downloadId !== undefined && j.text === "下載完成";
      // 檔案被移動或刪除時，仿照 Chrome：名稱畫刪除線並說明
      const missing = finished && (await chrome.downloads.search({ id: j.downloadId })).at(0)?.exists !== true;
      const percent = j.active && j.downloadId ? await chromeProgress(j.downloadId) : "";
      const li = el("li", missing ? "job gone" : "job");
      const info = el("div", "info");
      info.append(el("div", "name", j.name), el("div", "state", missing ? "檔案已移動或已刪除" : j.text + percent));
      li.append(info);
      if (finished && !missing) {
        const folder = el("button", "folder") as HTMLButtonElement;
        folder.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 4.5v8a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1H8L6.5 3.5h-4a1 1 0 0 0-1 1z"/></svg>';
        folder.title = "在資料夾顯示";
        folder.setAttribute("aria-label", folder.title);
        folder.onclick = () => {
          try {
            chrome.downloads.show(j.downloadId!);
          } catch {
            void showJobs(); // 檔案剛好不在了，重新整理畫面
          }
        };
        li.append(folder);
      }
      const cancel = el("button", "cancel") as HTMLButtonElement;
      cancel.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
      cancel.title = j.active ? "取消下載" : "移除紀錄";
      cancel.setAttribute("aria-label", cancel.title);
      cancel.onclick = () => void chrome.runtime.sendMessage({ type: "cancel", id });
      li.append(cancel);
      return li;
    }),
  );
  $("jobs").replaceChildren(...rows);
}
chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.jobs) void showJobs();
});
void showJobs();

videos.addEventListener("change", show);
quality.addEventListener("change", () => void renderSize());
button.addEventListener("click", () => {
  const c = list[videos.selectedIndex];
  if (!c) return;
  const url = c.choices.length ? quality.value : c.url;
  void chrome.runtime.sendMessage({ type: "start", task: { url, ext: c.ext, isHls: c.isHls, name: clean(fileInput.value) || name, headers: hdr(c.url) } });
  button.disabled = true;
  setTimeout(() => (button.disabled = false), 1500); // 避免連點
});

{
  await applyHeaders([...files, ...hls].map((x) => x.url)); // 影片檔（常是廣告）先設定，串流清單最後設定
  const manifests = hls.map((h) => h.url);
  const [found, dash, probed] = await Promise.all([findHls(manifests), findDash(manifests), Promise.all(files.map(probe))]);

  // 兩種格式都讀不到時，換成「從目前網頁發出」的標頭再試
  const origin = page && new URL(page.referer!).origin;
  for (const headers of page ? [page, { ...page, origin }, { referer: tab!.url!.split(/[?#]/)[0] }] : []) {
    const retry = found.failed.map((f) => f.url).filter((u) => dash.failed.includes(u));
    if (!retry.length) break;
    await useHeaders(headers, retry);
    const [moreHls, moreDash] = await Promise.all([findHls(retry), findDash(retry)]);
    const ok = retry.filter((u) => !moreHls.failed.some((f) => f.url === u) || !moreDash.failed.includes(u));
    for (const u of ok) working[new URL(u).hostname] = headers;
    found.push(...moreHls);
    dash.push(...moreDash);
    found.failed = found.failed.filter((f) => !ok.includes(f.url));
  }
  await applyHeaders([...files, ...hls].map((x) => x.url)); // 還原成各網域該用的標頭
  // HLS 和 DASH 兩種解析都失敗的清單，代表網站拒絕讀取，這時畫面上的影片可能不是正片
  const unreadable = found.failed.filter((f) => dash.failed.includes(f.url));
  if (unreadable.length) note = `\n⚠ 另有 ${unreadable.length} 個影片清單無法讀取（網站可能拒絕存取），原因請看下方的偵測資訊。`;
  // 除錯資訊：列出偵測到的所有來源（只顯示網域和檔名，不含網址參數）
  const short = (u: string) => { const x = new URL(u); return `${x.hostname}/…${x.pathname.slice(-30)}`; };
  $("debug").textContent = [
    `分頁網址：${new URL(tab?.url ?? "about:blank").hostname}`,
    `偵測到 ${hls.length} 個串流清單、${files.length} 個影片檔；網頁回報的播放長度：${info ? Math.round(info.duration) + " 秒" : "無"}`,
    ...[...found.map((f) => ({ ...f, ext: "HLS" })), ...dash.map((f) => ({ ...f, ext: "DASH" })), ...probed.map((f) => ({ ...f, ext: f.ext.toUpperCase() }))]
      .map((c) => `${c.ext}｜${Math.round(c.duration)} 秒｜${c.quality || "?"}｜${c.error || "可用"}｜${short(c.url)}`),
    ...unreadable.map(({ url, reason }) => {
      const h = refs[new URL(url).hostname];
      const sent = [h?.referer && "referer", h?.origin && "origin", ...(h?.extra ?? [])].filter(Boolean).join("、");
      return `無法讀取｜${reason}｜播放器標頭：${h ? sent || "無" : "沒有紀錄"}｜${short(url)}`;
    }),
  ].join("\n");
  const at = new Map(hls.map((h) => [h.url, h.at]));
  const all: Candidate[] = [...found.map((f) => ({ ...f, ext: "m3u8", isHls: true, at: at.get(f.url)! })), ...dash.map((f) => ({ ...f, ext: "mpd", isHls: true, at: at.get(f.url)! })), ...probed];
  // 排序：正在播放的 > 較長的 > 長度未知 > 短片；同為正在播放時取最新
  const sorted = all.sort((a, b) =>
    Number(playing(b)) - Number(playing(a)) || Number(isShort(a)) - Number(isShort(b)) || (playing(a) ? b.at - a.at : b.duration - a.duration || b.at - a.at));
  const render = () => {
    const selected = list[videos.selectedIndex]?.url;
    list = prune(list);
    videos.replaceChildren(...list.map((c, i) => new Option(`影片 ${i + 1}：${time(c.duration)}`, c.url)));
    if (selected) videos.value = selected;
    videos.hidden = list.length < 2;
    if (list.length) show();
    else status.textContent = (expectLong
      ? `網頁正在播 ${time(info!.duration)} 的影片，但還沒讀到它的來源。請重新整理頁面，從頭播放後再試。`
      : "尚未偵測到影片。請重新整理頁面並播放。") + note;
  };
  list = tidy(sorted);
  render(); // 先顯示已偵測到的，不讓使用者等

  // 再補其他畫質：只併入已偵測到的影片；還沒找到正片時，才從網頁內嵌的網址裡補上
  const known = new Set([...hls, ...files].map((x) => x.url));
  const scanned: string[] = await chrome.tabs.sendMessage(tab!.id!, { type: "scan" }).catch(() => []) ?? [];
  const extra = scanned.filter((u) => !known.has(u));
  if (extra.length) {
    await applyHeaders(extra);
    const isList = (u: string) => new URL(u).pathname.endsWith(".m3u8");
    const [moreHls, moreFiles] = await Promise.all([
      findHls(extra.filter(isList)),
      Promise.all(extra.filter((u) => !isList(u)).map((url) =>
        probe({ url, ext: new URL(url).pathname.split(".").pop()!.toLowerCase(), at: 0 }))),
    ]);
    const heads = new Set(list.map((c) => c.url));
    const missing = !list.some((c) => c.duration >= SHORT);
    const fits = (c: Candidate) => missing && c.duration >= SHORT && (!expectLong || Math.abs(info!.duration - c.duration) < 3);
    list = tidy([...list, ...moreHls.map((f) => ({ ...f, ext: "m3u8", isHls: true, at: 0 })), ...moreFiles])
      .filter((c) => heads.has(c.url) || fits(c))
      .sort((a, b) => Number(fits(b)) - Number(fits(a)));
    render();
  }
}
