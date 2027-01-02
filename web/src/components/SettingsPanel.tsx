import { useState } from "react";
import {
  CHANNEL_LABEL,
  KEYLESS_PRESETS,
  PROVIDER_PRESETS,
  configFor,
  enableKeylessConfigs,
  usableList,
  type Channel,
  type ProviderConfig,
} from "../data/providers";
import { testProvider } from "../lib/api";

/* API 通道设置：Key 只存浏览器 localStorage，绝不进代码/仓库/导出文件。
   测试走浏览器直连；CORS 不通的当场如实标注需代理。 */
export function SettingsPanel(props: {
  configs: Record<string, ProviderConfig>;
  onChange: (c: Record<string, ProviderConfig>) => void;
  onClose: () => void;
}) {
  const [channel, setChannel] = useState<Channel>("chat");
  const [results, setResults] = useState<Record<string, string>>({});
  const [testing, setTesting] = useState("");
  const [keylessNote, setKeylessNote] = useState("");

  function patch(id: string, part: Partial<ProviderConfig>, presetBase: string, presetModel: string, keyless?: boolean) {
    const cur = props.configs[id] ?? { baseUrl: presetBase, model: presetModel, apiKey: "", enabled: Boolean(keyless) };
    props.onChange({ ...props.configs, [id]: { ...cur, ...part } });
  }

  async function test(id: string) {
    const preset = PROVIDER_PRESETS.find((p) => p.id === id)!;
    const config = configFor(preset, props.configs);
    setTesting(id);
    setResults((r) => ({ ...r, [id]: "测试中…" }));
    const res = await testProvider(preset, config);
    setResults((r) => ({ ...r, [id]: `${res.ok ? "✓" : "✗"} ${res.message}` }));
    setTesting("");
  }

  /* 一键启用免 Key：勾上全部免 Key 通道（当前实测 Kilo 对话），并当场测 Kilo，
     让用户亲眼看到不用填 Key 就通。不动已填的 Key。 */
  async function enableKeyless() {
    const next = enableKeylessConfigs(props.configs);
    props.onChange(next);
    setChannel("chat");
    const names = KEYLESS_PRESETS.map((p) => p.name).join("、");
    setKeylessNote(`已启用免 Key 通道：${names}。正在测 Kilo…`);
    const kilo = KEYLESS_PRESETS.find((p) => p.channel === "chat");
    if (!kilo) return;
    setTesting(kilo.id);
    const res = await testProvider(kilo, configFor(kilo, next));
    setResults((r) => ({ ...r, [kilo.id]: `${res.ok ? "✓" : "✗"} ${res.message}` }));
    setKeylessNote(
      res.ok
        ? `✓ 免 Key 已启用并测通：${names}。关掉设置就能直接对话，不用复制任何 Key。`
        : `已勾选免 Key 通道：${names}，但这次测试没通（${res.message}）。可稍后再点一次，或直接去对话试。`,
    );
    setTesting("");
  }

  const keylessOn = KEYLESS_PRESETS.filter((p) => configFor(p, props.configs).enabled);
  const chatUsable = usableList("chat", props.configs);
  const list = PROVIDER_PRESETS.filter((p) => p.channel === channel);
  return (
    <div className="panel-overlay" onClick={props.onClose}>
      <div className="panel wide-panel" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>API 通道设置</h2>
          <button className="btn ghost" onClick={props.onClose}>关闭</button>
        </div>
        <div className="keyless-banner">
          <p>
            <b>不用填 Key 也能直接对话。</b>
            对话默认走 Kilo 免 Key、LLM7 兜底，生图有 Pollinations 免 Key 兜底（首次打开已自动勾选）；智谱等没填 Key 的通道不会被调用，
            点它的测试也不会再只报 401。填了 Key 的通道运行时优先，免 Key 兜底。
          </p>
          <p className="muted small">
            当前免 Key：{keylessOn.length
              ? `已启用 ${keylessOn.map((p) => p.name).join("、")}`
              : "还没启用"}
            {chatUsable.length
              ? `；对话现在会先用 ${chatUsable[0].preset.name}`
              : "；对话暂无可用通道，点下面按钮即可"}
            。Pollinations 对话已需 Key、生图老接口仍免 Key。为什么不直接调用九尾空间里填好的 Key：空间是私有的、没有给外部网页调用的公开接口，Key 按设计不下发到浏览器，强行公开会把通道暴露给任何拿到链接的人；所以网页版走免 Key，不用你填。
          </p>
          <button className="btn primary" disabled={testing !== ""} onClick={() => void enableKeyless()}>
            一键启用免Key通道
          </button>
          {keylessNote && <p className="test-result">{keylessNote}</p>}
        </div>
        <p className="muted">
          想用自己的免费 Key 也可以填，只存在这台设备的浏览器里（localStorage），不上传、不进导出文件。
          浏览器直连供应商；标「待实测」的点测试当场验，不通会如实说需代理。
          生视频（智谱/Agnes/硅基异步提交轮询）与配音（/audio/speech）已接通直连；一家失败运行时自动换下一家已启用的。付费模型（如硅基 MiniMax-H3）开之前看清免费说明。
        </p>
        <div className="chip-row">
          {(Object.keys(CHANNEL_LABEL) as Channel[]).map((c) => (
            <button key={c} className={`chip${channel === c ? " on" : ""}`} onClick={() => setChannel(c)}>
              {CHANNEL_LABEL[c]}
            </button>
          ))}
        </div>
        <div className="provider-list">
          {list.map((preset) => {
            const config = configFor(preset, props.configs);
            return (
              <div key={preset.id} className="provider-card">
                <div className="provider-head">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={config.enabled}
                      onChange={(e) => patch(preset.id, { enabled: e.target.checked }, preset.baseUrl, preset.model, preset.keyless)}
                    />
                    <b>{preset.name}</b>
                    {preset.keyless
                      ? <span className="badge-keyless">免 Key · 默认可用</span>
                      : !config.apiKey.trim() && <span className="badge-nokey">需 Key · 没填不会被调用</span>}
                  </label>
                  <span className="muted small">{preset.cors}</span>
                </div>
                <p className="muted small">{preset.freeNote}</p>
                <div className="provider-fields">
                  <label className="field"><span>接口地址</span>
                    <input value={config.baseUrl} placeholder="https://…/v1"
                      onChange={(e) => patch(preset.id, { baseUrl: e.target.value }, preset.baseUrl, preset.model, preset.keyless)} />
                  </label>
                  <label className="field"><span>模型</span>
                    <input value={config.model}
                      onChange={(e) => patch(preset.id, { model: e.target.value }, preset.baseUrl, preset.model, preset.keyless)} />
                  </label>
                  <label className="field"><span>{preset.keyless ? "Key（免 Key 可不填）" : "Key（只存本地）"}</span>
                    <input type="password" value={config.apiKey} placeholder={preset.keyless ? "不填也能用" : "粘贴你的 Key"}
                      autoComplete="off"
                      onChange={(e) => patch(preset.id, { apiKey: e.target.value }, preset.baseUrl, preset.model, preset.keyless)} />
                  </label>
                  <button className="btn" disabled={testing === preset.id} onClick={() => void test(preset.id)}>
                    {testing === preset.id ? "测试中…" : !preset.keyless && !config.apiKey.trim() ? "没填 Key？点我看怎么办" : "测试直连"}
                  </button>
                </div>
                {config.apiKey.trim() && (
                  <button className="btn ghost small" onClick={() => {
                    let host = "";
                    try { host = new URL(config.baseUrl).hostname; } catch { /* 地址不完整 */ }
                    if (!host) return;
                    const next = { ...props.configs };
                    let n = 0;
                    for (const other of PROVIDER_PRESETS) {
                      if (other.id === preset.id) continue;
                      const oc = configFor(other, props.configs);
                      try {
                        if (new URL(oc.baseUrl).hostname === host && !oc.apiKey.trim()) {
                          next[other.id] = { ...oc, apiKey: config.apiKey, enabled: true };
                          n++;
                        }
                      } catch { /* 跳过地址不完整的 */ }
                    }
                    props.onChange(next);
                    setResults((r) => ({ ...r, [preset.id]: n ? `已把 Key 复制到同地址的 ${n} 个通道并启用` : "同地址通道都已有 Key 或没有同地址通道" }));
                  }}>把 Key 复制到同地址其他通道</button>
                )}
                {results[preset.id] && <p className="test-result">{results[preset.id]}</p>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
