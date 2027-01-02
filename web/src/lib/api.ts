/* 浏览器直连 API。没有后端、没有代理：能不能直连取决于供应商的 CORS，
   失败时如实分类报错，绝不把 Key 发到供应商地址以外的任何地方。
   生视频三家异步形状与九尾空间版已实测适配一致（只搬接口形状）：
   - 智谱 CogVideoX：POST /videos/generations 拿 id，GET /async-result/{id}
     轮询 task_status，成功取 video_result[0].url；
   - Agnes：POST /videos 拿 video_id，GET {origin}/agnesapi?video_id=…
     轮询，completed 取顶层 url；
   - 硅基流动：POST /video/submit 拿 requestId，POST /video/status 轮询，
     Succeed 取 results.videos[0].url；
   - 其余 OpenAI 兼容网关：按智谱形 /videos/generations + /async-result 试，
     不对如实报错。
   配音：POST /audio/speech 同步合成（硅基 CosyVoice 音色形如
   FunAudioLLM/CosyVoice2-0.5B:anna，只写 anna 时自动补模型前缀）。 */
import type { ProviderConfig, ProviderPreset } from "../data/providers";

export class ApiError extends Error {
  kind: "cors" | "http" | "parse" | "config" | "abort";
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

function hostOf(config: ProviderConfig): string {
  try { return new URL(base(config)).hostname.toLowerCase(); } catch { return ""; }
}

async function call(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError")
      throw new ApiError("abort", "已中断");
    throw new ApiError(
      "cors",
      "浏览器直连被拦截（多半是该供应商不允许跨域 CORS，或网络不通）。这家需要代理才能用，换一家标「直连实测通」的试试。",
    );
  }
}

async function readError(res: Response): Promise<string> {
  try {
    const t = await res.text();
    try {
      const j = JSON.parse(t) as { error?: { message?: string } | string; message?: string };
      const m = typeof j.error === "string" ? j.error : j.error?.message ?? j.message;
      if (m) return String(m).slice(0, 300);
    } catch { /* 非 JSON 用原文 */ }
    return t.slice(0, 300) || res.statusText;
  } catch {
    return res.statusText;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = window.setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      window.clearTimeout(t);
      reject(new ApiError("abort", "已中断"));
    }, { once: true });
  });
}

export function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("参考图读取失败"));
    r.readAsDataURL(blob);
  });
}

/** 没填 Key 时的中文提示：不报 401、不让人去复制 Key，直接指免 Key 通道 */
export const NO_KEY_HINT =
  "还没填 Key——不用去复制。这家需要 Key 才能用；想直接对话，点设置页顶部「一键启用免Key通道」，对话默认走 Kilo 免 Key，不填任何 Key 也能聊。";

