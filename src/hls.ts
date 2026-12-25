
import { discard } from "./opfs.js";

// HLS：一份 .m3u8 文字清單，列出影片切成的許多小片段。
const attr = (line: string, name: string) =>
  line.match(new RegExp(`[:,]${name}=("[^"]*"|[^,]*)`))?.[1].replace(/"/g, "");

// 每個下載工作（以 AbortSignal 區分）累計收到的位元組數，用來計算下載速度。
const meters = new WeakMap<AbortSignal, { bytes: number }>();
export function meter(signal: AbortSignal): { bytes: number } {
  const m = { bytes: 0 };
  meters.set(signal, m);
  return m;
}

const STALL = 30_000; // 這麼久沒收到任何資料就當作斷線，重抓一次

// read：需要下載內容時傳入，讓「讀取內容途中斷線」也能重試
export async function get<T = Response>(
  url: string,
  signal?: AbortSignal,
  read: (res: Response) => Promise<T> = async (res) => res as unknown as T,
  range?: Range,
): Promise<T> {
  const maxRetries = 6; // 等待合計約 1 分鐘

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const stall = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(new Error(`${STALL / 1000} 秒沒有收到資料`)), STALL);
    };

    try {
      alive();
      const res = await fetch(url, {
        credentials: "include",
        // 同一個網址同時抓好幾段時，Chrome 的快取會讓它們排隊，所以不經過快取
        ...(range && { headers: { range: `bytes=${range.offset}-${range.offset + range.length - 1}` }, cache: "no-store" as const }),
        signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal,
      });

      if (res.ok) {
        const m = signal && meters.get(signal);
        if (!m || !res.body) return await read(res);
        // 每收到一塊資料就計入速度，並重新計時
        const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            alive();
            m.bytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }));
        return await read(new Response(body, { status: res.status, headers: res.headers }));
      }

      const retryable =
        res.status === 408 ||
        res.status === 429 ||
        res.status >= 500;

      if (!retryable || attempt === maxRetries) {
        throw new Error(`伺服器回應 ${res.status}`);
      }
    } catch (error) {
      if (signal?.aborted) throw error;

      // HTTP 錯誤已經在上面處理，不要重試一般 4xx。
      if (
        error instanceof Error &&
        error.message.startsWith("伺服器回應")
      ) {
        throw error;
      }

      if (attempt === maxRetries) {
        throw new Error(
          `網路請求失敗（${new URL(url).hostname}），重試 ${maxRetries} 次後仍無法完成：${error instanceof Error ? error.message : "未知網路錯誤"
          }`,
        );
      }
    } finally {
      clearTimeout(timer);
    }

    // 1、2、4、8、16、30 秒的遞增等待；取消下載時立刻結束等待
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(1000 * 2 ** attempt, 30_000));
      signal?.addEventListener("abort", done);
    });
    signal?.throwIfAborted();
  }

  throw new Error("網路請求失敗");
}

async function load(url: string) {
  const res = await get(url);
  const lines = (await res.text()).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error(`內容不是 HLS 清單（${res.headers.get("content-type") ?? "未標明類型"}，${lines.length} 行）`);
  return { lines, base: res.url };
}

type List = Awaited<ReturnType<typeof load>>;

type Range = { offset: number; length: number };

type Item = {
  url: string;
  range?: Range; // 只取檔案中的這一段（BYTERANGE）
  keyUrl?: string;
  iv?: Uint8Array;
  sequence?: number;
};

const isMaster = (l: List) => l.lines.some((x) => x.startsWith("#EXT-X-STREAM-INF"));

// 主清單底下引用的子清單（各畫質、各音軌），它們不是獨立的影片
const children = (l: List) =>
  l.lines.flatMap((x, i) => {
    const uri = x.startsWith("#EXT-X-STREAM-INF")
      ? l.lines.slice(i + 1).find((y) => !y.startsWith("#"))
      : x.startsWith("#EXT-X-MEDIA:") ? attr(x, "URI") : undefined;
    return uri ? [new URL(uri, l.base).href] : [];
  });

