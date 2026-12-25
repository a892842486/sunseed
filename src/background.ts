import { useHeaders, type Headers } from "./referer.js";

// 每個分頁記候選清單：影片檔和 HLS 清單。
// 用 queue 排隊寫入，避免兩個事件同時改清單而互相覆蓋。
let queue: Promise<unknown> = Promise.resolve();
const enqueue = (task: () => Promise<unknown>) => (queue = queue.then(task).catch(console.error));

function remember<T extends { url: string }>(key: string, item: T): void {
  enqueue(async () => {
    const old = ((await chrome.storage.session.get(key))[key] ?? []) as T[];
    // 重新請求過的移到最後面，代表最新；先前得知的長度要留著
    const known = old.find((o) => o.url === item.url);
    const items: (T & { duration?: number })[] = [...old.filter((o) => o.url !== item.url), { ...known, ...item, at: Date.now() }];
    // 太多時先丟掉短片（滑鼠移過縮圖的預覽），不讓它們把正片擠掉
    while (items.length > 30) items.splice(Math.max(0, items.findIndex((o) => o.duration! < 30)), 1);
    await chrome.storage.session.set({ [key]: items });
    // 在工具列圖示上標示「這個分頁偵測到影片」
    const tabId = Number(key.split(":")[1]);
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#3478f6" });
    await chrome.action.setBadgeText({ tabId, text: "●" });
  });
}
const saveFile = (tabId: number, url: string, ext: string, known: { duration?: number; height?: number } = {}) =>
  remember(`file:${tabId}`, { url, ext, ...known });
const saveHls = (tabId: number, url: string) => remember(`hls:${tabId}`, { url });
function clear(tabId: number): void {
  enqueue(async () => {
    await chrome.storage.session.remove(["file", "hls", "ref", "info", "size"].map((k) => `${k}:${tabId}`));
    await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => { }); // 分頁已關閉時會失敗，忽略
  });
}
const extOf = (url: string) => new URL(url).pathname.match(/\.(mp4|m4v|webm|m3u8|mpd)$/i)?.[1].toLowerCase();

// 依「請求的網域」分開記錄：廣告網域的 Referer 不能套用到影片網域
function saveHeaders(tabId: number, url: string, headers: Headers): void {
  const key = `ref:${tabId}`;
  enqueue(async () => {
    const map = ((await chrome.storage.session.get(key))[key] ?? {}) as Record<string, Headers>;
    await chrome.storage.session.set({ [key]: { ...map, [new URL(url).hostname]: headers } });
  });
}
// 網址看不出是影片的請求，先暫存標頭，等收到回應確認是影片清單再記下來
const pending = new Map<string, Headers>();
const COMMON = /^(accept.*|cache-control|connection|content-.*|cookie|dnt|host|if-.*|origin|pragma|priority|range|referer|sec-.*|upgrade-insecure-requests|user-agent)$/;