/** 连通测试：GET /models。没填 Key 的通道不发请求、不撞 401，直接中文提示。 */
export async function testProvider(
  preset: ProviderPreset,
  config: ProviderConfig,
): Promise<{ ok: boolean; message: string }> {
  if (!preset.keyless && !config.apiKey.trim())
    return { ok: false, message: NO_KEY_HINT };
  if (hostOf(config) === "image.pollinations.ai") {
    try {
      const res = await call(
        `${base(config)}/prompt/${encodeURIComponent("a small bridge")}?width=64&height=64&nologo=true&seed=1`,
        {},
      );
      if (res.ok && (res.headers.get("content-type") || "").includes("image"))
        return { ok: true, message: "免 Key 直连通，已真出一张小图验证，不用填 Key" };
      return { ok: false, message: `免 Key 生图这次没通（${res.status}），可能限流，稍后再试；不用去填 Key` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }
  try {
    const res = await call(`${base(config)}/models`, { headers: headers(config) });
    if (res.ok) {
      let count = "";
      try {
        const j = (await res.json()) as { data?: unknown[] };
        if (Array.isArray(j.data)) count = `，模型表 ${j.data.length} 个`;
      } catch { /* 非 JSON 也算通 */ }
      return {
        ok: true,
        message: preset.keyless
          ? `免 Key 直连通${count}，不用填 Key 就能直接对话`
          : `直连通${count}`,
      };
    }
    if (res.status === 401 || res.status === 403)
      return {
        ok: false,
        message: preset.keyless
          ? `这家免 Key 额度可能已耗尽或临时限流（${res.status}），稍后再试；不用去填 Key`
          : `填的 Key 不对或已过期（${res.status}）。也可以不用这家：点设置页顶部「一键启用免Key通道」，走 Kilo 免 Key 直接对话`,
      };
    return { ok: false, message: `直连通了，接口回 ${res.status}：${await readError(res)}` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** 运行时 401/403 说人话：没 Key 就指免 Key，有 Key 就说 Key 可能不对 */
function httpError(label: string, status: number, config: ProviderConfig, detail: string): ApiError {
  if (status === 401 || status === 403) {
    return new ApiError(
      "http",
      config.apiKey.trim()
        ? `${label}被拒（${status}）：填的 Key 可能不对或已过期。也可以去 API 设置点顶部「一键启用免Key通道」，走 Kilo 免 Key`
        : `${label}被拒（${status}）：这家没填 Key。${NO_KEY_HINT}`,
    );
  }
  return new ApiError("http", `${label}回 ${status}：${detail}`);
}

export async function chatComplete(
  config: ProviderConfig,
  messages: { role: "system" | "user" | "assistant"; content: string }[],
  signal?: AbortSignal,
): Promise<string> {
  const res = await call(`${base(config)}/chat/completions`, {
    method: "POST",
    headers: headers(config),
    body: JSON.stringify({ model: config.model, messages, temperature: 0.7 }),
    signal,
  });
  if (!res.ok) throw httpError("对话接口", res.status, config, await readError(res));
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
  signal?: AbortSignal,
): Promise<Blob> {
  /* Pollinations 老接口：GET /prompt/{提示词}?width&height，免 Key */
  if (hostOf(config) === "image.pollinations.ai") {
    const [w, h] = size.split("x").map((n) => Math.min(1280, Math.max(64, parseInt(n, 10) || 768)));
    const seed = Math.floor(Math.random() * 1000000);
    const model = config.model.trim() ? `&model=${encodeURIComponent(config.model.trim())}` : "";
    const res = await call(
      `${base(config)}/prompt/${encodeURIComponent(prompt.slice(0, 1500))}?width=${w}&height=${h || 1344}&nologo=true&seed=${seed}${model}`,
      { signal },
    );
    if (!res.ok)
      throw new ApiError("http", `免 Key 生图回 ${res.status}（可能限流），稍后再试或换一家`);
    const blob = await res.blob();
    if (!blob.size || !(blob.type || "").includes("image"))
      throw new ApiError("parse", "免 Key 生图没返回图片");
    return blob;
  }
  const res = await call(`${base(config)}/images/generations`, {
    method: "POST",
    headers: headers(config),
    body: JSON.stringify({ model: config.model, prompt, size, n: 1 }),
    signal,
  });
  if (!res.ok) throw httpError("生图接口", res.status, config, await readError(res));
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
    const img = await call(item.url, { signal });
    if (!img.ok) throw new ApiError("http", `图片下载失败 ${img.status}`);
    return img.blob();
  }
  throw new ApiError("parse", "生图接口没返回图片");
}

/** 配音：POST /audio/speech，响应体直接是音频字节 */
export async function synthesizeSpeech(
  config: ProviderConfig,
  text: string,
  opts: { voice?: string; speed?: number } = {},
  signal?: AbortSignal,
): Promise<Blob> {
  const host = hostOf(config);
  let voice = (opts.voice ?? "").trim();
  if (host.includes("siliconflow")) {
    if (!voice) voice = `${config.model}:anna`;
    else if (!voice.includes(":")) voice = `${config.model}:${voice}`;
  } else if (!voice) voice = "alloy";
  const res = await call(`${base(config)}/audio/speech`, {
    method: "POST",
    headers: headers(config),
    body: JSON.stringify({
      model: config.model,
      input: text,
      voice,
      response_format: "mp3",
      ...(opts.speed && opts.speed !== 1 ? { speed: opts.speed } : {}),
    }),
    signal,
  });
  if (!res.ok) throw httpError("配音接口", res.status, config, await readError(res));
  const blob = await res.blob();
  if (!blob.size) throw new ApiError("parse", "配音接口返回空音频");
  if ((blob.type || "").includes("json")) {
    const t = (await blob.text()).slice(0, 300);
    throw new ApiError("parse", `配音接口返回的不是音频：${t}`);
  }
  return blob.type ? blob : new Blob([blob], { type: "audio/mpeg" });
}

export interface VideoOpts {
  duration?: number;
  aspect?: string;
  /** 首帧参考图 data URI（上游图片节点） */
  firstFrame?: string;
  onProgress?: (msg: string, taskId?: string) => void;
  signal?: AbortSignal;
}

async function downloadVideo(url: string, signal?: AbortSignal): Promise<Blob> {
  const res = await call(url, { signal });
  if (!res.ok) throw new ApiError("http", `成片下载失败 ${res.status}（链接可能已过期，重新生成）`);
  const blob = await res.blob();
  if (!blob.size) throw new ApiError("parse", "成片下载为空");
  return blob.type ? blob : new Blob([blob], { type: "video/mp4" });
}

/** 生视频：提交→轮询→下载成片。轮询约 8 秒一次、上限 15 分钟，可中断。 */
export async function generateVideo(
  config: ProviderConfig,
  prompt: string,
  opts: VideoOpts = {},
): Promise<Blob> {
  const host = hostOf(config);
  const duration = Math.min(15, Math.max(3, Math.round(opts.duration ?? 5)));
  const aspect = opts.aspect || "9:16";
  const deadline = Date.now() + 15 * 60 * 1000;
  const tick = async (label: string, taskId?: string) => {
    const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    opts.onProgress?.(`${label}（剩约 ${Math.floor(left / 60)}分${left % 60}秒上限）`, taskId);
    if (Date.now() > deadline)
      throw new ApiError("http", "生视频轮询超过 15 分钟未出片，任务可能还在供应商队列里，稍后重新运行或去供应商控制台查");
    await sleep(8000, opts.signal);
  };

  if (host.includes("agnes-ai")) {
    const res = await call(`${base(config)}/videos`, {
      method: "POST", headers: headers(config), signal: opts.signal,
      body: JSON.stringify({
        model: config.model, prompt,
        mode: opts.firstFrame ? "reference" : "text",
        seconds: String(Math.min(12, Math.max(4, duration))),
        size: "720P", aspect_ratio: aspect, n: 1,
        ...(opts.firstFrame ? { images: [opts.firstFrame] } : {}),
      }),
    });
    if (!res.ok) throw new ApiError("http", `Agnes 提交回 ${res.status}：${await readError(res)}`);
    const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const videoId = String(j?.video_id ?? j?.id ?? j?.task_id ?? "");
    if (!videoId) throw new ApiError("parse", "Agnes 没返回 video_id");
    const origin = new URL(base(config)).origin;
    for (;;) {
      const q = await call(
        `${origin}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(config.model)}`,
        { headers: headers(config), signal: opts.signal },
      );
      if (!q.ok) throw new ApiError("http", `Agnes 查询回 ${q.status}：${await readError(q)}`);
      const s = (await q.json().catch(() => null)) as Record<string, unknown> | null;
      const status = String(s?.status ?? "");
      if (status === "completed" && typeof s?.url === "string")
        return downloadVideo(s.url, opts.signal);
      if (status === "failed")
        throw new ApiError("http", `Agnes 生成失败：${JSON.stringify(s?.error ?? s).slice(0, 300)}`);
      await tick(`Agnes 排队/生成中 ${status || "…"}`, videoId);
    }
  }

  if (host.includes("siliconflow")) {
    const res = await call(`${base(config)}/video/submit`, {
      method: "POST", headers: headers(config), signal: opts.signal,
      body: JSON.stringify({
        model: config.model, prompt,
        duration: Math.min(15, Math.max(5, duration)),
        resolution: "768p", ratio: aspect,
        ...(opts.firstFrame ? { images: [{ url: opts.firstFrame, role: "first_frame" }] } : {}),
      }),
    });
    if (!res.ok) throw new ApiError("http", `硅基流动提交回 ${res.status}：${await readError(res)}`);
    const j = (await res.json().catch(() => null)) as { requestId?: string } | null;
    if (!j?.requestId) throw new ApiError("parse", "硅基流动没返回 requestId");
    for (;;) {
      const q = await call(`${base(config)}/video/status`, {
        method: "POST", headers: headers(config), signal: opts.signal,
        body: JSON.stringify({ requestId: j.requestId }),
      });
      if (!q.ok) throw new ApiError("http", `硅基流动查询回 ${q.status}：${await readError(q)}`);
      const s = (await q.json().catch(() => null)) as {
        status?: string; reason?: string;
        results?: { videos?: { url?: string }[] };
      } | null;
      if (s?.status === "Succeed" && s.results?.videos?.[0]?.url)
        return downloadVideo(s.results.videos[0].url, opts.signal);
      if (s?.status === "Failed")
        throw new ApiError("http", `硅基流动生成失败：${s.reason ?? "未知原因"}`);
      await tick(`硅基流动 ${s?.status ?? "排队中"}`, j.requestId);
    }
  }

  /* 智谱 CogVideoX 及同形网关 */
  const res = await call(`${base(config)}/videos/generations`, {
    method: "POST", headers: headers(config), signal: opts.signal,
    body: JSON.stringify({
      model: config.model, prompt,
      duration: duration > 7 ? 10 : 5,
      watermark_enabled: false,
      ...(opts.firstFrame ? { image_url: opts.firstFrame } : {}),
    }),
  });
  if (!res.ok) throw new ApiError("http", `生视频提交回 ${res.status}：${await readError(res)}`);
  const j = (await res.json().catch(() => null)) as { id?: string } | null;
  if (!j?.id) throw new ApiError("parse", "生视频接口没返回任务 id");
  for (;;) {
    const q = await call(`${base(config)}/async-result/${encodeURIComponent(j.id)}`, {
      headers: headers(config), signal: opts.signal,
    });
    if (!q.ok) throw new ApiError("http", `生视频查询回 ${q.status}：${await readError(q)}`);
    const s = (await q.json().catch(() => null)) as {
      task_status?: string; video_result?: { url?: string }[];
    } | null;
    if (s?.task_status === "SUCCESS" && s.video_result?.[0]?.url)
      return downloadVideo(s.video_result[0].url, opts.signal);
    if (s?.task_status === "FAIL")
      throw new ApiError("http", "生视频任务失败（FAIL），换提示词或稍后重试");
    await tick(`生视频 ${s?.task_status ?? "处理中"}`, j.id);
  }
}