// 分析所有偵測到的清單，每支影片回傳一筆（含長度，用來分辨正片和廣告）
export async function findHls(urls: string[]) {
  const settled = await Promise.allSettled(urls.map(async (url) => ({ url, list: await load(url) })));
  const loaded = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  // 讀取失敗的清單（例如被網站拒絕）和原因
  const failed = urls.flatMap((url, i) => {
    const r = settled[i];
    return r.status === "rejected" ? [{ url, reason: (r.reason as Error).message }] : [];
  });

  const masters = loaded.filter((x) => isMaster(x.list));
  const skip = new Set(masters.flatMap((x) => children(x.list)));

  const results = await Promise.allSettled(
    loaded.filter((x) => !skip.has(x.url)).map(async (x) => {
      const sessionKeys = x.list.lines.filter((line) => line.startsWith("#EXT-X-SESSION-KEY"));

      return {
        url: x.url,
        ...(await inspect(x.list, sessionKeys)),
      };
    }),
  );

  return Object.assign(results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])), { failed });
}

// 解析「長度@起點」；省略起點時從 next 開始
function parseRange(value: string, next = 0): Range {
  const [, length, offset] = value.match(/^(\d+)(?:@(\d+))?$/) ?? [];
  if (!Number(length)) throw new Error("HLS 的 BYTERANGE 格式不正確");
  return { length: Number(length), offset: offset === undefined ? next : Number(offset) };
}

// 抓取一個片段的原始內容
async function fetchItem({ url, range }: Item, signal?: AbortSignal): Promise<ArrayBuffer> {
  return get(url, signal, async (r) => {
    if (!range) return r.arrayBuffer();
    // 有些伺服器不理會範圍，直接回傳整個檔案：檔案小就自己切，太大就不要每段都重抓
    const whole = r.status !== 206;
    if (whole && !(Number(r.headers.get("content-length") ?? NaN) <= 50 * 2 ** 20)) {
      throw new Error("伺服器回應整個檔案，不支援分段讀取");
    }
    const data = await r.arrayBuffer();
    const part = whole ? data.slice(range.offset, range.offset + range.length) : data;
    if (part.byteLength !== range.length) throw new Error("收到的片段長度不正確");
    return part;
  }, range);
}

// 將 HLS IV 轉成 16 bytes
function parseIv(value: string): Uint8Array {
  if (!/^0x[0-9a-f]{1,32}$/i.test(value)) {
    throw new Error("HLS AES-128 的 IV 格式不正確");
  }

  const hex = value.slice(2).padStart(32, "0");
  return Uint8Array.from(
    hex.match(/.{2}/g)!.map((byte) => parseInt(byte, 16)),
  );
}

// 未指定 IV 時，依照 HLS 規範使用片段序號產生 IV
function sequenceIv(sequence: number): Uint8Array {
  const iv = new Uint8Array(16);
  let value = sequence;

  for (let i = 15; i >= 0 && value > 0; i--) {
    iv[i] = value % 256;
    value = Math.floor(value / 256);
  }

  return iv;
}

