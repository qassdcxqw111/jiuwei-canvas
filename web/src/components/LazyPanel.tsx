import { useMemo, useState } from "react";
import { STYLE_LIBRARY, styleByName } from "../data/styles";
import { chatComplete } from "../lib/api";
import { firstUsable, type ProviderConfig } from "../data/providers";

export interface Decision {
  title: string;
  logline: string;
  genre: string;
  styleName: string;
  episodes: string;
  characters: { name: string; desc: string }[];
  shots: { title: string; prompt: string; dialogue: string }[];
  engine: string;
}

interface Question {
  key: string;
  ask: string;
  chips: string[];
  placeholder: string;
}

/* 懒人访谈：一问一答（借鉴九尾空间懒人入口）。
   有可用对话通道时决策卡由 AI 生成；没有就用本地模板，
   并如实标注引擎，不假装 AI 说过。 */
const QUESTIONS: Question[] = [
  { key: "idea", ask: "先说说你的想法：一句话就行，想讲个什么故事？", chips: [], placeholder: "例：修桥匠用一根缆绳卸掉所有人的兵器，守一座桥" },
  { key: "genre", ask: "什么题材？", chips: ["武侠江湖", "都市言情", "悬疑推理", "科幻冒险", "治愈日常", "古风仙侠"], placeholder: "或自己写" },
  { key: "hero", ask: "主角是谁？（成年角色，年龄+身份+性格）", chips: [], placeholder: "例：27 岁修桥匠，沉稳，手上功夫了得" },
  { key: "conflict", ask: "最大的冲突 / 悬念是什么？", chips: ["守护重要之物", "查清一桩旧案", "逆袭翻身", "双向奔赴", "绝境求生"], placeholder: "或自己写" },
  { key: "scale", ask: "打算做多长？", chips: ["单集试播（约2分钟）", "10 集短季", "40 集长季", "60 集长篇"], placeholder: "或自己写" },
  { key: "ending", ask: "想要什么结局基调？", chips: ["圆满收尾", "留钩子续季", "意难平", "反转揭晓"], placeholder: "或自己写" },
];

function localDecision(answers: Record<string, string>, styleName: string): Decision {
  const idea = answers.idea || "一个还没想好的故事";
  const hero = answers.hero || "成年主角";
  const style = styleByName(styleName);
  const shotTitles = ["开场钩子", "主角登场", "冲突浮现", "第一次交锋", "转折发现", "集尾钩子"];
  return {
    title: idea.slice(0, 12) || "未命名漫剧",
    logline: `${idea}。主角：${hero}；冲突：${answers.conflict || "待定"}；结局基调：${answers.ending || "待定"}。`,
    genre: answers.genre || "待定",
    styleName,
    episodes: answers.scale || "单集试播（约2分钟）",
    characters: [
      { name: "主角", desc: hero },
      { name: "对手 / 关键配角", desc: `与主角目标相冲的成年角色，围绕「${answers.conflict || "核心冲突"}」行动` },
    ],
    shots: shotTitles.map((t, i) => ({
      title: `镜${i + 1} ${t}`,
      prompt: `${style?.anchor ?? ""}，${t}：${idea}，主角${hero}，竖屏构图，成年面孔`,
      dialogue: i === 0 ? "（开场一句钩子台词，待改）" : "（台词待改）",
    })),
    engine: "本地模板（没接对话 API 时的兜底，去「API 设置」填一家免费对话通道可让 AI 生成）",
  };
}

async function aiDecision(
  answers: Record<string, string>,
  styleName: string,
  configs: Record<string, ProviderConfig>,
): Promise<Decision> {
  const usable = firstUsable("chat", configs);
  if (!usable) throw new Error("没有可用的对话通道");
  const style = styleByName(styleName);
  const text = await chatComplete(usable.config, [
    {
      role: "system",
      content:
        "你是 AI 漫剧策划。根据访谈答案输出严格 JSON，不要多余文字。字段：title, logline, genre, episodes, characters[{name,desc}]（2-4 个成年角色）, shots[{title,prompt,dialogue}]（6 镜，prompt 是竖屏生图提示词，必须包含给定画风锚点句，成年面孔，不伤人打斗）。",
    },
    {
      role: "user",
      content: `想法：${answers.idea}\n题材：${answers.genre}\n主角：${answers.hero}\n冲突：${answers.conflict}\n规模：${answers.scale}\n结局：${answers.ending}\n画风：${styleName}，锚点句：${style?.anchor ?? ""}，负面：${style?.negative ?? ""}`,
    },
  ]);
  const jsonText = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const j = JSON.parse(jsonText) as Partial<Decision>;
  if (!j.title || !Array.isArray(j.shots) || j.shots.length === 0)
    throw new Error("AI 返回格式不对");
  return {
    title: String(j.title),
    logline: String(j.logline ?? ""),
    genre: String(j.genre ?? answers.genre ?? ""),
    styleName,
    episodes: String(j.episodes ?? answers.scale ?? ""),
    characters: (j.characters ?? []).slice(0, 4).map((c) => ({
      name: String(c.name ?? "角色"),
      desc: String(c.desc ?? ""),
    })),
    shots: j.shots.slice(0, 8).map((s, i) => ({
      title: String(s.title ?? `镜${i + 1}`),
      prompt: String(s.prompt ?? ""),
      dialogue: String(s.dialogue ?? ""),
    })),
    engine: `AI 生成（${usable.preset.name} · ${usable.config.model}）`,
  };
}

