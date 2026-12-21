
// 影音合併：只把壓縮好的資料重新裝進一個 MP4，不重新編碼。
import {
  ALL_FORMATS, BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink,
  EncodedVideoPacketSource, Input, Mp4OutputFormat, Output,
} from "mediabunny";

export async function merge(videoBlob: Blob, audioBlob?: Blob): Promise<Blob> {
  const open = (blob: Blob) =>
    new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });

  // 單一影音檔（例如 TS）共用同一個 Input；
  // 分離影音則各自讀取。
  const videoInput = open(videoBlob);
  const audioInput = audioBlob ? open(audioBlob) : videoInput;

  const video = await videoInput.getPrimaryVideoTrack();
  const audio = await audioInput.getPrimaryAudioTrack();

  const videoCodec = video && (await video.getCodec());
  const audioCodec = audio && (await audio.getCodec());

  if (!video || !audio || !videoCodec || !audioCodec) {
    throw new Error("無法辨識影音編碼，不能合併");
  }

  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target,
  });

  const videoOut = new EncodedVideoPacketSource(videoCodec);
  const audioOut = new EncodedAudioPacketSource(audioCodec);

  output.addVideoTrack(videoOut);
  output.addAudioTrack(audioOut);

  await output.start();

  const videoConfig = await video.getDecoderConfig();
  const audioConfig = await audio.getDecoderConfig();

  if (!videoConfig || !audioConfig) {
    throw new Error("無法取得影音解碼設定，不能封裝成 MP4");
  }

  await Promise.all([
    (async () => {
      for await (const packet of new EncodedPacketSink(video).packets()) {
        await videoOut.add(packet, { decoderConfig: videoConfig });
      }
      videoOut.close();
    })(),
    (async () => {
      for await (const packet of new EncodedPacketSink(audio).packets()) {
        await audioOut.add(packet, { decoderConfig: audioConfig });
      }
      audioOut.close();
    })(),
  ]);

  await output.finalize();

  return new Blob([target.buffer!], { type: "video/mp4" });
}
