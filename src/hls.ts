
// HLS：一份 .m3u8 文字清單，列出影片切成的許多小片段。
const attr = (line: string, name: string) =>
  line.match(new RegExp(`[:,]${name}=("[^"]*"|[^,]*)`))?.[1].replace(/"/g, "");

export async function get(url: string, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(url, { credentials: "include", signal });
  if (!res.ok) throw new Error(`伺服器回應 ${res.status}`);
  return res;
}

async function load(url: string) {
  const res = await get(url);
  const lines = (await res.text()).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("不是有效的 HLS 清單");
  return { lines, base: res.url };
}

type List = Awaited<ReturnType<typeof load>>;

type HlsSegment = {
  url: string;
  keyUrl?: string;
  iv?: Uint8Array;
  sequence: number;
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
  const loaded = (await Promise.allSettled(urls.map(async (url) => ({ url, list: await load(url) }))))
    .flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));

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

  return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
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
  let choices: { label: string; url: string }[] = [];

  if (variants.length) {
    for (const v of variants) {
      const res = attr(v.info, "RESOLUTION")?.split("x")[1];
      const label = res ? `${res}p` : `${Math.round(Number(attr(v.info, "BANDWIDTH")) / 1000)}kbps`;

      // 同畫質只留流量最高的那個（清單已由高到低排序）
      if (!choices.some((c) => c.label === label)) {
        choices.push({ label, url: new URL(v.uri, base).href + audioOf(v.info) });
      }
    }

    choices.sort((a, b) => parseInt(b.label) - parseInt(a.label));
    quality = choices[0].label;
    media = await load(choices[0].url.split("#")[0]);
  }

  const segments: HlsSegment[] = [];
  let init: string | undefined;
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
        currentKey = undefined;
      }

      continue;
    }

    if (line.startsWith("#EXT-X-BYTERANGE")) {
      error ||= "此 HLS 格式（BYTERANGE）尚未支援";
    }

    if (line.startsWith("#EXT-X-MAP")) {
      const uri = new URL(attr(line, "URI")!, media.base).href;

      if (attr(line, "BYTERANGE") || (init && init !== uri)) {
        error ||= "此 fMP4 格式尚未支援";
      }

      init = uri;

      if (currentKey) {
        error ||= "目前尚未支援加密的 fMP4 初始化片段";
      }
    }

    if (!line.startsWith("#")) {
      segments.push({
        url: new URL(line, media.base).href,
        keyUrl: currentKey?.url,
        iv: currentKey?.iv,
        sequence,
      });
      sequence++;
    }
  }

  if (!media.lines.includes("#EXT-X-ENDLIST")) error ||= "直播影片尚未支援";
  if (!segments.length) error ||= "清單中沒有片段";

  const duration = media.lines.reduce(
    (sum, l) => sum + (l.startsWith("#EXTINF:") ? parseFloat(l.slice(8)) : 0),
    0,
  );

  const items: HlsSegment[] = [
    ...(init ? [{ url: init, sequence: 0 }] : []),
    ...segments,
  ];

  return {
    all: items.map((item) => item.url),
    items,
    fmp4: !!init,
    quality,
    duration,
    error,
    choices,
    protection,
    encryptionMethods: [...encryptionMethods],
    keyFormats: [...keyFormats],
  };
}

// 下載並解密 HLS 片段

async function fetchItems(
  items: HlsSegment[],
  onCount: (done: number) => void,
  signal?: AbortSignal,
) {
  const parts: Blob[] = [];
  const keys = new Map<string, Promise<CryptoKey>>();

  const getKey = (url: string) => {
    if (!keys.has(url)) {
      keys.set(
        url,
        (async () => {
          const response = await get(url, signal);
          const raw = await response.arrayBuffer();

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

  for (let i = 0; i < items.length; i += 4) {
    const batch = await Promise.all(
      items.slice(i, i + 4).map(async (item) => {
        const response = await get(item.url, signal);

        if (!item.keyUrl) return response.blob();

        const key = await getKey(item.keyUrl);
        const iv = item.iv ?? sequenceIv(item.sequence);

        // 建立由 ArrayBuffer 支援的 IV，符合 Web Crypto API 型別要求
        const ivBuffer = new ArrayBuffer(16);
        new Uint8Array(ivBuffer).set(iv);

        const encrypted = await response.arrayBuffer();

        try {
          const decrypted = await crypto.subtle.decrypt(
            { name: "AES-CBC", iv: ivBuffer },
            key,
            encrypted,
          );

          return new Blob([decrypted]);
        } catch {
          throw new Error("HLS AES-128 解密失敗，請確認金鑰與 IV 是否正確");
        }
      }),
    );

    parts.push(...batch);
    onCount(parts.length);
  }

  return parts;
}

// 回傳 [影片] 或 [影像, 聲音]
export async function downloadHls(
  url: string,
  onProgress: (percent: number) => void,
  prepare?: (segmentUrls: string[]) => Promise<unknown>,
  signal?: AbortSignal,
) {
  const [videoUrl, audio] = url.split("#audio=");
  const tracks = [await inspect(await load(videoUrl))];

  if (audio) {
    tracks.push(await inspect(await load(decodeURIComponent(audio))));
  }

  const error = tracks.find((t) => t.error)?.error;
  if (error) throw new Error(error);

  const all = tracks.flatMap((t) => t.items);
  const urls = [
    ...all.map((item) => item.url),
    ...all.flatMap((item) => item.keyUrl ? [item.keyUrl] : []),
  ];

  await prepare?.([...new Set(urls)]);

  let done = 0;
  const blobs: Blob[] = [];

  for (const track of tracks) {
    const type = track.fmp4 ? "video/mp4" : "video/mp2t";

    const parts = await fetchItems(
      track.items,
      (n) => onProgress(Math.round(((done + n) / all.length) * 100)),
      signal,
    );

    blobs.push(new Blob(parts, { type }));
    done += track.items.length;
  }

  return { blobs, ext: tracks[0].fmp4 ? "mp4" : "ts" };
}

export async function fetchAll(
  urls: string[],
  onCount: (done: number) => void,
  signal?: AbortSignal,
) {
  const parts: Blob[] = [];

  for (let i = 0; i < urls.length; i += 4) {
    // 一次抓 4 段，Promise.all 會保持原本順序
    parts.push(
      ...(await Promise.all(
        urls.slice(i, i + 4).map(async (u) => (await get(u, signal)).blob()),
      )),
    );

    onCount(parts.length);
  }

  return parts;
}