// 不支援的情況記在 error，但仍算出長度，避免正片不支援時默默改抓廣告
async function inspect(list: List, sessionKeys: string[] = []) {
  const { lines, base } = list;
  let error = "";
  let protection = "none";
  const encryptionMethods = new Set<string>();
  const keyFormats = new Set<string>();

  const recordProtection = (line: string) => {
    const method = attr(line, "METHOD");
    const keyFormat = attr(line, "KEYFORMAT") || "identity";

    if (!method || method === "NONE") return;

    encryptionMethods.add(method);
    keyFormats.add(keyFormat);

    if (method === "AES-128" && keyFormat === "identity") {
      protection = "hls-aes-128";
    } else if (method.startsWith("SAMPLE-AES")) {
      protection = "hls-sample-aes";
    } else {
      protection = "hls-other";
      error ||= `HLS 加密方式：${method}（KEYFORMAT：${keyFormat}），目前尚未支援`;
    }
  };

  // SESSION-KEY 用於描述主清單的金鑰資訊，不直接套用到媒體片段
  for (const line of sessionKeys) {
    recordProtection(line);
  }

  // 有些清單把聲音放在另一份子清單，記在網址後面，下載時再合併
  const audioOf = (info: string) => {
    const tracks = lines.filter((l) =>
      l.startsWith("#EXT-X-MEDIA:") &&
      attr(l, "TYPE") === "AUDIO" &&
      attr(l, "GROUP-ID") === attr(info, "AUDIO") &&
      attr(l, "URI"),
    );
    const track = tracks.find((l) => attr(l, "DEFAULT") === "YES") ?? tracks[0];
    return track ? `#audio=${encodeURIComponent(new URL(attr(track, "URI")!, base).href)}` : "";
  };

  const variants = lines.flatMap((l, i) =>
    l.startsWith("#EXT-X-STREAM-INF")
      ? [{ info: l, uri: lines.slice(i + 1).find((x) => !x.startsWith("#"))! }]
      : [],
  ).sort((a, b) => Number(attr(b.info, "BANDWIDTH")) - Number(attr(a.info, "BANDWIDTH")));

  let media = list;
  let quality = "";
  let choices: { label: string; url: string; bandwidth?: number }[] = [];

  if (variants.length) {
    for (const v of variants) {
      const res = attr(v.info, "RESOLUTION")?.split("x")[1];
      const label = res ? `${res}p` : `${Math.round(Number(attr(v.info, "BANDWIDTH")) / 1000)}kbps`;

      // 同畫質只留流量最高的那個（清單已由高到低排序）
      if (!choices.some((c) => c.label === label)) {
        choices.push({
        label,
        url: new URL(v.uri, base).href + audioOf(v.info),
        bandwidth: Number(attr(v.info, "AVERAGE-BANDWIDTH") || attr(v.info, "BANDWIDTH")) || undefined,
      });
      }
    }

    choices.sort((a, b) => parseInt(b.label) - parseInt(a.label));
    quality = choices[0].label;
    media = await load(choices[0].url.split("#")[0]);
  }

  // 初始化片段（EXT-X-MAP）中途可能更換，例如插入廣告；每一節各有自己的初始化片段
  type Section = { init?: Item; items: Item[]; start: number };
  const sections: Section[] = [{ items: [], start: 0 }];
  const sameInit = (x?: Item, y?: Item) => x?.url === y?.url && x?.range?.offset === y?.range?.offset && x?.range?.length === y?.range?.length;
  const cut = (init?: Item) => {
    const last = sections.at(-1)!;
    if (last.items.length) sections.push({ init, items: [], start: duration });
    else last.init = init;
  };
  let duration = 0;
  let range: string | undefined; // 下一個片段的 BYTERANGE
  let previous: Item | undefined;
  let currentKey: { url: string; iv?: Uint8Array } | undefined;
  let sequence = Number(
    media.lines.find((line) => line.startsWith("#EXT-X-MEDIA-SEQUENCE:"))?.split(":")[1] ?? 0,
  );

  for (const line of media.lines) {
    if (line.startsWith("#EXT-X-KEY")) {
      const method = attr(line, "METHOD");
      const keyFormat = attr(line, "KEYFORMAT") || "identity";

      if (method === "NONE") {
        currentKey = undefined;
        continue;
      }

      recordProtection(line);

      if (method === "AES-128" && keyFormat === "identity") {
        const uri = attr(line, "URI");

        if (!uri) {
          error ||= "HLS AES-128 缺少金鑰 URI";
          currentKey = undefined;
          continue;
        }

        try {
          const ivValue = attr(line, "IV");
          currentKey = {
            url: new URL(uri, media.base).href,
            iv: ivValue ? parseIv(ivValue) : undefined,
          };
        } catch (e) {
          error ||= e instanceof Error ? e.message : "HLS AES-128 IV 格式錯誤";
          currentKey = undefined;
        }
      } else {
        error ||= `HLS 加密方式：${method}，目前尚未支援`;
        currentKey = undefined;
      }

      continue;
    }

    if (line.startsWith("#EXTINF:")) duration += parseFloat(line.slice(8)) || 0;
    if (line.startsWith("#EXT-X-BYTERANGE:")) range = line.slice(17);
    if (line === "#EXT-X-DISCONTINUITY") cut(sections.at(-1)!.init);

    try {
      if (line.startsWith("#EXT-X-MAP")) {
        const bytes = attr(line, "BYTERANGE");
        const init: Item = {
          url: new URL(attr(line, "URI")!, media.base).href,
          range: bytes ? parseRange(bytes) : undefined,
          keyUrl: currentKey?.url,
          iv: currentKey?.iv,
        };
        if (currentKey && !currentKey.iv) error ||= "加密的 fMP4 初始化片段缺少 IV";
        if (!sameInit(init, sections.at(-1)!.init)) cut(init);
      }

      if (!line.startsWith("#")) {
        const url = new URL(line, media.base).href;
        // 沒寫起點時，接在同一個檔案的上一段後面
        const next = previous?.url === url && previous.range ? previous.range.offset + previous.range.length : 0;
        previous = {
          url,
          range: range ? parseRange(range, next) : undefined,
          keyUrl: currentKey?.url,
          iv: currentKey?.iv,
          sequence,
        };
        sections.at(-1)!.items.push(previous);
        range = undefined;
        sequence++;
      }
    } catch (e) {
      error ||= (e as Error).message;
      range = undefined;
    }
  }

  if (!sections.at(-1)!.items.length && sections.length > 1) sections.pop();
  // 從頭到尾都是同一個初始化片段：不必分節
  const single = sections.every((s) => sameInit(s.init, sections[0].init));
  const parts = (single ? [{ ...sections[0], items: sections.flatMap((s) => s.items) }] : sections)
    .map(({ init, items, start }) => ({ start, items: [...(init ? [init] : []), ...items] }));

  if (!media.lines.includes("#EXT-X-ENDLIST")) error ||= "直播影片尚未支援";
  if (!previous) error ||= "清單中沒有片段";

  return {
    items: parts.flatMap((p) => p.items),
    parts,
    fmp4: sections.some((s) => s.init),
    quality,
    duration,
    error,
    choices,
    protection,
    encryptionMethods: [...encryptionMethods],
    keyFormats: [...keyFormats],
  };
}

