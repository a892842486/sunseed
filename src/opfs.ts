// OPFS 暫存檔的清理。檔名一律以 sunseed- 開頭。
export async function discard(name: string | undefined): Promise<void> {
  if (!name) return;
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(name).catch(() => { });
}

// 清掉上次殘留的暫存檔（offscreen 重新啟動時，舊的下載都已失效）
export async function discardStale(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  for await (const name of root.keys() as AsyncIterable<string>) {
    if (name.startsWith("sunseed-")) await root.removeEntry(name).catch(() => { });
  }
}
