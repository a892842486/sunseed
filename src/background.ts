import { useHeaders, type Headers } from "./referer.js";

// 每個分頁記候選清單：影片檔和 HLS 清單。
// 用 queue 排隊寫入，避免兩個事件同時改清單而互相覆蓋。
let queue: Promise<unknown> = Promise.resolve();
const enqueue = (task: () => Promise<unknown>) => (queue = queue.then(task).catch(console.error));

function remember<T extends { url: string }>(key: string, item: T): void {
  enqueue(async () => {
    const old = ((await chrome.storage.session.get(key))[key] ?? []) as T[];
    // 重新請求過的移到最後面，代表最新
    const rest = old.filter((o) => o.url !== item.url);
    await chrome.storage.session.set({ [key]: [...rest, { ...item, at: Date.now() }].slice(-30) });
  });
}
const saveFile = (tabId: number, url: string, ext: string) => remember(`file:${tabId}`, { url, ext });
const saveHls = (tabId: number, url: string) => remember(`hls:${tabId}`, { url });
function clear(tabId: number): void {
  enqueue(() => chrome.storage.session.remove(["file", "hls", "ref", "info"].map((k) => `${k}:${tabId}`)));
}
const extOf = (url: string) => new URL(url).pathname.match(/\.(mp4|m4v|webm|m3u8|mpd)$/i)?.[1].toLowerCase();

// 記下播放器實際送出的 Referer / Origin，下載時照樣帶上（解決多數防盜連 403）
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    const find = (n: string) => details.requestHeaders?.find((h) => h.name.toLowerCase() === n)?.value;
    const headers: Headers = { referer: find("referer"), origin: find("origin") };
    const ext = extOf(details.url);
    if (details.tabId >= 0 && (ext || details.type === "media")) {
      enqueue(() => chrome.storage.session.set({ [`ref:${details.tabId}`]: headers }));
    }
    return undefined;
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["requestHeaders", "extraHeaders"],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId >= 0 && (details.statusCode === 200 || details.statusCode === 206)) {
      const type = details.responseHeaders
        ?.find((h) => h.name.toLowerCase() === "content-type")?.value?.toLowerCase() ?? "";
      if (type.includes("mpegurl") || type.includes("dash+xml") || /^(m3u8|mpd)$/.test(extOf(details.url) ?? "")) {
        saveHls(details.tabId, details.url);
      } else if (details.type === "media" && /^video\/(mp4|webm)/.test(type)) {
        saveFile(details.tabId, details.url, type.startsWith("video/webm") ? "webm" : "mp4");
      }
    }
    return undefined;
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"],
);
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId >= 0) clear(details.tabId);
    return undefined;
  },
  { urls: ["<all_urls>"], types: ["main_frame"] },
);
chrome.tabs.onRemoved.addListener(clear);

// 下載工作：可同時多個，狀態存在 storage.session 給 popup 讀
type Task = { url: string; ext: string; isHls: boolean; name: string; headers?: Headers };
type Job = Task & { text: string; active: boolean; downloadId?: number; blobUrl?: string };

const readJobs = async () => ((await chrome.storage.session.get("jobs")).jobs ?? {}) as Record<string, Job>;
// 已取消（被刪掉）的工作不會因為遲到的訊息又冒出來
function update(id: string, patch: Partial<Job>, create = false) {
  return enqueue(async () => {
    const jobs = await readJobs();
    if (!jobs[id] && !create) return;
    jobs[id] = { ...jobs[id], ...patch };
    await chrome.storage.session.set({ jobs });
  });
}

let creating: Promise<void> | undefined;
async function ensureOffscreen() {
  const open = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (open.length) return;
  creating ??= chrome.offscreen
    .createDocument({ url: "offscreen.html", reasons: ["BLOBS"], justification: "下載影片並建立 blob 網址" })
    .finally(() => (creating = undefined));
  await creating;
}