const PARALLEL = 6; // 同時連線數（HTTP/1.1 下 Chrome 對同一主機的上限）
const AHEAD = 12; // 最多領先寫入位置幾段，避免片段堆積在記憶體

// 同時下載並解密多個片段，依照原本順序逐段交出；呼叫端來不及處理時會自動停下來等
async function* fetchParts(items: Item[], signal?: AbortSignal, parallel = PARALLEL): AsyncGenerator<ArrayBuffer> {
  const keys = new Map<string, Promise<CryptoKey>>();

  const getKey = (url: string) => {
    if (!keys.has(url)) {
      keys.set(
        url,
        (async () => {
          const raw = await get(url, signal, (r) => r.arrayBuffer());

          if (raw.byteLength !== 16) {
            throw new Error("HLS AES-128 金鑰長度不正確");
          }

          return crypto.subtle.importKey(
            "raw",
            raw,
            { name: "AES-CBC" },
            false,
            ["decrypt"],
          );
        })(),
      );
    }

    return keys.get(url)!;
  };

  const load = async (item: Item): Promise<ArrayBuffer> => {
    if (!item.keyUrl) return fetchItem(item, signal);

    const key = await getKey(item.keyUrl);

    // 建立由 ArrayBuffer 支援的 IV，符合 Web Crypto API 型別要求
    const iv = new Uint8Array(new ArrayBuffer(16));
    iv.set(item.iv ?? sequenceIv(item.sequence ?? 0));

    const encrypted = await fetchItem(item, signal);

    try {
      return await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, encrypted);
    } catch {
      throw new Error("HLS AES-128 解密失敗，請確認金鑰與 IV 是否正確");
    }
  };

  // 哪一段先抓完就立刻補下一段，不必等同一批最慢的那段
  const queue: Promise<ArrayBuffer>[] = [];
  let next = 0;
  let active = 0;
  let taken = 0;
  const fill = () => {
    while (active < parallel && next < items.length && next < taken + AHEAD) {
      active++;
      const part = load(items[next++]).finally(() => {
        active--;
        fill();
      });
      part.catch(() => { }); // 錯誤由下面依序 await 時處理
      queue.push(part);
    }
  };

  try {
    for (fill(); taken < items.length; fill()) {
      const part = await queue.shift()!;
      taken++;
      yield part;
    }
  } finally {
    next = items.length; // 失敗或提早結束：不再開始新的片段
  }
}

