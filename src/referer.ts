// extra：播放器另外帶的特殊標頭名稱（只記名稱、不記內容），供除錯用
export type Headers = { referer?: string; origin?: string; extra?: string[] };

// 只改「本擴充功能自己」發出的請求。
// 規則 1 是通用的（最後一次設定）；另外每個主機各有一條，讓同時進行的下載不互相覆蓋。
export async function useHeaders(headers: Headers | undefined, urls: string[]): Promise<void> {
  if (!headers?.referer && !headers?.origin) {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1] });
    return;
  }
  const requestHeaders = (["referer", "origin"] as const).map((header) =>
    headers[header]
      ? { header, operation: "set" as const, value: headers[header] }
      : { header, operation: "remove" as const },
  );
  const rule = (id: number, priority: number, host?: string) => ({
    id,
    priority,
    action: { type: "modifyHeaders" as const, requestHeaders },
    condition: {
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["xmlhttprequest" as const, "media" as const, "image" as const],
      ...(host ? { requestDomains: [host] } : {}),
    },
  });
  const hostRules = [...new Set(urls.map((u) => new URL(u).hostname))].map((host) => {
    const hash = [...host].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1_000_000, 0);
    return rule(hash + 2, 2, host);
  });
  const addRules = [rule(1, 1), ...hostRules];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: addRules.map((r) => r.id), addRules });
}
