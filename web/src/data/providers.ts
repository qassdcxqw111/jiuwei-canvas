/* 供应商预设：只有公开的接口地址与模型名，绝不写死任何 Key。
   Key 由使用者在设置页填，只存浏览器 localStorage。
   CORS 标注为 2027-01-02 带 Origin 头实测 /models 响应头的结果：
   标「直连实测通」的返回了 Access-Control-Allow-Origin，浏览器可直连；
   未实测的如实标「待实测」，设置页点「测试」当场验证，
   不通会如实提示需代理，不假装能用。 */

export type Channel = "chat" | "image" | "video" | "voice";

export interface ProviderPreset {
  id: string;
  name: string;
  channel: Channel;
  baseUrl: string;
  model: string;
  freeNote: string;
  cors: string;
  keyless?: boolean;
}

export const CHANNEL_LABEL: Record<Channel, string> = {
  chat: "对话",
  image: "生图",
  video: "生视频",
  voice: "配音",
};

export const PROVIDER_PRESETS: ProviderPreset[] = [
  // ---- 对话 ----
  { id: "zhipu-chat", name: "智谱 GLM", channel: "chat", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.7-flash", freeNote: "免费档", cors: "直连实测通（回显 Origin）" },
  { id: "openrouter-chat", name: "OpenRouter", channel: "chat", baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free", freeNote: "15 个免费模型，约 50 次/天", cors: "直连实测通（ACAO: *）" },
  { id: "kilo-chat", name: "Kilo Gateway", channel: "chat", baseUrl: "https://ai-gateway.kilo.ai/api/v1", model: "kilo-auto/free", freeNote: "免 Key，约 200 次/小时/网络；部分免费模型可能记录提示词，只跑不敏感的活", cors: "直连实测通（ACAO: *）", keyless: true },
  { id: "groq-chat", name: "Groq", channel: "chat", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", freeNote: "免费档每天约 100 次", cors: "直连实测通（ACAO: *）" },
  { id: "siliconflow-chat", name: "硅基流动", channel: "chat", baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen3-8B", freeNote: "部分小模型免费", cors: "直连实测通（ACAO: *）" },
  { id: "bailian-chat", name: "阿里云百炼", channel: "chat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-flash", freeNote: "新人每模型 100 万 token 免费（开「用完即停」防扣费）", cors: "直连实测通（ACAO: *）" },
  { id: "modelscope-chat", name: "魔搭 ModelScope", channel: "chat", baseUrl: "https://api-inference.modelscope.cn/v1", model: "Qwen/Qwen3-8B", freeNote: "免费额度，热门模型会拥挤 429", cors: "待实测" },
  { id: "pollinations-chat", name: "Pollinations", channel: "chat", baseUrl: "https://gen.pollinations.ai/v1", model: "openai", freeNote: "免 Key 共享额度很小，易耗尽", cors: "直连实测通（ACAO: *）", keyless: true },
  { id: "cloudflare-chat", name: "Cloudflare Workers AI", channel: "chat", baseUrl: "https://api.cloudflare.com/client/v4/accounts/你的AccountID/ai/v1", model: "@cf/meta/llama-3.1-8b-instruct", freeNote: "每天 1 万 Neurons；地址里的 AccountID 换成自己的", cors: "待实测，可能需代理" },
  { id: "custom-chat", name: "自定义（OpenAI 兼容）", channel: "chat", baseUrl: "", model: "", freeNote: "填任意 OpenAI 兼容地址", cors: "待实测" },
  // ---- 生图 ----
  { id: "siliconflow-image", name: "硅基流动 Kolors", channel: "image", baseUrl: "https://api.siliconflow.cn/v1", model: "Kwai-Kolors/Kolors", freeNote: "Kolors 免费", cors: "直连实测通（ACAO: *）" },
  { id: "zhipu-image", name: "智谱 CogView", channel: "image", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "cogview-3-flash", freeNote: "免费档", cors: "直连实测通（回显 Origin）" },
  { id: "agnes-image", name: "Agnes Image", channel: "image", baseUrl: "https://apihub.agnes-ai.com/v1", model: "agnes-image-2.5-flash", freeNote: "限时免费（以官网为准）", cors: "待实测" },
  { id: "pollinations-image", name: "Pollinations 生图", channel: "image", baseUrl: "https://gen.pollinations.ai/v1", model: "flux", freeNote: "免 Key 共享额度很小", cors: "直连实测通（ACAO: *）", keyless: true },
  { id: "custom-image", name: "自定义（OpenAI 兼容）", channel: "image", baseUrl: "", model: "", freeNote: "填任意 OpenAI 兼容地址", cors: "待实测" },
  // ---- 生视频（异步提交→轮询→下载，已接通）----
  { id: "zhipu-video", name: "智谱 CogVideoX", channel: "video", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "cogvideox-flash", freeNote: "免费档；异步生成已接通（5/10 秒两档）", cors: "直连实测通（回显 Origin）" },
  { id: "agnes-video", name: "Agnes Video", channel: "video", baseUrl: "https://apihub.agnes-ai.com/v1", model: "agnes-video-2.5-flash", freeNote: "限时免费；队列常满，异步生成已接通", cors: "待实测" },
  { id: "siliconflow-video", name: "硅基流动 MiniMax-H3", channel: "video", baseUrl: "https://api.siliconflow.cn/v1", model: "MiniMaxAI/MiniMax-H3", freeNote: "付费约 ¥0.5/秒，慎开；异步生成已接通", cors: "直连实测通（ACAO: *）" },
  { id: "custom-video", name: "自定义（智谱同形异步）", channel: "video", baseUrl: "", model: "", freeNote: "按 /videos/generations + /async-result 形状调用", cors: "待实测" },
  // ---- 配音（/audio/speech 同步合成，已接通）----
  { id: "siliconflow-voice", name: "硅基流动 CosyVoice", channel: "voice", baseUrl: "https://api.siliconflow.cn/v1", model: "FunAudioLLM/CosyVoice2-0.5B", freeNote: "约 ¥0.05/千字符走赠金；合成已接通，音色 anna/bella/charles 等", cors: "直连实测通（ACAO: *）" },
  { id: "custom-voice", name: "自定义（OpenAI 兼容 TTS）", channel: "voice", baseUrl: "", model: "", freeNote: "按 /audio/speech 形状调用", cors: "待实测" },
];

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  enabled: boolean;
}

const LS_KEY = "jiuwei-web-providers-v1";

export function loadProviderConfigs(): Record<string, ProviderConfig> {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) return JSON.parse(raw) as Record<string, ProviderConfig>;
  } catch { /* 本地存储不可用时用默认 */ }
  return {};
}

export function saveProviderConfigs(c: Record<string, ProviderConfig>) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(c)); } catch { /* 忽略 */ }
}