// 記下播放器實際送出的 Referer / Origin，下載時照樣帶上（解決多數防盜連 403）
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    const find = (n: string) => details.requestHeaders?.find((h) => h.name.toLowerCase() === n)?.value;
    const headers: Headers = { referer: find("referer"), origin: find("origin") };
    const extra = (details.requestHeaders ?? []).map((h) => h.name.toLowerCase()).filter((n) => !COMMON.test(n));
    if (extra.length) headers.extra = extra;
    const ext = extOf(details.url);
    if (details.tabId >= 0) {
      if (ext || details.type === "media") saveHeaders(details.tabId, details.url, headers);
      else {
        pending.set(details.requestId, headers);
        if (pending.size > 300) pending.delete(pending.keys().next().value!);
      }
    }
    return undefined;
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["requestHeaders", "extraHeaders"],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const headers = pending.get(details.requestId);
    pending.delete(details.requestId);
    if (details.tabId >= 0 && [200, 206, 304].includes(details.statusCode)) { // 304：看過的影片，瀏覽器沿用快取
      const type = details.responseHeaders
        ?.find((h) => h.name.toLowerCase() === "content-type")?.value?.toLowerCase() ?? "";
      const ext = extOf(details.url);
      const vague = !type || /octet-stream|text\/plain/.test(type); // 有些網站沒有標明檔案類型
      if (
        type.includes("mpegurl") || type.includes("dash+xml") || /^(m3u8|mpd)$/.test(ext ?? "") ||
        (vague && /\.m3u8\b/i.test(details.url))
      ) {
        if (headers) saveHeaders(details.tabId, details.url, headers);
        saveHls(details.tabId, details.url);
      } else if (details.type === "media" && (/^video\/(mp4|webm)/.test(type) || vague)) {
        saveFile(details.tabId, details.url, type.startsWith("video/webm") || ext === "webm" ? "webm" : "mp4");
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
// 還有片段在下載或轉檔時，不讓電腦自動睡眠（螢幕仍可關閉）；交給 Chrome 存檔後由 Chrome 自己處理
let awake: boolean | undefined;
async function writeJobs(jobs: Record<string, Job>): Promise<void> {
  await chrome.storage.session.set({ jobs });
  const busy = Object.values(jobs).some((j) => j.active && j.isHls && !j.downloadId);
  if (busy === awake) return;
  awake = busy;
  if (busy) chrome.power.requestKeepAwake("system");
  else chrome.power.releaseKeepAwake();
}
// 已取消（被刪掉）的工作不會因為遲到的訊息又冒出來
function update(id: string, patch: Partial<Job>, create = false) {
  return enqueue(async () => {
    const jobs = await readJobs();
    if (!jobs[id] && !create) return;
    jobs[id] = { ...jobs[id], ...patch };
    await writeJobs(jobs);
  });
}

let creating: Promise<void> | undefined;

async function ensureOffscreen() {
  let open = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });

  if (!open.length) {
    creating ??= chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "下載影片並建立 blob 網址",
      })
      .finally(() => {
        creating = undefined;
      });

    await creating;
  }

  // 確認 Offscreen 的訊息接收端已經就緒。
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const response = await chrome.runtime.sendMessage({
        target: "offscreen",
        ping: true,
      });

      if (response?.ready) return;
    } catch {
      // 接收端尚未就緒，稍後重試。
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  throw new Error("Offscreen Document 啟動逾時，無法接收下載任務");
}

// viaPage：由 offscreen 抓取（HLS，或直接下載被拒時）
async function viaPage(id: string, task: Task) {
  await useHeaders(task.headers, [task.url]);
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: "offscreen", id, ...task });
}


async function save(id: string, url: string, filename: string) {
  let downloadId: number;

  try {
    downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
    });
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : String(error);

    throw new Error(
      `Chrome 建立下載工作失敗（${filename}）：${detail}`,
    );
  }

  await update(id, { downloadId, text: url.startsWith("blob:") ? "存到下載資料夾" : "瀏覽器下載中" });

  if (!(await readJobs())[id]) {
    await chrome.downloads.cancel(downloadId);
  }
}

const fail = (id: string) => (e: Error) => update(id, { active: false, text: `失敗：${e.message}` });

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "video" && sender.tab?.id !== undefined) {
    const ext = extOf(message.url);
    if (ext === "m3u8" || ext === "mpd") saveHls(sender.tab.id, message.url);
    else if (ext) saveFile(sender.tab.id, message.url, ext, message.known);
  }
  if (message.type === "info" && sender.tab?.id !== undefined) {
    const key = `info:${sender.tab.id}`;
    const page = sender.tab.url;
    enqueue(async () => {
      const old = (await chrome.storage.session.get(key))[key] as typeof message.info | undefined;
      const info = { ...message.info, page };
      // 同一頁已有正片時，不讓短片（預覽、廣告）蓋掉它
      if (old?.page === page && old.duration >= 30 && info.duration < 30) return;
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
      await writeJobs(jobs);
      if (job?.downloadId) await chrome.downloads.cancel(job.downloadId);
      if (job?.blobUrl) await chrome.runtime.sendMessage({ target: "offscreen", revoke: job.blobUrl }).catch(() => {});
      // offscreen 可能不存在（單純的瀏覽器下載），忽略錯誤
      await chrome.runtime.sendMessage({ target: "offscreen", cancel: message.id }).catch(() => { });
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
  if (message.type === "progress") void update(message.id, { text: message.text });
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
