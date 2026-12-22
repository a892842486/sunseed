
import {
  ALL_FORMATS,
  BlobSource,
  EncodedAudioPacketSource,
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

// onStep：回報目前在做什麼
export async function merge(onStep: (text: string) => void, videoMedia: Media, audioMedia?: Media): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const filename = `sunseed-${crypto.randomUUID()}.mp4`;

  let writable: FileSystemWritableFileStream | undefined;
  let output: Output | undefined;
  const inputs: Input[] = [];

  try {
    const open = (media: Media) => {
      const source = media instanceof Blob
        ? new BlobSource(media)
        : new ReadableStreamSource(media, { maxCacheSize: CACHE });
      const input = new Input({ formats: ALL_FORMATS, source });
      inputs.push(input);
      return input;
    };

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

    // 永遠先處理時間較早的那一軌，讓兩軌的讀取位置保持接近
    const video$ = new EncodedPacketSink(video).packets()[Symbol.asyncIterator]();
    const audio$ = new EncodedPacketSink(audio).packets()[Symbol.asyncIterator]();
    const step = async <T>(label: string, task: Promise<T>): Promise<T> => {
      try {
        return await task;
      } catch (error) {
        throw new Error(`${label}：${error instanceof Error ? error.message : String(error)}`);
      }
    };

    let v = await step("讀取影片封包", video$.next());
    let a = await step("讀取音訊封包", audio$.next());

    while (!v.done || !a.done) {
      if (!v.done && (a.done || v.value.timestamp <= a.value.timestamp)) {
        await step("寫入影片封包", videoOut.add(v.value, { decoderConfig: videoConfig }));
        v = await step("讀取影片封包", video$.next());
      } else if (!a.done) {
        await step("寫入音訊封包", audioOut.add(a.value, { decoderConfig: audioConfig }));
        a = await step("讀取音訊封包", audio$.next());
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
