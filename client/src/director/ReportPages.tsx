import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { Markdown } from "./markdown";

// Content on these two pages is taken from the phase-1 comprehensive
// report (workspace/research-3d-director/第一阶段-综合报告.md, 2026-11-14),
// conclusions kept as written by the research pass.

function SectionTitle({ children }: { children: string }) {
  return (
    <h2 className="mt-8 border-b border-[var(--border)] pb-1.5 font-display text-[19px] font-bold first:mt-0">
      {children}
    </h2>
  );
}

const LICENSE_ROWS: [string, string, string, string][] = [
  [
    "Kunpeng Director",
    "MIT，Copyright (c) 2026 Qiaopengfei",
    "可以",
    "隔离目录放 LICENSE 全文 + 来源/commit；复用文件头保留版权行；画布致谢处注明来源；不复制 dist/",
  ],
  [
    "my-motion-studio",
    "MIT，Copyright (c) 2026 rodolphe37",
    "可以",
    "同上，保留版权与许可声明；演示素材 public/demos/ 版权未逐一核查，商用前须确认",
  ],
  [
    "CozyClay",
    "AGPL-3.0-or-later（2026-08-21 前贡献为 GPL-3.0）",
    "不可以",
    "直接复制即触发 AGPL §13：网络提供修改版须免费提供完整对应源码；与「分享版不公开源码」冲突。只能借鉴设计思想后自行重写。另：mediabunny MPL-2.0、字体 SIL OFL 1.1、Llama 3 权重受 Meta Llama 3 Community License 约束",
  ],
  [
    "ai-video-production-editor",
    "GPL-3.0-or-later，另有 TRADEMARK.md（名称/logo 商标保留）",
    "不可以",
    "直接抄进闭源画布再分发会触发 copyleft，须整体 GPL 开源 + 给源码；Sketchfab 模型各有许可，须保留 attribution。只借鉴设计、按接口重写",
  ],
];

const PROJECT_ROWS: [string, string, string, string][] = [
  [
    "pengfeiqiao/kunpeng-director（核心）",
    "v0.2.0 · 52 星",
    "TS monorepo，React 18.3 + Vite 8 + three 0.184，MCP SDK 1.29 + zod 4.4",
    "MIT — 可作独立引擎，复用 packages/core",
  ],
  [
    "HaD0Yun/CozyClay（辅助）",
    "v3.2.2 · 1,768 星（快照值）",
    "JS+JSX 无 TS，React 19.2 + three 0.187 / R3F 9.7，约 2,000 个文件（git ls-files 实数 2,018）",
    "AGPL-3.0-or-later — 只借鉴设计、自行重写",
  ],
  [
    "LudwigKienle/ai-video-production-editor（辅助）",
    "1,328 文件",
    "React 18.2 + TS + Electron 41，three 0.166.1 裸 three",
    "GPL-3.0-or-later — 只借鉴设计、自行重写",
  ],
  [
    "rodolphe37/my-motion-studio（辅助）",
    "v0.4.1 · 5 星",
    "React 19.2 + TS，Zustand 5，three 0.185.1 / R3F 9.6.1，Dexie，无后端",
    "MIT — 纯逻辑可直接复用；不是导演台",
  ],
];