// viaPage：由 offscreen 抓取（HLS，或直接下載被拒時）
async function viaPage(id: string, task: Task) {
  await useHeaders(task.headers, [task.url]);
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: "offscreen", id, ...task });
}

async function save(id: string, url: string, filename: string) {
  const downloadId = await chrome.downloads.download({ url, filename });
  await update(id, { downloadId, text: "瀏覽器下載中" });
  if (!(await readJobs())[id]) await chrome.downloads.cancel(downloadId); // 剛好在這之前被取消
}

const fail = (id: string) => (e: Error) => update(id, { active: false, text: `失敗：${e.message}` });

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "video" && sender.tab?.id !== undefined) {
    const ext = extOf(message.url);
    if (ext === "m3u8" || ext === "mpd") saveHls(sender.tab.id, message.url);
    else if (ext) saveFile(sender.tab.id, message.url, ext);
  }
  if (message.type === "info" && sender.tab?.id !== undefined) {
    const key = `info:${sender.tab.id}`;
    enqueue(async () => {
      const old = (await chrome.storage.session.get(key))[key] as typeof message.info | undefined;
      const info = { ...message.info };
      // 同一支影片已有截圖時，不讓空白蓋掉它
      if (!info.thumb && old && Math.abs(old.duration - info.duration) < 3) info.thumb = old.thumb;
      await chrome.storage.session.set({ [key]: info });
    });
  }
  if (message.type === "start") {
    const task = message.task as Task;
    const id = crypto.randomUUID();
    void update(id, { ...task, text: "準備中…", active: true }, true)
      .then(() => (task.isHls ? viaPage(id, task) : save(id, task.url, `${task.name}.${task.ext}`)))
      .catch(fail(id));
  }
  if (message.type === "cancel") {
    void enqueue(async () => {
      const jobs = await readJobs();
      const job = jobs[message.id];
      delete jobs[message.id];
      await chrome.storage.session.set({ jobs });
      if (job?.downloadId) await chrome.downloads.cancel(job.downloadId);
      // offscreen 可能不存在（單純的瀏覽器下載），忽略錯誤
      await chrome.runtime.sendMessage({ target: "offscreen", cancel: message.id }).catch(() => {});
    });
  }
  if (message.type === "clear") {
    // 只清掉已結束的紀錄，下載中的保留；不會刪除已下載的檔案
    void enqueue(async () => {
      const jobs = Object.entries(await readJobs()).filter(([, j]) => j.active);
      await chrome.storage.session.set({ jobs: Object.fromEntries(jobs) });
    });
  }
  if (message.type === "rules") {
    void useHeaders(message.headers, message.urls).then(() => respond(true));
    return true; // 非同步回覆
  }
  if (message.type === "progress") void update(message.id, { text: `下載片段 ${message.percent}%` });
  if (message.type === "save") {
    void update(message.id, { blobUrl: message.url })
      .then(() => save(message.id, message.url, message.filename))
      .catch(fail(message.id));
  }
  if (message.type === "failed") void update(message.id, { active: false, text: `失敗：${message.error}` });
  return undefined;
});

chrome.downloads.onChanged.addListener(async (delta) => {
  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") return;
  await queue;
  const [id, job] = Object.entries(await readJobs()).find(([, j]) => j.downloadId === delta.id) ?? [];
  if (!id || !job) return;
  if (delta.error?.current === "SERVER_FORBIDDEN" && !job.isHls && !job.blobUrl) {
    await update(id, { text: "改用另一種方式下載…", downloadId: undefined });
    await viaPage(id, job).catch(fail(id));
    return;
  }
  if (job.blobUrl) void chrome.runtime.sendMessage({ target: "offscreen", revoke: job.blobUrl });
  await update(id, {
    active: false,
    text: state === "complete" ? "下載完成" : `下載中斷：${delta.error?.current ?? "未知原因"}`,
  });
});