export function LazyPanel(props: {
  styleName: string;
  onStyleChange: (name: string) => void;
  configs: Record<string, ProviderConfig>;
  onApply: (d: Decision) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState("");
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const q = QUESTIONS[step];
  const hasChat = useMemo(() => Boolean(firstUsable("chat", props.configs)), [props.configs]);

  async function finish(all: Record<string, string>) {
    setBusy(true);
    setNote(hasChat ? "AI 正在生成决策卡…" : "本地模板生成决策卡…");
    try {
      if (hasChat) setDecision(await aiDecision(all, props.styleName, props.configs));
      else setDecision(localDecision(all, props.styleName));
      setNote("");
    } catch (e) {
      setDecision(localDecision(all, props.styleName));
      setNote(`AI 生成没成（${e instanceof Error ? e.message : String(e)}），已用本地模板兜底。`);
    } finally {
      setBusy(false);
    }
  }

  function answer(value: string) {
    const v = value.trim();
    if (!v || !q) return;
    const all = { ...answers, [q.key]: v };
    setAnswers(all);
    setDraft("");
    if (step + 1 < QUESTIONS.length) setStep(step + 1);
    else void finish(all);
  }

  return (
    <div className="panel-overlay" onClick={props.onClose}>
      <div className="panel lazy-panel" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>🦊 懒人入口</h2>
          <button className="btn ghost" onClick={props.onClose}>关闭</button>
        </div>
        {!decision ? (
          <>
            <p className="muted">
              一问一答，答完给你一张决策卡，一键铺成画布流水线。
              {hasChat ? "已接对话 API，决策卡由 AI 生成。" : "还没接对话 API，先用本地模板（去 API 设置填免费通道可升级）。"}
            </p>
            <div className="chat-log">
              {QUESTIONS.slice(0, step).map((qq) => (
                <div key={qq.key}>
                  <div className="bubble ai">{qq.ask}</div>
                  <div className="bubble me">{answers[qq.key]}</div>
                </div>
              ))}
              {q && <div className="bubble ai">{q.ask}</div>}
              {busy && <div className="bubble ai">{note}</div>}
            </div>
            {q && (
              <>
                {q.chips.length > 0 && (
                  <div className="chip-row">
                    {q.chips.map((c) => (
                      <button key={c} className="chip" onClick={() => answer(c)}>{c}</button>
                    ))}
                  </div>
                )}
                <div className="answer-row">
                  <input
                    value={draft}
                    placeholder={q.placeholder}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && answer(draft)}
                    autoFocus
                  />
                  <button className="btn primary" onClick={() => answer(draft)} disabled={!draft.trim()}>
                    {step + 1 === QUESTIONS.length ? "生成决策卡" : "下一问"}
                  </button>
                </div>
                <div className="muted small">第 {step + 1} / {QUESTIONS.length} 问
                  {step > 0 && <button className="btn ghost small" onClick={() => setStep(step - 1)}>上一问</button>}
                </div>
              </>
            )}
            <label className="field">
              <span>画风（24 种，默认 3D国漫）</span>
              <select value={props.styleName} onChange={(e) => props.onStyleChange(e.target.value)}>
                {STYLE_LIBRARY.map((s) => (
                  <option key={s.name} value={s.name}>{s.name} · {s.genre}</option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
            <div className="decision-card">
              <h3>《{decision.title}》</h3>
              <p>{decision.logline}</p>
              <div className="decision-meta">
                <span>题材：{decision.genre}</span>
                <span>画风：{decision.styleName}</span>
                <span>规模：{decision.episodes}</span>
              </div>
              <h4>角色</h4>
              <ul>{decision.characters.map((c) => <li key={c.name}><b>{c.name}</b>：{c.desc}</li>)}</ul>
              <h4>第一集分镜（{decision.shots.length} 镜）</h4>
              <ol>{decision.shots.map((s) => <li key={s.title}><b>{s.title}</b> — {s.dialogue}</li>)}</ol>
              <p className="muted small">来源：{decision.engine}</p>
              {note && <p className="warn small">{note}</p>}
            </div>
            <div className="panel-actions">
              <button className="btn" onClick={() => { setDecision(null); setStep(0); setAnswers({}); }}>重新访谈</button>
              <button className="btn primary" onClick={() => props.onApply(decision)}>
                一键铺画布（立项→角色→分镜→生图→视频→配音）
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