// 下載一軌存成 OPFS 暫存檔，避免將整部影片累積在記憶體
async function fetchItems(
  items: Item[],
  onCount: (parts?: number) => void,
  extension: string,
  signal?: AbortSignal,
): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const filename = `sunseed-${crypto.randomUUID()}.${extension}`;
  const handle = await root.getFileHandle(filename, { create: true });
  const writable = await handle.createWritable();

  try {
    if (items.length === 1 && !items[0].keyUrl && !items[0].range) {
      // 單一完整檔案可能有好幾 GB：邊下載邊寫入，重試時從頭覆蓋
      let got = 0; // 已完成的比例；伺服器沒提供大小時維持 0
      await get(items[0].url, signal, async (r) => {
        await writable.truncate(0);
        onCount(-got);
        got = 0;
        const size = Number(r.headers.get("content-length")) || Infinity;
        await r.body!.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          transform(chunk, controller) {
            got += chunk.byteLength / size;
            onCount(chunk.byteLength / size);
            controller.enqueue(chunk);
          },
        })).pipeTo(writable, { preventClose: true, preventAbort: true });
      });
      onCount(1 - got);
    } else {
      for await (const part of fetchParts(items, signal)) {
        await writable.write(part);
        onCount();
      }
    }

    await writable.close();

    // 不能在這裡刪除：OPFS 的 File 讀取時仍需要磁碟上的檔案，
    // 刪除後再讀會出現「network error」。改由 offscreen 在用完後清理。
    return await handle.getFile();
  } catch (error) {
    await writable.abort().catch(() => { });
    await discard(filename);
    throw error;
  }
}

// 每完成一段（或一段的一部分）呼叫一次，回報所有軌合計的百分比
function counter(tracks: Item[][], onProgress: (percent: number) => void): (parts?: number) => void {
  const total = tracks.flat().length;
  let done = 0;
  return (parts = 1) => onProgress(Math.floor(((done += parts) / total) * 100));
}

// 各軌同時下載成資料流，直接交給合併，不寫暫存檔
export function streamTracks(
  tracks: Item[][],
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
  perSection = tracks.length,
): ReadableStream<Uint8Array>[] {
  const count = counter(tracks, onProgress);
  return tracks.map((items, i) => {
    const parts = fetchParts(items, signal, i % perSection ? 2 : PARALLEL); // 聲音很小，少開幾條連線就夠
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await parts.next();
        if (done) return controller.close();
        controller.enqueue(new Uint8Array(value));
        count();
      },
      cancel: async () => void (await parts.return(undefined)),
    }, { highWaterMark: 0 });
  });
}