export function configFor(
  preset: ProviderPreset,
  configs: Record<string, ProviderConfig>,
): ProviderConfig {
  return configs[preset.id] ?? {
    baseUrl: preset.baseUrl,
    model: preset.model,
    apiKey: "",
    enabled: Boolean(preset.keyless),
  };
}

/** 全部可用供应商（按预设顺序）：运行时一家失败自动换下一家（故障转移） */
export function usableList(
  channel: Channel,
  configs: Record<string, ProviderConfig>,
): { preset: ProviderPreset; config: ProviderConfig }[] {
  return PROVIDER_PRESETS.filter((p) => p.channel === channel)
    .map((preset) => ({ preset, config: configFor(preset, configs) }))
    .filter(({ preset, config }) =>
      config.enabled && config.baseUrl.trim() && (preset.keyless || config.apiKey.trim()));
}

/** 找第一个可用的供应商：已启用且（免 Key 或已填 Key），按预设顺序 */
export function firstUsable(
  channel: Channel,
  configs: Record<string, ProviderConfig>,
): { preset: ProviderPreset; config: ProviderConfig } | null {
  for (const preset of PROVIDER_PRESETS.filter((p) => p.channel === channel)) {
    const config = configFor(preset, configs);
    if (config.enabled && config.baseUrl.trim() && (preset.keyless || config.apiKey.trim()))
      return { preset, config };
  }
  return null;
}
