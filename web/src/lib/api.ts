/* 浏览器直连 OpenAI 兼容 API。没有后端、没有代理：
   能不能直连取决于供应商的 CORS，失败时如实分类报错，
   绝不把 Key 发到供应商地址以外的任何地方。 */
import type { ProviderConfig, ProviderPreset } from "../data/providers";

export class ApiError extends Error {
  kind: "cors" | "http" | "parse" | "config";
  constructor(kind: ApiError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

function headers(config: ProviderConfig): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey.trim()) h.Authorization = `Bearer ${config.apiKey.trim()}`;
  return h;
}

function base(config: ProviderConfig): string {
  const b = config.baseUrl.trim().replace(/\/+$/, "");
  if (!b) throw new ApiError("config", "还没填接口地址");
  return b;
}

async function call(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError(
      "cors",
      "浏览器直连被拦截（多半是该供应商不允许跨域 CORS，或网络不通）。这家需要代理才能用，换一家标「直连实测通」的试试。",
    );
  }
  return res;
}

async function readError(res: Response): Promise<string> {
  try {
    const t = await res.text();
    return t.slice(0, 300) || res.statusText;
  } catch {
    return res.statusText;
  }
}

/** 连通测试：GET /models。401/403 也算「直连通了、只是 Key 不对/没填」。 */
export async function testProvider(
  preset: ProviderPreset,
  config: ProviderConfig,
): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await call(`${base(config)}/models`, { headers: headers(config) });
    if (res.ok) {
      let count = "";
      try {
        const j = (await res.json()) as { data?: unknown[] };
        if (Array.isArray(j.data)) count = `，模型表 ${j.data.length} 个`;
      } catch { /* 非 JSON 也算通 */ }
      return { ok: true, message: `直连通${count}` };
    }
    if (res.status === 401 || res.status === 403)
      return {
        ok: false,
        message: preset.keyless
          ? `直连通了但被拒（${res.status}）：这家免 Key 额度可能已耗尽或需要 Key`
          : `直连通了，但 Key 不对或没填（${res.status}）`,
      };
    return { ok: false, message: `直连通了，接口回 ${res.status}：${await readError(res)}` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export async function chatComplete(
  config: ProviderConfig,
  messages: { role: "system" | "user" | "assistant"; content: string }[],
): Promise<string> {
  const res = await call(`${base(config)}/chat/completions`, {
    method: "POST",
    headers: headers(config),
    body: JSON.stringify({ model: config.model, messages, temperature: 0.7 }),
  });
  if (!res.ok)
    throw new ApiError("http", `对话接口回 ${res.status}：${await readError(res)}`);
  const j = (await res.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[];
  } | null;
  const text = j?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new ApiError("parse", "对话接口没返回内容");
  return text;
}

/** 生图：POST /images/generations，返回 Blob（url 型会再拉一次图，同样受 CORS 约束） */
export async function generateImage(
  config: ProviderConfig,
  prompt: string,
  size = "768x1344",
): Promise<Blob> {
  const res = await call(`${base(config)}/images/generations`, {
    method: "POST",
    headers: headers(config),
    body: JSON.stringify({ model: config.model, prompt, size, n: 1 }),
  });
  if (!res.ok)
    throw new ApiError("http", `生图接口回 ${res.status}：${await readError(res)}`);
  const j = (await res.json().catch(() => null)) as {
    data?: { url?: string; b64_json?: string }[];
  } | null;
  const item = j?.data?.[0];
  if (item?.b64_json) {
    const bin = atob(item.b64_json);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/png" });
  }
  if (item?.url) {
    const img = await call(item.url, {});
    if (!img.ok) throw new ApiError("http", `图片下载失败 ${img.status}`);
    return img.blob();
  }
  throw new ApiError("parse", "生图接口没返回图片");
}
