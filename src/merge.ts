
import {
  ALL_FORMATS,
  BlobSource,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  ReadableStreamSource,
  StreamTarget,
  type StreamTargetChunk,
} from "mediabunny";

// 影音合併：只把壓縮好的資料重新裝進一個 MP4，不重新編碼。
// 來源可以是暫存檔，或是還在下載中的資料流。
type Media = Blob | ReadableStream<Uint8Array>;
const CACHE = 64 * 2 ** 20; // 資料流讀過就丟，只保留這麼多供影像與聲音交錯讀取

// 影片的一節。通常整部只有一節；中途更換初始化片段（例如插入廣告）時會有好幾節，依序接起來
export type Section = { start: number; video: Media; audio?: Media };

const bytes = (data: AllowSharedBufferSource | undefined) =>
  data && (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
const same = (x: Uint8Array | undefined, y: Uint8Array | undefined) =>
  x?.length === y?.length && (x ?? []).every((b, i) => b === y![i]);

// 從 avcC / hvcC 取出解碼參數（SPS、PPS…），每筆前面加上 4 個位元組的長度，可直接放進影格資料
function parameterSets(codec: string, config: Uint8Array): Uint8Array {
  const out: number[] = [];
  let at = codec === "avc" ? 5 : 22;
  if ((config[at === 5 ? 4 : 21] & 3) !== 3) throw new Error("影片中途更換了編碼設定，無法合併");
  const copy = (count: number) => {
    for (; count > 0; count--) {
      const size = config[at] * 256 + config[at + 1];
      out.push(0, 0, ...config.subarray(at, at + 2 + size));
      at += 2 + size;
    }
  };
  if (codec === "avc") {
    copy(config[at++] & 31); // SPS
    copy(config[at++]); // PPS
  } else {
    for (let arrays = config[at++]; arrays > 0; arrays--) {
      at += 3;
      copy(config[at - 2] * 256 + config[at - 1]);
    }
  }
  return new Uint8Array(out);
}

// onStep：回報目前在做什麼
export async function merge(onStep: (text: string) => void, sections: Section[]): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const filename = `sunseed-${crypto.randomUUID()}.mp4`;

  let writable: FileSystemWritableFileStream | undefined;
  let output: Output | undefined;
  let inputs: Input[] = [];

  const step = async <T>(label: string, task: Promise<T>): Promise<T> => {
    try {
      return await task;
    } catch (error) {
      throw new Error(`${label}：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const open = (media: Media) => {
    const source = media instanceof Blob
      ? new BlobSource(media)
      : new ReadableStreamSource(media, { maxCacheSize: CACHE });
    const input = new Input({ formats: ALL_FORMATS, source });
    inputs.push(input);
    return input;
  };

  // 打開一節，讀出編碼設定
  const openSection = async ({ video: videoMedia, audio: audioMedia }: Section) => {
    const videoInput = open(videoMedia);
    if (videoMedia instanceof Blob) {
      videoInput.source.on("read", ({ end }) => onStep(`合併轉檔 ${Math.floor((end / videoMedia.size) * 100)}%`));
    }
    const audioInput = audioMedia ? open(audioMedia) : videoInput;

    const video = await videoInput.getPrimaryVideoTrack();
    const audio = await audioInput.getPrimaryAudioTrack();

    const videoCodec = video && (await video.getCodec());
    const audioCodec = audio && (await audio.getCodec());

    if (!video || !audio || !videoCodec || !audioCodec) {
      throw new Error("無法辨識影音編碼，不能合併");
    }

    const videoConfig = await video.getDecoderConfig();
    const audioConfig = await audio.getDecoderConfig();

    if (!videoConfig || !audioConfig) {
      throw new Error("無法取得影音解碼設定，不能封裝成 MP4");
    }

    return { video, audio, videoCodec, audioCodec, videoConfig, audioConfig };
  };

  try {
    let current = await openSection(sections[0]);
    const { videoCodec, audioCodec, videoConfig, audioConfig } = current; // MP4 只記第一節的設定

    const handle = await root.getFileHandle(filename, { create: true });
    writable = await handle.createWritable();

    output = new Output({
      format: new Mp4OutputFormat({ fastStart: false }),
      target: new StreamTarget(
        writable as unknown as WritableStream<StreamTargetChunk>,
        { chunked: true },
      ),
    });

    const videoOut = new EncodedVideoPacketSource(videoCodec);
    const audioOut = new EncodedAudioPacketSource(audioCodec);

    output.addVideoTrack(videoOut);
    output.addAudioTrack(audioOut);

    await output.start();

    let end = 0; // 目前已寫到的時間
    let changed = false; // 影像設定換過之後，每個關鍵影格都要自帶解碼參數

    for (const [index, section] of sections.entries()) {
      if (index) {
        for (const input of inputs) input.dispose(); // 上一節已讀完，釋放記憶體
        inputs = [];
        current = await openSection(section);
      }

      const first = bytes(videoConfig.description);
      const description = bytes(current.videoConfig.description);
      if (current.videoCodec !== videoCodec || !first !== !description) {
        throw new Error("影片中途更換了影像格式，無法合併成一個檔案");
      }
      if (
        current.audioCodec !== audioCodec ||
        current.audioConfig.sampleRate !== audioConfig.sampleRate ||
        current.audioConfig.numberOfChannels !== audioConfig.numberOfChannels ||
        !same(bytes(current.audioConfig.description), bytes(audioConfig.description))
      ) {
        throw new Error("影片中途更換了聲音格式，無法合併成一個檔案");
      }
      changed ||= !same(first, description);
      const prefix = changed && description && (videoCodec === "avc" || videoCodec === "hevc")
        ? parameterSets(videoCodec, description)
        : undefined;

      // 永遠先處理時間較早的那一軌，讓兩軌的讀取位置保持接近
      const video$ = new EncodedPacketSink(current.video).packets()[Symbol.asyncIterator]();
      const audio$ = new EncodedPacketSink(current.audio).packets()[Symbol.asyncIterator]();

      let v = await step("讀取影片封包", video$.next());
      let a = await step("讀取音訊封包", audio$.next());

      // 每一節的時間常從 0 重新開始，平移到它在整部影片中的位置
      const begin = Math.min(v.done ? Infinity : v.value.timestamp, a.done ? Infinity : a.value.timestamp);
      const shift = sections.length > 1 && Number.isFinite(begin) ? Math.max(section.start, end) - begin : 0;
      const place = (packet: EncodedPacket, data = packet.data) => {
        const timestamp = packet.timestamp + shift;
        end = Math.max(end, timestamp + packet.duration);
        return shift || data !== packet.data ? packet.clone({ timestamp, data }) : packet;
      };
      const withPrefix = (packet: EncodedPacket) => {
        if (!prefix || packet.type !== "key") return packet.data;
        const data = new Uint8Array(prefix.length + packet.data.length);
        data.set(prefix);
        data.set(packet.data, prefix.length);
        return data;
      };

      while (!v.done || !a.done) {
        if (!v.done && (a.done || v.value.timestamp <= a.value.timestamp)) {
          await step("寫入影片封包", videoOut.add(place(v.value, withPrefix(v.value)), { decoderConfig: videoConfig }));
          v = await step("讀取影片封包", video$.next());
        } else if (!a.done) {
          await step("寫入音訊封包", audioOut.add(place(a.value), { decoderConfig: audioConfig }));
          a = await step("讀取音訊封包", audio$.next());
        }
      }
    }

    onStep("正在完成檔案…");
    videoOut.close();
    audioOut.close();

    try {
      await output.finalize();
    } catch (error) {
      throw new Error(
        `完成 MP4 封裝：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return await handle.getFile();
  } catch (error) {
    await output?.cancel().catch(() => { }); // 先放開檔案，否則暫存檔刪不掉
    await writable?.abort().catch(() => { });
    await root.removeEntry(filename).catch(() => { });

    throw error;
  } finally {
    for (const input of inputs) input.dispose(); // 停止還沒讀完的資料流
  }
}
