// content script 不能用 import / export，所以用 IIFE 包起來避免污染全域。
(() => {
  // popup 詢問時，找出網頁內嵌程式碼裡寫到的影片網址（常包含其他畫質）
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message.type !== "scan") return;
    const text = [...document.scripts].map((s) => s.textContent).join("\n")
      .replace(/\\u002[fF]/g, "/").replace(/\\\//g, "/").replace(/\\u0026|&amp;/g, "&");
    const urls = [...new Set(text.match(/https?:\/\/[^"'\s<>\\]+?\.(?:mp4|webm|m3u8)(?:\?[^"'\s<>\\]*)?/gi))];
    if (urls.length) respond(urls.slice(0, 20)); // 沒找到就不回覆，讓其他 frame 回覆
  });

  function send(src: string, known?: { duration: number; height: number }): void {
    if (!src.startsWith("http") || !/\.(mp4|m4v|webm|m3u8|mpd)$/i.test(new URL(src).pathname)) return;
    void chrome.runtime.sendMessage({ type: "video", url: src, known });
  }

  function report(target: EventTarget | null): void {
    if (!(target instanceof HTMLVideoElement)) return;
    // <source> 常常列出同一部影片的各種畫質；正在播的最後回報
    target.querySelectorAll("source").forEach((source) => send(source.src));
    // 順便附上長度，popup 就不必再讀一次
    send(target.currentSrc, target.duration > 0 && target.duration < Infinity
      ? { duration: target.duration, height: target.videoHeight } : undefined);
  }

  const captured = new WeakMap<HTMLVideoElement, string>(); // 不必再截圖的影片
  let lastTry = 0;

  // 回報畫面上的影片資訊：解析度、長度、目前畫面
  function describe(video: EventTarget | null): void {
    if (!(video instanceof HTMLVideoElement) || video.clientWidth < 200 || !video.videoWidth) return;
    let thumb = video.poster;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = Math.round((320 * video.videoHeight) / video.videoWidth);
      canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
      // 全黑畫面不用，保留封面圖，等播到有內容的畫面再截
      const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
      let sum = 0;
      for (let i = 0; i < pixels.length; i += 400) sum += pixels[i] + pixels[i + 1] + pixels[i + 2];
      if (sum / (pixels.length / 400) / 3 > 16) {
        thumb = canvas.toDataURL("image/jpeg", 0.7);
        captured.set(video, video.currentSrc);
      }
    } catch {
      // 跨網域影片不允許擷取畫面，退回用封面圖；再試也一樣，不必重試
      captured.set(video, video.currentSrc);
    }
    const info = { thumb, height: video.videoHeight, duration: video.duration };
    void chrome.runtime.sendMessage({ type: "info", info });
  }
  for (const name of ["loadeddata", "durationchange", "playing", "pause", "seeked"]) {
    document.addEventListener(name, (e) => describe(e.target), true);
  }
  // 還沒截到有內容的畫面時，播放中每 3 秒再試一次
  document.addEventListener("timeupdate", (e) => {
    const video = e.target as HTMLVideoElement;
    if (captured.get(video) === video.currentSrc || Date.now() - lastTry < 3000) return;
    lastTry = Date.now();
    describe(video);
  }, true);
  document.querySelectorAll("video").forEach(describe);

  // 媒體事件不會冒泡，第三個參數 true（捕獲階段）才收得到
  for (const name of ["loadedmetadata", "play"]) {
    document.addEventListener(name, (e) => report(e.target), true);
  }
  document.querySelectorAll("video").forEach(report);
})();