function DataTable({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <div className="my-3 overflow-x-auto rounded-lg border border-[var(--border)]">
      <table className="w-full min-w-[560px] border-collapse text-left text-[13px] leading-relaxed">
        <thead>
          <tr className="bg-[var(--surface-alt)]">
            {head.map((h) => (
              <th key={h} className="border-b border-[var(--border)] px-2.5 py-2 font-semibold">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="align-top even:bg-[var(--surface-alt)]/50">
              {r.map((c, ci) => (
                <td key={ci} className="border-b border-[var(--border)]/60 px-2.5 py-2 text-[var(--text)]/90">{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReportPage() {
  const reportQuery = useQuery({
    queryKey: ["report", "phase1-report"],
    queryFn: () => api.ddGetReport({ slug: "phase1-report" }),
  });
  const body = reportQuery.data?.report?.body;

  return (
    <article className="mx-auto max-w-[860px] pt-4">
      <h1 className="font-display text-[24px] font-bold leading-snug">
        第一阶段研究报告 · 源码审查与技术选型
      </h1>
      <p className="mt-2 text-[14px] leading-relaxed text-[var(--dim)]">
        日期：2026-11-14 · 研究方式：逐文件读真实源码（GitHub API + raw + git clone），非只看 README/截图。
        四份分报告共 1,187 行：kunpeng-director（466 行）、CozyClay（252 行）、ai-video-production-editor（249 行）、my-motion-studio（220 行）。
      </p>
      <div className="mt-3 rounded-lg border border-[var(--accent)]/50 bg-[var(--accent)]/8 p-3.5 text-[14.5px] leading-relaxed">
        <strong>结论先行：</strong>Kunpeng Director 可以作为独立 3D 导演台引擎，核心是 packages/core；其余三项只能部分复用 / 借鉴设计，绝不能原样抄代码进闭源画布。
        <strong>许可红线优先于技术选型</strong>——只有 Kunpeng 与 my-motion-studio 的代码可以直接复用；CozyClay 与 ai-video-production-editor 只借鉴设计、自行重写。
      </div>

      <SectionTitle>四个项目一览</SectionTitle>
      <DataTable head={["项目", "版本/规模", "技术栈", "许可证与定位"]} rows={PROJECT_ROWS} />

      <SectionTitle>许可对照表（合规审查）</SectionTitle>
      <DataTable head={["项目", "许可", "能否直接复用代码进闭源画布", "合规做法"]} rows={LICENSE_ROWS} />
      <p className="text-[13.5px] leading-relaxed text-[var(--dim)]">
        依赖许可：Kunpeng 依赖均为 MIT/ISC（three、React、nanoid、zod、MCP SDK、lucide-react 等），未发现 copyleft；my-motion-studio 依赖多为 MIT，Dexie 为 Apache-2.0。
      </p>

      <SectionTitle>实际可复用的源码模块清单</SectionTitle>
      <h3 className="mt-4 text-[15.5px] font-semibold">Kunpeng Director —— 直接复用（MIT）</h3>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li><code className="font-mono text-[var(--accent)]">packages/core/src/types / project / playback / mannequin</code>：工程 / 播放 / 素模类型</li>
        <li>58 动作模板、28 运镜模板、12 姿势、贝塞尔路径、演员/道具预设、表演风格</li>
        <li><code className="font-mono text-[var(--accent)]">packages/mcp-server/src/tools.ts</code> 的 15 工具 zod schema、<code className="font-mono text-[var(--accent)]">service.ts</code> 纯命令逻辑（<code className="font-mono text-[var(--accent)]">DirectorService.execute(name, args)</code>）</li>
        <li>帧评估器：固定 24fps 整数帧，<code className="font-mono text-[var(--accent)]">DirectorSequenceShot</code>（起止机位 + cameraMove + cameraKeyframes[] + 每镜头 elementStates + actions[]）</li>
        <li>本测试空间的导演台原型采用受这套数据结构启发的自定义结构：元素 / 镜头 / 动作片段 / 相机关键帧等字段名借自 core，但顶层结构不同（本空间是顶层 shots、无 groups/exports、另有 name/environment 与扩展元素 kind），并非 DirectorSceneFile v2 同构；阶段二移植时须先过 schema 映射层（见实施计划 P1.5）</li>
      </ul>
      <h3 className="mt-4 text-[15.5px] font-semibold">Kunpeng Director —— 需要适配</h3>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li>DirectorEngine：three 版本对齐、灯光参数化、图片路径改资产 ID、触摸手势、监视器性能</li>
        <li>DirectorService 存储层（原 ~/.kunpeng-director/project.json 文件存储 → 画布服务端数据库）</li>
        <li>时间轴、导出；App.tsx 布局与编排只能借鉴</li>
      </ul>
      <h3 className="mt-4 text-[15.5px] font-semibold">my-motion-studio —— 直接复用（仅 MIT 的辅助项目）</h3>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li><code className="font-mono text-[var(--accent)]">animation.ts</code>（纯函数插值引擎，零依赖，缓动 linear/easeIn/Out/InOut/spring/bezier）、types.ts 子集、factories.ts 子集、ExportModal 逐帧重放模式、useAutoSave 防抖模式</li>
      </ul>
      <h3 className="mt-4 text-[15.5px] font-semibold">只能借鉴设计（AGPL / GPL，须重写）</h3>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li>CozyClay：camera-move.js、camera-optics.js、shot.js、camera-block.js、cuts.js、stage-lighting.js（8 套 look）、history.js、keyframe-pack.js；motion3 确定性编译 + QA、Sculpt 黏土、Agent 面板</li>
        <li>ai-video-production-editor：cameraMath、cameraPath、coords、stageModel、shotGeometry、fx/keyframes、planModel（23 类米制元素库）；MCP 注册模式、分镜↔布景联动、越轴检查；命令总线 bus/commands（34 条命令 + 100 步 undo）</li>
      </ul>
      <h3 className="mt-4 text-[15.5px] font-semibold">不适合引入</h3>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li>CozyClay：整个 App、bin CLI/workers/api、workflow Agent 客户端、本地存储键 / .cclayproject 格式</li>
        <li>ai-video-production-editor：Electron、NLE 时间轴、BYOK 服务层、App 单体</li>
        <li>my-motion-studio：Konva 2D 整套、整站页面壳、Dexie 整库双写</li>
        <li>Kunpeng：Node HTTP/stdio MCP 入口、~/.kunpeng-director 文件存储、Codex CLI 助手、FFmpeg 直调与系统目录选择、dist/ 构建产物</li>
      </ul>

      <SectionTitle>综合报告全文</SectionTitle>
      {reportQuery.isPending && <p className="py-6 text-[var(--dim)]">正在载入报告全文…</p>}
      {body ? (
        <Markdown body={body} />
      ) : (
        !reportQuery.isPending && <p className="py-6 text-[var(--dim)]">报告全文暂未载入（种子数据未写入时会出现此提示，重新打开页面会自动补种）。</p>
      )}
    </article>
  );
}

// ===========================================================================

const PHASES: { id: string; title: string; body: string; state: string }[] = [
  {
    id: "P0",
    title: "审查（本阶段）",
    body: "源码审查、技术适配方案、可行性验证、许可合规审查。交付物就是本测试空间：研究报告 + 真能跑的 Three.js 导演台原型（场景 / 角色 / 相机运镜 / 时间轴关键帧 / 分镜联动 / 数据保存）。",
    state: "已完成 · 本空间即交付物",
  },
  {
    id: "P1",
    title: "隔离验证",
    body: "隔离目录搭 Kunpeng core + 画布 three 版本核对 + server 表结构核对 + schema 定稿（已定：只认 OpenDirectorProject v1 为运行态，DirectorSceneFile v2 不引入——v2 仅在 types.ts 定义、无任何文件引用）+ LICENSE 隔离存放。",
    state: "待作者确认后启动",
  },
  {
    id: "P1.5",
    title: "Schema 映射层（第二轮审计新增）",
    body: "本空间场景结构是受 Kunpeng DirectorSceneFile v2 启发的自定义结构，并非 v2 同构（顶层 shots 而非 plans、无 groups/exports、另有 name/environment、元素 kind 含 v2 没有的 window/bar/table/chair/lamp）。移植前先建映射层：按下表把 v2 字段与本空间字段逐项对齐，映射不了的字段显式记录丢失项，不静默丢弃。",
    state: "新增任务 · P2 前完成",
  },
  {
    id: "P2",
    title: "只读舞台",
    body: "DirectorEngine 只读挂进独立测试空间，场景 / 角色 / 相机可看、可切换视角，不可编辑。（本空间的原型已先行验证这一层的可行性：双相机、视锥、监视器视角均已跑通。）",
    state: "原型已先行验证",
  },
  {
    id: "P3",
    title: "编辑 / 时间轴",
    body: "点选、拖动、姿态、动作模板、关键帧、多轨道时间轴，撤销 / 重做 / 自动保存接画布。（原型已验证：点选拖动、姿态、动作片段、相机关键帧、撤销重做、服务端自动保存。）",
    state: "原型已先行验证",
  },
  {
    id: "P4",
    title: "相机 / 灯光",
    body: "焦距、景深、构图、推拉摇移跟拍环绕、多机位切换、灯光材质环境。（原型已验证：FOV、17 种运镜、多镜头切换、参数化灯光与氛围；景深与材质贴图待本阶段补。）",
    state: "部分先行验证",
  },
  {
    id: "P5",
    title: "AI 接口",
    body: "画布内 directorCommand 结构化命令层，kunpeng 15 工具平移，锁定规则沿用（locked=true 的人工决定，Agent 未经 override_locked=true 不得覆盖）。（原型「AI 指令」页已演示参照同一工具 schema 设计的 JSON 命令的执行路径。）",
    state: "原型已演示命令形态",
  },
  {
    id: "P6",
    title: "模型 / 导出",
    body: "GLTF 导入、骨骼映射表（Kunpeng 11 关节名 → 模型骨骼名）、MediaRecorder / 服务端 ffmpeg 导出、预演截图。（原型已验证：截图 PNG 导出、MediaRecorder 录制 WebM、场景 JSON 导出。）",
    state: "导出部分已验证",
  },
  {
    id: "P7",
    title: "搬进主画布",
    body: "作者确认测试空间效果后，才搬进镜界；分模块实施，每模块完成后运行测试并检查画布回归。不动：画布现有节点、连线、@ 引用、参考、生成通道、数据结构（新增表/字段，不改现有字段语义）。",
    state: "须作者确认",
  },
];

const DIFFICULTY_ROWS: [string, string, string][] = [
  ["双 schema 问题（Kunpeng v1 工程 vs 未引用的 v2 DirectorSceneFile）", "高", "已定稿：只认 OpenDirectorProject v1 为运行态，DirectorSceneFile v2 不引入；按 v1 统一资产 ID / 场景 / 镜头数据结构，再移植"],
  ["状态真相源统一为画布数据库（Kunpeng 原文件存储）", "高", "DirectorService 存储层替换为画布服务端数据层；快照/历史沿用 50 条上限口径"],
  ["灯光/材质/景深缺失（Kunpeng 仅写死环境光+方向光，无阴影/景深/材质贴图；focalLengthMm 字段未使用）", "高", "新开发参数化灯光/材质/景深，参考 CozyClay stage-lighting 8 套 look（重写）与 ai-video-production-editor 的 lensMm/sensor/shift/focusDistance/fStop"],
  ["无真模型导入、无骨骼（Kunpeng 角色是程序化素模，11 关节 Group 嵌套，非真骨骼）", "高", "保留素模作预演默认；新增 model 元素类型走 GLTFLoader（three 自带，MIT），骨骼映射只做 11 关节名 → 模型骨骼名适配表；模型文件走画布资产上传，不把任何外部模型 API 写死在核心代码里"],
  ["画布内无 MCP 常驻服务（Kunpeng MCP 是 Node 服务，绑 127.0.0.1:4318）", "高", "平移为画布内 directorCommand，九尾按同一 schema 发命令；Codex CLI 部分删掉"],
  ["three / R3F 版本差（Kunpeng 0.184；CozyClay 0.187；my-motion-studio 0.185.1；ai-video-production-editor 0.166.1）", "中", "P1 核对画布现版本后统一，禁止双版本 three 共存"],
  ["导出（Kunpeng FFmpeg 直调、系统目录选择）", "中", "改走 MediaRecorder 或画布已有服务端 ffmpeg；参考 my-motion-studio ExportModal"],
  ["触摸手势 / 手机竖屏（Kunpeng 只有桌面 OrbitControls + TransformControls）", "中", "适配层补触摸手势（点选/拖动/双指缩放），沿用画布已有的手机操作口径"],
  ["CozyClay motion3 编译器（100+ 文件 + Rust WASM，与 X/Y-Bot 骨架绑定）", "高", "先做 waypoint 走路 / 跟随简化版，不搬编译器"],
  ["无真实景深渲染，视频仍须外接 AI 视频模型生成", "中", "Kunpeng / CozyClay 只出灰盒参考 + 提示词；成片仍走 Muse Video 通道"],
];

const SCHEMA_MAP_ROWS: [string, string, string][] = [
  ["version: 2", "version: 2", "版本号相同但结构不同：靠映射层区分，禁止按同构直接读写"],
  ["plans[]（多计划）", "shots[]（顶层单计划）", "v2 取 activePlanId 指向的 plan 的 shots；本空间写回 v2 时生成单个 plan 承载全部镜头"],
  ["activePlanId", "（无对应）", "本空间只有一个镜头序列；写回 v2 时生成并指向新 plan"],
  ["groups[]", "（无对应）", "本空间元素扁平存 elements[]；v2→本空间时分组信息显式记录为丢失项，本空间→v2 时 groups 为空数组"],
  ["elements[].kind：box / sphere / cylinder / wall / mannequin / billboard / crowd", "elements[].kind：mannequin / box / wall / window / cylinder / table / chair / bar / lamp", "共有 kind 直通；本空间扩展 kind 映射时近似：window→wall（透明材质另记）、table/chair/bar/lamp→box 组合近似；sphere/billboard/crowd 本空间暂无对应，列为待扩展"],
  ["exports", "（无对应）", "本空间导出走客户端即时生成（截图 PNG / 录制 WebM / JSON 下载），不落 exports 字段"],
  ["updatedAt", "scenes 表 updated_at 列", "时间戳存数据库列，不进 doc JSON"],
  ["（v2 无此字段）", "name", "本空间扩展：项目名，另存 scenes 表 name 列；写回 v2 时剥离"],
  ["（v2 无此字段）", "environment（mood/灯光/雾）", "本空间扩展：参数化灯光与氛围；写回 v2 时剥离并在转换报告中列出"],
  ["aspect", "aspect", "两边同名同义，直通"],
  ["origin", "origin", "两边同名，结构近似，直通并保留 title"],
];

export function PlanPage() {
  const mapQuery = useQuery({
    queryKey: ["report", "schema-map-v1"],
    queryFn: () => api.ddGetReport({ slug: "schema-map-v1" }),
  });
  const mapBody = mapQuery.data?.report?.body;

  return (
    <article className="mx-auto max-w-[860px] pt-4">
      <h1 className="font-display text-[24px] font-bold leading-snug">分阶段实施计划 P0–P7（含 P1.5 映射层）</h1>
      <p className="mt-2 text-[14px] leading-relaxed text-[var(--dim)]">
        原则：以现有无限画布为主系统，不推倒重做；导演台是独立模块；先在隔离目录 / 独立空间验证，未经作者确认绝不改现有画布生产版本。
      </p>

      <div className="mt-5 space-y-2.5">
        {PHASES.map((p) => (
          <section key={p.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-mono text-[15px] font-bold text-[var(--accent)]">{p.id}</span>
              <h2 className="text-[16.5px] font-semibold">{p.title}</h2>
              <span className="ml-auto rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-[12px] text-[var(--dim)]">{p.state}</span>
            </div>
            <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--text)]/90">{p.body}</p>
          </section>
        ))}
      </div>

      <SectionTitle>Schema 映射表（P1.5：Kunpeng DirectorSceneFile v2 ↔ 本空间自定义结构）</SectionTitle>
      <p className="text-[13.5px] leading-relaxed text-[var(--dim)]">
        第二轮审计订正：本空间结构只是「v2 启发的自定义结构」，不是 v2 同构。映射层按此表双向转换；「无对应」项必须在转换报告里显式列出，不静默丢弃。
        上表是摘要；P1.5 实际执行的逐字段映射以 Kunpeng v1 为源，见本页末尾附录《schema 映射表 v1 全文》。
      </p>
      <DataTable head={["Kunpeng v2 字段", "本空间字段", "映射说明"]} rows={SCHEMA_MAP_ROWS} />

      <SectionTitle>集成难点及解决方案</SectionTitle>
      <DataTable head={["难点", "严重度", "方案"]} rows={DIFFICULTY_ROWS} />

      <SectionTitle>需要修改的文件清单（P1 起，隔离目录先行）</SectionTitle>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li>新增（隔离目录，不碰生产版）：<code className="font-mono text-[var(--accent)]">director-engine/</code> 适配层（Kunpeng core 移植 + 资产 ID 映射 + 灯光/材质参数化 + GLTFLoader 注入）、<code className="font-mono text-[var(--accent)]">director-command/</code>（画布内结构化命令层，平移 Kunpeng 15 工具 schema，替代常驻 MCP 服务）、<code className="font-mono text-[var(--accent)]">director-schema/</code>（统一资产 ID / 场景数据 / 镜头数据接口）</li>
        <li>画布侧（须作者确认后才动）：导演台节点挂载点、资产表（角色/场景/道具/镜头资产复用）、时间轴/分镜联动接口、撤销/重做/自动保存接线、第三方声明页（LICENSE 与来源）</li>
        <li>不动：画布现有节点、连线、@ 引用、参考、生成通道、数据结构（新增表/字段，不改现有字段语义）</li>
      </ul>

      <SectionTitle>未核实项（如实保留）</SectionTitle>
      <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14.5px] leading-relaxed">
        <li>Kunpeng packages/core 已真跑通过（见报告 §12）：tsc 0 错误、vitest 2 passed、tsup 构建通过；DirectorEngine（需 WebGL）与 MCP server 仍未跑，未做浏览器实测，渲染手感为源码级结论</li>
        <li>本画布已核对：three 0.187.0、React 19.2.5、无 R3F/drei/nanoid；server 表 stage_scenes 能容纳导演台数据（v1 口径、经适配层翻译、不动表结构）；只认 Kunpeng v1 为运行态。除 getHelper 外的 0.184→0.187 API 漂移未逐项核对；手机端多 WebGL 显存/帧率未实测</li>
        <li>未逐一核查 public/demos/ 等演示素材版权；未实测 drei Environment 预设 HDR 加载地址</li>
        <li>Kunpeng 默认工程 2 人物 / 4 镜头 / 15 秒、24fps；CozyClay 无真实景深渲染；ai-video-production-editor 无骨骼动画</li>
      </ul>

      <SectionTitle>附录：schema 映射表 v1 全文（Kunpeng v1 → 主画布 stage_scenes）</SectionTitle>
      <p className="text-[13.5px] leading-relaxed text-[var(--dim)]">
        《schema-映射表-v1.md》全文同步（2026-11-15）。性质：起草稿，不是定稿；表中所有「暂定」决定标注为彻夜审计暂定，须作者早上确认。
        运行态定稿：只认 Kunpeng OpenDirectorProject v1 为运行态，DirectorSceneFile v2 不引入；不动 stage_scenes 表结构，新增内容一律进现有 JSON 列内的新键。
      </p>
      {mapQuery.isPending && <p className="py-6 text-[var(--dim)]">正在载入映射表全文…</p>}
      {mapBody ? (
        <Markdown body={mapBody} />
      ) : (
        !mapQuery.isPending && <p className="py-6 text-[var(--dim)]">映射表全文暂未载入（种子数据未写入时会出现此提示，重新打开页面会自动补种）。</p>
      )}
    </article>
  );
}