// 依序下載各軌（影像、聲音），每軌存成一個暫存檔
export async function downloadTracks(
  tracks: Item[][],
  extension: string,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<File[]> {
  const count = counter(tracks, onProgress);
  const files: File[] = [];

  try {
    for (const items of tracks) files.push(await fetchItems(items, count, extension, signal));
    return files;
  } catch (error) {
    for (const file of files) await discard(file.name); // 聲音失敗時，影像的暫存檔也不留
    throw error;
  }
}

// 只問檔案大小，不下載內容；有些網站不接受 HEAD，改用只要 1 個位元組的 GET
export async function remoteSize(url: string): Promise<number | undefined> {
  for (const method of ["HEAD", "GET"]) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 5000);
    try {
      const res = await fetch(url, {
        method,
        credentials: "include",
        signal: stop.signal,
        headers: method === "GET" ? { range: "bytes=0-0" } : {},
      });
      // 206 的總大小在 content-range 的斜線後面；不支援 range 的網站會回 200 和完整長度
      const total = res.status === 206 ? res.headers.get("content-range")?.split("/")[1] : res.headers.get("content-length");
      const size = res.ok ? Number(total) : 0;
      if (size) return size;
    } catch {
      // 改用下一種方式
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  }
  return undefined;
}

// 清單標示的流量常是「最高值」，會高估很多。改為平均抽幾段，用實際大小推算整軌
export async function sampleSize(urls: string[], samples = 30): Promise<number | undefined> {
  const n = Math.min(samples, urls.length);
  const picked = Array.from({ length: n }, (_, i) => urls[Math.floor(((i + 0.5) * urls.length) / n)]);
  const sizes = (await Promise.all(picked.map(remoteSize))).filter((s) => s !== undefined);
  if (!n || sizes.length < n / 2) return undefined;
  return (sizes.reduce((a, b) => a + b, 0) / sizes.length) * urls.length;
}

export type Prepare = (urls: string[]) => Promise<unknown>;

// 各軌相加；聲音的流量很平均，抽少一點即可。影像抽不到就視為無法估算
export async function sizeOfTracks([video, audio]: string[][], prepare: Prepare): Promise<number | undefined> {
  await prepare([...video, ...(audio ?? [])]);
  const [v, a] = await Promise.all([sampleSize(video), audio && sampleSize(audio, 6)]);
  return v && v + (a ?? 0);
}

async function hlsTracks(url: string) {
  const [videoUrl, audio] = url.split("#audio=");
  return Promise.all([videoUrl, ...(audio ? [decodeURIComponent(audio)] : [])].map(async (u) => inspect(await load(u))));
}

export async function sizeHls(url: string, prepare: Prepare): Promise<number | undefined> {
  const tracks = (await hlsTracks(url)).map((t) => t.items);
  // 用 BYTERANGE 的清單直接寫明每段長度，不必抽樣
  if (tracks.flat().every((item) => item.range)) return tracks.flat().reduce((sum, item) => sum + item.range!.length, 0);
  if (tracks.flat().some((item) => item.range && item.sequence !== undefined)) return undefined;
  return sizeOfTracks(tracks.map((items) => items.map((item) => item.url)), prepare);
}

// 回傳要下載的片段：[影片] 或 [影像, 聲音]；中途更換初始化片段時，依節排成 [影像1, 聲音1, 影像2, 聲音2…]
export async function openHls(url: string, prepare: Prepare) {
  const tracks = await hlsTracks(url);

  const error = tracks.find((t) => t.error)?.error;
  if (error) throw new Error(error);

  const starts = tracks[0].parts.map((p) => p.start); // 每一節在影片中的開始時間
  if (tracks.some((t) => t.parts.length !== starts.length)) throw new Error("影像與聲音的分節不一致，無法合併");

  const urls = tracks.flatMap((t) => t.items).flatMap((item) => [item.url, ...(item.keyUrl ? [item.keyUrl] : [])]);
  await prepare([...new Set(urls)]);

  return { tracks: starts.flatMap((_, i) => tracks.map((t) => t.parts[i].items)), starts, ext: tracks[0].fmp4 ? "mp4" : "ts" };
}
