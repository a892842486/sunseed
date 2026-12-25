// DASH：一份 XML 清單（.mpd），影像和聲音通常是分開的兩組片段。
import { get, sizeOfTracks, type Prepare } from "./hls.js";

const kids = (el: Element, name: string) => [...el.children].filter((c) => c.localName === name);
const attr = (el: Element | undefined, name: string) => el?.getAttribute(name) ?? "";
// ISO 時間長度，例如 PT1H2M3.5S
function seconds(text: string): number {
  const [, d, h, m, s] = text.match(/P(?:([\d.]+)D)?T?(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?/) ?? [];
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

async function parse(url: string) {
  const res = await get(url);
  const root = new DOMParser().parseFromString(await res.text(), "text/xml").documentElement;
  if (root.localName !== "MPD") throw new Error("不是 DASH 清單");
  const periods = kids(root, "Period");
  const period = periods[0];
  const duration = seconds(attr(root, "mediaPresentationDuration") || attr(period, "duration"));
  let error = "";
  if (attr(root, "type") === "dynamic") error ||= "直播影片尚未支援";
  if (periods.length > 1) error ||= "多段落（multi-Period）的 DASH 尚未支援";

  const protections = [...root.getElementsByTagName("ContentProtection")];

  const protectionSchemes = [
    ...new Set(
      protections
        .map((p) => p.getAttribute("schemeIdUri")?.toLowerCase())
        .filter((s): s is string => !!s),
    ),
  ];

  const protectionTypes = protectionSchemes.map((scheme) => {
    if (scheme.includes("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"))
      return "dash-widevine";

    if (scheme.includes("9a04f079-9840-4286-ab92-e65be0885f95"))
      return "dash-playready";

    if (scheme.includes("urn:mpeg:dash:mp4protection:2011"))
      return "dash-common-encryption";

    return "dash-unknown";
  });

  const protection = protectionTypes.length
    ? [...new Set(protectionTypes)]
    : ["none"];

  if (protections.length) {
    error ||= `DASH 保護方式：${protection.join(", ")}，目前尚未支援`;
  }

  const reps = kids(period, "AdaptationSet").flatMap((set) =>
    kids(set, "Representation").map((rep) => ({
      rep, set,
      id: attr(rep, "id"),
      kind: (attr(rep, "mimeType") || attr(set, "mimeType") || attr(set, "contentType")).split("/")[0],
      height: Number(attr(rep, "height")),
      bandwidth: Number(attr(rep, "bandwidth")),
    })),
  ).sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);

  // 把某個畫質展開成要下載的網址清單
  function segments({ rep, set, id, bandwidth }: (typeof reps)[number]): string[] {
    const chain = [root, period, set, rep];
    const base = chain.reduce((b, el) => {
      const child = kids(el, "BaseURL")[0]?.textContent?.trim();
      return child ? new URL(child, b).href : b;
    }, res.url);
    // 樣板可能寫在任一層，內層的屬性覆蓋外層
    const templates = chain.flatMap((el) => kids(el, "SegmentTemplate"));
    const get_ = (name: string) => templates.map((t) => attr(t, name)).filter(Boolean).pop() ?? "";
    if (!templates.length) {
      const list = chain.flatMap((el) => kids(el, "SegmentList")).pop();
      if (!list) return [base]; // 單一完整檔案
      const init = attr(kids(list, "Initialization")[0], "sourceURL");
      return [init, ...kids(list, "SegmentURL").map((s) => attr(s, "media"))].map((u) => new URL(u, base).href);
    }
    const fill = (pattern: string, number = 0, time = 0) => {
      const values: Record<string, string | number> = { RepresentationID: id, Bandwidth: bandwidth, Number: number, Time: time };
      return new URL(pattern.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (_, key, width) =>
        key ? String(values[key]).padStart(Number(width ?? 0), "0") : "$"), base).href;
    };
    const scale = Number(get_("timescale") || 1);
    let number = Number(get_("startNumber") || 1);
    const media = get_("media");
    const urls = get_("initialization") ? [fill(get_("initialization"))] : [];
    const timeline = templates.flatMap((t) => kids(t, "SegmentTimeline")).pop();
    if (timeline) {
      let time = 0;
      for (const s of kids(timeline, "S")) {
        const d = Number(attr(s, "d"));
        time = Number(attr(s, "t") || time);
        let repeat = Number(attr(s, "r") || 0);
        if (repeat < 0) repeat = Math.ceil((duration * scale - time) / d) - 1;
        for (let i = 0; i <= repeat; i++, time += d) urls.push(fill(media, number++, time));
      }
    } else {
      const count = Math.ceil(duration / (Number(get_("duration")) / scale));
      if (!Number.isFinite(count)) error ||= "無法判斷 DASH 片段數量";
      else for (let i = 0; i < count; i++) urls.push(fill(media, number++));
    }
    return urls;
  }

  const video = reps.filter((r) => r.kind === "video");
  const audio = reps.filter((r) => r.kind === "audio").sort((a, b) => b.bandwidth - a.bandwidth)[0];
  if (!video.length) error ||= "清單中沒有影像";
  return { duration, error, video, audio, segments, protection, protectionSchemes };
}

export async function findDash(urls: string[]) {
  const results = await Promise.allSettled(urls.map(async (url) => {
    const { duration, error, video, audio, protection, protectionSchemes } = await parse(url);
    const choices: { label: string; url: string; bandwidth?: number }[] = [];
    for (const v of video) {
      const label = v.height ? `${v.height}p` : `${Math.round(v.bandwidth / 1000)}kbps`;
      if (!choices.some((c) => c.label === label)) choices.push({ label, url: `${url.split("#")[0]}#rep=${encodeURIComponent(v.id)}`, bandwidth: v.bandwidth + (audio?.bandwidth ?? 0) });
    }
    return {
      url,
      duration,
      error,
      choices,
      quality: choices[0]?.label ?? "",
      protection,
      protectionSchemes,
    };
  }));
  const failed = urls.filter((_, i) => results[i].status === "rejected");
  return Object.assign(results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])), { failed });
}

// 把網址裡指定的畫質展開成 [影像] 或 [影像, 聲音] 的片段網址
async function dashTracks(url: string): Promise<string[][]> {
  const [manifest, wanted = ""] = url.split("#rep=");
  const { error, video, audio, segments } = await parse(manifest);
  if (error) throw new Error(error);
  const chosen = video.find((v) => v.id === decodeURIComponent(wanted)) ?? video[0];
  return [chosen, ...(audio ? [audio] : [])].map(segments);
}

export const sizeDash = async (url: string, prepare: Prepare) => sizeOfTracks(await dashTracks(url), prepare);

export async function openDash(url: string, prepare: Prepare) {
  const tracks = await dashTracks(url);
  await prepare(tracks.flat());
  return { tracks: tracks.map((list) => list.map((u) => ({ url: u }))), starts: [0], ext: "mp4" };
}
