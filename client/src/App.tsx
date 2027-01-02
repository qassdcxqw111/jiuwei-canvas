/*
 * 九尾画布进阶版 · 作者：九尾 · V1.1.0（2026-11-21）
 * 黑白印刷风无限画布：文本 / 图片 / 视频三类生成节点、3D 导演台
 * 节点、连线与对话。模型：文本 Muse Spark 1.3、图片 Muse 图片、
 * 视频 Muse Video；对话、生图、生视频、配音另可走使用者自填的外部
 * 接口（首页「外部模型」设置；生视频走网关的 /media/generate
 * 异步媒体通道）。样式经
 * .jj-scope 作用域隔离（见 theme.css）。
 */
import {
Component,
lazy,
Suspense,
useEffect,
useRef,
useState,
type AudioHTMLAttributes,
type ComponentProps,
type CSSProperties,
type ImgHTMLAttributes,
type ReactNode,
type VideoHTMLAttributes,
  useMemo,
} from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { STYLE_LIBRARY, styleByName } from "../../server/src/styleLibrary";
/* 3D 导演台按需加载（2026-12-30 加载失败修复）：DeskApp 连同 three.js
   占了首屏包的一大半（JS 共 1.53MB），而它只在点开导演台节点时才用。
   静态导入会让每次打开空间都先下载+解析整套 3D 代码，慢网络上壳层
   直接报「无法加载此空间」。改 lazy 后首页只加载门户本身，点开导演台
   节点时才拉 3D 那一份（Suspense 兜底见使用处）。 */
const DirectorDeskApp = lazy(async () => {
  const m = await import("./director/DeskApp");
  return { default: m.DirectorDeskApp };
});
/* 第三批升级面板（时间线/资产库/帮助/批量进度）按需加载：
   首页与画布首屏不拉这份代码，点开面板才加载（canvasPlus）。 */
const TimelinePanel = lazy(async () => ({
  default: (await import("./canvasPlus")).TimelinePanel,
}));
const AssetLibraryPanel = lazy(async () => ({
  default: (await import("./canvasPlus")).AssetLibraryPanel,
}));
const HelpPanel = lazy(async () => ({
  default: (await import("./canvasPlus")).HelpPanel,
}));
const BatchProgressBar = lazy(async () => ({
  default: (await import("./canvasPlus")).BatchProgressBar,
}));
/* 懒人模式工坊按需加载：首页只放轻量入口（不显示项目/托管计数，
   2027-01-02 使用者要求），点开才拉工坊代码，不拖首屏。 */
const LazyWorkshop = lazy(async () => ({
  default: (await import("./lazyWorkshop")).LazyWorkshop,
}));
const StyleLab = lazy(async () => ({
  default: (await import("./styleLab")).StyleLab,
}));
/* 制作升级包按需加载：设定图模板/定妆A/B/场景四视角/方位锚点/
   后期体检/流程看板，点开才拉代码，不拖首屏。 */
const ProductionKit = lazy(async () => ({
  default: (await import("./productionKit")).ProductionKit,
}));
const LearnCenter = lazy(async () => ({
  default: (await import("./learnCenter")).LearnCenter,
}));
const PromptOptimizerPanel = lazy(async () => ({
  default: (await import("./promptOptimizer")).PromptOptimizerPanel,
}));
/* 视频链接拆解模仿按需加载：首页只放显眼入口，不预拉历史数据。 */
const VideoBreakdown = lazy(async () => ({
  default: (await import("./videoBreakdown")).VideoBreakdown,
}));
/* 分工模式按需加载：首页只放口入口+开关状态，不预拉派发日志。 */
const DispatchMode = lazy(async () => ({
  default: (await import("./dispatchMode")).DispatchMode,
}));
const DispatchToggle = lazy(async () => ({
  default: (await import("./dispatchMode")).DispatchToggle,
}));
import { ZoomableImage } from "./ZoomableImage";
/* 画布专业版（2027-01-02）：浮动工具条/拉伸手柄/参考线/速建菜单/
   连线工具条（canvasPro）；节点库抽屉按需加载（nodeLibrary）。 */
import {
  EdgeToolbar,
  HelperLines,
  NODE_PRESETS,
  QuickCreateMenu,
  ResizeHandles,
  SelectionToolbar,
  computeSnap,
  connectableKinds,
  fuzzyMatch,
  parseEdgeStyle,
  type HelperLine,
  type NodePreset,
  type ResizeDir,
} from "./canvasPro";
const NodeLibraryDrawer = lazy(async () => ({
  default: (await import("./nodeLibrary")).NodeLibraryDrawer,
}));
import { saveMediaFile } from "./mediaDownload";
/* 对话体验优化（2026-12-31）：Markdown 渲染、技能菜单折叠、
   快捷功能芯片与 localStorage 偏好，见 chatUi.tsx 头注释。 */
import {
  ChatMessageView,
  ChatMsgActions,
  ConversationDrawer,
  QuickActionChips,
  readChatPref,
  writeChatPref,
  type ChatConvItem,
  type QuickAction,
} from "./chatUi";

const FIELDS = actionFields<typeof Actions>();

type ProjectData = ApiResponse<typeof api, "jjGetProject">;
type NodeT = ProjectData["nodes"][number];
type EdgeT = ProjectData["edges"][number];
type ProjectItem = ApiResponse<typeof api, "jjListProjects">["projects"][number];
type DeletedProjectItem = ApiResponse<
  typeof api,
  "jjListDeletedProjects"
>["projects"][number];
type Kind = NodeT["kind"];

/* 新建节点入口五种：文本、图片、视频、音频、导演台。音频节点
   2026-11-24 起可单独新建：写下要念的文本（或连一个文本节点
   进来）就能走外部「配音」通道生成真配音；上传的音频文件也存
   成音频节点（可播放、可连线、可 @）。 */
const CREATE_KINDS: readonly Kind[] = ["text", "search", "image", "video", "audio", "stage3d"];

const KIND_LABEL: Record<Kind, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
  stage3d: "导演台",
  search: "搜索",
};
const MODEL_LABEL: Record<Kind, string> = {
  text: "Muse Spark 1.3",
  image: "Muse 图片",
  video: "Muse Video",
  audio: "参考素材（不生成）",
  stage3d: "导演台（不生成）",
  search: "搜索通道（Keenable + Parallel 兜底）",
};

/* 使用说明：「使用说明」按键（项目列表页与新建项目页在右上角按键组
   里、画布内在右上角悬浮组里）点开看到的就是这份内容。用简单直白
   的话写，一看就懂。2026-11-24 起新建项目页不再展示更新公告，公告
   的版本历史数据已随之移除。 */
const USAGE_GUIDE: readonly { heading: string; body: string }[] = [
  {
    heading: "分工模式：免费通道打下手（2027-01-02）",
    body: "学的是「主 Agent 喊外部模型打下手」的分工模式，套在九尾现有免费通道上，不新增通道、不用再填 Key。主流程（懒人/对话/画布）不换主脑、只做决策汇总，把四类子任务派给免费通道执行：长文拆解（长剧本/小说拆段拆集拆分镜要点，优先百炼/腾讯/Dahl 等大额度）、批量改写（台词旁白逐条改写，优先 Groq/智谱等快通道）、质检（一致性/错别字/口型字幕对位/合规红线初检，优先智谱/百炼等稳通道）、摘要（梗概要点提炼，优先 Dahl/AMD 等大额度）。某家 429/超时/无额度自动换下一家免费的，Kilo 免 Key 恒排最后兜底；付费或价格未知的通道绝不自动派，要走付费必须先经你确认价格；产出不可商用的通道不派。结果回来带标注：子任务类型、实际执行的通道与模型、是否换家、额度（接口回 usage 就显示 token 数，没回就写以通道后台为准）。入口在首页「分工模式 · 免费通道打下手」，开关在该页与「外部模型」设置页顶部（默认开、状态持久化），关掉后子任务不派发、主流程与原来完全一致。自动派发三处：对话里明确说摘要/质检/批量改写/拆解并带上文本；画布文本节点提示词明确是这四类；懒人粘长文（超过 2500 字）先派免费通道拆解。派发记录在分工页底部可核对（不含 Key）。",
  },
  {
    heading: "视频链接拆解模仿：丢链接一对一拆写（2027-01-02）",
    body: "首页、懒人模式、画布底部工具栏都有「视频链接拆解模仿」入口。把抖音/B站/快手等视频的分享文案整段粘贴进去，会自动提取链接并只用公开方式解析标题/文案/章节；拿不到的如实标「未拿到」和证据等级（A=公开页拿到标题文案，B=仅链接/平台/ID，C=仅手填文本），绝不编造原视频内容、台词和播放数据。公开页拿不到时可在下方手动补标题/文案/字幕兜底。AI 先拆开头钩子、节奏结构、分镜段落、台词功能（只概括功能不抄原文）、画风、卡点和结尾留钩，再逐段一对一对应原结构改写成原创：换题材、换人物、换场景、台词全原创，全员成年、去军事化、默认 3D 国漫（24 种画风可选）、不生成封面。拆解与改写都可编辑、可一键复制；一键「落到画布」生成脚本+分镜节点连线展开（只建节点不自动出图，生成后先审图），一键「存为懒人草稿」去懒人模式继续一键生成。历史记录可回看、删除、再次落画布，刷新不丢。AI 通道用已配置的免费对话通道优先、自动切换，失败切内置推理，不用再填 Key。",
  },
  {
    heading: "画布专业版：工具条、拉伸、节点库、队列（2027-01-02）",
    body: "选中单个或多个节点，选中框上方浮出工具条：复制、运行、运行下游、锁定位置、改色标记、折叠/展开、置顶、分组、对齐分布、存为模板、删除。选中节点四角四边有拉伸手柄，拖动改宽高并自动保存；双击标题原地改名（Enter 确认、Esc 取消、失焦保存），双击图片/视频打开预览审核，双击文本直接编辑正文。拖节点时粉色智能参考线自动吸附其它节点的边与中心（按住 Alt 暂时关闭）。双击空白速建菜单可搜索、带最近使用与常用预设（剧本/四视图/分镜/配音等，默认 3D 国漫）；拖线落空只列可接的类型，选中建节点并自动连线。左下角「节点库」抽屉按分类搜索节点、点选或拖到画布建节点，模板区一键插入漫剧单集/角色四视图+分镜/短剧口播/产品图流水线骨架（不自动生成、不花额度），多选可存为「我的模板」跨项目复用（模板只存骨架不带图片视频）。连线双击编辑标签，选中连线浮出小工具条可改虚线/颜色/粗细/流动/箭头/反向/删除，默认连线照旧明显、全景展开。队列面板新增插队（优先运行）、中断当前运行（取消全部排队并停后续调度，已发出的请求无法撤回会如实标注）、只重跑变化（只重跑内容或上游变了的节点及下游，未变化复用结果标注已跳过，含付费先确认，不绕过出图审核）、任务耗时与历史重跑。快捷键全套按 ? 或 F1 查看（Ctrl+K 命令面板、Ctrl+D 复制、Ctrl+A 全选、Ctrl+Z/Y 撤销重做、Ctrl+S 保存、Ctrl+Enter 运行选中、Shift+Enter 运行全部、空格拖画布、L 锁定、Ctrl+L 一键整理、0 缩放 100%；1/2/3 沿用切画布/时间线/资产库）。手机上长按节点出菜单，工具条与节点库都是大触控抽屉式。",
  },
  {
    heading: "怎么新建项目",
    body: "进入空间先看到的是你的项目列表，点右上角的「新建项目」就来到这一页：在「新建项目」框里给项目填个名字（不填也行），点「创建」，就进入这个项目的画布了。以前建过的项目，在项目列表里点项目名就能打开。",
  },
  {
    heading: "怎么新建文本 / 图片 / 视频节点",
    body: "进入画布后，点左上角的「+ 文本」「+ 图片」「+ 视频」按钮，或者双击画布空白处、在弹出的菜单里选类型（菜单里还有「导演台节点」，见下面「怎么用 3D 导演台」）。文本节点用来写字，图片节点用来出图，视频节点用来出视频。也可以点「⬆ 上传主体」，把你自己的图片、视频、音频、文本文件传进来当节点（音频只能当参考素材，能播放、能被引用，但不能生成）。",
  },
  {
    heading: "怎么写提示词",
    body: "点一下节点，节点下方会出现提示词框。把你想要的内容写清楚：谁、在什么地方、在做什么、想要什么风格，写得越具体，生成出来的越接近你想的。提示词太长写不下时，点提示词框旁边的放大按钮，打开大编辑器慢慢写。",
  },
  {
    heading: "怎么用 @ 引用别的节点",
    body: "在提示词里输入 @，会弹出一个节点列表，列表里只有已经和这个节点连过线的节点，没连过线的不会出现。点选一个节点，就会把它的名字插进提示词，意思是生成时参考这个节点。比如先做好一个人物图片节点，把它连线到视频节点，再在视频节点的提示词里 @ 它，视频就会参考这个人物来生成。提醒一句：参考是把文字说明传给生成，不是把图片的像素直接传过去，所以描述也要写清楚。",
  },
  {
    heading: "怎么连线",
    body: "每个节点左右两侧中间各有一个小圆点。按住圆点往外拉，拉到另一个节点上松手，就连上了，作用和 @ 一样：被连过来的节点是参考。把线拉到画布空白处松手，会弹出菜单，可以直接在那儿新建一个节点并自动连好。一对节点之间只留一根线，方向按先连的那根算：已经连过的两个节点再连（包括反着连）不会多出一根，也不会掉头。连线永远从节点的右侧圆点出、左侧圆点进，拖动节点也不会换边。想删连线：点一下那条线，它会变红、点击处出现白色圆圈剪刀，点剪刀就删；双击连线是编辑标签（删除走剪刀、选中工具条或 Delete 键）。连线默认全部展开、亮色带箭头，缩放再小也看得见；底部「连线·全部」按钮可切只看选中节点链路或隐藏。自动连线缺失时点底部「补连线」，按资产出场关系和流水线链幂等补齐，只补线不改内容不生成。新建节点的列表只在双击画布空白处时出现，双击连线不会弹。",
  },
  {
    heading: "怎么点生成",
    body: "提示词写好后，点节点下方的圆形生成按钮就开始生成。图片节点可以在编辑面板里选模型（Muse 图片 / Muse 图片 · 高清 / 你在外部通道里勾选的生图模型名，勾了几个就列几个），视频节点选 Muse Video / Muse Video · 高清 / 你勾选的视频模型名，文本节点固定是 Muse Spark 1.3，不用选。生成开始后按钮会变灰，不要重复点。",
  },
  {
    heading: "上传的图片怎么加工（高清 / 宫格切图 / 扩图 / 抠图 / 重绘 / 反推提示词）",
    body: "自己上传的图片节点只显示图片本身，不再展开下面的编辑面板：点一下选中它，图片上方会出现一条工具条。「高清」「扩图」「抠图」会在原图右侧新建一个节点、连好原图当参考并直接开始生成，原图不动；「宫格切图」选 2×2、3×3 或 4×4，把图切成小块、逐块建成节点排在右侧；「更多」里先选生成用的模型（Muse 图片 / Muse 图片 · 高清 / 你在外部通道里勾选的模型名），还有「提示词反推」（看图写出一段提示词，落成右侧的文本节点）、「重绘」（新建一个连好原图的节点，写清要怎么重绘再点生成）、「替换图片」和「删除节点」。生成出来的图片节点照旧有完整的编辑面板。",
  },
  {
    heading: "上传的视频怎么加工（高清 / 去字幕 / 反推提示词 / 片段截取 / 画面裁剪）",
    body: "自己上传的视频节点只显示视频本身，不再展开下面的编辑面板：点一下选中它，视频上方会出现一条工具条。「高清」「去字幕」会在原视频右侧新建一个视频节点、连好原视频当参考并直接开始生成（用工具条「更多」里选好的模型），原视频不动。「更多」里还有「提示词反推」（抽取视频的一帧画面写出一段提示词，落成右侧的文本节点）、「片段截取」（填起止秒数，截出的片段落成右侧新节点，是真裁切、时长会变短）、「画面裁剪」（选 16:9、9:16、1:1、4:3 或 3:4，取画面中央裁成那个画幅，落成右侧新节点）、「替换视频」和「删除节点」。截取和裁剪处理的是视频文件本身，单个视频不能超过 25MB；生成出来的视频节点照旧有完整的编辑面板。",
  },
  {
    heading: "怎么接外部模型（OpenAI 兼容）",
    body: "想用自己的接口（OpenAI 官方、lk888 这类中转都行）：回首页点「外部模型」卡片，对话、生图、生视频、配音四条通道各填各的接口地址、API Key 和模型名，保存后可以点「测试连接」验一下。地址和 Key 保存后点「加载模型」，能把接口的模型列表拉回来：在列表里勾选几个常用的（可多选）再保存，勾中的模型会逐个出现在各处模型下拉里，在外面点一下就能切换，不用回设置页；点列表里模型名那一行，是把那个名字填进输入框当单个默认模型。填好后，对话下拉里点某个模型名就用它聊，技能照常生效；生图在图片节点的模型里点它，连着的参考图会以像素传入（edits）；个别生图模型不收标准端点（如 lk888 的 tt-image 系列），生成时会自动改走它自家的 /media/generate 异步通道，不用你另行设置。生视频走同一家网关的 /media/generate 异步通道（lk888 这类）：视频节点里选好模型点生成，任务提交后成片好了自动落回节点，一般几分钟；连着的图片参考以像素传入，视频参考需要公网直链、只能以文字说明传入。生视频通道地址填硅基流动（https://api.siliconflow.cn/v1）时自动改走它官方的 /video/submit + /video/status 异步接口（768p、5–15 秒、参考图当首帧 / 尾帧）。一把 Key 接多条通道时，不用逐条粘贴：在已保存的那条通道下面勾选目标通道，点「复制地址和 Key 到所选通道」，服务端直接复制，Key 不经过页面显示，目标通道原有的模型名和勾选清单保留不动。配音也在音频节点里选模型点生成（见下一条）。别家网关的形状不同、不一定接得上，提交失败的原因会如实写在节点上。Key 只存在空间服务端，建议用一把额度受限的 Key，不要发在聊天里。",
  },
  {
    heading: "怎么联网搜索（搜索通道）",
    body: "九尾有第五条「搜索」通道，Keenable 排第一真调用联网搜索；Keenable 失败/限速时自动切 Parallel 免Key兜底（免Key匿名档，只查公开资料，结果里会明示「Keenable 失败，已切 Parallel 免Key兜底」）。画布左上角点「+ 搜索」新建搜索节点：提示词框写查询词、点 ↑，标题/链接/摘要/发布时间就落进节点正文，连到文本或脚本节点即可作参考；节点里切到「抓正文」、填网址（一行一个）点 ↑，抓回整页 Markdown 正文。Key 在首页「外部模型」的「搜索（Keenable）」里粘贴保存（只存服务端、只回显末 4 位）；没填 Key 时走免 Key 限速档，照样能搜、只是限速。对话里直接说「帮我查一下…」，九尾会先真搜再带来源链接回答。",
  },
  {
    heading: "怎么生成配音",
    body: "先在首页「外部模型」里把配音通道填好（lk888 的话地址、Key 和生图那条填一样的就行，模型从加载出的列表里勾 doubao-tts-2.0 这类语音模型）。然后在画布里新建一个音频节点：把要念的文本写进它的提示词框，模型下拉里选好语音模型，点 ↑ 生成，念好的音频就落回这个节点，能直接播放、也能下载。提示词留空时，会念连进来的文本节点正文——把文本节点连到音频节点上，就是「给这段文字配音」。节点里可以填「音色」（模型的 voice_id）：不填时，可选音色的模型走它自己的默认音色，必须指定音色的模型（如 speech-2.8）会自动取接口音色列表里的第一个，实际用了哪个音色会写在节点说明里。单个节点一次最多念 10000 字，长文拆几个节点分段念。上传的音频仍可作参考素材连给其他节点，这条不变。",
  },
  {
    heading: "生成要等多久",
    body: "文本和图片一般几十秒就能好；视频慢一些，一般约 2 分钟。生成中的节点上会一直显示「已等待 X 秒」，那是正在生成的计时，不是卡住了，安心等它跳完就行。",
  },
  {
    heading: "视频超时 5 分钟是什么意思",
    body: "视频如果超过 5 分钟还没有生成出来，这次生成就会自动停掉，节点会变成失败状态并写明原因，你直接重新点生成就可以了。如果是内容被视频平台的过滤拒绝，真实原因也会直接写回节点上，你照着原因改一下提示词再重试。",
  },
  {
    heading: "节点上的「本次生成用时」是什么意思",
    body: "生成成功后，点开节点的编辑面板，里面会一直显示「生成用时 X 秒」，这就是本次生成实际花了多少秒，从点生成到结果回来一共用了多久。这个数字会一直留着，关掉面板、以后再打开也还在，方便你知道每次生成大概要等多久。",
  },
  {
    heading: "四层治理：画风基底 / 参考上限 / 泳道链路 / 避坑改镜（自主调动）",
    body: "针对半写实糊脸、资产全量连线蜘蛛网、移动端满屏乱线：①画风基底默认风格化漫画（2D/国漫/赛璐璐/三渲二/厚涂/风格化3D），半写实电影CG只留远景背影剪影空镜，全剧统一色温；懒人模式选写实真人感/赛博会有风险提示，近景自动风格化。②每镜参考上限角色1-2+场景1+道具1（总量≤4），生成时超限与未过体检（失败/驳回/语义识别不合格）的参考自动跳过并在节点说明点名；自动质检新增语义识别（主体一眼可认、无颗粒碎屑）与光影色温两项。③画布默认全景连线（用户参考图定版）：打开带资产+多镜的项目自动排成左角色四视图资产、右分镜图、蓝线全量展开成网，角色资产默认生成前后左右四视图设定图（正/左/右/背全身+面部特写同图），存量资产点画布底部「补四视图」一键补齐并连到出场分镜；连线按钮可切「链路」（只显选中节点上下游）或关，分镜表泳道视图逐镜一行保留，底部工具条单行横滑。④体检新增参考超限、资产未过体检连下游、多人暗光近景、半写实基底、空视频全量挂线五类检查，面板里「自动修复」一键参考瘦身连线+避坑改镜+画风基底条款；懒人托管与对话会自主调动这套（开工先风险修复、资产先行、体检红点清零才生成视频），不用逐个点。",
  },
  {
    heading: "搜索跳转、小地图、分镜表、体检与拆网格/截帧/尾帧续接",
    body: "画布左下角有三个常驻按键：「搜索」打开命令面板（也可以按 Ctrl+K 或 Cmd+K），输入节点标题、文本或类型，回车或点一下就定位并选中那个节点，面板里也能直接新建节点、全图适配、打开分镜表和体检。右下角是小地图，显示全部节点分布和当前视口框，点或拖动小地图就能移动视口，旁边的「全图适配」把全部节点收进一屏，小地图可以收起。左下角「分镜表」按连线顺序把图片、视频、文本、音频节点列成表（序号、类型、标题、提示词摘要、状态、缩略图），点一行跳回画布节点，还能导出 CSV 和 Markdown 文件。「体检」在生成前帮你查一遍：缺提示词、@ 引用了已删除的节点、参考图超过 5 张、台词按约 4 字/秒超过 15 秒、失败状态未处理、外部通道没配好却有节点依赖它，每条问题点一下就定位到节点，没问题会显示体检通过。选中一张生成出来的图片，节点上方会出现「拆网格」，选 2×2 或 3×3 就把九宫格分镜拆成单镜图片节点排在右侧（上传图片的「宫格切图」照旧）。选中视频节点，上方有「截帧为图片节点」（取当前播放帧）和「尾帧续接」（取尾帧建图片节点，再自动建一个已连线、预填好续接提示词的图生视频节点，补清续接内容就能生成下一镜）。",
  },
  {
    heading: "Take 定版、角色锁定包与批量队列",
    body: "Take 定版：图片/视频/音频节点每次重新生成，旧结果自动存为一个 Take 不丢失。选中节点后下方出现 Take 条（缩略图+序号），点任意一版即设为定版并同步节点主显示，下游连线、分镜表（带「定版」标记）与导出用的都是定版；非当前版可单独删除。存量节点的现有结果就是 Take 1。角色锁定包：画布左下角「角色包」打开空间级角色库（跨项目复用），每个角色填名称、参考图组（上传或从图片节点选取）、6 层外观锁词（面部轮廓/发型发色/五官/体型/服装主色/标志物气质）、负面词、参考类型（人脸/主体/风格）与锁定强度（弱/中/强）。插入画布后连线到生成节点，或在提示词里 @角色名，生成时自动注入锁词与参考图（外部通道以像素带入、内置通道进参考清单），节点说明里会记录用了哪个角色包；删除角色包不影响已生成结果。批量队列：分镜表勾选、画布框选（左下角「框选」开关，或桌面按住 Shift 拖动）、队列面板勾选，三处都能把节点加入批量队列。入队前先按单价表预估任务数与预计总价（含付费任务必须弹窗确认总价才开跑，全免费直接跑）；队列面板可看每个任务的通道/模型/状态/错误、取消单个或全部排队、只重试失败、调并发上限（默认 2）；任务服务端持久化，刷新不丢。单价表在队列面板里可编辑，预置了硅基流动（Kolors 免费、Z-Image-Turbo ¥0.1/张、Qwen-Image ¥0.3/张、CosyVoice/MOSS ¥0.05/千字符、MiniMax-H3 ¥0.5/秒）、OpenRouter 免费模型与内置 Muse 额度口径；数据页能看批量历史与预计费用汇总。",
  },
  {
    heading: "时间线、资产库、分组、对齐与快捷键（第三批升级）",
    body: "画布左下角新增「时间线 / 资产库 / 连线开 / ? 帮助」四键。时间线：画面、配音、文本三轨按分镜顺序排布，点卡片定位节点，←→ 前移后移或拖拽调整顺序，顺序会保存、分镜表导出按新顺序；没有写明时长的节点如实显示「时长未知」。资产库：跨项目按类型、项目、状态、关键词检索图片/视频/音频/文本，分页显示，点资产定位到所属项目节点，可收藏、打标签、复用到当前项目（原资产不动，标题带来源标注）。分组：框选节点后点「建分组」（或 Ctrl+G），分组框可改名、改色、折叠/展开、拖标题整组移动、解散（节点原样保留）。对齐：框选后出现左/中/右、顶/中/底对齐、横向/纵向等距分布、一键整理（按类型分列，二次确认，可撤销）。连线按来源类型分色并带图例，选中节点高亮全部上游/下游、淡化无关节点，底部显示上下游数量；「连线开」可开关连线显示，图例旁可开流动动画（默认关）。快捷键：Ctrl+K 命令面板、1/2/3 切画布/时间线/资产库、F 适配全图、Ctrl+G 分组、Ctrl+Shift+G 解散、方向键微移、Esc 关闭/取消选中、? 帮助（内含开源学习说明）。新建项目时可选模板（空白 / AI漫剧单集 / 短视频口播 / 产品图批量），模板只铺骨架不自动生成。",
  },
  {
    heading: "首页对话与技能怎么用",
    body: "首页九尾Agent 对话默认收起成一行，点「打开对话」展开、点「收起」收回；面板开关、上次选的技能都会记住，下次进来保持上次的样子。展开后输入框上方有一排快捷功能芯片（全自动长视频 / 分镜脚本 / 文生图提示词 / 图生视频提示词 / 角色设定 / 剧情扩写 / 提示词优化），点一下就把对应指令填进输入框，补上你的内容再发送，不用回复编号。点「@技能」打开紧凑的技能列表（只列启用中的，名字加一句话说明），点选即选中本轮技能、再点取消；也可以在输入框里打 @ 加相关的字临时调用一条技能，只对那一条消息生效。历史对话里的技能菜单长文默认折叠成一行小卡，点开可看原文，记录一条没删。画布里的对话面板同理：快捷芯片、@技能 列表与上次选择都一样记住。",
  },
  {
    heading: "怎么导出备份",
    body: "在项目列表页点「导出全部备份（含媒体）」，会下载一个备份文件，全部项目、节点、连线和图片、视频文件本体都在里面。只想备份一个项目，就在列表里点那个项目自己的「导出」。注意：备份一定要用页面上这个按钮下载的文件，这个才带媒体文件本体。",
  },
  {
    heading: "怎么导入备份",
    body: "在新建项目页点「导入备份（从旧空间迁移数据）」，或者在项目列表页点「导入备份」，选中之前导出的备份文件，项目、节点、连线和媒体就会恢复回来。同一份备份重复导入不会翻倍：内容完全一样的项目会自动跳过。",
  },
  {
    heading: "怎么用 3D 导演台",
    body: "点画布上方工具栏的「3D 导演台」，或双击画布空白处、在菜单里选「导演台节点」，画布上就会新建一个导演台节点（新建的导演台是全空白的，东西都自己加）。点节点上的「打开导演台」，进入完整 3D 导演台：能摆舞台、加人物和道具、设机位与运镜、调灯光和环境，还有时间轴和分镜编排，改动都会自动保存；每个导演台节点有自己独立的一套场景，互不影响。把导演台节点连线到图片或视频节点、或在提示词里 @ 它，生成时会把摆好的站位、机位和镜头写成文字说明一起参考。",
  },
];

function UsageGuideBody() {
  return (
    <div className="space-y-4">
      {USAGE_GUIDE.map((item) => (
        <div key={item.heading}>
          <h4 className="text-sm font-semibold text-[var(--text)]">
            {item.heading}
          </h4>
          <p className="mt-1 text-sm leading-6 text-[var(--text)]">
            {item.body}
          </p>
        </div>
      ))}
    </div>
  );
}

function UsageGuideDialog({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="使用说明"
        className="flex max-h-[92dvh] w-full max-w-2xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="font-brand text-base font-semibold text-[var(--text)]">
            使用说明
          </p>
          <button
            type="button"
            aria-label="关闭使用说明"
            onClick={onClose}
            className="shrink-0 rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
          >
            关闭
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain pr-1">
          <UsageGuideBody />
        </div>
      </div>
    </div>
  );
}

const IMAGE_MODEL_OPTIONS = ["Muse 图片", "Muse 图片 · 高清", "外部模型"] as const;
const VIDEO_MODEL_OPTIONS = ["Muse Video", "Muse Video · 高清", "外部模型"] as const;

function modelOptionsFor(kind: Kind): readonly string[] {
  if (kind === "image") return IMAGE_MODEL_OPTIONS;
  if (kind === "video") return VIDEO_MODEL_OPTIONS;
  return [];
}

function defaultModelFor(kind: Kind): string {
  if (kind === "image") return "Muse 图片";
  if (kind === "video") return "Muse Video";
  return MODEL_LABEL[kind];
}

/* 外部通道在各处选择器里的呈现（2026-11-24 使用者要求，两步）：
 * ①不写笼统的「外部模型」，直接显示实际选定的模型名（例如
 * gem-3.7-flash）——选的是什么模型，下拉里就是什么名字；
 * ②设置页加载出的模型列表可以多选（勾选清单）：勾中的每个模型
 * 都逐个成为对话 / 节点下拉里的一个选项，在外面点一下就切换，
 * 具体选中哪个经 extModel 传给服务端（对话走 jjChatSend 的
 * extModel、节点存进节点设置的 extModel）。清单为空时回落到
 * 通道里单个存的模型名（原行为）；连单个都没填才显示「外部模型
 * （未配置）」。与「外部模型」设置页共用同一个查询键，保存后
 * 各处自动跟着变。 */
type ExtChannelKey = "chat" | "image" | "video" | "voice";

interface ExtChannelChoice {
  /* 通道里单个存的模型名（清单为空时的回落项）。 */
  primary: string;
  /* 下拉里逐个列出的选项名：勾选清单优先，其次单个模型名。 */
  options: string[];
}

function useExtModelChoices(): Record<ExtChannelKey, ExtChannelChoice> {
  const q = useQuery({
    queryKey: ["jj-api-settings"],
    queryFn: () => api.jjGetApiSettings({}),
  });
  const pick = (ch: ExtChannelKey): ExtChannelChoice => {
    const info = q.data?.channels.find((c) => c.channel === ch);
    const primary = info?.model.trim() ?? "";
    const checked = (info?.models ?? [])
      .map((m) => m.trim())
      .filter(Boolean);
    return {
      primary,
      options: checked.length > 0 ? checked : primary ? [primary] : [],
    };
  };
  return {
    chat: pick("chat"),
    image: pick("image"),
    video: pick("video"),
    voice: pick("voice"),
  };
}

function extOptionLabel(modelName: string): string {
  return modelName ? modelName : "外部模型（未配置）";
}

/* 对话下拉里外部选项的 value 编码：具体某个模型是
 * "external:<模型名>"；一个都没配置时是裸 "external"（发送时不带
 * extModel，服务端按未配置如实报错）。 */
function extChatOptionValue(modelName: string): string {
  return modelName ? `external:${modelName}` : "external";
}

function extChatPickedName(value: string): string {
  return value.startsWith("external:")
    ? value.slice("external:".length)
    : "";
}

function nodeLabel(n: NodeT): string {
  return n.title.trim() || `${KIND_LABEL[n.kind]}节点 ${n.id}`;
}

/** A node's FULL @ name (owner 2026-11-16: 类型＋节点＋序号＋改的名字，
 * e.g. 「图片节点7·陈默」) — what an @ inserts and what the blue
 * mention chip shows; the bare custom title alone is never the whole
 * name. */
function nodeMentionName(n: NodeT): string {
  const base = `${KIND_LABEL[n.kind]}节点${n.id}`;
  const custom = n.title.trim();
  if (!custom) return base;
  if (custom.startsWith(`${KIND_LABEL[n.kind]}节点`)) return custom;
  return `${base}·${custom}`;
}

/** Every spelling that resolves to this node in prompt text: the full
 * name first, then the older spellings (nodeLabel / the bare title)
 * so prompts written before full names still match. */
function mentionNamesOf(n: NodeT): string[] {
  const out: string[] = [];
  for (const s of [nodeMentionName(n), nodeLabel(n), n.title.trim()])
    if (s && !out.includes(s)) out.push(s);
  return out;
}

/* ------------------------------------------------------------------
 * 媒体显示通道（2026-11-24 修复：画布里上传的图片/视频在手机 App 里
 * 显示不出来——节点脸只剩破图图标、视频只剩不可播放图标，电脑上却
 * 正常）。服务端给的 mediaUrl 是 ./blobs/<token> 相对地址：桌面与
 * 审计环境里浏览器能按页面地址解析它，原生 <img>/<video> 加载没
 * 问题；但 App 壳里页面跑在 blob: 文档下（不透明源），相对地址被
 * 解析成一个不存在的 blob: 地址，媒体元素原生加载必然失败。而
 * fetch() 走壳的隧道通道、能正常取到字节——下载与备份导出一直走
 * fetch，所以一直是好的，坏的只有「把相对地址直接写进 src」这一
 * 条路。所以凡是要「显示」的媒体（节点脸、放大看、悬停预览、导
 * 演台导出、对话附件），一律先 fetch 成 Blob、再用 object URL
 * 显示；fetch 失败时回落到原始地址，不比修复前差。同一地址整个
 * 会话只取一次（模块级缓存），object URL 随会话存活、不提前回收，
 * 免得还挂在某个节点上的地址被撤掉。
 * ------------------------------------------------------------------ */
/* 闪退修复（2027-01-01 二轮）：旧版把每个图片/视频/音频整文件
   fetch 成 Blob 存进模块级 Map，整个会话永不释放、不限量——打开
   大项目画布时几十个视频（单个可达几十 MB）全进内存，安卓
   WebView 被系统杀进程（闪退），Windows 端卡死/打不开。现改为：
   ① LRU 有界缓存（≤40 条且估算字节 ≤80MB），淘汰时 revoke；
   ② 引用计数，组件卸载后可被淘汰释放；
   ③ 并发 fetch ≤4 排队，不再开画布瞬间几十路齐拉；
   ④ 视频/音频默认不取字节：缩略图只显占位牌，带 controls 的
      先显点按播放牌，用户点了才取整文件播放（见 MediaVideo）。
   显示语义不变：仍走 fetch→object URL，不退回直连 ./blobs。 */
type MediaEntry = {
  promise: Promise<string>;
  objectUrl: string | null;
  bytes: number;
  refs: number;
  lastUsed: number;
};
const mediaCache = new Map<string, MediaEntry>();
const MEDIA_MAX_ENTRIES = 40;
const MEDIA_MAX_BYTES = 80 * 1024 * 1024;
let mediaCachedBytes = 0;
let mediaFetchActive = 0;
const mediaFetchQueue: Array<() => void> = [];

function mediaFetchSlot(): Promise<void> {
  if (mediaFetchActive < 4) {
    mediaFetchActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => mediaFetchQueue.push(resolve));
}
function mediaFetchDone(): void {
  const next = mediaFetchQueue.shift();
  if (next) next();
  else mediaFetchActive = Math.max(0, mediaFetchActive - 1);
}
function evictMediaCache(): void {
  if (mediaCache.size <= MEDIA_MAX_ENTRIES && mediaCachedBytes <= MEDIA_MAX_BYTES)
    return;
  const idle = [...mediaCache.entries()]
    .filter(([, e]) => e.refs <= 0)
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [url, e] of idle) {
    if (mediaCache.size <= MEDIA_MAX_ENTRIES && mediaCachedBytes <= MEDIA_MAX_BYTES)
      break;
    mediaCache.delete(url);
    mediaCachedBytes = Math.max(0, mediaCachedBytes - e.bytes);
    if (e.objectUrl) URL.revokeObjectURL(e.objectUrl);
  }
}
function acquireMedia(rawUrl: string): MediaEntry {
  const hit = mediaCache.get(rawUrl);
  if (hit) {
    hit.refs += 1;
    hit.lastUsed = Date.now();
    return hit;
  }
  const entry: MediaEntry = {
    promise: Promise.resolve(rawUrl),
    objectUrl: null,
    bytes: 0,
    refs: 1,
    lastUsed: Date.now(),
  };
  entry.promise = (async () => {
    await mediaFetchSlot();
    try {
      const res = await fetch(rawUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      entry.bytes = blob.size;
      mediaCachedBytes += blob.size;
      entry.objectUrl = URL.createObjectURL(blob);
      evictMediaCache();
      return entry.objectUrl;
    } catch {
      /* 取不到字节：清缓存（下次挂载可重试），回落原始地址。 */
      if (mediaCache.get(rawUrl) === entry) mediaCache.delete(rawUrl);
      return rawUrl;
    } finally {
      mediaFetchDone();
    }
  })();
  mediaCache.set(rawUrl, entry);
  return entry;
}
/* 用户主动操作（截取探时长/抽帧）取字节：走同一有界缓存，
   用完 60 秒后释放引用，可被淘汰回收。 */
async function mediaObjectUrl(rawUrl: string): Promise<string> {
  const entry = acquireMedia(rawUrl);
  try {
    return await entry.promise;
  } finally {
    window.setTimeout(() => releaseMedia(rawUrl), 60_000);
  }
}
function releaseMedia(rawUrl: string): void {
  const e = mediaCache.get(rawUrl);
  if (!e) return;
  e.refs = Math.max(0, e.refs - 1);
  e.lastUsed = Date.now();
  evictMediaCache();
}

/** 把服务端给的媒体地址解析成可显示的地址。enabled=false 时
 * 完全不取字节（视频/音频点按前），返回 null。 */
function useMediaSrc(
  rawUrl: string | null | undefined,
  enabled = true,
): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!rawUrl || !enabled) {
      setSrc(null);
      return;
    }
    let alive = true;
    setSrc(null);
    const entry = acquireMedia(rawUrl);
    void entry.promise.then((u) => {
      if (alive) setSrc(u);
    });
    return () => {
      alive = false;
      releaseMedia(rawUrl);
    };
  }, [rawUrl, enabled]);
  return rawUrl && enabled ? src : null;
}

type DataAttrs = {
  [key: `data-${string}`]: string | boolean | undefined;
};

function MediaImg({
  url,
  ...props
}: { url: string } & DataAttrs &
  Omit<ImgHTMLAttributes<HTMLImageElement>, "src">) {
  const src = useMediaSrc(url);
  if (!src) return null;
  return (
    <img loading="lazy" decoding="async" {...props} src={src} />
  );
}

/* 视频（闪退修复）：不再一挂载就把整文件拉进内存。
   - 无 controls 且非 autoPlay = 缩略图：只显占位牌，零拉取；
   - 有 controls：先显点按播放牌，点了才取字节并自动播放；
   - autoPlay（悬停预览/放大层）：用户已明确要看，立即取。 */
function MediaVideo({
  url,
  ...props
}: { url: string } & DataAttrs &
  Omit<VideoHTMLAttributes<HTMLVideoElement>, "src">) {
  const playable = Boolean(props.controls || props.autoPlay);
  const [activated, setActivated] = useState(Boolean(props.autoPlay));
  const src = useMediaSrc(url, activated);
  const dataAttrs: DataAttrs = {};
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("data-")) dataAttrs[k as `data-${string}`] = v as string | boolean;
  }
  if (!playable) {
    return (
      <span
        {...dataAttrs}
        aria-hidden={props["aria-hidden"]}
        aria-label={props["aria-label"]}
        className={`grid place-items-center bg-black text-white/70 ${props.className ?? ""}`}
        style={props.style}
      >
        <span aria-hidden="true" className="text-sm leading-none">▶</span>
      </span>
    );
  }
  if (!activated) {
    return (
      <button
        type="button"
        {...dataAttrs}
        aria-label={props["aria-label"] ? `点按加载并播放：${props["aria-label"]}` : "点按加载并播放视频"}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setActivated(true);
        }}
        className={`grid place-items-center bg-black text-white ${props.className ?? ""}`}
        style={props.style}
      >
        <span className="flex flex-col items-center gap-1">
          <span aria-hidden="true" className="grid size-11 place-items-center rounded-full bg-white/15 text-lg leading-none">▶</span>
          <span className="text-[11px] text-white/75">点按播放</span>
        </span>
      </button>
    );
  }
  if (!src) {
    return (
      <span
        {...dataAttrs}
        role="status"
        className={`grid place-items-center bg-black text-xs text-white/75 ${props.className ?? ""}`}
        style={props.style}
      >
        视频加载中…
      </span>
    );
  }
  return <video {...props} autoPlay src={src} />;
}

/* 音频同理：点按才取字节，节点卡不再预拉配音文件。 */
function MediaAudio({
  url,
  ...props
}: { url: string } & DataAttrs &
  Omit<AudioHTMLAttributes<HTMLAudioElement>, "src">) {
  const [activated, setActivated] = useState(Boolean(props.autoPlay));
  const src = useMediaSrc(url, activated);
  const dataAttrs: DataAttrs = {};
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("data-")) dataAttrs[k as `data-${string}`] = v as string | boolean;
  }
  if (!activated) {
    return (
      <button
        type="button"
        {...dataAttrs}
        aria-label={props["aria-label"] ? `点按加载并播放：${props["aria-label"]}` : "点按加载并播放音频"}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setActivated(true);
        }}
        className={`rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] ${props.className ?? ""}`}
        style={props.style}
      >
        ▶ 点按播放音频
      </button>
    );
  }
  if (!src) {
    return (
      <span role="status" className={`text-xs text-[var(--dim)] ${props.className ?? ""}`}>
        音频加载中…
      </span>
    );
  }
  return <audio {...props} autoPlay src={src} />;
}

/** ZoomableImage 的媒体通道版：先把地址解析成 object URL 再交给它，
 * 它内部仍按原始 src 语义做缩放/平移（src 变化时复位视角）。 */
function ZoomableMediaImage({
  url,
  ...props
}: { url: string } & Omit<ComponentProps<typeof ZoomableImage>, "src">) {
  const src = useMediaSrc(url);
  if (!src) return null;
  return <ZoomableImage {...props} src={src} />;
}

/** Camera-move presets for the @ menu's 运镜 category (owner
 *  2026-11-16, Jimeng-style; same phrases as the owner's own
 *  canvas): picking one writes its phrase into the prompt at the
 *  @ — plain prompt text, not a node reference. */
const CAMERA_MOVE_PRESETS: { label: string; phrase: string }[] = [
  { label: "正面跟拍", phrase: "正面跟拍：摄影机在主体正前方平稳倒退跟拍，主体始终居中" },
  { label: "侧面跟拍", phrase: "侧面跟拍：摄影机在主体侧面平行跟随移动" },
  { label: "镜头左移", phrase: "镜头左移：摄影机平稳向左横移" },
  { label: "镜头右移", phrase: "镜头右移：摄影机平稳向右横移" },
  { label: "镜头上移", phrase: "镜头上移：摄影机缓缓向上升起" },
  { label: "镜头下移", phrase: "镜头下移：摄影机缓缓向下俯降" },
  { label: "快速推进", phrase: "快速推进：镜头快速推近主体" },
  { label: "快速后移", phrase: "快速后移：镜头快速拉远离开主体" },
  { label: "FPV 穿越机", phrase: "FPV 穿越机：第一视角高速穿梭飞行，穿过空间与障碍" },
];

/** The hover preview card (owner 2026-11-16): hovering an @ tag in
 *  a prompt, or a connected node's thumbnail above the box, pops
 *  this card next to the hovered element with THAT node's content
 *  — picture, (autoplaying, muted) video, audio player, or text.
 *  Portaled to <body> (the canvas world is transformed); the
 *  .jj-preview-popup class in theme.css carries the edition's own
 *  tokens because the portal leaves .jj-scope. */
function JjNodePreviewPopup({
  rect,
  n,
  onEnter,
  onLeave,
}: {
  rect: DOMRect;
  n: NodeT;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const W = 264;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = Math.min(Math.max(8, rect.left), Math.max(8, vw - W - 8));
  const above = rect.top > 340;
  const style: CSSProperties = above
    ? { left, bottom: vh - rect.top + 8, width: W }
    : { left, top: rect.bottom + 8, width: W };
  const name = nodeMentionName(n);
  const text = n.kind === "text" ? n.content || n.prompt || "" : "";
  const deskSummary = useJjDeskSummary(n);
  return createPortal(
    <div
      className="jj-preview-popup fixed z-[140] overflow-hidden border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
      style={{ ...style, borderRadius: 10 }}
      role="dialog"
      aria-label={`节点预览：${name}`}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      {n.kind === "video" && n.mediaUrl ? (
        <MediaVideo
          url={n.mediaUrl}
          autoPlay
          muted
          loop
          playsInline
          className="max-h-44 w-full bg-black object-cover"
          aria-label={`${name}的视频预览`}
        />
      ) : n.kind === "image" && n.mediaUrl ? (
        <MediaImg
          url={n.mediaUrl}
          alt={`${name}的图片预览`}
          className="max-h-44 w-full bg-black object-cover"
          draggable={false}
        />
      ) : null}
      <div className="px-3 py-2">
        <p className="truncate text-sm font-semibold text-[var(--text)]">
          {name}
        </p>
        <p className="mt-0.5 truncate text-[11px] text-[var(--dim)]">
          {KIND_LABEL[n.kind]}节点
        </p>
        {n.kind === "audio" && n.mediaUrl ? (
          <MediaAudio
            url={n.mediaUrl}
            controls
            className="mt-2 w-full"
            aria-label={`${name}的音频预览`}
          />
        ) : null}
        {n.kind === "stage3d" ? (
          <p className="mt-1 text-xs text-[var(--dim)]">
            {deskSummary}
          </p>
        ) : null}
        {text ? (
          <p className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap text-xs leading-5 text-[var(--text)]">
            {text}
          </p>
        ) : null}
        {!n.mediaUrl && !text && n.kind !== "stage3d" ? (
          <p className="mt-1 text-xs text-[var(--dim)]">
            这个节点还没有可预览的内容
          </p>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

/* Video fullscreen (owner 2026-11-16, same rule as the owner's own
 * canvas): the player's own control-bar fullscreen button is
 * DISABLED inside the Muse app — the page runs in a frame that
 * grants no fullscreen permission, so the browser greys it out and
 * page code cannot unlock it. The owner ordered it GONE: every
 * video that carries the canvas's own ⤢ button also carries
 * controlsList="nofullscreen", which removes the native
 * fullscreen button from the bar — so a player shows ONE
 * fullscreen button, ours. The ⤢ sat in the freed control-bar
 * slot for one round; the owner then ordered it back to the
 * video's ORIGINAL top-right corner (right-2 top-2), where it
 * sits now. It always opens:
 * real fullscreen on the video element first (standard
 * requestFullscreen, then iOS's webkitEnterFullscreen); where the
 * frame forbids even that, a full-screen playback layer opens
 * instead — a body-portaled black layer covering the whole
 * viewport, playing the same video resumed from the inline
 * player's position, with its own ✕ to leave and a ⬇ 下载
 * button beside it. The layer uses only
 * black/white styling so it needs no .jj-scope tokens outside the
 * scope. This rule is for VIDEO players only. */
async function jjTryNativeFullscreen(
  v: HTMLVideoElement | null,
): Promise<boolean> {
  if (!v) return false;
  try {
    if (
      document.fullscreenEnabled &&
      typeof v.requestFullscreen === "function"
    ) {
      await v.requestFullscreen();
      return true;
    }
  } catch {
    /* The frame forbids fullscreen — the caller falls back. */
  }
  const wk = v as HTMLVideoElement & {
    webkitEnterFullscreen?: () => void;
  };
  if (typeof wk.webkitEnterFullscreen === "function") {
    try {
      wk.webkitEnterFullscreen();
      return true;
    } catch {
      /* Also forbidden — the caller falls back. */
    }
  }
  return false;
}

/** The canvas's own fullscreen button for a video player: pinned
 *  to the video's top-right corner (right-2 top-2 — owner
 *  2026-11-16: back to the original corner, out of the control
 *  bar; the paired <video> carries controlsList="nofullscreen",
 *  so the bar's own locked button is gone). Render it as a
 *  sibling of the <video> inside the same positioned container;
 *  it finds that video in its parent scope. The fallback
 *  full-screen layer it opens carries the enlarged view's
 *  right-click download menu, same as the owner's own canvas
 *  (owner 2026-11-16: 视频右键也要能下载）, AND a visible
 *  ⬇ 下载 button at its top-right, next to the ✕ — the same
 *  button the image enlarged view has (owner 2026-11-16:
 *  视频放大也要有这个下载按键，两个画布都这样）. */
function JjVideoFsButton({
  src,
  label,
  className = "right-2 top-2",
}: {
  src: string;
  label: string;
  className?: string;
}) {
  const [layer, setLayer] = useState<{ at: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  /* Download feedback for this layer (owner 2026-11-19: a tap on
   * 下载 must visibly do something and really save the file). */
  const [dlNote, setDlNote] = useState("");
  /* The full-screen layer's <video> plays the fetched object URL
   * (see the media display channel note above useMediaSrc): the
   * raw ./blobs address cannot load as a subresource inside the
   * app shell. Downloads keep using the raw address — saveMediaFile
   * fetches it, which works. */
  const layerSrc = useMediaSrc(src);
  /* One download path for this layer's video, shared by the
   * top-right ⬇ 下载 button and the right-click menu entry. Goes
   * through the shared saveMediaFile (owner 2026-11-19: the old
   * fetch + <a download> + instant-revoke path was silently
   * swallowed by the phone webview). */
  const downloadThisVideo = () => {
    const base = safeFileBase(label.replace(/：全屏播放$/, ""), "视频");
    setDlNote("正在准备视频…");
    void (async () => {
      try {
        const res = await saveMediaFile(src, base, "video");
        setDlNote(res.note);
      } catch {
        setDlNote("下载失败，请再点一次。");
      }
    })();
  };
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title="全屏播放"
        className={`absolute ${className} z-20 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-sm leading-none text-white shadow`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          const v =
            e.currentTarget.parentElement?.querySelector("video") ?? null;
          void jjTryNativeFullscreen(v).then((ok) => {
            if (!ok) {
              setCtxMenu(null);
              setLayer({ at: v?.currentTime ?? 0 });
            }
          });
        }}
      >
        ⤢
      </button>
      {layer
        ? createPortal(
            <div
              className="fixed inset-0 z-[300] flex items-center justify-center bg-black"
              role="dialog"
              aria-modal="true"
              aria-label="全屏播放"
              onContextMenu={(e) => {
                e.preventDefault();
                setCtxMenu({ x: e.clientX, y: e.clientY });
              }}
            >
              {layerSrc ? (
                <video
                  src={layerSrc}
                  controls
                  controlsList="nofullscreen"
                  autoPlay
                  playsInline
                  className="max-h-full max-w-full"
                  aria-label={label}
                  ref={(el) => {
                    if (el && layer.at > 0.05) {
                      try {
                        el.currentTime = layer.at;
                      } catch {
                        /* Metadata not ready yet — starts from 0. */
                      }
                    }
                  }}
                />
              ) : null}
              {/* Top-right cluster: a visible ⬇ 下载 button beside
                  the ✕ (owner 2026-11-16: the enlarged video view
                  gets the same download button the image enlarged
                  view has — one tap downloads this video). */}
              <div className="absolute right-3 top-3 flex items-center gap-2">
                <button
                  type="button"
                  aria-label="下载这个视频"
                  title="下载到本地（也可以在内容上点右键下载）"
                  className="flex h-10 items-center justify-center rounded-full bg-white/15 px-4 text-sm leading-none text-white"
                  onClick={downloadThisVideo}
                >
                  ⬇ 下载
                </button>
                <button
                  type="button"
                  aria-label="退出全屏播放"
                  title="退出全屏"
                  className="flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-lg leading-none text-white"
                  onClick={() => {
                    setCtxMenu(null);
                    setLayer(null);
                  }}
                >
                  ✕
                </button>
              </div>
              {dlNote ? (
                <p
                  role="status"
                  className="absolute left-3 top-3 max-w-[55%] rounded-full bg-white/15 px-3 py-1.5 text-xs leading-5 text-white"
                >
                  {dlNote}
                </p>
              ) : null}
              {/* Right-click download in this enlarged view
                  (owner 2026-11-16): one entry — download this
                  video; the app webview's own context menu offers
                  no save. Black/white styling only, like the rest
                  of this layer (it renders outside .jj-scope). */}
              {ctxMenu ? (
                <div
                  className="fixed inset-0 z-[310]"
                  onClick={() => setCtxMenu(null)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setCtxMenu(null);
                  }}
                >
                  <div
                    className="absolute min-w-40 rounded-xl border border-white/20 bg-neutral-900 p-1 shadow-2xl"
                    style={{
                      left: Math.min(ctxMenu.x, window.innerWidth - 190),
                      top: Math.min(ctxMenu.y, window.innerHeight - 70),
                    }}
                  >
                    <button
                      type="button"
                      aria-label="下载这个视频"
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-white hover:bg-white/10"
                      onClick={() => {
                        setCtxMenu(null);
                        downloadThisVideo();
                      }}
                    >
                      ⬇ 下载视频
                    </button>
                  </div>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** A node's miniature for mention chips: its picture for image nodes,
 * the video's first frame for video nodes, and a kind glyph tile for
 * text / audio nodes (owner 2026-11-16: the @ symbol becomes the
 * node's miniature; text nodes use a small icon + the name). */
function MentionNodeThumb({
  n,
  size = 20,
}: {
  n: NodeT;
  size?: number;
}) {
  const style = { width: size, height: size };
  if (n.kind === "image" && n.mediaUrl)
    return (
      <MediaImg
        url={n.mediaUrl}
        alt=""
        aria-hidden="true"
        className="shrink-0 rounded-[3px] object-cover"
        style={style}
      />
    );
  if (n.kind === "video" && n.mediaUrl)
    return (
      <MediaVideo
        url={n.mediaUrl}
        muted
        playsInline
        preload="metadata"
        aria-hidden="true"
        className="shrink-0 rounded-[3px] object-cover"
        style={style}
      />
    );
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-[3px] bg-black/20 text-[11px] font-semibold"
      style={style}
    >
      {KIND_LABEL[n.kind].slice(0, 1)}
    </span>
  );
}

/** One connected node in the strip above the prompt box: image /
 * video thumbnail, or an icon tile for text / audio — with the × at
 * its top-right corner that disconnects it (the node itself stays). */
function ConnectedNodeThumb({
  n,
  onDisconnect,
  onOpen,
  onMention,
}: {
  n: NodeT;
  onDisconnect?: (id: number) => void;
  /** Clicking the thumbnail itself (not the ×) previews that
   *  node's enlarged content in the centre of the screen.
   *  Superseded by onMention above a prompt box. */
  onOpen?: (id: number) => void;
  /** Clicking the thumbnail @s this node into the prompt (owner
   *  2026-11-16). Takes precedence over onOpen for the click;
   *  hovering the thumbnail shows the preview card either way. */
  onMention?: (id: number) => void;
}) {
  const name = nodeMentionName(n);
  /* Hover preview (owner 2026-11-16), same rule as the main
   * canvas: the card survives the pointer moving onto it and
   * closes when the pointer leaves both. */
  const [hovRect, setHovRect] = useState<DOMRect | null>(null);
  const hovTimer = useRef<number | null>(null);
  const cancelHovClose = () => {
    if (hovTimer.current != null) {
      window.clearTimeout(hovTimer.current);
      hovTimer.current = null;
    }
  };
  const scheduleHovClose = () => {
    cancelHovClose();
    hovTimer.current = window.setTimeout(() => setHovRect(null), 220);
  };
  const media =
    n.kind === "image" && n.mediaUrl ? (
      <MediaImg
        url={n.mediaUrl}
        alt={`已连接节点：${name}`}
        className="h-10 w-14 rounded-[var(--radius)] border border-[var(--border)] object-cover"
        draggable={false}
      />
    ) : n.kind === "video" && n.mediaUrl ? (
      <MediaVideo
        url={n.mediaUrl}
        muted
        playsInline
        preload="metadata"
        aria-label={`已连接节点：${name}`}
        className="h-10 w-14 rounded-[var(--radius)] border border-[var(--border)] object-cover"
      />
    ) : (
      <span className="flex h-10 w-14 items-center justify-center gap-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-1 text-[var(--dim)]">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] bg-black/15 text-[11px] font-semibold text-[var(--text)]">
          {KIND_LABEL[n.kind].slice(0, 1)}
        </span>
        <span className="min-w-0 truncate text-[10px]">{name}</span>
      </span>
    );
  return (
    <span
      className="relative shrink-0"
      title={name}
      onMouseEnter={(e) => {
        cancelHovClose();
        setHovRect(e.currentTarget.getBoundingClientRect());
      }}
      onMouseLeave={scheduleHovClose}
    >
      {onMention || onOpen ? (
        <button
          type="button"
          aria-label={
            onMention
              ? `把已连接节点「${name}」@ 进提示词（悬停看预览）`
              : `放大查看已连接节点「${name}」的内容`
          }
          title={
            onMention
              ? `点一下把「${name}」@ 进提示词（悬停看预览）`
              : `放大查看：${name}`
          }
          className="block"
          onClick={() => (onMention ? onMention(n.id) : onOpen?.(n.id))}
        >
          {media}
        </button>
      ) : (
        media
      )}
      {hovRect ? (
        <JjNodePreviewPopup
          rect={hovRect}
          n={n}
          onEnter={cancelHovClose}
          onLeave={scheduleHovClose}
        />
      ) : null}
      {onDisconnect ? (
        <button
          type="button"
          aria-label={`断开与「${name}」的连接（只删这条连线，不删节点）`}
          title={`断开连接：${name}（只删连线，不删节点）`}
          className="absolute -right-1.5 -top-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-[var(--text)] text-[10px] font-bold text-[var(--bg)] shadow"
          onClick={() => onDisconnect(n.id)}
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

function parseSettings(node: NodeT): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(node.settingsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch {
    // ignore malformed settings
  }
  return {};
}

/* --------------------------- backup transfer --------------------------- */

async function blobToBase64(blob: Blob): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () =>
      reject(reader.error ?? new Error("读取媒体文件失败"));
    reader.readAsDataURL(blob);
  });
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/* 提示词反推要把图片像素送进视觉模型（jjDescribeImage）：只收
 * PNG / JPEG 且有体积上限。其他格式（webp 等）或太大的图，先在
 * 浏览器里转成 JPEG、长边压到 2048 以内再送。 */
async function imageForInference(
  blob: Blob,
): Promise<{ dataBase64: string; mimeType: string }> {
  if (
    (blob.type === "image/png" || blob.type === "image/jpeg") &&
    blob.size <= 5_500_000
  ) {
    return { dataBase64: await blobToBase64(blob), mimeType: blob.type };
  }
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d");
  if (!g) {
    bmp.close();
    throw new Error("这张图在浏览器里转不了格式，没法反推");
  }
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const out = await new Promise<Blob | null>((res) =>
    canvas.toBlob(res, "image/jpeg", 0.9),
  );
  if (!out) throw new Error("这张图在浏览器里转不了格式，没法反推");
  return { dataBase64: await blobToBase64(out), mimeType: "image/jpeg" };
}

/**
 * Backup files must carry the media themselves, not just mediaUrl links:
 * the update flow deletes the old space, and its blob links die with it.
 * Before download, fetch every node's media file from this space and embed
 * it as base64 in the node's `media` field so importProject can store it
 * again in the new space. Returns how many files could not be fetched.
 */
async function embedMediaFiles(parsed: unknown): Promise<number> {
  let failed = 0;
  const embedList = async (list: unknown): Promise<void> => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const node = item as Record<string, unknown>;
      const url = node["mediaUrl"];
      if (typeof url !== "string" || url === "") continue;
      if (node["media"] && typeof node["media"] === "object") continue;
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        node["media"] = {
          dataBase64: await blobToBase64(blob),
          mimeType:
            blob.type ||
            (typeof node["mimeType"] === "string" ? node["mimeType"] : ""),
        };
      } catch {
        failed += 1;
      }
    }
  };
  if (parsed && typeof parsed === "object") {
    const root = parsed as Record<string, unknown>;
    await embedList(root["nodes"]);
    if (Array.isArray(root["jj-projects"])) {
      for (const p of root["jj-projects"]) {
        if (p && typeof p === "object") {
          await embedList((p as Record<string, unknown>)["nodes"]);
        }
      }
    }
  }
  return failed;
}

/**
 * Live "already waited N seconds" readout for a node that is generating.
 * The start time comes from the node's settingsJson (genStartedAt, written
 * by the server when generation starts); for a just-clicked synchronous
 * generation the parent passes a locally remembered start instead. Ticks
 * once a second on its own so the whole canvas does not re-render.
 */
function GenElapsed({
  startedAt,
  className,
}: {
  startedAt: number | null;
  className?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [startedAt]);
  if (!startedAt) return null;
  const secs = Math.max(0, Math.floor((now - startedAt) / 1000));
  const label =
    secs >= 60 ? `${Math.floor(secs / 60)} 分 ${secs % 60} 秒` : `${secs} 秒`;
  return <span className={className}>已等待 {label}</span>;
}

/**
 * Image-generation progress pill (owner 2026-11-18: 九尾生图片也加个
 * 百分比，和九尾的视频一样，只有图片节点): image generation reports
 * no intermediate progress back to the canvas, so the percentage is
 * the same elapsed-time estimate the main canvas uses for video —
 * climbs from 1% toward 100% around the ~45s an image usually takes,
 * smoothed to a few points per second, never a sudden jump, never
 * going down. Ticks once a second on its own, like GenElapsed, so
 * the whole canvas does not re-render.
 */
function GenImagePct({ startedAt }: { startedAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  const shown = useRef<{ pct: number; tick: number } | null>(null);
  useEffect(() => {
    if (!startedAt) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [startedAt]);
  if (!startedAt) return null;
  const elapsedSec = Math.max(0, (now - startedAt) / 1000);
  const target = Math.min(
    100,
    Math.max(1, Math.round(1 + 99 * Math.min(1, elapsedSec / 45))),
  );
  let pct = target;
  const prev = shown.current;
  if (prev) {
    const dt = Math.max(0, (now - prev.tick) / 1000);
    pct =
      target > prev.pct
        ? Math.min(target, prev.pct + Math.round(3 * dt))
        : prev.pct;
    if (dt > 0) shown.current = { pct, tick: now };
  } else {
    shown.current = { pct: target, tick: now };
  }
  return (
    <span
      role="status"
      aria-label={`图片生成进度 ${pct}%，生成中`}
      className="pointer-events-none absolute left-2 top-2 z-10 flex items-center gap-1.5 whitespace-nowrap rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-semibold text-white shadow-md backdrop-blur-sm"
    >
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-300"
      />
      {pct}%生成中
    </span>
  );
}

function downloadJsonFile(filename: string, json: string) {
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function triggerDownload(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function safeFileBase(name: string, fallback: string) {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, "").trim();
  return cleaned || fallback;
}

function extFromMime(mimeType: string | null, kind: NodeT["kind"]) {
  const mime = (mimeType ?? "").toLowerCase();
  const known: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/mp4": "m4a",
    "audio/ogg": "ogg",
    "audio/webm": "webm",
  };
  if (known[mime]) return known[mime];
  const sub = mime.split("/")[1]?.replace(/[^a-z0-9]/g, "");
  if (sub) return sub;
  return kind === "image" ? "png" : kind === "video" ? "mp4" : "bin";
}

/* --------------------- 返回首页 / 使用说明 按键组 --------------------- */

/* 原先挂在顶部品牌条（「九尾 · 作者：九尾」那一条）右侧。使用者
   2026-11-24 要求把品牌条整条去掉，这组按键挪位共用：项目列表页摆在
   标题行「← 新建项目」后面（使用者标注的绿色框位置），新建项目页摆在
   表单上方，画布内摆在右上角悬浮组里。样式与原品牌条按键一致。 */
function HomeGuideButtons({
  onExitHome,
  onOpenGuide,
}: {
  onExitHome?: () => void;
  onOpenGuide?: () => void;
}) {
  return (
    <>
      {onExitHome ? (
        <button
          type="button"
          aria-label="返回九尾首页"
          onClick={onExitHome}
          className="whitespace-nowrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)] shadow"
        >
          返回首页
        </button>
      ) : null}
      {onOpenGuide ? (
        <button
          type="button"
          aria-label="打开使用说明"
          onClick={onOpenGuide}
          className="whitespace-nowrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)] shadow"
        >
          使用说明
        </button>
      ) : null}
    </>
  );
}

/* ----------------------------- project home ---------------------------- */

function ProjectHome({
  onOpen,
  onExitHome,
  onOpenGuide,
}: {
  onOpen: (id: number) => void;
  onExitHome?: () => void;
  onOpenGuide?: () => void;
}) {
  const queryClient = useQueryClient();
  const projects = useQuery({
    queryKey: ["jj-projects"],
    queryFn: () => api.jjListProjects({}),
  });
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"create" | "list">("list");
  const [showTrash, setShowTrash] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [confirmPurgeId, setConfirmPurgeId] = useState<number | null>(null);
  const trash = useQuery({
    queryKey: ["jj-deletedProjects"],
    queryFn: () => api.jjListDeletedProjects({}),
    enabled: mode === "list" && showTrash,
    // One retry only: with the default retry/backoff a stalled request
    // keeps this section on「加载中…」for a long stretch with no way out.
    // Failing fast surfaces the error state (with its own retry button).
    retry: 1,
  });
  const [backupNotice, setBackupNotice] = useState("");
  const [template, setTemplate] = useState<
    "blank" | "manhua" | "koubo" | "product"
  >("blank");
  const create = useMutation({
    mutationFn: (value: string) =>
      api.jjCreateProject({ name: value, template }),
    onSuccess: (res) => {
      setName("");
      void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
      onOpen(res.id);
    },
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.jjDeleteProject({ id }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-deletedProjects"] });
    },
    // Without this a failed delete looked exactly like a dead button:
    // the tap registered, the request failed, and nothing on screen moved.
    onError: (e) =>
      setBackupNotice(
        `移进回收站失败：${e instanceof Error ? e.message : String(e)}。项目没有被删，请再点一次试试。`,
      ),
  });
  const restore = useMutation({
    mutationFn: (id: number) => api.jjRestoreProject({ id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-deletedProjects"] });
    },
    onError: (e) =>
      setBackupNotice(
        `恢复失败：${e instanceof Error ? e.message : String(e)}。请再点一次试试。`,
      ),
  });
  const purge = useMutation({
    mutationFn: (id: number) => api.jjPermanentlyDeleteProject({ id }),
    onSuccess: () => {
      setConfirmPurgeId(null);
      void queryClient.invalidateQueries({ queryKey: ["jj-deletedProjects"] });
    },
    onError: (e) =>
      setBackupNotice(
        `彻底删除失败：${e instanceof Error ? e.message : String(e)}。请再点一次试试。`,
      ),
  });
  const exportProject = useMutation({
    mutationFn: async (id: number) => {
      const res = await api.jjExportProject({ id });
      const parsed: unknown = JSON.parse(res.json);
      const failed = await embedMediaFiles(parsed);
      return {
        filename: res.filename,
        json: JSON.stringify(parsed, null, 2),
        failed,
      };
    },
    onSuccess: (res) => {
      downloadJsonFile(res.filename, res.json);
      setBackupNotice(
        res.failed > 0
          ? `备份已下载，但有 ${res.failed} 个媒体文件没能取到、未写入备份，导入后这些节点的媒体会缺失。`
          : "备份已下载，媒体文件本体已写入备份文件，删除旧空间后也能导入恢复。",
      );
    },
    onError: () => setBackupNotice("导出失败，请稍后再试。"),
  });
  const exportBackup = useMutation({
    mutationFn: async () => {
      const res = await api.jjExportBackup({});
      const parsed: unknown = JSON.parse(res.json);
      const failed = await embedMediaFiles(parsed);
      return {
        filename: res.filename,
        json: JSON.stringify(parsed, null, 2),
        failed,
      };
    },
    onSuccess: (res) => {
      downloadJsonFile(res.filename, res.json);
      setBackupNotice(
        res.failed > 0
          ? `全量备份已下载，但有 ${res.failed} 个媒体文件没能取到、未写入备份，导入后这些节点的媒体会缺失。`
          : "全量备份已下载（含全部项目与媒体文件本体）。更新时删掉旧空间、部署新空间后，用「导入备份」选这个文件即可恢复。",
      );
    },
    onError: () => setBackupNotice("导出全量备份失败，请稍后再试。"),
  });
  const importBackup = useMutation({
    mutationFn: async (file: File) => {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("这个文件不是有效的备份 JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("这个文件不是有效的备份 JSON");
      }
      const root = parsed as Record<string, unknown>;
      const format = typeof root["format"] === "string" ? root["format"] : "";
      // Accept current and historical backup stamps by their kind
      // words （全量备份 / 项目导出）, brand-agnostic across renames —
      // older files must stay restorable.
      if (
        !format.includes("全量备份") &&
        !format.includes("项目导出") &&
        !format.startsWith("镜界")
      ) {
        throw new Error("这个文件不是九尾的备份文件");
      }
      // Import project by project instead of one giant request: a full
      // backup with lots of embedded media can exceed the single-request
      // size cap and fail as a whole, while per-project calls stay small.
      // The server also dedupes by content, so re-running an interrupted
      // import skips projects that already landed instead of doubling
      // them.
      const payloads: unknown[] = Array.isArray(root["jj-projects"])
        ? root["jj-projects"]
        : [root];
      const totals = {
        projectCount: 0,
        nodeCount: 0,
        edgeCount: 0,
        mediaRestored: 0,
        mediaMissing: 0,
        skippedProjects: 0,
      };
      for (const payload of payloads) {
        const res = await api.jjImportProject({
          json: JSON.stringify(payload),
        });
        totals.projectCount += res.projectCount;
        totals.nodeCount += res.nodeCount;
        totals.edgeCount += res.edgeCount;
        totals.mediaRestored += res.mediaRestored;
        totals.mediaMissing += res.mediaMissing;
        totals.skippedProjects += res.skippedProjects;
      }
      return totals;
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-deletedProjects"] });
      setMode("list");
      setBackupNotice(
        `导入完成：恢复 ${res.projectCount} 个项目、${res.nodeCount} 个节点、${res.edgeCount} 条连线，媒体文件恢复 ${res.mediaRestored} 个` +
          (res.skippedProjects > 0
            ? `；${res.skippedProjects} 个项目与现有内容完全相同，已跳过、没有重复导入`
            : "") +
          (res.mediaMissing > 0
            ? `；另有 ${res.mediaMissing} 个节点的媒体没能恢复（备份里只有旧空间的链接、没有文件本体）。`
            : "。"),
      );
    },
    onError: (e) =>
      setBackupNotice(
        `导入失败：${e instanceof Error ? e.message : "请稍后再试"}`,
      ),
  });
  const list: ProjectItem[] = projects.data?.projects ?? [];
  const trashList: DeletedProjectItem[] = trash.data?.projects ?? [];
  if (mode === "list") {
    return (
      <div className="flex-1 overflow-y-auto overscroll-none px-4 py-8">
        <div className="mx-auto w-full max-w-md md:max-w-3xl lg:max-w-4xl">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-[var(--text)]">我的项目</h2>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                aria-label="返回新建项目"
                onClick={() => setMode("create")}
                className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
              >
                ← 新建项目
              </button>
              {/* 返回首页 / 使用说明：品牌条去掉后按使用者标注挪到这里，
                  紧跟在「← 新建项目」后面。 */}
              <HomeGuideButtons
                onExitHome={onExitHome}
                onOpenGuide={onOpenGuide}
              />
            </div>
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            删除只是把项目移进回收站，随时可以恢复；「导出」把单个项目连同图片、视频等媒体文件本体存成备份
            JSON；「导出全部备份」一次备份全部项目。「导入备份」可把备份文件恢复成新项目——更新换新版时先导出备份、删旧空间、部署新空间，再导入即可。
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="导出全部备份（含媒体）"
              disabled={exportBackup.isPending}
              onClick={() => exportBackup.mutate()}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
            >
              {exportBackup.isPending ? "导出中…" : "导出全部备份（含媒体）"}
            </button>
            <label
              className={`rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)] ${importBackup.isPending ? "opacity-40" : "cursor-pointer"}`}
            >
              {importBackup.isPending ? "导入中…" : "导入备份"}
              <input
                type="file"
                accept=".json,application/json"
                aria-label="选择备份文件导入"
                className="hidden"
                disabled={importBackup.isPending}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) importBackup.mutate(f);
                }}
              />
            </label>
          </div>
          {backupNotice ? (
            <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
              {backupNotice}
            </p>
          ) : null}
          {list.length === 0 ? (
            <p className="mt-6 text-center text-sm text-[var(--dim)]">
              还没有项目
            </p>
          ) : (
            <>
              <div
                aria-hidden="true"
                className="mt-3 hidden px-4 pb-1.5 text-xs text-[var(--dim)] md:grid md:grid-cols-[minmax(0,1fr)_110px_130px_190px] md:gap-3"
              >
                <span>项目名称</span>
                <span>节点数</span>
                <span>创建日期</span>
                <span className="text-right">操作</span>
              </div>
              <ul className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] md:mt-0">
              {list.map((p) => (
                <li key={p.id} className="flex items-center gap-2 px-4 py-3 md:grid md:grid-cols-[minmax(0,1fr)_110px_130px_190px] md:gap-3">
                  <button
                    type="button"
                    aria-label={`打开项目 ${p.name}`}
                    onClick={() => onOpen(p.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="block truncate text-sm font-medium text-[var(--text)]">
                      {p.name}
                    </span>
                    <span className="mt-0.5 block text-xs text-[var(--dim)] md:hidden">
                      {p.nodeCount} 个节点 ·{" "}
                      {new Date(p.createdAt).toLocaleDateString()}
                    </span>
                  </button>
                  <span className="hidden text-sm text-[var(--dim)] md:block">
                    {p.nodeCount} 个
                  </span>
                  <span className="hidden text-sm text-[var(--dim)] md:block">
                    {new Date(p.createdAt).toLocaleDateString()}
                  </span>
                  <div className="flex items-center gap-2 md:justify-end">
                  <button
                    type="button"
                    aria-label={`导出项目 ${p.name}`}
                    disabled={exportProject.isPending}
                    onClick={() => exportProject.mutate(p.id)}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
                  >
                    导出
                  </button>
                  {confirmDeleteId === p.id ? (
                    <>
                      <button
                        type="button"
                        aria-label={`确认删除项目 ${p.name}`}
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(p.id)}
                        className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-text)] disabled:opacity-40"
                      >
                        {remove.isPending ? "移进中…" : "移进回收站"}
                      </button>
                      <button
                        type="button"
                        aria-label="取消删除"
                        disabled={remove.isPending}
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`删除项目 ${p.name}`}
                      onClick={() => setConfirmDeleteId(p.id)}
                      className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--dim)]"
                    >
                      删除
                    </button>
                  )}
                  </div>
                </li>
              ))}
              </ul>
            </>
          )}
          <button
            type="button"
            aria-label={showTrash ? "收起回收站" : "打开回收站"}
            aria-expanded={showTrash}
            onClick={() => setShowTrash((v) => !v)}
            className="mt-6 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-center text-sm text-[var(--text)]"
          >
            {showTrash ? "收起回收站" : "回收站（已删除的项目）"}
          </button>
          {showTrash ? (
            trash.isPending ? (
              <p className="mt-4 text-center text-sm text-[var(--dim)]">
                加载中…
              </p>
            ) : trash.isError ? (
              <div className="mt-4 text-center">
                <p className="text-sm text-[var(--dim)]">
                  回收站没能打开，可能是网络卡了一下。
                </p>
                <button
                  type="button"
                  aria-label="重新加载回收站"
                  onClick={() => void trash.refetch()}
                  className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
                >
                  重新加载
                </button>
              </div>
            ) : trashList.length === 0 ? (
              <p className="mt-4 text-center text-sm text-[var(--dim)]">
                回收站是空的
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                {trashList.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-[var(--text)]">
                        {p.name}
                      </span>
                      <span className="mt-0.5 block text-xs text-[var(--dim)]">
                        {p.nodeCount} 个节点 · 删除于{" "}
                        {new Date(p.deletedAt).toLocaleDateString()}
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-label={`恢复项目 ${p.name}`}
                      disabled={restore.isPending}
                      onClick={() => restore.mutate(p.id)}
                      className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
                    >
                      恢复
                    </button>
                    {confirmPurgeId === p.id ? (
                      <>
                        <button
                          type="button"
                          aria-label={`确认彻底删除项目 ${p.name}`}
                          onClick={() => purge.mutate(p.id)}
                          className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-text)]"
                        >
                          彻底删除
                        </button>
                        <button
                          type="button"
                          aria-label="取消彻底删除"
                          onClick={() => setConfirmPurgeId(null)}
                          className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        aria-label={`彻底删除项目 ${p.name}`}
                        onClick={() => setConfirmPurgeId(p.id)}
                        className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--dim)]"
                      >
                        彻底删除
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )
          ) : null}
          {showTrash && trashList.length > 0 ? (
            <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
              「彻底删除」会连节点与媒体一起删掉，删了不能恢复；拿不准就先导出一份
              JSON 留底再删。
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto overscroll-none px-4 py-8">
      <div className="mx-auto w-full max-w-md md:max-w-3xl lg:max-w-4xl">
        {onExitHome || onOpenGuide ? (
          <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
            <HomeGuideButtons
              onExitHome={onExitHome}
              onOpenGuide={onOpenGuide}
            />
          </div>
        ) : null}
        <form
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-6"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate(name);
          }}
        >
          <label
            htmlFor="project-name"
            className="text-sm font-medium text-[var(--text)]"
          >
            新建项目
          </label>
          <input
            {...FIELDS.jjCreateProject.name}
            id="project-name"
            aria-label="项目名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="给你的项目命名（可不填）"
            className="mt-3 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-base text-[var(--text)] outline-none focus:border-[var(--text)]"
          />
          <label
            htmlFor="project-template"
            className="mt-4 block text-sm font-medium text-[var(--text)]"
          >
            项目模板
          </label>
          <select
            id="project-template"
            aria-label="选择新建项目模板：空白、AI漫剧单集、短视频口播或产品图批量，模板只给新项目铺可编辑骨架节点，不自动生成"
            value={template}
            onChange={(e) =>
              setTemplate(
                e.target.value as "blank" | "manhua" | "koubo" | "product",
              )
            }
            className="mt-2 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-base text-[var(--text)] outline-none"
          >
            <option value="blank">空白项目</option>
            <option value="manhua">AI 漫剧单集（剧本→角色锁定→分镜图→配音→视频→合成检查）</option>
            <option value="koubo">短视频口播（文案→配音→封面→成片→发布检查）</option>
            <option value="product">产品图批量（卖点→主图→场景图→细节图→上架检查）</option>
          </select>
          <p className="mt-1.5 text-xs leading-5 text-[var(--dim)]">
            模板只在新建时铺可编辑的骨架节点并连线，不自动调用生成、不花额度，也不改任何现有项目。
          </p>
          <button
            type="submit"
            disabled={create.isPending}
            className="mt-4 w-full rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--accent-text)] disabled:opacity-40"
          >
            {create.isPending ? "创建中…" : "创建"}
          </button>
        </form>
        {projects.isPending ? (
          <p className="mt-6 text-center text-sm text-[var(--dim)]">加载中…</p>
        ) : list.length > 0 ? (
          <button
            type="button"
            aria-label="查看我的项目"
            onClick={() => setMode("list")}
            className="mt-6 w-full text-center text-sm text-[var(--dim)] underline underline-offset-4"
          >
            查看我的项目（{list.length} 个）
          </button>
        ) : null}
        <label
          className={`mt-4 block w-full text-center text-sm text-[var(--dim)] underline underline-offset-4 ${importBackup.isPending ? "opacity-40" : "cursor-pointer"}`}
        >
          {importBackup.isPending ? "导入中…" : "导入备份（从旧空间迁移数据）"}
          <input
            type="file"
            accept=".json,application/json"
            aria-label="选择备份文件导入"
            className="hidden"
            disabled={importBackup.isPending}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) importBackup.mutate(f);
            }}
          />
        </label>
        {backupNotice ? (
          <p className="mt-3 text-center text-xs leading-5 text-[var(--dim)]">
            {backupNotice}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------- prompt box with @ --------------------------- */

function PromptBox({
  node,
  others,
  allOthers,
  onSave,
  onMention,
  onDisconnect,
  onOpenNode,
  large = false,
}: {
  node: NodeT;
  /** Nodes already connected to this one (the @ menu's list, and the
   *  thumbnail strip above the box). */
  others: NodeT[];
  /** Every other node on the canvas — the name-suggestion pool:
   *  confirming a suggestion for one of these connects it too. */
  allOthers?: NodeT[];
  onSave: (prompt: string) => void;
  onMention: (fromNodeId: number) => void;
  /** × on a connected-node thumbnail: disconnect that node (the edge
   *  goes, the node itself stays on the canvas). */
  onDisconnect?: (otherId: number) => void;
  /** Clicking a blue mention chip in the box shows that node's
   *  enlarged content in the centre of the screen (content only,
   *  no prompt box). */
  onOpenNode?: (id: number) => void;
  large?: boolean;
}) {
  const [value, setValue] = useState(node.prompt);
  const [showOptimizer, setShowOptimizer] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(
    null,
  );
  /** Which category is expanded in the @ category menu (shown when
   *  nothing is connected to this node). */
  const [menuCat, setMenuCat] = useState<string | null>(null);
  useEffect(() => {
    if (!mention) setMenuCat(null);
  }, [mention]);
  /* Standalone @ list (owner 2026-11-16, same rule as the owner's
   * own canvas: 「@ 的分类列表单开一个列表就行，不要和别的挤在
   * 一起」): the @ list is portaled to <body> as its own floating
   * list, fixed-positioned above the prompt box at its own width —
   * never stretched across, or clipped by, the panel around the
   * box. anchorRect tracks the box's screen rect while the list
   * is open. The portaled list carries .jj-preview-popup so it
   * keeps this edition's tokens outside .jj-scope. */
  const boxAnchorRef = useRef<HTMLDivElement | null>(null);
  const [anchorRect, setAnchorRect] = useState<{
    left: number;
    top: number;
  } | null>(null);
  useEffect(() => {
    if (!mention) return;
    const update = () => {
      const r = boxAnchorRef.current?.getBoundingClientRect();
      if (r) setAnchorRect({ left: r.left, top: r.top });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [mention]);
  const listWidth = Math.min(340, window.innerWidth - 16);
  const listStyle: CSSProperties | undefined = anchorRect
    ? {
        left: Math.min(
          Math.max(8, anchorRect.left),
          Math.max(8, window.innerWidth - listWidth - 8),
        ),
        bottom: window.innerHeight - anchorRect.top + 6,
        width: listWidth,
        maxHeight: Math.max(
          200,
          Math.min(
            Math.round(window.innerHeight * 0.55),
            anchorRect.top - 14,
          ),
        ),
      }
    : undefined;
  /* Hover preview for the in-text @ chips (owner 2026-11-16):
   * resting the pointer on a blue @ tag pops a small card with
   * that node's content next to the tag. */
  const [preview, setPreview] = useState<{ n: NodeT; rect: DOMRect } | null>(
    null,
  );
  const previewTimer = useRef<number | null>(null);
  const cancelClosePreview = () => {
    if (previewTimer.current != null) {
      window.clearTimeout(previewTimer.current);
      previewTimer.current = null;
    }
  };
  const openPreview = (n: NodeT, rect: DOMRect) => {
    cancelClosePreview();
    setPreview({ n, rect });
  };
  const scheduleClosePreview = () => {
    cancelClosePreview();
    previewTimer.current = window.setTimeout(() => setPreview(null), 220);
  };
  /* Dashed-underline name suggestion (owner 2026-11-16): a node name
   * appearing in the text without an @ gets a dashed underline;
   * clicking it opens this confirm card, and confirming turns those
   * characters into a real @ mention (connecting the node first if
   * needed). */
  const [suggest, setSuggest] = useState<{
    start: number;
    end: number;
    target: NodeT;
  } | null>(null);
  const [taScroll, setTaScroll] = useState({ x: 0, y: 0 });
  const [taScrollable, setTaScrollable] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setValue(node.prompt);
  }, [node.id, node.prompt]);

  // Closing without a blur (Escape or a backdrop click in the large editor,
  // or the node panel unmounting) never fires onBlur, so flush any unsaved
  // draft on unmount instead of silently dropping the edit.
  const latestRef = useRef({ value, saved: node.prompt, save: onSave });
  latestRef.current = { value, saved: node.prompt, save: onSave };
  useEffect(
    () => () => {
      const { value: v, saved, save } = latestRef.current;
      if (v !== saved) save(v);
    },
    [],
  );

  useEffect(() => {
    const el = areaRef.current;
    if (el) setTaScrollable(el.scrollHeight > el.clientHeight + 1);
  });

  const candidates = mention
    ? others.filter((o) =>
        mentionNamesOf(o).some((s) =>
          s.toLowerCase().includes(mention.query.toLowerCase()),
        ),
      )
    : [];

  const detect = (text: string, caret: number) => {
    const upto = text.slice(0, caret);
    const m = /@([^@\s]{0,20})$/.exec(upto);
    const query = m?.[1];
    if (m && query !== undefined) {
      setMention({ start: caret - query.length - 1, query });
    } else {
      setMention(null);
    }
  };

  const pick = (target: NodeT) => {
    if (!mention) return;
    const caret = areaRef.current?.selectionStart ?? value.length;
    const inserted = `@${nodeMentionName(target)} `;
    const next = value.slice(0, mention.start) + inserted + value.slice(caret);
    setValue(next);
    setMention(null);
    onSave(next);
    onMention(target.id);
    requestAnimationFrame(() => {
      const el = areaRef.current;
      if (el) {
        const pos = mention.start + inserted.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  /** Clicking a connected node's thumbnail @s that node into the
   *  prompt at the caret (owner 2026-11-16). */
  const insertMentionFor = (o: NodeT) => {
    const el = areaRef.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const insert = `${before !== "" && !/\s$/.test(before) ? " " : ""}@${nodeMentionName(o)} `;
    const next = value.slice(0, caret) + insert + value.slice(caret);
    setValue(next);
    onSave(next);
    onMention(o.id);
    requestAnimationFrame(() => {
      const el2 = areaRef.current;
      if (el2) {
        const pos = caret + insert.length;
        el2.focus();
        el2.setSelectionRange(pos, pos);
      }
    });
  };

  /** Category-menu camera preset: the typed @… is replaced by the
   *  preset's phrase — plain prompt text, not a node reference. */
  const insertPreset = (p: { label: string; phrase: string }) => {
    if (!mention) return;
    const caret = areaRef.current?.selectionStart ?? value.length;
    const insert = `${p.phrase} `;
    const next = value.slice(0, mention.start) + insert + value.slice(caret);
    setValue(next);
    setMention(null);
    onSave(next);
    requestAnimationFrame(() => {
      const el = areaRef.current;
      if (el) {
        const pos = mention.start + insert.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  /* ---- mention machinery (same rules as the owner's own canvas) -- */
  const pool = ((): NodeT[] => {
    const m = new Map<number, NodeT>();
    for (const o of [...others, ...(allOthers ?? [])]) m.set(o.id, o);
    return [...m.values()];
  })();
  const nameEntries = ((): { s: string; n: NodeT }[] => {
    const out: { s: string; n: NodeT }[] = [];
    for (const n of pool)
      for (const s of mentionNamesOf(n)) out.push({ s, n });
    return out.sort((a, b) => b.s.length - a.s.length);
  })();
  const mentionRanges = ((): {
    start: number;
    end: number;
    n: NodeT;
  }[] => {
    const out: { start: number; end: number; n: NodeT }[] = [];
    let i = 0;
    while (i < value.length) {
      const ch = value[i];
      if (ch === "@" || ch === "＠") {
        const rest = value.slice(i + 1);
        const hit = nameEntries.find(
          (e) => e.s !== "" && rest.startsWith(e.s),
        );
        if (hit) {
          out.push({ start: i, end: i + 1 + hit.s.length, n: hit.n });
          i += 1 + hit.s.length;
          continue;
        }
      }
      i++;
    }
    return out;
  })();
  const suggestionRanges = ((): {
    start: number;
    end: number;
    target: NodeT;
  }[] => {
    if (pool.length === 0) return [];
    const strings: { s: string; n: NodeT }[] = [];
    for (const n of pool) {
      strings.push({ s: nodeMentionName(n), n });
      for (const s of mentionNamesOf(n))
        if (s.length >= 2 && s !== nodeMentionName(n))
          strings.push({ s, n });
    }
    strings.sort((a, b) => b.s.length - a.s.length);
    const found: { start: number; end: number; target: NodeT }[] = [];
    const overlaps = (
      r: { start: number; end: number },
      s: number,
      e: number,
    ) => s < r.end && e > r.start;
    for (const { s, n } of strings) {
      if (s.length < 2) continue;
      let idx = value.indexOf(s);
      while (idx >= 0) {
        const end = idx + s.length;
        if (
          !mentionRanges.some((r) => overlaps(r, idx, end)) &&
          !found.some((r) => overlaps(r, idx, end))
        )
          found.push({ start: idx, end, target: n });
        idx = value.indexOf(s, idx + 1);
      }
    }
    return found.sort((a, b) => a.start - b.start);
  })();

  /** Confirms a dashed-underline suggestion: those characters become
   *  `@完整名`, and an unconnected node is connected automatically
   *  (onMention draws the edge). */
  const confirmSuggest = () => {
    if (!suggest) return;
    const t = suggest.target;
    const start =
      suggest.start > 0 &&
      (value[suggest.start - 1] === "@" || value[suggest.start - 1] === "＠")
        ? suggest.start - 1
        : suggest.start;
    const insert = `@${nodeMentionName(t)}`;
    const after = value.slice(suggest.end);
    const next =
      value.slice(0, start) +
      insert +
      (after !== "" && !/^\s/.test(after) ? " " : "") +
      after;
    setValue(next);
    onSave(next);
    if (!others.some((o) => o.id === t.id)) onMention(t.id);
    setSuggest(null);
    const pos = start + insert.length;
    requestAnimationFrame(() => {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  /** Backspace right behind a mention deletes the WHOLE @ tag at
   *  once (owner 2026-11-16) — tag plus its one trailing space. */
  const atomicBackspace = (el: HTMLTextAreaElement): boolean => {
    const caret = el.selectionStart ?? -1;
    if (caret < 0 || el.selectionEnd !== caret) return false;
    const r = mentionRanges.find(
      (x) =>
        x.end === caret ||
        (x.end === caret - 1 && value[caret - 1] === " "),
    );
    if (!r) return false;
    const next = value.slice(0, r.start) + value.slice(caret);
    setValue(next);
    onSave(next);
    setMention(null);
    setSuggest(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(r.start, r.start);
    });
    return true;
  };

  return (
    <div className="relative">
      {others.length > 0 ? (
        <div className="mb-1.5">
          <p className="text-[11px] font-medium text-[var(--dim)]">
            已连接的节点（悬停小图看预览，点小图把节点 @ 进提示词，点右上角 × 只断开连线、不删节点）
          </p>
          <div
            className="mt-1 flex gap-1.5 overflow-x-auto pb-0.5"
            role="group"
            aria-label="与这个节点相连的节点（悬停小图看预览，点小图把节点 @ 进提示词，点右上角的叉断开连线）"
          >
            {others.map((o) => (
              <ConnectedNodeThumb
                key={o.id}
                n={o}
                onDisconnect={onDisconnect}
                onOpen={onOpenNode}
                onMention={(id) => {
                  const t = others.find((x) => x.id === id);
                  if (t) insertMentionFor(t);
                }}
              />
            ))}
          </div>
        </div>
      ) : null}
      <div className="relative" ref={boxAnchorRef}>
      <textarea
        ref={areaRef}
        aria-label="提示词"
        value={value}
        rows={large ? 14 : 3}
        placeholder={
          node.kind === "search"
            ? "写查询词点 ↑ 联网搜索；切到「抓正文」时填网址（一行一个）…"
            : node.kind === "text"
              ? "写下创作要求，输入 @ 引用其他节点…"
              : node.kind === "audio"
              ? "给这段音频写个说明（音色、内容），供其他节点参考…"
              : "描述想要的画面，输入 @ 引用其他节点作为参考…"
        }
        onChange={(e) => {
          setSuggest(null);
          setValue(e.target.value);
          detect(e.target.value, e.target.selectionStart ?? 0);
        }}
        onClick={(e) => {
          detect(value, e.currentTarget.selectionStart ?? 0);
          const caret = e.currentTarget.selectionStart ?? -1;
          /* Clicking ON an in-text mention chip (the blue tag in
           * the text itself) shows that node's enlarged content
           * in the centre of the current screen (content only, no
           * prompt box) — a plain click landing strictly inside
           * the tag; edge clicks still just place the caret. */
          const mr =
            caret >= 0 &&
            e.currentTarget.selectionStart === e.currentTarget.selectionEnd
              ? mentionRanges.find((x) => caret > x.start && caret < x.end)
              : undefined;
          if (mr && onOpenNode) {
            setSuggest(null);
            setMention(null);
            onOpenNode(mr.n.id);
            return;
          }
          const r =
            caret >= 0
              ? suggestionRanges.find(
                  (x) => caret >= x.start && caret <= x.end,
                )
              : undefined;
          setSuggest(r ?? null);
          if (r) setMention(null);
        }}
        onKeyUp={(e) =>
          detect(value, e.currentTarget.selectionStart ?? 0)
        }
        onKeyDown={(e) => {
          if (e.key === "Escape" && suggest) {
            e.preventDefault();
            setSuggest(null);
            return;
          }
          if (e.key === "Escape" && mention) {
            e.preventDefault();
            setMention(null);
            return;
          }
          if (e.key === "Backspace" && atomicBackspace(e.currentTarget)) {
            e.preventDefault();
          }
        }}
        onScroll={(e) =>
          setTaScroll({
            x: e.currentTarget.scrollLeft,
            y: e.currentTarget.scrollTop,
          })
        }
        onBlur={() => {
          setMention(null);
          if (value !== node.prompt) onSave(value);
        }}
        className={`w-full resize-none rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--text)] ${
          large ? "text-base leading-7" : "text-sm leading-5"
        }`}
      />
      {suggestionRanges.length > 0 || mentionRanges.length > 0 ? (
        /* Text-decoration layer: a transparent copy of the text over
         * the textarea (clicks pass through), same metrics, scrolled
         * in sync. It paints IN PLACE, inside the text itself: a
         * resolved @ mention becomes a blue-backed chip — the @
         * glyph's own slot carries the node's miniature (absolutely
         * positioned, centred on that slot, so the segment keeps
         * the text's exact width and nothing after it shifts), the
         * name paints on the solid blue ground, hiding the plain
         * glyphs underneath — and a node name written without @
         * keeps its dashed underline. (Owner 2026-11-16: the tag is
         * the prompt text becoming a label where it stands, never
         * a separate row under the box.) */
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-10 overflow-hidden rounded-[var(--radius)] border border-transparent py-2 pl-3 text-transparent ${
            large ? "text-base leading-7" : "text-sm leading-5"
          }`}
          style={{ paddingRight: 12 + (taScrollable ? 8 : 0) }}
        >
          <div
            className="whitespace-pre-wrap break-words"
            style={{
              transform: `translate(${-taScroll.x}px, ${-taScroll.y}px)`,
            }}
          >
            {(() => {
              type Deco = {
                start: number;
                end: number;
                kind: "mention" | "suggest";
                n?: NodeT;
                target?: NodeT;
              };
              const decos: Deco[] = [
                ...mentionRanges.map((r) => ({
                  start: r.start,
                  end: r.end,
                  kind: "mention" as const,
                  n: r.n,
                })),
                ...suggestionRanges.map((r) => ({
                  start: r.start,
                  end: r.end,
                  kind: "suggest" as const,
                  target: r.target,
                })),
              ].sort((a, b) => a.start - b.start);
              const segs: React.ReactNode[] = [];
              let last = 0;
              decos.forEach((d, i) => {
                if (d.start < last) return;
                if (d.start > last)
                  segs.push(
                    <span key={`t${i}`}>{value.slice(last, d.start)}</span>,
                  );
                if (d.kind === "mention" && d.n) {
                  segs.push(
                    <span
                      key={`m${i}`}
                      className="relative rounded-[4px]"
                      style={{
                        backgroundColor: "var(--mention-bg)",
                        pointerEvents: "auto",
                      }}
                      /* The chip itself is hoverable (owner
                       * 2026-11-16): resting the pointer on the @
                       * tag pops the preview card with that node's
                       * content; clicking it opens the node, like a
                       * caret-click inside the tag did through the
                       * textarea. The mirror layer around it stays
                       * pointer-events-none. */
                      onMouseEnter={(e) =>
                        openPreview(
                          d.n as NodeT,
                          e.currentTarget.getBoundingClientRect(),
                        )
                      }
                      onMouseLeave={scheduleClosePreview}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        if (d.n && onOpenNode) {
                          setSuggest(null);
                          setMention(null);
                          onOpenNode(d.n.id);
                        }
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="absolute top-1/2 block -translate-y-1/2 overflow-hidden rounded-[3px]"
                        style={{
                          left: -2,
                          boxShadow: "0 0 0 2px var(--mention-bg)",
                        }}
                      >
                        <MentionNodeThumb n={d.n} size={large ? 15 : 13} />
                      </span>
                      <span className="text-transparent">
                        {value.slice(d.start, d.start + 1)}
                      </span>
                      <span style={{ color: "var(--mention-fg)" }}>
                        {value.slice(d.start + 1, d.end)}
                      </span>
                    </span>,
                  );
                } else {
                  segs.push(
                    <span
                      key={`u${i}`}
                      className="border-b-2 border-dashed border-blue-500/90"
                    >
                      {value.slice(d.start, d.end)}
                    </span>,
                  );
                }
                last = d.end;
              });
              if (last < value.length)
                segs.push(<span key="tail">{value.slice(last)}</span>);
              return segs;
            })()}
          </div>
        </div>
      ) : null}
      {/* The dashed-name confirm card anchors to THIS wrapper — the
          prompt box itself — so it opens directly ABOVE the box
          (owner 2026-11-16: 「@ 的显示上方，不要下面」). The @ node
          list no longer renders here at all: it is a standalone
          floating list portaled to <body> (see listStyle above),
          above the box at its own width, never squeezed into this
          panel. Same arrangement as the main canvas. */}
      {mention && anchorRect && listStyle ? (
        createPortal(
        <div
          className="jj-preview-popup fixed z-[135] overflow-y-auto border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
          style={{ ...listStyle, borderRadius: 10 }}
          data-keep-scroll=""
        >
          {others.length > 0 ? (
            candidates.length === 0 ? (
              <p className="px-3 py-2 text-xs text-[var(--dim)]">
                已连接的节点里没有名字带「{mention.query}」的
              </p>
            ) : (
              candidates.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  aria-label={`引用 ${nodeMentionName(o)}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(o);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]"
                >
                  <MentionNodeThumb n={o} size={22} />
                  <span className="truncate">{nodeMentionName(o)}</span>
                </button>
              ))
            )
          ) : (
            /* Nothing connected (owner 2026-11-16, Jimeng-style):
             * the @ opens a category browser above the box — canvas
             * nodes grouped 图片 / 视频 / 音频 / 文本 (expanding one
             * lists its nodes; picking one connects it and inserts
             * its @ name) plus 运镜， which expands to the
             * camera-move presets (picking one writes the phrase
             * into the text). With a query typed it flattens to
             * matching nodes and presets. */
            (() => {
              const kindOrder: { kind: Kind; label: string }[] = [
                { kind: "image", label: "图片" },
                { kind: "video", label: "视频" },
                { kind: "audio", label: "音频" },
                { kind: "text", label: "文本" },
              ];
              const pool = allOthers ?? [];
              const nodeBtn = (o: NodeT, indented: boolean) => (
                <button
                  key={o.id}
                  type="button"
                  aria-label={`引用 ${nodeMentionName(o)}（还没连线，点了自动连过来）`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(o);
                  }}
                  className={`flex w-full items-center gap-2 py-2 pr-3 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)] ${indented ? "pl-11" : "pl-3"}`}
                >
                  <MentionNodeThumb n={o} size={22} />
                  <span className="truncate">{nodeMentionName(o)}</span>
                </button>
              );
              const presetBtn = (p: { label: string; phrase: string }) => (
                <button
                  key={p.label}
                  type="button"
                  aria-label={`把运镜「${p.label}」写进提示词：${p.phrase}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertPreset(p);
                  }}
                  className="flex w-full items-center gap-2 py-2 pl-11 pr-3 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]"
                >
                  <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[3px] bg-black/15 text-[11px] font-semibold">
                    镜
                  </span>
                  <span className="font-medium">{p.label}</span>
                  <span className="text-xs text-[var(--dim)]">运镜</span>
                </button>
              );
              if (mention.query !== "") {
                const q = mention.query.toLowerCase();
                const nodeHits = pool
                  .filter((o) =>
                    mentionNamesOf(o).some((s) =>
                      s.toLowerCase().includes(q),
                    ),
                  )
                  .slice(0, 8);
                const camHits = CAMERA_MOVE_PRESETS.filter((p) =>
                  p.label.includes(mention.query),
                );
                return (
                  <div>
                    {nodeHits.map((o) => nodeBtn(o, false))}
                    {camHits.map(presetBtn)}
                    {nodeHits.length === 0 && camHits.length === 0 ? (
                      <p className="px-3 py-2 text-xs text-[var(--dim)]">
                        没有名字里带「{mention.query}
                        」的节点或运镜，清空输入可以按分类浏览
                      </p>
                    ) : null}
                  </div>
                );
              }
              const catRow = (label: string, count: number) => (
                <button
                  type="button"
                  aria-expanded={menuCat === label}
                  aria-label={`${menuCat === label ? "收起" : "展开"}分类「${label}」（${count} 项）`}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm font-medium text-[var(--text)] hover:bg-[var(--surface-alt)]"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setMenuCat((c) => (c === label ? null : label));
                  }}
                >
                  <span className="min-w-0 flex-1">{label}</span>
                  <span className="text-xs text-[var(--dim)]">{count}</span>
                  <span className="text-[var(--dim)]">
                    {menuCat === label ? "⌄" : "›"}
                  </span>
                </button>
              );
              return (
                <div>
                  {kindOrder
                    .filter((k) => pool.some((o) => o.kind === k.kind))
                    .map((k) => (
                      <div
                        key={k.kind}
                        className="border-b border-[var(--border)] last:border-b-0"
                      >
                        {catRow(
                          k.label,
                          pool.filter((o) => o.kind === k.kind).length,
                        )}
                        {menuCat === k.label
                          ? pool
                              .filter((o) => o.kind === k.kind)
                              .map((o) => nodeBtn(o, true))
                          : null}
                      </div>
                    ))}
                  <div>
                    {catRow("运镜", CAMERA_MOVE_PRESETS.length)}
                    {menuCat === "运镜"
                      ? CAMERA_MOVE_PRESETS.map(presetBtn)
                      : null}
                  </div>
                </div>
              );
            })()
          )}
        </div>,
        document.body,
        )
      ) : null}
      {preview ? (
        <JjNodePreviewPopup
          rect={preview.rect}
          n={preview.n}
          onEnter={cancelClosePreview}
          onLeave={scheduleClosePreview}
        />
      ) : null}
      {!mention && suggest ? (
        <div
          className="absolute inset-x-0 bottom-full z-40 mb-1 flex items-center gap-2.5 rounded-[var(--radius)] border border-blue-500/50 bg-[var(--surface)] p-2.5 shadow-xl"
          role="dialog"
          aria-label={`正文里的「${value.slice(suggest.start, suggest.end)}」是节点「${nodeMentionName(suggest.target)}」的名字，确认后改成 @ 它`}
        >
          <MentionNodeThumb n={suggest.target} size={30} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-[var(--text)]">
              {nodeMentionName(suggest.target)}
            </p>
            <p className="truncate text-xs text-[var(--dim)]">
              {KIND_LABEL[suggest.target.kind]}节点
              {others.some((o) => o.id === suggest.target.id)
                ? ""
                : " · 还没连线，确认后自动连过来"}
            </p>
          </div>
          <button
            type="button"
            className="shrink-0 rounded-full bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-blue-500"
            aria-label={`确认 @ 节点「${nodeMentionName(suggest.target)}」：把正文里这几个字换成 @${nodeMentionName(suggest.target)}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={confirmSuggest}
          >
            @ 该节点
          </button>
          <button
            type="button"
            className="shrink-0 rounded-full border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--dim)]"
            aria-label="不用这个 @ 提示，关掉"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setSuggest(null)}
          >
            不用了
          </button>
        </div>
      ) : null}
      </div>
      <div className="mt-1.5 flex justify-end">
        <button type="button" aria-label="优化提示词" className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-xs text-[var(--text)]"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setShowOptimizer(true)}>
          优化提示词
        </button>
      </div>
      {showOptimizer ? (
        <div className="fixed inset-0 z-[90] overflow-y-auto bg-black/60 p-3" role="dialog" aria-label="提示词优化器">
          <div className="mx-auto max-w-2xl">
            <Suspense fallback={<p className="text-sm text-[var(--dim)]">优化器加载中…</p>}>
              <PromptOptimizerPanel
                initialText={value}
                initialCategory={node.kind === "image" ? "分镜生图" : node.kind === "video" ? "图生视频" : node.kind === "audio" ? "配音台词" : "通用写作"}
                onUse={(t) => { setValue(t); onSave(t); setShowOptimizer(false); }}
                onClose={() => setShowOptimizer(false)}
              />
            </Suspense>
          </div>
        </div>
      ) : null}
      {/* No chips row under the box (owner 2026-11-16 correction):
          the @ tags live IN the prompt text itself as blue-backed
          labels painted by the mirror layer above. */}
    </div>
  );
}

/* ------------------------------- node card ------------------------------ */

/* ------------------------------------------------------------------ */
/* 3D 导演台节点：工具栏入口和双击新建菜单都会新建一个导演台节点。
   节点里的导演台是完整 3D 导演台（DirectorDeskApp：完整 3D 舞台、
   人物、机位、灯光、环境与时间轴，不精简）。导演台的场景存在共用的
   dd_scenes 表里，按节点划作用域：作用域 id 是 JJ_DESK_OWNER_BASE
   加 jj 节点 id。导演台新建时是全空白的（第一次进入时导演台给该节
   点新建一个空白场景）。节点的 content 里仍存一份旧版场景 JSON，只
   作摘要的备用来源。 */
/* ------------------------------------------------------------------ */

/** dd_scenes scope base for 九尾 desk nodes: scope id = base + jj
 *  node id. Main-canvas asset ids are small autoincrements, so the
 *  billion-offset scopes are permanently disjoint from them. The
 *  server mirrors this constant (jinjieActions) to summarise a desk
 *  node's staging into generation references. */
const JJ_DESK_OWNER_BASE = 1_000_000_000;

/** One-line summary of a full-desk scene doc (name · 人物 · 场景
 *  元素 · 镜头）, parsed defensively; null when the doc is missing
 *  or unreadable, so callers fall back to the legacy summary. */
function summarizeDdSceneDoc(
  docJson: string | null | undefined,
): string | null {
  if (!docJson) return null;
  try {
    const doc = JSON.parse(docJson) as {
      name?: string;
      elements?: { kind?: string }[];
      shots?: unknown[];
    };
    const els = Array.isArray(doc.elements) ? doc.elements : [];
    const people = els.filter((e) => e.kind === "mannequin").length;
    const shots = Array.isArray(doc.shots) ? doc.shots.length : 0;
    return `场景「${doc.name || "未命名场景"}」：人物 ${people} · 场景元素 ${els.length - people} · 镜头 ${shots}`;
  } catch {
    return null;
  }
}

/** The desk summary a 九尾 node shows (card face, hover preview):
 *  the full desk's current scene when the node has one, otherwise
 *  the legacy content summary. Shares the desk's own query key, so
 *  the card and the desk never fetch the same scene twice. */
function useJjDeskSummary(node: NodeT): string {
  const ownerAssetId = JJ_DESK_OWNER_BASE + node.id;
  const q = useQuery({
    queryKey: ["scene", ownerAssetId],
    queryFn: () => api.ddGetScene({ ownerAssetId }),
    enabled: node.kind === "stage3d",
  });
  if (node.kind !== "stage3d") return "";
  return summarizeDdSceneDoc(q.data?.scene?.doc) ?? jjSceneSummary(node);
}

/* 导演台节点在画布上存的旧版场景形状（仅作摘要与兼容解析用；实际
   导演台走 DirectorDeskApp 与 dd_scenes，与本类型无关）。 */
type JjStageScene = {
  id: number;
  projectId: number;
  shotId: number;
  assetId: number;
  name: string;
  sceneType: string;
  walls: unknown[];
  actors: unknown[];
  props: unknown[];
  cameras: unknown[];
  lights: unknown[];
  activeCameraIndex: number;
  env: {
    sky: string; weather: string; timeOfDay: string; terrain: string;
    region: string; skyColor: string; preset: string; groundColor: string;
    showGround: boolean; groundOpacity: number; exposure: number; showGrid: boolean;
  };
  timeline: { durationSec: number; loop: boolean; speed: number; tracks: unknown[] };
  effects: unknown[];
  annotations: unknown[];
};

const JJ_DESK_ENV: JjStageScene["env"] = {
  sky: "晴空",
  weather: "无",
  timeOfDay: "正午",
  terrain: "平地",
  region: "",
  skyColor: "",
  preset: "",
  groundColor: "",
  showGround: true,
  groundOpacity: 1,
  exposure: 1.05,
  showGrid: true,
};
const JJ_DESK_TIMELINE: JjStageScene["timeline"] = {
  durationSec: 10,
  loop: false,
  speed: 1,
  tracks: [],
};

function blankJjScene(node: NodeT): JjStageScene {
  return {
    id: node.id,
    projectId: node.projectId,
    shotId: 0,
    assetId: node.id,
    name: "导演台场景",
    sceneType: "室内",
    walls: [],
    actors: [],
    props: [],
    cameras: [],
    lights: [],
    activeCameraIndex: 0,
    env: { ...JJ_DESK_ENV },
    timeline: { ...JJ_DESK_TIMELINE, tracks: [] },
    effects: [],
    annotations: [],
  };
}

/** The node's scene, parsed defensively: anything missing or
 *  malformed falls back to the blank desk, with env / timeline
 *  defaults filled in exactly like the main canvas's scene parser. */
function parseJjScene(node: NodeT): JjStageScene {
  const blank = blankJjScene(node);
  try {
    const raw = JSON.parse(node.content || "{}") as Partial<JjStageScene>;
    return {
      ...blank,
      ...raw,
      id: node.id,
      projectId: node.projectId,
      shotId: 0,
      assetId: node.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : blank.name,
      sceneType:
        typeof raw.sceneType === "string" && raw.sceneType
          ? raw.sceneType
          : blank.sceneType,
      walls: Array.isArray(raw.walls) ? raw.walls : [],
      actors: Array.isArray(raw.actors) ? raw.actors : [],
      props: Array.isArray(raw.props) ? raw.props : [],
      cameras: Array.isArray(raw.cameras) ? raw.cameras : [],
      lights: Array.isArray(raw.lights) ? raw.lights : [],
      effects: Array.isArray(raw.effects) ? raw.effects : [],
      annotations: Array.isArray(raw.annotations) ? raw.annotations : [],
      activeCameraIndex:
        typeof raw.activeCameraIndex === "number" ? raw.activeCameraIndex : 0,
      env: { ...JJ_DESK_ENV, ...(raw.env ?? {}) },
      timeline: {
        ...JJ_DESK_TIMELINE,
        ...(raw.timeline ?? {}),
        tracks: Array.isArray(raw.timeline?.tracks) ? raw.timeline.tracks : [],
      },
    };
  } catch {
    return blank;
  }
}

function jjSceneSummary(node: NodeT): string {
  const s = parseJjScene(node);
  return `场景「${s.name}」：演员 ${s.actors.length} · 道具 ${s.props.length} · 机位 ${s.cameras.length} · 灯光 ${s.lights.length}`;
}

/* 上传图片的顶部工具条动作（2026-11-24 使用者要求）：使用者自己
 * 上传的图片节点只显示图片本身、不再展开下方编辑面板，改在选中时
 * 于图片上方出一条工具条——高清 / 宫格切图 / 更多（选模型、提示词
 * 反推、扩图、抠图、重绘）。动作本体都在 Canvas 里执行（要建节点、
 * 连线、调生成、切图），NodeCard 只把意图经 onImageTool 报上去。 */
type ImageToolRequest =
  | { type: "hd" }
  | { type: "expand" }
  | { type: "cutout" }
  | { type: "redraw" }
  | { type: "inpaint" }
  | { type: "fixhands" }
  | { type: "reverse" }
  | { type: "grid"; rows: number; cols: number };

/* 上传视频的顶部工具条动作（2026-11-24 使用者要求，与上传图片同
 * 批的视频版）：使用者自己上传的视频节点只显示视频本身、不再展开
 * 下方编辑面板，改在选中时于视频上方出一条工具条——高清 / 去字幕
 * / 更多（选模型、提示词反推、片段截取、画面裁剪）。高清 / 去字幕
 * 在原视频右侧新建视频节点、连好原视频当参考并直接生成；反推抽
 * 一帧画面送视觉模型、结果落成文本节点；截取 / 裁剪把源视频字节
 * 送服务端用 ffmpeg 真处理、产物落成右侧新节点。动作本体都在
 * Canvas 里执行，NodeCard 只把意图经 onVideoTool 报上去。 */
type VideoToolRequest =
  | { type: "hd" }
  | { type: "desub" }
  | { type: "reverse" }
  | { type: "trim"; startSec: number; endSec: number }
  | { type: "crop"; ratioW: number; ratioH: number; label: string };

function NodeCard({
  node,
  others,
  allOthers,
  selected,
  onSelect,
  onDragStart,
  onLongPress,
  onPortDown,
  onExpandPrompt,
  onExpandMedia,
  onSavePrompt,
  onSaveTitle,
  onSaveContent,
  onSaveSettings,
  onMention,
  onDisconnectNode,
  onOpenNode,
  onUpload,
  onGenerate,
  onImageTool,
  onVideoTool,
  onDelete,
  onDeleteDeskExport,
  uploading,
  genPending,
  viewK = 1,
  onResizeStart,
}: {
  node: NodeT;
  others: NodeT[];
  /** Every other node on the canvas (name-suggestion pool). */
  allOthers?: NodeT[];
  selected: boolean;
  onSelect: () => void;
  onDragStart: (e: React.PointerEvent) => void;
  onLongPress: (clientX: number, clientY: number) => void;
  onPortDown: (e: React.PointerEvent, side: "left" | "right") => void;
  onExpandPrompt: () => void;
  onExpandMedia: () => void;
  onSavePrompt: (prompt: string) => void;
  onSaveTitle: (title: string) => void;
  onSaveContent: (content: string) => void;
  onSaveSettings: (settings: Record<string, string>) => void;
  onMention: (fromNodeId: number) => void;
  /** × on a connected-node thumbnail in the prompt box: disconnect
   *  that node from this one (edge only, node stays). */
  onDisconnectNode?: (otherId: number) => void;
  /** Clicking a blue mention chip shows that node's enlarged
   *  content in the centre of the screen (content only, no
   *  prompt box). */
  onOpenNode?: (id: number) => void;
  onUpload: (file: File) => void;
  onGenerate: () => void;
  /** 上传图片顶部工具条的动作（高清 / 宫格切图 / 反推 / 扩图 /
   *  抠图 / 重绘），由 Canvas 执行；返回的 Promise 落定后工具条
   *  才解除忙碌态。 */
  onImageTool: (tool: ImageToolRequest) => Promise<void>;
  /** 上传视频顶部工具条的动作（高清 / 去字幕 / 反推 / 片段截取 /
   *  画面裁剪），由 Canvas 执行；同上，Promise 落定后解除忙碌。 */
  onVideoTool: (tool: VideoToolRequest) => Promise<void>;
  onDelete: () => void;
  /** 导演台节点导出存档的删除（视频 / 第 index 张截图）：导出就存在
   *  节点自己身上，从选中面板里删。 */
  onDeleteDeskExport?: (kind: "video" | "screenshot", index?: number) => void;
  uploading: boolean;
  genPending: boolean;
  /* 画布专业版：缩放（拉伸手柄恒定大小）与拉伸起点回调。 */
  viewK?: number;
  onResizeStart?: (dir: ResizeDir, e: React.PointerEvent) => void;
}) {
  const settings = parseSettings(node);
  /* 外部通道在模型下拉里逐个列出勾选清单里的模型名（见
   * useExtModelChoices）：节点设置里 model 仍存 "外部模型"（服务端
   * 判通道的口径不变），具体用哪个模型存 extModel。节点已选的
   * extModel 就算后来在设置里取消勾选，也补进选项里保证选得回来。 */
  const extChoices = useExtModelChoices();
  const nodeExtChannel =
    node.kind === "video"
      ? extChoices.video
      : node.kind === "audio"
        ? extChoices.voice
        : extChoices.image;
  const nodeExtModel = (settings["extModel"] ?? "").trim();
  const nodeExtOptions = [...nodeExtChannel.options];
  if (nodeExtModel && !nodeExtOptions.includes(nodeExtModel))
    nodeExtOptions.push(nodeExtModel);
  /* 音频没有内置模型：下拉永远是配音通道的外部选项，没点选过时
     显示通道里单个存的模型名（服务端按同一口径回落）。 */
  const nodeModelSelectValue =
    node.kind === "audio"
      ? nodeExtModel
        ? `external:${nodeExtModel}`
        : "外部模型"
      : settings["model"] === "外部模型"
        ? nodeExtModel
          ? `external:${nodeExtModel}`
          : "外部模型"
        : (settings["model"] ?? defaultModelFor(node.kind));
  /* 音色（voice_id）草稿：失焦才存，与正文草稿同一口径。 */
  const [voiceDraft, setVoiceDraft] = useState(settings["voice"] ?? "");
  /* 导演台节点的场景摘要（完整导演台的当前场景，见 useJjDeskSummary）。 */
  const deskSummary = useJjDeskSummary(node);
  /* 导演台截图放大查看（作者 2026-11-18：节点上的截图也要能点一下
     放大/全屏看，不只是视频）：点节点脸上的截图或面板里的缩略图，
     开一层全屏大图（与 JjVideoFsButton 的全屏层同一套样子），点
     任意处或「关闭」收起，节点本身不动。 */
  const [deskShotZoom, setDeskShotZoom] = useState<{ url: string; index: number } | null>(null);
  /* Download feedback inside the screenshot layer (owner
   * 2026-11-19: 下载点了要有反应、真把原图存下来）. */
  const [deskShotDlNote, setDeskShotDlNote] = useState("");
  const deskShotZoomLayer = deskShotZoom
    ? createPortal(
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black"
          role="dialog"
          aria-modal="true"
          aria-label="放大查看导演台截图"
          onClick={(e) => {
            /* Only the backdrop itself closes now — the picture is
             * zoomable (pinch / wheel / buttons, owner 2026-11-19:
             * 节点里面的图片也要能放大缩小）, and a drag on it must
             * never read as a close tap. */
            if (e.target === e.currentTarget) setDeskShotZoom(null);
          }}
        >
          <ZoomableMediaImage
            url={deskShotZoom.url}
            alt={`导演台截图 ${deskShotZoom.index + 1}（放大查看）`}
          />
          <div className="absolute right-3 top-3 flex items-center gap-2">
            <button
              type="button"
              aria-label="下载这张导演台截图"
              title="下载原图"
              className="flex h-9 items-center justify-center rounded-full bg-black/60 px-3.5 text-sm leading-none text-white shadow"
              onClick={() => {
                const shot = deskShotZoom;
                setDeskShotDlNote("正在准备原图…");
                void (async () => {
                  try {
                    const res = await saveMediaFile(
                      shot.url,
                      `导演台截图${shot.index + 1}`,
                      "image",
                    );
                    setDeskShotDlNote(res.note);
                  } catch {
                    setDeskShotDlNote("下载失败，请再点一次。");
                  }
                })();
              }}
            >
              ⬇ 下载
            </button>
            <button
              type="button"
              aria-label="关闭放大查看"
              onClick={() => setDeskShotZoom(null)}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-black/60 text-base text-white shadow"
            >
              ✕
            </button>
          </div>
          {deskShotDlNote ? (
            <p
              role="status"
              className="absolute left-3 top-3 max-w-[55%] rounded-full bg-white/15 px-3 py-1.5 text-xs leading-5 text-white"
            >
              {deskShotDlNote}
            </p>
          ) : null}
        </div>,
        document.body,
      )
    : null;
  /* 视频时长（作者 2026-11-18）：1–10 秒滑杆自由拖，不要 5/10 固定
   * 档位。存量值（"5s"/"10s" 或历史怪值）解析成秒数并夹到 1–10。 */
  const videoDurSec = (() => {
    const n = parseInt(settings["duration"] ?? "5s", 10);
    return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 5;
  })();
  /* 时长滑杆跟手（作者 2026-11-18）：和九尾一样用本地状态托住滑杆 —
   * 以前滑杆的值直接读存量设置，拖动要等保存 + 回读一整圈才动，
   * 拖起来一卡一卡不跟手。现在拖动先改本地值（滑杆立即跟手），
   * 同时每次变化立即存；存量值只在换节点时同步进来，保存回读
   * 不会把正在拖的滑杆拽回去。 */
  const [durDraft, setDurDraft] = useState(videoDurSec);
  useEffect(() => {
    setDurDraft(videoDurSec);
    // Only re-sync when the card switches to another node — a mid-drag
    // refetch must never move the thumb.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);
  const longTimer = useRef<number | null>(null);
  const downPos = useRef<{ x: number; y: number } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const mediaFileRef = useRef<HTMLInputElement | null>(null);
  const [titleDraft, setTitleDraft] = useState(node.title);
  /* Title-bar rename (owner 2026-11-17): the name sits in the title
   * bar right of the kind label — double-click it to rename in
   * place, like the main canvas's nodes. */
  const [titleEditing, setTitleEditing] = useState(false);
  const [contentDraft, setContentDraft] = useState(node.content);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [downloading, setDownloading] = useState(false);

  /* 上传图片的顶部工具条（2026-11-24 使用者要求）：当前内容是使用
   * 者自己上传的图片时，节点只显示图片、不展开下方编辑面板，选中
   * 时改在图片上方出工具条。生成出来的图（或被生成覆盖过的节点）
   * 不走这条，照旧是完整编辑面板。 */
  const isUploadedImage =
    node.kind === "image" && node.fromUpload && !!node.mediaUrl;
  const [toolMenu, setToolMenu] = useState<"more" | "grid" | null>(null);
  const [toolBusy, setToolBusy] = useState<string | null>(null);
  const [toolConfirmDelete, setToolConfirmDelete] = useState(false);
  const toolFileRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!selected) {
      setToolMenu(null);
      setToolConfirmDelete(false);
    }
  }, [selected]);
  const runImageTool = (key: string, tool: ImageToolRequest) => {
    if (toolBusy) return;
    setToolMenu(null);
    setToolConfirmDelete(false);
    setToolBusy(key);
    void (async () => {
      try {
        await onImageTool(tool);
      } finally {
        setToolBusy(null);
      }
    })();
  };
  /* 工具条「更多」里的模型选择：与下方编辑面板的模型下拉同一套
   * 存法（model 存通道、具体外部模型存 extModel），选完即存到这个
   * 节点上，高清 / 扩图 / 抠图 / 重绘建新节点时照它出图。 */
  const pickToolModel = (v: string) => {
    if (v === "外部模型") {
      onSaveSettings({ ...settings, model: "外部模型", extModel: "" });
    } else if (v.startsWith("external:")) {
      onSaveSettings({
        ...settings,
        model: "外部模型",
        extModel: v.slice("external:".length),
      });
    } else {
      onSaveSettings({ ...settings, model: v });
    }
  };

  /* 上传视频的顶部工具条（2026-11-24 使用者要求，与上传图片同
   * 批）：当前内容是使用者自己上传的视频时，节点只显示视频、不展
   * 开下方编辑面板，选中时改在视频上方出工具条——高清 / 去字幕 /
   * 更多（选模型、提示词反推、片段截取、画面裁剪）。生成出来的视
   * 频（或被生成覆盖过的节点）不走这条，照旧是完整编辑面板。 */
  const isUploadedVideo =
    node.kind === "video" && node.fromUpload && !!node.mediaUrl;
  const [videoMenu, setVideoMenu] = useState<"more" | null>(null);
  const [videoSection, setVideoSection] = useState<"trim" | "crop" | null>(
    null,
  );
  const [videoConfirmDelete, setVideoConfirmDelete] = useState(false);
  const videoFileRef = useRef<HTMLInputElement | null>(null);
  /* 片段截取的起止秒数（本地草稿，字符串托住输入框）与探到的视频
   * 时长：时长在展开截取区时用离屏 <video> 读一次 metadata，读不
   * 到就只靠手填数字、服务端再按真实时长校验。 */
  const [trimStart, setTrimStart] = useState("0");
  const [trimEnd, setTrimEnd] = useState("");
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  useEffect(() => {
    if (!selected) {
      setVideoMenu(null);
      setVideoSection(null);
      setVideoConfirmDelete(false);
    }
  }, [selected]);
  useEffect(() => {
    setVideoDuration(null);
    setTrimStart("0");
    setTrimEnd("");
  }, [node.id]);
  const probeVideoDuration = () => {
    if (videoDuration != null || !node.mediaUrl) return;
    const rawUrl = node.mediaUrl;
    void (async () => {
      try {
        const url = await mediaObjectUrl(rawUrl);
        const v = document.createElement("video");
        v.preload = "metadata";
        v.muted = true;
        v.src = url;
        await new Promise<void>((resolve, reject) => {
          v.onloadedmetadata = () => resolve();
          v.onerror = () => reject(new Error("读不到视频信息"));
        });
        if (Number.isFinite(v.duration) && v.duration > 0) {
          setVideoDuration(v.duration);
          setTrimEnd((prev) =>
            prev === "" ? String(Math.round(v.duration * 10) / 10) : prev,
          );
        }
      } catch {
        /* 读不到时长就留空，截取时手填秒数、服务端按真实时长校验。 */
      }
    })();
  };
  const runVideoTool = (key: string, tool: VideoToolRequest) => {
    if (toolBusy) return;
    setVideoMenu(null);
    setVideoSection(null);
    setVideoConfirmDelete(false);
    setToolBusy(key);
    void (async () => {
      try {
        await onVideoTool(tool);
      } finally {
        setToolBusy(null);
      }
    })();
  };
  const trimStartNum = Number(trimStart);
  const trimEndNum = Number(trimEnd);
  const trimValid =
    Number.isFinite(trimStartNum) &&
    Number.isFinite(trimEndNum) &&
    trimStartNum >= 0 &&
    trimEndNum > trimStartNum &&
    (videoDuration == null || trimEndNum <= videoDuration + 0.05);

  const hasContent =
    node.kind === "text" || node.kind === "search"
      ? node.content.trim() !== ""
      : !!node.mediaUrl;

  const handleDownload = async () => {
    if (downloading || !hasContent) return;
    const base = safeFileBase(
      node.title,
      `${KIND_LABEL[node.kind]}节点-${node.id}`,
    );
    if (node.kind === "text" || node.kind === "search") {
      const blob = new Blob([node.content], {
        type: "text/plain;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      triggerDownload(url, `${base}.txt`);
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return;
    }
    if (!node.mediaUrl) return;
    setDownloading(true);
    try {
      const res = await fetch(node.mediaUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      triggerDownload(
        url,
        `${base}.${extFromMime(node.mimeType ?? blob.type, node.kind)}`,
      );
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      // Fall back to a plain link download if fetching the bytes fails.
      triggerDownload(
        node.mediaUrl,
        `${base}.${extFromMime(node.mimeType, node.kind)}`,
      );
    } finally {
      setDownloading(false);
    }
  };

  useEffect(() => setTitleDraft(node.title), [node.id, node.title]);
  useEffect(() => setTitleEditing(false), [node.id]);
  useEffect(() => setContentDraft(node.content), [node.id, node.content]);

  // Same flush-on-unmount guard as PromptBox: leaving the canvas (or the
  // panel closing) without a blur must not silently drop title/body edits.
  const titleFlushRef = useRef({
    draft: titleDraft,
    saved: node.title,
    save: onSaveTitle,
  });
  titleFlushRef.current = {
    draft: titleDraft,
    saved: node.title,
    save: onSaveTitle,
  };
  const contentFlushRef = useRef({
    draft: contentDraft,
    saved: node.content,
    save: onSaveContent,
  });
  contentFlushRef.current = {
    draft: contentDraft,
    saved: node.content,
    save: onSaveContent,
  };
  useEffect(
    () => () => {
      const t = titleFlushRef.current;
      if (t.draft !== t.saved) t.save(t.draft);
      const c = contentFlushRef.current;
      if (c.draft !== c.saved) c.save(c.draft);
    },
    [],
  );

  const clearLong = () => {
    if (longTimer.current != null) {
      window.clearTimeout(longTimer.current);
      longTimer.current = null;
    }
  };

  // Text/image generation runs inside the action, so until the mutation
  // settles and the refetch lands, the node's saved status is still "idle"
  // and the generate button would stay clickable — a double-tap would fire
  // two generations at once. The mutation's pending state locks it (and
  // shows 生成中) from the moment of the click.
  const generating = node.status === "generating" || genPending;

  // When did this generation start? The server records genStartedAt in
  // the node's settings (video tasks and interrupted-action recovery rely
  // on it); a just-clicked synchronous generation has no server timestamp
  // yet, so remember the moment `generating` flipped on locally.
  const localGenStart = useRef<number | null>(null);
  useEffect(() => {
    if (generating && localGenStart.current == null) {
      localGenStart.current = Date.now();
    }
    if (!generating) localGenStart.current = null;
  }, [generating]);
  const serverGenStart = Number(settings["genStartedAt"] ?? 0);
  const genStartedAt =
    serverGenStart > 0 ? serverGenStart : localGenStart.current;

  return (
    <div
      data-node-id={node.id}
      className="absolute"
      style={{
        left: node.x,
        top: node.y,
        width: node.w,
        zIndex: selected ? 1000 + node.z : node.z,
      }}
      onPointerDown={(e) => {
        onSelect();
        const target = e.target as HTMLElement;
        if (target.closest("button,textarea,input,select,a,video,[data-nodrag]")) {
          return;
        }
        downPos.current = { x: e.clientX, y: e.clientY };
        clearLong();
        longTimer.current = window.setTimeout(() => {
          onLongPress(e.clientX, e.clientY);
        }, 550);
        onDragStart(e);
      }}
      onPointerMove={(e) => {
        if (
          downPos.current &&
          Math.hypot(e.clientX - downPos.current.x, e.clientY - downPos.current.y) > 8
        ) {
          clearLong();
        }
      }}
      onPointerUp={clearLong}
      onPointerCancel={clearLong}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect();
        onLongPress(e.clientX, e.clientY);
      }}
    >
      {(settings["gridRef"] === "3" || settings["gridRef"] === "5") &&
      (node.kind === "image" || node.kind === "video") ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-20"
          style={{
            backgroundImage:
              settings["gridRef"] === "3"
                ? "linear-gradient(to right, transparent calc(33.333% - 1px), rgba(94,169,184,.85) 33.333%, transparent calc(33.333% + 1px)), linear-gradient(to right, transparent calc(66.666% - 1px), rgba(94,169,184,.85) 66.666%, transparent calc(66.666% + 1px)), linear-gradient(to bottom, transparent calc(33.333% - 1px), rgba(94,169,184,.85) 33.333%, transparent calc(33.333% + 1px)), linear-gradient(to bottom, transparent calc(66.666% - 1px), rgba(94,169,184,.85) 66.666%, transparent calc(66.666% + 1px))"
                : "repeating-linear-gradient(to right, transparent 0, transparent calc(20% - 1px), rgba(94,169,184,.7) 20%), repeating-linear-gradient(to bottom, transparent 0, transparent calc(20% - 1px), rgba(94,169,184,.7) 20%)",
          }}
        />
      ) : null}
      {/* 上传图片的顶部工具条（2026-11-24 使用者要求，样子对着他给
          的参考图：图片上方一条圆角条，功能直接点）：高清 / 宫格
          切图 / 更多。只在选中时出现；菜单是工具条内的绝对定位层，
          点别处换选别的节点时整条随节点取消选中一起收起。 */}
      {selected && isUploadedImage ? (
        <div
          className="absolute left-1/2 z-30 -translate-x-1/2"
          style={{ bottom: "calc(100% + 10px)" }}
        >
          <div className="flex items-center gap-0.5 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 shadow-xl">
            <button
              type="button"
              aria-label="高清：用当前选中的模型把这张图高清重绘到右侧一个新节点，原图不动"
              disabled={!!toolBusy}
              onClick={() => runImageTool("hd", { type: "hd" })}
              className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
            >
              {toolBusy === "hd" ? "高清生成中…" : "高清"}
            </button>
            <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
            <div className="relative">
              <button
                type="button"
                aria-label="宫格切图：把这张图切成宫格小图，每块建成一个节点排在右侧"
                aria-expanded={toolMenu === "grid"}
                disabled={!!toolBusy}
                onClick={() =>
                  setToolMenu(toolMenu === "grid" ? null : "grid")
                }
                className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
              >
                {toolBusy === "grid" ? "切图中…" : "宫格切图"} ▾
              </button>
              {toolMenu === "grid" ? (
                <div
                  role="menu"
                  aria-label="选择宫格切图的规格"
                  className="absolute left-1/2 top-full z-40 mt-2 -translate-x-1/2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-xl"
                >
                  {[2, 3, 4].map((n) => (
                    <button
                      key={n}
                      type="button"
                      role="menuitem"
                      aria-label={`切成 ${n} 乘 ${n} 宫格，共 ${n * n} 块`}
                      onClick={() =>
                        runImageTool("grid", { type: "grid", rows: n, cols: n })
                      }
                      className="block w-full rounded px-3 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                    >
                      {n}×{n}（{n * n} 块）
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
            <div className="relative">
              <button
                type="button"
                aria-label="更多图片工具：选择模型、提示词反推、扩图、抠图、重绘、替换图片、删除节点"
                aria-expanded={toolMenu === "more"}
                disabled={!!toolBusy}
                onClick={() =>
                  setToolMenu(toolMenu === "more" ? null : "more")
                }
                className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
              >
                更多 ▾
              </button>
              {toolMenu === "more" ? (
                <div
                  role="menu"
                  aria-label="更多图片工具菜单"
                  className="absolute right-0 top-full z-40 mt-2 w-60 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-xl"
                >
                  <p className="px-2 pb-1 pt-1 text-[11px] leading-4 text-[var(--dim)]">
                    模型（高清 / 扩图 / 抠图 / 重绘用它生成）
                  </p>
                  {modelOptionsFor("image")
                    .filter((m) => m !== "外部模型")
                    .map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="menuitemradio"
                        aria-checked={nodeModelSelectValue === m}
                        aria-label={`生成模型选 ${m}`}
                        onClick={() => pickToolModel(m)}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                      >
                        <span className="w-4 shrink-0 text-center">
                          {nodeModelSelectValue === m ? "✓" : ""}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{m}</span>
                      </button>
                    ))}
                  {nodeExtOptions.length > 0 ? (
                    nodeExtOptions.map((name) => (
                      <button
                        key={name}
                        type="button"
                        role="menuitemradio"
                        aria-checked={
                          nodeModelSelectValue === `external:${name}`
                        }
                        aria-label={`生成模型选 ${name}（外部模型通道）`}
                        onClick={() => pickToolModel(`external:${name}`)}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                      >
                        <span className="w-4 shrink-0 text-center">
                          {nodeModelSelectValue === `external:${name}`
                            ? "✓"
                            : ""}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{name}</span>
                      </button>
                    ))
                  ) : (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={nodeModelSelectValue === "外部模型"}
                      aria-label="生成模型选外部模型（未配置，去首页外部模型里填）"
                      onClick={() => pickToolModel("外部模型")}
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                    >
                      <span className="w-4 shrink-0 text-center">
                        {nodeModelSelectValue === "外部模型" ? "✓" : ""}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {extOptionLabel("")}
                      </span>
                    </button>
                  )}
                  <div className="mx-1 my-1.5 h-px bg-[var(--border)]" />
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="提示词反推：看这张图写出一段生成提示词，落成右侧的文本节点"
                    onClick={() => runImageTool("reverse", { type: "reverse" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    {toolBusy === "reverse" ? "反推中…" : "提示词反推"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="扩图：把画面向四周延展扩展，生成到右侧一个新节点"
                    onClick={() => runImageTool("expand", { type: "expand" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    扩图
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="抠图：把主体抠出来去掉背景，生成到右侧一个新节点"
                    onClick={() => runImageTool("cutout", { type: "cutout" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    抠图
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="重绘：在右侧新建一个连好原图的节点，写清怎么重绘再生成"
                    onClick={() => runImageTool("redraw", { type: "redraw" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    重绘
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="局部涂抹重绘：涂抹选区后描述要改成什么，生成到右侧新节点"
                    onClick={() => runImageTool("inpaint", { type: "inpaint" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    局部涂抹重绘
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="坏手坏脸一键修复：修复畸形手指与崩坏面部，生成到右侧新节点与原图对比"
                    onClick={() => runImageTool("fixhands", { type: "fixhands" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    坏手坏脸修复
                  </button>
                  <div className="mx-1 my-1.5 h-px bg-[var(--border)]" />
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="替换图片：上传一张新图片换掉当前这张"
                    onClick={() => {
                      setToolMenu(null);
                      toolFileRef.current?.click();
                    }}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    替换图片
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={
                      toolConfirmDelete
                        ? "确认删除这个图片节点"
                        : "删除这个图片节点"
                    }
                    onClick={() => {
                      if (toolConfirmDelete) {
                        setToolMenu(null);
                        setToolConfirmDelete(false);
                        onDelete();
                      } else {
                        setToolConfirmDelete(true);
                      }
                    }}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--dim)] transition-colors hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
                  >
                    {toolConfirmDelete ? "确认删除这个节点？" : "删除节点"}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
          <input
            ref={toolFileRef}
            type="file"
            accept="image/*"
            className="hidden"
            aria-label="选择要替换的图片文件"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUpload(f);
              e.target.value = "";
            }}
          />
        </div>
      ) : null}
      {/* 上传视频的顶部工具条（2026-11-24 使用者要求，样子与上传图
          片那条一致：视频上方一条圆角条）：高清 / 去字幕 / 更多。
          只在选中时出现；「更多」菜单里选模型、提示词反推、片段
          截取（填起止秒数）、画面裁剪（选目标画幅，中央取景）。 */}
      {selected && isUploadedVideo ? (
        <div
          className="absolute left-1/2 z-30 -translate-x-1/2"
          style={{ bottom: "calc(100% + 10px)" }}
        >
          <div className="flex items-center gap-0.5 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 shadow-xl">
            <button
              type="button"
              aria-label="高清：用当前选中的模型把这段视频高清重绘到右侧一个新节点，原视频不动"
              disabled={!!toolBusy}
              onClick={() => runVideoTool("hd", { type: "hd" })}
              className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
            >
              {toolBusy === "hd" ? "高清生成中…" : "高清"}
            </button>
            <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
            <button
              type="button"
              aria-label="去字幕：用当前选中的模型把这段视频去掉字幕和文字重绘到右侧一个新节点，原视频不动"
              disabled={!!toolBusy}
              onClick={() => runVideoTool("desub", { type: "desub" })}
              className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
            >
              {toolBusy === "desub" ? "去字幕生成中…" : "去字幕"}
            </button>
            <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
            <div className="relative">
              <button
                type="button"
                aria-label="更多视频工具：选择模型、提示词反推、片段截取、画面裁剪、替换视频、删除节点"
                aria-expanded={videoMenu === "more"}
                disabled={!!toolBusy}
                onClick={() => {
                  setVideoConfirmDelete(false);
                  setVideoMenu(videoMenu === "more" ? null : "more");
                }}
                className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
              >
                更多 ▾
              </button>
              {videoMenu === "more" ? (
                <div
                  role="menu"
                  aria-label="更多视频工具菜单"
                  className="absolute right-0 top-full z-40 mt-2 w-64 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-xl"
                >
                  <p className="px-2 pb-1 pt-1 text-[11px] leading-4 text-[var(--dim)]">
                    模型（高清 / 去字幕用它生成）
                  </p>
                  {modelOptionsFor("video")
                    .filter((m) => m !== "外部模型")
                    .map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="menuitemradio"
                        aria-checked={nodeModelSelectValue === m}
                        aria-label={`生成模型选 ${m}`}
                        onClick={() => pickToolModel(m)}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                      >
                        <span className="w-4 shrink-0 text-center">
                          {nodeModelSelectValue === m ? "✓" : ""}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{m}</span>
                      </button>
                    ))}
                  {nodeExtOptions.length > 0 ? (
                    nodeExtOptions.map((name) => (
                      <button
                        key={name}
                        type="button"
                        role="menuitemradio"
                        aria-checked={
                          nodeModelSelectValue === `external:${name}`
                        }
                        aria-label={`生成模型选 ${name}（外部模型通道）`}
                        onClick={() => pickToolModel(`external:${name}`)}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                      >
                        <span className="w-4 shrink-0 text-center">
                          {nodeModelSelectValue === `external:${name}`
                            ? "✓"
                            : ""}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{name}</span>
                      </button>
                    ))
                  ) : (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={nodeModelSelectValue === "外部模型"}
                      aria-label="生成模型选外部模型（未配置，去首页外部模型里填）"
                      onClick={() => pickToolModel("外部模型")}
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                    >
                      <span className="w-4 shrink-0 text-center">
                        {nodeModelSelectValue === "外部模型" ? "✓" : ""}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {extOptionLabel("")}
                      </span>
                    </button>
                  )}
                  <div className="mx-1 my-1.5 h-px bg-[var(--border)]" />
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="提示词反推：抽取这段视频的一帧画面写出生成提示词，落成右侧的文本节点"
                    onClick={() => runVideoTool("reverse", { type: "reverse" })}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    {toolBusy === "reverse" ? "反推中…" : "提示词反推"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={videoSection === "trim"}
                    aria-label="片段截取：按起止秒数截取一段，落成右侧的新视频节点"
                    onClick={() => {
                      const next = videoSection === "trim" ? null : "trim";
                      setVideoSection(next);
                      if (next === "trim") probeVideoDuration();
                    }}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    片段截取 {videoSection === "trim" ? "▴" : "▾"}
                  </button>
                  {videoSection === "trim" ? (
                    <div className="px-2 pb-2 pt-1">
                      <p className="text-[11px] leading-4 text-[var(--dim)]">
                        {videoDuration != null
                          ? `视频共 ${videoDuration.toFixed(1)} 秒，填要保留的起止秒数`
                          : "填要保留的起止秒数（秒）"}
                      </p>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          {...FIELDS.jjProcessVideo.startSec}
                          step={0.1}
                          value={trimStart}
                          onChange={(e) => setTrimStart(e.target.value)}
                          aria-label="截取开始时间（秒）"
                          className="w-full min-w-0 rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-[13px] text-[var(--text)] outline-none focus:border-[var(--text)]"
                        />
                        <span className="text-[var(--dim)]">–</span>
                        <input
                          {...FIELDS.jjProcessVideo.endSec}
                          step={0.1}
                          value={trimEnd}
                          onChange={(e) => setTrimEnd(e.target.value)}
                          aria-label="截取结束时间（秒）"
                          className="w-full min-w-0 rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-[13px] text-[var(--text)] outline-none focus:border-[var(--text)]"
                        />
                        <span className="shrink-0 text-[12px] text-[var(--dim)]">
                          秒
                        </span>
                      </div>
                      {!trimValid && trimEnd !== "" ? (
                        <p className="mt-1 text-[11px] leading-4 text-[var(--accent-2)]">
                          结束时间要大于开始时间、且不超过视频时长
                        </p>
                      ) : null}
                      <button
                        type="button"
                        aria-label="确认截取：按上面的起止秒数截取并落成右侧新节点"
                        disabled={!trimValid}
                        onClick={() =>
                          runVideoTool("trim", {
                            type: "trim",
                            startSec: trimStartNum,
                            endSec: trimEndNum,
                          })
                        }
                        className="mt-2 w-full rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-[13px] font-medium text-[var(--accent-text)] disabled:opacity-40"
                      >
                        {toolBusy === "trim" ? "截取中…" : "截取到右侧新节点"}
                      </button>
                    </div>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={videoSection === "crop"}
                    aria-label="画面裁剪：把画面裁成选定的画幅（中央取景），落成右侧的新视频节点"
                    onClick={() =>
                      setVideoSection(videoSection === "crop" ? null : "crop")
                    }
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    画面裁剪 {videoSection === "crop" ? "▴" : "▾"}
                  </button>
                  {videoSection === "crop" ? (
                    <div
                      role="menu"
                      aria-label="选择裁剪的目标画幅"
                      className="px-1 pb-1"
                    >
                      {(
                        [
                          [16, 9],
                          [9, 16],
                          [1, 1],
                          [4, 3],
                          [3, 4],
                        ] as const
                      ).map(([rw, rh]) => (
                        <button
                          key={`${rw}:${rh}`}
                          type="button"
                          role="menuitem"
                          aria-label={`裁剪为 ${rw} 比 ${rh} 画幅，落成右侧新节点`}
                          onClick={() =>
                            runVideoTool("crop", {
                              type: "crop",
                              ratioW: rw,
                              ratioH: rh,
                              label: `${rw}:${rh}`,
                            })
                          }
                          className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                        >
                          {toolBusy === "crop" ? "裁剪中…" : `裁成 ${rw}:${rh}`}
                        </button>
                      ))}
                      <p className="px-2 pb-1 pt-0.5 text-[11px] leading-4 text-[var(--dim)]">
                        取画面中央区域裁切，两边 / 上下多出的部分会被切掉
                      </p>
                    </div>
                  ) : null}
                  <div className="mx-1 my-1.5 h-px bg-[var(--border)]" />
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="替换视频：上传一段新视频换掉当前这段"
                    onClick={() => {
                      setVideoMenu(null);
                      videoFileRef.current?.click();
                    }}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                  >
                    替换视频
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={
                      videoConfirmDelete
                        ? "确认删除这个视频节点"
                        : "删除这个视频节点"
                    }
                    onClick={() => {
                      if (videoConfirmDelete) {
                        setVideoMenu(null);
                        setVideoConfirmDelete(false);
                        onDelete();
                      } else {
                        setVideoConfirmDelete(true);
                      }
                    }}
                    className="block w-full rounded px-2 py-1.5 text-left text-[13px] text-[var(--dim)] transition-colors hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
                  >
                    {videoConfirmDelete ? "确认删除这个节点？" : "删除节点"}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
          <input
            ref={videoFileRef}
            type="file"
            accept="video/*"
            className="hidden"
            aria-label="选择要替换的视频文件"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUpload(f);
              e.target.value = "";
            }}
          />
        </div>
      ) : null}
      <div
        className={`overflow-hidden rounded-[var(--radius)] bg-[var(--surface)] ${
          selected
            ? "border-2 border-[var(--text)]"
            : "border border-[var(--border)]"
        }`}
      >
        {/* title bar: drag handle */}
        <div
          className="flex h-8 cursor-grab items-center gap-2 border-b border-[var(--border)] px-3 active:cursor-grabbing"
          style={node.color ? { background: `${node.color}2e` } : undefined}
        >
          <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[11px] leading-4 text-[var(--dim)]">
            {KIND_LABEL[node.kind]}
          </span>
          {node.color ? (
            <span
              aria-hidden="true"
              className="size-2.5 shrink-0 rounded-full"
              style={{ background: node.color }}
            />
          ) : null}
          {node.locked ? (
            <span aria-label="位置已锁定" title="位置已锁定（工具条或按 L 解锁）" className="shrink-0 text-[11px]">
              🔒
            </span>
          ) : null}
          {titleEditing ? (
            <input
              aria-label="节点名称（编辑中，Enter 或点别处保存，Esc 取消）"
              value={titleDraft}
              autoFocus
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  setTitleDraft(node.title);
                  setTitleEditing(false);
                }
              }}
              onBlur={() => {
                setTitleEditing(false);
                if (titleDraft !== node.title) onSaveTitle(titleDraft);
              }}
              placeholder="给节点起个名字（@ 引用时用它）"
              className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 text-[13px] font-medium text-[var(--text)] outline-none focus:border-[var(--text)]"
            />
          ) : (
            <span
              role="button"
              tabIndex={0}
              data-nodrag
              aria-label={`节点名称：${node.title.trim() || "未命名"}（双击改名）`}
              title="双击改名"
              className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text)]"
              onDoubleClick={() => setTitleEditing(true)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setTitleEditing(true);
              }}
            >
              {node.title.trim() || `${KIND_LABEL[node.kind]}节点`}
            </span>
          )}
          {generating ? (
            <span className="text-[11px] text-[var(--dim)]">
              生成中…
              <GenElapsed startedAt={genStartedAt} className="ml-1" />
            </span>
          ) : node.status === "error" ? (
            <span className="text-[11px] text-[var(--text)]">生成失败</span>
          ) : null}
        </div>

        {/* 折叠节点只显标题+一行摘要（画布专业版） */}
        {node.collapsed ? (
          <p className="truncate px-3 py-2 text-xs text-[var(--dim)]">
            已折叠 · {collapseSummary(node.prompt.trim() || node.content, 60) || KIND_LABEL[node.kind]}
          </p>
        ) : null}
        {/* media area */}
        <div
          className="relative w-full overflow-hidden bg-[var(--surface-alt)]"
          style={{ height: node.collapsed ? 0 : node.h, display: node.collapsed ? "none" : undefined }}
          onDoubleClick={(e) => {
            /* 双击图片/视频/音频打开预览（审核看大图）；双击文本
               原地编辑正文。不与拖拽冲突：拖拽走 pointer 位移。 */
            if (node.kind === "image" || node.kind === "video" || node.kind === "audio") {
              if (node.mediaUrl) {
                e.stopPropagation();
                onExpandMedia();
              }
            } else if (node.kind === "text" || node.kind === "search") {
              e.stopPropagation();
              onSelect();
              window.setTimeout(() => {
                const el = document.querySelector<HTMLTextAreaElement>(
                  `[data-node-id="${node.id}"] textarea[aria-label="文本正文"], [data-node-id="${node.id}"] textarea[aria-label="搜索结果正文"]`,
                );
                el?.focus();
                el?.select();
              }, 60);
            }
          }}
        >
          {/* 图片生成进度百分比 (owner 2026-11-18): image nodes only,
              while generating — same pill as the main canvas. */}
          {node.kind === "image" && generating && (
            <GenImagePct startedAt={genStartedAt} />
          )}
          {node.kind === "stage3d" && node.deskVideoUrl ? (
            /* 主体导演台 (owner 2026-11-18): the desk exported a video
               onto its own node — the face IS that video, with the
               desk entry kept as a button under it. */
            <div className="relative size-full bg-black">
              <MediaVideo
                url={node.deskVideoUrl}
                controls
                controlsList="nofullscreen"
                playsInline
                preload="metadata"
                data-nodrag
                className="size-full object-contain"
                aria-label="导演台导出的预演视频（存在这个节点上）"
              />
              <JjVideoFsButton
                src={node.deskVideoUrl}
                label="导演台导出的预演视频：全屏播放"
              />
              <button
                type="button"
                aria-label="打开导演台：进入完整 3D 导演台（舞台、人物、机位、灯光、环境与时间轴）"
                onClick={onExpandMedia}
                className="absolute bottom-2 left-2 rounded-full border border-[var(--border)] bg-[var(--surface)]/90 px-3 py-1.5 text-xs text-[var(--text)] shadow"
              >
                打开导演台
              </button>
            </div>
          ) : node.kind === "stage3d" && node.deskShotUrls.length > 0 ? (
            /* Screenshots exported onto the node, no video yet: the
               face shows the latest screenshot. */
            <div className="relative size-full bg-black">
              <MediaImg
                url={node.deskShotUrls[node.deskShotUrls.length - 1] as string}
                alt="导演台截图（存在这个节点上）"
                draggable={false}
                className="size-full object-cover"
              />
              <button
                type="button"
                aria-label="放大查看导演台截图：全屏看这张截图"
                title="全屏看"
                data-nodrag
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  const url = node.deskShotUrls[node.deskShotUrls.length - 1];
                  if (url)
                    setDeskShotZoom({ url, index: node.deskShotUrls.length - 1 });
                }}
                className="absolute right-2 top-2 z-20 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-sm leading-none text-white shadow"
              >
                ⤢
              </button>
              {deskShotZoomLayer}
              <button
                type="button"
                aria-label="打开导演台：进入完整 3D 导演台（舞台、人物、机位、灯光、环境与时间轴）"
                onClick={onExpandMedia}
                className="absolute bottom-2 left-2 rounded-full border border-[var(--border)] bg-[var(--surface)]/90 px-3 py-1.5 text-xs text-[var(--text)] shadow"
              >
                打开导演台
              </button>
            </div>
          ) : node.kind === "stage3d" ? (
            /* The desk node's face (owner 2026-11-18, same as the
               main canvas's desk nodes): an entry face — the FULL
               director's desk opens from the button, full-screen. */
            <div className="relative flex size-full flex-col items-center justify-center gap-2 bg-black px-4 text-center">
              <p className="text-sm text-white/85">
                在 3D 空间中设计角色、机位与镜头
              </p>
              <p className="max-w-full truncate text-xs text-white/55">
                {deskSummary}
              </p>
              <button
                type="button"
                aria-label="打开导演台：进入完整 3D 导演台（舞台、人物、机位、灯光、环境与时间轴）"
                onClick={onExpandMedia}
                className="mt-1 rounded-full border border-[var(--border)] bg-[var(--surface)]/90 px-4 py-1.5 text-xs text-[var(--text)] shadow"
              >
                打开导演台
              </button>
            </div>
          ) : node.kind === "image" ? (
            node.mediaUrl ? (
              <MediaImg
                url={node.mediaUrl}
                alt={node.title || "图片节点内容"}
                draggable={false}
                className="size-full object-cover"
              />
            ) : (
              <div className="grid size-full place-items-center px-4 text-center">
                <div>
                  <p className="text-sm text-[var(--dim)]">
                    还没有图片，写提示词点 ↑ 生成，或上传一张作主体
                  </p>
                  <input
                    ref={mediaFileRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    aria-label="选择要上传的图片"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onUpload(f);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    aria-label="上传图片到这个节点"
                    disabled={uploading}
                    onClick={() => mediaFileRef.current?.click()}
                    className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] disabled:opacity-40"
                  >
                    {uploading ? "上传中…" : "上传图片"}
                  </button>
                </div>
              </div>
            )
          ) : node.kind === "audio" ? (
            node.mediaUrl ? (
              <div className="grid size-full place-items-center px-4">
                <div className="w-full">
                  <MediaAudio
                    url={node.mediaUrl}
                    controls
                    preload="metadata"
                    data-nodrag
                    className="w-full"
                  />
                  <p className="mt-2 text-center text-xs text-[var(--dim)]">
                    连线或 @ 给其他节点当参考（以文字说明传入生成）
                  </p>
                </div>
              </div>
            ) : (
              <div className="grid size-full place-items-center px-4 text-center">
                <div>
                  <p className="text-sm text-[var(--dim)]">
                    还没有音频，在下面写要念的文本点生成配音，或上传一段
                  </p>
                  <input
                    ref={mediaFileRef}
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    aria-label="选择要上传的音频"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onUpload(f);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    aria-label="上传音频到这个节点"
                    disabled={uploading}
                    onClick={() => mediaFileRef.current?.click()}
                    className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] disabled:opacity-40"
                  >
                    {uploading ? "上传中…" : "上传音频"}
                  </button>
                </div>
              </div>
            )
          ) : node.kind === "video" ? (
            node.mediaUrl ? (
              <>
                <MediaVideo
                  url={node.mediaUrl}
                  controls
                  controlsList="nofullscreen"
                  /* Fullscreen is the canvas's own ⤢ button pinned
                     to the video's top-right corner (JjVideoFsButton,
                     below): the bar's own fullscreen button is
                     removed (controlsList above) — it was locked in
                     the app's frame and cannot be unlocked. */
                  playsInline
                  preload="metadata"
                  data-nodrag
                  className="size-full object-contain"
                />
                <JjVideoFsButton
                  src={node.mediaUrl}
                  label={`${nodeMentionName(node)}：全屏播放`}
                />
              </>
            ) : (
              <div className="grid size-full place-items-center px-4 text-center">
                <div>
                  {node.status === "error" && node.statusNote ? (
                    <p className="text-sm leading-6 text-[var(--text)]">
                      {node.statusNote}
                    </p>
                  ) : (
                    <p className="text-sm text-[var(--dim)]">
                      还没有视频，写提示词点 ↑ 生成，或上传一段
                    </p>
                  )}
                  <input
                    ref={mediaFileRef}
                    type="file"
                    accept="video/*"
                    className="hidden"
                    aria-label="选择要上传的视频"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onUpload(f);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    aria-label="上传视频到这个节点"
                    disabled={uploading}
                    onClick={() => mediaFileRef.current?.click()}
                    className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] disabled:opacity-40"
                  >
                    {uploading ? "上传中…" : "上传视频"}
                  </button>
                </div>
              </div>
            )
          ) : node.content.trim() ? (
            <div className="size-full overflow-y-auto whitespace-pre-wrap px-3 py-2 text-sm leading-6 text-[var(--text)]">
              {node.content}
            </div>
          ) : (
            <div className="grid size-full place-items-center px-4 text-center text-sm text-[var(--dim)]">
              {node.kind === "search"
                ? "还没有结果，写查询词点 ↑ 联网搜索（或切抓正文填网址）"
                : "还没有内容，写下创作要求点 ↑ 生成"}
            </div>
          )}
          {generating ? (
            <div className="absolute inset-0 grid place-items-center bg-[var(--surface)]/70">
              <span className="animate-pulse text-sm text-[var(--text)]">
                生成中…
                <GenElapsed
                  startedAt={genStartedAt}
                  className="mt-1 block text-center text-xs text-[var(--dim)]"
                />
              </span>
            </div>
          ) : null}
          {hasContent ? (
            <div className="absolute right-2 top-2 z-10 flex gap-1.5">
              <button
                type="button"
                aria-label={`下载${KIND_LABEL[node.kind]}内容`}
                title="下载到本地"
                disabled={downloading}
                onClick={() => void handleDownload()}
                className="rounded-full border border-[var(--border)] bg-[var(--surface)]/90 px-2.5 py-1 text-xs text-[var(--text)] shadow disabled:opacity-40"
              >
                {downloading ? "下载中…" : "↓ 下载"}
              </button>
              {node.kind !== "video" ? (
                <button
                  type="button"
                  aria-label={`放大查看${KIND_LABEL[node.kind]}`}
                  title="放大查看"
                  onClick={onExpandMedia}
                  className="flex h-7 w-7 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)]/90 text-sm leading-none text-[var(--text)] shadow"
                >
                  ⤢
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* editor panel, only when selected. Uploaded images and
            uploaded videos never get it (owner 2026-11-24): their
            node shows the media only, with the tool strip above it
            instead — the panel's jobs live there （模型 in 更多，
            删除/替换 in 更多）. */}
        {selected && !node.collapsed && !isUploadedImage && !isUploadedVideo ? (
          <div className="border-t border-[var(--border)] p-3">
            <div className="mb-2 flex items-center gap-2">
              <input
                aria-label="节点标题"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => {
                  if (titleDraft !== node.title) onSaveTitle(titleDraft);
                }}
                placeholder="给节点起个名字（@ 引用时用它）"
                className="min-w-0 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--text)]"
              />
              <button
                type="button"
                aria-label="确认改名"
                disabled={titleDraft === node.title}
                onClick={() => onSaveTitle(titleDraft)}
                className="shrink-0 rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--accent-text)] disabled:opacity-40"
              >
                确认
              </button>
            </div>
            {node.kind === "stage3d" ? (
              /* A desk node has no prompt / model / generate — its
                 panel just opens the full desk (everything is edited
                 in there) or deletes the node. */
              <div>
                <p className="text-xs leading-5 text-[var(--dim)]">
                  完整 3D
                  导演台：舞台、人物、道具、机位、灯光、环境与时间轴都在导演台里摆，改动自动保存，每个导演台节点有自己独立的一套场景。连线或
                  @ 这个节点，生成时会把摆好的站位、机位与镜头以文字说明传给生成。
                </p>
                <div className="mt-2 flex gap-1.5">
                  <button
                    type="button"
                    aria-label="打开导演台：进入完整 3D 导演台（舞台、人物、机位、灯光、环境与时间轴）"
                    onClick={onExpandMedia}
                    className="rounded-[var(--radius)] bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-text)]"
                  >
                    打开导演台
                  </button>
                  <button
                    type="button"
                    aria-label="删除这个导演台节点"
                    onClick={onDelete}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--text)]"
                  >
                    删除节点
                  </button>
                </div>
                {(node.deskVideoUrl || node.deskShotUrls.length > 0) && (
                  <div className="mt-3 border-t border-[var(--border)] pt-2">
                    <p className="text-[11px] leading-4 text-[var(--dim)]">
                      导演台导出（就存在这个节点上：视频最多 1 个、截图最多 3 张；删掉不影响导演台，随时能再进导演台重新导出）
                    </p>
                    {node.deskVideoUrl && (
                      <div className="mt-1.5">
                        {/* 全屏看（与主画布同一条规矩，作者 2026-11-18
                            报障导出视频不能放大看）：原生全屏钮已被
                            controlsList 摘掉，补画布自己的
                            JjVideoFsButton，手机上点一下也能放大。 */}
                        <div className="relative">
                          <MediaVideo
                            url={node.deskVideoUrl}
                            controls
                            controlsList="nofullscreen"
                            playsInline
                            preload="metadata"
                            data-nodrag
                            className="h-32 w-full rounded-lg bg-black object-contain"
                            aria-label="导演台导出的预演视频（存在这个节点上）"
                          />
                          <JjVideoFsButton
                            src={node.deskVideoUrl}
                            label="导演台导出的预演视频：全屏播放"
                          />
                        </div>
                        <button
                          type="button"
                          aria-label="删除这个导演台节点上的导出视频"
                          onClick={() => onDeleteDeskExport?.("video")}
                          className="mt-1 rounded-full border border-[var(--border)] px-2.5 py-1 text-[11px] text-[var(--dim)] transition-colors hover:text-[var(--text)]"
                        >
                          删除视频
                        </button>
                      </div>
                    )}
                    {node.deskShotUrls.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-2">
                        {node.deskShotUrls.map((u, i) => (
                          <div key={u} className="relative">
                            {/* 点一下放大看（作者 2026-11-18：截图也要
                                能放大/全屏看）：缩略图本身是按钮。 */}
                            <button
                              type="button"
                              aria-label={`放大查看导演台截图 ${i + 1}`}
                              title="点一下放大看"
                              onClick={() => setDeskShotZoom({ url: u, index: i })}
                              className="block cursor-zoom-in"
                            >
                              <MediaImg
                                url={u}
                                alt={`导演台截图 ${i + 1}（存在这个节点上）`}
                                className="h-16 w-24 rounded-md object-cover"
                                draggable={false}
                              />
                            </button>
                            <button
                              type="button"
                              aria-label={`删除导演台截图 ${i + 1}`}
                              onClick={() => onDeleteDeskExport?.("screenshot", i)}
                              className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-[11px] text-white transition-colors hover:bg-black/85"
                            >
                              ✕
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    {deskShotZoomLayer}
                  </div>
                )}
              </div>
            ) : (
              <>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs text-[var(--dim)]">
                {node.kind === "search"
                  ? (settings["searchMode"] ?? "search") === "fetch"
                    ? "网址（一行一个）"
                    : "查询词"
                  : "提示词"}
              </span>
              <button
                type="button"
                aria-label="放大编辑提示词"
                onClick={onExpandPrompt}
                className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text)]"
              >
                ⤢ 放大编辑
              </button>
            </div>
            <PromptBox
              node={node}
              others={others}
              allOthers={allOthers}
              onSave={onSavePrompt}
              onMention={onMention}
              onDisconnect={onDisconnectNode}
              onOpenNode={onOpenNode}
            />
            {node.kind === "search" ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <div
                  className="flex overflow-hidden rounded-[var(--radius)] border border-[var(--border)]"
                  role="group"
                  aria-label="搜索节点模式"
                >
                  {(
                    [
                      ["search", "联网搜索"],
                      ["fetch", "抓正文"],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-label={`搜索节点切到${label}模式`}
                      aria-pressed={
                        (settings["searchMode"] ?? "search") === mode
                      }
                      onClick={() =>
                        onSaveSettings({ ...settings, searchMode: mode })
                      }
                      className={`px-3 py-1.5 text-xs font-medium ${
                        (settings["searchMode"] ?? "search") === mode
                          ? "bg-[var(--accent)] text-[var(--accent-text)]"
                          : "bg-[var(--surface)] text-[var(--text)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {(settings["searchMode"] ?? "search") === "search" ? (
                  <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                    结果条数
                    <select
                      aria-label="搜索结果条数"
                      value={settings["maxResults"] ?? "8"}
                      onChange={(e) =>
                        onSaveSettings({
                          ...settings,
                          maxResults: e.target.value,
                        })
                      }
                      className="rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-xs text-[var(--text)]"
                    >
                      {[5, 8, 10, 15, 20].map((n) => (
                        <option key={n} value={String(n)}>
                          {n} 条
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <span className="text-xs leading-5 text-[var(--dim)]">
                  {(settings["searchMode"] ?? "search") === "fetch"
                    ? "提示词框填网址（一行一个，最多 5 个），点 ↑ 抓 Markdown 正文落进下方正文"
                    : "提示词框写查询词，点 ↑ 真联网搜索，结果（标题/链接/摘要/时间）落进下方正文"}
                  ；连到文本/脚本节点即可作参考。Key
                  在首页「外部模型」搜索通道填，没填走免 Key 限速档。
                </span>
              </div>
            ) : null}
            {node.kind === "text" || node.kind === "search" ? (
              <textarea
                aria-label={node.kind === "search" ? "搜索结果正文" : "文本正文"}
                value={contentDraft}
                rows={3}
                placeholder="正文（生成后会出现在这里，也可以直接编辑）"
                onChange={(e) => setContentDraft(e.target.value)}
                onBlur={() => {
                  if (contentDraft !== node.content) onSaveContent(contentDraft);
                }}
                className="mt-2 w-full resize-none rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm leading-5 text-[var(--text)] outline-none focus:border-[var(--text)]"
              />
            ) : null}

            <div className="mt-2 flex flex-wrap items-center gap-2">
              {node.kind === "image" ||
              node.kind === "video" ||
              node.kind === "audio" ? (
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  模型
                  <select
                    aria-label="选择模型"
                    value={nodeModelSelectValue}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === "外部模型") {
                        onSaveSettings({
                          ...settings,
                          model: "外部模型",
                          extModel: "",
                        });
                      } else if (v.startsWith("external:")) {
                        onSaveSettings({
                          ...settings,
                          model: "外部模型",
                          extModel: v.slice("external:".length),
                        });
                      } else {
                        onSaveSettings({ ...settings, model: v });
                      }
                    }}
                    className="rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-xs text-[var(--text)]"
                  >
                    {modelOptionsFor(node.kind)
                      .filter((m) => m !== "外部模型")
                      .map((m) => (
                        <option key={m} value={m}>
                          {m}（内置 · 免费额度）
                        </option>
                      ))}
                    {nodeExtOptions.length > 0 ? (
                      nodeExtOptions.map((name) => (
                        <option key={name} value={`external:${name}`}>
                          {name}（外部 ·{" "}
                          {/cogvideox-flash|cogview-3-flash|glm-.*-flash|Kolors|:free/i.test(
                            name,
                          )
                            ? "免费档"
                            : "按接口计费"}
                          ）
                        </option>
                      ))
                    ) : (
                      <option value="外部模型">{extOptionLabel("")}</option>
                    )}
                  </select>
                </label>
              ) : (
                <span className="text-xs text-[var(--dim)]">
                  {MODEL_LABEL[node.kind]}
                </span>
              )}
              {node.kind === "audio" ? (
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  音色
                  <input
                    aria-label="音色 voice_id（可不填）"
                    value={voiceDraft}
                    placeholder="voice_id，可不填"
                    onChange={(e) => setVoiceDraft(e.target.value)}
                    onBlur={() => {
                      if (voiceDraft !== (settings["voice"] ?? "")) {
                        onSaveSettings({
                          ...settings,
                          voice: voiceDraft.trim(),
                        });
                      }
                    }}
                    className="w-36 rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-xs text-[var(--text)] outline-none"
                  />
                </label>
              ) : null}
              {node.kind === "image" ? (
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  风格
                  <select
                    aria-label="生图风格"
                    value={styleByName(settings["styleName"] ?? "")?.name ?? ""}
                    onChange={(e) =>
                      onSaveSettings({ ...settings, styleName: e.target.value })
                    }
                    className="max-w-36 rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-xs text-[var(--text)]"
                  >
                    <option value="">不指定（按提示词）</option>
                    {STYLE_LIBRARY.map((st) => (
                      <option key={st.name} value={st.name}>
                        {st.name}{st.category === "2D" ? "（2D）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {node.kind === "image" && styleByName(settings["styleName"] ?? "") ? (
                <span className="text-xs leading-5 text-[var(--dim)]">
                  生成时注入「{styleByName(settings["styleName"] ?? "")?.name}」锚点句与负面词
                </span>
              ) : null}
              {node.kind === "image" || node.kind === "video" ? (
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  画幅
                  <select
                    aria-label="画幅"
                    value={settings["aspect"] ?? "16:9"}
                    onChange={(e) =>
                      onSaveSettings({ ...settings, aspect: e.target.value })
                    }
                    className="rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-xs text-[var(--text)]"
                  >
                    <option value="16:9">16:9</option>
                    <option value="9:16">9:16</option>
                    <option value="1:1">1:1</option>
                    {node.kind === "image" ? (
                      <option value="4:3">4:3</option>
                    ) : null}
                  </select>
                </label>
              ) : null}
              {node.kind === "video" ? (
                <span className="flex items-center gap-1.5 text-xs text-[var(--dim)]">
                  时长
                  <input
                    type="range"
                    min={1}
                    max={10}
                    step={1}
                    value={durDraft}
                    aria-label="视频时长滑杆（1 到 10 秒）"
                    className="w-20 accent-[var(--accent)]"
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      setDurDraft(n);
                      onSaveSettings({
                        ...settings,
                        duration: `${n}s`,
                      });
                    }}
                  />
                  <input
                    type="number"
                    min={1}
                    max={10}
                    step={1}
                    value={durDraft}
                    aria-label="视频时长数字（秒，1 到 10）"
                    className="w-12 rounded border border-[var(--border)] bg-[var(--surface)] px-1 py-1 text-center text-xs text-[var(--text)] outline-none"
                    onChange={(e) => {
                      const n = Math.min(
                        10,
                        Math.max(
                          1,
                          Math.floor(Number(e.target.value) || 5),
                        ),
                      );
                      setDurDraft(n);
                      onSaveSettings({ ...settings, duration: `${n}s` });
                    }}
                  />
                  秒
                </span>
              ) : null}
              {node.kind !== "text" && node.kind !== "search" ? (
                <>
                  <input
                    ref={fileRef}
                    type="file"
                    accept={
                      node.kind === "image"
                        ? "image/*"
                        : node.kind === "audio"
                          ? "audio/*"
                          : "video/*"
                    }
                    className="hidden"
                    aria-label="上传文件"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onUpload(f);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    aria-label="上传文件到节点"
                    disabled={uploading}
                    onClick={() => fileRef.current?.click()}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
                  >
                    {uploading ? "上传中…" : "上传"}
                  </button>
                </>
              ) : null}
              <span className="flex-1" />
              {confirmDelete ? (
                <>
                  <button
                    type="button"
                    aria-label="确认删除节点"
                    onClick={onDelete}
                    className="rounded-[var(--radius)] bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-text)]"
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    aria-label="取消删除节点"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--text)]"
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  aria-label="删除节点"
                  onClick={() => setConfirmDelete(true)}
                  className="rounded-[var(--radius)] border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--dim)]"
                >
                  删除
                </button>
              )}
              <button
                type="button"
                aria-label={`生成${KIND_LABEL[node.kind]}`}
                disabled={generating}
                onClick={onGenerate}
                className="grid size-10 place-items-center rounded-full bg-[var(--accent)] text-lg leading-none text-[var(--accent-text)] disabled:opacity-40"
              >
                ↑
              </button>
            </div>

            {node.kind !== "text" &&
            node.kind !== "search" &&
            node.kind !== "audio" &&
            settings["model"] !== "外部模型" ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                说明：连线或 @ 进来的主体参考，生成时以文字说明传入，并非把原图/原视频像素级喂给模型。
              </p>
            ) : null}
            {node.kind === "audio" ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                配音：
                {extOptionLabel(nodeExtModel || extChoices.voice.primary)}
                ：提示词框里写要念的文本，点 ↑ 生成，念好的音频落回本节点、可播放可下载；提示词留空时念连进来的文本节点正文。走首页「外部模型」里填的配音通道（lk888 的语音模型走 /media/generate 异步通道），接口没填好时生成会直接报错并写明缺什么。上传的音频照旧能连给其他节点当参考。
              </p>
            ) : null}
            {node.kind === "image" && settings["model"] === "外部模型" ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                {extOptionLabel(nodeExtModel || extChoices.image.primary)}：走首页「外部模型」里填的生图接口出图，用的就是下拉里选中的这个模型；连着的参考图会以像素传入，不只是文字说明。个别模型不收标准生图端点（如 lk888 的 tt-image 系列），点生成时会自动改走它自家的 /media/generate 异步通道，参考图照样以像素传入。接口没填好时生成会直接报错并写明缺什么。
              </p>
            ) : null}
            {node.kind === "video" && settings["model"] === "外部模型" ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                {extOptionLabel(nodeExtModel || extChoices.video.primary)}：走首页「外部模型」里填的生视频接口出片，用的就是下拉里选中的这个模型：点生成把任务提交到接口的 /media/generate 异步通道，成片好了自动落回节点（一般几分钟）。连着的图片参考会以像素传入（当首帧 / 参考图，按模型支持的模式）；连着的视频参考需要公网直链、传不了像素，只以文字说明传入。接口没填好时生成会直接报错并写明缺什么。
                {settings["videoWidth"] && settings["videoHeight"]
                  ? `最近一次成片实测分辨率 ${settings["videoWidth"]}×${settings["videoHeight"]}。`
                  : ""}
              </p>
            ) : null}
            {node.kind === "video" && settings["model"] !== "外部模型" ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                视频默认约 720p：「高清」档只是加强提示词，不是真的提升分辨率。参考图只传文字描述、像素传不进视频模型；文字描述涉及身体、泳装等内容时，可能被平台内容过滤拒绝（平台限制）。
                {settings["videoWidth"] && settings["videoHeight"]
                  ? `最近一次成片实测分辨率 ${settings["videoWidth"]}×${settings["videoHeight"]}。`
                  : ""}
              </p>
            ) : null}
            {generating ? (
              <p className="mt-2 text-xs text-[var(--dim)]">
                正在生成，
                <GenElapsed startedAt={genStartedAt} />
                {node.kind === "audio"
                  ? "（配音一般几十秒，超过 5 分钟会自动结束并可重新生成）"
                  : settings["model"] === "外部模型"
                    ? "（外部通道一般几分钟，超过 15 分钟会自动结束并可重新生成）"
                    : "（视频一般约 2 分钟，超过 5 分钟会自动结束并可重新生成）"}
              </p>
            ) : null}
            {node.genSeconds != null ? (
              <p className="mt-2 text-xs text-[var(--dim)]">
                生成用时 {node.genSeconds} 秒
              </p>
            ) : null}
            {node.statusNote ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                {node.statusNote}
              </p>
            ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>

      {/* 拉伸手柄（画布专业版）：选中且未锁定未折叠时四角四边 */}
      {selected && !node.locked && !node.collapsed && onResizeStart ? (
        <ResizeHandles viewK={viewK} onResizeStart={onResizeStart} />
      ) : null}
      {/* connection ports: middle of the left and right sides */}
      {(["left", "right"] as const).map((side) => (
        <button
          key={side}
          type="button"
          aria-label={`从 ${nodeLabel(node)} ${side === "left" ? "左侧" : "右侧"}拉出连线`}
          title="按住拖到另一个节点上连线，或点一下再点目标节点"
          onPointerDown={(e) => {
            e.stopPropagation();
            onPortDown(e, side);
          }}
          className="absolute z-20 grid size-6 -translate-y-1/2 place-items-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-sm leading-none text-[var(--text)] shadow"
          style={{
            top: node.collapsed ? TITLE_H / 2 + 12 : TITLE_H + node.h / 2,
            ...(side === "left" ? { left: -13 } : { right: -13 }),
          }}
        >
          +
        </button>
      ))}
    </div>
  );
}

/* -------------------------------- canvas -------------------------------- */

type View = { x: number; y: number; k: number };

type Gesture =
  | { type: "pan"; startX: number; startY: number; viewX: number; viewY: number }
  | {
      type: "node";
      id: number;
      dx: number;
      dy: number;
      ox: number;
      oy: number;
      moved: boolean;
    }
  | { type: "edge"; fromId: number; side: "left" | "right"; sx: number; sy: number }
  | { type: "marquee"; sx: number; sy: number }
  | {
      type: "pinch";
      d0: number;
      k0: number;
      cx: number;
      cy: number;
      wx: number;
      wy: number;
    };

const TITLE_H = 32;

function anchorOut(n: NodeT): { x: number; y: number } {
  return {
    x: n.x + n.w,
    y: n.y + (n.collapsed ? TITLE_H / 2 + 12 : TITLE_H + n.h / 2),
  };
}
function anchorIn(n: NodeT): { x: number; y: number } {
  return {
    x: n.x,
    y: n.y + (n.collapsed ? TITLE_H / 2 + 12 : TITLE_H + n.h / 2),
  };
}
function edgePath(
  a: { x: number; y: number },
  b: { x: number; y: number },
  bulge = 0,
): string {
  const dx = Math.max(48, Math.abs(b.x - a.x) / 2);
  return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y + bulge}, ${b.x - dx} ${b.y + bulge}, ${b.x} ${b.y}`;
}

/* One line per pair of nodes (owner 2026-11-16, superseding the
 * both-ways bow-apart geometry from earlier the same day): a pair
 * carries exactly one line, in the direction it was first drawn —
 * jjCreateEdge returns the existing line for any repeat or reverse
 * attempt, and migration 0034 removed the second lines older pairs
 * had accumulated. Lines therefore never need a pair bulge: every
 * edgePath call takes the default 0. */

/* ------------------------------------------------------------------
 * 第一批开源借鉴升级（2026-12-31 使用者要求「去学习 github 的开源
 * 的来更新九尾空间」）：只借鉴设计、自研实现，不复制任何第三方
 * 代码，不新增依赖，不换画布引擎。
 * ① 命令面板+节点搜索跳转（借鉴 Excalidraw MIT 的 Ctrl+K 设计）
 * ② 小地图+全图适配（借鉴 xyflow MIT 的 MiniMap 设计；全图适配
 *    原有 fitView 已有，这里只补小地图）
 * ③ 选中节点浮动工具条（借鉴 xyflow NodeToolbar、Iris MIT 的拆
 *    网格、BeatDesign Apache-2.0 的尾帧续接设计；上传图片原有
 *    宫格切图不重复，浮动条补生成图片拆网格与视频截帧/尾帧）
 * ④ 分镜表视图+导出 CSV/Markdown（借鉴 DramaCanvas MIT、
 *    Storyboarder 的分镜表设计）
 * ⑤ 生成前体检（借鉴 LocalMiniDrama MIT、ViMax MIT 的生成前
 *    检查设计，纯前端规则）
 * ------------------------------------------------------------------ */

const KIND_DOT: Record<Kind, string> = {
  text: "#94a3b8",
  image: "#5ea9b8",
  video: "#b06a86",
  audio: "#d9a441",
  stage3d: "#8b7fd4",
  search: "#4fae7d",
};

/* 连线专用亮色（2027-01-02 连线看不见修复）：深色画布上用
   高对比亮色，与 KIND_DOT 的柔和点色分开；线宽走
   non-scaling-stroke 屏幕恒定像素，缩放再小也不消失。 */
const EDGE_COLOR: Record<Kind, string> = {
  text: "#e5e7eb",
  image: "#2dd4bf",
  video: "#f472b6",
  audio: "#fbbf24",
  stage3d: "#a78bfa",
  search: "#4ade80",
};

function collapseSummary(s: string, max = 140): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function downloadTextFile(filename: string, text: string, mime: string) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  triggerDownload(url, filename);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

interface StoryRow {
  node: NodeT;
  index: number;
  summary: string;
}

/* 分镜表顺序：先按连线拓扑（上游在前、下游在后），同层再按
 * 画布位置从上到下、从左到右；成环的节点按位置补在后面，
 * 一个不丢。只列图片 / 视频 / 文本 / 音频四类分镜节点。 */
function storyboardRows(nodes: NodeT[], edges: EdgeT[]): StoryRow[] {
  const rows = nodes.filter((n) => n.kind !== "stage3d");
  const ids = new Set(rows.map((n) => n.id));
  const indeg = new Map<number, number>(rows.map((n) => [n.id, 0]));
  const next = new Map<number, number[]>();
  for (const e of edges) {
    if (!ids.has(e.fromNodeId) || !ids.has(e.toNodeId)) continue;
    if (e.fromNodeId === e.toNodeId) continue;
    indeg.set(e.toNodeId, (indeg.get(e.toNodeId) ?? 0) + 1);
    const list = next.get(e.fromNodeId) ?? [];
    list.push(e.toNodeId);
    next.set(e.fromNodeId, list);
  }
  const byPos = (a: NodeT, b: NodeT) =>
    a.y - b.y || a.x - b.x || a.id - b.id;
  const byId = new Map(rows.map((n) => [n.id, n]));
  const ready = rows.filter((n) => (indeg.get(n.id) ?? 0) === 0).sort(byPos);
  const ordered: NodeT[] = [];
  const seen = new Set<number>();
  while (ready.length > 0) {
    const n = ready.shift();
    if (!n || seen.has(n.id)) continue;
    seen.add(n.id);
    ordered.push(n);
    for (const toId of next.get(n.id) ?? []) {
      const d = (indeg.get(toId) ?? 0) - 1;
      indeg.set(toId, d);
      const to = byId.get(toId);
      if (d <= 0 && to && !seen.has(to.id)) {
        ready.push(to);
        ready.sort(byPos);
      }
    }
  }
  for (const n of [...rows].sort(byPos)) {
    if (!seen.has(n.id)) ordered.push(n);
  }
  /* 时间线手动排序优先（2026-12-31 第三批升级）：排过序的节点
     按 timelineOrder 在前，未排的保持连线拓扑顺序跟在后面；
     分镜表与导出共用这份顺序。 */
  const topoIndex = new Map(ordered.map((n, i) => [n.id, i]));
  ordered.sort((a, b) => {
    const ao = a.timelineOrder ?? Number.POSITIVE_INFINITY;
    const bo = b.timelineOrder ?? Number.POSITIVE_INFINITY;
    if (ao !== bo) return ao - bo;
    return (topoIndex.get(a.id) ?? 0) - (topoIndex.get(b.id) ?? 0);
  });
  return ordered.map((node, i) => ({
    node,
    index: i + 1,
    summary: collapseSummary(node.prompt.trim() || node.content),
  }));
}

function storyStatusLabel(n: NodeT): string {
  if (n.mediaUrl && n.status !== "generating" && n.status !== "error")
    return "已完成";
  return NODE_STATUS_LABEL[n.status] ?? n.status;
}

function exportStoryboard(
  rows: StoryRow[],
  projectName: string,
  format: "csv" | "md",
) {
  const base = safeFileBase(projectName, "九尾项目");
  if (format === "csv") {
    const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const lines = [
      ["序号", "类型", "标题", "提示词/台词摘要", "状态"].map(cell).join(","),
      ...rows.map((r) =>
        [
          String(r.index),
          KIND_LABEL[r.node.kind],
          nodeLabel(r.node),
          r.summary,
          storyStatusLabel(r.node),
        ]
          .map(cell)
          .join(","),
      ),
    ];
    downloadTextFile(
      `${base}-分镜表.csv`,
      `﻿${lines.join("\r\n")}`,
      "text/csv",
    );
  } else {
    const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
    const lines = [
      `# ${projectName || "九尾项目"} · 分镜表`,
      "",
      "| 序号 | 类型 | 标题 | 提示词/台词摘要 | 状态 |",
      "| --- | --- | --- | --- | --- |",
      ...rows.map(
        (r) =>
          `| ${r.index} | ${KIND_LABEL[r.node.kind]} | ${cell(nodeLabel(r.node))} | ${cell(r.summary)} | ${storyStatusLabel(r.node)} |`,
      ),
      "",
    ];
    downloadTextFile(`${base}-分镜表.md`, lines.join("\n"), "text/markdown");
  }
}

interface PreflightIssue {
  nodeId: number;
  level: "error" | "warn";
  text: string;
  /* 分组与一键处理用：kind=failed-image 表示失败图片节点，
     cause 是去掉节点名后的同因文本（同因合并成一组）。 */
  kind?: string;
  label?: string;
  cause?: string;
}

type ExtChannelState = {
  channel: ExtChannelKey;
  baseUrl: string;
  model: string;
  models: string[];
  hasKey: boolean;
};

/* 生成前体检：纯前端规则，逐条定位到节点。外部通道状态取自
 * jjGetApiSettings 的只读回传（地址 / 模型名 / 有没有 Key），
 * 不读 Key 本身。 */
function preflightIssues(
  nodes: NodeT[],
  edges: EdgeT[],
  channels: ExtChannelState[] | undefined,
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<number, NodeT[]>();
  const linked = new Map<number, NodeT[]>();
  for (const e of edges) {
    const from = byId.get(e.fromNodeId);
    const to = byId.get(e.toNodeId);
    if (!from || !to) {
      const alive = from ?? to;
      if (alive)
        issues.push({
          nodeId: alive.id,
          level: "error",
          text: `「${nodeLabel(alive)}」有一条连线指向已不存在的节点，建议删掉这条线`,
        });
      continue;
    }
    incoming.set(to.id, [...(incoming.get(to.id) ?? []), from]);
    linked.set(from.id, [...(linked.get(from.id) ?? []), to]);
    linked.set(to.id, [...(linked.get(to.id) ?? []), from]);
  }
  const channelReady = (ch: ExtChannelKey): boolean | null => {
    if (!channels) return null;
    const info = channels.find((c) => c.channel === ch);
    if (!info) return false;
    return Boolean(
      info.baseUrl.trim() &&
        info.hasKey &&
        (info.model.trim() || info.models.length > 0),
    );
  };
  const allNames = nodes.flatMap((n) => mentionNamesOf(n));
  for (const n of nodes) {
    const label = nodeLabel(n);
    const ins = incoming.get(n.id) ?? [];
    /* 缺提示词：还没出结果的图片/视频节点，提示词为空且没有连
     * 进来的文本节点供它参考，点生成只会失败或出空图。已上传/
     * 已生成的节点不查。 */
    if (
      (n.kind === "image" || n.kind === "video") &&
      !n.mediaUrl &&
      n.status !== "generating" &&
      !n.prompt.trim() &&
      !ins.some((m) => m.kind === "text" && (m.content.trim() || m.prompt.trim()))
    ) {
      issues.push({
        nodeId: n.id,
        level: "error",
        text: `「${label}」缺提示词：写清画面内容，或连一个文本节点进来再生成`,
      });
    }
    if (
      n.kind === "audio" &&
      !n.mediaUrl &&
      !n.prompt.trim() &&
      !ins.some((m) => m.kind === "text" && m.content.trim())
    ) {
      issues.push({
        nodeId: n.id,
        level: "error",
        text: `「${label}」没有要念的文本：在提示词里写台词，或连一个文本节点进来`,
      });
    }
    /* @ 引用了不存在/已删除的节点：提示词里每个 @ 后面都应是
     * 某个现存节点的 @ 名字开头，对不上就是断引用。 */
    if (n.prompt.includes("@")) {
      const seenBad = new Set<string>();
      for (const m of n.prompt.matchAll(/@([^\s@，。；：、,.!?！？;:]{1,40})/g)) {
        const token = m[1] ?? "";
        if (!token || seenBad.has(token)) continue;
        const ok = allNames.some(
          (name) => token.startsWith(name) || name.startsWith(token),
        );
        if (!ok) {
          seenBad.add(token);
          issues.push({
            nodeId: n.id,
            level: "error",
            text: `「${label}」的提示词引用了不存在或已删除的节点「@${token}」，生成时这份参考会落空`,
          });
        }
      }
    }
    /* 参考污染：每镜参考上限 角色≤2+场景1+道具1（总量≤4），
       超了权重打架、脸和风格被不同参考拉扯。 */
    const refImgs = ins.filter((m) => m.kind === "image" && m.mediaUrl);
    if ((n.kind === "image" || n.kind === "video") && refImgs.length > 4) {
      issues.push({
        nodeId: n.id,
        level: "warn",
        kind: "ref-overload",
        label,
        cause: "单镜参考超限（参考污染）：只留必要角色1-2+场景1+道具1，点下方自动修复可一键瘦身连线",
        text: `「${label}」连了 ${refImgs.length} 张参考图，超过单镜上限 4 张（角色≤2+场景1+道具1），参考污染会让脸和风格不稳`,
      });
    }
    /* 资产未过体检却连着下游：语义不清/失败/被驳回/质检不合格
       的资产注入下游就是噪声。生成时已自动跳过，但连线还在。 */
    const nst = parseSettings(n);
    const isAssetNode = nst["lazyRole"] === "asset" || n.title.trim().startsWith("资产·") || Boolean(nst["assetType"]);
    if (isAssetNode && (n.status === "error" || nst["reviewStatus"] === "rejected" || nst["qcOk"] === "0")) {
      const downstream = (linked.get(n.id) ?? []).length;
      if (downstream > 0) {
        issues.push({
          nodeId: n.id,
          level: "error",
          kind: "bad-asset",
          label,
          cause: "资产未过体检（失败/被驳回/语义识别或质检不合格）却连着下游，生成时已自动跳过；先重做资产并审核通过再连下游",
          text: `「${label}」未过体检（失败/被驳回/质检不合格）却连着 ${downstream} 个下游节点，语义不清会污染分镜`,
        });
      }
    }
    /* 多人暗光近景：AI 最弱区，易糊脸融合。 */
    if (n.kind === "image" || n.kind === "video") {
      const hay = `${n.title} ${nst["shotSize"] ?? ""} ${n.prompt}`;
      if (/近景|特写/.test(hay) && /夜|暗|地下|霓虹/.test(hay) &&
        !n.prompt.includes("【避坑改镜】") &&
        (refImgs.length >= 3 || /多人|两人|三人|众人|双人/.test(hay))) {
        issues.push({
          nodeId: n.id,
          level: "warn",
          kind: "risky-shot",
          label,
          cause: "多人暗光近景（AI最弱区，易糊脸融合）：拆正反打+反应镜，或改中景/过肩/剪影/遮挡借位，点下方自动修复可一键改镜",
          text: `「${label}」是多人+暗光+近景，正踩 AI 最弱区，脸容易糊/融合`,
        });
      }
      /* 半写实画风基底：最易崩的恐怖谷区间。 */
      if (/半写实|真人比例|电影CG|强景深|写实摄影|照片级|photoreal/i.test(n.prompt) &&
        styleByName(nst["styleName"] ?? "")?.category !== "2D" &&
        !/远景|空镜|背影|剪影/.test(hay) &&
        !n.prompt.includes("【画风基底】") && !n.prompt.includes("风格化漫画基底")) {
        issues.push({
          nodeId: n.id,
          level: "warn",
          kind: "semi-real",
          label,
          cause: "半写实电影CG画风基底（最易崩的恐怖谷区间）：改风格化基底（默认3D国漫立体建模，或已选的2D风格卡），写实只留远景背影剪影空镜，统一色温；点下方自动修复可一键追加基底条款（已选2D风格的节点不追加平面禁令）",
          text: `「${label}」提示词是半写实电影CG基底，脸/手/多人同框最容易崩`,
        });
      }
      /* 空视频节点先全量铺线：还没生成就挂一堆资产。 */
      if (n.kind === "video" && !n.mediaUrl && refImgs.length >= 3) {
        issues.push({
          nodeId: n.id,
          level: "warn",
          kind: "empty-video-wired",
          label,
          cause: "空视频节点已全量挂载资产连线：先定版分镜图、体检红点清零再生成视频，参考只留本镜必要的",
          text: `「${label}」还没有视频却已挂 ${refImgs.length} 张资产参考，先全量建图再逐镜挂载会放大异常`,
        });
      }
    }
    /* 台词过长：音频节点自己的台词、与音频节点相连的文本（要念
     * 的稿子），按约 4 字/秒估算超过 15 秒（60 字）提示拆分。
     * 只连视频的分镜/提示词文本不算台词，不查，免得误报。 */
    const dialogueText =
      n.kind === "audio"
        ? n.prompt
        : n.kind === "text" &&
            (linked.get(n.id) ?? []).some((m) => m.kind === "audio")
          ? n.content.trim() || n.prompt
          : "";
    const chars = dialogueText.replace(/\s/g, "").length;
    if (chars > 60) {
      issues.push({
        nodeId: n.id,
        level: "warn",
        text: `「${label}」台词约 ${chars} 字，按约 4 字/秒估算约 ${Math.round(chars / 4)} 秒，超过 15 秒建议拆成几段分别配音/生成`,
      });
    }
    if (n.status === "error") {
      issues.push({
        nodeId: n.id,
        level: "error",
        kind: n.kind === "image" ? "failed-image" : "failed",
        label,
        cause: `失败状态未处理${n.statusNote ? `：${collapseSummary(n.statusNote, 80)}` : ""}`,
        text: `「${label}」是失败状态未处理${n.statusNote ? `：${collapseSummary(n.statusNote, 80)}` : ""}`,
      });
    }
    /* 外部通道未配置却有节点依赖它。 */
    const settings = parseSettings(n);
    if (
      (n.kind === "image" || n.kind === "video") &&
      settings["model"] === "外部模型"
    ) {
      const ch: ExtChannelKey = n.kind === "image" ? "image" : "video";
      if (channelReady(ch) === false) {
        issues.push({
          nodeId: n.id,
          level: "error",
          text: `「${label}」选了外部${n.kind === "image" ? "生图" : "生视频"}模型，但外部${n.kind === "image" ? "生图" : "生视频"}通道还没配置好（地址 / Key / 模型名），去首页「外部模型」填好再生成`,
        });
      }
    }
    if (n.kind === "audio" && !n.mediaUrl && channelReady("voice") === false) {
      issues.push({
        nodeId: n.id,
        level: "error",
        text: `「${label}」要生成配音，但外部配音通道还没配置好（地址 / Key / 模型名），去首页「外部模型」填好再生成`,
      });
    }
  }
  return issues;
}

/* 小地图：节点分布 + 当前视口框，点击/拖动把视口中心移到
 * 点到的世界坐标。纯 SVG 自研，不引 xyflow。 */

/* ============ 第二批升级（2026-12-31）：Take 定版 / 角色锁定包 /
   批量队列+成本预估。借鉴 BeatDesign Takes、InvokeAI 快照与队列、
   OpenStudio Subject Lock、Toonflow 角色资产、ArcReel 成本台账的
   设计，自研实现。 ============ */

type PackT = ApiResponse<typeof api, "jjListCharacterPacks">["packs"][number];
type EstimateT = ApiResponse<typeof api, "jjEstimateBatch">;

const PACK_REF_LABEL: Record<string, string> = {
  face: "人脸",
  subject: "主体",
  style: "风格",
};
const PACK_STRENGTH_LABEL: Record<string, string> = {
  weak: "弱",
  medium: "中",
  strong: "强",
};
const BATCH_STATUS_LABEL: Record<string, string> = {
  queued: "排队",
  running: "运行",
  done: "完成",
  failed: "失败",
  cancelled: "已取消",
  skipped: "已跳过",
};

/* Take 条：选中媒体节点时浮在工具条下方，逐版缩略图可切换查看
   （点击即设为定版并同步主显示）、定版有明显标记、非当前版可删。 */
function TakeStrip({
  node,
  onChanged,
}: {
  node: NodeT;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const takes = useQuery({
    queryKey: ["jj-takes", node.id],
    queryFn: () => api.jjListTakes({ nodeId: node.id }),
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-takes", node.id] });
    onChanged();
  };
  const setFinal = useMutation({
    mutationFn: (takeId: number) =>
      api.jjSetFinalTake({ nodeId: node.id, takeId }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (takeId: number) => api.jjDeleteTake({ takeId }),
    onSuccess: refresh,
  });
  const list = takes.data?.takes ?? [];
  if (list.length === 0) return null;
  return (
    <div
      aria-label={`节点 ${nodeLabel(node)} 的 Take 版本条`}
      className="mt-1.5 flex max-w-[92vw] items-center gap-1.5 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 shadow-xl"
    >
      <span className="shrink-0 text-[11px] text-[var(--dim)]">
        Take（点一版设为定版）
      </span>
      {list.map((t, i) => (
        <span key={t.id} className="relative shrink-0">
          <button
            type="button"
            aria-label={`把 Take ${i + 1} 设为定版${t.model ? `（${t.model}）` : ""}${t.isFinal ? "，当前定版" : ""}`}
            aria-pressed={t.isFinal}
            disabled={setFinal.isPending}
            onClick={() => setFinal.mutate(t.id)}
            className={`block overflow-hidden rounded border-2 ${
              t.isFinal
                ? "border-[var(--accent)]"
                : t.isCurrent
                  ? "border-[var(--text)]"
                  : "border-[var(--border)]"
            } disabled:opacity-40`}
            title={`${t.model || "模型未记录"} · ${new Date(t.createdAt).toLocaleString()}`}
          >
            {node.kind === "image" && t.mediaUrl ? (
              <MediaImg
                url={t.mediaUrl}
                alt={`Take ${i + 1} 缩略图`}
                className="h-10 w-14 object-cover"
              />
            ) : node.kind === "video" && t.mediaUrl ? (
              <MediaVideo
                url={t.mediaUrl}
                muted
                playsInline
                preload="metadata"
                aria-label={`Take ${i + 1} 缩略图`}
                className="h-10 w-14 object-cover"
              />
            ) : (
              <span className="grid h-10 w-14 place-items-center bg-[var(--surface-alt)] text-[11px] text-[var(--text)]">
                {node.kind === "audio" ? "♪" : ""} T{i + 1}
              </span>
            )}
          </button>
          <span className="pointer-events-none absolute bottom-0 left-0 rounded-tr bg-black/65 px-1 text-[10px] leading-4 text-white">
            {i + 1}
            {t.isFinal ? " 定版" : t.isCurrent ? " 当前" : ""}
          </span>
          {!t.isCurrent ? (
            <button
              type="button"
              aria-label={`删除 Take ${i + 1}`}
              disabled={remove.isPending}
              onClick={() => remove.mutate(t.id)}
              className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[10px] text-[var(--dim)] disabled:opacity-40"
            >
              ✕
            </button>
          ) : null}
        </span>
      ))}
      {setFinal.isError || remove.isError ? (
        <span className="shrink-0 text-[11px] text-red-200">
          {(setFinal.error ?? remove.error) instanceof Error
            ? ((setFinal.error ?? remove.error) as Error).message
            : "操作失败"}
        </span>
      ) : null}
    </div>
  );
}

const PACK_LAYERS: { key: string; label: string; placeholder: string }[] = [
  { key: "face", label: "面部轮廓", placeholder: "如：鹅蛋脸、下颌线柔和" },
  { key: "hair", label: "发型发色", placeholder: "如：黑色高马尾、碎发刘海" },
  { key: "features", label: "五官", placeholder: "如：剑眉、丹凤眼、左眉尾小痣" },
  { key: "body", label: "体型", placeholder: "如：身高约175、清瘦挺拔" },
  { key: "outfit", label: "服装主色", placeholder: "如：深青长衫、腰间赭红布带" },
  { key: "signature", label: "标志物与气质", placeholder: "如：右手虎口旧茧、沉静克制" },
];

/* 角色锁定包库：空间级跨项目复用。新建/编辑 6 层锁词、负面词、
   参考类型与强度；参考图可上传或从本项目图片节点选取；插入画布
   后连线或 @ 角色名即可在生成时自动注入。 */
function CharacterPackPanel({
  nodes,
  onInsert,
  onClose,
}: {
  nodes: NodeT[];
  onInsert: (pack: PackT) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const packs = useQuery({
    queryKey: ["jj-packs"],
    queryFn: () => api.jjListCharacterPacks({}),
  });
  const [editing, setEditing] = useState<PackT | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["jj-packs"] });
  const startEdit = (pack: PackT | null) => {
    setEditing(pack);
    setCreating(pack === null);
    setForm(
      pack
        ? {
            name: pack.name,
            refType: pack.refType,
            lockStrength: pack.lockStrength,
            face: pack.face,
            hair: pack.hair,
            features: pack.features,
            body: pack.body,
            outfit: pack.outfit,
            signature: pack.signature,
            negative: pack.negative,
          }
        : { name: "", refType: "subject", lockStrength: "medium" },
    );
    setNote("");
  };
  const save = useMutation({
    mutationFn: () =>
      api.jjSaveCharacterPack({
        ...(editing ? { id: editing.id } : {}),
        name: (form["name"] ?? "").trim(),
        refType: (form["refType"] ?? "subject") as PackT["refType"],
        lockStrength: (form["lockStrength"] ??
          "medium") as PackT["lockStrength"],
        face: form["face"] ?? "",
        hair: form["hair"] ?? "",
        features: form["features"] ?? "",
        body: form["body"] ?? "",
        outfit: form["outfit"] ?? "",
        signature: form["signature"] ?? "",
        negative: form["negative"] ?? "",
      }),
    onSuccess: (res) => {
      refresh();
      setNote("已保存。给它加参考图，或直接插入画布使用。");
      if (!editing) {
        setCreating(false);
        const found = packs.data?.packs.find((x) => x.id === res.id);
        if (found) setEditing(found);
      }
    },
    onError: (e) =>
      setNote(`保存失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const removePack = useMutation({
    mutationFn: (id: number) => api.jjDeleteCharacterPack({ id }),
    onSuccess: () => {
      refresh();
      setEditing(null);
      setCreating(false);
      setNote("角色包已删除，已生成的结果不受影响。");
    },
  });
  const uploadImage = async (pack: PackT, file: File) => {
    try {
      const dataBase64 = await blobToBase64(file);
      await api.jjUploadPackImage({
        packId: pack.id,
        dataBase64,
        mimeType: file.type,
      });
      refresh();
      setNote("参考图已加入。");
    } catch (e) {
      setNote(`加图失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const inputCls =
    "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]";
  const imageNodes = nodes.filter((n) => n.kind === "image" && n.mediaUrl);
  const current =
    editing && packs.data
      ? (packs.data.packs.find((x) => x.id === editing.id) ?? editing)
      : editing;
  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="角色锁定包库"
        className="flex max-h-[92dvh] w-full max-w-3xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 text-sm font-semibold text-[var(--text)]">
            角色锁定包（跨项目复用）
          </h2>
          <button
            type="button"
            aria-label="新建角色包"
            onClick={() => startEdit(null)}
            className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-text)]"
          >
            新建角色包
          </button>
          <button
            type="button"
            aria-label="关闭角色锁定包库"
            onClick={onClose}
            className="rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <p className="px-4 pt-2 text-[11px] leading-5 text-[var(--dim)]">
          把角色包插入画布后，连线到图片/视频生成节点，或在提示词里
          @角色名，生成时自动注入锁词与参考图（外部通道以像素带入，
          内置通道进参考清单），并在节点说明里记录用了哪个角色包。
        </p>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {packs.isPending ? (
            <p className="text-sm text-[var(--dim)]">加载中…</p>
          ) : (packs.data?.packs.length ?? 0) === 0 && !creating ? (
            <p className="text-sm leading-6 text-[var(--dim)]">
              还没有角色包。点「新建角色包」，填名称和 6
              层外观锁词，再加几张参考图，之后每个项目都能复用同一张脸。
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {(packs.data?.packs ?? []).map((pack) => (
                <div
                  key={pack.id}
                  className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-[var(--border)] px-3 py-2"
                >
                  <span className="flex -space-x-2">
                    {pack.images.slice(0, 3).map((im) =>
                      im.url ? (
                        <MediaImg
                          key={im.blobKey}
                          url={im.url}
                          alt={`角色 ${pack.name} 参考图`}
                          className="size-10 rounded-full border border-[var(--border)] object-cover"
                        />
                      ) : null,
                    )}
                    {pack.images.length === 0 ? (
                      <span className="grid size-10 place-items-center rounded-full bg-[var(--surface-alt)] text-xs text-[var(--dim)]">
                        无图
                      </span>
                    ) : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--text)]">
                      {pack.name}
                    </span>
                    <span className="block text-xs text-[var(--dim)]">
                      {PACK_REF_LABEL[pack.refType]}参考 · 锁定
                      {PACK_STRENGTH_LABEL[pack.lockStrength]} ·{" "}
                      {pack.images.length} 张参考图
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`把角色包 ${pack.name} 插入画布`}
                    onClick={() => onInsert(pack)}
                    className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-text)]"
                  >
                    插入画布
                  </button>
                  <button
                    type="button"
                    aria-label={`编辑角色包 ${pack.name}`}
                    onClick={() => startEdit(pack)}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                  >
                    编辑
                  </button>
                </div>
              ))}
            </div>
          )}
          {creating || editing ? (
            <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] px-3 py-3">
              <h3 className="text-sm font-semibold text-[var(--text)]">
                {editing ? `编辑「${editing.name}」` : "新建角色包"}
              </h3>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">
                    角色名（@引用用这个名字）
                  </span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.name}
                    aria-label="角色包名称"
                    value={form["name"] ?? ""}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, name: e.target.value }))
                    }
                    placeholder="如：沈砺"
                    className={inputCls}
                  />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="mb-1 block text-xs text-[var(--dim)]">
                      参考类型
                    </span>
                    <select
                      aria-label="角色包参考类型"
                      value={form["refType"] ?? "subject"}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, refType: e.target.value }))
                      }
                      className={inputCls}
                    >
                      <option value="face">人脸</option>
                      <option value="subject">主体</option>
                      <option value="style">风格</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs text-[var(--dim)]">
                      锁定强度
                    </span>
                    <select
                      aria-label="角色包锁定强度"
                      value={form["lockStrength"] ?? "medium"}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          lockStrength: e.target.value,
                        }))
                      }
                      className={inputCls}
                    >
                      <option value="weak">弱（只带标志物/服装）</option>
                      <option value="medium">中（6 层全带）</option>
                      <option value="strong">强（6 层+负面词加重）</option>
                    </select>
                  </label>
                </div>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">面部轮廓</span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.face}
                    aria-label="角色包面部轮廓锁词"
                    value={form["face"] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, face: e.target.value }))}
                    placeholder="如：鹅蛋脸、下颌线柔和"
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">发型发色</span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.hair}
                    aria-label="角色包发型发色锁词"
                    value={form["hair"] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, hair: e.target.value }))}
                    placeholder="如：黑色高马尾、碎发刘海"
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">五官</span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.features}
                    aria-label="角色包五官锁词"
                    value={form["features"] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, features: e.target.value }))}
                    placeholder="如：剑眉、丹凤眼、左眉尾小痣"
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">体型</span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.body}
                    aria-label="角色包体型锁词"
                    value={form["body"] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
                    placeholder="如：身高约175、清瘦挺拔"
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">服装主色</span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.outfit}
                    aria-label="角色包服装主色锁词"
                    value={form["outfit"] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, outfit: e.target.value }))}
                    placeholder="如：深青长衫、腰间赭红布带"
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--dim)]">标志物与气质</span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.signature}
                    aria-label="角色包标志物与气质锁词"
                    value={form["signature"] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, signature: e.target.value }))}
                    placeholder="如：右手虎口旧茧、沉静克制"
                    className={inputCls}
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className="mb-1 block text-xs text-[var(--dim)]">
                    负面词（不要出现什么）
                  </span>
                  <input
                    {...FIELDS.jjSaveCharacterPack.negative}
                    aria-label="角色包负面词"
                    value={form["negative"] ?? ""}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, negative: e.target.value }))
                    }
                    placeholder="如：不要换发型、不要多手指、不要现代服饰"
                    className={inputCls}
                  />
                </label>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label="保存角色包"
                  disabled={save.isPending || !(form["name"] ?? "").trim()}
                  onClick={() => save.mutate()}
                  className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-text)] disabled:opacity-40"
                >
                  保存角色包
                </button>
                {editing ? (
                  <button
                    type="button"
                    aria-label={`删除角色包 ${editing.name}`}
                    disabled={removePack.isPending}
                    onClick={() => removePack.mutate(editing.id)}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-2 text-xs text-[var(--dim)] disabled:opacity-40"
                  >
                    删除角色包
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="取消编辑角色包"
                  onClick={() => {
                    setEditing(null);
                    setCreating(false);
                  }}
                  className="rounded-[var(--radius)] px-3 py-2 text-xs text-[var(--dim)]"
                >
                  取消
                </button>
              </div>
              {current ? (
                <div className="mt-3 border-t border-[var(--border)] pt-3">
                  <span className="text-xs text-[var(--dim)]">
                    参考图组（{current.images.length}/8）：上传，或从本项目
                    图片节点选取
                  </span>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {current.images.map((im) => (
                      <span key={im.blobKey} className="relative">
                        {im.url ? (
                          <MediaImg
                            url={im.url}
                            alt={`角色 ${current.name} 参考图`}
                            className="h-16 w-16 rounded object-cover"
                          />
                        ) : null}
                        <button
                          type="button"
                          aria-label="移除这张角色参考图"
                          onClick={() =>
                            void api
                              .jjRemovePackImage({
                                packId: current.id,
                                blobKey: im.blobKey,
                              })
                              .then(refresh)
                          }
                          className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[10px] text-[var(--dim)]"
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                    <label className="grid h-16 w-16 cursor-pointer place-items-center rounded border border-dashed border-[var(--border)] text-xs text-[var(--dim)]">
                      上传图片
                      <input
                        type="file"
                        accept="image/png,image/jpeg"
                        aria-label="上传角色参考图"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void uploadImage(current, f);
                          e.target.value = "";
                        }}
                      />
                    </label>
                  </div>
                  {imageNodes.length > 0 ? (
                    <div className="mt-2">
                      <span className="text-xs text-[var(--dim)]">
                        从本项目图片节点选取：
                      </span>
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        {imageNodes.slice(0, 24).map((n) => (
                          <button
                            key={n.id}
                            type="button"
                            aria-label={`把图片节点 ${nodeLabel(n)} 加入角色包参考图`}
                            onClick={() =>
                              void api
                                .jjAddPackImageFromNode({
                                  packId: current.id,
                                  nodeId: n.id,
                                })
                                .then(() => {
                                  refresh();
                                  setNote("参考图已加入。");
                                })
                                .catch((e: unknown) =>
                                  setNote(
                                    `加图失败：${e instanceof Error ? e.message : String(e)}`,
                                  ),
                                )
                            }
                            className="overflow-hidden rounded border border-[var(--border)]"
                            title={nodeLabel(n)}
                          >
                            {n.mediaUrl ? (
                              <MediaImg
                                url={n.mediaUrl}
                                alt={`${nodeLabel(n)} 缩略图`}
                                className="h-10 w-14 object-cover"
                              />
                            ) : null}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {note ? (
            <p className="mt-3 text-xs leading-5 text-[var(--dim)]">{note}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* 批量队列面板：勾选待生成节点 → 预估（任务数/预计总价，含付费
   必须确认）→ 入队；任务状态服务端持久化，刷新不丢；可取消排队、
   只重试失败、调并发上限；单价表可编辑。 */
function BatchQueuePanel({
  projectId,
  nodes,
  concurrency,
  onConcurrency,
  onStartBatch,
  onInterrupt,
  onRerunChanged,
  halted,
  onJump,
  onClose,
}: {
  projectId: number;
  nodes: NodeT[];
  concurrency: number;
  onConcurrency: (n: number) => void;
  onStartBatch: (ids: number[]) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onRerunChanged: (nodeIds?: number[]) => Promise<void>;
  halted: boolean;
  onJump: (n: NodeT) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const tasks = useQuery({
    queryKey: ["jj-batch", projectId],
    queryFn: () => api.jjListBatchTasks({ projectId }),
    refetchInterval: (q) =>
      q.state.data?.tasks.some((t) => t.status === "queued" || t.status === "running") &&
      (typeof document === "undefined" || document.visibilityState === "visible")
        ? 5000
        : false,
  });
  const rules = useQuery({
    queryKey: ["jj-price-rules"],
    queryFn: () => api.jjListPriceRules({}),
  });
  const [picked, setPicked] = useState<number[]>([]);
  const [taskFilter, setTaskFilter] = useState<"all" | "active" | "history">("all");
  const [showRules, setShowRules] = useState(false);
  const [note, setNote] = useState("");
  const refreshTasks = () =>
    void queryClient.invalidateQueries({ queryKey: ["jj-batch", projectId] });
  const candidates = nodes.filter(
    (n) =>
      (n.kind === "image" || n.kind === "video" || n.kind === "audio" || n.kind === "text") &&
      n.status !== "generating",
  );
  const taskList = tasks.data?.tasks ?? [];
  const active = taskList.filter(
    (t) => t.status === "queued" || t.status === "running",
  );
  const estDone = taskList
    .filter((t) => t.status === "done")
    .reduce((a, t) => a + t.estYuan, 0);
  const inputCls =
    "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs text-[var(--text)] outline-none";
  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="批量生成队列"
        className="flex max-h-[92dvh] w-full max-w-3xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 text-sm font-semibold text-[var(--text)]">
            批量队列
            {active.length > 0 ? `（${active.length} 个进行中）` : ""}
          </h2>
          <label className="flex items-center gap-1.5 text-xs text-[var(--dim)]">
            并发上限
            <select
              aria-label="批量队列并发上限"
              value={concurrency}
              onChange={(e) => onConcurrency(Number(e.target.value))}
              className={inputCls}
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            aria-label="关闭批量队列"
            onClick={onClose}
            className="rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <h3 className="text-xs font-semibold text-[var(--text)]">
            勾选待生成节点（也可去分镜表勾选，或在画布上框选）
          </h3>
          {candidates.length === 0 ? (
            <p className="mt-1 text-xs text-[var(--dim)]">
              没有可批量生成的节点（图片/视频/音频/文本，且不在生成中）。
            </p>
          ) : (
            <div className="mt-2 flex max-h-44 flex-col gap-1 overflow-y-auto">
              {candidates.map((n) => (
                <label
                  key={n.id}
                  className="flex items-center gap-2 rounded px-2 py-1 text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]"
                >
                  <input
                    type="checkbox"
                    aria-label={`勾选节点 ${nodeLabel(n)} 加入批量队列`}
                    checked={picked.includes(n.id)}
                    onChange={(e) =>
                      setPicked((prev) =>
                        e.target.checked
                          ? [...prev, n.id]
                          : prev.filter((x) => x !== n.id),
                      )
                    }
                    className="size-4 shrink-0"
                  />
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: KIND_DOT[n.kind] }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {nodeLabel(n)}
                  </span>
                  <span className="shrink-0 text-xs text-[var(--dim)]">
                    {KIND_LABEL[n.kind]} · {storyStatusLabel(n)}
                  </span>
                </label>
              ))}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="预估并加入批量队列"
              disabled={picked.length === 0}
              onClick={() =>
                void onStartBatch(picked).then(() => {
                  setPicked([]);
                  refreshTasks();
                })
              }
              className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-text)] disabled:opacity-40"
            >
              预估并加入队列（{picked.length} 个）
            </button>
            <span className="text-xs text-[var(--dim)]">
              入队前按单价表预估总价；含付费任务会先弹窗确认，全免费直接开跑。
            </span>
            <button
              type="button"
              aria-label={picked.length > 0 ? `只重跑勾选节点中变化的（${picked.length} 个）` : "只重跑全画布变化的节点"}
              onClick={() =>
                void onRerunChanged(picked.length > 0 ? picked : undefined).then(refreshTasks)
              }
              className="rounded-[var(--radius)] border border-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--text)]"
            >
              只重跑变化{picked.length > 0 ? `（勾选 ${picked.length}）` : "（全画布）"}
            </button>
            <span className="text-xs text-[var(--dim)]">
              未变化节点复用上次结果并标注已跳过，不绕过出图审核。
            </span>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <h3 className="flex-1 text-xs font-semibold text-[var(--text)]">
              任务（服务端持久化，刷新不丢）{halted ? " · 已中断调度" : ""}
            </h3>
            <select
              aria-label="任务筛选"
              value={taskFilter}
              onChange={(e) => setTaskFilter(e.target.value as typeof taskFilter)}
              className={inputCls}
            >
              <option value="all">全部</option>
              <option value="active">进行中</option>
              <option value="history">历史</option>
            </select>
            <button
              type="button"
              aria-label="中断当前运行：取消全部排队并停止后续调度，已发出的请求无法撤回"
              onClick={() => void onInterrupt().then(refreshTasks)}
              className="rounded-[var(--radius)] border border-red-400/60 px-3 py-1.5 text-xs font-semibold text-red-200"
            >
              中断当前运行
            </button>
            <button
              type="button"
              aria-label="只重试失败的批量任务"
              onClick={() =>
                void api
                  .jjRetryFailedBatch({ projectId })
                  .then((r) => {
                    setNote(
                      r.requeued > 0
                        ? `已重新排队 ${r.requeued} 个失败任务。`
                        : "没有失败的任务可重试。",
                    );
                    refreshTasks();
                  })
                  .catch((e: unknown) =>
                    setNote(
                      `重试失败：${e instanceof Error ? e.message : String(e)}`,
                    ),
                  )
              }
              className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
            >
              只重试失败
            </button>
            <button
              type="button"
              aria-label="取消全部排队中的批量任务"
              onClick={() =>
                void api
                  .jjCancelBatchTasks({ projectId })
                  .then((r) => {
                    setNote(`已取消 ${r.cancelled} 个排队任务（运行中的不打断）。`);
                    refreshTasks();
                  })
                  .catch((e: unknown) =>
                    setNote(
                      `取消失败：${e instanceof Error ? e.message : String(e)}`,
                    ),
                  )
              }
              className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
            >
              取消全部排队
            </button>
          </div>
          {taskList.length === 0 ? (
            <p className="mt-1 text-xs text-[var(--dim)]">还没有批量任务。</p>
          ) : (
            <div className="mt-2 flex flex-col gap-1">
              {taskList
                .filter((t) =>
                  taskFilter === "all"
                    ? true
                    : taskFilter === "active"
                      ? t.status === "queued" || t.status === "running"
                      : t.status !== "queued" && t.status !== "running",
                )
                .slice(0, 60)
                .map((t) => (
                <div
                  key={t.id}
                  className="flex flex-wrap items-center gap-2 rounded border border-[var(--border)]/60 px-2.5 py-1.5 text-xs"
                >
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 ${
                      t.status === "done"
                        ? "bg-emerald-500/20 text-emerald-200"
                        : t.status === "failed"
                          ? "bg-red-500/20 text-red-200"
                          : t.status === "running"
                            ? "bg-[var(--accent)]/25 text-[var(--text)]"
                            : "bg-[var(--surface-alt)] text-[var(--dim)]"
                    }`}
                  >
                    {BATCH_STATUS_LABEL[t.status]}
                  </span>
                  <button
                    type="button"
                    aria-label={`定位到批量任务节点 ${t.nodeTitle}`}
                    onClick={() => {
                      const n = nodes.find((x) => x.id === t.nodeId);
                      if (n) onJump(n);
                    }}
                    className="min-w-[45%] flex-1 truncate text-left text-[var(--text)]"
                  >
                    {t.nodeTitle}
                  </button>
                  <span className="shrink-0 text-[var(--dim)]">
                    {t.channel} · {t.model}
                  </span>
                  <span className="shrink-0 text-[var(--dim)]">
                    {t.estYuan > 0 ? `预计 ¥${t.estYuan.toFixed(2)}` : t.priceNote}
                  </span>
                  {t.priority > 0 ? (
                    <span className="shrink-0 rounded-full bg-amber-500/25 px-2 py-0.5 text-amber-100">
                      插队
                    </span>
                  ) : null}
                  {t.startedAt ? (
                    <span className="shrink-0 text-[var(--dim)]">
                      {t.finishedAt
                        ? `耗时 ${Math.max(1, Math.round((Date.parse(t.finishedAt) - Date.parse(t.startedAt)) / 1000))} 秒`
                        : `已运行 ${Math.max(0, Math.round((Date.now() - Date.parse(t.startedAt)) / 1000))} 秒`}
                    </span>
                  ) : null}
                  {t.status === "queued" ? (
                    <button
                      type="button"
                      aria-label={`插队优先运行 ${t.nodeTitle}`}
                      onClick={() =>
                        void api
                          .jjPrioritizeBatchTask({ id: t.id })
                          .then(() => {
                            setNote(`已插队：${t.nodeTitle} 将优先运行`);
                            refreshTasks();
                          })
                          .catch((e: unknown) =>
                            setNote(`插队失败：${e instanceof Error ? e.message : String(e)}`),
                          )
                      }
                      className="shrink-0 rounded border border-amber-400/60 px-2 py-0.5 text-amber-100"
                    >
                      插队
                    </button>
                  ) : null}
                  {t.status === "done" || t.status === "failed" || t.status === "cancelled" || t.status === "skipped" ? (
                    <button
                      type="button"
                      aria-label={`重新排队运行 ${t.nodeTitle}`}
                      onClick={() =>
                        void api
                          .jjRequeueBatchTask({ id: t.id })
                          .then(() => {
                            setNote(`已重新排队：${t.nodeTitle}`);
                            refreshTasks();
                          })
                          .catch((e: unknown) =>
                            setNote(`重跑失败：${e instanceof Error ? e.message : String(e)}`),
                          )
                      }
                      className="shrink-0 rounded border border-[var(--border)] px-2 py-0.5 text-[var(--text)]"
                    >
                      重跑
                    </button>
                  ) : null}
                  {t.status === "queued" ? (
                    <button
                      type="button"
                      aria-label={`取消批量任务 ${t.nodeTitle}`}
                      onClick={() =>
                        void api
                          .jjCancelBatchTasks({ projectId, ids: [t.id] })
                          .then(refreshTasks)
                      }
                      className="shrink-0 rounded border border-[var(--border)] px-2 py-0.5 text-[var(--dim)]"
                    >
                      取消
                    </button>
                  ) : null}
                  {t.status === "failed" && t.error ? (
                    <span className="w-full text-red-200">{t.error}</span>
                  ) : null}
                  {t.note ? (
                    <span className="w-full text-[var(--dim)]">{t.note}</span>
                  ) : null}
                </div>
              ))}
            </div>
          )}
          <p className="mt-2 text-xs text-[var(--dim)]">
            已完成任务预计费用合计 ¥{estDone.toFixed(2)}
            （预估口径，实际以服务商账单为准）。
          </p>
          <div className="mt-3 border-t border-[var(--border)] pt-3">
            <button
              type="button"
              aria-label={showRules ? "收起单价表" : "展开单价表编辑"}
              aria-expanded={showRules}
              onClick={() => setShowRules((v) => !v)}
              className="text-xs font-semibold text-[var(--text)]"
            >
              单价表（可编辑）{showRules ? " ▾" : " ▸"}
            </button>
            {showRules ? (
              <div className="mt-2 flex flex-col gap-1.5">
                {(rules.data?.rules ?? []).map((r) => (
                  <PriceRuleRow key={r.id} rule={r} />
                ))}
                <PriceRuleRow rule={null} />
              </div>
            ) : null}
          </div>
          {note ? (
            <p className="mt-3 text-xs leading-5 text-[var(--dim)]">{note}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function PriceRuleRow({
  rule,
}: {
  rule: {
    id: number;
    modelPattern: string;
    unit: string;
    priceYuan: number;
    note: string;
  } | null;
}) {
  const queryClient = useQueryClient();
  const [pattern, setPattern] = useState(rule?.modelPattern ?? "");
  const [unit, setUnit] = useState(rule?.unit ?? "per_image");
  const [price, setPrice] = useState(String(rule?.priceYuan ?? 0));
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["jj-price-rules"] });
  const inputCls =
    "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs text-[var(--text)] outline-none";
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <input
        {...FIELDS.jjSavePriceRule.modelPattern}
        aria-label={rule ? `单价规则模型名 ${rule.modelPattern}` : "新单价规则模型名"}
        value={pattern}
        onChange={(e) => setPattern(e.target.value)}
        placeholder="模型名包含"
        className={`${inputCls} w-36`}
      />
      <select
        aria-label="单价规则计价单位"
        value={unit}
        onChange={(e) => setUnit(e.target.value)}
        className={inputCls}
      >
        <option value="per_image">元/张</option>
        <option value="per_second">元/秒</option>
        <option value="per_kchar">元/千字符</option>
        <option value="free">免费</option>
        <option value="quota">走 Muse 额度</option>
      </select>
      <input
        aria-label="单价规则价格（元）"
        value={price}
        onChange={(e) => setPrice(e.target.value)}
        inputMode="decimal"
        className={`${inputCls} w-20`}
      />
      {rule?.note ? (
        <span className="text-[var(--dim)]">{rule.note}</span>
      ) : null}
      <button
        type="button"
        aria-label={rule ? `保存单价规则 ${rule.modelPattern}` : "添加单价规则"}
        disabled={!pattern.trim()}
        onClick={() =>
          void api
            .jjSavePriceRule({
              ...(rule ? { id: rule.id } : {}),
              modelPattern: pattern.trim(),
              unit: unit as
                | "per_image"
                | "per_kchar"
                | "per_second"
                | "free"
                | "quota",
              priceYuan: Math.max(0, Number(price) || 0),
              note: rule?.note ?? "",
            })
            .then(() => {
              refresh();
              if (!rule) {
                setPattern("");
                setPrice("0");
              }
            })
        }
        className="rounded border border-[var(--border)] px-2 py-1 text-[var(--text)] disabled:opacity-40"
      >
        {rule ? "保存" : "添加"}
      </button>
      {rule ? (
        <button
          type="button"
          aria-label={`删除单价规则 ${rule.modelPattern}`}
          onClick={() =>
            void api.jjDeletePriceRule({ id: rule.id }).then(refresh)
          }
          className="rounded border border-[var(--border)] px-2 py-1 text-[var(--dim)]"
        >
          删除
        </button>
      ) : null}
    </div>
  );
}

/* 含付费任务时的预估确认弹窗：列清任务数与预计总价，确认才入队。 */
function BatchEstimateConfirm({
  estimate,
  onConfirm,
  onCancel,
}: {
  estimate: EstimateT;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const runnable = estimate.items.filter((i) => !i.skipReason);
  const skipped = estimate.items.filter((i) => i.skipReason);
  return (
    <div className="fixed inset-0 z-[80] grid place-items-center bg-black/60 px-3 py-4">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="批量生成费用确认"
        className="w-full max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4 shadow-2xl"
      >
        <h2 className="text-sm font-semibold text-[var(--text)]">
          这批含付费任务，先确认预计费用
        </h2>
        <p className="mt-2 text-sm leading-6 text-[var(--text)]">
          共 {runnable.length} 个任务，预计总价{" "}
          <strong>¥{estimate.totalYuan.toFixed(2)}</strong>
          （按单价表预估，实际以服务商账单为准）。
        </p>
        <div className="mt-2 max-h-48 overflow-y-auto text-xs leading-5 text-[var(--dim)]">
          {runnable.map((i) => (
            <p key={i.nodeId}>
              {i.nodeTitle} · {i.channel} {i.model} ·{" "}
              {i.estYuan > 0 ? `¥${i.estYuan.toFixed(2)}（${i.priceNote}）` : i.priceNote}
            </p>
          ))}
          {skipped.map((i) => (
            <p key={i.nodeId}>
              跳过 {i.nodeTitle}：{i.skipReason}
            </p>
          ))}
        </div>
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            aria-label="确认预计费用并加入批量队列开跑"
            onClick={onConfirm}
            className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-text)]"
          >
            确认并开跑
          </button>
          <button
            type="button"
            aria-label="取消批量生成"
            onClick={onCancel}
            className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm text-[var(--text)]"
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function CanvasMinimap({
  nodes,
  view,
  boardW,
  boardH,
  selectedId,
  onCenterWorld,
  onFit,
  onClose,
}: {
  nodes: NodeT[];
  view: View;
  boardW: number;
  boardH: number;
  selectedId: number | null;
  onCenterWorld: (wx: number, wy: number) => void;
  onFit: () => void;
  onClose: () => void;
}) {
  const vp = {
    x: -view.x / view.k,
    y: -view.y / view.k,
    w: boardW / view.k,
    h: boardH / view.k,
  };
  let minX = vp.x;
  let minY = vp.y;
  let maxX = vp.x + vp.w;
  let maxY = vp.y + vp.h;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + TITLE_H + n.h);
  }
  const pad = Math.max(80, (maxX - minX) * 0.06);
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const jump = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const wx = minX + ((e.clientX - rect.left) / rect.width) * bw;
    const wy = minY + ((e.clientY - rect.top) / rect.height) * bh;
    onCenterWorld(wx, wy);
  };
  return (
    <div className="absolute bottom-3 right-3 z-40 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 p-1.5 shadow-xl">
      <div className="mb-1 flex items-center justify-between gap-2 px-0.5">
        <span className="text-[11px] text-[var(--dim)]">小地图</span>
        <span className="flex items-center gap-1">
          <button
            type="button"
            aria-label="全图适配：把全部节点收进当前视图"
            onClick={onFit}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text)] hover:bg-[var(--surface-alt)]"
          >
            全图适配
          </button>
          <button
            type="button"
            aria-label="收起小地图"
            onClick={onClose}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            收起
          </button>
        </span>
      </div>
      <svg
        role="img"
        aria-label="画布小地图：点或拖动移动视口"
        viewBox={`${minX} ${minY} ${bw} ${bh}`}
        preserveAspectRatio="none"
        className="block h-[92px] w-[132px] cursor-pointer touch-none rounded bg-[var(--canvas-bg,#0a0d13)] sm:h-[110px] sm:w-[168px]"
        onPointerDown={(e) => {
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          jump(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons !== 0) jump(e);
        }}
      >
        {nodes.map((n) => (
          <rect
            key={n.id}
            x={n.x}
            y={n.y}
            width={Math.max(n.w, bw * 0.012)}
            height={Math.max(TITLE_H + n.h, bh * 0.012)}
            rx={Math.min(n.w, TITLE_H + n.h) * 0.08}
            fill={KIND_DOT[n.kind]}
            opacity={n.id === selectedId ? 1 : 0.55}
            stroke={n.id === selectedId ? "#ffffff" : "none"}
            strokeWidth={bw * 0.004}
          />
        ))}
        <rect
          x={vp.x}
          y={vp.y}
          width={vp.w}
          height={vp.h}
          fill="rgba(94,169,184,0.12)"
          stroke="var(--accent)"
          strokeWidth={bw * 0.006}
        />
      </svg>
    </div>
  );
}

interface PaletteAction {
  label: string;
  hint: string;
  run: () => void;
}

/* 命令面板：搜索节点（标题/文本/提示词/类型/编号）回车或点击
 * 定位选中；不输入时列常用动作。键盘上下+回车，Esc 关闭。 */
function CommandPalette({
  nodes,
  actions,
  onPickNode,
  onClose,
}: {
  nodes: NodeT[];
  actions: PaletteAction[];
  onPickNode: (n: NodeT) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const q = query.trim().toLowerCase();
  const matchedActions = actions.filter(
    (a) => !q || fuzzyMatch(q, `${a.label} ${a.hint}`),
  );
  const matchedNodes = nodes
    .filter((n) => {
      if (!q) return false;
      const hay =
        `${nodeLabel(n)} ${KIND_LABEL[n.kind]}节点 ${n.id} ${n.title} ${n.prompt} ${n.content}`.toLowerCase();
      return q.split(/\s+/).every((part) => fuzzyMatch(part, hay));
    })
    .slice(0, 30);
  const items: { key: string; label: string; sub: string; run: () => void }[] =
    [
      ...matchedActions.map((a) => ({
        key: `action-${a.label}`,
        label: a.label,
        sub: a.hint,
        run: a.run,
      })),
      ...matchedNodes.map((n) => ({
        key: `node-${n.id}`,
        label: `${KIND_LABEL[n.kind]} · ${nodeLabel(n)}`,
        sub: collapseSummary(n.prompt.trim() || n.content, 60) || "定位到这个节点",
        run: () => onPickNode(n),
      })),
    ];
  const activeItem = items[Math.min(active, Math.max(0, items.length - 1))];
  return (
    <div
      className="fixed inset-0 z-[80] bg-black/50 px-3 pt-[10dvh]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板：搜索节点或常用动作"
        className="mx-auto w-full max-w-lg overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((v) => Math.min(v + 1, items.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((v) => Math.max(v - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (activeItem) {
                onClose();
                activeItem.run();
              }
            } else if (e.key === "Escape") {
              onClose();
            }
          }}
          placeholder="搜索节点标题 / 文本 / 类型，或输入动作…"
          aria-label="搜索节点或动作"
          className="w-full border-b border-[var(--border)] bg-transparent px-4 py-3 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
        />
        <div className="max-h-[52dvh] overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <p className="px-3 py-4 text-sm text-[var(--dim)]">
              没找到匹配的节点或动作，换个关键词试试。
            </p>
          ) : (
            items.map((item, i) => (
              <button
                key={item.key}
                type="button"
                aria-label={item.label}
                onMouseEnter={() => setActive(i)}
                onClick={() => {
                  onClose();
                  item.run();
                }}
                className={`block w-full rounded px-3 py-2 text-left ${
                  i === Math.min(active, items.length - 1)
                    ? "bg-[var(--surface-alt)]"
                    : ""
                }`}
              >
                <span className="block truncate text-sm text-[var(--text)]">
                  {item.label}
                </span>
                <span className="block truncate text-xs text-[var(--dim)]">
                  {item.sub}
                </span>
              </button>
            ))
          )}
        </div>
        <p className="border-t border-[var(--border)] px-4 py-2 text-[11px] text-[var(--dim)]">
          ↑↓ 选择 · 回车执行/定位 · Esc 关闭 · Ctrl/⌘+K 打开
        </p>
      </div>
    </div>
  );
}

function StoryboardPanel({
  rows,
  edges,
  projectName,
  onPick,
  onClose,
  onEnqueue,
  initialView,
}: {
  rows: StoryRow[];
  edges?: EdgeT[];
  projectName: string;
  onPick: (n: NodeT) => void;
  onClose: () => void;
  onEnqueue?: (ids: number[]) => void;
  initialView?: "swim" | "storyboard" | "node";
}) {
  const [picked, setPicked] = useState<number[]>([]);
  const [viewMode, setViewMode] = useState<"swim" | "storyboard" | "node">(initialView ?? "swim");
  /* 泳道（2027-01-01 信息架构）：逐镜一行「资产标签 → 分镜图 →
     视频 → 配音」，资产与分镜解耦成标签引用，不铺满屏实线；
     点任意一格跳回画布该节点（画布连线默认只显当前链路）。 */
  const swim = (() => {
    const byId = new Map(rows.map((r) => [r.node.id, r.node]));
    const shotKeyOf = (n: NodeT): string | null => {
      const st = parseSettings(n);
      if (st["shot"]) return `ep${st["lazyEpisode"] ?? ""}-shot${st["shot"]}`;
      const m = n.title.match(/第(\d+)集镜(\d+)|镜(\d+)/);
      if (m) return `ep${m[1] ?? ""}-shot${m[2] ?? m[3] ?? ""}`;
      return null;
    };
    const lanes = new Map<string, { key: string; label: string; image?: NodeT; video?: NodeT; audio?: NodeT; assets: NodeT[] }>();
    const loose: NodeT[] = [];
    for (const r of rows) {
      const n = r.node;
      const st = parseSettings(n);
      const role = st["lazyRole"] ?? "";
      const key = shotKeyOf(n);
      if (!key || role === "asset" || n.title.trim().startsWith("资产·")) { loose.push(n); continue; }
      const lane = lanes.get(key) ?? { key, label: key.replace(/^ep(\d+)-shot(\d+)$/, "第$1集镜$2").replace(/^-shot/, "镜"), assets: [] };
      if (n.kind === "image" && !lane.image) lane.image = n;
      else if (n.kind === "video" && !lane.video) lane.video = n;
      else if (n.kind === "audio" && !lane.audio) lane.audio = n;
      else loose.push(n);
      lanes.set(key, lane);
    }
    for (const lane of lanes.values()) {
      const target = lane.image ?? lane.video;
      if (!target) continue;
      lane.assets = (edges ?? [])
        .filter((e) => e.toNodeId === target.id)
        .map((e) => byId.get(e.fromNodeId))
        .filter((n): n is NodeT => Boolean(n) && n!.kind === "image" &&
          (parseSettings(n!)["lazyRole"] === "asset" || n!.title.trim().startsWith("资产·") || Boolean(parseSettings(n!)["assetType"])));
    }
    return { lanes: [...lanes.values()], loose };
  })();
  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="分镜表"
        className="flex max-h-[92dvh] w-full max-w-4xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 basis-full truncate text-sm font-semibold text-[var(--text)] sm:flex-1 sm:basis-auto">
            分镜表{projectName ? ` · ${projectName}` : ""}（{rows.length} 个节点）
          </h2>
          <div className="flex rounded-full border border-[var(--border)] p-0.5" role="group" aria-label="泳道与分镜表与Node视图切换">
            <button type="button" aria-label="泳道视图：逐镜资产到分镜图到视频" aria-pressed={viewMode === "swim"}
              onClick={() => setViewMode("swim")}
              className={`rounded-full px-2.5 py-1 text-xs ${viewMode === "swim" ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "text-[var(--dim)]"}`}>
              泳道
            </button>
            <button type="button" aria-label="Storyboard分镜视图" aria-pressed={viewMode === "storyboard"}
              onClick={() => setViewMode("storyboard")}
              className={`rounded-full px-2.5 py-1 text-xs ${viewMode === "storyboard" ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "text-[var(--dim)]"}`}>
              Storyboard
            </button>
            <button type="button" aria-label="Node节点视图" aria-pressed={viewMode === "node"}
              onClick={() => setViewMode("node")}
              className={`rounded-full px-2.5 py-1 text-xs ${viewMode === "node" ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "text-[var(--dim)]"}`}>
              Node
            </button>
          </div>
          {onEnqueue ? (
            <button
              type="button"
              aria-label="把分镜表勾选的节点预估并加入批量队列"
              disabled={picked.length === 0}
              onClick={() => onEnqueue(picked)}
              className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-text)] disabled:opacity-40"
            >
              加入批量队列（{picked.length}）
            </button>
          ) : null}
          <button
            type="button"
            aria-label="导出分镜表为 CSV 文件"
            onClick={() => exportStoryboard(rows, projectName, "csv")}
            className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] hover:bg-[var(--surface-alt)]"
          >
            导出 CSV
          </button>
          <button
            type="button"
            aria-label="导出分镜表为 Markdown 文件"
            onClick={() => exportStoryboard(rows, projectName, "md")}
            className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] hover:bg-[var(--surface-alt)]"
          >
            导出 Markdown
          </button>
          <button
            type="button"
            aria-label="关闭分镜表"
            onClick={onClose}
            className="rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <p className="px-4 pt-2 text-[11px] text-[var(--dim)]">
          {viewMode === "swim"
            ? "泳道：逐镜一行，资产是标签引用（不铺连线），点任意一格跳回画布该镜链路；手机默认看这个，不看蜘蛛网。"
            : "按连线顺序（上游在前）排列，点任意一行跳回画布对应节点；导出的文件与这张表一致。"}
        </p>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {rows.length === 0 ? (
            <p className="px-3 py-6 text-sm text-[var(--dim)]">
              这个项目还没有图片、视频、文本或音频节点，先在画布上建几个节点再来看分镜表。
            </p>
          ) : viewMode === "swim" ? (
            <div className="space-y-2 px-2 py-1">
              {swim.loose.length > 0 ? (
                <div className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-2">
                  <p className="text-[11px] font-medium text-[var(--dim)]">资产库 / 其他节点（标签引用，与分镜解耦，不铺线）</p>
                  <div className="mt-1.5 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                    {swim.loose.slice(0, 60).map((n) => (
                      <button key={n.id} type="button" aria-label={`定位到节点 ${nodeLabel(n)}`}
                        onClick={() => onPick(n)}
                        className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text)] hover:bg-[var(--surface-alt)]">
                        {KIND_LABEL[n.kind]}·{nodeLabel(n)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {swim.lanes.length === 0 ? (
                <p className="px-3 py-6 text-sm text-[var(--dim)]">还没有带镜号的分镜节点（标题含「第N集镜M」或懒人分镜），先切到分镜表看全部节点。</p>
              ) : swim.lanes.map((lane) => (
                <div key={lane.key} className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-2">
                  <p className="text-xs font-semibold text-[var(--text)]">{lane.label}
                    <span className="ml-2 font-normal text-[var(--dim)]">
                      {lane.image ? (lane.image.mediaUrl ? "分镜图✓" : "分镜图待生成") : "无分镜图"} · {lane.video ? (lane.video.mediaUrl ? "视频✓" : "视频待生成") : "无视频"} · {lane.audio ? (lane.audio.mediaUrl ? "配音✓" : "配音待生成") : "无配音"}
                    </span>
                  </p>
                  <div className="mt-2 flex items-stretch gap-2 overflow-x-auto pb-1">
                    <div className="flex w-[76px] shrink-0 flex-col gap-1 sm:w-28">
                      <span className="text-[10px] text-[var(--dim)]">资产（≤4）</span>
                      {lane.assets.length ? lane.assets.map((a) => (
                        <button key={a.id} type="button" aria-label={`定位到资产 ${nodeLabel(a)}`}
                          onClick={() => onPick(a)}
                          className="truncate rounded-full border border-[var(--border)] px-2 py-0.5 text-left text-[11px] text-[var(--text)] hover:bg-[var(--surface-alt)]">
                          {nodeLabel(a).replace(/^资产·/, "")}
                        </button>
                      )) : <span className="text-[11px] text-[var(--dim)]">未挂资产</span>}
                    </div>
                    <span aria-hidden="true" className="self-center text-[var(--dim)]">→</span>
                    {([["分镜图", lane.image], ["视频", lane.video], ["配音", lane.audio]] as const).map(([label, n]) => (
                      <div key={label} className="flex w-[76px] shrink-0 flex-col gap-1 sm:w-28">
                        <span className="text-[10px] text-[var(--dim)]">{label}</span>
                        {n ? (
                          <button type="button" aria-label={`定位到${lane.label}${label} ${nodeLabel(n)}`}
                            onClick={() => onPick(n)}
                            className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] text-left">
                            {n.kind === "image" && n.mediaUrl ? (
                              <MediaImg url={n.mediaUrl} alt={`${nodeLabel(n)} 缩略图`} className="h-16 w-full object-cover" />
                            ) : n.kind === "video" && n.mediaUrl ? (
                              <MediaVideo url={n.mediaUrl} muted playsInline preload="metadata" aria-label={`${nodeLabel(n)} 缩略图`} className="h-16 w-full object-cover" />
                            ) : (
                              <span className="grid h-16 place-items-center px-1 text-center text-[11px] text-[var(--dim)]">{storyStatusLabel(n)}</span>
                            )}
                            <span className="block truncate px-1.5 py-1 text-[11px] text-[var(--text)]">{nodeLabel(n)}</span>
                          </button>
                        ) : <span className="grid h-16 place-items-center rounded-[var(--radius)] border border-dashed border-[var(--border)] text-[11px] text-[var(--dim)]">无</span>}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : viewMode === "node" ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {rows.map((r) => (
                <button key={r.node.id} type="button"
                  aria-label={`Node视图定位到节点 ${nodeLabel(r.node)}`}
                  onClick={() => onPick(r.node)}
                  className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-2 text-left">
                  {r.node.kind === "image" && r.node.mediaUrl ? (
                    <MediaImg url={r.node.mediaUrl} alt={`${nodeLabel(r.node)} 缩略图`} className="h-20 w-full rounded object-cover" />
                  ) : (
                    <span className="grid h-20 place-items-center rounded text-xs text-[var(--dim)]" style={{ background: "var(--surface-alt)" }}>
                      {KIND_LABEL[r.node.kind]}
                    </span>
                  )}
                  <span className="mt-1 block truncate text-xs font-medium text-[var(--text)]">
                    {r.index}. {nodeLabel(r.node)}
                  </span>
                  <span className="block truncate text-[11px] text-[var(--dim)]">{r.node.status}</span>
                </button>
              ))}
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="text-xs text-[var(--dim)]">
                  <th className="px-2 py-1.5 font-medium">勾选</th>
                  <th className="px-2 py-1.5 font-medium">序号</th>
                  <th className="hidden px-2 py-1.5 font-medium sm:table-cell">
                    缩略图
                  </th>
                  <th className="px-2 py-1.5 font-medium">类型</th>
                  <th className="px-2 py-1.5 font-medium">标题</th>
                  <th className="hidden px-2 py-1.5 font-medium md:table-cell">
                    提示词/台词摘要
                  </th>
                  <th className="px-2 py-1.5 font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.node.id}
                    onClick={() => onPick(r.node)}
                    className="cursor-pointer border-t border-[var(--border)]/60 hover:bg-[var(--surface-alt)]"
                    aria-label={`定位到节点 ${nodeLabel(r.node)}`}
                  >
                    <td
                      className="px-2 py-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        aria-label={`勾选分镜节点 ${nodeLabel(r.node)} 加入批量队列`}
                        checked={picked.includes(r.node.id)}
                        onChange={(e) =>
                          setPicked((prev) =>
                            e.target.checked
                              ? [...prev, r.node.id]
                              : prev.filter((x) => x !== r.node.id),
                          )
                        }
                        className="size-4"
                      />
                    </td>
                    <td className="px-2 py-2 text-[var(--dim)]">{r.index}</td>
                    <td className="hidden px-2 py-2 sm:table-cell">
                      {r.node.kind === "image" && r.node.mediaUrl ? (
                        <MediaImg
                          url={r.node.mediaUrl}
                          alt={`${nodeLabel(r.node)} 缩略图`}
                          className="h-10 w-16 rounded object-cover"
                        />
                      ) : r.node.kind === "video" && r.node.mediaUrl ? (
                        <MediaVideo
                          url={r.node.mediaUrl}
                          muted
                          playsInline
                          preload="metadata"
                          aria-label={`${nodeLabel(r.node)} 缩略图`}
                          className="h-10 w-16 rounded object-cover"
                        />
                      ) : (
                        <span
                          className="grid h-10 w-16 place-items-center rounded text-[11px] text-[var(--dim)]"
                          style={{ background: "var(--surface-alt)" }}
                        >
                          {KIND_LABEL[r.node.kind]}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 text-[var(--text)]">
                      <span
                        className="mr-1.5 inline-block size-2 rounded-full align-middle"
                        style={{ background: KIND_DOT[r.node.kind] }}
                        aria-hidden="true"
                      />
                      {KIND_LABEL[r.node.kind]}
                    </td>
                    <td className="max-w-44 px-2 py-2 text-[var(--text)]">
                      <span className="block truncate">
                        {nodeLabel(r.node)}
                        {r.node.hasFinalTake ? (
                          <span className="ml-1.5 rounded-full bg-[var(--accent)]/25 px-1.5 py-0.5 text-[10px] text-[var(--text)]">
                            定版
                          </span>
                        ) : null}
                      </span>
                      <span className="block truncate text-xs text-[var(--dim)] md:hidden">
                        {r.summary}
                      </span>
                    </td>
                    <td className="hidden max-w-72 px-2 py-2 text-xs leading-5 text-[var(--dim)] md:table-cell">
                      {r.summary || "—"}
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 text-xs text-[var(--dim)]">
                      {storyStatusLabel(r.node)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

function PreflightPanel({
  issues,
  nodeCount,
  onPick,
  onClose,
  onRetryFailedImages,
  onAutoFix,
}: {
  issues: PreflightIssue[];
  nodeCount: number;
  onPick: (nodeId: number) => void;
  onClose: () => void;
  /* 四层治理一键修复：参考瘦身连线+避坑改镜+画风基底条款，
     返回结果说明。 */
  onAutoFix?: () => Promise<string>;
  /* 失败图片一键重试：逐个生成、逐个成功逐个清失败状态，
     体检计数随节点状态实时减少。返回成功/失败数。 */
  onRetryFailedImages?: (
    nodeIds: number[],
    onProgress: (done: number, total: number) => void,
  ) => Promise<{ ok: number; fail: number }>;
}) {
  /* 重试前报具体通道：拉生图供应商清单，按与服务端相同的免费
     判定列出候选顺序，额度耗尽标记的明示跳过。 */
  const providersQ = useQuery({
    queryKey: ["jj-providers"],
    queryFn: () => api.jjListProviders({}),
    staleTime: 30000,
  });
  const freePlan = useMemo(() => {
    const imgs = (providersQ.data?.providers ?? []).filter(
      (p) => p.channel === "image" && p.enabled && (p.hasKey || p.keyless) && !p.fallbackOnly,
    );
    const isFree = (p: (typeof imgs)[number]) =>
      /免费|free/i.test(`${p.name} ${p.note.replace(/【额度耗尽[^】]*】/g, "")}`) ||
      /:free$/i.test(p.model.trim()) ||
      /cogview-3-flash|kwai-kolors\/kolors|agnes-image/i.test(p.model) ||
      p.baseUrl.includes("api-inference.modelscope.cn");
    const exhausted = imgs.filter((p) => p.note.includes("【额度耗尽"));
    const candidates = imgs.filter(
      (p) => isFree(p) && !p.note.includes("【额度耗尽"),
    );
    return { candidates, exhausted };
  }, [providersQ.data]);
  const [ignored, setIgnored] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [retrying, setRetrying] = useState("");
  const [retryNote, setRetryNote] = useState("");
  /* 同因合并：去掉「节点名」后的文本相同即一组，26 条同因
     402 只显示一组+计数，不再刷屏。 */
  const groups = useMemo(() => {
    const map = new Map<string, PreflightIssue[]>();
    for (const issue of issues) {
      const cause =
        issue.cause ?? issue.text.replace(/^「[^」]*」/, "").trim();
      const key = `${issue.level}|${issue.kind ?? ""}|${cause}`;
      map.set(key, [...(map.get(key) ?? []), issue]);
    }
    return [...map.entries()].map(([key, items]) => ({ key, items }));
  }, [issues]);
  const visible = groups.filter((g) => !ignored.has(g.key));
  const visibleCount = visible.reduce((n, g) => n + g.items.length, 0);
  const errors = visible.reduce(
    (n, g) => n + g.items.filter((i) => i.level === "error").length,
    0,
  );
  const warns = visibleCount - errors;
  const toggle = (
    set: Set<string>,
    apply: (s: Set<string>) => void,
    key: string,
  ) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    apply(next);
  };
  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="生成前体检报告"
        className="flex max-h-[92dvh] w-full max-w-2xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text)]">
            生成前体检
            {visibleCount > 0
              ? ` · ${errors} 个问题${warns > 0 ? `、${warns} 个提醒` : ""}${groups.length > 1 ? `（合并为 ${visible.length} 组）` : ""}`
              : ""}
          </h2>
          <button
            type="button"
            aria-label="关闭体检报告"
            onClick={onClose}
            className="rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          {visibleCount === 0 ? (
            <p className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-5 text-sm leading-6 text-[var(--text)]">
              {retryNote ||
                `体检通过：检查了 ${nodeCount} 个节点，提示词、@ 引用、参考图数量、台词长度、失败状态和外部通道配置都没发现问题，可以放心生成。`}
            </p>
          ) : (
            <>
              <p className="px-1 pb-2 text-[11px] text-[var(--dim)]">
                同类问题已合并成组。点节点名定位；失败图片可一键换免费通道批量重试，成功一个清一个，计数实时减少。
              </p>
              {onAutoFix ? (
                <div className="px-1 pb-2">
                  <button
                    type="button"
                    aria-label="自动修复：参考瘦身连线、多人暗光近景改镜、半写实改风格化基底"
                    disabled={retrying !== ""}
                    onClick={() => {
                      setRetrying("autofix");
                      setRetryNote("自动修复中：参考瘦身（角色≤2+场景1+道具1）+避坑改镜+画风基底…");
                      void onAutoFix()
                        .then((msg) => setRetryNote(msg))
                        .catch((e: unknown) => setRetryNote(`自动修复失败：${e instanceof Error ? e.message : String(e)}`))
                        .finally(() => setRetrying(""));
                    }}
                    className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                  >
                    {retrying === "autofix" ? "修复中…" : "自动修复（参考瘦身/避坑改镜/画风基底）"}
                  </button>
                </div>
              ) : null}
              {retryNote ? (
                <p role="status" className="whitespace-pre-line px-1 pb-2 text-sm text-[var(--text)]">
                  {retryNote}
                </p>
              ) : null}
              <ul className="space-y-1.5">
                {visible.map(({ key, items }) => {
                  const first = items[0] as PreflightIssue;
                  const cause =
                    first.cause ??
                    first.text.replace(/^「[^」]*」/, "").trim();
                  const isFailedImages = first.kind === "failed-image";
                  const open = expanded.has(key) || items.length === 1;
                  return (
                    <li
                      key={key}
                      className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-2.5"
                    >
                      <div className="flex items-start gap-2">
                        <span
                          className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            first.level === "error"
                              ? "bg-red-500/20 text-red-300"
                              : "bg-amber-500/20 text-amber-300"
                          }`}
                        >
                          {first.level === "error" ? "问题" : "提醒"}
                          {items.length > 1 ? ` ×${items.length}` : ""}
                        </span>
                        <span className="min-w-0 flex-1 text-sm leading-6 text-[var(--text)]">
                          {items.length > 1
                            ? `${items.length} 个节点同因：${cause}`
                            : first.text}
                        </span>
                      </div>
                      {isFailedImages ? (
                        <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                          {freePlan.candidates.length > 0
                            ? `重试将依次用免费通道：${freePlan.candidates.map((p) => `${p.name}（${p.model}，免费）`).join(" → ")}。${freePlan.exhausted.length > 0 ? `已跳过额度耗尽：${freePlan.exhausted.map((p) => p.name).join("、")}。` : ""}付费/未知价通道不调用。`
                            : "当前没有可用的免费生图通道（免费供应商未启用或没填 Key），重试会如实报错；先到「外部模型」确认智谱 cogview-3-flash / Agnes 等免费供应商。"}
                        </p>
                      ) : null}
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {isFailedImages && onRetryFailedImages ? (
                          <button
                            type="button"
                            aria-label={`换免费通道重试全部 ${items.length} 个失败图片节点`}
                            disabled={retrying !== ""}
                            onClick={() => {
                              const ids = items.map((i) => i.nodeId);
                              setRetryNote(
                                `将用免费生图通道重试 ${ids.length} 个失败节点（额度耗尽的供应商自动跳过，付费通道不调用），逐个生成、成功即清失败状态…`,
                              );
                              setRetrying(key);
                              void onRetryFailedImages(ids, (done, total) =>
                                setRetryNote(
                                  `免费通道重试中：已处理 ${done}/${total}，成功的已清除失败状态…`,
                                ),
                              )
                                .then(({ ok, fail }) =>
                                  setRetryNote(
                                    fail === 0
                                      ? `已清理 ${ok} 个失败节点，体检该组自动消失。`
                                      : `重试完成：成功并清理 ${ok} 个，仍失败 ${fail} 个（看节点上的新错误说明）。`,
                                  ),
                                )
                                .catch((e: unknown) =>
                                  setRetryNote(
                                    `批量重试中断：${e instanceof Error ? e.message : String(e)}`,
                                  ),
                                )
                                .finally(() => setRetrying(""));
                            }}
                            className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                          >
                            {retrying === key
                              ? "重试中…"
                              : `换免费通道重试全部（${items.length}）`}
                          </button>
                        ) : null}
                        {items.length > 1 ? (
                          <button
                            type="button"
                            aria-label={`${open ? "收起" : "展开"}本组 ${items.length} 个节点`}
                            onClick={() => toggle(expanded, setExpanded, key)}
                            className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                          >
                            {open ? "收起节点" : `展开 ${items.length} 个节点`}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          aria-label="忽略本组问题"
                          onClick={() => toggle(ignored, setIgnored, key)}
                          className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--dim)]"
                        >
                          忽略本组
                        </button>
                      </div>
                      {open ? (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {items.map((issue) => (
                            <button
                              key={issue.nodeId}
                              type="button"
                              aria-label={`定位到问题节点：${issue.text}`}
                              onClick={() => onPick(issue.nodeId)}
                              className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text)] hover:bg-[var(--surface-alt)]"
                            >
                              {issue.label ?? issue.text.slice(0, 24)}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* 局部涂抹重绘（2027-01-01）：在图上涂抹选区 + 描述要改成
   什么。现有编辑通道没有像素级 mask 接口，选区以位置范围
   描述喂给编辑通道（界面如实明示），原图不动、新节点承接。 */
function MaskPainter({
  node,
  onClose,
  onSubmit,
}: {
  node: NodeT;
  onClose: () => void;
  onSubmit: (regionDesc: string, change: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const painting = useRef(false);
  const bounds = useRef<{ minX: number; minY: number; maxX: number; maxY: number } | null>(null);
  const [change, setChange] = useState("");
  const [painted, setPainted] = useState(false);
  const paint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((e.clientY - rect.top) / rect.height) * canvas.height;
    const g = canvas.getContext("2d");
    if (!g) return;
    g.fillStyle = "rgba(94,169,184,0.55)";
    g.beginPath();
    g.arc(x, y, 26, 0, Math.PI * 2);
    g.fill();
    const b = bounds.current ?? { minX: x, minY: y, maxX: x, maxY: y };
    b.minX = Math.min(b.minX, x); b.minY = Math.min(b.minY, y);
    b.maxX = Math.max(b.maxX, x); b.maxY = Math.max(b.maxY, y);
    bounds.current = b;
    setPainted(true);
  };
  const regionDesc = () => {
    const canvas = canvasRef.current;
    const b = bounds.current;
    if (!canvas || !b) return "画面中央区域";
    const px = (v: number, total: number) => Math.round((v / total) * 100);
    const cx = px((b.minX + b.maxX) / 2, canvas.width);
    const cy = px((b.minY + b.maxY) / 2, canvas.height);
    const horiz = cx < 36 ? "左侧" : cx > 64 ? "右侧" : "中央";
    const vert = cy < 36 ? "上方" : cy > 64 ? "下方" : "中部";
    return `画面${vert}${horiz}区域（横向约 ${px(b.minX, canvas.width)}%–${px(b.maxX, canvas.width)}%，纵向约 ${px(b.minY, canvas.height)}%–${px(b.maxY, canvas.height)}%）`;
  };
  return (
    <div className="fixed inset-0 z-[95] overflow-y-auto bg-black/70 p-3" role="dialog" aria-label="局部涂抹重绘">
      <div className="mx-auto max-w-xl rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-[var(--text)]">
        <p className="font-bold">局部涂抹重绘：{node.title || "图片"}</p>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          在图上涂抹要改的区域，再写要改成什么。现有编辑通道没有像素级 mask，选区会以位置范围描述喂给通道；原图不动，结果落右侧新节点对比。免费编辑通道优先，付费先在体检报价确认。
        </p>
        <div className="relative mt-3 overflow-hidden rounded-[var(--radius)] border border-[var(--border)]">
          {node.mediaUrl ? <img src={node.mediaUrl} alt={node.title || "待涂抹图片"} className="block w-full" /> : null}
          <canvas
            ref={canvasRef}
            width={640}
            height={800}
            aria-label="涂抹选区画布"
            className="absolute inset-0 h-full w-full touch-none"
            onPointerDown={(e) => { painting.current = true; paint(e); }}
            onPointerMove={(e) => { if (painting.current) paint(e); }}
            onPointerUp={() => { painting.current = false; }}
            onPointerLeave={() => { painting.current = false; }}
          />
        </div>
        <label className="mt-3 block text-sm font-semibold" htmlFor="mask-change">涂抹区域要改成什么</label>
        <input id="mask-change" aria-label="涂抹区域要改成什么" value={change}
          onChange={(e) => setChange(e.target.value)}
          placeholder="如：把这块改成一盏亮着的纸灯笼"
          className="mt-1 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)]" />
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" aria-label="开始局部重绘" disabled={!painted || !change.trim()}
            className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold disabled:opacity-50"
            onClick={() => onSubmit(regionDesc(), change.trim())}>
            开始局部重绘
          </button>
          <button type="button" aria-label="清除涂抹" className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
            onClick={() => {
              const c = canvasRef.current;
              c?.getContext("2d")?.clearRect(0, 0, c.width, c.height);
              bounds.current = null; setPainted(false);
            }}>
            清除涂抹
          </button>
          <button type="button" aria-label="取消涂抹重绘" className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm" onClick={onClose}>
            取消
          </button>
        </div>
        {!painted ? <p className="mt-2 text-xs text-[var(--dim)]">先在图上涂抹一块区域。</p> : null}
      </div>
    </div>
  );
}

function Canvas({
  projectId,
  rotated = false,
  onOpenProject,
  onOpenVideoBreakdown,
  focusNodeId = null,
}: {
  projectId: number;
  /* 资产库跨项目定位：切到资产所属项目并聚焦该节点。 */
  onOpenProject?: (projectId: number, nodeId: number) => void;
  /* 视频链接拆解模仿入口（画布工具栏）：带当前项目可落回本画布。 */
  onOpenVideoBreakdown?: (projectId: number) => void;
  focusNodeId?: number | null;
  /* 手机横屏（根 App 的旋转状态）：为真时指针坐标要先换算
     （见 boardXY / boardDelta），横屏里拖画布才是横屏方向。 */
  rotated?: boolean;
}) {
  const queryClient = useQueryClient();
  const project = useQuery({
    queryKey: ["jj-project", projectId],
    queryFn: () => api.jjGetProject({ id: projectId }),
    /* 闪退修复：大项目数据离开画布 60 秒后释放，不常驻内存。 */
    gcTime: 60_000,
    /* SPEED (owner 2026-11-19, both canvases alike): 1s while a
     * node is generating, down from 3s — a landed product lights
     * its node within about a second. */
    /* 闪退修复（2027-01-01）：整项目全量轮询 1 秒一发，节点多时
       安卓 WebView 渲染进程吃不消。2.5 秒仍能及时亮节点。 */
    refetchInterval: (query) =>
      query.state.data?.nodes.some((n) => n.status === "generating") &&
      (typeof document === "undefined" || document.visibilityState === "visible")
        ? 4000
        : false,
  });

  const [view, setView] = useState<View>({ x: 40, y: 24, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  /* 手机横屏坐标换算（作者 2026-11-18，与主画布同款）：整个空间被
   * 根 App 的旋转框转了 90° 后，client 坐标还活在物理视口坐标系，
   * 画布坐标活在框内坐标系，差一个 90° 旋转——框内坐标 =
   * (clientY − rect.top, rect.right − clientX)，增量 (dx, dy) →
   * (dy, −dx)。未旋转时恒等，竖屏与桌面不变。手势监听是 effect
   * 闭包，所以状态放 ref 里读。 */
  const rotatedRef = useRef(rotated);
  rotatedRef.current = rotated;
  const boardXY = (clientX: number, clientY: number, rect: DOMRect | null) =>
    rotatedRef.current
      ? { x: clientY - (rect?.top ?? 0), y: (rect?.right ?? 0) - clientX }
      : {
          x: rect ? clientX - rect.left : clientX,
          y: rect ? clientY - rect.top : clientY,
        };
  const boardDelta = (dx: number, dy: number) =>
    rotatedRef.current ? { x: dy, y: -dx } : { x: dx, y: dy };
  const [localNodes, setLocalNodes] = useState<NodeT[] | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<number | null>(null);
  const [createMenu, setCreateMenu] = useState<{
    wx: number;
    wy: number;
    cx: number;
    cy: number;
  } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    nodeId: number;
    cx: number;
    cy: number;
  } | null>(null);
  const [confirmCtxDelete, setConfirmCtxDelete] = useState(false);
  const [confirmDeleteSel, setConfirmDeleteSel] = useState(false);
  const [edgeDrag, setEdgeDrag] = useState<{
    fromId: number;
    side: "left" | "right";
    wx: number;
    wy: number;
  } | null>(null);
  /* Optimistic connection lines (owner 2026-11-16: on release the
   * pulled line vanished for about a second before the saved line
   * appeared). A committed connection is drawn from this list the
   * instant the pointer is released and stays until the server's
   * edge list actually contains it — the handover never blinks.
   * Entries drop out when the matching edge lands in the query
   * data, when the create fails, or by a failsafe timer. */
  const [pendingEdges, setPendingEdges] = useState<
    { fromNodeId: number; toNodeId: number }[]
  >([]);
  const [uploadingId, setUploadingId] = useState<number | null>(null);
  const [boardUploading, setBoardUploading] = useState(false);
  const [notice, setNotice] = useState("");
  const [maskNode, setMaskNode] = useState<NodeT | null>(null);
  // The "视频生成中…" banner is not a free-floating message: it belongs to
  // one video node and must disappear the moment that node leaves the
  // generating state (done or error), otherwise it contradicts the node's
  // own status. Tracked separately from `notice` so other messages are
  // never auto-cleared.
  const [genNotice, setGenNotice] = useState<{
    nodeId: number;
    text: string;
  } | null>(null);
  const genNoticeSawRef = useRef(false);
  /* Collapsible canvas toolbar (owner 2026-11-16): the arrow folds
   * the bar away until only the arrow remains; clicking it again
   * unfolds the bar — the same open/close treatment as the owner's
   * own canvas rails and bottom dock. */
  const [toolbarOpen, setToolbarOpen] = useState(false);
  /* 第一批开源借鉴升级（2026-12-31）：命令面板 / 小地图 / 分镜表 /
   * 体检 / 选中节点浮动工具条的状态。纯前端，不动数据与通道。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [minimapOpen, setMinimapOpen] = useState(true);
  const [toolPanel, setToolPanel] = useState<
    "storyboard" | "preflight" | "packs" | "queue" | null
  >(null);
  /* 第二批升级状态：框选批量、并发上限、付费预估确认。 */
  const [batchSelIds, setBatchSelIds] = useState<number[]>([]);
  const [marqueeMode, setMarqueeMode] = useState(false);
  const [marqueeRect, setMarqueeRect] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const [batchConcurrency, setBatchConcurrency] = useState(2);
  const [pendingEstimate, setPendingEstimate] = useState<{
    estimate: EstimateT;
    ids: number[];
  } | null>(null);
  const [floatBusy, setFloatBusy] = useState("");
  const [trackPadOpen, setTrackPadOpen] = useState(false);
  const [trackPoints, setTrackPoints] = useState<{ x: number; y: number }[]>([]);
  const [motionAmp, setMotionAmp] = useState(50);
  /* 第三批升级状态：时间线/资产库/帮助面板、连线显示与流动
     动画开关、一键整理二次确认、移位撤销、分组改名。 */
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  /* 连线三档（2027-01-01 用户参考图定版）：默认「全部」——
     左资产右分镜、连线全量展开成网，一眼看清谁连谁（生成时
     参考门禁仍裁剪，显示全量不等于喂全量）。点按钮循环
     全部→链路（只显选中节点上下游）→关，选择按项目记住。 */
  const [edgeMode, setEdgeMode] = useState<"focus" | "all" | "off">(() => {
    try {
      const saved = localStorage.getItem(`jiuwei.edgeMode.v2.${projectId}`);
      if (saved === "focus" || saved === "all" || saved === "off")
        return saved;
    } catch { /* 存不了就默认全部 */ }
    return "all";
  });
  const applyEdgeMode = (m: "focus" | "all" | "off") => {
    setEdgeMode(m);
    try {
      localStorage.setItem(`jiuwei.edgeMode.v2.${projectId}`, m);
    } catch { /* 记不住不影响本次 */ }
  };
  const cycleEdgeMode = () =>
    applyEdgeMode(
      edgeMode === "all" ? "focus" : edgeMode === "focus" ? "off" : "all",
    );
  const [flowAnim, setFlowAnim] = useState(false);
  const [confirmTidy, setConfirmTidy] = useState(false);
  const [undoMoves, setUndoMoves] = useState<{
    label: string;
    moves: { id: number; x: number; y: number }[];
  } | null>(null);
  const [groupRename, setGroupRename] = useState<{
    id: number;
    name: string;
  } | null>(null);
  const [gridMenuOpen, setGridMenuOpen] = useState(false);
  /* 画布专业版状态（2027-01-02）：节点库抽屉、拖拽参考线、
     最近使用类型、空格平移、队列中断开关、只重跑变化付费确认、
     撤销/重做历史栈（移位/拉伸/建删节点/连线）。 */
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [helperLines, setHelperLines] = useState<HelperLine[]>([]);
  const [recentKinds, setRecentKinds] = useState<Kind[]>(() => {
    try {
      const raw = localStorage.getItem("jiuwei.recentKinds");
      const arr = raw ? (JSON.parse(raw) as string[]) : [];
      return arr.filter((k): k is Kind =>
        ["text", "image", "video", "audio", "stage3d", "search"].includes(k),
      );
    } catch {
      return [];
    }
  });
  const rememberKind = (kind: Kind) => {
    setRecentKinds((prev) => {
      const next = [kind, ...prev.filter((k) => k !== kind)].slice(0, 4);
      try {
        localStorage.setItem("jiuwei.recentKinds", JSON.stringify(next));
      } catch { /* 记不住不影响使用 */ }
      return next;
    });
  };
  const spacePanRef = useRef(false);
  const [spacePan, setSpacePan] = useState(false);
  const queueHaltRef = useRef(false);
  const [queueHalted, setQueueHalted] = useState(false);
  const [pendingRerun, setPendingRerun] = useState<{
    estimate: EstimateT;
    nodeIds?: number[];
  } | null>(null);
  type HistoryEntry =
    | { type: "moves"; label: string; before: { id: number; x: number; y: number }[]; after: { id: number; x: number; y: number }[] }
    | { type: "resize"; id: number; before: { x: number; y: number; w: number; h: number }; after: { x: number; y: number; w: number; h: number } }
    | { type: "node-create"; id: number; snapshot: { kind: Kind; x: number; y: number; w: number; h: number; title: string; prompt: string; content: string; settingsJson: string } }
    | { type: "node-delete"; tokens: number[] }
    | { type: "edge-create"; fromNodeId: number; toNodeId: number }
    | { type: "edge-delete"; fromNodeId: number; toNodeId: number; label: string; styleJson: string };
  const historyRef = useRef<{ undo: HistoryEntry[]; redo: HistoryEntry[] }>({
    undo: [],
    redo: [],
  });
  const [, setHistoryTick] = useState(0);
  const historySuppressRef = useRef(false);
  const pushHistory = (entry: HistoryEntry) => {
    if (historySuppressRef.current) return;
    historyRef.current.undo.push(entry);
    if (historyRef.current.undo.length > 80) historyRef.current.undo.shift();
    historyRef.current.redo = [];
    setHistoryTick((v) => v + 1);
  };
  const [boardSize, setBoardSize] = useState({ w: 800, h: 600 });
  /* 体检要看外部四通道配没配好：与节点下拉共用同一查询键缓存，
   * 只读地址/模型名/有没有 Key，不碰 Key 本身。 */
  const extSettings = useQuery({
    queryKey: ["jj-api-settings"],
    queryFn: () => api.jjGetApiSettings({}),
  });
  /* 角色包（生成时带参考图）与批量任务（队列执行器）共用缓存键。 */
  const packsQuery = useQuery({
    queryKey: ["jj-packs"],
    queryFn: () => api.jjListCharacterPacks({}),
  });
  const batchTasksQuery = useQuery({
    queryKey: ["jj-batch", projectId],
    queryFn: () => api.jjListBatchTasks({ projectId }),
    refetchInterval: (q) =>
      q.state.data?.tasks.some((t) => t.status === "queued" || t.status === "running") &&
      (typeof document === "undefined" || document.visibilityState === "visible")
        ? 5000
        : false,
  });
  /* 资产库的项目筛选清单：只在打开资产库时才拉，首屏不预拉。 */
  const assetProjectsQuery = useQuery({
    queryKey: ["jj-projects"],
    queryFn: () => api.jjListProjects({}),
    enabled: assetsOpen,
  });
  const [expand, setExpand] = useState<{
    kind: "prompt" | "media";
    nodeId: number;
  } | null>(null);
  /* Right-click download menu in the enlarged media view (owner
   * 2026-11-16, same rule as the owner's own canvas): a
   * right-click on the enlarged content opens this small menu;
   * its one entry downloads it — all four kinds （图片/视频/
   * 音频/文本）; text saves as a .txt (the app webview's own
   * context menu offers no save). */
  const [mediaDlMenu, setMediaDlMenu] = useState<{
    x: number;
    y: number;
    nodeId: number;
  } | null>(null);
  /* Download feedback for the expanded media viewer (owner
   * 2026-11-19: its 下载 button must visibly work and really save
   * the file — the note line shows what happened). */
  const [expandDlNote, setExpandDlNote] = useState("");
  useEffect(() => {
    setExpandDlNote("");
  }, [expand]);
  const [edgeCreateMenu, setEdgeCreateMenu] = useState<{
    wx: number;
    wy: number;
    cx: number;
    cy: number;
    fromId: number;
    side: "left" | "right";
  } | null>(null);
  /* Line deletion, same as the owner's own canvas (owner 2026-11-16):
   * click a line and it turns RED with a white circle scissors badge
   * at the click point — click the scissors to cut the line; a
   * double-click / double-tap on the line cuts it directly. wx/wy
   * are world coords; the badge follows the pointer along the line
   * while the line is selected and hides shortly after the pointer
   * leaves it. */
  const [edgeScissors, setEdgeScissors] = useState<{
    id: number;
    wx: number;
    wy: number;
  } | null>(null);
  const edgeScissorsHideRef = useRef<number | null>(null);
  const cancelEdgeScissorsHide = () => {
    if (edgeScissorsHideRef.current !== null) {
      window.clearTimeout(edgeScissorsHideRef.current);
      edgeScissorsHideRef.current = null;
    }
  };
  const edgeTapRef = useRef<{
    id: number;
    t: number;
    x: number;
    y: number;
  } | null>(null);

  const boardRef = useRef<HTMLDivElement | null>(null);
  const boardFileRef = useRef<HTMLInputElement | null>(null);
  const tempEdgeRef = useRef<SVGPathElement | null>(null);
  const pendingUploadPosRef = useRef<{ x: number; y: number } | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const lastTapRef = useRef<{ t: number; x: number; y: number } | null>(null);
  const pendingConnectRef = useRef<{ id: number; side: "left" | "right" } | null>(
    null,
  );
  const draggingRef = useRef(false);

  const data = project.data;
  const nodes: NodeT[] = localNodes ?? data?.nodes ?? [];
  const edges: EdgeT[] = data?.edges ?? [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  /* 闪退修复：邻接表与 allOthers 一次预计算（useMemo），旧版每个
     节点渲染时都跑 nodes.filter + edges.some（O(n×e) 每节点一遍），
     平移/轮询每帧全量重算，安卓主线程被拖垮。 */
  const adjacency = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const others = new Map<number, NodeT[]>();
    const allOthers = new Map<number, NodeT[]>();
    for (const n of nodes) {
      others.set(n.id, []);
      allOthers.set(n.id, nodes.filter((o) => o.id !== n.id));
    }
    for (const e of edges) {
      const f = byId.get(e.fromNodeId);
      const t = byId.get(e.toNodeId);
      if (f && t) {
        others.get(f.id)?.push(t);
        others.get(t.id)?.push(f);
      }
    }
    return { others, allOthers };
  }, [nodes, edges]);
  /* Optimistic lines not yet mirrored by a real edge. A pending line
   * whose pair is already linked — in EITHER direction — is not
   * shown: the pair's one line already exists (owner 2026-11-16). */
  const pendingVisible = pendingEdges.filter(
    (p) =>
      !edges.some(
        (e) =>
          (e.fromNodeId === p.fromNodeId && e.toNodeId === p.toNodeId) ||
          (e.fromNodeId === p.toNodeId && e.toNodeId === p.fromNodeId),
      ),
  );

  useEffect(() => {
    if (!draggingRef.current) setLocalNodes(null);
  }, [data]);

  /* Retire optimistic lines whose real edge has landed. */
  useEffect(() => {
    setPendingEdges((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter(
        (p) =>
          !edges.some(
            (e) => e.fromNodeId === p.fromNodeId && e.toNodeId === p.toNodeId,
          ),
      );
      return next.length === prev.length ? prev : next;
    });
  }, [edges]);

  // Clear the video-generating banner as soon as its node finishes or
  // fails. The saw-generating guard matters: right after dispatch, the
  // cached node row can still show the pre-generation status, and the
  // banner must not be dropped before the generating state was ever seen.
  useEffect(() => {
    if (!genNotice) return;
    const n = nodes.find((x) => x.id === genNotice.nodeId);
    if (!n) {
      setGenNotice(null);
      genNoticeSawRef.current = false;
      return;
    }
    if (n.status === "generating") {
      genNoticeSawRef.current = true;
    } else if (genNoticeSawRef.current) {
      setGenNotice(null);
      genNoticeSawRef.current = false;
    }
  }, [genNotice, nodes]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-project", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
  };

  const updateNode = useMutation({
    mutationFn: (args: Parameters<typeof api.jjUpdateNode>[0]) =>
      api.jjUpdateNode(args),
    onSuccess: invalidate,
    // Blur / unmount-flush saves are fire-and-forget from the inputs' point
    // of view; without this a rejected save (e.g. over a length cap or a
    // dropped connection) looks saved but is not. Surface it instead.
    onError: (e) =>
      setNotice(
        `保存失败：${e instanceof Error ? e.message : String(e)}（修改还留在界面上，网络恢复后重新点一下别处即可再存）`,
      ),
  });
  /* 无延迟新建 / 删除 / 复制（作者 2026-11-17：所有操作都要无
     延迟、跟手，九尾也算）：先改 ["jj-project"] 缓存——点下去
     同一帧节点就出现 / 消失 / 多出一份——服务端回话后用真节点
     替换占位行；失败就把占位撤掉、把删掉的原样放回。与九尾主
     画布同一套办法。占位行用临时负数 id，字段与服务端新建的
     默认值一致（尺寸、导演台标题、视频/图片默认设置）。 */
  const jjTempRef = useRef(-1);
  const nextJjTempId = () => {
    jjTempRef.current -= 1;
    return jjTempRef.current;
  };
  const patchProjectCache = (fn: (d: ProjectData) => ProjectData) =>
    queryClient.setQueryData<ProjectData>(["jj-project", projectId], (old) =>
      old ? fn(old) : old,
    );
  const createNode = useMutation({
    mutationFn: (args: { kind: Kind; x: number; y: number }) =>
      api.jjCreateNode({ projectId, kind: args.kind, x: args.x, y: args.y }),
    onMutate: (args) => {
      const tempId = nextJjTempId();
      const isDesk = args.kind === "stage3d";
      const settings =
        args.kind === "video"
          ? { aspect: "16:9", duration: "5s", model: "Muse Video" }
          : args.kind === "image"
            ? { aspect: "16:9", model: "Muse 图片" }
            : {};
      patchProjectCache((d) => ({
        ...d,
        nodes: [
          ...d.nodes,
          {
            id: tempId,
            projectId,
            kind: args.kind,
            x: args.x,
            y: args.y,
            w: isDesk ? 380 : 300,
            h: isDesk ? 320 : 200,
            z: d.nodes.reduce((m, n) => Math.max(m, n.z), 0) + 1,
            title: isDesk ? "导演台" : "",
            prompt: "",
            content: "",
            mediaUrl: null,
            mimeType: null,
            deskVideoUrl: null,
            deskShotUrls: [],
            status: "idle" as const,
            statusNote: "",
            settingsJson: JSON.stringify(settings),
            genSeconds: null,
            fromUpload: false,
          takeCount: 0,
          hasFinalTake: false,
          timelineOrder: null,
          groupId: null,
          favorite: false,
          tags: [],
          locked: false,
          color: "",
          collapsed: false,
          },
        ],
      }));
      setSelectedId(tempId);
      return { tempId };
    },
    onSuccess: (res, args, ctx) => {
      if (ctx)
        patchProjectCache((d) => ({
          ...d,
          nodes: d.nodes.map((n) => (n.id === ctx.tempId ? res.node : n)),
        }));
      setSelectedId(res.node.id);
      rememberKind(args.kind);
      pushHistory({
        type: "node-create",
        id: res.node.id,
        snapshot: {
          kind: res.node.kind,
          x: res.node.x,
          y: res.node.y,
          w: res.node.w,
          h: res.node.h,
          title: res.node.title,
          prompt: res.node.prompt,
          content: res.node.content,
          settingsJson: res.node.settingsJson,
        },
      });
      invalidate();
    },
    onError: (_e, _args, ctx) => {
      if (ctx)
        patchProjectCache((d) => ({
          ...d,
          nodes: d.nodes.filter((n) => n.id !== ctx.tempId),
        }));
      setNotice("新建节点失败，请重试");
    },
  });
  const deleteNode = useMutation({
    mutationFn: (id: number) => api.jjDeleteNodeWithUndo({ id }),
    onMutate: (id) => {
      const prev = queryClient.getQueryData<ProjectData>([
        "jj-project",
        projectId,
      ]);
      patchProjectCache((d) => ({
        ...d,
        nodes: d.nodes.filter((n) => n.id !== id),
        edges: d.edges.filter((e) => e.fromNodeId !== id && e.toNodeId !== id),
      }));
      setSelectedId(null);
      setCtxMenu(null);
      setConfirmDeleteSel(false);
      return { prev };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev)
        queryClient.setQueryData(["jj-project", projectId], ctx.prev);
      setNotice("删除失败，节点已放回画布，请重试");
    },
    onSuccess: (res) => {
      if (res.undoToken > 0)
        pushHistory({ type: "node-delete", tokens: [res.undoToken] });
      invalidate();
    },
  });
  const duplicateNode = useMutation({
    mutationFn: (id: number) => api.jjDuplicateNode({ id }),
    onMutate: (id) => {
      const src = nodes.find((n) => n.id === id);
      if (!src) return { tempId: null as number | null };
      const tempId = nextJjTempId();
      patchProjectCache((d) => ({
        ...d,
        nodes: [
          ...d.nodes,
          {
            ...src,
            id: tempId,
            x: src.x + 36,
            y: src.y + 36,
            z: d.nodes.reduce((m, n) => Math.max(m, n.z), 0) + 1,
            title: src.title.trim()
              ? `${src.title} 副本`
              : src.title,
            status: src.status === "generating" ? ("idle" as const) : src.status,
          },
        ],
      }));
      setSelectedId(tempId);
      return { tempId: tempId as number | null };
    },
    onSuccess: (res, _id, ctx) => {
      if (ctx?.tempId != null)
        patchProjectCache((d) => ({
          ...d,
          nodes: d.nodes.map((n) => (n.id === ctx.tempId ? res.node : n)),
        }));
      setSelectedId(res.node.id);
      pushHistory({
        type: "node-create",
        id: res.node.id,
        snapshot: {
          kind: res.node.kind,
          x: res.node.x,
          y: res.node.y,
          w: res.node.w,
          h: res.node.h,
          title: res.node.title,
          prompt: res.node.prompt,
          content: res.node.content,
          settingsJson: res.node.settingsJson,
        },
      });
      invalidate();
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.tempId != null)
        patchProjectCache((d) => ({
          ...d,
          nodes: d.nodes.filter((n) => n.id !== ctx.tempId),
        }));
      setNotice("复制节点失败，请重试");
    },
  });
  const createEdge = useMutation({
    mutationFn: (args: { fromNodeId: number; toNodeId: number }) =>
      api.jjCreateEdge({ projectId, ...args }),
    /* Draw the line the instant the connection is committed (see
     * pendingEdges); the saved edge replaces it seamlessly when the
     * refetch lands, so the line never blinks out on release. When
     * the pair is already linked in either direction (one line per
     * pair, owner 2026-11-16) no ghost line is drawn: the server
     * hands back the existing line instead. */
    onMutate: (args) => {
      const alreadyLinked = edges.some(
        (e) =>
          (e.fromNodeId === args.fromNodeId && e.toNodeId === args.toNodeId) ||
          (e.fromNodeId === args.toNodeId && e.toNodeId === args.fromNodeId),
      );
      if (alreadyLinked) return;
      setPendingEdges((prev) => [...prev, args]);
      /* Failsafe: never leave a ghost line behind. */
      window.setTimeout(() => {
        setPendingEdges((prev) => {
          const i = prev.findIndex(
            (p) =>
              p.fromNodeId === args.fromNodeId && p.toNodeId === args.toNodeId,
          );
          return i < 0 ? prev : prev.filter((_, j) => j !== i);
        });
      }, 8000);
    },
    onError: (_e, args) => {
      setPendingEdges((prev) => {
        const i = prev.findIndex(
          (p) =>
            p.fromNodeId === args.fromNodeId && p.toNodeId === args.toNodeId,
        );
        return i < 0 ? prev : prev.filter((_, j) => j !== i);
      });
    },
    onSuccess: (res, args) => {
      if (!res.created) {
        /* The pair already had its one line: show no message — the
         * duplicate connection is silently cancelled (owner
         * 2026-11-16: the notice text hurt the look). */
        setPendingEdges((prev) =>
          prev.filter(
            (p) =>
              !(
                (p.fromNodeId === args.fromNodeId &&
                  p.toNodeId === args.toNodeId) ||
                (p.fromNodeId === args.toNodeId &&
                  p.toNodeId === args.fromNodeId)
              ),
          ),
        );
        /* No selection either (owner 2026-11-17): a line turns red
         * only when the owner clicks the line itself — a finished
         * connection, new or duplicate, leaves the canvas in its
         * normal state, no red line and no depth of field. */
        setSelectedEdgeId(null);
        setSelectedId(null);
        setEdgeScissors(null);
      } else {
        pushHistory({
          type: "edge-create",
          fromNodeId: args.fromNodeId,
          toNodeId: args.toNodeId,
        });
      }
      invalidate();
    },
  });
  const createConnectedNode = useMutation({
    mutationFn: async (args: {
      kind: Kind;
      x: number;
      y: number;
      fromId: number;
      side: "left" | "right";
    }) => {
      const res = await api.jjCreateNode({
        projectId,
        kind: args.kind,
        x: args.x,
        y: args.y,
      });
      if (args.side === "right") {
        await api.jjCreateEdge({
          projectId,
          fromNodeId: args.fromId,
          toNodeId: res.node.id,
        });
      } else {
        await api.jjCreateEdge({
          projectId,
          fromNodeId: res.node.id,
          toNodeId: args.fromId,
        });
      }
      return res;
    },
    onSuccess: (res, args) => {
      setSelectedId(res.node.id);
      setEdgeCreateMenu(null);
      pendingConnectRef.current = null;
      rememberKind(args.kind);
      pushHistory({
        type: "node-create",
        id: res.node.id,
        snapshot: {
          kind: res.node.kind,
          x: res.node.x,
          y: res.node.y,
          w: res.node.w,
          h: res.node.h,
          title: res.node.title,
          prompt: res.node.prompt,
          content: res.node.content,
          settingsJson: res.node.settingsJson,
        },
      });
      invalidate();
    },
    // Without this, a failed create/connect here failed silently: the menu
    // just stayed (or the node appeared unconnected) with no explanation.
    onError: (e) => {
      setEdgeCreateMenu(null);
      setNotice(
        `新建节点并连线失败：${e instanceof Error ? e.message : String(e)}`,
      );
      invalidate();
    },
  });
  const deleteEdge = useMutation({
    mutationFn: (id: number) => api.jjDeleteEdge({ id }),
    onMutate: (id) => {
      const e = edges.find((x) => x.id === id);
      return { edge: e ?? null };
    },
    onSuccess: (_res, _id, ctx) => {
      if (ctx?.edge)
        pushHistory({
          type: "edge-delete",
          fromNodeId: ctx.edge.fromNodeId,
          toNodeId: ctx.edge.toNodeId,
          label: ctx.edge.label ?? "",
          styleJson: ctx.edge.styleJson ?? "{}",
        });
      setSelectedEdgeId(null);
      setEdgeScissors(null);
      invalidate();
    },
  });
  /* 角色锁定包参考图：连进来的角色包节点（或提示词 @角色名）的
     第一张参考图以像素带入外部通道，与图片参考同一条路。 */
  /* ---- 画布专业版：撤销/重做（Ctrl+Z / Ctrl+Y） ----
     覆盖移位/对齐/整理、拉伸、新建/复制/删除节点、连线增删。
     删除节点走服务端快照恢复（媒体与连线原样回来）。 */
  const applyHistory = async (
    entry: HistoryEntry,
    dir: "undo" | "redo",
  ): Promise<HistoryEntry> => {
    historySuppressRef.current = true;
    try {
      if (entry.type === "moves") {
        const moves = dir === "undo" ? entry.before : entry.after;
        setLocalNodes((prev) => {
          const base = prev ?? nodes;
          const byId = new Map(moves.map((m) => [m.id, m]));
          return base.map((n) => {
            const m = byId.get(n.id);
            return m ? { ...n, x: m.x, y: m.y } : n;
          });
        });
        await api.jjMoveNodes({ moves });
        return entry;
      }
      if (entry.type === "resize") {
        const box = dir === "undo" ? entry.before : entry.after;
        await api.jjUpdateNode({ id: entry.id, ...box });
        return entry;
      }
      if (entry.type === "node-create") {
        if (dir === "undo") {
          const res = await api.jjDeleteNodeWithUndo({ id: entry.id });
          return { type: "node-delete", tokens: [res.undoToken] };
        }
        const snap = entry.snapshot;
        const created = await api.jjCreateNode({
          projectId,
          kind: snap.kind,
          x: snap.x,
          y: snap.y,
        });
        await api.jjUpdateNode({
          id: created.node.id,
          w: snap.w,
          h: snap.h,
          title: snap.title,
          prompt: snap.prompt,
          content: snap.content,
          settingsJson: snap.settingsJson,
        });
        setSelectedId(created.node.id);
        return { ...entry, id: created.node.id };
      }
      if (entry.type === "node-delete") {
        if (dir === "undo") {
          let lastId: number | null = null;
          for (const token of entry.tokens) {
            const res = await api.jjRestoreDeletedNode({ undoToken: token });
            lastId = res.node.id;
          }
          if (lastId != null) setSelectedId(lastId);
          return entry;
        }
        /* 重做删除：按当前选中/记录 id 无法从 token 反查，
           改为提示——删除重做走再次删除即可，不假装。 */
        throw new Error("删除的重做请重新选中节点删除（撤销恢复已完成）");
      }
      if (entry.type === "edge-create") {
        if (dir === "undo") {
          const e = edges.find(
            (x) =>
              x.fromNodeId === entry.fromNodeId &&
              x.toNodeId === entry.toNodeId,
          );
          if (e) await api.jjDeleteEdge({ id: e.id });
        } else {
          await api.jjCreateEdge({
            projectId,
            fromNodeId: entry.fromNodeId,
            toNodeId: entry.toNodeId,
          });
        }
        return entry;
      }
      /* edge-delete */
      if (dir === "undo") {
        const res = await api.jjCreateEdge({
          projectId,
          fromNodeId: entry.fromNodeId,
          toNodeId: entry.toNodeId,
        });
        if (entry.label || entry.styleJson !== "{}") {
          await api.jjUpdateEdge({
            id: res.id,
            label: entry.label,
            styleJson: entry.styleJson,
          });
        }
      } else {
        const e = edges.find(
          (x) =>
            x.fromNodeId === entry.fromNodeId && x.toNodeId === entry.toNodeId,
        );
        if (e) await api.jjDeleteEdge({ id: e.id });
      }
      return entry;
    } finally {
      historySuppressRef.current = false;
    }
  };
  const undoHistory = async () => {
    const entry = historyRef.current.undo.pop();
    if (!entry) {
      setNotice("没有可撤销的操作");
      return;
    }
    try {
      const inverse = await applyHistory(entry, "undo");
      /* node-create 撤销后变成 node-delete 快照，重做时恢复它 */
      if (entry.type === "node-create" && inverse.type === "node-delete") {
        historyRef.current.redo.push({
          type: "node-delete",
          tokens: inverse.tokens,
        });
      } else if (entry.type === "node-delete") {
        /* 恢复后不再提供删除重做（见 applyHistory 说明） */
      } else {
        historyRef.current.redo.push(entry);
      }
      setNotice("已撤销");
    } catch (e) {
      setNotice(`撤销失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setHistoryTick((v) => v + 1);
      invalidate();
    }
  };
  const redoHistory = async () => {
    const entry = historyRef.current.redo.pop();
    if (!entry) {
      setNotice("没有可重做的操作");
      return;
    }
    try {
      if (entry.type === "node-delete") {
        /* 这是 node-create 撤销留下的快照：重做 = 恢复节点 */
        let restored: HistoryEntry | null = null;
        for (const token of entry.tokens) {
          const res = await api.jjRestoreDeletedNode({ undoToken: token });
          restored = {
            type: "node-create",
            id: res.node.id,
            snapshot: {
              kind: res.node.kind,
              x: res.node.x,
              y: res.node.y,
              w: res.node.w,
              h: res.node.h,
              title: res.node.title,
              prompt: res.node.prompt,
              content: res.node.content,
              settingsJson: res.node.settingsJson,
            },
          };
          setSelectedId(res.node.id);
        }
        if (restored) historyRef.current.undo.push(restored);
      } else {
        const next = await applyHistory(entry, "redo");
        historyRef.current.undo.push(next);
      }
      setNotice("已重做");
    } catch (e) {
      setNotice(`重做失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setHistoryTick((v) => v + 1);
      invalidate();
    }
  };

  /* ---- 画布专业版：选中操作（浮动工具条/右键菜单/快捷键共用） ---- */
  const selectionIds = (): number[] =>
    batchSelIds.length > 0
      ? batchSelIds
      : selectedId != null
        ? [selectedId]
        : [];
  const downstreamIds = (startId: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>([startId]);
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur == null) continue;
      for (const e of edges) {
        if (e.fromNodeId === cur && !seen.has(e.toNodeId)) {
          seen.add(e.toNodeId);
          out.push(e.toNodeId);
          queue.push(e.toNodeId);
        }
      }
    }
    return out;
  };
  const patchNodes = async (
    ids: number[],
    patch: { locked?: boolean; color?: string; collapsed?: boolean; z?: number },
    notice: string,
  ) => {
    try {
      for (const id of ids) await api.jjUpdateNode({ id, ...patch });
      invalidate();
      setNotice(notice);
    } catch (e) {
      setNotice(`操作失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const copySelection = async () => {
    const ids = selectionIds();
    if (ids.length === 0) return;
    for (const id of ids) duplicateNode.mutate(id);
  };
  const deleteSelection = async () => {
    const ids = selectionIds();
    if (ids.length === 0) return;
    if (ids.length === 1) {
      const only = ids[0];
      if (only != null) deleteNode.mutate(only);
      return;
    }
    try {
      const tokens: number[] = [];
      for (const id of ids) {
        const res = await api.jjDeleteNodeWithUndo({ id });
        tokens.push(res.undoToken);
      }
      pushHistory({ type: "node-delete", tokens });
      setBatchSelIds([]);
      setSelectedId(null);
      setCtxMenu(null);
      invalidate();
      setNotice(`已删除 ${ids.length} 个节点（Ctrl+Z 可撤销）`);
    } catch (e) {
      setNotice(`删除失败：${e instanceof Error ? e.message : String(e)}`);
      invalidate();
    }
  };
  const saveSelectionAsTemplate = async (name: string) => {
    const ids = selectionIds();
    if (ids.length === 0) {
      setNotice("先选中或框选要存为模板的节点");
      return;
    }
    try {
      const res = await api.jjSaveCanvasTemplate({
        projectId,
        nodeIds: ids,
        name: name.trim() || `我的模板 ${new Date().toLocaleDateString()}`,
      });
      void queryClient.invalidateQueries({
        queryKey: ["jj-canvas-templates"],
      });
      setNotice(`已存为模板（${res.nodeCount} 个节点），在节点库「我的模板」里复用`);
    } catch (e) {
      setNotice(`存模板失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /* 预设节点创建（节点库/速建菜单共用）：建节点后写标题/提示词/
     设置，可选自动连线。 */
  const createPresetNode = async (
    preset: NodePreset,
    at: { x: number; y: number },
    connect?: { fromId: number; side: "left" | "right" },
  ) => {
    try {
      const created = await api.jjCreateNode({
        projectId,
        kind: preset.kind,
        x: at.x,
        y: at.y,
      });
      const id = created.node.id;
      await api.jjUpdateNode({
        id,
        title: preset.title,
        prompt: preset.prompt,
        ...(preset.content != null ? { content: preset.content } : {}),
        ...(preset.settings
          ? { settingsJson: JSON.stringify(preset.settings) }
          : {}),
      });
      if (connect) {
        if (connect.side === "right") {
          await api.jjCreateEdge({ projectId, fromNodeId: connect.fromId, toNodeId: id });
        } else {
          await api.jjCreateEdge({ projectId, fromNodeId: id, toNodeId: connect.fromId });
        }
      }
      rememberKind(preset.kind);
      pushHistory({
        type: "node-create",
        id,
        snapshot: {
          kind: preset.kind,
          x: at.x,
          y: at.y,
          w: created.node.w,
          h: created.node.h,
          title: preset.title,
          prompt: preset.prompt,
          content: preset.content ?? "",
          settingsJson: JSON.stringify(preset.settings ?? {}),
        },
      });
      setSelectedId(id);
      invalidate();
    } catch (e) {
      setNotice(`新建节点失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /* 节点拉伸（NodeResizer）：拖手柄改宽高，最小 180×80，
     左/上拉伸同步移位，松手持久化并记历史。rAF 节流。 */
  const startResize = (node: NodeT, dir: ResizeDir, e: React.PointerEvent) => {
    if (node.locked) {
      setNotice("节点位置已锁定，先解锁再拉伸");
      return;
    }
    const start = toWorld(e.clientX, e.clientY);
    const orig = { x: node.x, y: node.y, w: node.w, h: node.h };
    let current = { ...orig };
    let raf = 0;
    draggingRef.current = true;
    const onMove = (ev: PointerEvent) => {
      const w = toWorld(ev.clientX, ev.clientY);
      const dx = w.x - start.x;
      const dy = w.y - start.y;
      let { x, y, w: nw, h: nh } = orig;
      if (dir.includes("e")) nw = orig.w + dx;
      if (dir.includes("w")) {
        nw = orig.w - dx;
        x = orig.x + dx;
      }
      if (dir.includes("s")) nh = orig.h + dy;
      if (dir.includes("n")) {
        nh = orig.h - dy;
        y = orig.y + dy;
      }
      if (nw < 180) {
        if (dir.includes("w")) x -= 180 - nw;
        nw = 180;
      }
      if (nh < 80) {
        if (dir.includes("n")) y -= 80 - nh;
        nh = 80;
      }
      current = {
        x: Math.round(x),
        y: Math.round(y),
        w: Math.round(Math.min(1600, nw)),
        h: Math.round(Math.min(1600, nh)),
      };
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        setLocalNodes((prev) =>
          (prev ?? nodes).map((n) =>
            n.id === node.id ? { ...n, ...current } : n,
          ),
        );
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (raf) window.cancelAnimationFrame(raf);
      draggingRef.current = false;
      if (
        current.x !== orig.x ||
        current.y !== orig.y ||
        current.w !== orig.w ||
        current.h !== orig.h
      ) {
        pushHistory({
          type: "resize",
          id: node.id,
          before: orig,
          after: current,
        });
        void api
          .jjUpdateNode({ id: node.id, ...current })
          .then(invalidate)
          .catch((err: unknown) =>
            setNotice(
              `拉伸保存失败：${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      } else {
        setLocalNodes(null);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const collectPackRefs = async (
    node: NodeT,
  ): Promise<{ dataBase64: string; mimeType: string }[]> => {
    const packs = packsQuery.data?.packs ?? [];
    if (packs.length === 0) return [];
    const linkedIds = new Set(
      edges
        .filter((e) => e.toNodeId === node.id)
        .map((e) => nodes.find((n) => n.id === e.fromNodeId))
        .map((n) => (n ? Number(parseSettings(n)["characterPackId"] ?? 0) : 0))
        .filter((x) => x > 0),
    );
    const out: { dataBase64: string; mimeType: string }[] = [];
    for (const pack of packs) {
      if (!linkedIds.has(pack.id) && !node.prompt.includes(`@${pack.name}`))
        continue;
      const url = pack.images[0]?.url;
      if (!url) continue;
      try {
        const r = await fetch(url);
        if (!r.ok) continue;
        const blob = await r.blob();
        /* webp 基准图转成 jpeg 再内联（imageForInference），
           不再因格式静默跳过角色包参考图。 */
        const inline = await imageForInference(blob);
        if (inline.dataBase64.length > 8_000_000) continue;
        out.push(inline);
      } catch {
        /* 取不到角色参考图就跳过，锁词仍由服务端注入。 */
      }
    }
    return out;
  };
  /* 参考污染治理：每镜只挂必要参考（角色≤2+场景1+道具1，总量≤4），
     失败/被驳回的资产不连下游（语义不清注入噪声）。 */
  const capRefs = (node: NodeT): NodeT[] => {
    const caps: Record<string, number> = { character: 2, scene: 1, prop: 1 };
    const used: Record<string, number> = {};
    return edges
      .filter((e) => e.toNodeId === node.id)
      .map((e) => nodes.find((n) => n.id === e.fromNodeId))
      .filter((n): n is NodeT => !!n && n.kind === "image" && !!n.mediaUrl && n.status !== "error"
        && parseSettings(n)["reviewStatus"] !== "rejected"
        && parseSettings(n)["qcOk"] !== "0")
      .filter((n) => {
        const t = parseSettings(n)["assetType"] ?? "character";
        used[t] = (used[t] ?? 0) + 1;
        return (used[t] ?? 0) <= (caps[t] ?? 2);
      })
      .slice(0, 4);
  };
  const generate = useMutation({
    mutationFn: async (node: NodeT) => {
      if (node.kind === "audio") {
        /* 配音：走外部「配音」通道（jjGenerateAudio），文本取节点
           提示词、留空时由服务端念连进来的文本节点正文。 */
        return api.jjGenerateAudio({ nodeId: node.id });
      }
      if (node.kind === "text") return api.jjGenerateText({ nodeId: node.id });
      if (node.kind === "search") return api.jjRunSearchNode({ nodeId: node.id });
      if (node.kind === "image") {
        /* 外部模型通道：把连着的参考图（图片节点）在客户端内联成
           base64 随请求带上，服务端才能以像素喂给 edits / 魔搭
           image_url 接口（服务端读不回 blob 字节，与对话附图同一
           条路；webp 先转 jpeg）。取不到的图跳过；魔搭路径拿不到
           像素时服务端提交前如实报错，不退回文生图冒充锁脸。 */
        const s = parseSettings(node);
        const refImages: { dataBase64: string; mimeType: string }[] = [];
        if ((s["model"] ?? "") === "外部模型") {
          const ups = capRefs(node);
          for (const up of ups) {
            const url = up.mediaUrl;
            if (!url) continue;
            try {
              const r = await fetch(url);
              if (!r.ok) continue;
              const blob = await r.blob();
              /* webp 参考图转成 jpeg 再内联，不再静默跳过。 */
              const inline = await imageForInference(blob);
              if (inline.dataBase64.length > 8_000_000) continue;
              refImages.push(inline);
            } catch {
              /* 取不到这张参考图就跳过它，其余照常。 */
            }
          }
        }
        if ((s["model"] ?? "") === "外部模型") {
          const packRefs = await collectPackRefs(node);
          refImages.unshift(...packRefs.slice(0, Math.max(0, 4 - refImages.length)));
        }
        return api.jjGenerateImage({ nodeId: node.id, refImages });
      }
      if (node.kind === "video") {
        /* 外部模型通道：把连着的参考图（图片节点）在客户端内联成
           base64 随请求带上，服务端按模型参数表当首尾帧 / 参考图
           以像素喂给 /media/generate（服务端读不回 blob 字节，
           与生图同一条路）。视频参考给不出公网直链、传不了像素，
           只走文字清单。取不到的图跳过，服务端会在节点上如实
           标注。 */
        const s = parseSettings(node);
        const refImages: { dataBase64: string; mimeType: string }[] = [];
        if ((s["model"] ?? "") === "外部模型") {
          const ups = capRefs(node);
          for (const up of ups) {
            const url = up.mediaUrl;
            if (!url) continue;
            try {
              const r = await fetch(url);
              if (!r.ok) continue;
              const blob = await r.blob();
              /* webp 参考图转成 jpeg 再内联，不再静默跳过。 */
              const inline = await imageForInference(blob);
              if (inline.dataBase64.length > 8_000_000) continue;
              refImages.push(inline);
            } catch {
              /* 取不到这张参考图就跳过它，其余照常。 */
            }
          }
        }
        if ((s["model"] ?? "") === "外部模型") {
          const packRefs = await collectPackRefs(node);
          refImages.unshift(...packRefs.slice(0, Math.max(0, 5 - refImages.length)));
        }
        return api.jjGenerateVideo({ nodeId: node.id, refImages });
      }
      return api.jjGenerateVideo({ nodeId: node.id });
    },
    onSuccess: (res, node) => {
      if (node.kind === "video" && "note" in res) {
        genNoticeSawRef.current = false;
        setGenNotice({ nodeId: node.id, text: res.note });
      }
      /* 只重跑变化：成功后记录输入哈希快照（视频异步完成靠
         批量对账记录；单跑视频不记，下次按无快照建基线处理）。 */
      if (node.kind !== "video") {
        void api.jjRecordNodeRunHash({ nodeId: node.id }).catch(() => undefined);
      }
      invalidate();
    },
    onError: (e) => {
      setNotice(e instanceof Error ? e.message : String(e));
      invalidate();
    },
  });

  /* 批量队列：先预估，含付费弹窗确认总价才入队，全免费直接入队。
     执行器在画布里按并发上限驱动现有生成动作，任务状态回写服务端，
     刷新后排队任务继续跑、运行中的视频任务按节点状态对账。 */
  const startBatch = async (ids: number[]): Promise<void> => {
    if (ids.length === 0) return;
    try {
      const estimate = await api.jjEstimateBatch({ projectId, nodeIds: ids });
      if (estimate.runnableCount === 0) {
        setNotice(
          `这批没有可生成的节点：${estimate.items
            .map((i) => `${i.nodeTitle}（${i.skipReason}）`)
            .join("；")}`,
        );
        return;
      }
      if (estimate.hasPaid) {
        setPendingEstimate({ estimate, ids });
        return;
      }
      queueHaltRef.current = false;
      setQueueHalted(false);
      const res = await api.jjEnqueueBatch({ projectId, nodeIds: ids });
      setNotice(
        `已加入批量队列 ${res.enqueued} 个任务（免费/走额度），按并发 ${batchConcurrency} 开跑`,
      );
      setBatchSelIds([]);
      void batchTasksQuery.refetch();
    } catch (e) {
      setNotice(`批量入队失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const batchRunningRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    const tasks = batchTasksQuery.data?.tasks ?? [];
    /* 对账：运行中任务的节点已落 done/error（视频异步或刷新后）就
       把任务状态补上，不重复生成。 */
    for (const t of tasks) {
      if (t.status !== "running" || batchRunningRef.current.has(t.id)) continue;
      const node = nodes.find((n) => n.id === t.nodeId);
      if (!node) continue;
      if (node.status === "done") {
        void api
          .jjUpdateBatchTask({ id: t.id, status: "done", error: "" })
          .then(() => batchTasksQuery.refetch());
      } else if (node.status === "error") {
        void api
          .jjUpdateBatchTask({
            id: t.id,
            status: "failed",
            error: node.statusNote || "生成失败",
          })
          .then(() => batchTasksQuery.refetch());
      }
    }
    /* 中断后不再领取新任务（已发出的请求如实等它完成） */
    if (queueHaltRef.current) return;
    const runningCount =
      tasks.filter((t) => t.status === "running").length;
    const slots = Math.max(0, batchConcurrency - runningCount);
    if (slots === 0) return;
    /* 插队优先：priority 大者先跑，同级按入队顺序 */
    const queued = tasks
      .filter((t) => t.status === "queued")
      .sort((a, b) => b.priority - a.priority || a.id - b.id)
      .slice(0, slots);
    for (const t of queued) {
      if (batchRunningRef.current.has(t.id)) continue;
      const node = nodes.find((n) => n.id === t.nodeId);
      if (!node) {
        void api.jjUpdateBatchTask({
          id: t.id,
          status: "failed",
          error: "节点已不存在",
        });
        continue;
      }
      batchRunningRef.current.add(t.id);
      void (async () => {
        try {
          await api.jjUpdateBatchTask({ id: t.id, status: "running", error: "" });
          void batchTasksQuery.refetch();
          const res = await generate.mutateAsync(node);
          if (node.kind === "video" && "note" in res && !res.ok) {
            await api.jjUpdateBatchTask({
              id: t.id,
              status: "failed",
              error: res.note,
            });
          } else if (node.kind !== "video") {
            await api.jjUpdateBatchTask({ id: t.id, status: "done", error: "" });
          }
          /* 视频异步：任务保持 running，等节点状态对账落 done/failed。 */
        } catch (e) {
          await api
            .jjUpdateBatchTask({
              id: t.id,
              status: "failed",
              error: e instanceof Error ? e.message : String(e),
            })
            .catch(() => undefined);
        } finally {
          if (node.kind !== "video") batchRunningRef.current.delete(t.id);
          else {
            /* 视频任务交给对账；本地标记留到节点落定后由对账清理。 */
            setTimeout(() => batchRunningRef.current.delete(t.id), 1000);
          }
          void batchTasksQuery.refetch();
          invalidate();
        }
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchTasksQuery.data, nodes, batchConcurrency]);

  /* 角色包插入画布：文本节点带 characterPackId，连线到生成节点或
     在提示词 @角色名即可注入锁词与参考图。 */
  const insertPackNode = async (pack: PackT): Promise<void> => {
    try {
      const rect = boardRef.current?.getBoundingClientRect();
      const v = viewRef.current;
      const cx = rect ? (rect.width / 2 - v.x) / v.k : 0;
      const cy = rect ? (rect.height / 2 - v.y) / v.k : 0;
      const created = await api.jjCreateNode({
        projectId,
        kind: "text",
        x: cx - 150,
        y: cy - 100,
      });
      const layers = PACK_LAYERS.map(
        (l) => `${l.label}：${String(pack[l.key as keyof PackT] ?? "") || "（未填）"}`,
      ).join("\n");
      await api.jjUpdateNode({
        id: created.node.id,
        title: `角色包 · ${pack.name}`,
        content: `【角色锁定包】${pack.name}（${PACK_REF_LABEL[pack.refType]}参考 · 锁定${PACK_STRENGTH_LABEL[pack.lockStrength]}）\n${layers}\n负面词：${pack.negative || "（未填）"}\n用法：把这个节点连到图片/视频生成节点，或在提示词里 @${pack.name}，生成时自动注入锁词与参考图。`,
        settingsJson: JSON.stringify({ characterPackId: String(pack.id) }),
      });
      setSelectedId(created.node.id);
      setToolPanel(null);
      invalidate();
      setNotice(
        `角色包「${pack.name}」已插入画布，连线到生成节点或 @${pack.name} 即可锁定外观`,
      );
    } catch (e) {
      setNotice(`插入角色包失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /* 上传图片顶部工具条的动作本体（2026-11-24 使用者要求）：都在
   * 原图右侧新建节点承接、原图不动。生成类（高清 / 扩图 / 抠图）
   * 把原图连过去当参考、用原图节点上选好的模型出图并直接开跑
   * （外部模型时原图以像素传入，与节点生成的参考图通道同一条
   * 路）；重绘只建好节点留给使用者写清怎么重绘再生成；提示词反
   * 推把图送视觉模型、结果落成文本节点；宫格切图在浏览器里把原
   * 图切块、逐块上传成节点。 */
  const imageToolTarget = (source: NodeT): { x: number; y: number } => {
    const tx = source.x + source.w + 60;
    const stacked = nodes.filter(
      (n) => Math.abs(n.x - tx) < 60 && n.y >= source.y - 8,
    ).length;
    return { x: tx, y: source.y + stacked * 36 };
  };

  const deriveImageNode = async (
    source: NodeT,
    opts: { suffix: string; prompt: string; generate: boolean },
  ): Promise<void> => {
    const s = parseSettings(source);
    const settings: Record<string, string> = {
      model: s["model"] ?? "Muse 图片",
      aspect: s["aspect"] ?? "16:9",
    };
    if (s["extModel"]) settings["extModel"] = s["extModel"];
    const at = imageToolTarget(source);
    const res = await api.jjCreateNode({
      projectId,
      kind: "image",
      x: at.x,
      y: at.y,
    });
    const id = res.node.id;
    const baseTitle = source.title.trim() || "图片";
    await api.jjUpdateNode({
      id,
      title: `${baseTitle} · ${opts.suffix}`,
      prompt: opts.prompt,
      settingsJson: JSON.stringify(settings),
    });
    await api.jjCreateEdge({ projectId, fromNodeId: source.id, toNodeId: id });
    if (opts.generate) {
      const refImages: { dataBase64: string; mimeType: string }[] = [];
      if (settings["model"] === "外部模型" && source.mediaUrl) {
        try {
          const r = await fetch(source.mediaUrl);
          if (r.ok) {
            const blob = await r.blob();
            /* webp 原图转成 jpeg 再内联，不再静默跳过。 */
            const inline = await imageForInference(blob);
            if (inline.dataBase64.length <= 8_000_000)
              refImages.push(inline);
          }
        } catch {
          /* 取不到原图就纯文字生成，服务端会在节点上如实标注。 */
        }
      }
      await api.jjGenerateImage({ nodeId: id, refImages });
    }
    setSelectedId(id);
    invalidate();
  };

  const splitImageGrid = async (
    source: NodeT,
    rows: number,
    cols: number,
  ): Promise<void> => {
    if (!source.mediaUrl) throw new Error("这张图读不到，没法切图");
    const res = await fetch(source.mediaUrl);
    if (!res.ok) throw new Error("这张图读不到，没法切图");
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    try {
      const tileW = Math.floor(bmp.width / cols);
      const tileH = Math.floor(bmp.height / rows);
      if (tileW < 8 || tileH < 8) throw new Error("图片太小，切不出宫格");
      const nodeW = 300;
      const nodeH = Math.min(
        600,
        Math.max(60, Math.round((nodeW * tileH) / tileW)),
      );
      const ox = source.x + source.w + 60;
      const oy = source.y;
      const baseTitle = source.title.trim() || "图片";
      let lastId: number | null = null;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const canvas = document.createElement("canvas");
          canvas.width = tileW;
          canvas.height = tileH;
          const g = canvas.getContext("2d");
          if (!g) throw new Error("浏览器画布不可用，切不了图");
          g.drawImage(
            bmp,
            c * tileW,
            r * tileH,
            tileW,
            tileH,
            0,
            0,
            tileW,
            tileH,
          );
          /* 切片存 JPEG 不存 PNG：照片类内容 PNG 体积大好几倍，
           * 逐块 base64 上传时容易把请求拖到确认超时（实测第 4 块
           * 就栽在这上面）；JPEG 0.92 画质够用、体积小近一个量级。 */
          const tile = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/jpeg", 0.92),
          );
          if (!tile) throw new Error("切图失败");
          const dataBase64 = await blobToBase64(tile);
          const created = await api.jjCreateNode({
            projectId,
            kind: "image",
            x: ox + c * (nodeW + 16),
            y: oy + r * (nodeH + TITLE_H + 16),
          });
          const id = created.node.id;
          await api.jjUpdateNode({
            id,
            title: `${baseTitle} · 宫格 ${r * cols + c + 1}`,
            w: nodeW,
            h: nodeH,
          });
          await api.jjUploadMedia({
            nodeId: id,
            dataBase64,
            mimeType: "image/jpeg",
            filename: `${baseTitle}-宫格${r * cols + c + 1}.jpg`,
          });
          await api.jjCreateEdge({
            projectId,
            fromNodeId: source.id,
            toNodeId: id,
          });
          lastId = id;
        }
      }
      if (lastId != null) setSelectedId(lastId);
      invalidate();
      setNotice(
        `已把「${baseTitle}」切成 ${rows * cols} 块，排在原图右侧（每块都是一个图片节点）`,
      );
    } finally {
      bmp.close();
    }
  };

  const handleImageTool = async (
    source: NodeT,
    tool: ImageToolRequest,
  ): Promise<void> => {
    const baseTitle = source.title.trim() || "图片";
    try {
      if (tool.type === "hd") {
        await deriveImageNode(source, {
          suffix: "高清",
          prompt:
            "高清化这张参考图：画面内容、构图、主体、色彩与光影和原图完全一致，只提升清晰度、分辨率与细节表现，去除噪点、模糊与压缩痕迹，输出高清版本。",
          generate: true,
        });
        setNotice("已在右侧新建「高清」节点并开始生成，原图不动");
      } else if (tool.type === "expand") {
        await deriveImageNode(source, {
          suffix: "扩图",
          prompt:
            "扩图：以这张参考图为原图，把画面向四周自然延展扩展，补全画面之外的内容；原图的主体、风格、光影与透视保持一致，新旧画面衔接自然、看不出拼接痕迹。",
          generate: true,
        });
        setNotice("已在右侧新建「扩图」节点并开始生成，原图不动");
      } else if (tool.type === "cutout") {
        await deriveImageNode(source, {
          suffix: "抠图",
          prompt:
            "抠图：把这张参考图里的主体完整抠出来，彻底去除背景，输出只有主体、背景透明（PNG alpha）的图片；主体的内容、颜色、比例与细节和原图一致，边缘干净自然。",
          generate: true,
        });
        setNotice("已在右侧新建「抠图」节点并开始生成，原图不动");
      } else if (tool.type === "redraw") {
        await deriveImageNode(source, {
          suffix: "重绘",
          prompt: "把这张参考图重新绘制一遍，保持构图与主体不变",
          generate: false,
        });
        setNotice(
          "已在右侧新建「重绘」节点并连好原图：在新节点的提示词里写清要怎么重绘，再点生成",
        );
      } else if (tool.type === "inpaint") {
        setMaskNode(source);
      } else if (tool.type === "fixhands") {
        await deriveImageNode(source, {
          suffix: "坏手坏脸修复",
          prompt:
            "修复这张参考图的手部与面部：手指数量与关节结构正确自然，面部五官完整对称、无崩坏无畸形；其余构图、主体、服装、背景、光影与原图完全一致，只修坏手坏脸。修复前后并排对比以原图节点为准。",
          generate: true,
        });
        setNotice("已在右侧新建「坏手坏脸修复」节点并开始生成，原图不动，修好后左右对比");
      } else if (tool.type === "reverse") {
        if (!source.mediaUrl) throw new Error("这张图读不到，没法反推");
        const res = await fetch(source.mediaUrl);
        if (!res.ok) throw new Error("这张图读不到，没法反推");
        const blob = await res.blob();
        const image = await imageForInference(blob);
        const { prompt } = await api.jjDescribeImage({ image });
        const at = imageToolTarget(source);
        const created = await api.jjCreateNode({
          projectId,
          kind: "text",
          x: at.x,
          y: at.y,
        });
        await api.jjUpdateNode({
          id: created.node.id,
          title: `${baseTitle} · 反推提示词`,
          prompt,
          content: prompt,
        });
        await api.jjCreateEdge({
          projectId,
          fromNodeId: source.id,
          toNodeId: created.node.id,
        });
        setSelectedId(created.node.id);
        invalidate();
        setNotice("反推好了：右侧文本节点里就是这张图的生成提示词");
      } else if (tool.type === "grid") {
        await splitImageGrid(source, tool.rows, tool.cols);
      }
    } catch (e) {
      setNotice(
        `操作失败：${e instanceof Error ? e.message : String(e)}`,
      );
      invalidate();
    }
  };

  /* 上传视频顶部工具条的动作本体（2026-11-24 使用者要求，与上传
   * 图片那套同构）：高清 / 去字幕在原视频右侧新建视频节点、连好原
   * 视频当参考、用原视频节点上选好的模型直接开跑生成，原视频不
   * 动；提示词反推抽一帧画面送视觉模型、结果落成文本节点；片段截
   * 取 / 画面裁剪把源视频字节送服务端 jjProcessVideo 用 ffmpeg 真
   * 处理，产物落成右侧新节点。 */
  const deriveVideoNode = async (
    source: NodeT,
    opts: { suffix: string; prompt: string; generate: boolean },
  ): Promise<void> => {
    const s = parseSettings(source);
    const settings: Record<string, string> = {
      model: s["model"] ?? "Muse Video",
      aspect: s["aspect"] ?? "16:9",
      duration: s["duration"] ?? "5s",
    };
    if (s["extModel"]) settings["extModel"] = s["extModel"];
    const at = imageToolTarget(source);
    const res = await api.jjCreateNode({
      projectId,
      kind: "video",
      x: at.x,
      y: at.y,
    });
    const id = res.node.id;
    const baseTitle = source.title.trim() || "视频";
    await api.jjUpdateNode({
      id,
      title: `${baseTitle} · ${opts.suffix}`,
      prompt: opts.prompt,
      settingsJson: JSON.stringify(settings),
    });
    await api.jjCreateEdge({ projectId, fromNodeId: source.id, toNodeId: id });
    setSelectedId(id);
    invalidate();
    if (opts.generate) {
      const gen = await api.jjGenerateVideo({ nodeId: id });
      invalidate();
      if (!gen.ok) setNotice(gen.note);
    }
  };

  /* 从视频里抽一帧画面转成 JPEG Blob：反推用前 1/4 处（避开片头
   * 黑场）；浮动工具条「截帧」传当前播放秒数、「尾帧续接」传
   * "tail" 取尾帧（时长末尾前 0.12 秒，避开 seek 到正末尾取不到
   * 画面的情况）。 */
  const extractVideoFrame = async (
    source: NodeT,
    atOpt?: number | "tail",
  ): Promise<Blob> => {
    if (!source.mediaUrl) throw new Error("这段视频读不到，没法抽帧");
    const url = await mediaObjectUrl(source.mediaUrl);
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.src = url;
    try {
      await new Promise<void>((resolve, reject) => {
        v.onloadedmetadata = () => resolve();
        v.onerror = () => reject(new Error("这段视频读不到，没法抽帧"));
      });
      const dur =
        Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      const at =
        atOpt === "tail"
          ? Math.max(0, dur - 0.12)
          : typeof atOpt === "number"
            ? Math.min(Math.max(0, atOpt), Math.max(0, dur - 0.05))
            : dur > 0
              ? Math.min(1, dur / 4)
              : 0;
      if (at > 0) {
        await new Promise<void>((resolve, reject) => {
          v.onseeked = () => resolve();
          v.onerror = () => reject(new Error("这段视频读不到，没法抽帧"));
          v.currentTime = at;
        });
      }
      if (v.videoWidth <= 0 || v.videoHeight <= 0)
        throw new Error("这段视频读不到画面，没法抽帧");
      const scale = Math.min(
        1,
        2048 / Math.max(v.videoWidth, v.videoHeight),
      );
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(v.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(v.videoHeight * scale));
      const g = canvas.getContext("2d");
      if (!g) throw new Error("浏览器画布不可用，没法反推");
      g.drawImage(v, 0, 0, canvas.width, canvas.height);
      const out = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.9),
      );
      if (!out) throw new Error("抽帧失败");
      return out;
    } finally {
      v.removeAttribute("src");
      v.load();
    }
  };

  const processVideoToNode = async (
    source: NodeT,
    tool:
      | { type: "trim"; startSec: number; endSec: number }
      | { type: "crop"; ratioW: number; ratioH: number; label: string },
  ): Promise<void> => {
    if (!source.mediaUrl) throw new Error("这段视频读不到，处理不了");
    const res = await fetch(source.mediaUrl);
    if (!res.ok) throw new Error("这段视频读不到，处理不了");
    const blob = await res.blob();
    if (blob.size > 25 * 1024 * 1024)
      throw new Error("视频太大（超过 25MB），处理不了");
    const at = imageToolTarget(source);
    const created = await api.jjCreateNode({
      projectId,
      kind: "video",
      x: at.x,
      y: at.y,
    });
    const id = created.node.id;
    const baseTitle = source.title.trim() || "视频";
    await api.jjUpdateNode({
      id,
      title:
        tool.type === "trim"
          ? `${baseTitle} · 片段截取`
          : `${baseTitle} · 画面裁剪 ${tool.label}`,
      w: source.w,
      h:
        tool.type === "crop"
          ? Math.min(
              600,
              Math.max(
                60,
                Math.round((source.w * tool.ratioH) / tool.ratioW),
              ),
            )
          : source.h,
    });
    await api.jjCreateEdge({ projectId, fromNodeId: source.id, toNodeId: id });
    setSelectedId(id);
    invalidate();
    const dataBase64 = await blobToBase64(blob);
    const done = await api.jjProcessVideo({
      sourceNodeId: source.id,
      targetNodeId: id,
      op: tool.type,
      dataBase64,
      ...(tool.type === "trim"
        ? { startSec: tool.startSec, endSec: tool.endSec }
        : { ratioW: tool.ratioW, ratioH: tool.ratioH }),
    });
    invalidate();
    setNotice(done.note);
  };

  const handleVideoTool = async (
    source: NodeT,
    tool: VideoToolRequest,
  ): Promise<void> => {
    const baseTitle = source.title.trim() || "视频";
    try {
      if (tool.type === "hd") {
        await deriveVideoNode(source, {
          suffix: "高清",
          prompt:
            "高清化这段参考视频：画面内容、镜头运动、人物、构图、色彩与光影和原视频完全一致，只提升清晰度、分辨率与细节表现，去除噪点、模糊与压缩痕迹，输出高清版本。",
          generate: true,
        });
        setNotice("已在右侧新建「高清」节点并开始生成，原视频不动");
      } else if (tool.type === "desub") {
        await deriveVideoNode(source, {
          suffix: "去字幕",
          prompt:
            "把这段参考视频重新生成一遍：画面内容、镜头运动、人物、构图、色彩与原视频保持一致，但彻底去掉画面里的字幕、文字与水印，被文字遮住的画面自然补全，输出没有任何文字的干净画面。",
          generate: true,
        });
        setNotice("已在右侧新建「去字幕」节点并开始生成，原视频不动");
      } else if (tool.type === "reverse") {
        const frame = await extractVideoFrame(source);
        const image = await imageForInference(frame);
        const { prompt } = await api.jjDescribeImage({ image });
        const at = imageToolTarget(source);
        const created = await api.jjCreateNode({
          projectId,
          kind: "text",
          x: at.x,
          y: at.y,
        });
        await api.jjUpdateNode({
          id: created.node.id,
          title: `${baseTitle} · 反推提示词`,
          prompt,
          content: prompt,
        });
        await api.jjCreateEdge({
          projectId,
          fromNodeId: source.id,
          toNodeId: created.node.id,
        });
        setSelectedId(created.node.id);
        invalidate();
        setNotice(
          "反推好了：右侧文本节点里就是这段视频（抽帧画面）的生成提示词",
        );
      } else if (tool.type === "trim" || tool.type === "crop") {
        await processVideoToNode(source, tool);
      }
    } catch (e) {
      setNotice(`操作失败：${e instanceof Error ? e.message : String(e)}`);
      invalidate();
    }
  };

  const toWorld = (clientX: number, clientY: number) => {
    const rect = boardRef.current?.getBoundingClientRect() ?? null;
    const v = viewRef.current;
    const { x: bx, y: by } = boardXY(clientX, clientY, rect);
    return { x: (bx - v.x) / v.k, y: (by - v.y) / v.k, bx, by };
  };

  const zoomAt = (bx: number, by: number, nextK: number) => {
    const v = viewRef.current;
    const k = Math.min(2.5, Math.max(0.25, nextK));
    const wx = (bx - v.x) / v.k;
    const wy = (by - v.y) / v.k;
    setView({ k, x: bx - wx * k, y: by - wy * k });
  };

  /* wheel zoom (native listener so preventDefault works) */
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const { x: bx, y: by } = boardXY(e.clientX, e.clientY, rect);
      const v = viewRef.current;
      zoomAt(bx, by, v.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Escape closes the expanded viewer */
  useEffect(() => {
    if (!expand) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpand(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expand]);

  /* Escape also closes the floating canvas menus (create / node / connect);
   * until now they could only be dismissed by tapping somewhere else. */
  useEffect(() => {
    if (!createMenu && !ctxMenu && !edgeCreateMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setCreateMenu(null);
        setCtxMenu(null);
        setEdgeCreateMenu(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [createMenu, ctxMenu, edgeCreateMenu]);

  /* window-level move/up for drags, pans and pinches */
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const g = gestureRef.current;
      if (pointersRef.current.has(e.pointerId)) {
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (!g) return;
      if (g.type === "marquee") {
        const rect = boardRef.current?.getBoundingClientRect() ?? null;
        const { x: bx, y: by } = boardXY(e.clientX, e.clientY, rect);
        setMarqueeRect({ x1: g.sx, y1: g.sy, x2: bx, y2: by });
      } else if (g.type === "pan") {
        const pd = boardDelta(e.clientX - g.startX, e.clientY - g.startY);
        setView((v) => ({
          ...v,
          x: g.viewX + pd.x,
          y: g.viewY + pd.y,
        }));
      } else if (g.type === "node") {
        const w = toWorld(e.clientX, e.clientY);
        let nx = w.x - g.dx;
        let ny = w.y - g.dy;
        // "Moved" must compare against the node's position when the drag
        // started, not against 0: node coordinates are almost never 0, so
        // the old check marked every plain click as a drag and fired a
        // position save (plus a full refetch) on every node click.
        if (Math.hypot(nx - g.ox, ny - g.oy) > 0.5) g.moved = true;
        /* 智能参考线吸附（helper lines，画布专业版）：只拿附近
           节点比对边/中心，阈值约 8 屏幕像素，粉线高亮；
           按住 Alt 暂时关闭吸附。 */
        const dragged = (localNodes ?? nodes).find((n) => n.id === g.id);
        if (dragged && g.moved && !e.altKey) {
          const boxH = (n: NodeT) => (n.collapsed ? 56 : TITLE_H + n.h);
          const near = (localNodes ?? nodes)
            .filter(
              (n) =>
                n.id !== g.id &&
                Math.abs(n.x - nx) < 2200 &&
                Math.abs(n.y - ny) < 2200,
            )
            .slice(0, 160)
            .map((n) => ({ x: n.x, y: n.y, w: n.w, h: boxH(n) }));
          const snap = computeSnap(
            { x: nx, y: ny, w: dragged.w, h: boxH(dragged) },
            near,
            8 / Math.max(0.25, viewRef.current.k),
          );
          nx += snap.dx;
          ny += snap.dy;
          setHelperLines(snap.lines);
        } else if (helperLines.length > 0) {
          setHelperLines([]);
        }
        setLocalNodes((prev) =>
          (prev ?? nodes).map((n) => (n.id === g.id ? { ...n, x: nx, y: ny } : n)),
        );
      } else if (g.type === "edge") {
        // Draw the in-progress line imperatively: a setState per pointermove
        // re-renders the whole canvas and the line visibly jerks (抽) behind
        // the pointer, especially on touch devices.
        const w = toWorld(e.clientX, e.clientY);
        const from = (localNodes ?? nodes).find((n) => n.id === g.fromId);
        const path = tempEdgeRef.current;
        if (from && path) {
          const start = g.side === "right" ? anchorOut(from) : anchorIn(from);
          path.setAttribute("d", edgePath(start, { x: w.x, y: w.y }));
        }
      } else if (g.type === "pinch") {
        const pts = [...pointersRef.current.values()];
        if (pts.length >= 2 && pts[0] && pts[1]) {
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          const rect = boardRef.current?.getBoundingClientRect() ?? null;
          const mid = boardXY(
            (pts[0].x + pts[1].x) / 2,
            (pts[0].y + pts[1].y) / 2,
            rect,
          );
          const mx = mid.x;
          const my = mid.y;
          const k = Math.min(2.5, Math.max(0.25, g.k0 * (d / Math.max(1, g.d0))));
          setView({ k, x: mx - g.wx * k, y: my - g.wy * k });
        }
      }
    };
    const onUp = (e: PointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      const g = gestureRef.current;
      if (!g) return;
      if (g.type === "marquee") {
        const rect = boardRef.current?.getBoundingClientRect() ?? null;
        const { x: bx, y: by } = boardXY(e.clientX, e.clientY, rect);
        const v = viewRef.current;
        const wx1 = (Math.min(g.sx, bx) - v.x) / v.k;
        const wx2 = (Math.max(g.sx, bx) - v.x) / v.k;
        const wy1 = (Math.min(g.sy, by) - v.y) / v.k;
        const wy2 = (Math.max(g.sy, by) - v.y) / v.k;
        const picked = (localNodes ?? nodes)
          .filter(
            (n) =>
              n.kind !== "stage3d" &&
              n.x + n.w >= wx1 &&
              n.x <= wx2 &&
              n.y + n.h >= wy1 &&
              n.y <= wy2,
          )
          .map((n) => n.id);
        setBatchSelIds(picked);
        setMarqueeRect(null);
        if (picked.length > 0) {
          setNotice(`已框选 ${picked.length} 个节点，可加入批量队列`);
        }
      } else if (g.type === "node") {
        draggingRef.current = false;
        setHelperLines([]);
        if (g.moved) {
          const n = (localNodes ?? nodes).find((it) => it.id === g.id);
          if (n) {
            pushHistory({
              type: "moves",
              label: "移动节点",
              before: [{ id: n.id, x: g.ox, y: g.oy }],
              after: [{ id: n.id, x: n.x, y: n.y }],
            });
            updateNode.mutate({ id: n.id, x: n.x, y: n.y });
          }
        }
      } else if (g.type === "edge") {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const nodeEl = el?.closest("[data-node-id]");
        const targetId = nodeEl ? Number(nodeEl.getAttribute("data-node-id")) : NaN;
        if (!Number.isNaN(targetId) && targetId !== g.fromId) {
          if (g.side === "right") {
            createEdge.mutate({ fromNodeId: g.fromId, toNodeId: targetId });
          } else {
            createEdge.mutate({ fromNodeId: targetId, toNodeId: g.fromId });
          }
          pendingConnectRef.current = null;
        } else if (
          Number.isNaN(targetId) &&
          Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > 8 &&
          el != null &&
          boardRef.current?.contains(el)
        ) {
          // dropped on empty canvas: offer to create a node here and connect it
          const w = toWorld(e.clientX, e.clientY);
          // The drag gesture is over and this menu takes its place; clear
          // the click-to-connect state the port press armed, otherwise
          // cancelling the menu leaves it armed and the next innocent node
          // click completes a connection the user no longer expects.
          pendingConnectRef.current = null;
          setEdgeCreateMenu({
            wx: w.x,
            wy: w.y,
            cx: e.clientX,
            cy: e.clientY,
            fromId: g.fromId,
            side: g.side,
          });
        }
        setEdgeDrag(null);
      }
      if (g.type !== "pinch" || pointersRef.current.size < 2) {
        gestureRef.current = null;
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localNodes, nodes]);

  const onBoardPointerDown = (e: React.PointerEvent) => {
    if (e.target !== boardRef.current) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...pointersRef.current.values()];
    if (pts.length === 2 && pts[0] && pts[1]) {
      const rect = boardRef.current?.getBoundingClientRect() ?? null;
      const mid = boardXY(
        (pts[0].x + pts[1].x) / 2,
        (pts[0].y + pts[1].y) / 2,
        rect,
      );
      const mx = mid.x;
      const my = mid.y;
      const v = viewRef.current;
      gestureRef.current = {
        type: "pinch",
        d0: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        k0: v.k,
        cx: mx,
        cy: my,
        wx: (mx - v.x) / v.k,
        wy: (my - v.y) / v.k,
      };
      return;
    }
    if (e.shiftKey || marqueeMode) {
      const rect = boardRef.current?.getBoundingClientRect() ?? null;
      const { x: bx, y: by } = boardXY(e.clientX, e.clientY, rect);
      gestureRef.current = { type: "marquee", sx: bx, sy: by };
      setMarqueeRect({ x1: bx, y1: by, x2: bx, y2: by });
      return;
    }
    const v = viewRef.current;
    gestureRef.current = {
      type: "pan",
      startX: e.clientX,
      startY: e.clientY,
      viewX: v.x,
      viewY: v.y,
    };
    /* 2026-12-31 使用者反馈「点击有时候自动返回」：以前手指一落
       到画布空白就立刻取消选中、关掉节点编辑面板，想拖动画布
       看别处也把面板关了，像被自动返回。改为松手时确认是轻点
       （几乎没移动）才取消选中；拖动平移保持选中与面板。 */
  };

  const onBoardPointerUp = (e: React.PointerEvent) => {
    if (e.target !== boardRef.current) return;
    const g = gestureRef.current;
    if (
      g?.type === "pan" &&
      Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 6
    ) {
      setSelectedId(null);
      setSelectedEdgeId(null);
      setEdgeScissors(null);
      setCtxMenu(null);
      setCreateMenu(null);
      setEdgeCreateMenu(null);
      pendingConnectRef.current = null;
    }
    if (e.pointerType === "mouse") return;
    const now = Date.now();
    const last = lastTapRef.current;
    if (last && now - last.t < 350 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 40) {
      const w = toWorld(e.clientX, e.clientY);
      setCreateMenu({ wx: w.x, wy: w.y, cx: e.clientX, cy: e.clientY });
      lastTapRef.current = null;
    } else {
      lastTapRef.current = { t: now, x: e.clientX, y: e.clientY };
    }
  };

  const createAtCenter = (kind: Kind) => {
    const rect = boardRef.current?.getBoundingClientRect();
    const w = toWorld(
      (rect?.left ?? 0) + (rect?.width ?? 300) / 2,
      (rect?.top ?? 0) + (rect?.height ?? 300) / 2,
    );
    createNode.mutate({ kind, x: w.x - 150, y: w.y - 100 });
  };

  const handleNodeClickConnect = (node: NodeT, e: React.MouseEvent) => {
    // Clicks on controls inside the node (生成 / 删除 / 上传 / selects…)
    // also bubble up to this wrapper; they must not complete a pending
    // click-to-connect as a side effect.
    if (
      (e.target as HTMLElement).closest(
        "button,textarea,input,select,a,video,audio,[data-nodrag]",
      )
    ) {
      return;
    }
    const pending = pendingConnectRef.current;
    if (pending != null && pending.id !== node.id) {
      if (pending.side === "right") {
        createEdge.mutate({ fromNodeId: pending.id, toNodeId: node.id });
      } else {
        createEdge.mutate({ fromNodeId: node.id, toNodeId: pending.id });
      }
      pendingConnectRef.current = null;
    }
  };

  const uploadToNode = async (node: NodeT, file: File) => {
    if (file.size > 25 * 1024 * 1024) {
      setNotice(`「${file.name}」超过 25MB，暂时传不上来，请换小一点的文件`);
      return;
    }
    const typeOk =
      (node.kind === "image" && file.type.startsWith("image/")) ||
      (node.kind === "video" && file.type.startsWith("video/")) ||
      (node.kind === "audio" && file.type.startsWith("audio/"));
    if (!typeOk) {
      setNotice(
        `「${file.name}」和${KIND_LABEL[node.kind]}节点的类型对不上，已跳过`,
      );
      return;
    }
    setUploadingId(node.id);
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      await api.jjUploadMedia({
        nodeId: node.id,
        dataBase64,
        mimeType,
        filename: file.name,
      });
      invalidate();
    } catch (err) {
      setNotice(
        `上传失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setUploadingId(null);
    }
  };

  const centerWorld = () => {
    const rect = boardRef.current?.getBoundingClientRect();
    return toWorld(
      (rect?.left ?? 0) + (rect?.width ?? 300) / 2,
      (rect?.top ?? 0) + (rect?.height ?? 300) / 2,
    );
  };

  /** Upload files as brand-new nodes: image/video/audio become media nodes,
   *  text files become text nodes with the file's text as their content. */
  const uploadNewFiles = async (
    files: File[],
    at?: { x: number; y: number },
  ) => {
    setBoardUploading(true);
    try {
      let i = 0;
      for (const file of files) {
        const isImage = file.type.startsWith("image/");
        const isVideo = file.type.startsWith("video/");
        const isAudio = file.type.startsWith("audio/");
        const isText =
          file.type.startsWith("text/") || /\.(txt|md)$/i.test(file.name);
        if (!isImage && !isVideo && !isAudio && !isText) {
          setNotice(
            `「${file.name}」不是图片、视频、音频或文本文件，已跳过`,
          );
          continue;
        }
        if (file.size > 25 * 1024 * 1024) {
          setNotice(`「${file.name}」超过 25MB，暂时传不上来，请换小一点的文件`);
          continue;
        }
        const base = at ?? centerWorld();
        const kind: Kind = isImage
          ? "image"
          : isVideo
            ? "video"
            : isAudio
              ? "audio"
              : "text";
        const res = await api.jjCreateNode({
          projectId,
          kind,
          x: base.x - 150 + i * 36,
          y: base.y - 16 + i * 36,
        });
        const stem = file.name.replace(/\.[^.]+$/, "").slice(0, 40).trim();
        if (stem) await api.jjUpdateNode({ id: res.node.id, title: stem });
        setSelectedId(res.node.id);
        if (isText) {
          const text = await file.text();
          await api.jjUpdateNode({ id: res.node.id, content: text });
        } else {
          await uploadToNode(res.node, file);
        }
        invalidate();
        i += 1;
      }
      if (i > 0) {
        setNotice(
          "已上传到画布，连线或在提示词里 @ 它，就能给其他节点当参考（生成时以文字说明传入，不是像素级参考；音频节点还能在节点里选配音模型、把文本生成成配音）",
        );
      }
    } catch (err) {
      setNotice(
        `上传失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBoardUploading(false);
    }
  };

  useEffect(() => setConfirmDeleteSel(false), [selectedId]);

  /* Delete / Backspace removes the selected node or edge (not while typing) */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const t = e.target as HTMLElement | null;
      if (t && t.closest("input, textarea, select, [contenteditable]")) return;
      if (batchSelIds.length > 0) {
        e.preventDefault();
        void deleteSelection();
      } else if (selectedId != null) {
        e.preventDefault();
        deleteNode.mutate(selectedId);
      } else if (selectedEdgeId != null) {
        e.preventDefault();
        deleteEdge.mutate(selectedEdgeId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedEdgeId, batchSelIds, nodes]);

  const fitView = () => {
    if (nodes.length === 0) {
      setView({ x: 40, y: 24, k: 1 });
      return;
    }
    const rect = boardRef.current?.getBoundingClientRect();
    const vw = rect?.width ?? 800;
    const vh = rect?.height ?? 600;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + TITLE_H + n.h + 120);
    }
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);
    const k = Math.min(
      1.2,
      Math.max(0.2, Math.min((vw - 32) / bw, (vh - 32) / bh)),
    );
    setView({
      k,
      x: (vw - bw * k) / 2 - minX * k,
      y: (vh - bh * k) / 2 - minY * k,
    });
  };

  const selectedEdge = edges.find((e) => e.id === selectedEdgeId) ?? null;
  const selectedNode =
    selectedId != null ? (nodeById.get(selectedId) ?? null) : null;

  /* ---- 第一批开源借鉴升级的画布接线（2026-12-31） ---- */
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const update = () =>
      setBoardSize({ w: el.clientWidth || 800, h: el.clientHeight || 600 });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* Ctrl/⌘+K 打开/关闭命令面板（画布内任意处，包括输入框里——
   * 这是命令面板的通用约定；Esc 在面板内关闭）。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
      /* / 快捷面板（不在输入框里时）：与 Ctrl+K 同一个命令面板。 */
      if (
        e.key === "/" &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLTextAreaElement) &&
        !(e.target instanceof HTMLSelectElement)
      ) {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const centerOnWorld = (wx: number, wy: number) => {
    const rect = boardRef.current?.getBoundingClientRect();
    const bw = rect?.width ?? boardSize.w;
    const bh = rect?.height ?? boardSize.h;
    setView((v) => ({ ...v, x: bw / 2 - wx * v.k, y: bh / 2 - wy * v.k }));
  };

  /* 搜索/分镜表/体检定位：选中并把节点移到视图中央；缩放太小
   * 时顺带放大到看得清的程度。 */
  const jumpToNode = (n: NodeT) => {
    setSelectedId(n.id);
    setSelectedEdgeId(null);
    setToolPanel(null);
    const rect = boardRef.current?.getBoundingClientRect();
    const bw = rect?.width ?? boardSize.w;
    const bh = rect?.height ?? boardSize.h;
    setView((v) => {
      const k = v.k < 0.55 ? 0.8 : v.k;
      return {
        k,
        x: bw / 2 - (n.x + n.w / 2) * k,
        y: bh / 2 - (n.y + (TITLE_H + n.h) / 2) * k,
      };
    });
  };

  /* ---- 第三批开源借鉴升级的画布接线（2026-12-31） ----
     时间线/资产库/分组帧/连线分色与上下游高亮/对齐分布整理/
     快捷键/视口裁剪。只学 ComfyUI、React Flow、Excalidraw、
     tldraw、OpenDirector 的设计，自研实现，未抄码。 */
  const groups = data?.groups ?? [];
  const collapsedGroupIds = new Set(
    groups.filter((g) => g.collapsed).map((g) => g.id),
  );
  const groupMembers = (gid: number) => nodes.filter((n) => n.groupId === gid);
  const groupBox = (gid: number) => {
    const members = groupMembers(gid);
    if (members.length === 0) return null;
    const pad = 26;
    const minX = Math.min(...members.map((n) => n.x)) - pad;
    const minY = Math.min(...members.map((n) => n.y)) - pad - 34;
    const maxX = Math.max(...members.map((n) => n.x + n.w)) + pad;
    const maxY =
      Math.max(...members.map((n) => n.y + TITLE_H + n.h)) + pad;
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, members };
  };
  /* 折叠分组的连线锚点落在分组框边上，折叠时连线仍可辨识。 */
  const anchorFor = (n: NodeT, side: "in" | "out") => {
    if (n.groupId != null && collapsedGroupIds.has(n.groupId)) {
      const box = groupBox(n.groupId);
      if (box)
        return side === "out"
          ? { x: box.x + box.w, y: box.y + box.h / 2 }
          : { x: box.x, y: box.y + box.h / 2 };
    }
    return side === "out" ? anchorOut(n) : anchorIn(n);
  };
  /* 选中节点的全部上游/下游链路（BFS），无关节点淡化。 */
  const chainSets = (() => {
    if (selectedId == null)
      return { up: new Set<number>(), down: new Set<number>() };
    const up = new Set<number>();
    const down = new Set<number>();
    const walk = (
      start: number,
      dir: "up" | "down",
      into: Set<number>,
    ) => {
      const queue = [start];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (cur == null) continue;
        for (const e of edges) {
          const nextId =
            dir === "up"
              ? e.toNodeId === cur
                ? e.fromNodeId
                : null
              : e.fromNodeId === cur
                ? e.toNodeId
                : null;
          if (nextId != null && nextId !== selectedId && !into.has(nextId)) {
            into.add(nextId);
            queue.push(nextId);
          }
        }
      }
    };
    walk(selectedId, "up", up);
    walk(selectedId, "down", down);
    return { up, down };
  })();
  const inChain = (id: number) =>
    selectedId == null ||
    id === selectedId ||
    chainSets.up.has(id) ||
    chainSets.down.has(id);

  const applyMoves = async (
    label: string,
    moves: { id: number; x: number; y: number }[],
    recordUndo = true,
  ) => {
    /* 锁定节点位置不动（对齐/整理/分布自动跳过并说明） */
    const lockedCount = moves.filter(
      (m) => nodeById.get(m.id)?.locked,
    ).length;
    moves = moves.filter((m) => !nodeById.get(m.id)?.locked);
    if (lockedCount > 0)
      setNotice(`${label}：${lockedCount} 个锁定节点位置未动`);
    if (moves.length === 0) return;
    if (recordUndo) {
      pushHistory({
        type: "moves",
        label,
        before: moves
          .map((m) => {
            const n = nodeById.get(m.id);
            return n ? { id: n.id, x: n.x, y: n.y } : null;
          })
          .filter((m): m is { id: number; x: number; y: number } => m != null),
        after: moves,
      });
    }
    if (recordUndo) {
      setUndoMoves({
        label,
        moves: moves
          .map((m) => {
            const n = nodeById.get(m.id);
            return n ? { id: n.id, x: n.x, y: n.y } : null;
          })
          .filter((m): m is { id: number; x: number; y: number } => m != null),
      });
    }
    setLocalNodes((prev) => {
      const base = prev ?? nodes;
      const byId = new Map(moves.map((m) => [m.id, m]));
      return base.map((n) => {
        const m = byId.get(n.id);
        return m ? { ...n, x: m.x, y: m.y } : n;
      });
    });
    try {
      await api.jjMoveNodes({ moves });
      invalidate();
    } catch (e) {
      setNotice(
        `${label}失败：${e instanceof Error ? e.message : String(e)}`,
      );
      setLocalNodes(null);
      invalidate();
    }
  };

  const selNodes = batchSelIds
    .map((id) => nodeById.get(id))
    .filter((n): n is NodeT => n != null);
  const alignSel = (
    mode: "left" | "centerX" | "right" | "top" | "centerY" | "bottom",
  ) => {
    if (selNodes.length < 2) return;
    const minX = Math.min(...selNodes.map((n) => n.x));
    const maxX = Math.max(...selNodes.map((n) => n.x + n.w));
    const minY = Math.min(...selNodes.map((n) => n.y));
    const maxY = Math.max(...selNodes.map((n) => n.y + TITLE_H + n.h));
    const moves = selNodes.map((n) => {
      switch (mode) {
        case "left":
          return { id: n.id, x: minX, y: n.y };
        case "right":
          return { id: n.id, x: maxX - n.w, y: n.y };
        case "centerX":
          return { id: n.id, x: (minX + maxX) / 2 - n.w / 2, y: n.y };
        case "top":
          return { id: n.id, x: n.x, y: minY };
        case "bottom":
          return { id: n.id, x: n.x, y: maxY - TITLE_H - n.h };
        case "centerY":
          return {
            id: n.id,
            x: n.x,
            y: (minY + maxY) / 2 - (TITLE_H + n.h) / 2,
          };
      }
    });
    void applyMoves("对齐", moves);
  };
  const distributeSel = (axis: "x" | "y") => {
    if (selNodes.length < 3) {
      setNotice("等距分布至少框选 3 个节点");
      return;
    }
    const sorted = [...selNodes].sort((a, b) =>
      axis === "x" ? a.x - b.x : a.y - b.y,
    );
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    if (!first || !last) return;
    const span =
      axis === "x" ? last.x - first.x : last.y - first.y;
    const step = span / (sorted.length - 1);
    const moves = sorted.map((n, i) =>
      axis === "x"
        ? { id: n.id, x: first.x + step * i, y: n.y }
        : { id: n.id, x: n.x, y: first.y + step * i },
    );
    void applyMoves(axis === "x" ? "横向等距分布" : "纵向等距分布", moves);
  };
  /* 一键整理：按类型分列、列内按分镜顺序排布。二次确认后执行，
     可撤销。只动位置，不动内容与连线。 */
  const tidyCanvas = () => {
    const order: Kind[] = ["text", "search", "image", "audio", "video", "stage3d"];
    const storyIndex = new Map(
      storyboardRows(nodes, edges).map((r, i) => [r.node.id, i]),
    );
    const moves: { id: number; x: number; y: number }[] = [];
    let colX = 60;
    for (const kind of order) {
      const col = nodes
        .filter((n) => n.kind === kind)
        .sort(
          (a, b) =>
            (storyIndex.get(a.id) ?? a.id) - (storyIndex.get(b.id) ?? b.id),
        );
      if (col.length === 0) continue;
      let y = 60;
      let colW = 0;
      for (const n of col) {
        moves.push({ id: n.id, x: colX, y });
        y += TITLE_H + n.h + 60;
        colW = Math.max(colW, n.w);
      }
      colX += colW + 120;
    }
    setConfirmTidy(false);
    void applyMoves("一键整理", moves).then(() => fitView());
  };
  /* 全景连线布局（2027-01-01 用户参考图定版）：左侧角色资产
     （四视图设定图一列、面部特写/四视图节点一列、场景道具
     资产一列），右侧分镜图多列、视频/配音/文本靠右，中间留
     大片空档让连线全量展开成网。只改位置+连线显示模式，
     不改生成引用（参考门禁角色≤2+场景1+道具1 不变）；
     链路/泳道模式保留可切换，整理可撤销。打开带资产+多镜
     的项目时自动排一次（见下方 panoramaAuto），之后尊重
     用户自己的排布，点「全景连线」可随时重排。 */
  const panoramaParts = () => {
    const st = (n: (typeof nodes)[number]) => parseSettings(n);
    const isAsset = (n: (typeof nodes)[number]) =>
      n.kind === "image" &&
      (st(n)["lazyRole"] === "asset" ||
        n.title.trim().startsWith("资产·") ||
        Boolean(st(n)["assetType"]));
    const charAssets = nodes
      .filter(
        (n) =>
          isAsset(n) &&
          st(n)["lazyRole"] !== "face-view" &&
          (st(n)["assetType"] ?? "character") === "character",
      )
      .sort((a, b) => a.y - b.y || a.id - b.id);
    const faceViews = nodes
      .filter(
        (n) =>
          st(n)["lazyRole"] === "face-view" ||
          n.title.trim().startsWith("四视图·"),
      )
      .sort((a, b) => a.y - b.y || a.id - b.id);
    const otherAssets = nodes
      .filter(
        (n) =>
          isAsset(n) &&
          st(n)["lazyRole"] !== "face-view" &&
          (st(n)["assetType"] ?? "character") !== "character",
      )
      .sort((a, b) => a.y - b.y || a.id - b.id);
    const shotImages = nodes
      .filter(
        (n) =>
          n.kind === "image" &&
          (st(n)["lazyRole"] === "shot-image" || /分镜图/.test(n.title)),
      )
      .sort(
        (a, b) =>
          Number(st(a)["lazyEpisode"] ?? 0) -
            Number(st(b)["lazyEpisode"] ?? 0) ||
          Number(st(a)["shot"] ?? 0) - Number(st(b)["shot"] ?? 0) ||
          a.id - b.id,
      );
    return { charAssets, faceViews, otherAssets, shotImages };
  };
  const panoramaLayout = (auto = false) => {
    const { charAssets, faceViews, otherAssets, shotImages } =
      panoramaParts();
    const placed = new Set<number>();
    const moves: { id: number; x: number; y: number }[] = [];
    const placeColumn = (
      col: (typeof nodes)[number][],
      x: number,
      startY = 60,
    ): number => {
      let y = startY;
      let colW = 0;
      for (const n of col) {
        moves.push({ id: n.id, x, y });
        placed.add(n.id);
        y += TITLE_H + n.h + 40;
        colW = Math.max(colW, n.w);
      }
      return col.length > 0 ? colW : 0;
    };
    let x = 60;
    const charW = placeColumn(charAssets, x);
    if (charW > 0) x += charW + 70;
    const faceW = placeColumn(faceViews, x);
    if (faceW > 0) x += faceW + 70;
    const otherW = placeColumn(otherAssets, x);
    if (otherW > 0) x += otherW + 70;
    /* 中间空档：连线全量展开的扇面区（参考图那种蓝线网）。 */
    if (charAssets.length + faceViews.length + otherAssets.length > 0)
      x += 900;
    const rowsPerCol = 8;
    for (let c = 0; c * rowsPerCol < shotImages.length; c++) {
      const col = shotImages.slice(c * rowsPerCol, (c + 1) * rowsPerCol);
      const w = placeColumn(col, x);
      x += w + 70;
    }
    const rest = nodes.filter((n) => !placed.has(n.id));
    const restOrder: Kind[] = ["video", "audio", "text", "search", "image", "stage3d"];
    for (const kind of restOrder) {
      const col = rest.filter((n) => n.kind === kind);
      if (col.length === 0) continue;
      for (let c = 0; c * rowsPerCol < col.length; c++) {
        const slice = col.slice(c * rowsPerCol, (c + 1) * rowsPerCol);
        const w = placeColumn(slice, x);
        x += w + 70;
      }
    }
    applyEdgeMode("all");
    try {
      localStorage.setItem(`jiuwei.panoramaAuto.${projectId}`, "1");
    } catch { /* 记不住下次再自动排一次，可撤销 */ }
    /* 按新位置适配全图（不能用旧 nodes 坐标的 fitView，
       那会把视图对准排版前的位置）。 */
    const moveById = new Map(moves.map((m) => [m.id, m]));
    const rect = boardRef.current?.getBoundingClientRect();
    const vw = rect?.width ?? boardSize.w;
    const vh = rect?.height ?? boardSize.h;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      const m = moveById.get(n.id);
      const nx = m ? m.x : n.x;
      const ny = m ? m.y : n.y;
      minX = Math.min(minX, nx);
      minY = Math.min(minY, ny);
      maxX = Math.max(maxX, nx + n.w);
      maxY = Math.max(maxY, ny + TITLE_H + n.h + 80);
    }
    if (Number.isFinite(minX)) {
      const bw = Math.max(1, maxX - minX);
      const bh = Math.max(1, maxY - minY);
      const k = Math.min(
        1.2,
        Math.max(0.08, Math.min((vw - 24) / bw, (vh - 24) / bh)),
      );
      setView({
        k,
        x: (vw - bw * k) / 2 - minX * k,
        y: (vh - bh * k) / 2 - minY * k,
      });
    }
    void applyMoves("全景连线布局", moves);
    setNotice(
      auto
        ? "已按你要的全景连线打开：左边角色四视图资产、右边分镜图、连线全量展开。生成参考门禁不变（角色≤2+场景1+道具1）；不喜欢可点「撤销全景连线布局」，或点「连线·全部」切链路模式。"
        : "已切到全景连线：角色四视图资产在左、分镜图在右、连线全量显示。生成参考门禁不变（角色≤2+场景1+道具1）；点「连线·全部」可切链路模式，整理可撤销。",
    );
  };
  /* 补四视图：存量角色资产统一改前后左右四视图设定图+
     面部特写+连出场分镜（服务端 jjCanvasFourViewAssets，
     不自动生成不花额度），补完自动全景排版。 */
  const panoramaLayoutRef = useRef(panoramaLayout);
  panoramaLayoutRef.current = panoramaLayout;
  const [fourViewBusy, setFourViewBusy] = useState(false);
  const runFourViewAssets = async () => {
    if (fourViewBusy) return;
    setFourViewBusy(true);
    try {
      const r = await api.jjCanvasFourViewAssets({ projectId });
      invalidate();
      setNotice(r.message);
      if (r.ok) {
        /* 等新节点落进查询数据后再排版，面部特写列才排得进。 */
        window.setTimeout(() => panoramaLayoutRef.current(), 600);
      }
    } catch (e) {
      setNotice(
        `补四视图失败：${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setFourViewBusy(false);
    }
  };
  /* 补连线（2027-01-02）：按资产出场关系与懒人流水线链
     幂等补齐缺失连线，只补线不改内容不生成。补完切到
     「连线·全部」让用户立刻看见。 */
  const [repairBusy, setRepairBusy] = useState(false);
  const runRepairEdges = async () => {
    if (repairBusy) return;
    setRepairBusy(true);
    try {
      const r = await api.jjCanvasRepairEdges({ projectId });
      applyEdgeMode("all");
      invalidate();
      setNotice(r.message);
    } catch (e) {
      setNotice(
        `补连线失败：${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setRepairBusy(false);
    }
  };
  const createGroupFromSel = async () => {
    if (selNodes.length === 0) {
      setNotice("先框选要分组的节点（左下角「框选」或 Shift 拖动），再建分组");
      return;
    }
    try {
      await api.jjCreateGroup({
        projectId,
        name: `分组 ${groups.length + 1}`,
        color: "#5ea9b8",
        nodeIds: selNodes.map((n) => n.id),
      });
      setBatchSelIds([]);
      invalidate();
      setNotice(`已把 ${selNodes.length} 个节点建成一个分组，拖分组标题可整组移动`);
    } catch (e) {
      setNotice(`建分组失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const dissolveGroupOfSelected = async () => {
    const gid = selectedNode?.groupId ?? selNodes[0]?.groupId ?? null;
    if (gid == null) {
      setNotice("选中节点不在任何分组里");
      return;
    }
    try {
      await api.jjDeleteGroup({ id: gid });
      invalidate();
      setNotice("分组已解散，组内节点原样保留");
    } catch (e) {
      setNotice(`解散分组失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  /* 整组拖动：拖分组标题栏，成员跟随，松手批量保存位置。 */
  const startGroupDrag = (e: React.PointerEvent, gid: number) => {
    e.stopPropagation();
    const members = groupMembers(gid);
    if (members.length === 0) return;
    const start = toWorld(e.clientX, e.clientY);
    const origin = members.map((n) => ({ id: n.id, x: n.x, y: n.y }));
    let lastMoves = origin;
    const onMove = (ev: PointerEvent) => {
      const w = toWorld(ev.clientX, ev.clientY);
      const dx = w.x - start.x;
      const dy = w.y - start.y;
      lastMoves = origin.map((o) => ({ id: o.id, x: o.x + dx, y: o.y + dy }));
      const byId = new Map(lastMoves.map((m) => [m.id, m]));
      setLocalNodes((prev) =>
        (prev ?? nodes).map((n) => {
          const m = byId.get(n.id);
          return m ? { ...n, x: m.x, y: m.y } : n;
        }),
      );
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      const moved = lastMoves.some((m, i) => {
        const o = origin[i];
        return o != null && (Math.abs(m.x - o.x) > 1 || Math.abs(m.y - o.y) > 1);
      });
      if (moved) {
        setUndoMoves({ label: "整组拖动", moves: origin });
        void api
          .jjMoveNodes({ moves: lastMoves })
          .then(invalidate)
          .catch((err: unknown) =>
            setNotice(
              `整组拖动保存失败：${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      } else {
        setLocalNodes(null);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  /* 资产库跨项目定位落地：数据到齐后聚焦目标节点（只跳一次）。 */
  const focusedRef = useRef<number | null>(null);
  useEffect(() => {
    if (focusNodeId == null || focusedRef.current === focusNodeId) return;
    const n = nodes.find((x) => x.id === focusNodeId);
    if (!n) return;
    focusedRef.current = focusNodeId;
    jumpToNode(n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNodeId, data]);

  /* ---- 画布专业版：运行选中/下游/全部/只重跑变化/中断 ---- */
  const runnableKind = (n: NodeT) => n.kind !== "stage3d";
  const runSelected = () => {
    const ids = selectionIds();
    if (ids.length === 0) {
      setNotice("先选中要运行的节点");
      return;
    }
    if (ids.length === 1) {
      const n = nodes.find((x) => x.id === ids[0]);
      if (!n) return;
      if (!runnableKind(n)) {
        setNotice("导演台节点在导演台里运行，不走生成队列");
        return;
      }
      generate.mutate(n);
      return;
    }
    void startBatch(ids.filter((id) => {
      const n = nodes.find((x) => x.id === id);
      return n != null && runnableKind(n);
    }));
  };
  const runDownstream = (startId?: number) => {
    const from = startId ?? selectedId;
    if (from == null) {
      setNotice("先选中一个节点，再运行它的下游");
      return;
    }
    const down = downstreamIds(from).filter((id) => {
      const n = nodes.find((x) => x.id === id);
      return n != null && runnableKind(n);
    });
    if (down.length === 0) {
      setNotice("这个节点没有可运行的下游（先连线到生成节点）");
      return;
    }
    setNotice(`运行下游 ${down.length} 个节点（进批量队列，含付费先确认总价）`);
    void startBatch(down);
  };
  const runAll = () => {
    const ids = nodes.filter(runnableKind).map((n) => n.id);
    if (ids.length === 0) {
      setNotice("画布上没有可运行的节点");
      return;
    }
    void startBatch(ids);
  };
  const rerunChanged = async (nodeIds?: number[], confirmPaid = false) => {
    try {
      const res = await api.jjRerunChanged({
        projectId,
        ...(nodeIds && nodeIds.length > 0 ? { nodeIds } : {}),
        confirmPaid,
      });
      if (res.needsConfirm) {
        setPendingRerun({
          estimate: {
            items: res.changed.map((c) => ({
              nodeId: c.nodeId,
              nodeTitle: c.nodeTitle,
              kind: "",
              channel: c.reason,
              model: "",
              estYuan: c.estYuan,
              priceNote: c.priceNote,
              skipReason: "",
            })),
            totalYuan: res.totalYuan,
            hasPaid: res.hasPaid,
            runnableCount: res.changed.length,
          },
          nodeIds,
        });
        setNotice(res.message);
        return;
      }
      queueHaltRef.current = false;
      setQueueHalted(false);
      setPendingRerun(null);
      setNotice(res.message);
      void batchTasksQuery.refetch();
      invalidate();
    } catch (e) {
      setNotice(`只重跑变化失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const interruptQueue = async () => {
    try {
      const res = await api.jjInterruptBatch({ projectId });
      queueHaltRef.current = true;
      setQueueHalted(true);
      setNotice(res.message);
      void batchTasksQuery.refetch();
    } catch (e) {
      setNotice(`中断失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /* 快捷键全集（画布专业版补全）：输入框聚焦时单键不触发；
     Ctrl 组合键在输入框内只放行撤销/保存等浏览器行为由页面处理
     的几项（Ctrl+S 保存提示、Ctrl+Enter 运行选中）。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!(
        t && t.closest("input, textarea, select, [contenteditable]")
      );
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "s") {
        e.preventDefault();
        invalidate();
        setNotice("画布自动保存中，当前位置与内容已同步服务端");
        return;
      }
      if (mod && e.key === "Enter") {
        e.preventDefault();
        runSelected();
        return;
      }
      if (typing) return;
      if (mod && key === "g") {
        e.preventDefault();
        if (e.shiftKey) void dissolveGroupOfSelected();
        else void createGroupFromSel();
        return;
      }
      if (mod && key === "d") {
        e.preventDefault();
        void copySelection();
        return;
      }
      if (mod && key === "a") {
        e.preventDefault();
        setBatchSelIds(nodes.map((n) => n.id));
        setNotice(`已全选 ${nodes.length} 个节点`);
        return;
      }
      if (mod && key === "z" && !e.shiftKey) {
        e.preventDefault();
        void undoHistory();
        return;
      }
      if (mod && (key === "y" || (key === "z" && e.shiftKey))) {
        e.preventDefault();
        void redoHistory();
        return;
      }
      if (mod && key === "l") {
        e.preventDefault();
        tidyCanvas();
        return;
      }
      if (mod || e.altKey) return;
      if (e.key === "F1") {
        e.preventDefault();
        setHelpOpen((v) => !v);
      } else if (e.key === "?") {
        e.preventDefault();
        setHelpOpen((v) => !v);
      } else if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        runAll();
      } else if (e.key === " ") {
        e.preventDefault();
        if (!spacePanRef.current) {
          spacePanRef.current = true;
          setSpacePan(true);
        }
      } else if (key === "f") {
        fitView();
      } else if (key === "l") {
        const ids = selectionIds();
        if (ids.length > 0) {
          const anyUnlocked = ids.some(
            (id) => !nodes.find((n) => n.id === id)?.locked,
          );
          void patchNodes(
            ids,
            { locked: anyUnlocked },
            anyUnlocked ? "已锁定选中节点位置" : "已解锁选中节点",
          );
        }
      } else if (e.key === "0") {
        const rect = boardRef.current?.getBoundingClientRect();
        if (rect) zoomAt(rect.width / 2, rect.height / 2, 1);
      } else if (e.key === "1") {
        setTimelineOpen(false);
        setAssetsOpen(false);
      } else if (e.key === "2") {
        setTimelineOpen((v) => !v);
      } else if (e.key === "3") {
        setAssetsOpen((v) => !v);
      } else if (e.key === "Escape") {
        if (libraryOpen) setLibraryOpen(false);
        else if (helpOpen) setHelpOpen(false);
        else if (assetsOpen) setAssetsOpen(false);
        else if (timelineOpen) setTimelineOpen(false);
        else if (toolPanel) setToolPanel(null);
        else {
          setSelectedId(null);
          setSelectedEdgeId(null);
          setBatchSelIds([]);
        }
      } else if (
        selectedNode &&
        ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)
      ) {
        e.preventDefault();
        const step = e.shiftKey ? 50 : 5;
        const dx =
          e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy =
          e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        void applyMoves(
          "微移节点",
          [{ id: selectedNode.id, x: selectedNode.x + dx, y: selectedNode.y + dy }],
          false,
        );
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") {
        spacePanRef.current = false;
        setSpacePan(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNode, selNodes, helpOpen, assetsOpen, timelineOpen, toolPanel, nodes, edges, libraryOpen, selectedEdgeId, batchSelIds, selectedId]);

  const paletteActions: PaletteAction[] = [
    ...CREATE_KINDS.map((kind) => ({
      label: `新建${KIND_LABEL[kind]}节点`,
      hint: "在当前视图中央新建",
      run: () => createAtCenter(kind),
    })),
    {
      label: "新建脚本节点",
      hint: "结构化分镜：[场景][角色][动作][镜头][台词]+转场/停留时长",
      run: () => {
        const rect = boardRef.current?.getBoundingClientRect();
        const w = toWorld(
          (rect?.left ?? 0) + (rect?.width ?? 300) / 2,
          (rect?.top ?? 0) + (rect?.height ?? 300) / 2,
        );
        void api
          .jjCreateScriptNode({ projectId, x: w.x - 180, y: w.y - 160 })
          .then(() => invalidate());
      },
    },
    {
      label: "镜头轨迹绘制",
      hint: "画一条轨迹，自动转成运镜提示词节点",
      run: () => { setTrackPoints([]); setTrackPadOpen(true); },
    },
    {
      label: "打包流程为 Skill 模板",
      hint: "把当前画布流程存成技能草稿（默认停用）",
      run: () => {
        void api
          .jjPackWorkflowSkill({ projectId, name: "" })
          .then((r) => setNotice(r.message))
          .catch((e) => setNotice(`打包失败：${e instanceof Error ? e.message : String(e)}`));
      },
    },
    {
      label: "全图适配",
      hint: "把全部节点收进当前视图",
      run: fitView,
    },
    {
      label: "打开分镜表",
      hint: "按连线顺序列表，可导出 CSV / Markdown",
      run: () => setToolPanel("storyboard"),
    },
    {
      label: "角色锁定包",
      hint: "跨项目复用的角色外观锁，插入画布连线或 @ 引用",
      run: () => setToolPanel("packs"),
    },
    {
      label: "批量队列",
      hint: "勾选节点批量生成，先预估费用，含付费先确认",
      run: () => setToolPanel("queue"),
    },
    {
      label: "生成前体检",
      hint: "检查提示词、引用、参考图、台词与通道配置",
      run: () => setToolPanel("preflight"),
    },
    {
      label: minimapOpen ? "收起小地图" : "打开小地图",
      hint: "画布角落的节点分布与视口框",
      run: () => setMinimapOpen((v) => !v),
    },
    {
      label: "打开时间线",
      hint: "画面/配音/文本三轨，可调整分镜顺序（快捷键 2）",
      run: () => setTimelineOpen(true),
    },
    {
      label: "打开资产库",
      hint: "跨项目检索、收藏、打标签、复用资产（快捷键 3）",
      run: () => setAssetsOpen(true),
    },
    {
      label: "快捷键与开源学习",
      hint: "快捷键全集与借鉴的开源项目说明（快捷键 ?）",
      run: () => setHelpOpen(true),
    },
    {
      label: edgeMode === "all" ? "连线：只显当前链路" : edgeMode === "focus" ? "连线：隐藏" : "连线：显示全部",
      hint: "默认全量展开成网；资产到分镜是蓝线",
      run: cycleEdgeMode,
    },
    {
      label: "全景连线布局",
      hint: "左角色四视图资产、右分镜图、连线全量展开",
      run: () => panoramaLayout(),
    },
    {
      label: "补四视图资产",
      hint: "存量角色资产改前后左右四视图+面部特写并连出场分镜",
      run: () => void runFourViewAssets(),
    },
    {
      label: "重置视图",
      hint: "回到 100% 缩放与默认位置（快捷键 0 只改缩放）",
      run: () => setView({ x: 40, y: 24, k: 1 }),
    },
    {
      label: "节点库与模板",
      hint: "分类搜索节点、拖拽建节点、流水线模板、我的模板",
      run: () => setLibraryOpen(true),
    },
    {
      label: "运行选中节点",
      hint: "Ctrl+Enter；多选进批量队列",
      run: runSelected,
    },
    {
      label: "运行下游",
      hint: "选中节点的全部下游进批量队列，含付费先确认",
      run: () => runDownstream(),
    },
    {
      label: "运行全部节点",
      hint: "Shift+Enter；全部可生成节点进批量队列",
      run: runAll,
    },
    {
      label: "只重跑变化",
      hint: "只重跑内容或上游变了的节点及下游，未变化跳过省额度",
      run: () => void rerunChanged(),
    },
    {
      label: "中断运行队列",
      hint: "取消全部排队、停后续调度；已发出的请求如实等它完成",
      run: () => void interruptQueue(),
    },
    {
      label: "撤销",
      hint: "Ctrl+Z：移位/拉伸/建删节点/连线",
      run: () => void undoHistory(),
    },
    {
      label: "重做",
      hint: "Ctrl+Y 或 Ctrl+Shift+Z",
      run: () => void redoHistory(),
    },
    {
      label: "复制选中节点",
      hint: "Ctrl+D",
      run: () => void copySelection(),
    },
    {
      label: "全选节点",
      hint: "Ctrl+A",
      run: () => setBatchSelIds(nodes.map((n) => n.id)),
    },
    {
      label: "锁定/解锁选中节点",
      hint: "快捷键 L；锁定后位置不动",
      run: () => {
        const ids = selectionIds();
        if (ids.length === 0) return;
        const anyUnlocked = ids.some(
          (id) => !nodes.find((n) => n.id === id)?.locked,
        );
        void patchNodes(ids, { locked: anyUnlocked }, anyUnlocked ? "已锁定" : "已解锁");
      },
    },
    {
      label: "一键整理（自动布局）",
      hint: "Ctrl+L：按类型分列排布，可撤销",
      run: tidyCanvas,
    },
    {
      label: "存选中为我的模板",
      hint: "在节点库里命名保存、跨项目复用",
      run: () => setLibraryOpen(true),
    },
    {
      label: "导出分镜表",
      hint: "打开分镜表导出 CSV / Markdown",
      run: () => setToolPanel("storyboard"),
    },
  ];

  /* 视频截帧/尾帧落成图片节点：抽帧（当前播放帧或尾帧）→ 右侧
   * 新建图片节点上传帧图 → 连线回原视频。返回新节点位置供
   * 尾帧续接接着建视频节点。 */
  const frameToImageNode = async (
    source: NodeT,
    mode: "current" | "tail",
  ): Promise<{ id: number; x: number; y: number; w: number }> => {
    let atOpt: number | "tail" = "tail";
    if (mode === "current") {
      const el = boardRef.current?.querySelector<HTMLVideoElement>(
        `[data-node-id="${source.id}"] video`,
      );
      atOpt = el && Number.isFinite(el.currentTime) ? el.currentTime : 0;
    }
    const frame = await extractVideoFrame(source, atOpt);
    const bmp = await createImageBitmap(frame);
    const nodeW = 300;
    const nodeH = Math.min(
      600,
      Math.max(60, Math.round((nodeW * bmp.height) / Math.max(1, bmp.width))),
    );
    bmp.close();
    const at = imageToolTarget(source);
    const baseTitle = source.title.trim() || "视频";
    const created = await api.jjCreateNode({
      projectId,
      kind: "image",
      x: at.x,
      y: at.y,
    });
    const id = created.node.id;
    await api.jjUpdateNode({
      id,
      title: `${baseTitle} · ${mode === "tail" ? "尾帧" : "截帧"}`,
      w: nodeW,
      h: nodeH,
    });
    await api.jjUploadMedia({
      nodeId: id,
      dataBase64: await blobToBase64(frame),
      mimeType: "image/jpeg",
      filename: `${baseTitle}-${mode === "tail" ? "尾帧" : "截帧"}.jpg`,
    });
    await api.jjCreateEdge({
      projectId,
      fromNodeId: source.id,
      toNodeId: id,
    });
    return { id, x: at.x, y: at.y, w: nodeW };
  };

  /* 选中节点浮动工具条的动作：生成图片拆网格（复用上传图已有
   * 的宫格切图本体）、视频截帧为图片节点、尾帧续接（尾帧图片
   * 节点 + 已连线并预填续接提示词的图生视频节点）。 */
  const handleFloatTool = async (
    source: NodeT,
    tool:
      | { type: "grid"; rows: number; cols: number }
      | { type: "frame" }
      | { type: "tail" },
  ): Promise<void> => {
    if (floatBusy) return;
    setFloatBusy(tool.type);
    setGridMenuOpen(false);
    const baseTitle = source.title.trim() || KIND_LABEL[source.kind];
    try {
      if (tool.type === "grid") {
        await splitImageGrid(source, tool.rows, tool.cols);
      } else if (tool.type === "frame") {
        const img = await frameToImageNode(source, "current");
        setSelectedId(img.id);
        invalidate();
        setNotice(
          `已把「${baseTitle}」当前帧截成图片节点，排在原视频右侧并连好线`,
        );
      } else {
        const img = await frameToImageNode(source, "tail");
        const s = parseSettings(source);
        const settings: Record<string, string> = {
          model: s["model"] ?? "Muse Video",
          aspect: s["aspect"] ?? "16:9",
          duration: s["duration"] ?? "5s",
        };
        if (s["extModel"]) settings["extModel"] = s["extModel"];
        const created = await api.jjCreateNode({
          projectId,
          kind: "video",
          x: img.x + img.w + 60,
          y: img.y,
        });
        const vid = created.node.id;
        await api.jjUpdateNode({
          id: vid,
          title: `${baseTitle} · 续接`,
          prompt:
            "承接上一镜尾帧继续：以连进来的尾帧图片为这一镜的起始画面，人物、场景、光影与画风和上一镜完全一致，动作与镜头运动从尾帧自然延续，不要跳切、不要换装换景。续接内容：在这里写清接下来发生什么。",
          settingsJson: JSON.stringify(settings),
        });
        await api.jjCreateEdge({
          projectId,
          fromNodeId: img.id,
          toNodeId: vid,
        });
        await api.jjCreateEdge({
          projectId,
          fromNodeId: source.id,
          toNodeId: vid,
        });
        setSelectedId(vid);
        invalidate();
        setNotice(
          `尾帧续接建好了：尾帧图片节点和「${baseTitle} · 续接」视频节点已连线，补清续接内容后点生成即可`,
        );
      }
    } catch (e) {
      setNotice(`操作失败：${e instanceof Error ? e.message : String(e)}`);
      invalidate();
    } finally {
      setFloatBusy("");
    }
  };

  const storyRows = storyboardRows(nodes, edges);
  /* 默认全景连线（2027-01-01 用户参考图定版，取代手机默认
     泳道）：打开带资产+多镜分镜的项目，自动排成左资产
     （四视图/面部特写/场景道具）右分镜、连线全量展开；
     每项目只自动排一次（localStorage 记号），之后尊重用户
     自己的排布；已经是左资产右分镜分离排布的不重复排。
     泳道/链路模式保留，手动点分镜表/连线按钮切换。 */
  const panoramaAutoRef = useRef(false);
  useEffect(() => {
    if (panoramaAutoRef.current || nodes.length === 0) return;
    const { charAssets, faceViews, otherAssets, shotImages } =
      panoramaParts();
    const left = [...charAssets, ...faceViews, ...otherAssets];
    if (left.length === 0 || shotImages.length < 4) return;
    panoramaAutoRef.current = true;
    try {
      const k = `jiuwei.panoramaAuto.${projectId}`;
      if (localStorage.getItem(k)) return;
    } catch { /* 存不了就照常排一次，可撤销 */ }
    const leftRight = Math.max(...left.map((n) => n.x + n.w));
    const shotLeft = Math.min(...shotImages.map((n) => n.x));
    if (shotLeft - leftRight >= 500) return;
    panoramaLayout(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, projectId]);
  const healthIssues = preflightIssues(
    nodes,
    edges,
    extSettings.data?.channels,
  );

  /* Opening a node from a mention chip or a connected-node
   * thumbnail (owner 2026-11-16): show THAT node's enlarged content
   * in the centre of the CURRENT screen — the expanded viewer's
   * media view, content only, NO prompt box — instead of jumping
   * the canvas to the node. The canvas, the selection and the panel
   * being typed in stay exactly as they were; closing the viewer
   * returns to them untouched (a PromptBox draft flushes on
   * unmount, so switching the expanded prompt editor to this view
   * never loses typed text). */
  const previewNodeById = (id: number) => {
    if (!nodeById.has(id)) return;
    setExpand({ kind: "media", nodeId: id });
  };

  /* The × on a connected-node thumbnail above a prompt box: delete
   * ONLY the edge between the two nodes — both nodes stay. */
  const disconnectBetween = (aId: number, bId: number) => {
    const e = edges.find(
      (x) =>
        (x.fromNodeId === aId && x.toNodeId === bId) ||
        (x.fromNodeId === bId && x.toNodeId === aId),
    );
    if (e) deleteEdge.mutate(e.id);
  };

  /* Depth of field exists ONLY while a connection line is being
   * pulled (owner 2026-11-17, same rule as the owner's own canvas,
   * superseding the 2026-11-16 click-focus depth): for the duration
   * of the pull every node except the pull source falls back dimmed
   * and slightly blurred; clicking a node or a line dims nothing,
   * and the moment the line lands everything is normal again. */
  const nodeFocusDimmed = (n: NodeT): boolean => {
    if (!edgeDrag) return false;
    return n.id !== edgeDrag.fromId;
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overscroll-none">
      {/* Board upload input: ALWAYS mounted, deliberately outside the
          collapsible toolbar below. It used to live inside the
          toolbar's {toolbarOpen && ...} block while the toolbar starts
          collapsed, so the input was not in the DOM at all,
          boardFileRef.current was null, and the create menu's
          「上传文件」 entry (and any other caller) clicked thin air —
          the menu closed and nothing happened (user report
          2026-11-24: 「这个上传文件，点了没有用」, screenshot shows the
          toolbar collapsed). Keeping the input mounted at board level
          makes every upload entry point work regardless of the
          toolbar's open state. */}
      <input
        ref={boardFileRef}
        type="file"
        accept="image/*,video/*,audio/*,.txt,.md,text/plain"
        multiple
        className="hidden"
        aria-label="选择要上传的文件（图片、视频、音频或文本）"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length > 0) {
            const pos = pendingUploadPosRef.current;
            pendingUploadPosRef.current = null;
            void uploadNewFiles(files, pos ?? undefined);
          }
        }}
      />
      {/* canvas toolbar */}
      {/* The arrow tab is fused to the left wall in BOTH states
          (owner 2026-11-16: 「箭头收起要靠着墙」 / 「不要有缝隙」):
          the wrap stays at left-0 open or closed and the tab keeps
          its left rounding and left border off, so the tab's left
          edge is the screen's left edge with zero seam — opening
          the toolbar never lifts the tab off the wall. */}
      <div
        className="absolute left-0 top-14 z-40 flex items-start gap-1.5 sm:top-3"
      >
        <button
          type="button"
          aria-label={toolbarOpen ? "收起画布工具栏：只留一个箭头" : "展开画布工具栏"}
          aria-expanded={toolbarOpen}
          onClick={() => setToolbarOpen((v) => !v)}
          className="flex h-7 w-6 shrink-0 items-center justify-center rounded-l-none rounded-r-[var(--radius)] border border-l-0 border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] shadow"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {toolbarOpen ? (
              <path d="m14 6-6 6 6 6" />
            ) : (
              <path d="m10 6 6 6-6 6" />
            )}
          </svg>
        </button>
        {toolbarOpen && (
          <div className="flex flex-wrap items-center gap-1.5 pr-3">
        <span className="mr-1 hidden text-xs text-[var(--dim)] sm:inline">
          新建：
        </span>
        {CREATE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-label={`新建${KIND_LABEL[kind]}节点`}
            onClick={() => createAtCenter(kind)}
            className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)]"
          >
            + {KIND_LABEL[kind]}
          </button>
        ))}
        <span className="mx-1 hidden h-5 w-px bg-[var(--border)] sm:block" />
        <button
          type="button"
          aria-label="上传文件作为节点（图片、视频、音频或文本）"
          disabled={boardUploading}
          onClick={() => {
            pendingUploadPosRef.current = null;
            boardFileRef.current?.click();
          }}
          className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-text)] disabled:opacity-40"
        >
          {boardUploading ? "上传中…" : "⬆ 上传主体"}
        </button>
        <span className="mx-1 hidden h-5 w-px bg-[var(--border)] sm:block" />
        <button
          type="button"
          aria-label="缩小画布"
          onClick={() => {
            const rect = boardRef.current?.getBoundingClientRect();
            zoomAt((rect?.width ?? 0) / 2, (rect?.height ?? 0) / 2, viewRef.current.k / 1.2);
          }}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs text-[var(--text)]"
        >
          −
        </button>
        <span className="min-w-10 text-center text-xs text-[var(--dim)]">
          {Math.round(view.k * 100)}%
        </span>
        <button
          type="button"
          aria-label="放大画布"
          onClick={() => {
            const rect = boardRef.current?.getBoundingClientRect();
            zoomAt((rect?.width ?? 0) / 2, (rect?.height ?? 0) / 2, viewRef.current.k * 1.2);
          }}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs text-[var(--text)]"
        >
          +
        </button>
        <button
          type="button"
          aria-label="重置视图"
          onClick={() => setView({ x: 40, y: 24, k: 1 })}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
        >
          重置视图
        </button>
        <button
          type="button"
          aria-label="适应画布显示全部节点"
          onClick={fitView}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
        >
          适应画布
        </button>
        <button
          type="button"
          aria-label="打开命令面板搜索节点（快捷键 Ctrl 或 Cmd 加 K）"
          onClick={() => setPaletteOpen(true)}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
        >
          ⌕ 搜索
        </button>
        <button
          type="button"
          aria-label="打开分镜表：按连线顺序列表并可导出"
          onClick={() => setToolPanel("storyboard")}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
        >
          分镜表
        </button>
        <button
          type="button"
          aria-label="生成前体检：检查提示词、引用、参考图、台词与通道配置"
          onClick={() => setToolPanel("preflight")}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
        >
          体检
        </button>
        {selectedNode ? (
          <>
            <button
              type="button"
              aria-label={`复制节点 ${nodeLabel(selectedNode)}`}
              disabled={duplicateNode.isPending}
              onClick={() => duplicateNode.mutate(selectedNode.id)}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
            >
              复制节点
            </button>
            {confirmDeleteSel ? (
              <button
                type="button"
                aria-label="确认删除选中的节点"
                onClick={() => deleteNode.mutate(selectedNode.id)}
                className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-text)]"
              >
                确认删除
              </button>
            ) : (
              <button
                type="button"
                aria-label="删除选中的节点"
                onClick={() => setConfirmDeleteSel(true)}
                className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
              >
                删除节点
              </button>
            )}
          </>
        ) : null}
        {selectedEdge ? (
          <button
            type="button"
            aria-label="删除选中的连线"
            onClick={() => deleteEdge.mutate(selectedEdge.id)}
            className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-text)]"
          >
            删除连线
          </button>
        ) : null}
        {/* 3D 导演台：点一下在当前视图正中新建一个导演台节点。节点打开的是完整导演台（DirectorDeskApp，功能完整不精简）。九尾不带技能库入口。 */}
        <button
          type="button"
          aria-label="3D 导演台：在画布正中新建一个导演台节点"
          onClick={() => {
            const rect = boardRef.current?.getBoundingClientRect();
            const v = viewRef.current;
            const cx = rect ? (rect.width / 2 - v.x) / v.k : 0;
            const cy = rect ? (rect.height / 2 - v.y) / v.k : 0;
            createNode.mutate({ kind: "stage3d", x: cx - 190, y: cy - 160 });
          }}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)]"
        >
          3D 导演台
        </button>
          </div>
        )}
      </div>

      {notice || genNotice ? (
        <div className="absolute left-1/2 top-28 z-40 w-max max-w-[92vw] -translate-x-1/2 sm:top-14 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)] shadow">
          {notice || genNotice?.text}
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => {
              setNotice("");
              setGenNotice(null);
              genNoticeSawRef.current = false;
            }}
            className="ml-2 text-[var(--dim)]"
          >
            ✕
          </button>
        </div>
      ) : null}

      {/* 第一批开源借鉴升级的常驻入口（2026-12-31）：左下角三键
          不依赖折叠工具栏，手机上也点得到；小地图在右下角可
          折叠，收起后留一个小键重新打开。都不遮顶部工具栏。 */}
      <div className="absolute bottom-3 left-3 right-3 z-40 flex gap-1.5 overflow-x-auto pb-1 [-webkit-overflow-scrolling:touch] sm:right-auto sm:max-w-[calc(100vw-170px)] sm:flex-wrap sm:overflow-visible [&>button]:shrink-0">
        <button
          type="button"
          aria-label="打开命令面板搜索节点（快捷键 Ctrl 或 Cmd 加 K）"
          onClick={() => setPaletteOpen(true)}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          ⌕ 搜索
        </button>
        <button
          type="button"
          aria-label="打开节点库：分类搜索节点、拖拽建节点、流水线模板与我的模板"
          onClick={() => setLibraryOpen(true)}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          节点库
        </button>
        {onOpenVideoBreakdown ? (
          <button
            type="button"
            aria-label="视频链接拆解模仿：粘贴视频链接一对一拆写改写，可落回当前画布"
            onClick={() => onOpenVideoBreakdown(projectId)}
            className="rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-bold text-[var(--accent)] shadow"
          >
            视频拆解模仿
          </button>
        ) : null}
        <button
          type="button"
          aria-label="打开分镜表：按连线顺序列表并可导出"
          onClick={() => setToolPanel("storyboard")}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          分镜表
        </button>
        <button
          type="button"
          aria-label={
            healthIssues.length > 0
              ? `生成前体检：发现 ${healthIssues.length} 条问题或提醒，点开查看`
              : "生成前体检：检查提示词、引用、参考图、台词与通道配置"
          }
          onClick={() => setToolPanel("preflight")}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          体检
          {healthIssues.length > 0 ? (
            <span className="ml-1 rounded-full bg-red-500/25 px-1.5 py-0.5 text-[10px] text-red-200">
              {healthIssues.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          aria-label="打开角色锁定包库：跨项目复用的角色外观锁"
          onClick={() => setToolPanel("packs")}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          角色包
        </button>
        <button
          type="button"
          aria-label="打开批量生成队列：勾选节点批量生成并预估费用"
          onClick={() => setToolPanel("queue")}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          队列
          {(batchTasksQuery.data?.tasks ?? []).some(
            (t) => t.status === "queued" || t.status === "running",
          ) ? (
            <span className="ml-1 rounded-full bg-[var(--accent)]/30 px-1.5 py-0.5 text-[10px] text-[var(--text)]">
              {
                (batchTasksQuery.data?.tasks ?? []).filter(
                  (t) => t.status === "queued" || t.status === "running",
                ).length
              }
            </span>
          ) : null}
        </button>
        <button
          type="button"
          aria-label={
            marqueeMode
              ? "关闭框选模式（当前在画布上拖动是框选节点）"
              : "打开框选模式：在画布上拖动框选节点加入批量队列，桌面也可按住 Shift 拖动"
          }
          aria-pressed={marqueeMode}
          onClick={() => setMarqueeMode((v) => !v)}
          className={`rounded-[var(--radius)] border px-3 py-2 text-xs font-medium shadow ${
            marqueeMode
              ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-text)]"
              : "border-[var(--border)] bg-[var(--surface)]/95 text-[var(--text)]"
          }`}
        >
          框选
        </button>
        <button
          type="button"
          aria-label={timelineOpen ? "关闭时间线分镜轨道（快捷键 2）" : "打开时间线分镜轨道：画面配音文本三轨，可调整顺序（快捷键 2）"}
          aria-pressed={timelineOpen}
          onClick={() => setTimelineOpen((v) => !v)}
          className={`rounded-[var(--radius)] border px-3 py-2 text-xs font-medium shadow ${
            timelineOpen
              ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-text)]"
              : "border-[var(--border)] bg-[var(--surface)]/95 text-[var(--text)]"
          }`}
        >
          时间线
        </button>
        <button
          type="button"
          aria-label="打开资产库：跨项目检索收藏打标签复用资产（快捷键 3）"
          onClick={() => setAssetsOpen(true)}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          资产库
        </button>
        <button
          type="button"
          aria-label={edgeMode === "all" ? "连线模式：全部展开，点一下只显选中节点链路" : edgeMode === "focus" ? "连线模式：当前只显选中节点链路，点一下隐藏连线" : "连线模式：已隐藏，点一下显示全部连线"}
          aria-pressed={edgeMode !== "off"}
          onClick={cycleEdgeMode}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          {edgeMode === "focus" ? "连线·链路" : edgeMode === "all" ? "连线·全部" : "连线关"}
        </button>
        <button
          type="button"
          aria-label="全景连线布局：角色四视图资产排左列、分镜图排右列、连线全量显示成网"
          onClick={() => panoramaLayout()}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          全景连线
        </button>
        <button
          type="button"
          aria-label="补四视图：存量角色资产改成前后左右四视图设定图并补面部特写、连到出场分镜，不自动生成"
          disabled={fourViewBusy}
          onClick={() => void runFourViewAssets()}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow disabled:opacity-50"
        >
          {fourViewBusy ? "补四视图中…" : "补四视图"}
        </button>
        <button
          type="button"
          aria-label="补连线：按资产出场关系和流水线链补齐缺失的自动连线，已有线不重复，只补线不改内容不生成"
          disabled={repairBusy}
          onClick={() => void runRepairEdges()}
          className="rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-semibold text-[var(--accent)] shadow disabled:opacity-50"
        >
          {repairBusy ? "补连线中…" : "补连线"}
        </button>
        <span aria-label="画布流水线定位：资产分镜预演成片阶段"
          className="whitespace-nowrap rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-semibold text-[var(--accent)] shadow">
          流水线：世界观→小说→剧本→资产→分镜→预演→成片
        </span>
        <button
          type="button"
          aria-label="打开快捷键帮助与开源学习说明（快捷键问号）"
          onClick={() => setHelpOpen(true)}
          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          ? 帮助
        </button>
      </div>
      {/* 连线图例 + 选中节点上下游计数 + 选中连线信息 */}
      {edgeMode !== "off" ? (
        <div className="pointer-events-none absolute bottom-16 right-3 z-30 hidden flex-wrap items-center gap-x-2 gap-y-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/90 px-2.5 py-1.5 text-[10px] text-[var(--dim)] sm:flex">
          {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
            <span key={k} className="flex items-center gap-1">
              <span
                className="inline-block h-0.5 w-4 rounded"
                style={{ background: EDGE_COLOR[k] }}
                aria-hidden="true"
              />
              {KIND_LABEL[k]}连线
            </span>
          ))}
          <button
            type="button"
            aria-label={flowAnim ? "关闭连线流动动画" : "打开连线流动动画（节点多时自动降级关闭）"}
            aria-pressed={flowAnim}
            onClick={() => setFlowAnim((v) => !v)}
            className="pointer-events-auto rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px] text-[var(--text)]"
          >
            流动{flowAnim ? "开" : "关"}
          </button>
        </div>
      ) : null}
      {selectedNode ? (
        <p
          role="status"
          className="absolute bottom-16 left-1/2 z-30 w-max max-w-[92vw] -translate-x-1/2 truncate rounded-full border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-1.5 text-[11px] text-[var(--text)] shadow"
        >
          {nodeLabel(selectedNode)}：上游 {chainSets.up.size} 个 · 下游{" "}
          {chainSets.down.size} 个（无关节点已淡化）
        </p>
      ) : selectedEdge ? (
        <p
          role="status"
          className="absolute bottom-16 left-1/2 z-30 w-max max-w-[92vw] -translate-x-1/2 truncate rounded-full border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-1.5 text-[11px] text-[var(--text)] shadow"
        >
          连线：
          {(() => {
            const f = nodeById.get(selectedEdge.fromNodeId);
            const t = nodeById.get(selectedEdge.toNodeId);
            return f && t
              ? `${nodeLabel(f)}（${KIND_LABEL[f.kind]}）→ ${nodeLabel(t)}（${KIND_LABEL[t.kind]}）`
              : "来源或目标节点已不存在";
          })()}
        </p>
      ) : null}
      {batchSelIds.length > 0 ? (
        <div className="absolute bottom-28 left-3 z-40 flex max-w-[calc(100vw-24px)] flex-wrap items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)] shadow-xl">
          <span>已框选 {batchSelIds.length} 个节点</span>
          {(
            [
              ["left", "左对齐"],
              ["centerX", "水平居中"],
              ["right", "右对齐"],
              ["top", "顶对齐"],
              ["centerY", "垂直居中"],
              ["bottom", "底对齐"],
            ] as const
          ).map(([mode, text]) => (
            <button
              key={mode}
              type="button"
              aria-label={`把框选节点${text}`}
              disabled={selNodes.length < 2}
              onClick={() => alignSel(mode)}
              className="rounded border border-[var(--border)] px-2 py-1.5 disabled:opacity-30"
            >
              {text}
            </button>
          ))}
          <button
            type="button"
            aria-label="把框选节点横向等距分布（至少 3 个）"
            disabled={selNodes.length < 3}
            onClick={() => distributeSel("x")}
            className="rounded border border-[var(--border)] px-2 py-1.5 disabled:opacity-30"
          >
            横向等距
          </button>
          <button
            type="button"
            aria-label="把框选节点纵向等距分布（至少 3 个）"
            disabled={selNodes.length < 3}
            onClick={() => distributeSel("y")}
            className="rounded border border-[var(--border)] px-2 py-1.5 disabled:opacity-30"
          >
            纵向等距
          </button>
          <button
            type="button"
            aria-label="把框选节点建成一个分组（快捷键 Ctrl 或 Cmd 加 G）"
            onClick={() => void createGroupFromSel()}
            className="rounded border border-[var(--border)] px-2 py-1.5"
          >
            建分组
          </button>
          {confirmTidy ? (
            <button
              type="button"
              aria-label="确认一键整理：全部节点按类型分列重排，可撤销"
              onClick={tidyCanvas}
              className="rounded bg-[var(--accent)] px-2 py-1.5 font-semibold text-[var(--accent-text)]"
            >
              确认整理全部节点？
            </button>
          ) : (
            <button
              type="button"
              aria-label="一键整理画布：全部节点按类型分列、按分镜顺序排布"
              onClick={() => setConfirmTidy(true)}
              className="rounded border border-[var(--border)] px-2 py-1.5"
            >
              一键整理
            </button>
          )}
          <button
            type="button"
            aria-label="把框选的节点预估并加入批量队列"
            onClick={() => void startBatch(batchSelIds)}
            className="rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 font-semibold text-[var(--accent-text)]"
          >
            加入批量队列
          </button>
          <button
            type="button"
            aria-label="清除框选"
            onClick={() => setBatchSelIds([])}
            className="rounded-[var(--radius)] border border-[var(--border)] px-2 py-1.5 text-[var(--dim)]"
          >
            清除
          </button>
        </div>
      ) : null}
      {undoMoves ? (
        <button
          type="button"
          aria-label={`撤销${undoMoves.label}，把节点移回原位`}
          onClick={() => {
            const u = undoMoves;
            setUndoMoves(null);
            void applyMoves(`撤销${u.label}`, u.moves, false);
          }}
          className="absolute bottom-28 right-3 z-40 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs font-medium text-[var(--text)] shadow-xl"
        >
          ↩ 撤销{undoMoves.label}
        </button>
      ) : null}
      <Suspense fallback={null}>
        <BatchProgressBar
          tasks={batchTasksQuery.data?.tasks ?? []}
          onOpen={() => setToolPanel("queue")}
          onRetryFailed={() =>
            void api
              .jjRetryFailedBatch({ projectId })
              .then(() => batchTasksQuery.refetch())
              .catch((e: unknown) =>
                setNotice(
                  `重试失败：${e instanceof Error ? e.message : String(e)}`,
                ),
              )
          }
          onCancelQueued={() =>
            void api
              .jjCancelBatchTasks({ projectId })
              .then(() => batchTasksQuery.refetch())
              .catch((e: unknown) =>
                setNotice(
                  `取消排队失败：${e instanceof Error ? e.message : String(e)}`,
                ),
              )
          }
          onJumpNode={(nodeId) => {
            const n = nodeById.get(nodeId);
            if (n) jumpToNode(n);
          }}
        />
      </Suspense>
      {marqueeRect ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-30 border border-[var(--accent)] bg-[var(--accent)]/15"
          style={{
            left: Math.min(marqueeRect.x1, marqueeRect.x2),
            top: Math.min(marqueeRect.y1, marqueeRect.y2),
            width: Math.abs(marqueeRect.x2 - marqueeRect.x1),
            height: Math.abs(marqueeRect.y2 - marqueeRect.y1),
          }}
        />
      ) : null}
      {minimapOpen ? (
        <CanvasMinimap
          nodes={nodes}
          view={view}
          boardW={boardSize.w}
          boardH={boardSize.h}
          selectedId={selectedId}
          onCenterWorld={centerOnWorld}
          onFit={fitView}
          onClose={() => setMinimapOpen(false)}
        />
      ) : (
        <button
          type="button"
          aria-label="打开小地图"
          onClick={() => setMinimapOpen(true)}
          className="absolute bottom-3 right-3 z-40 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/95 px-3 py-2 text-xs font-medium text-[var(--text)] shadow"
        >
          小地图
        </button>
      )}

      {/* 选中节点浮动工具条（借鉴 xyflow NodeToolbar 设计）：
          生成图片（上传图已有宫格切图，不重复）出现「拆网格」；
          视频节点出现「截帧为图片节点」「尾帧续接」。浮在节点
          上方屏幕坐标处，不随缩放变形，手机可点。 */}
      {selectedNode &&
      ((selectedNode.kind === "image" && selectedNode.mediaUrl) ||
        (selectedNode.kind === "video" && selectedNode.mediaUrl) ||
        (selectedNode.kind === "audio" && selectedNode.mediaUrl) ||
        selectedNode.takeCount > 0) ? (
        <div
          className="absolute z-40 -translate-x-1/2"
          style={{
            left: Math.min(
              Math.max(
                view.x + (selectedNode.x + selectedNode.w / 2) * view.k,
                110,
              ),
              Math.max(110, boardSize.w - 110),
            ),
            top: Math.max(8, view.y + selectedNode.y * view.k - 46),
          }}
        >
          <div className="flex flex-col items-center">
          {(selectedNode.kind === "image" && !selectedNode.fromUpload) ||
          selectedNode.kind === "video" ? (
          <div className="flex items-center gap-0.5 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 shadow-xl">
            {selectedNode.kind === "image" ? (
              <span className="relative">
                <button
                  type="button"
                  aria-label="拆网格：把这张图切成宫格小图，每块建成一个图片节点排在右侧并连线回原图"
                  aria-expanded={gridMenuOpen}
                  disabled={!!floatBusy}
                  onClick={() => setGridMenuOpen((v) => !v)}
                  className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
                >
                  {floatBusy === "grid" ? "拆网格中…" : "拆网格"} ▾
                </button>
                <button
                  type="button"
                  aria-label="切换9宫格或25宫格构图参考线"
                  onClick={() => {
                    const cur = (() => { try { return JSON.parse(selectedNode.settingsJson || "{}") as Record<string, string>; } catch { return {}; } })();
                    const next = cur["gridRef"] === "3" ? "5" : cur["gridRef"] === "5" ? "" : "3";
                    void api.jjUpdateNode({
                      id: selectedNode.id,
                      settingsJson: JSON.stringify({ ...cur, gridRef: next }),
                    }).then(() => invalidate());
                  }}
                  className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                >
                  构图参考
                </button>
                {gridMenuOpen ? (
                  <span
                    role="menu"
                    aria-label="选择拆网格规格"
                    className="absolute left-1/2 top-full z-40 mt-2 block -translate-x-1/2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-xl"
                  >
                    {[2, 3].map((n) => (
                      <button
                        key={n}
                        type="button"
                        role="menuitem"
                        aria-label={`拆成 ${n} 乘 ${n} 网格，共 ${n * n} 个图片节点`}
                        onClick={() =>
                          void handleFloatTool(selectedNode, {
                            type: "grid",
                            rows: n,
                            cols: n,
                          })
                        }
                        className="block w-full rounded px-3 py-1.5 text-left text-[13px] text-[var(--text)] hover:bg-[var(--surface-alt)]"
                      >
                        {n}×{n}（{n * n} 块）
                      </button>
                    ))}
                  </span>
                ) : null}
              </span>
            ) : (
              <>
                <button
                  type="button"
                  aria-label="截帧为图片节点：取这段视频当前播放帧，建成图片节点排在右侧并连线"
                  disabled={!!floatBusy}
                  onClick={() =>
                    void handleFloatTool(selectedNode, { type: "frame" })
                  }
                  className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
                >
                  {floatBusy === "frame" ? "截帧中…" : "截帧为图片节点"}
                </button>
                <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
                <button
                  type="button"
                  aria-label="尾帧续接：取尾帧建成图片节点，再自动建一个已连线并预填续接提示词的图生视频节点"
                  disabled={!!floatBusy}
                  onClick={() =>
                    void handleFloatTool(selectedNode, { type: "tail" })
                  }
                  className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
                >
                  {floatBusy === "tail" ? "续接建构中…" : "尾帧续接"}
                </button>
                <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
                <label className="flex items-center gap-1 px-2 text-xs text-[var(--dim)]">
                  运动幅度 {motionAmp}
                  <input
                    type="range" min={0} max={100} value={motionAmp}
                    aria-label="运动幅度"
                    onChange={(e) => setMotionAmp(Number(e.target.value))}
                    className="w-20"
                  />
                </label>
                <button
                  type="button"
                  aria-label="样片预演转高清正片：新建1080P高清重制节点并连线样片"
                  disabled={!!floatBusy}
                  onClick={() => {
                    void (async () => {
                      setFloatBusy("upscale");
                      try {
                        const r = await api.jjVideoUpscaleNode({
                          nodeId: selectedNode.id,
                          motionAmplitude: motionAmp,
                        });
                        setNotice(r.message);
                        invalidate();
                      } catch (e) {
                        setNotice(`高清升级失败：${e instanceof Error ? e.message : String(e)}`);
                      } finally {
                        setFloatBusy("");
                      }
                    })();
                  }}
                  className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40"
                >
                  {floatBusy === "upscale" ? "建高清节点…" : "高清升级1080P"}
                </button>
                <button
                  type="button"
                  aria-label="切换9宫格或25宫格构图参考线"
                  onClick={() => {
                    const cur = (() => { try { return JSON.parse(selectedNode.settingsJson || "{}") as Record<string, string>; } catch { return {}; } })();
                    const next = cur["gridRef"] === "3" ? "5" : cur["gridRef"] === "5" ? "" : "3";
                    void api.jjUpdateNode({
                      id: selectedNode.id,
                      settingsJson: JSON.stringify({ ...cur, gridRef: next }),
                    }).then(() => invalidate());
                  }}
                  className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                >
                  构图参考
                </button>
              </>
            )}
          </div>
          ) : null}
          <TakeStrip node={selectedNode} onChanged={invalidate} />
          </div>
        </div>
      ) : null}

      {/* 通用浮动工具条（画布专业版，借鉴 React Flow NodeToolbar）：
          单选浮在节点上方（媒体浮动条在时再上移避开），多选浮在
          选中包围盒上方；复制/运行/下游/锁定/改色/折叠/置顶/
          分组/对齐/存模板/删除。 */}
      {(() => {
        const ids = selectionIds();
        if (ids.length === 0 || libraryOpen) return null;
        const sel = ids
          .map((id) => nodes.find((n) => n.id === id))
          .filter((n): n is NodeT => n != null);
        if (sel.length === 0) return null;
        const minX = Math.min(...sel.map((n) => n.x));
        const maxX = Math.max(...sel.map((n) => n.x + n.w));
        const minY = Math.min(...sel.map((n) => n.y));
        const mediaBarVisible =
          sel.length === 1 &&
          sel[0] != null &&
          (((sel[0].kind === "image" || sel[0].kind === "video" || sel[0].kind === "audio") &&
            !!sel[0].mediaUrl) ||
            sel[0].takeCount > 0);
        const left = Math.min(
          Math.max(view.x + ((minX + maxX) / 2) * view.k, 150),
          Math.max(150, boardSize.w - 150),
        );
        const top = Math.max(
          8,
          view.y + minY * view.k - (mediaBarVisible ? 96 : 52),
        );
        const first = sel[0];
        return (
          <div
            className="absolute z-40 -translate-x-1/2"
            style={{ left, top }}
          >
            <SelectionToolbar
              count={sel.length}
              locked={sel.every((n) => n.locked)}
              collapsed={sel.every((n) => n.collapsed)}
              color={first?.color ?? ""}
              onCopy={() => void copySelection()}
              onRun={runSelected}
              onRunDownstream={() => runDownstream(first?.id)}
              onToggleLock={() => {
                const anyUnlocked = sel.some((n) => !n.locked);
                void patchNodes(
                  ids,
                  { locked: anyUnlocked },
                  anyUnlocked ? "已锁定选中节点位置" : "已解锁选中节点",
                );
              }}
              onColor={(color) =>
                void patchNodes(ids, { color }, color ? "已给选中节点标色" : "已去掉颜色标记")
              }
              onToggleCollapse={() => {
                const anyOpen = sel.some((n) => !n.collapsed);
                void patchNodes(
                  ids,
                  { collapsed: anyOpen },
                  anyOpen ? "已折叠选中节点" : "已展开选中节点",
                );
              }}
              canRun={sel.some((n) => n.kind !== "stage3d")}
              canRunDownstream={first != null && downstreamIds(first.id).length > 0}
              onBringFront={() => {
                const maxZ = nodes.reduce((m, n) => Math.max(m, n.z), 0);
                void patchNodes(ids, { z: maxZ + 1 }, "已置顶选中节点");
              }}
              onGroup={() => void createGroupFromSel()}
              onAlign={(mode) => alignSel(mode)}
              onDistribute={(axis) => distributeSel(axis)}
              onSaveTemplate={() => setLibraryOpen(true)}
              onDelete={() => void deleteSelection()}
            />
          </div>
        );
      })()}

      {/* 节点库抽屉（懒加载，关闭即卸载） */}
      {libraryOpen ? (
        <Suspense
          fallback={
            <p className="absolute bottom-16 left-1/2 z-40 -translate-x-1/2 rounded border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--dim)]">
              加载节点库…
            </p>
          }
        >
          <NodeLibraryDrawer
            projectId={projectId}
            insertAt={(() => {
              const rect = boardRef.current?.getBoundingClientRect();
              const v = viewRef.current;
              return {
                x: rect ? (rect.width / 2 - v.x) / v.k - 150 : 120,
                y: rect ? (rect.height / 2 - v.y) / v.k - 80 : 120,
              };
            })()}
            selectedCount={selectionIds().length}
            onInsertPreset={(preset) => {
              const rect = boardRef.current?.getBoundingClientRect();
              const v = viewRef.current;
              const cx = rect ? (rect.width / 2 - v.x) / v.k : 0;
              const cy = rect ? (rect.height / 2 - v.y) / v.k : 0;
              void createPresetNode(preset, { x: cx - 150, y: cy - 80 });
              setLibraryOpen(false);
            }}
            onInsertKind={(kind) => {
              createAtCenter(kind);
              setLibraryOpen(false);
            }}
            onInsertFlow={(template) => {
              const rect = boardRef.current?.getBoundingClientRect();
              const v = viewRef.current;
              const cx = rect ? (rect.width / 2 - v.x) / v.k - 600 : 120;
              const cy = rect ? (rect.height / 2 - v.y) / v.k - 200 : 120;
              void api
                .jjInsertTemplateFlow({
                  projectId,
                  template,
                  x: Math.round(cx),
                  y: Math.round(cy),
                })
                .then((res) => {
                  setNotice(res.message);
                  setLibraryOpen(false);
                  invalidate();
                })
                .catch((e: unknown) =>
                  setNotice(
                    `插入模板失败：${e instanceof Error ? e.message : String(e)}`,
                  ),
                );
            }}
            onSaveSelection={(name) => void saveSelectionAsTemplate(name)}
            onClose={() => setLibraryOpen(false)}
          />
        </Suspense>
      ) : null}

      {/* 只重跑变化含付费确认（与批量同一口径） */}
      {pendingRerun ? (
        <BatchEstimateConfirm
          estimate={pendingRerun.estimate}
          onCancel={() => setPendingRerun(null)}
          onConfirm={() => {
            const ids = pendingRerun.nodeIds;
            setPendingRerun(null);
            void rerunChanged(ids, true);
          }}
        />
      ) : null}

      {/* 选中连线浮动小工具条（画布专业版）：标签/样式/反向/删除 */}
      {selectedEdge ? (
        (() => {
          const from = nodeById.get(selectedEdge.fromNodeId);
          const to = nodeById.get(selectedEdge.toNodeId);
          if (!from || !to) return null;
          const a = anchorFor(from, "out");
          const b = anchorFor(to, "in");
          const left = Math.min(
            Math.max(view.x + ((a.x + b.x) / 2) * view.k, 170),
            Math.max(170, boardSize.w - 170),
          );
          const top = Math.max(8, view.y + ((a.y + b.y) / 2) * view.k - 92);
          return (
            <div className="absolute z-40 -translate-x-1/2" style={{ left, top }}>
              <EdgeToolbar
                label={selectedEdge.label ?? ""}
                style={parseEdgeStyle(selectedEdge.styleJson)}
                onLabel={(label) => {
                  void api
                    .jjUpdateEdge({ id: selectedEdge.id, label })
                    .then(invalidate)
                    .catch((e: unknown) =>
                      setNotice(`改标签失败：${e instanceof Error ? e.message : String(e)}`),
                    );
                }}
                onStyle={(style) => {
                  void api
                    .jjUpdateEdge({
                      id: selectedEdge.id,
                      styleJson: JSON.stringify(style),
                    })
                    .then(invalidate)
                    .catch((e: unknown) =>
                      setNotice(`改样式失败：${e instanceof Error ? e.message : String(e)}`),
                    );
                }}
                onReverse={() => {
                  void api
                    .jjReverseEdge({ id: selectedEdge.id })
                    .then(() => {
                      setNotice("连线已反向");
                      invalidate();
                    })
                    .catch((e: unknown) =>
                      setNotice(`反向失败：${e instanceof Error ? e.message : String(e)}`),
                    );
                }}
                onDelete={() => deleteEdge.mutate(selectedEdge.id)}
              />
            </div>
          );
        })()
      ) : null}

      {trackPadOpen ? (
        <div className="fixed inset-0 z-[75] grid place-items-center bg-black/50 px-3" onClick={() => setTrackPadOpen(false)}>
          <div
            role="dialog" aria-modal="true" aria-label="镜头轨迹绘制"
            className="w-full max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-sm font-semibold text-[var(--text)]">镜头轨迹绘制</p>
            <p className="mt-1 text-xs text-[var(--dim)]">在框里依次点出镜头移动轨迹（至少 2 个点），生成运镜提示词节点，可连到视频节点。</p>
            <div
              role="button" aria-label="轨迹绘制区，点击添加轨迹点" tabIndex={0}
              className="relative mt-3 h-52 w-full cursor-crosshair rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)]"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setTrackPoints((prev) => [
                  ...prev.slice(-59),
                  { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height },
                ]);
              }}
            >
              <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <polyline
                  points={trackPoints.map((pt) => `${pt.x * 100},${pt.y * 100}`).join(" ")}
                  fill="none" stroke="var(--accent)" strokeWidth="1.5"
                />
              </svg>
              {trackPoints.map((pt, i) => (
                <span key={i} className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--accent)]"
                  style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }} />
              ))}
            </div>
            <div className="mt-3 flex gap-2">
              <button type="button" aria-label="生成运镜提示词节点" disabled={trackPoints.length < 2}
                className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[#10222a] disabled:opacity-40"
                onClick={() => {
                  void (async () => {
                    const rect = boardRef.current?.getBoundingClientRect();
                    const w = toWorld((rect?.left ?? 0) + (rect?.width ?? 300) / 2, (rect?.top ?? 0) + (rect?.height ?? 300) / 2);
                    const r = await api.jjCameraTrackPrompt({ projectId, x: w.x - 160, y: w.y - 90, points: trackPoints });
                    setNotice(`运镜提示词节点已建：${r.prompt}`);
                    setTrackPadOpen(false);
                    invalidate();
                  })();
                }}>
                生成运镜提示词
              </button>
              <button type="button" aria-label="清空轨迹点" className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-2 text-sm text-[var(--text)]"
                onClick={() => setTrackPoints([])}>清空</button>
              <button type="button" aria-label="关闭轨迹绘制" className="rounded-[var(--radius)] px-3 py-2 text-sm text-[var(--dim)]"
                onClick={() => setTrackPadOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}
      {paletteOpen ? (
        <CommandPalette
          nodes={nodes}
          actions={paletteActions}
          onPickNode={jumpToNode}
          onClose={() => setPaletteOpen(false)}
        />
      ) : null}
      {toolPanel === "storyboard" ? (
        <StoryboardPanel
          rows={storyRows}
          edges={edges}
          projectName={data?.project.name ?? ""}
          onPick={jumpToNode}
          onClose={() => setToolPanel(null)}
          onEnqueue={(ids) => {
            setToolPanel(null);
            void startBatch(ids);
          }}
        />
      ) : null}
      {toolPanel === "preflight" ? (
        <PreflightPanel
          issues={healthIssues}
          nodeCount={nodes.length}
          onPick={(nodeId) => {
            const n = nodeById.get(nodeId);
            if (n) jumpToNode(n);
          }}
          onClose={() => setToolPanel(null)}
          onAutoFix={async () => {
            const r = await api.jjCanvasRiskFix({ projectId });
            invalidate();
            return r.fixed.length ? `${r.message}\n${r.fixed.join("\n")}` : r.message;
          }}
          onRetryFailedImages={async (ids, onProgress) => {
            /* 逐个重试、逐个刷新：服务端成功即 status=done 且
               错误备注被成功备注覆盖，体检计数/角标实时减少，
               不留残影。402 转移在服务端，只去免费通道。 */
            let ok = 0;
            let fail = 0;
            for (let i = 0; i < ids.length; i++) {
              const node = nodeById.get(ids[i] as number);
              if (!node) {
                fail++;
              } else {
                try {
                  await generate.mutateAsync(node);
                  const fresh = await project.refetch();
                  const after = fresh.data?.nodes.find(
                    (n) => n.id === node.id,
                  );
                  if (after && after.status !== "error") ok++;
                  else fail++;
                } catch {
                  fail++;
                }
              }
              invalidate();
              onProgress(i + 1, ids.length);
            }
            invalidate();
            return { ok, fail };
          }}
        />
      ) : null}
      {toolPanel === "packs" ? (
        <CharacterPackPanel
          nodes={nodes}
          onInsert={(pack) => void insertPackNode(pack)}
          onClose={() => setToolPanel(null)}
        />
      ) : null}
      {toolPanel === "queue" ? (
        <BatchQueuePanel
          projectId={projectId}
          nodes={nodes}
          concurrency={batchConcurrency}
          onConcurrency={setBatchConcurrency}
          onStartBatch={startBatch}
          onInterrupt={interruptQueue}
          onRerunChanged={(ids) => rerunChanged(ids)}
          halted={queueHalted}
          onJump={(n) => {
            setToolPanel(null);
            jumpToNode(n);
          }}
          onClose={() => setToolPanel(null)}
        />
      ) : null}
      {pendingEstimate ? (
        <BatchEstimateConfirm
          estimate={pendingEstimate.estimate}
          onCancel={() => setPendingEstimate(null)}
          onConfirm={() => {
            const ids = pendingEstimate.ids;
            setPendingEstimate(null);
            queueHaltRef.current = false;
            setQueueHalted(false);
            void api
              .jjEnqueueBatch({ projectId, nodeIds: ids })
              .then((res) => {
                setNotice(
                  `已加入批量队列 ${res.enqueued} 个任务，预计 ¥${res.totalYuan.toFixed(2)}，按并发 ${batchConcurrency} 开跑`,
                );
                setBatchSelIds([]);
                void batchTasksQuery.refetch();
              })
              .catch((e: unknown) =>
                setNotice(
                  `批量入队失败：${e instanceof Error ? e.message : String(e)}`,
                ),
              );
          }}
        />
      ) : null}

      {timelineOpen ? (
        <Suspense
          fallback={
            <p className="absolute bottom-3 left-1/2 z-40 -translate-x-1/2 rounded border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--dim)]">
              加载时间线…
            </p>
          }
        >
          <TimelinePanel
            nodes={storyRows.map((r) => r.node)}
            selectedId={selectedId}
            onPick={(id) => {
              const n = nodeById.get(id);
              if (n) jumpToNode(n);
            }}
            onReorder={(ids) => {
              void api
                .jjSetTimelineOrder({ projectId, orderedIds: ids })
                .then(invalidate)
                .catch((e: unknown) =>
                  setNotice(
                    `保存时间线顺序失败：${e instanceof Error ? e.message : String(e)}`,
                  ),
                );
            }}
            onClose={() => setTimelineOpen(false)}
          />
        </Suspense>
      ) : null}
      {assetsOpen ? (
        <Suspense fallback={null}>
          <AssetLibraryPanel
            currentProjectId={projectId}
            projects={assetProjectsQuery.data?.projects ?? (data ? [{ id: projectId, name: data.project.name }] : [])}
            onLocate={(pid, nodeId) => {
              setAssetsOpen(false);
              if (pid === projectId) {
                const n = nodeById.get(nodeId);
                if (n) jumpToNode(n);
              } else if (onOpenProject) {
                onOpenProject(pid, nodeId);
              }
            }}
            onReused={(nodeId) => {
              invalidate();
              setNotice("资产已复用到当前项目（画布右侧），原资产未改动");
              void nodeId;
            }}
            onClose={() => setAssetsOpen(false)}
          />
        </Suspense>
      ) : null}
      {helpOpen ? (
        <Suspense fallback={null}>
          <HelpPanel onClose={() => setHelpOpen(false)} />
        </Suspense>
      ) : null}
      {maskNode ? (
        <MaskPainter
          node={maskNode}
          onClose={() => setMaskNode(null)}
          onSubmit={(regionDesc, change) => {
            const source = maskNode;
            setMaskNode(null);
            void deriveImageNode(source, {
              suffix: "局部重绘",
              prompt: `局部重绘：只修改参考图的${regionDesc}，把该区域改成：${change}。区域之外的人物、构图、背景、光影与原图完全一致，衔接自然。`,
              generate: true,
            }).then(() => setNotice("已在右侧新建「局部重绘」节点并开始生成，原图不动"))
              .catch((e) => setNotice(`局部重绘失败：${e instanceof Error ? e.message : String(e)}`));
          }}
        />
      ) : null}

      {/* board */}
      <div
        ref={boardRef}
        role="application"
        aria-label="无限画布"
        className="canvas-dots relative min-h-0 flex-1 touch-none select-none overflow-hidden overscroll-none"
        style={{
          cursor: spacePan ? "grab" : undefined,
          backgroundPosition: `${view.x}px ${view.y}px`,
          backgroundSize: `${22 * view.k}px ${22 * view.k}px`,
        }}
        onPointerDownCapture={(e) => {
          /* 空格按住拖动画布（在节点上也平移，不误拖节点） */
          if (!spacePanRef.current) return;
          e.preventDefault();
          e.stopPropagation();
          pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          const v = viewRef.current;
          gestureRef.current = {
            type: "pan",
            startX: e.clientX,
            startY: e.clientY,
            viewX: v.x,
            viewY: v.y,
          };
        }}
        onPointerDown={onBoardPointerDown}
        onPointerUp={onBoardPointerUp}
        onDragOver={(e) => {
          if (
            e.dataTransfer.types.includes("application/x-jiuwei-preset") ||
            e.dataTransfer.types.includes("application/x-jiuwei-kind")
          ) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
          }
        }}
        onDrop={(e) => {
          const presetKey = e.dataTransfer.getData("application/x-jiuwei-preset");
          const kind = e.dataTransfer.getData("application/x-jiuwei-kind");
          if (!presetKey && !kind) return;
          e.preventDefault();
          const w = toWorld(e.clientX, e.clientY);
          const preset = NODE_PRESETS.find((x) => x.key === presetKey);
          if (preset) {
            void createPresetNode(preset, { x: w.x - 150, y: w.y - 40 });
          } else if (kind) {
            createNode.mutate({
              kind: kind as Kind,
              x: w.x - 150,
              y: w.y - 40,
            });
          }
        }}
        onDoubleClick={(e) => {
          if (e.target !== boardRef.current) return;
          const w = toWorld(e.clientX, e.clientY);
          setCreateMenu({ wx: w.x, wy: w.y, cx: e.clientX, cy: e.clientY });
        }}
        onContextMenu={(e) => {
          if (e.target === boardRef.current) e.preventDefault();
        }}
      >
        {project.isPending ? (
          <p className="absolute inset-0 grid place-items-center text-sm text-[var(--dim)]">
            加载画布中…
          </p>
        ) : project.isError ? (
          <p className="absolute inset-0 grid place-items-center text-sm text-[var(--text)]">
            画布加载失败，请返回项目列表重试
          </p>
        ) : nodes.length === 0 ? (
          <p className="pointer-events-none absolute inset-0 grid place-items-center px-6 text-center text-sm leading-6 text-[var(--dim)]">
            双击画布创建第一个节点，或点左上角「上传主体」传图片、视频、音频或文本进来
            <br />
            拖动平移 · 双指或滚轮缩放 · 长按节点打开菜单
          </p>
        ) : null}

        <div
          className="absolute left-0 top-0 size-0"
          style={{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`,
            transformOrigin: "0 0",
          }}
        >
        {/* Edge layer — back inside the scaled world layer, under
            the nodes, exactly as 九尾 had it before (owner
            2026-11-17 correction: 「九尾改回原来那样，不要动九尾」).
            The board-level SVG move and the thin pale-grey lines
            were for the owner's own (dark) canvas only: lifted out
            here, the layer sat over the board and node dragging
            broke, and pale lines vanish on 九尾's light ground —
            九尾's lines are black lines. Do not re-apply either
            main-canvas line change here.
            2026-11-24 更新：画布底色已与首页同步为深色岩板，黑线在
            深底上看不见，使用者点名把连线改成白色（选中态仍为红）。 */}
        <svg
          className="absolute left-0 top-0"
          style={{
            width: 1,
            height: 1,
            overflow: "visible",
            pointerEvents: "none",
          }}
          aria-hidden
        >
            {edges.filter((edge) => {
              /* 闪退修复：两端都远离视口的连线不渲染（选中线除外），
                 大项目不再全量画几百条 SVG 路径。 */
              if (edge.id !== selectedEdgeId) {
                const em = boardSize.w < 768 ? 1200 : 1600;
                const ex1 = (0 - view.x) / view.k - em;
                const ey1 = (0 - view.y) / view.k - em;
                const ex2 = (boardSize.w - view.x) / view.k + em;
                const ey2 = (boardSize.h - view.y) / view.k + em;
                /* 包围盒相交：两端都在视口外但线身横穿画面的长连线
                   也保留，不无故消失。 */
                const fn = nodeById.get(edge.fromNodeId);
                const tn = nodeById.get(edge.toNodeId);
                if (fn && tn) {
                  const bx1 = Math.min(fn.x, tn.x);
                  const bx2 = Math.max(fn.x + fn.w, tn.x + tn.w);
                  const by1 = Math.min(fn.y, tn.y);
                  const by2 = Math.max(fn.y + TITLE_H + fn.h, tn.y + TITLE_H + tn.h);
                  if (bx2 < ex1 || bx1 > ex2 || by2 < ey1 || by1 > ey2) return false;
                }
              }
              if (edgeMode === "all") return true;
              if (edge.id === selectedEdgeId) return true;
              if (edgeMode === "off") return false;
              /* focus：选中节点只显其上下游链路；没选中只留本镜
                 短链（分镜图→视频、配音→视频），资产跨镜线隐藏。 */
              if (selectedId != null) return inChain(edge.fromNodeId) && inChain(edge.toNodeId);
              const f = nodeById.get(edge.fromNodeId);
              const t = nodeById.get(edge.toNodeId);
              return Boolean(f && t && t.kind === "video" && (f.kind === "image" || f.kind === "audio") &&
                parseSettings(f)["lazyRole"] !== "asset" && !f.title.trim().startsWith("资产·"));
            }).map((edge) => {
              const from = nodeById.get(edge.fromNodeId);
              const to = nodeById.get(edge.toNodeId);
              if (!from || !to) return null;
              const d = edgePath(anchorFor(from, "out"), anchorFor(to, "in"));
              const active = edge.id === selectedEdgeId;
              /* Depth of field only while a line is being pulled
               * (owner 2026-11-17): the lines already touching the
               * pull source stand out at full strength and every
               * other line recedes — only for the duration of the
               * pull. Clicking a node or a line dims nothing. */
              /* 资产/四视图→分镜的连线用参考图那种亮蓝，
                 全景网一眼可辨；其余连线按来源类型分色。 */
              const fromSt = parseSettings(from);
              const isAssetEdge =
                from.kind === "image" &&
                (fromSt["lazyRole"] === "asset" ||
                  fromSt["lazyRole"] === "face-view" ||
                  from.title.trim().startsWith("资产·") ||
                  from.title.trim().startsWith("四视图·"));
              const eStyle = parseEdgeStyle(edge.styleJson);
              const edgeColor =
                eStyle.color ||
                (isAssetEdge ? "#38bdf8" : EDGE_COLOR[from.kind]);
              const touchesFocus =
                edgeDrag != null &&
                (edge.fromNodeId === edgeDrag.fromId ||
                  edge.toNodeId === edgeDrag.fromId);
              const anyFocus = edgeDrag != null;
              return (
                <g key={edge.id}>
                  <path
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={14}
                    style={{ pointerEvents: "stroke", cursor: "pointer" }}
                    aria-label={`连线：${nodeLabel(from)}（${KIND_LABEL[from.kind]}）到 ${nodeLabel(to)}（${KIND_LABEL[to.kind]}）${edge.label ? `，标签「${edge.label}」` : ""}，单击选中出现工具条可改标签样式或删除，双击编辑标签`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      /* 双击连线编辑标签（画布专业版规格，替代旧
                       * 双击删除；删除走工具条/剪刀/Delete）。 */
                      const lastTap = edgeTapRef.current;
                      if (
                        lastTap &&
                        lastTap.id === edge.id &&
                        Date.now() - lastTap.t < 350 &&
                        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 48
                      ) {
                        edgeTapRef.current = null;
                        setSelectedEdgeId(edge.id);
                        setSelectedId(null);
                        window.setTimeout(() => {
                          document
                            .querySelector<HTMLInputElement>(
                              'input[aria-label="连线标签"]',
                            )
                            ?.focus();
                        }, 60);
                        return;
                      }
                      edgeTapRef.current = {
                        id: edge.id,
                        t: Date.now(),
                        x: e.clientX,
                        y: e.clientY,
                      };
                      setSelectedEdgeId(edge.id);
                      setSelectedId(null);
                      /* The scissors badge plants at the click point
                       * and follows the pointer along the line. */
                      cancelEdgeScissorsHide();
                      const w = toWorld(e.clientX, e.clientY);
                      setEdgeScissors({ id: edge.id, wx: w.x, wy: w.y });
                    }}
                    onPointerMove={(e) => {
                      if (selectedEdgeId !== edge.id) return;
                      if (e.buttons !== 0) return;
                      cancelEdgeScissorsHide();
                      const w = toWorld(e.clientX, e.clientY);
                      setEdgeScissors((prev) =>
                        prev &&
                        prev.id === edge.id &&
                        Math.hypot(prev.wx - w.x, prev.wy - w.y) < 3
                          ? prev
                          : { id: edge.id, wx: w.x, wy: w.y },
                      );
                    }}
                    onPointerLeave={() => {
                      cancelEdgeScissorsHide();
                      edgeScissorsHideRef.current = window.setTimeout(
                        () => setEdgeScissors(null),
                        200,
                      );
                    }}
                  />
                  {/* 深色描边衬底：亮线压在节点/图片上也分得开 */}
                  <path
                    d={d}
                    fill="none"
                    stroke="#05070b"
                    strokeWidth={active ? 6 : 5}
                    vectorEffect="non-scaling-stroke"
                    strokeLinecap="round"
                    opacity={0.55}
                    style={{ pointerEvents: "none" }}
                  />
                  <path
                    d={d}
                    fill="none"
                    stroke={active ? "#ef4444" : edgeColor}
                    strokeDasharray={
                      eStyle.dash ? `${8 / view.k} ${6 / view.k}` : undefined
                    }
                    strokeWidth={
                      active
                        ? Math.max(3.6, eStyle.width ?? 0)
                        : (eStyle.width ??
                          (selectedId != null &&
                          inChain(edge.fromNodeId) &&
                          inChain(edge.toNodeId)
                            ? 3.2
                            : isAssetEdge
                              ? 2.8
                              : 2.4))
                    }
                    vectorEffect="non-scaling-stroke"
                    strokeLinecap="round"
                    opacity={
                      active || touchesFocus
                        ? 1
                        : anyFocus
                          ? 0.4
                          : selectedId != null &&
                              !(
                                inChain(edge.fromNodeId) &&
                                inChain(edge.toNodeId)
                              )
                            ? 0.45
                            : 0.95
                    }
                    style={{ pointerEvents: "none" }}
                  >
                    <title>
                      {`${nodeLabel(from)}（${KIND_LABEL[from.kind]}）→ ${nodeLabel(to)}（${KIND_LABEL[to.kind]}）`}
                    </title>
                  </path>
                  {/* 箭头：尺寸按 1/k 换算，屏幕上恒定约 11px，
                      全图适配时方向也看得清。 */}
                  {eStyle.arrow === false ? null : (() => {
                    const tip = anchorFor(to, "in");
                    const L = 11 / view.k;
                    const W = 5 / view.k;
                    return (
                      <polygon
                        points={`${tip.x - 1 / view.k},${tip.y} ${tip.x - 1 / view.k - L},${tip.y - W} ${tip.x - 1 / view.k - L},${tip.y + W}`}
                        fill={active ? "#ef4444" : edgeColor}
                        stroke="#05070b"
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                        opacity={
                          anyFocus && !touchesFocus
                            ? 0.4
                            : selectedId != null &&
                                !active &&
                                !(
                                  inChain(edge.fromNodeId) &&
                                  inChain(edge.toNodeId)
                                )
                              ? 0.45
                              : 1
                        }
                        style={{ pointerEvents: "none" }}
                      />
                    );
                  })()}
                  {/* 流动光效：默认关；节点/连线多时自动降级不渲染，
                      系统开了减少动态效果时 CSS 也会停掉动画。 */}
                  {(flowAnim || eStyle.flow) && edges.length <= 80 && nodes.length <= 120 ? (
                    <path
                      d={d}
                      fill="none"
                      stroke={edgeColor}
                      strokeWidth={3}
                      vectorEffect="non-scaling-stroke"
                      pathLength={100}
                      className="edge-pulse"
                      opacity={0.85}
                      style={{ pointerEvents: "none", color: edgeColor }}
                    />
                  ) : null}
                  {edge.label ? (
                    <g style={{ pointerEvents: "none" }}>
                      <rect
                        x={
                          (anchorFor(from, "out").x + anchorFor(to, "in").x) / 2 -
                          (edge.label.length * 13) / view.k / 2 -
                          6 / view.k
                        }
                        y={
                          (anchorFor(from, "out").y + anchorFor(to, "in").y) / 2 -
                          11 / view.k
                        }
                        width={(edge.label.length * 13) / view.k + 12 / view.k}
                        height={22 / view.k}
                        rx={6 / view.k}
                        fill="#1c2635"
                        stroke={edgeColor}
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                        opacity={0.95}
                      />
                      <text
                        x={(anchorFor(from, "out").x + anchorFor(to, "in").x) / 2}
                        y={
                          (anchorFor(from, "out").y + anchorFor(to, "in").y) / 2 +
                          4.5 / view.k
                        }
                        textAnchor="middle"
                        fontSize={12 / view.k}
                        fill="#eae7da"
                      >
                        {edge.label}
                      </text>
                    </g>
                  ) : null}
                </g>
              );
            })}
            {pendingVisible.map((p, i) => {
              const from = nodeById.get(p.fromNodeId);
              const to = nodeById.get(p.toNodeId);
              if (!from || !to) return null;
              return (
                <path
                  key={`pending-${p.fromNodeId}-${p.toNodeId}-${i}`}
                  d={edgePath(anchorOut(from), anchorIn(to))}
                  fill="none"
                  stroke="#ffffff"
                  strokeWidth={1.6}
                  opacity={0.5}
                  style={{ pointerEvents: "none" }}
                />
              );
            })}
            {edgeDrag
              ? (() => {
                  const from = nodeById.get(edgeDrag.fromId);
                  if (!from) return null;
                  const start =
                    edgeDrag.side === "right"
                      ? anchorOut(from)
                      : anchorIn(from);
                  return (
                    <path
                      ref={tempEdgeRef}
                      d={edgePath(start, { x: edgeDrag.wx, y: edgeDrag.wy })}
                      fill="none"
                      stroke="#ffffff"
                      strokeWidth={1.8}
                      opacity={0.9}
                      style={{ pointerEvents: "none" }}
                    />
                  );
                })()
              : null}
        </svg>

          {/* Scissors badge for the clicked (red) line — a white
              circle with red scissors at the click point, exactly
              like the owner's own canvas; clicking it cuts the line. */}
          {edgeScissors && selectedEdgeId === edgeScissors.id
            ? (() => {
                const scEdge = edges.find((e) => e.id === edgeScissors.id);
                if (!scEdge) return null;
                return (
                  <button
                    key={`scissors-${scEdge.id}`}
                    type="button"
                    aria-label="剪断这条连线"
                    title="剪断这条连线"
                    className="absolute z-20 grid size-[30px] place-items-center rounded-full border border-red-300 bg-white text-red-500 shadow-md hover:bg-red-500 hover:text-white"
                    style={{
                      left: edgeScissors.wx,
                      top: edgeScissors.wy,
                      transform: "translate(-50%, -50%)",
                    }}
                    onPointerEnter={cancelEdgeScissorsHide}
                    onPointerLeave={() => setEdgeScissors(null)}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteEdge.mutate(scEdge.id);
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="6" cy="6" r="3" />
                      <path d="M8.12 8.12 12 12" />
                      <path d="M20 4 8.12 15.88" />
                      <circle cx="6" cy="18" r="3" />
                      <path d="M14.8 14.8 20 20" />
                    </svg>
                  </button>
                );
              })()
            : null}

          {/* 拖拽智能参考线（helper lines） */}
          <HelperLines lines={helperLines} viewK={view.k} />

          {/* 节点分组/帧（借鉴 ComfyUI 分组、tldraw 帧设计）：
              框住成员节点，标题栏可拖整组、改名、改色、折叠、
              解散；折叠后成员隐藏、连线锚到框边仍可辨识。 */}
          {groups.map((g) => {
            const box = groupBox(g.id);
            if (!box) return null;
            const colors = ["#5ea9b8", "#b06a86", "#d9a441", "#7fb069", "#8b7fd4", "#94a3b8"];
            return (
              <div
                key={`group-${g.id}`}
                aria-label={`分组 ${g.name}，共 ${box.members.length} 个节点${g.collapsed ? "，已折叠" : ""}`}
                className="absolute rounded-2xl border-2 border-dashed"
                style={{
                  left: box.x,
                  top: box.y,
                  width: box.w,
                  height: g.collapsed ? 64 : box.h,
                  borderColor: g.color,
                  background: `${g.color}14`,
                  zIndex: 0,
                }}
              >
                <div
                  className="flex cursor-move items-center gap-1.5 px-2.5 py-1.5"
                  onPointerDown={(e) => startGroupDrag(e, g.id)}
                  title="按住拖动整组"
                >
                  {groupRename?.id === g.id ? (
                    <input
                      {...FIELDS.jjUpdateGroup.name}
                      aria-label={`分组 ${g.name} 的新名字`}
                      value={groupRename.name}
                      autoFocus
                      onChange={(e) =>
                        setGroupRename({ id: g.id, name: e.target.value })
                      }
                      onPointerDown={(e) => e.stopPropagation()}
                      onBlur={() => {
                        const name = groupRename.name.trim();
                        setGroupRename(null);
                        if (name && name !== g.name)
                          void api
                            .jjUpdateGroup({ id: g.id, name })
                            .then(invalidate)
                            .catch((err: unknown) =>
                              setNotice(
                                `分组改名失败：${err instanceof Error ? err.message : String(err)}`,
                              ),
                            );
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter")
                          (e.target as HTMLInputElement).blur();
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm text-[var(--text)] outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      aria-label={`分组 ${g.name}，点一下改名，按住标题栏拖动整组`}
                      onClick={() => setGroupRename({ id: g.id, name: g.name })}
                      onPointerDown={(e) => e.stopPropagation()}
                      className="min-w-0 flex-1 truncate text-left text-sm font-semibold"
                      style={{ color: g.color }}
                    >
                      {g.name}（{box.members.length}）
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`给分组 ${g.name} 换一个颜色`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => {
                      const next =
                        colors[(colors.indexOf(g.color) + 1) % colors.length] ??
                        colors[0];
                      void api
                        .jjUpdateGroup({ id: g.id, color: next })
                        .then(invalidate)
                        .catch((err: unknown) =>
                          setNotice(
                            `分组改色失败：${err instanceof Error ? err.message : String(err)}`,
                          ),
                        );
                    }}
                    className="shrink-0 rounded-full border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)]"
                    style={{ background: `${g.color}33` }}
                  >
                    改色
                  </button>
                  <button
                    type="button"
                    aria-label={
                      g.collapsed
                        ? `展开分组 ${g.name}`
                        : `折叠分组 ${g.name}（成员隐藏，连线仍显示到分组框）`
                    }
                    aria-expanded={!g.collapsed}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() =>
                      void api
                        .jjUpdateGroup({ id: g.id, collapsed: !g.collapsed })
                        .then(invalidate)
                        .catch((err: unknown) =>
                          setNotice(
                            `分组折叠失败：${err instanceof Error ? err.message : String(err)}`,
                          ),
                        )
                    }
                    className="shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--text)]"
                  >
                    {g.collapsed ? "展开" : "折叠"}
                  </button>
                  <button
                    type="button"
                    aria-label={`解散分组 ${g.name}（组内节点原样保留）`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() =>
                      void api
                        .jjDeleteGroup({ id: g.id })
                        .then(() => {
                          invalidate();
                          setNotice("分组已解散，组内节点原样保留");
                        })
                        .catch((err: unknown) =>
                          setNotice(
                            `解散分组失败：${err instanceof Error ? err.message : String(err)}`,
                          ),
                        )
                    }
                    className="shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--text)]"
                  >
                    解散
                  </button>
                </div>
                {g.collapsed ? (
                  <p className="px-2.5 text-xs text-[var(--dim)]">
                    已折叠 {box.members.length} 个节点，点「展开」恢复
                  </p>
                ) : null}
              </div>
            );
          })}

          {nodes.map((node) => {
            /* 折叠分组的成员不渲染（连线锚到分组框边）。 */
            if (node.groupId != null && collapsedGroupIds.has(node.groupId))
              return null;
            /* 视口裁剪（性能）：离视口很远的未选中节点只渲染
               轻量占位，不挂媒体与编辑面板；平移靠近自动恢复，
               滚出视口的视频随卸载暂停。 */
            const margin = boardSize.w < 768 ? 300 : 700;
            const vx1 = (0 - view.x) / view.k - margin;
            const vy1 = (0 - view.y) / view.k - margin;
            const vx2 = (boardSize.w - view.x) / view.k + margin;
            const vy2 = (boardSize.h - view.y) / view.k + margin;
            const nearViewport =
              node.x + node.w >= vx1 &&
              node.x <= vx2 &&
              node.y + TITLE_H + node.h >= vy1 &&
              node.y <= vy2;
            if (!nearViewport && selectedId !== node.id) {
              return (
                <div
                  key={node.id}
                  aria-hidden="true"
                  className="absolute rounded-[var(--radius)] border border-[var(--border)]/50 bg-[var(--surface)]/60"
                  style={{
                    left: node.x,
                    top: node.y,
                    width: node.w,
                    height: TITLE_H + node.h,
                  }}
                >
                  <p className="truncate px-2 py-1.5 text-xs text-[var(--dim)]">
                    {nodeLabel(node)}
                  </p>
                </div>
              );
            }
            const dimmed =
              nodeFocusDimmed(node) ||
              (selectedId != null && !inChain(node.id));
            return (
            <div
              key={node.id}
              onClick={(e) => handleNodeClickConnect(node, e)}
              style={{
                opacity: dimmed ? 0.35 : undefined,
                /* 手机上去掉 blur 滤镜（大节点卡逐帧模糊很贵），
                   只留 opacity 变暗。 */
                filter:
                  nodeFocusDimmed(node) && boardSize.w >= 768
                    ? "blur(1px) brightness(0.85)"
                    : undefined,
                transition: "opacity 150ms ease, filter 150ms ease",
              }}
            >
              <NodeCard
                node={node}
                others={adjacency.others.get(node.id) ?? []}
                allOthers={adjacency.allOthers.get(node.id) ?? []}
                onDisconnectNode={(otherId) =>
                  disconnectBetween(node.id, otherId)
                }
                onOpenNode={previewNodeById}
                selected={selectedId === node.id}
                uploading={uploadingId === node.id}
                genPending={
                  generate.isPending && generate.variables?.id === node.id
                }
                onSelect={() => {
                  setSelectedId(node.id);
                  setSelectedEdgeId(null);
                }}
                viewK={view.k}
                onResizeStart={(dir, e) => startResize(node, dir, e)}
                onDragStart={(e) => {
                  if (node.locked) {
                    setSelectedId(node.id);
                    setNotice("节点位置已锁定（工具条或按 L 解锁）");
                    return;
                  }
                  const w = toWorld(e.clientX, e.clientY);
                  draggingRef.current = true;
                  gestureRef.current = {
                    type: "node",
                    id: node.id,
                    dx: w.x - node.x,
                    dy: w.y - node.y,
                    ox: node.x,
                    oy: node.y,
                    moved: false,
                  };
                }}
                onLongPress={(cx, cy) => {
                  // The long-press opened the context menu: cancel any
                  // node-drag gesture the same press started, and snap the
                  // node back to its saved position, so it does not keep
                  // following the pointer underneath the open menu.
                  gestureRef.current = null;
                  draggingRef.current = false;
                  setLocalNodes(null);
                  setConfirmCtxDelete(false);
                  setCtxMenu({ nodeId: node.id, cx, cy });
                }}
                onPortDown={(e, side) => {
                  const w = toWorld(e.clientX, e.clientY);
                  pendingConnectRef.current = { id: node.id, side };
                  /* Starting a pull ends any clicked-line state
                   * (owner 2026-11-17): the red line and its scissors
                   * belong to a finished click, not to the drag that
                   * is starting now. */
                  setSelectedEdgeId(null);
                  setEdgeScissors(null);
                  gestureRef.current = {
                    type: "edge",
                    fromId: node.id,
                    side,
                    sx: e.clientX,
                    sy: e.clientY,
                  };
                  setEdgeDrag({
                    fromId: node.id,
                    side,
                    wx: w.x,
                    wy: w.y,
                  });
                }}
                onExpandPrompt={() =>
                  setExpand({ kind: "prompt", nodeId: node.id })
                }
                onExpandMedia={() =>
                  setExpand({ kind: "media", nodeId: node.id })
                }
                onSavePrompt={(prompt) => updateNode.mutate({ id: node.id, prompt })}
                onSaveTitle={(title) => updateNode.mutate({ id: node.id, title })}
                onSaveContent={(content) =>
                  updateNode.mutate({ id: node.id, content })
                }
                onSaveSettings={(s) =>
                  updateNode.mutate({
                    id: node.id,
                    settingsJson: JSON.stringify(s),
                  })
                }
                onMention={(fromNodeId) =>
                  createEdge.mutate({ fromNodeId, toNodeId: node.id })
                }
                onUpload={(file) => void uploadToNode(node, file)}
                onGenerate={() => generate.mutate(node)}
                onImageTool={(tool) => handleImageTool(node, tool)}
                onVideoTool={(tool) => handleVideoTool(node, tool)}
                onDelete={() => deleteNode.mutate(node.id)}
                onDeleteDeskExport={(kind, index) => {
                  void (async () => {
                    try {
                      await api.jjDeleteDeskExport({
                        nodeId: node.id,
                        kind,
                        ...(index != null ? { index } : {}),
                      });
                      invalidate();
                    } catch (err) {
                      setNotice(
                        `删除导演台导出失败：${err instanceof Error ? err.message : String(err)}`,
                      );
                    }
                  })();
                }}
              />
            </div>
            );
          })}
        </div>
      </div>

      {/* expanded viewer: prompt editor / media preview */}
      {expand
        ? (() => {
            const n = nodeById.get(expand.nodeId);
            if (!n) return null;
            if (n.kind === "stage3d" && expand.kind === "media") {
              /* 打开导演台 (owner 2026-11-18): the FULL director's
                 desk (DirectorDeskApp — the original test-space desk
                 with the complete stage / mannequins / cameras /
                 timeline, nothing trimmed), full-screen above the
                 canvas, exactly like the main canvas's desk nodes.
                 Its scenes are scoped to this node alone via
                 JJ_DESK_OWNER_BASE + node id. Closing returns to the
                 node; the canvas underneath never unmounts. One
                 deliberate difference from the main canvas's desk:
                 roamEnabled={false} — 九尾's desk carries no 漫游
                 (owner 2026-11-18); the main canvas's 白模 keeps it. */
              const ownerAssetId = JJ_DESK_OWNER_BASE + n.id;
              return createPortal(
                <div
                  className="fixed inset-0 z-[200] overflow-y-auto bg-[var(--bg)]"
                  role="dialog"
                  aria-modal="true"
                  data-desk-host="true"
                  aria-label="3D 导演台：在里面摆舞台、人物、机位、灯光和镜头，关掉回到导演台节点"
                >
                  <Suspense
                    fallback={
                      <div className="flex min-h-full items-center justify-center p-6 text-center text-sm text-[var(--dim)]">
                        正在打开 3D 导演台…第一次打开要多加载一会儿，稍等。
                      </div>
                    }
                  >
                    <DirectorDeskApp
                      onExit={() => {
                        void queryClient.invalidateQueries({
                          queryKey: ["scene", ownerAssetId],
                        });
                        setExpand(null);
                      }}
                      nodeAssetId={ownerAssetId}
                      jinjieProjectId={n.projectId}
                      exitLabel="返回九尾"
                      roamEnabled={false}
                    />
                  </Suspense>
                </div>,
                document.body,
              );
            }
            /* The right-click download menu for this view's media
             * (see mediaDlMenu state): rendered by the image and
             * video branches below when it targets this node. */
            const dlMenuEl =
              mediaDlMenu && mediaDlMenu.nodeId === n.id ? (
                <div
                  className="fixed inset-0 z-[60]"
                  onClick={() => setMediaDlMenu(null)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMediaDlMenu(null);
                  }}
                >
                  <div
                    className="absolute min-w-36 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-xl"
                    style={{
                      left: Math.min(mediaDlMenu.x, window.innerWidth - 170),
                      top: Math.min(mediaDlMenu.y, window.innerHeight - 64),
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      aria-label={
                        n.kind === "image"
                          ? "下载这张图片"
                          : n.kind === "video"
                            ? "下载这个视频"
                            : n.kind === "audio"
                              ? "下载这段音频"
                              : "下载这段文本"
                      }
                      className="flex w-full items-center gap-2 rounded-[var(--radius)] px-3 py-2 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]"
                      onClick={() => {
                        setMediaDlMenu(null);
                        const base = safeFileBase(
                          n.title,
                          `${KIND_LABEL[n.kind]}节点-${n.id}`,
                        );
                        /* Text nodes have no media file: their
                         * content saves as a .txt (owner
                         * 2026-11-16: right-click download in the
                         * enlarged view covers all four kinds). */
                        if (n.kind === "text") {
                          const blob = new Blob([n.content], {
                            type: "text/plain;charset=utf-8",
                          });
                          const obj = URL.createObjectURL(blob);
                          triggerDownload(obj, `${base}.txt`);
                          window.setTimeout(
                            () => URL.revokeObjectURL(obj),
                            60_000,
                          );
                          return;
                        }
                        const url = n.mediaUrl;
                        if (!url) return;
                        void (async () => {
                          try {
                            const res = await fetch(url);
                            if (!res.ok)
                              throw new Error(`HTTP ${res.status}`);
                            const blob = await res.blob();
                            const obj = URL.createObjectURL(blob);
                            triggerDownload(
                              obj,
                              `${base}.${extFromMime(n.mimeType ?? blob.type, n.kind)}`,
                            );
                            window.setTimeout(
                              () => URL.revokeObjectURL(obj),
                              60_000,
                            );
                          } catch {
                            triggerDownload(
                              url,
                              `${base}.${extFromMime(n.mimeType, n.kind)}`,
                            );
                          }
                        })();
                      }}
                    >
                      ⬇{" "}
                      {n.kind === "image"
                        ? "下载图片"
                        : n.kind === "video"
                          ? "下载视频"
                          : n.kind === "audio"
                            ? "下载音频"
                            : "下载文本"}
                    </button>
                  </div>
                </div>
              ) : null;
            return (
              <div
                className="fixed inset-0 z-50 grid place-items-center bg-black/50 px-3 py-4"
                onClick={() => setExpand(null)}
              >
                <div
                  role="dialog"
                  aria-label={
                    expand.kind === "prompt" ? "放大编辑提示词" : "放大查看"
                  }
                  className="flex max-h-[92dvh] w-full max-w-3xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-xl"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <p className="min-w-0 truncate text-sm font-medium text-[var(--text)]">
                      {expand.kind === "prompt" ? "提示词 · " : ""}
                      {nodeLabel(n)}
                    </p>
                    {/* Prompt editing keeps ONLY the 「完成」 button
                        below (owner 2026-11-16: the enlarged panel
                        keeps one button — 完成 — no separate
                        close/收起 button next to it; both canvases).
                        Media preview has no 完成， so it keeps 关闭. */}
                    {expand.kind !== "prompt" ? (
                      <span className="flex shrink-0 items-center gap-2">
                        {/* A visible 下载 button in the enlarged
                            view (owner 2026-11-19: on the phone
                            there is no right-click, so the old
                            right-click-only download read as
                            「没反应」; this button always answers
                            with a result line under the header). */}
                        {(n.kind === "text" || n.mediaUrl) && (
                          <button
                            type="button"
                            aria-label={
                              n.kind === "image"
                                ? "下载这张图片"
                                : n.kind === "video"
                                  ? "下载这个视频"
                                  : n.kind === "audio"
                                    ? "下载这段音频"
                                    : "下载这段文本"
                            }
                            onClick={() => {
                              const base = safeFileBase(
                                n.title,
                                `${KIND_LABEL[n.kind]}节点-${n.id}`,
                              );
                              if (n.kind === "text") {
                                const blob = new Blob([n.content], {
                                  type: "text/plain;charset=utf-8",
                                });
                                const obj = URL.createObjectURL(blob);
                                triggerDownload(obj, `${base}.txt`);
                                window.setTimeout(
                                  () => URL.revokeObjectURL(obj),
                                  60_000,
                                );
                                setExpandDlNote("已开始下载文本文件。");
                                return;
                              }
                              if (!n.mediaUrl) return;
                              setExpandDlNote("正在准备原文件…");
                              void (async () => {
                                try {
                                  const res = await saveMediaFile(
                                    n.mediaUrl as string,
                                    base,
                                    n.kind === "video"
                                      ? "video"
                                      : n.kind === "audio"
                                        ? "audio"
                                        : "image",
                                  );
                                  setExpandDlNote(res.note);
                                } catch {
                                  setExpandDlNote("下载失败，请再点一次。");
                                }
                              })();
                            }}
                            className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                          >
                            ⬇ 下载
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label="关闭放大查看"
                          onClick={() => setExpand(null)}
                          className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                        >
                          关闭
                        </button>
                      </span>
                    ) : null}
                  </div>
                  {expand.kind === "media" && expandDlNote ? (
                    <p
                      role="status"
                      className="mb-2 text-xs leading-5 text-[var(--dim)]"
                    >
                      {expandDlNote}
                    </p>
                  ) : null}
                  {expand.kind === "prompt" ? (
                    <>
                      <div className="min-h-0 overflow-y-auto">
                        <PromptBox
                          node={n}
                          others={adjacency.others.get(n.id) ?? []}
                          allOthers={adjacency.allOthers.get(n.id) ?? []}
                          large
                          onSave={(prompt) =>
                            updateNode.mutate({ id: n.id, prompt })
                          }
                          onMention={(fromNodeId) =>
                            createEdge.mutate({ fromNodeId, toNodeId: n.id })
                          }
                          onDisconnect={(otherId) =>
                            disconnectBetween(n.id, otherId)
                          }
                          onOpenNode={previewNodeById}
                        />
                      </div>
                      <button
                        type="button"
                        aria-label="完成编辑提示词"
                        onClick={() => setExpand(null)}
                        className="mt-3 w-full rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--accent-text)]"
                      >
                        完成
                      </button>
                    </>
                  ) : n.kind === "image" && n.mediaUrl ? (
                    <>
                      {/* Zoomable like the main canvas (owner
                          2026-11-19: 节点里面的图片也要能放大缩小 —
                          pinch on the phone, wheel / buttons on
                          desktop, drag to pan). */}
                      <div className="min-h-0 w-full flex-1">
                        <ZoomableMediaImage
                          url={n.mediaUrl}
                          alt={n.title || "图片节点内容"}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMediaDlMenu({
                              x: e.clientX,
                              y: e.clientY,
                              nodeId: n.id,
                            });
                          }}
                        />
                      </div>
                      {dlMenuEl}
                    </>
                  ) : n.kind === "video" && n.mediaUrl ? (
                    <div className="relative flex min-h-0 w-full flex-1 flex-col">
                      <MediaVideo
                        url={n.mediaUrl}
                        controls
                        controlsList="nofullscreen"
                        autoPlay
                        playsInline
                        className="min-h-0 w-full flex-1 object-contain"
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMediaDlMenu({
                            x: e.clientX,
                            y: e.clientY,
                            nodeId: n.id,
                          });
                        }}
                      />
                      <JjVideoFsButton
                        src={n.mediaUrl}
                        label={`${nodeMentionName(n)}：全屏播放`}
                      />
                      {dlMenuEl}
                    </div>
                  ) : n.kind === "audio" && n.mediaUrl ? (
                    <div
                      className="grid min-h-0 flex-1 place-items-center px-4"
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setMediaDlMenu({
                          x: e.clientX,
                          y: e.clientY,
                          nodeId: n.id,
                        });
                      }}
                    >
                      <MediaAudio
                        url={n.mediaUrl}
                        controls
                        autoPlay
                        className="w-full max-w-md"
                      />
                      {dlMenuEl}
                    </div>
                  ) : (
                    <div
                      className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-[var(--radius)] bg-[var(--surface-alt)] px-4 py-3 text-base leading-7 text-[var(--text)]"
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setMediaDlMenu({
                          x: e.clientX,
                          y: e.clientY,
                          nodeId: n.id,
                        });
                      }}
                    >
                      {n.content}
                      {dlMenuEl}
                    </div>
                  )}
                </div>
              </div>
            );
          })()
        : null}

      {/* 双击速建菜单（画布专业版）：搜索+最近使用+常用预设 */}
      {createMenu ? (
        <div
          className="fixed z-50"
          style={{
            left: Math.min(createMenu.cx, window.innerWidth - 272),
            top: Math.min(createMenu.cy, window.innerHeight - 420),
          }}
        >
          <QuickCreateMenu
            title="在此新建节点"
            kinds={[...CREATE_KINDS]}
            recentKinds={recentKinds}
            onPickKind={(kind) => {
              createNode.mutate({
                kind,
                x: createMenu.wx - (kind === "stage3d" ? 190 : 150),
                y: createMenu.wy - 16,
              });
              setCreateMenu(null);
            }}
            onPickPreset={(preset) => {
              void createPresetNode(preset, {
                x: createMenu.wx - 150,
                y: createMenu.wy - 16,
              });
              setCreateMenu(null);
            }}
            onUpload={() => {
              pendingUploadPosRef.current = {
                x: createMenu.wx - 150,
                y: createMenu.wy - 16,
              };
              setCreateMenu(null);
              boardFileRef.current?.click();
            }}
            onClose={() => setCreateMenu(null)}
          />
        </div>
      ) : null}

      {/* 拖线落空建节点（画布专业版）：按端口方向过滤可接类型，
          选中建节点并自动连线；Esc/点空白取消不留残线。 */}
      {edgeCreateMenu ? (
        <div
          className="fixed z-50"
          style={{
            left: Math.min(edgeCreateMenu.cx, window.innerWidth - 272),
            top: Math.min(edgeCreateMenu.cy, window.innerHeight - 420),
          }}
        >
          <QuickCreateMenu
            title={
              edgeCreateMenu.side === "right"
                ? "添加下游节点并连线"
                : "添加上游节点并连线"
            }
            kinds={connectableKinds(
              nodeById.get(edgeCreateMenu.fromId)?.kind ?? "text",
              edgeCreateMenu.side,
            )}
            recentKinds={recentKinds}
            onPickKind={(kind) => {
              createConnectedNode.mutate({
                kind,
                x: edgeCreateMenu.wx - (kind === "stage3d" ? 190 : 150),
                y: edgeCreateMenu.wy - 16,
                fromId: edgeCreateMenu.fromId,
                side: edgeCreateMenu.side,
              });
            }}
            onPickPreset={(preset) => {
              void createPresetNode(
                preset,
                { x: edgeCreateMenu.wx - 150, y: edgeCreateMenu.wy - 16 },
                { fromId: edgeCreateMenu.fromId, side: edgeCreateMenu.side },
              );
              setEdgeCreateMenu(null);
              pendingConnectRef.current = null;
            }}
            onClose={() => {
              setEdgeCreateMenu(null);
              pendingConnectRef.current = null;
            }}
          />
        </div>
      ) : null}

      {/* 节点右键/长按菜单（画布专业版扩展） */}
      {ctxMenu ? (
        <div
          className="fixed z-50 w-52 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-lg"
          style={{
            left: Math.min(ctxMenu.cx, window.innerWidth - 224),
            top: Math.min(ctxMenu.cy, window.innerHeight - 430),
          }}
          role="menu"
          aria-label="节点菜单"
        >
          <p className="truncate px-2 py-1 text-[11px] text-[var(--dim)]">
            {(() => {
              const n = nodeById.get(ctxMenu.nodeId);
              return n ? nodeLabel(n) : "节点";
            })()}
          </p>
          {(() => {
            const n = nodeById.get(ctxMenu.nodeId);
            if (!n) return null;
            const itemCls =
              "block min-h-10 w-full rounded px-2.5 py-2 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]";
            const close = () => setCtxMenu(null);
            return (
              <>
                <button type="button" aria-label="复制这个节点" className={itemCls} onClick={() => { duplicateNode.mutate(n.id); close(); }}>
                  复制节点
                </button>
                <button type="button" aria-label="运行这个节点" className={itemCls} onClick={() => { setSelectedId(n.id); if (n.kind === "stage3d") setNotice("导演台节点在导演台里运行"); else generate.mutate(n); close(); }}>
                  运行此节点
                </button>
                <button type="button" aria-label="运行这个节点的全部下游" className={itemCls} onClick={() => { runDownstream(n.id); close(); }}>
                  运行下游
                </button>
                <button type="button" aria-label={n.locked ? "解锁这个节点位置" : "锁定这个节点位置"} className={itemCls} onClick={() => { void patchNodes([n.id], { locked: !n.locked }, n.locked ? "已解锁" : "已锁定位置"); close(); }}>
                  {n.locked ? "解锁位置" : "锁定位置"}
                </button>
                <button type="button" aria-label={n.collapsed ? "展开这个节点" : "折叠这个节点"} className={itemCls} onClick={() => { void patchNodes([n.id], { collapsed: !n.collapsed }, n.collapsed ? "已展开" : "已折叠"); close(); }}>
                  {n.collapsed ? "展开节点" : "折叠节点"}
                </button>
                <button type="button" aria-label="把这个节点置顶" className={itemCls} onClick={() => { const maxZ = nodes.reduce((m, x) => Math.max(m, x.z), 0); void patchNodes([n.id], { z: maxZ + 1 }, "已置顶"); close(); }}>
                  置顶
                </button>
                <div className="flex items-center gap-1.5 px-2.5 py-2" role="group" aria-label="节点颜色标记">
                  <span className="text-xs text-[var(--dim)]">颜色</span>
                  {["", "#5ea9b8", "#b06a86", "#d9a441", "#7fb069", "#8b7fd4"].map((c) => (
                    <button
                      key={c || "none"}
                      type="button"
                      aria-label={c ? `标色 ${c}` : "去掉颜色标记"}
                      onClick={() => { void patchNodes([n.id], { color: c }, c ? "已标色" : "已去掉颜色"); close(); }}
                      className="grid size-7 place-items-center rounded-full border border-[var(--border)] text-[10px] text-[var(--dim)]"
                      style={c ? { background: c } : undefined}
                    >
                      {c ? "" : "无"}
                    </button>
                  ))}
                </div>
              </>
            );
          })()}
          {confirmCtxDelete ? (
            <>
              <button
                type="button"
                aria-label="确认删除这个节点"
                onClick={() => deleteNode.mutate(ctxMenu.nodeId)}
                className="block min-h-10 w-full rounded bg-[var(--accent)] px-2.5 py-2 text-left text-sm font-medium text-[var(--accent-text)]"
              >
                确认删除（Ctrl+Z 可撤销）
              </button>
              <button
                type="button"
                aria-label="取消删除节点"
                onClick={() => setConfirmCtxDelete(false)}
                className="block min-h-10 w-full rounded px-2.5 py-2 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]"
              >
                再想想
              </button>
            </>
          ) : (
            <button
              type="button"
              aria-label="删除这个节点"
              onClick={() => setConfirmCtxDelete(true)}
              className="block min-h-10 w-full rounded px-2.5 py-2 text-left text-sm text-[var(--text)] hover:bg-[var(--surface-alt)]"
            >
              删除节点
            </button>
          )}
          <button
            type="button"
            aria-label="关闭节点菜单"
            onClick={() => setCtxMenu(null)}
            className="block min-h-10 w-full rounded px-2.5 py-2 text-left text-sm text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            取消
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------- chat panel ----------------------------- */

/* Chat attachments + voice helpers for the chat panel (owner
 * 2026-11-16: 对话能上传文件、语音输入、打电话 — 与主画布同款能力，
 * 但记录只存在九尾里，三边记忆不互通）. */
type JjChatAtt = {
  blobKey: string;
  name: string;
  mime: string;
  size: number;
  url?: string | null;
  inline?: { dataBase64: string; mimeType: string };
};

type JjSpeechRecog = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult:
    | ((e: {
        results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
      }) => void)
    | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
};

function jjSpeechRecognitionCtor(): (new () => JjSpeechRecog) | null {
  const w = window as unknown as {
    SpeechRecognition?: new () => JjSpeechRecog;
    webkitSpeechRecognition?: new () => JjSpeechRecog;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function JjChatAttView({ atts }: { atts: JjChatAtt[] }) {
  if (atts.length === 0) return null;
  return (
    <span className="mt-1.5 block space-y-1.5">
      {atts.map((a) => {
        if (a.mime.startsWith("image/") && a.url) {
          return (
            <a key={a.blobKey} href={a.url} target="_blank" rel="noreferrer" className="block">
              <MediaImg
                url={a.url}
                alt={a.name}
                className="max-h-44 w-full rounded-md object-cover"
              />
            </a>
          );
        }
        if (a.mime.startsWith("audio/") && a.url) {
          return (
            <MediaAudio
              key={a.blobKey}
              controls
              url={a.url}
              aria-label={`语音或音频文件：${a.name}`}
              className="block w-full"
            />
          );
        }
        if (a.mime.startsWith("audio/")) {
          return (
            <audio
              key={a.blobKey}
              controls
              src={undefined}
              aria-label={`语音或音频文件：${a.name}`}
              className="block w-full"
            />
          );
        }
        if (a.mime.startsWith("video/") && a.url) {
          return (
            <MediaVideo
              key={a.blobKey}
              controls
              url={a.url}
              aria-label={`视频文件：${a.name}`}
              className="block max-h-48 w-full rounded-md"
            />
          );
        }
        return (
          <a
            key={a.blobKey}
            href={a.url ?? undefined}
            target="_blank"
            rel="noreferrer"
            className="block truncate rounded-md bg-black/10 px-2 py-1.5 text-xs underline-offset-2 hover:underline"
          >
            📄 {a.name}（{Math.max(1, Math.round(a.size / 1024))}KB）点开查看
          </a>
        );
      })}
    </span>
  );
}

/* 对话区上下拉伸把手（2026-11-24 使用者要求）：消息显示框与输入框
   都能自己上下拉伸调整高度。实现上只存一个数——输入框高度（px，
   null = 默认行数高度）；显示框是 flex-1 自动吃掉剩余空间，所以：
   拉显示框的下边缘 = 显示框变高、输入框等量变矮；拉输入框的上边缘
   = 输入框直接变高、显示框等量变矮。摸起来都是在拉自己抓的那个框。
   把手是一条细横条（中间一截抓握线），pointer 事件拖动（触摸可用，
   touch-none 防拖动时页面跟着滚），键盘 ↑↓ 也能调，双击恢复默认。
   首页九尾Agent 与画布对话面板共用。 */
function ChatResizeHandle({
  edge,
  label,
  onStretch,
  onReset,
}: {
  /* edge="bottom"：把手贴在被拉框的下边缘，向下拖 = 变高；
     edge="top"：贴在上边缘，向上拖 = 变高。onStretch 的正数恒为
     「被拉的框变高了多少 px」，方向换算在这里做完。 */
  edge: "top" | "bottom";
  label: string;
  onStretch: (deltaPx: number) => void;
  onReset: () => void;
}) {
  const lastYRef = useRef<number | null>(null);
  const sign = edge === "bottom" ? 1 : -1;
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      title={label}
      tabIndex={0}
      className="group flex h-3.5 shrink-0 cursor-row-resize touch-none select-none items-center justify-center outline-none"
      onPointerDown={(e) => {
        e.preventDefault();
        lastYRef.current = e.clientY;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (lastYRef.current == null) return;
        const dy = e.clientY - lastYRef.current;
        lastYRef.current = e.clientY;
        if (dy !== 0) onStretch(sign * dy);
      }}
      onPointerUp={(e) => {
        lastYRef.current = null;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* 捕获已不在了，忽略 */
        }
      }}
      onPointerCancel={() => {
        lastYRef.current = null;
      }}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const growKey = edge === "bottom" ? "ArrowDown" : "ArrowUp";
        const shrinkKey = edge === "bottom" ? "ArrowUp" : "ArrowDown";
        if (e.key === growKey) {
          e.preventDefault();
          onStretch(12);
        } else if (e.key === shrinkKey) {
          e.preventDefault();
          onStretch(-12);
        } else if (e.key === "Home") {
          e.preventDefault();
          onReset();
        }
      }}
    >
      <span className="h-1 w-10 rounded-full bg-[var(--border)] transition-colors group-hover:bg-[var(--accent)] group-focus-visible:bg-[var(--accent)]" />
    </div>
  );
}


/* 多会话状态（2027-01-01）：首页 portal 与画布 canvas 各自独立。
   新建先是本地空白，第一条消息才落库；切换恢复该会话的模型/
   技能/搜索设置；草稿按会话存 localStorage，切走不丢。 */
function useChatConv(
  scope: "canvas" | "portal",
  enabled: boolean,
  applySettings: (conv: ChatConvItem) => void,
) {
  const [convId, setConvIdState] = useState<number | null>(() =>
    readChatPref<number | null>(`jiuwei.convId.${scope}`, null),
  );
  const blankRef = useRef(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchEnabled, setSearchEnabled] = useState(true);
  const [autoSkills, setAutoSkills] = useState(true);
  const [disabledSkillIds, setDisabledSkillIds] = useState<number[]>([]);
  const convsQ = useQuery({
    queryKey: ["jj-chat-conversations", scope, ""],
    queryFn: () => api.jjChatConversations({ scope, query: "" }),
    enabled,
  });
  const convs = (convsQ.data?.conversations ?? []) as ChatConvItem[];
  const currentConv = convs.find((c) => c.id === convId) ?? null;
  const setConvId = (id: number | null) => {
    blankRef.current = id == null;
    writeChatPref(`jiuwei.convId.${scope}`, id);
    setConvIdState(id);
  };
  useEffect(() => {
    if (!enabled || blankRef.current) return;
    if (convId == null && convs.length > 0 && convs[0]) {
      setConvIdState(convs[0].id);
      applySettings(convs[0]);
    } else if (
      convId != null &&
      convsQ.data &&
      !convs.some((c) => c.id === convId) &&
      convs[0]
    ) {
      setConvIdState(convs[0].id);
      applySettings(convs[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, convsQ.data]);
  const selectConv = (conv: ChatConvItem) => {
    blankRef.current = false;
    writeChatPref(`jiuwei.convId.${scope}`, conv.id);
    setConvIdState(conv.id);
    setSearchEnabled(conv.searchEnabled);
    applySettings(conv);
  };
  const newBlank = () => {
    /* 新建继承上次设置（模型/技能/搜索开关保持当前值）。 */
    setConvId(null);
  };
  return {
    convId, setConvId, drawerOpen, setDrawerOpen, convs, currentConv,
    selectConv, newBlank, searchEnabled, setSearchEnabled,
    autoSkills, setAutoSkills, disabledSkillIds, setDisabledSkillIds,
  };
}

function ChatUpgradeCard({ draft, onDone }: { draft: string; onDone: () => void }) {
  const [msg, setMsg] = useState("");
  const req = useMutation({
    mutationFn: () => api.jjUpgradeRequest({ text: draft, source: "chat", recordId: null }),
    onSuccess: (r) => setMsg(r.message),
    onError: (e) => setMsg(`派发失败：${e instanceof Error ? e.message : String(e)}`),
  });
  return (
    <div role="alertdialog" aria-label="代码升级确认卡" className="mx-3 mb-2 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-3 py-2.5 text-sm leading-6">
      <p><strong>识别为代码升级：</strong>{draft}</p>
      <p className="text-xs text-[var(--dim)]">改动范围：只改九尾空间代码；不动项目、节点、技能、供应商与已存 Key、对话，改前改后计数对比。确认后派发 Muse 代理后台改代码发布，进度在学习中心升级历史可见。</p>
      {msg ? <p role="status">{msg}</p> : (
        <div className="mt-2 flex gap-2">
          <button type="button" aria-label="确认派发代码升级" disabled={req.isPending} onClick={() => req.mutate()}
            className="rounded-full bg-[var(--accent)] px-3 py-1 text-xs font-semibold text-[#10222a] disabled:opacity-50">确认派发</button>
          <button type="button" aria-label="取消代码升级卡" onClick={onDone}
            className="rounded-full border border-[var(--border)] px-3 py-1 text-xs">取消</button>
        </div>
      )}
    </div>
  );
}

function ChatConvHeader({
  title,
  hasSummary,
  searchEnabled,
  onToggleSearch,
  autoSkills,
  onToggleAutoSkills,
  onHistory,
  onNew,
  onOpenLazy,
  onOpenLearn,
}: {
  title: string;
  hasSummary: boolean;
  searchEnabled: boolean;
  onToggleSearch: () => void;
  autoSkills: boolean;
  onToggleAutoSkills: () => void;
  onHistory: () => void;
  onNew: () => void;
  onOpenLazy?: () => void;
  onOpenLearn?: () => void;
}) {
  const btn =
    "shrink-0 rounded-full border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1 text-xs text-[var(--text)]";
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border)] px-3 py-2">
      <button type="button" aria-label="打开对话历史" onClick={onHistory} className={btn}>
        ☰ 历史
      </button>
      <button type="button" aria-label="新建对话" onClick={onNew} className={btn}>
        ＋ 新建
      </button>
      <span className="min-w-0 flex-1 truncate text-xs text-[var(--dim)]" title={title}>
        {title || "新对话（发第一条后自动起名）"}
        {hasSummary ? " · 长对话已摘要压缩" : ""}
      </span>
      <button
        type="button"
        aria-label={searchEnabled ? "关闭联网搜索" : "打开联网搜索"}
        aria-pressed={searchEnabled}
        onClick={onToggleSearch}
        className={`${btn} ${searchEnabled ? "border-[var(--accent)] font-semibold" : "opacity-60"}`}
      >
        联网搜索{searchEnabled ? "开" : "关"}
      </button>
      <button
        type="button"
        aria-label={autoSkills ? "关闭技能自动调用" : "打开技能自动调用"}
        aria-pressed={autoSkills}
        onClick={onToggleAutoSkills}
        className={`${btn} ${autoSkills ? "border-[var(--accent)] font-semibold" : "opacity-60"}`}
      >
        自动技能{autoSkills ? "开" : "关"}
      </button>
      {onOpenLazy ? (
        <button type="button" aria-label="带当前想法去懒人模式一句话开剧" onClick={onOpenLazy} className={btn}>
          一句话开剧
        </button>
      ) : null}
      {onOpenLearn ? (
        <button type="button" aria-label="打开代码升级（空间内改代码）" onClick={onOpenLearn} className={btn}>
          代码升级
        </button>
      ) : null}
    </div>
  );
}

function ChatPanel({
  rotateControl,
  onOpenLazy,
  onOpenLearn,
}: {
  rotateControl?: ReactNode;
  onOpenLazy?: (story: string) => void;
  onOpenLearn?: () => void;
}) {
  const queryClient = useQueryClient();
  /* 面板开关记 localStorage（2026-12-31 对话体验优化）：首次
     默认收起，下次进来保持上次状态。 */
  const [open, setOpenState] = useState<boolean>(() =>
    readChatPref("jiuwei.canvasChatOpen", false),
  );
  const setOpen = (next: boolean | ((v: boolean) => boolean)) => {
    setOpenState((v) => {
      const value = typeof next === "function" ? next(v) : next;
      writeChatPref("jiuwei.canvasChatOpen", value);
      return value;
    });
  };
  const [skillListOpen, setSkillListOpenState] = useState<boolean>(() =>
    readChatPref("jiuwei.skillListOpen.canvas", false),
  );
  const setSkillListOpen = (value: boolean) => {
    writeChatPref("jiuwei.skillListOpen.canvas", value);
    setSkillListOpenState(value);
  };
  const [quickPicked, setQuickPicked] = useState<string>(() =>
    readChatPref("jiuwei.quickAction.canvas", ""),
  );
  const [draft, setDraft] = useState("");
  const [showOptimizer, setShowOptimizer] = useState(false);
  /* 对话模型：画布 Muse = 空间内置的对话回复，直接在调用里回答；
   * 自己的 Muse = 由部署方的助手异步回填；外部模型 = 使用者自己
   * 填的 OpenAI 兼容接口（在首页「外部模型」里设置）。外部选项按
   * 勾选清单逐个列出，state 里存选项的 value（"external:<模型名>"），
   * 发送时拆回 model="external" + extModel。默认画布 Muse。 */
  const [chatModel, setChatModel] = useState<string>("canvas");
  /* 外部通道在下拉里逐个显示勾选清单里的模型名（见 useExtModelChoices）。 */
  const extChoices = useExtModelChoices();
  /* 九尾空间指令库 · 本轮技能选择：null = 还没手动改过，跟随默认
   * （2026-11-24 使用者拍板：默认全不选，需要哪条再点哪条）；语音
   * 消息与电话路径在闭包里发送，用 ref 镜像一份保证读到最新选择。
   * 发送时 skillIds 恒为数组（空数组 = 本轮不用任何技能），不能省
   * 略——服务端省略 skillIds 时按「全部启用中」处理。上次选的记
   * localStorage，下次进来保持（2026-12-31）。 */
  const [skillSel, setSkillSelState] = useState<number[] | null>(() =>
    readChatPref<number[] | null>("jiuwei.skillSel.canvas", null),
  );
  const skillSelRef = useRef<number[] | null>(skillSel);
  const setSkillSel = (ids: number[]) => {
    skillSelRef.current = ids;
    setSkillSelState(ids);
    writeChatPref("jiuwei.skillSel.canvas", ids);
  };
  const conv = useChatConv("canvas", open, (c) => {
    setChatModel(
      c.model === "external"
        ? c.extModel
          ? extChatOptionValue(c.extModel)
          : "external"
        : c.model || "canvas",
    );
    if (c.skillIds.length) setSkillSel(c.skillIds);
  });
  /* 草稿按会话保存：切换会话恢复各自草稿。 */
  useEffect(() => {
    setDraft(readChatPref(`jiuwei.draft.canvas.${conv.convId ?? "new"}`, ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.convId]);
  useEffect(() => {
    writeChatPref(`jiuwei.draft.canvas.${conv.convId ?? "new"}`, draft);
  }, [draft, conv.convId]);
  /* 轻量列表（不带正文，见服务端 jjListSkills 注释）：技能列表和
     @ 补全只用名字。缓存键与管理页的全文版分开，避免空正文串进
     编辑表单。 */
  const skillsQ = useQuery({
    queryKey: ["jj-skills", "lite"],
    queryFn: () => api.jjListSkills({}),
    enabled: open,
  });
  const currentSkillIds = () => skillSelRef.current ?? [];
  /* 输入框 @ 调用技能：与首页对话区同一套；选中只写进正文，不勾
     上面的框，发送时靠正文扫描对这一条消息生效。 */
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const mention = useSkillMention({
    skills: skillsQ.data?.skills,
    draft,
    setDraft,
    inputRef: chatInputRef,
  });
  const [temp, setTemp] = useState<
    { role: "user" | "assistant"; text: string; atts?: JjChatAtt[] }[]
  >([]);
  const [chatError, setChatError] = useState("");
  /* 对话附件 / 语音 / 电话 (owner 2026-11-16; 2026-11-18 与主画布
   * 同步改：语音输入点按开关、文件夹按键删掉、粘贴图片/视频）: same
   * capabilities as the main canvas's chat — upload on pick or paste,
   * click-to-toggle voice input, and a hands-free voice call — with
   * this panel's own records. */
  const [pendingAtts, setPendingAtts] = useState<JjChatAtt[]>([]);
  const [uploading, setUploading] = useState(0);
  const [chatNote, setChatNote] = useState("");
  const [upgradeDraft, setUpgradeDraft] = useState("");
  const [listening, setListening] = useState(false);
  const [recording, setRecording] = useState(false);
  const [call, setCall] = useState<null | {
    status: "listening" | "waiting" | "speaking";
    seconds: number;
    heard: string;
  }>(null);
  const [callBaseline, setCallBaseline] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recogRef = useRef<JjSpeechRecog | null>(null);
  /* Same double-start guard as the main canvas's chat: set the moment
   * voice input starts, cleared on stop / end / error. */
  const voiceActiveRef = useRef(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const callActiveRef = useRef(false);
  const callPhaseRef = useRef<"listening" | "waiting" | "speaking">("listening");
  const draftBaseRef = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /* 显示框 / 输入框上下拉伸（见 ChatResizeHandle）：inputH 是输入框
     高度 px，null = 默认 rows 高度；ref 镜像一份供拖动时连续读最新值。 */
  const [inputH, setInputH] = useState<number | null>(null);
  const inputHRef = useRef<number | null>(null);
  const applyInputH = (h: number | null) => {
    inputHRef.current = h;
    setInputH(h);
  };
  const stretchInput = (delta: number) => {
    const base = inputHRef.current ?? chatInputRef.current?.clientHeight ?? 64;
    applyInputH(Math.min(320, Math.max(44, Math.round(base + delta))));
  };
  const chat = useQuery({
    queryKey: ["jj-chat", "canvas", conv.convId],
    queryFn: () =>
      api.jjChatList({ scope: "canvas", conversationId: conv.convId ?? undefined }),
    enabled: open && conv.convId != null,
    /* While a 「自己的 Muse」 reply is still pending, keep polling
     * so it appears the moment it is written back. SPEED (owner
     * 2026-11-19): 500ms, down from 3.5s — the same interval as the
     * main canvas's chat panels. */
    refetchInterval: (query) =>
      query.state.data?.messages.some((m) => m.state === "pending") &&
      (typeof document === "undefined" || document.visibilityState === "visible")
        ? 1500
        : false,
  });
  const send = useMutation({
    mutationFn: (payload: {
      text: string;
      atts: JjChatAtt[];
      inline: { dataBase64: string; mimeType: string }[];
      skillIds: number[];
    }) =>
      api.jjChatSend({
        text: payload.text,
        model:
          chatModel === "own"
            ? "own"
            : chatModel === "canvas"
              ? "canvas"
              : "external",
        extModel: extChatPickedName(chatModel) || undefined,
        scope: "canvas",
        conversationId: conv.convId,
        searchEnabled: conv.searchEnabled,
        autoSkills: conv.autoSkills,
        disabledSkillIds: conv.disabledSkillIds,
        attachments: payload.atts.map((a) => ({
          blobKey: a.blobKey,
          name: a.name,
          mime: a.mime,
          size: a.size,
        })),
        inlineImages: payload.inline,
        skillIds: payload.skillIds,
      }),
    onSuccess: (r) => {
      setTemp([]);
      setPendingAtts([]);
      if (r.conversationId) conv.setConvId(r.conversationId);
      if (r.contextNote) setChatNote(r.contextNote);
      if (r.upgradeDraft) setUpgradeDraft(r.upgradeDraft);
      void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-chat-conversations"] });
    },
    // The optimistic bubble is dropped either way (the refetch shows what
    // the server actually stored), but a failed send must not be silent:
    // keep an error line under the conversation until the next send.
    onError: (e) => {
      setTemp([]);
      setChatError(
        `发送失败：${e instanceof Error ? e.message : String(e)}。如果这条消息没有出现在记录里，请重新发送。`,
      );
      void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
    },
  });

  const messages = [
    ...(chat.data?.messages ?? []).map((m) => ({
      id: `db-${m.id}`,
      dbId: m.id as number | null,
      state: m.state as string,
      role: m.role,
      text:
        m.state === "pending"
          ? m.text.trim()
            ? m.text
            : "正在回复…"
          : m.text,
      atts: m.attachments as JjChatAtt[],
    })),
    ...temp.map((m, i) => ({
      id: `tmp-${i}`,
      dbId: null as number | null,
      state: "done",
      role: m.role,
      text: m.text,
      atts: m.atts ?? [],
    })),
  ];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, open]);

  const submit = () => {
    const text = draft.trim();
    if (send.isPending) return;
    if (!text && pendingAtts.length === 0) return;
    setDraft("");
    setChatError("");
    setTemp([{ role: "user", text, atts: pendingAtts }]);
    mention.close();
    send.mutate({
      text,
      atts: pendingAtts,
      /* 勾选的技能 + 正文里 @ 到的技能名，取并集作为本轮生效技能。 */
      skillIds: Array.from(
        new Set([
          ...currentSkillIds(),
          ...skillIdsMentionedIn(text, skillsQ.data?.skills),
        ]),
      ),
      inline:
        chatModel !== "own"
          ? pendingAtts
              .filter((a) => a.inline)
              .slice(0, 2)
              .map((a) => a.inline as { dataBase64: string; mimeType: string })
          : [],
    });
  };
  /* 快捷功能芯片（2026-12-31，与首页同一套）：点选填指令进
     输入框，不自动发送、不花额度。 */
  const pickQuick = (action: QuickAction) => {
    setQuickPicked(action.id);
    writeChatPref("jiuwei.quickAction.canvas", action.id);
    setDraft((prev) =>
      prev.trim() ? `${action.template}${prev.trim()}` : action.template,
    );
    requestAnimationFrame(() => {
      const el = chatInputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  };
  const uploadFiles = async (files: File[]) => {
    const list = files.slice(0, 20);
    if (files.length > list.length)
      setChatNote(`一次最多加 20 个文件，其余 ${files.length - list.length} 个没加。`);
    for (const file of list) {
      if (file.size > 25 * 1024 * 1024) {
        setChatNote(`「${file.name}」超过 25MB，没能上传。`);
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const { dataBase64, mimeType } = await fileToBase64(file);
        const r = await api.jjUploadChatAttachment({
          fileName: file.name,
          mimeType: mimeType || file.type || "",
          dataBase64,
        });
        const isViewable =
          (file.type === "image/jpeg" || file.type === "image/png") &&
          dataBase64.length <= 8_000_000;
        setPendingAtts((prev) => [
          ...prev,
          {
            ...r,
            inline: isViewable
              ? { dataBase64, mimeType: file.type }
              : undefined,
          },
        ]);
      } catch (e) {
        setChatNote(
          `「${file.name}」上传失败：${e instanceof Error ? e.message : String(e)}`,
        );
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };
  /* ---- voice input: click to start, click again to stop ---- */
  const stopListening = () => {
    voiceActiveRef.current = false;
    try {
      recogRef.current?.stop();
    } catch {
      /* already stopped */
    }
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    setListening(false);
  };
  const startListening = () => {
    if (voiceActiveRef.current) return;
    voiceActiveRef.current = true;
    setChatNote("");
    const SR = jjSpeechRecognitionCtor();
    if (SR) {
      const recog = new SR();
      recog.lang = "zh-CN";
      recog.interimResults = true;
      recog.continuous = true;
      draftBaseRef.current = draft;
      recog.onresult = (e) => {
        let s = "";
        for (let i = 0; i < e.results.length; i++) {
          const res = e.results[i];
          if (res) s += res[0]?.transcript ?? "";
        }
        setDraft(draftBaseRef.current + s);
      };
      recog.onend = () => {
        voiceActiveRef.current = false;
        setListening(false);
      };
      recog.onerror = () => {
        voiceActiveRef.current = false;
        setListening(false);
      };
      recogRef.current = recog;
      try {
        recog.start();
        setListening(true);
      } catch {
        voiceActiveRef.current = false;
        setListening(false);
      }
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      voiceActiveRef.current = false;
      setChatNote("这个浏览器不支持语音识别，也没法录音，只能打字了。");
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        const rec = new MediaRecorder(stream);
        const chunks: Blob[] = [];
        rec.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };
        rec.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          setRecording(false);
          const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
          if (blob.size === 0) return;
          const file = new File([blob], "语音消息.webm", { type: blob.type });
          void (async () => {
            setUploading((n) => n + 1);
            try {
              const { dataBase64, mimeType } = await fileToBase64(file);
              const r = await api.jjUploadChatAttachment({
                fileName: file.name,
                mimeType,
                dataBase64,
              });
              setTemp([{ role: "user", text: "", atts: [{ ...r }] }]);
              send.mutate({
                text: "",
                atts: [{ ...r }],
                inline: [],
                skillIds: currentSkillIds(),
              });
            } catch (e) {
              setChatNote(
                `语音发送失败：${e instanceof Error ? e.message : String(e)}`,
              );
            } finally {
              setUploading((n) => n - 1);
            }
          })();
        };
        recorderRef.current = rec;
        rec.start();
        setRecording(true);
        setListening(true);
      })
      .catch(() => {
        voiceActiveRef.current = false;
        setChatNote("麦克风没能打开（可能被浏览器拒绝了），语音输入用不了。");
      });
  };
  /* ---- phone call: listen → send → speak reply → listen again ---- */
  const speakThenListen = (text: string) => {
    if (!callActiveRef.current) return;
    const synth = window.speechSynthesis;
    if (!synth) {
      callPhaseRef.current = "listening";
      setCall((c) => (c ? { ...c, status: "listening" } : c));
      startCallListening();
      return;
    }
    callPhaseRef.current = "speaking";
    setCall((c) => (c ? { ...c, status: "speaking" } : c));
    synth.cancel();
    const spoken =
      text.length > 600 ? `${text.slice(0, 600)}……后面的内容在对话记录里看。` : text;
    const u = new SpeechSynthesisUtterance(spoken);
    u.lang = "zh-CN";
    u.onend = () => {
      if (!callActiveRef.current) return;
      callPhaseRef.current = "listening";
      setCall((c) => (c ? { ...c, status: "listening" } : c));
      startCallListening();
    };
    u.onerror = u.onend;
    synth.speak(u);
  };
  const startCallListening = () => {
    const SR = jjSpeechRecognitionCtor();
    if (!SR || !callActiveRef.current) return;
    const recog = new SR();
    recog.lang = "zh-CN";
    recog.interimResults = false;
    recog.continuous = false;
    recog.onresult = (e) => {
      const res = e.results[0];
      const text = (res?.[0]?.transcript ?? "").trim();
      if (!text || !callActiveRef.current) return;
      callPhaseRef.current = "waiting";
      setCall((c) => (c ? { ...c, status: "waiting", heard: text } : c));
      void (async () => {
        try {
          const baseline = Math.max(
            0,
            ...(chat.data?.messages ?? []).map((m) => m.id),
          );
          const r = await send.mutateAsync({
            text,
            atts: [],
            inline: [],
            skillIds: currentSkillIds(),
          });
          if (!callActiveRef.current) return;
          if (r.reply) {
            speakThenListen(r.reply);
          } else {
            setCallBaseline(baseline);
          }
        } catch {
          callPhaseRef.current = "listening";
          setCall((c) => (c ? { ...c, status: "listening" } : c));
          startCallListening();
        }
      })();
    };
    recog.onend = () => {
      if (callActiveRef.current && callPhaseRef.current === "listening") {
        startCallListening();
      }
    };
    recog.onerror = () => undefined;
    recogRef.current = recog;
    try {
      recog.start();
    } catch {
      /* a previous recognizer is still winding down; the onend loop retries */
    }
  };
  const startCall = () => {
    if (!jjSpeechRecognitionCtor()) {
      setChatNote(
        "这个浏览器没有语音识别，打不了电话（电话要靠它听你说话）。可以试试点「语音输入」录语音消息，或者直接打字。",
      );
      return;
    }
    setChatNote("");
    callActiveRef.current = true;
    callPhaseRef.current = "listening";
    setCallBaseline(null);
    setCall({ status: "listening", seconds: 0, heard: "" });
    startCallListening();
  };
  const endCall = () => {
    callActiveRef.current = false;
    setCall(null);
    setCallBaseline(null);
    try {
      recogRef.current?.stop();
    } catch {
      /* already stopped */
    }
    window.speechSynthesis?.cancel();
  };
  useEffect(() => {
    if (!call) return;
    const t = setInterval(
      () => setCall((c) => (c ? { ...c, seconds: c.seconds + 1 } : c)),
      1000,
    );
    return () => clearInterval(t);
  }, [call !== null]);
  useEffect(() => {
    if (!call || call.status !== "waiting" || callBaseline == null) return;
    const m = (chat.data?.messages ?? []).find(
      (x) => x.id > callBaseline && x.role === "assistant" && x.state === "done",
    );
    if (m && m.text.trim()) {
      setCallBaseline(null);
      speakThenListen(m.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.data, call?.status, callBaseline]);
  useEffect(
    () => () => {
      callActiveRef.current = false;
      try {
        recogRef.current?.stop();
      } catch {
        /* noop */
      }
      window.speechSynthesis?.cancel();
    },
    [],
  );

  const dbMessages = chat.data?.messages ?? [];
  const resendFrom = async (fromDbId: number, text: string) => {
    if (conv.convId == null || send.isPending) return;
    await api.jjChatTruncateFrom({
      scope: "canvas",
      conversationId: conv.convId,
      messageId: fromDbId,
    });
    void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
    setTemp([{ role: "user", text, atts: [] }]);
    send.mutate({ text, atts: [], inline: [], skillIds: currentSkillIds() });
  };
  const regenerateFor = (assistantDbId: number) => {
    const idx = dbMessages.findIndex((m) => m.id === assistantDbId);
    const prevUser = [...dbMessages.slice(0, idx)].reverse().find((m) => m.role === "user");
    if (prevUser) void resendFrom(prevUser.id, prevUser.text);
  };
  const editResend = async (userDbId: number, text: string) => {
    if (conv.convId == null) return;
    await api.jjChatTruncateFrom({
      scope: "canvas",
      conversationId: conv.convId,
      messageId: userDbId,
    });
    void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
    setDraft(text);
    setChatNote("已把这条放回输入框，改完重发；它后面的对话已替换掉。");
    chatInputRef.current?.focus();
  };
  const pendingMsg = dbMessages.find((m) => m.state === "pending");
  const stopWaiting = async () => {
    if (pendingMsg) {
      await api.jjChatCancelPending({ messageId: pendingMsg.id });
      void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
      setChatNote("已取消等待这条回复，可以重新发送。");
    } else {
      setChatNote("正在生成中，回复回来后会出现在记录里；可以先切到其他对话。");
    }
  };

  return (
    <>
      {/* 横屏按键（作者 2026-11-18）：摆在对话按键左边、同一排，
          在旋转框里跟随竖屏横屏，和主画布同款摆法。 */}
      <div className="fixed bottom-5 right-4 z-50 flex items-center gap-2">
        {rotateControl}
        <button
          type="button"
          aria-label="和 Muse 对话"
          onClick={() => setOpen((v) => !v)}
          className="rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-medium text-[var(--accent-text)] shadow-lg"
        >
          和 Muse 对话
        </button>
      </div>
      {open ? (
        <div className="fixed bottom-0 right-0 z-50 flex h-[min(560px,78dvh)] w-[min(400px,100vw)] flex-col overflow-hidden border border-[var(--border)] bg-[var(--surface)] shadow-xl sm:bottom-20 sm:right-4 sm:rounded-[var(--radius)]">
          <ConversationDrawer
            scope="canvas"
            open={conv.drawerOpen}
            currentId={conv.convId}
            onClose={() => conv.setDrawerOpen(false)}
            onSelect={conv.selectConv}
            onNew={conv.newBlank}
          />
          <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
            <span className="text-sm font-medium text-[var(--text)]">
              和 Muse 对话
            </span>
            <button
              type="button"
              aria-label="关闭对话"
              onClick={() => setOpen(false)}
              className="px-2 text-[var(--dim)]"
            >
              ✕
            </button>
          </div>
          <ChatConvHeader
            title={conv.currentConv?.title ?? ""}
            hasSummary={chat.data?.hasSummary ?? false}
            searchEnabled={conv.searchEnabled}
            onToggleSearch={() => conv.setSearchEnabled(!conv.searchEnabled)}
            autoSkills={conv.autoSkills}
            onToggleAutoSkills={() => conv.setAutoSkills(!conv.autoSkills)}
            onHistory={() => conv.setDrawerOpen(true)}
            onNew={conv.newBlank}
            onOpenLazy={onOpenLazy ? () => onOpenLazy(draft.trim()) : undefined}
            onOpenLearn={onOpenLearn}
          />
          {upgradeDraft ? <ChatUpgradeCard draft={upgradeDraft} onDone={() => setUpgradeDraft("")} /> : null}
          <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-2">
            <label
              htmlFor="jj-chat-model-select"
              className="shrink-0 text-xs text-[var(--dim)]"
            >
              对话模型
            </label>
            <select
              id="jj-chat-model-select"
              aria-label="选择对话模型：画布 Muse、自己的 Muse，或你在外部模型设置里勾选的第三方模型"
              value={chatModel}
              onChange={(e) => setChatModel(e.target.value)}
              className="min-w-0 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)] outline-none"
            >
              <option value="canvas">画布 Muse</option>
              <option value="own">自己的 Muse</option>
              {extChoices.chat.options.length > 0 ? (
                extChoices.chat.options.map((name) => (
                  <option key={name} value={extChatOptionValue(name)}>
                    {name}
                  </option>
                ))
              ) : (
                <option value="external">{extOptionLabel("")}</option>
              )}
            </select>
          </div>
          {chatModel.startsWith("external") ? (
            <p className="border-b border-[var(--border)] px-4 py-1.5 text-xs leading-4 text-[var(--dim)]">
              {extOptionLabel(extChatPickedName(chatModel) || extChoices.chat.primary)} 走你自己填的接口：地址、Key 在首页「外部模型」里设置，模型在那里的列表里勾选（可多选，勾中的都在这个下拉里）；没填好时发送会直接回复缺什么。
            </p>
          ) : null}
          <div className="border-b border-[var(--border)] px-4 py-2">
            <SkillPicker
              skills={skillsQ.data?.skills}
              loading={skillsQ.isPending}
              selected={skillSel}
              onChange={setSkillSel}
              open={skillListOpen}
              onOpenChange={setSkillListOpen}
            />
          </div>
          <p className="border-b border-[var(--border)] px-4 py-1.5 text-xs leading-4 text-[var(--dim)]">
            对话记录只保存在本空间里，刷新、重新进来都还在。
          </p>
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-none px-4 py-3">
            {chat.isPending ? (
              <p className="text-sm text-[var(--dim)]">加载中…</p>
            ) : messages.length === 0 ? (
              <p className="text-sm leading-6 text-[var(--dim)]">
                可以问我分镜、提示词、画面构思——想到什么就直接说。
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                {messages.map((m) => (
                  <div key={m.id} className="[content-visibility:auto] [contain-intrinsic-size:auto_120px]">
                    <ChatMessageView role={m.role} text={m.text}>
                      <JjChatAttView atts={m.atts} />
                    </ChatMessageView>
                    {m.dbId != null && m.state !== "pending" ? (
                      <ChatMsgActions
                        role={m.role}
                        text={m.text}
                        failed={m.state === "failed"}
                        onRegenerate={
                          m.role === "assistant" ? () => regenerateFor(m.dbId!) : undefined
                        }
                        onRetry={
                          m.role === "assistant" ? () => regenerateFor(m.dbId!) : undefined
                        }
                        onEditResend={
                          m.role === "user" ? () => void editResend(m.dbId!, m.text) : undefined
                        }
                      />
                    ) : null}
                  </div>
                ))}
                {send.isPending || pendingMsg ? (
                  <p className="flex items-center gap-2 text-xs text-[var(--dim)]">
                    Muse 正在回复…
                    <button type="button" aria-label="停止等待回复" onClick={() => void stopWaiting()}
                      className="rounded-full border border-[var(--border)] px-2 py-0.5 text-[var(--text)]">
                      停止等待
                    </button>
                  </p>
                ) : null}
              </div>
            )}
          </div>
          <ChatResizeHandle
            edge="bottom"
            label="上下拖动调整消息显示框高度，双击恢复默认"
            onStretch={(d) => stretchInput(-d)}
            onReset={() => applyInputH(null)}
          />
          {chatError ? (
            <p className="border-t border-[var(--border)] px-4 py-2 text-xs leading-5 text-[var(--text)]">
              {chatError}
            </p>
          ) : null}
          {pendingAtts.length > 0 && (
            <div className="flex flex-wrap gap-1.5 border-t border-[var(--border)] px-3 pt-2.5">
              {pendingAtts.map((a) => (
                <span
                  key={a.blobKey}
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bg)] py-1 pl-2.5 pr-1.5 text-xs text-[var(--text)]"
                >
                  <span className="max-w-44 truncate">
                    {a.name}（{Math.max(1, Math.round(a.size / 1024))}KB）
                  </span>
                  <button
                    type="button"
                    aria-label={`移除附件 ${a.name}`}
                    className="rounded-full px-1 text-[var(--dim)] hover:text-[var(--text)]"
                    onClick={() =>
                      setPendingAtts((prev) =>
                        prev.filter((x) => x.blobKey !== a.blobKey),
                      )
                    }
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          {(uploading > 0 || chatNote) && (
            <p className="px-3 pt-1.5 text-xs leading-4 text-[var(--dim)]" role="status">
              {uploading > 0 ? `正在上传文件（${uploading} 个）… ` : ""}
              {chatNote}
            </p>
          )}
          <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
            <button
              type="button"
              aria-label="上传文件到对话：图片、视频、音频、文档、压缩包都可以"
              onClick={() => fileInputRef.current?.click()}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
            >
              📎 上传文件
            </button>
            <button
              type="button"
              aria-label={
                listening
                  ? "结束语音输入"
                  : "语音输入：点一下开始，再点一下结束"
              }
              aria-pressed={listening}
              onClick={() => {
                if (listening) stopListening();
                else startListening();
              }}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
            >
              {listening
                ? recording
                  ? "🔴 录音中，点一下发送"
                  : "🔴 正在听，点一下结束"
                : "🎤 语音输入"}
            </button>
            <button
              type="button"
              aria-label="打电话：和 Muse 语音通话，说话、等回复、听朗读，全程免手"
              onClick={startCall}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]"
            >
              📞 电话
            </button>
            <button type="button" aria-label="优化提示词" onClick={() => setShowOptimizer(true)}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)]">
              优化提示词
            </button>
          </div>
          {/* 快捷功能芯片（2026-12-31，与首页同一套）：点选填
              指令，不自动发送。 */}
          <div className="px-3 pt-2">
            <QuickActionChips pickedId={quickPicked} onPick={pickQuick} />
          </div>
          <ChatResizeHandle
            edge="top"
            label="上下拖动调整输入框高度，双击恢复默认"
            onStretch={stretchInput}
            onReset={() => applyInputH(null)}
          />
          {showOptimizer ? (
            <div className="fixed inset-0 z-[90] overflow-y-auto bg-black/60 p-3" role="dialog" aria-label="提示词优化器">
              <div className="mx-auto max-w-2xl">
                <Suspense fallback={<p className="text-sm text-[var(--dim)]">优化器加载中…</p>}>
                  <PromptOptimizerPanel initialText={draft} initialCategory="通用写作"
                    onUse={(t) => { setDraft(t); setShowOptimizer(false); }}
                    onClose={() => setShowOptimizer(false)} />
                </Suspense>
              </div>
            </div>
          ) : null}
          <form
            className="flex items-end gap-2 border-t border-[var(--border)] p-3"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div className="relative min-w-0 flex-1">
              {mention.menu}
              <textarea
                {...FIELDS.jjChatSend.text}
                ref={chatInputRef}
                aria-label="给 Muse 的消息"
                value={draft}
                rows={2}
                onChange={(e) => {
                  setDraft(e.target.value);
                  mention.sync(e.target);
                }}
                onSelect={(e) => mention.sync(e.currentTarget)}
                onKeyDown={(e) => {
                  if (mention.onKeyDown(e)) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                }}
              onPaste={(e) => {
                /* 粘贴图片 / 视频 (owner 2026-11-18): 与主画布同款，
                 * 剪贴板里的图片、视频直接变成待发附件。 */
                const files = Array.from(e.clipboardData.files).filter(
                  (f) =>
                    f.type.startsWith("image/") ||
                    f.type.startsWith("video/"),
                );
                if (files.length > 0) {
                  e.preventDefault();
                  void uploadFiles(files);
                }
              }}
              placeholder="输入消息，Enter 发送（@ 加相关的字可调用技能）"
              style={inputH != null ? { height: inputH } : undefined}
              className="block w-full resize-none rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--text)]"
              />
            </div>
            <button
              type="submit"
              aria-label="发送消息"
              disabled={
                send.isPending ||
                (draft.trim() === "" && pendingAtts.length === 0)
              }
              className="grid size-10 shrink-0 place-items-center rounded-full bg-[var(--accent)] text-lg leading-none text-[var(--accent-text)] disabled:opacity-40"
            >
              ↑
            </button>
          </form>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length > 0) void uploadFiles(files);
            }}
          />
          {call ? (
            <div
              className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[var(--surface)] p-6 text-center"
              role="dialog"
              aria-label="正在与 Muse 通话"
            >
              <p className="text-base font-medium text-[var(--text)]">
                📞 与 Muse 通话中
              </p>
              <p className="text-3xl tabular-nums text-[var(--text)]">
                {String(Math.floor(call.seconds / 60)).padStart(2, "0")}:
                {String(call.seconds % 60).padStart(2, "0")}
              </p>
              <p className="text-sm text-[var(--dim)]">
                {call.status === "listening"
                  ? "正在听你说，直接开口就行"
                  : call.status === "waiting"
                    ? "已经发过去了，正在等回复…"
                    : "正在朗读回复…"}
              </p>
              {call.heard ? (
                <p className="max-w-full truncate text-xs text-[var(--dim)]">
                  你刚说：{call.heard}
                </p>
              ) : null}
              <button
                type="button"
                className="mt-2 rounded-full bg-red-500/85 px-6 py-2.5 text-sm font-semibold text-white"
                aria-label="挂断电话"
                onClick={endCall}
              >
                挂断
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/* --------------------- 门户首页（九尾） ----------------------
   2026-11-24 按使用者要求改版：进入空间先看到门户——顶部标题区
   「九尾 / 作者：九尾」，中间是「九尾Agent」对话区
   （走 jjChatList / jjChatSend 的 scope=portal，与画布内对话
   scope=canvas 是两份独立记录、互不串——2026-11-24 使用者要求
   分家，此前共用一份导致画布里聊的内容出现在首页），下方
   三张卡：九尾画布（进入原九尾画布）、九尾空间（九尾Agent 的
   指令库，只在空间内部用）、九尾数据（制作统计与历史记录）。门户用根主题（深色赛博
   风），不进 .jj-scope；画布本体保持黑白印刷风原样。 */

function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* 九尾空间指令库 · 输入框 @ 调用技能（2026-11-24 使用者要求）：
   在对话输入框里打 @ 再接着打技能相关的字（名称 / 分类 / 简介里
   的任意片段，如 @写实、@分镜），输入框上方弹出匹配的启用中技能，
   点选或 ↑↓＋Enter 选中后：@片段 换成 @技能名留在正文里，仅此而已
   ——不碰上面的「本轮技能」勾选框（使用者拍板：@ 是临时调用，用了
   之后勾选框保持原样、不被勾上）。发送时扫一遍正文里完整的 @技能名
   （手打全名、粘贴进来的也算），与勾选框取并集作为这一条消息的生效
   技能；消息发完 @ 就随正文一起没了，下一条想用得再 @ 一次。停用
   的技能不会被 @ 唤出。首页对话区与画布对话面板共用这一套。 */
type SkillMention = { start: number; query: string };

function findSkillMention(text: string, caret: number): SkillMention | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at < 0) return null;
  const query = upto.slice(at + 1);
  /* 片段里带空白或另一个 @ 就不是在找技能（比如邮箱、随手打的 @）。 */
  if (query.length > 30 || /[\s@]/.test(query)) return null;
  /* @ 必须在句首或空白之后，词中间的 @ 不触发。 */
  const before = at === 0 ? "" : (upto[at - 1] ?? "");
  if (before && !/\s/.test(before)) return null;
  return { start: at, query };
}

function matchSkillsForMention(
  skills: SkillItem[] | undefined,
  query: string,
): SkillItem[] {
  const enabled = (skills ?? []).filter((s) => s.enabled);
  const q = query.trim().toLowerCase();
  if (!q) return enabled.slice(0, 8);
  return enabled
    .filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
    .slice(0, 8);
}

/* 正文里出现的完整 @技能名 → 技能 id（发送时与勾选取并集）。 */
function skillIdsMentionedIn(
  text: string,
  skills: SkillItem[] | undefined,
): number[] {
  if (!text.includes("@")) return [];
  return (skills ?? [])
    .filter((s) => s.enabled && text.includes(`@${s.name}`))
    .map((s) => s.id);
}

function useSkillMention(opts: {
  skills: SkillItem[] | undefined;
  draft: string;
  setDraft: (v: string) => void;
  inputRef: { current: HTMLTextAreaElement | null };
}) {
  const [mention, setMention] = useState<SkillMention | null>(null);
  const [active, setActive] = useState(0);
  const { skills, draft, setDraft, inputRef } = opts;
  /* 草稿被别处改动（发送清空、语音填入）后，旧的 @ 位置可能已经
     对不上正文——对不上就当菜单已关，免得选中时改错字。 */
  const valid =
    mention !== null &&
    draft.slice(mention.start, mention.start + 1 + mention.query.length) ===
      `@${mention.query}`;
  const matches =
    valid && mention ? matchSkillsForMention(skills, mention.query) : [];
  const open = valid && matches.length > 0;

  const sync = (el: HTMLTextAreaElement) => {
    setMention(
      findSkillMention(el.value, el.selectionStart ?? el.value.length),
    );
    setActive(0);
  };

  /* 选中只把 @技能名 写进正文，不动「本轮技能」勾选状态：生效靠
     发送时对正文的 @技能名 扫描，只对这一条消息管用。 */
  const pick = (skill: SkillItem) => {
    if (!mention) return;
    const insert = `@${skill.name} `;
    const next =
      draft.slice(0, mention.start) +
      insert +
      draft.slice(mention.start + 1 + mention.query.length);
    setDraft(next);
    setMention(null);
    const caret = mention.start + insert.length;
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(caret, caret);
      }
    });
  };

  /* 返回 true = 按键已被菜单消费，调用方不要再当作发送处理。 */
  const onKeyDown = (e: { key: string; preventDefault: () => void }): boolean => {
    if (!open) return false;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % matches.length);
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a - 1 + matches.length) % matches.length);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      const s = matches[Math.min(active, matches.length - 1)];
      if (!s) return false;
      e.preventDefault();
      pick(s);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setMention(null);
      return true;
    }
    return false;
  };

  const menu = open ? (
    <div className="absolute inset-x-0 bottom-full z-30 mb-1 max-h-60 overflow-y-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] shadow-xl">
      <p className="px-3 pb-1 pt-2 text-[11px] leading-4 text-[var(--dim)]">
        调用技能：点选，或 ↑↓ 选择后按 Enter——只对这一条消息生效，不勾选上面的框
      </p>
      <ul role="listbox" aria-label="可调用的技能">
        {matches.map((s, i) => (
          <li key={s.id}>
            <button
              type="button"
              role="option"
              aria-selected={i === active}
              aria-label={`调用技能 ${s.name}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
              onMouseEnter={() => setActive(i)}
              className={`flex w-full items-baseline gap-2 px-3 py-2 text-left text-sm ${
                i === active ? "bg-[var(--surface-alt)]" : ""
              }`}
            >
              <span className="shrink-0 font-medium text-[var(--text)]">
                {s.name}
              </span>
              {s.category ? (
                <span className="shrink-0 text-xs text-[var(--accent)]">
                  {s.category}
                </span>
              ) : null}
              {s.description ? (
                <span className="min-w-0 truncate text-xs text-[var(--dim)]">
                  {s.description}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  ) : null;

  return { menu, sync, onKeyDown, close: () => setMention(null) };
}

  /* 九尾空间指令库 · 本轮技能选择（2026-11-24 新增，2026-12-31
   对话体验优化改版）：只列启用中的技能，默认全不选、需要哪条
   点哪条，选中才在本轮生效；停用的技能不出现在这里。首页对话
   区与画布对话面板共用，开关与选择由父组件持有并记 localStorage
   （下次进来保持上次状态）。selected=null 表示还没手动改过，
   跟随默认（空）。入口是一个「@技能」按钮，默认收起只留一行，
   点开是紧凑的点选列表（名字 + 一句话说明），不再整排勾选框
   刷屏；收起不清空已选，按钮上标注已选条数。 */
function SkillPicker({
  skills,
  loading,
  selected,
  onChange,
  open,
  onOpenChange,
  compact = false,
}: {
  skills: SkillItem[] | undefined;
  loading: boolean;
  selected: number[] | null;
  onChange: (ids: number[]) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /* 紧凑版（2026-11-24 首页布局调整）：字号与间距收小一档，
     只首页对话区用，画布对话面板保持原样。 */
  compact?: boolean;
}) {
  if (loading) return null;
  const enabledSkills = (skills ?? []).filter((s) => s.enabled);
  if (enabledSkills.length === 0) {
    return (
      <p
        className={
          compact
            ? "text-[11px] leading-4 text-[var(--dim)]"
            : "text-xs leading-5 text-[var(--dim)]"
        }
      >
        还没有启用的技能指令——去「九尾空间」存一条并启用，回到对话选上它就会按它来。
      </p>
    );
  }
  /* 已选里混着已停用/已删技能时不计数、不显示，点选时顺带清掉。 */
  const enabledIds = new Set(enabledSkills.map((s) => s.id));
  const effective = (selected ?? []).filter((id) => enabledIds.has(id));
  return (
    <div className={compact ? "flex flex-col gap-1" : "flex flex-col gap-1.5"}>
      <div className="flex items-center gap-2">
        <span
          className={
            compact
              ? "shrink-0 text-[11px] text-[var(--dim)]"
              : "shrink-0 text-xs text-[var(--dim)]"
          }
        >
          本轮技能
        </span>
        {effective.length > 0 ? (
          <span
            className={
              compact
                ? "shrink-0 text-[11px] text-[var(--dim)]"
                : "shrink-0 text-xs text-[var(--dim)]"
            }
          >
            已选 {effective.length} 条
          </span>
        ) : null}
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "收起技能列表" : "打开技能列表（@技能）"}
          onClick={() => onOpenChange(!open)}
          className={
            compact
              ? "ml-auto flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-2.5 py-0.5 text-[11px] text-[var(--text)]"
              : "ml-auto flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3 py-0.5 text-xs text-[var(--text)]"
          }
        >
          @技能
          {effective.length > 0 ? <span>· 已选 {effective.length}</span> : null}
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        </button>
      </div>
      {open ? (
        <div
          role="group"
          aria-label="可选择的技能：点选即选中本轮技能，再点取消"
          className="grid max-h-56 grid-cols-1 gap-1.5 overflow-y-auto overscroll-contain pr-0.5 sm:grid-cols-2"
        >
          {enabledSkills.map((s) => {
            const on = effective.includes(s.id);
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={on}
                aria-label={`本轮使用技能 ${s.name}`}
                onClick={() =>
                  onChange(
                    on
                      ? effective.filter((x) => x !== s.id)
                      : [...effective, s.id],
                  )
                }
                className={`rounded-[var(--radius)] border px-2.5 py-1.5 text-left ${
                  on
                    ? "border-[var(--accent)] bg-[var(--surface-alt)]"
                    : "border-[var(--border)] bg-[var(--bg)]"
                }`}
              >
                <span className="flex items-baseline gap-1.5">
                  <span
                    className={
                      compact
                        ? "min-w-0 truncate text-[11px] font-medium text-[var(--text)]"
                        : "min-w-0 truncate text-xs font-medium text-[var(--text)]"
                    }
                  >
                    {on ? "✓ " : ""}
                    {s.name}
                  </span>
                  {s.category ? (
                    <span className="shrink-0 text-[10px] text-[var(--accent)]">
                      {s.category}
                    </span>
                  ) : null}
                </span>
                {s.description ? (
                  <span className="mt-0.5 block truncate text-[11px] leading-4 text-[var(--dim)]">
                    {s.description}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function PortalChat({ onOpenLazy, onOpenLearn }: { onOpenLazy?: (story: string) => void; onOpenLearn?: () => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [showOptimizer, setShowOptimizer] = useState(false);
  /* 对话面板开关（2026-12-31 使用者反馈「不想每次进来就看见
     这个」）：首次进来默认收起成一行入口，不再整段展开历史
     （技能菜单长文就是历史消息、不是每次新生成的）；开关记
     localStorage，下次进来保持上次状态。 */
  const [panelOpen, setPanelOpenState] = useState<boolean>(() =>
    readChatPref("jiuwei.portalChatOpen", false),
  );
  const setPanelOpen = (open: boolean) => {
    writeChatPref("jiuwei.portalChatOpen", open);
    setPanelOpenState(open);
  };
  /* @技能 列表开关与上次点选的快捷功能，同样记住。 */
  const [skillListOpen, setSkillListOpenState] = useState<boolean>(() =>
    readChatPref("jiuwei.skillListOpen.portal", false),
  );
  const setSkillListOpen = (open: boolean) => {
    writeChatPref("jiuwei.skillListOpen.portal", open);
    setSkillListOpenState(open);
  };
  const [quickPicked, setQuickPicked] = useState<string>(() =>
    readChatPref("jiuwei.quickAction.portal", ""),
  );
  /* 外部选项按勾选清单逐个列出，state 里存选项的 value
   * （"external:<模型名>"），发送时拆回 model="external" + extModel。 */
  const [chatModel, setChatModel] = useState<string>("canvas");
  /* 外部通道在下拉里逐个显示勾选清单里的模型名（见 useExtModelChoices）。 */
  const extChoices = useExtModelChoices();
  /* 本轮技能选择（同画布对话面板）：null = 默认全不选，需要哪条
   * 再点哪条；发送时恒传数组，空数组 = 本轮不用任何技能。
   * 上次选的记 localStorage，下次进来保持（2026-12-31）。 */
  const [skillSel, setSkillSelState] = useState<number[] | null>(() =>
    readChatPref<number[] | null>("jiuwei.skillSel.portal", null),
  );
  const skillSelRef = useRef<number[] | null>(skillSel);
  const setSkillSel = (ids: number[]) => {
    skillSelRef.current = ids;
    setSkillSelState(ids);
    writeChatPref("jiuwei.skillSel.portal", ids);
  };
  const conv = useChatConv("portal", panelOpen, (c) => {
    setChatModel(
      c.model === "external"
        ? c.extModel
          ? extChatOptionValue(c.extModel)
          : "external"
        : c.model || "canvas",
    );
    if (c.skillIds.length) setSkillSel(c.skillIds);
  });
  const [chatNote, setChatNote] = useState("");
  const [upgradeDraft, setUpgradeDraft] = useState("");
  useEffect(() => {
    setDraft(readChatPref(`jiuwei.draft.portal.${conv.convId ?? "new"}`, ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.convId]);
  useEffect(() => {
    writeChatPref(`jiuwei.draft.portal.${conv.convId ?? "new"}`, draft);
  }, [draft, conv.convId]);
  /* 轻量列表（不带正文，见服务端 jjListSkills 注释）：首页技能
     列表和 @ 补全只用名字，21 条正文约 50 万字不再随首页一起拉。 */
  const skillsQ = useQuery({
    queryKey: ["jj-skills", "lite"],
    queryFn: () => api.jjListSkills({}),
  });
  const currentSkillIds = () => skillSelRef.current ?? [];
  /* 输入框 @ 调用技能：选中只写进正文，不勾上面的框，发送时靠
     正文扫描对这一条消息生效。 */
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const mention = useSkillMention({
    skills: skillsQ.data?.skills,
    draft,
    setDraft,
    inputRef: chatInputRef,
  });
  const [temp, setTemp] = useState<{ role: "user"; text: string }[]>([]);
  const [chatError, setChatError] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /* 显示框 / 输入框上下拉伸（见 ChatResizeHandle）：inputH 是输入框
     高度 px，null = 默认 rows 高度；ref 镜像一份供拖动时连续读最新值。 */
  const [inputH, setInputH] = useState<number | null>(null);
  const inputHRef = useRef<number | null>(null);
  const applyInputH = (h: number | null) => {
    inputHRef.current = h;
    setInputH(h);
  };
  const stretchInput = (delta: number) => {
    const base = inputHRef.current ?? chatInputRef.current?.clientHeight ?? 140;
    applyInputH(Math.min(560, Math.max(48, Math.round(base + delta))));
  };
  const chat = useQuery({
    queryKey: ["jj-chat", "portal", conv.convId],
    queryFn: () =>
      api.jjChatList({ scope: "portal", conversationId: conv.convId ?? undefined }),
    enabled: conv.convId != null,
    /* 首页的 pending 是九尾Agent 的整段制作任务（分钟级），1s 轮询
       足够及时，也比 500ms 少一半服务端压力（2026-12-30 加载失败
       排查时调的；画布内对话的 500ms 是作者定的速度偏好，不动）。 */
    refetchInterval: (query) =>
      query.state.data?.messages.some((m) => m.state === "pending") &&
      (typeof document === "undefined" || document.visibilityState === "visible")
        ? 2000
        : false,
  });
  const send = useMutation({
    mutationFn: (payload: { text: string; skillIds: number[] }) =>
      api.jjChatSend({
        text: payload.text,
        model:
          chatModel === "own"
            ? "own"
            : chatModel === "canvas"
              ? "canvas"
              : "external",
        extModel: extChatPickedName(chatModel) || undefined,
        scope: "portal",
        conversationId: conv.convId,
        searchEnabled: conv.searchEnabled,
        autoSkills: conv.autoSkills,
        disabledSkillIds: conv.disabledSkillIds,
        attachments: [],
        inlineImages: [],
        skillIds: payload.skillIds,
      }),
    onSuccess: (r) => {
      setTemp([]);
      if (r.conversationId) conv.setConvId(r.conversationId);
      if (r.contextNote) setChatNote(r.contextNote);
      if (r.upgradeDraft) setUpgradeDraft(r.upgradeDraft);
      void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-chat-conversations"] });
    },
    onError: (e) => {
      setTemp([]);
      setChatError(
        `发送失败：${e instanceof Error ? e.message : String(e)}。如果这条消息没有出现在记录里，请重新发送。`,
      );
      void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
    },
  });
  const messages = [
    ...(chat.data?.messages ?? []).map((m) => ({
      id: `db-${m.id}`,
      dbId: m.id as number | null,
      state: m.state as string,
      role: m.role,
      text:
        m.state === "pending"
          ? m.text.trim()
            ? m.text
            : "正在回复…"
          : m.text,
      atts: m.attachments as JjChatAtt[],
    })),
    ...temp.map((m, i) => ({
      id: `tmp-${i}`,
      dbId: null as number | null,
      state: "done",
      role: "user" as const,
      text: m.text,
      atts: [] as JjChatAtt[],
    })),
  ];
  useEffect(() => {
    if (!panelOpen) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, panelOpen]);
  /* 快捷功能芯片：点选把指令填进输入框（已有内容就接在指令
     后面，不冲掉使用者打的字），不自动发送、不花额度。 */
  const pickQuick = (action: QuickAction) => {
    setQuickPicked(action.id);
    writeChatPref("jiuwei.quickAction.portal", action.id);
    setDraft((prev) =>
      prev.trim() ? `${action.template}${prev.trim()}` : action.template,
    );
    requestAnimationFrame(() => {
      const el = chatInputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  };
  const submit = () => {
    const text = draft.trim();
    if (!text || send.isPending) return;
    setDraft("");
    setChatError("");
    setTemp([{ role: "user", text }]);
    mention.close();
    /* 选中的技能 + 正文里 @ 到的技能名，取并集作为本轮生效技能。 */
    const ids = Array.from(
      new Set([
        ...currentSkillIds(),
        ...skillIdsMentionedIn(text, skillsQ.data?.skills),
      ]),
    );
    send.mutate({ text, skillIds: ids });
  };
  const hasPendingReply = (chat.data?.messages ?? []).some(
    (m) => m.state === "pending",
  );
  const dbMessages = chat.data?.messages ?? [];
  const pendingMsg = dbMessages.find((m) => m.state === "pending");
  const resendFrom = async (fromDbId: number, text: string) => {
    if (conv.convId == null || send.isPending) return;
    await api.jjChatTruncateFrom({
      scope: "portal",
      conversationId: conv.convId,
      messageId: fromDbId,
    });
    void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
    setTemp([{ role: "user", text }]);
    send.mutate({ text, skillIds: currentSkillIds() });
  };
  const regenerateFor = (assistantDbId: number) => {
    const idx = dbMessages.findIndex((m) => m.id === assistantDbId);
    const prevUser = [...dbMessages.slice(0, idx)].reverse().find((m) => m.role === "user");
    if (prevUser) void resendFrom(prevUser.id, prevUser.text);
  };
  const editResend = async (userDbId: number, text: string) => {
    if (conv.convId == null) return;
    await api.jjChatTruncateFrom({
      scope: "portal",
      conversationId: conv.convId,
      messageId: userDbId,
    });
    void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
    setDraft(text);
    setChatNote("已把这条放回输入框，改完重发；它后面的对话已替换掉。");
    chatInputRef.current?.focus();
  };
  const stopWaiting = async () => {
    if (pendingMsg) {
      await api.jjChatCancelPending({ messageId: pendingMsg.id });
      void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
      setChatNote("已取消等待这条回复，可以重新发送。");
    } else {
      setChatNote("正在生成中，回复回来后会出现在记录里；可以先切到其他对话。");
    }
  };
  const selectedSkillCount = (skillSel ?? []).filter((id) =>
    (skillsQ.data?.skills ?? []).some((s) => s.enabled && s.id === id),
  ).length;
  if (!panelOpen) {
    /* 收起态：一行入口，不展开历史、不刷技能菜单长文。 */
    return (
      <section
        aria-label="九尾Agent对话区（已收起）"
        className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
      >
        <span className="text-sm font-semibold tracking-wide text-[var(--text)]">
          九尾Agent
        </span>
        <span className="order-3 w-full text-xs leading-5 text-[var(--dim)] sm:order-2 sm:w-auto sm:min-w-0 sm:flex-1">
          {hasPendingReply
            ? "有回复正在生成，点开看进度"
            : selectedSkillCount > 0
              ? `对话已收起 · 已选技能 ${selectedSkillCount} 条，点开继续聊`
              : "对话已收起，点开继续聊"}
        </span>
        <button
          type="button"
          aria-label="打开技能列表（@技能）"
          onClick={() => {
            setSkillListOpen(true);
            setPanelOpen(true);
          }}
          className="order-2 ml-auto shrink-0 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-xs text-[var(--text)] sm:order-3 sm:ml-0"
        >
          @技能
        </button>
        <button
          type="button"
          aria-label="打开对话"
          aria-expanded={false}
          onClick={() => setPanelOpen(true)}
          className="order-2 shrink-0 rounded-[var(--radius)] bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[#10222a] sm:order-3"
        >
          打开对话
        </button>
      </section>
    );
  }
  return (
    <section
      aria-label="九尾Agent对话区"
      className="relative flex min-h-[26rem] flex-1 flex-col overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] lg:min-h-0"
    >
      <ConversationDrawer
        scope="portal"
        open={conv.drawerOpen}
        currentId={conv.convId}
        onClose={() => conv.setDrawerOpen(false)}
        onSelect={conv.selectConv}
        onNew={conv.newBlank}
      />
      <ChatConvHeader
        title={conv.currentConv?.title ?? ""}
        hasSummary={chat.data?.hasSummary ?? false}
        searchEnabled={conv.searchEnabled}
        onToggleSearch={() => conv.setSearchEnabled(!conv.searchEnabled)}
        autoSkills={conv.autoSkills}
        onToggleAutoSkills={() => conv.setAutoSkills(!conv.autoSkills)}
        onHistory={() => conv.setDrawerOpen(true)}
        onNew={conv.newBlank}
        onOpenLazy={onOpenLazy ? () => onOpenLazy(draft.trim()) : undefined}
            onOpenLearn={onOpenLearn}
      />
      {chatNote ? (
        <p className="border-b border-[var(--border)] px-4 py-1.5 text-xs leading-5 text-[var(--dim)]">{chatNote}</p>
      ) : null}
      {upgradeDraft ? <ChatUpgradeCard draft={upgradeDraft} onDone={() => setUpgradeDraft("")} /> : null}
      <div className="relative flex justify-center px-4 pt-4">
        <span className="rounded-full border border-[var(--border)] bg-[var(--bg)] px-5 py-1.5 text-sm font-semibold tracking-wide text-[var(--text)]">
          九尾Agent
        </span>
        <button
          type="button"
          aria-label="收起对话面板"
          aria-expanded={true}
          onClick={() => setPanelOpen(false)}
          className="absolute right-3 top-3 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3 py-1 text-xs text-[var(--dim)]"
        >
          收起 ▾
        </button>
      </div>
      <div
        ref={scrollRef}
        className="mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-[var(--border)] px-4 py-3"
      >
        {chat.isPending ? (
          <p className="text-sm text-[var(--dim)]">加载中…</p>
        ) : messages.length === 0 ? (
          <p className="text-sm leading-6 text-[var(--dim)]">
            可以问我分镜、提示词、画面构思——想到什么就直接说。
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((m) => (
              <div key={m.id} className="[content-visibility:auto] [contain-intrinsic-size:auto_120px]">
                <ChatMessageView role={m.role} text={m.text}>
                  <JjChatAttView atts={m.atts} />
                </ChatMessageView>
                {m.dbId != null && m.state !== "pending" ? (
                  <ChatMsgActions
                    role={m.role}
                    text={m.text}
                    failed={m.state === "failed"}
                    onRegenerate={m.role === "assistant" ? () => regenerateFor(m.dbId!) : undefined}
                    onRetry={m.role === "assistant" ? () => regenerateFor(m.dbId!) : undefined}
                    onEditResend={m.role === "user" ? () => void editResend(m.dbId!, m.text) : undefined}
                  />
                ) : null}
              </div>
            ))}
            {send.isPending || pendingMsg ? (
              <p className="flex items-center gap-2 text-xs text-[var(--dim)]">
                九尾Agent 正在回复…
                <button type="button" aria-label="停止等待回复" onClick={() => void stopWaiting()}
                  className="rounded-full border border-[var(--border)] px-2 py-0.5 text-[var(--text)]">
                  停止等待
                </button>
              </p>
            ) : null}
          </div>
        )}
      </div>
      <ChatResizeHandle
        edge="bottom"
        label="上下拖动调整消息显示框高度，双击恢复默认"
        onStretch={(d) => stretchInput(-d)}
        onReset={() => applyInputH(null)}
      />
      {chatError ? (
        <p className="border-t border-[var(--border)] px-4 py-2 text-xs leading-5 text-[var(--text)]">
          {chatError}
        </p>
      ) : null}
      {/* 快捷功能芯片（2026-12-31）：七个常用功能点选填指令，
          替代回复编号选技能；点选不自动发送。 */}
      <div className="border-t border-[var(--border)] px-4 py-2">
        <QuickActionChips pickedId={quickPicked} onPick={pickQuick} />
      </div>
      {/* 首页布局调整（2026-11-24 使用者标注图）：技能区收紧
          （紧凑版＋上下留白减半），腾出的高度归消息区与输入框。
          2026-12-31 起默认收起，只留一行「@技能」入口。 */}
      <div className="border-t border-[var(--border)] px-4 py-1">
        <SkillPicker
          skills={skillsQ.data?.skills}
          loading={skillsQ.isPending}
          selected={skillSel}
          onChange={setSkillSel}
          open={skillListOpen}
          onOpenChange={setSkillListOpen}
          compact
        />
      </div>
      {showOptimizer ? (
        <div className="fixed inset-0 z-[90] overflow-y-auto bg-black/60 p-3" role="dialog" aria-label="提示词优化器">
          <div className="mx-auto max-w-2xl">
            <Suspense fallback={<p className="text-sm text-[var(--dim)]">优化器加载中…</p>}>
              <PromptOptimizerPanel initialText={draft} initialCategory="通用写作"
                onUse={(t) => { setDraft(t); setShowOptimizer(false); }}
                onClose={() => setShowOptimizer(false)} />
            </Suspense>
          </div>
        </div>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <ChatResizeHandle
          edge="top"
          label="上下拖动调整输入框高度，双击恢复默认"
          onStretch={stretchInput}
          onReset={() => applyInputH(null)}
        />
        <div className="relative">
          {mention.menu}
          <textarea
            {...FIELDS.jjChatSend.text}
            ref={chatInputRef}
            aria-label="给九尾Agent的消息"
            value={draft}
            rows={5}
            onChange={(e) => {
              setDraft(e.target.value);
              mention.sync(e.target);
            }}
            onSelect={(e) => mention.sync(e.currentTarget)}
            onKeyDown={(e) => {
              if (mention.onKeyDown(e)) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder="和九尾Agent说话…（输入 @ 加相关的字，可调用技能）"
            style={inputH != null ? { height: inputH } : undefined}
            className="block w-full resize-none border-t border-[var(--border)] bg-transparent px-4 py-3 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
          />
        </div>
        {/* 首页布局调整（2026-11-24 使用者标注图）：原先选了外部模型时
            输入框下方有一整段接口说明文字，按使用者要求首页不再显示，
            腾出的高度归输入框与消息区；接口没填好时发送仍会如实回复
            缺什么，设置入口在下方「外部模型」卡里。画布对话面板里的
            同款说明未动。 */}
        <div className="flex items-center justify-between gap-2 px-3 pb-3">
          <select
            aria-label="选择对话模型：画布 Muse、自己的 Muse，或你在外部模型设置里勾选的第三方模型"
            value={chatModel}
            onChange={(e) => setChatModel(e.target.value)}
            className="min-w-0 max-w-[55%] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)] outline-none"
          >
            <option value="canvas">Muse（画布 Muse）</option>
            <option value="own">Muse（自己的 Muse）</option>
            {extChoices.chat.options.length > 0 ? (
              extChoices.chat.options.map((name) => (
                <option key={name} value={extChatOptionValue(name)}>
                  {name}
                </option>
              ))
            ) : (
              <option value="external">{extOptionLabel("")}</option>
            )}
          </select>
          <span className="flex items-center gap-2">
            <button type="button" aria-label="优化提示词" onClick={() => setShowOptimizer(true)}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]">
              优化提示词
            </button>
            <button
              type="submit"
              aria-label="发送消息"
              disabled={send.isPending || draft.trim() === ""}
              className="rounded-[var(--radius)] bg-[var(--accent)] px-5 py-2 text-sm font-semibold disabled:opacity-40"
            >
              发送
            </button>
          </span>
        </div>
      </form>
    </section>
  );
}

function PortalHome({
  onEnter,
}: {
  onEnter: (view: "canvas" | "skills" | "data" | "api" | "lazy" | "learn" | "style" | "prompt" | "kit" | "vbreak" | "dispatch") => void;
}) {
  /* 分工模式开关状态（主入口附近明示）：只查开关不拉日志。 */
  const dispatchStatus = useQuery({
    queryKey: ["jj-dispatch-status", "home"],
    queryFn: () => api.jjDispatchStatus({ logLimit: 0 }),
  });
  const cards = [
    {
      view: "canvas" as const,
      title: "九尾画布",
      sub: "无限画布加3D导演台",
      label: "进入九尾画布：无限画布加3D导演台",
    },
    {
      view: "skills" as const,
      title: "九尾空间",
      sub: "九尾Agent 的指令库，只在本空间内用",
      label: "进入九尾空间：九尾Agent 的指令库，只在本空间内用",
    },
    {
      view: "data" as const,
      title: "九尾数据",
      sub: "制作数据与历史记录",
      label: "进入九尾数据：制作数据与历史记录",
    },
    {
      view: "learn" as const,
      title: "学习中心 · 代码升级",
      sub: "按流水线阶段学开源沉淀技能；空间内发起改代码",
      label: "进入学习中心与代码升级：学开源沉淀技能，空间内发起改代码",
    },
    {
      view: "style" as const,
      title: "画风实验室",
      sub: "世界观·视觉世界+资产选型：画风卡库、A/B、锚点校验",
      label: "进入画风实验室：画风选型与一致性定版",
    },
    {
      view: "kit" as const,
      title: "制作升级包",
      sub: "资产/分镜/成片阶段：设定图、定妆A/B、场景四视角、后期体检",
      label: "进入制作升级包：设定图模板、定妆选型、场景一致性、后期与流程",
    },
    {
      view: "prompt" as const,
      title: "提示词优化器 · 提示词库",
      sub: "一句话扩写成专业提示词，分类预设、A/B对比、收藏复用",
      label: "进入提示词优化器：扩写提示词与提示词库",
    },
    {
      view: "api" as const,
      title: "外部模型",
      sub: "OpenAI 兼容接口：对话、生图、生视频、配音都能用",
      label: "进入外部模型设置：填 OpenAI 兼容接口的地址、Key 和模型名",
    },
  ];
  return (
    <div className="flex min-h-dvh flex-col bg-[var(--bg)] text-[var(--text)] lg:h-dvh lg:overflow-hidden">
      <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col px-4 pb-8 pt-10 pt-safe sm:px-6">
        <header className="pb-6 pt-8 text-center">
          <h1
            className="text-4xl font-black leading-[1.25] tracking-wide text-[var(--accent)] sm:text-5xl md:text-6xl"
            style={{ textShadow: "0 0 26px rgba(94, 169, 184, 0.45)" }}
          >
            九尾
          </h1>
          <p className="mt-3 text-sm text-[var(--dim)]">作者：九尾</p>
        </header>
        <button
          type="button"
          aria-label="进入懒人模式一键漫剧"
          onClick={() => onEnter("lazy")}
          className="mb-4 w-full rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-5 py-5 text-left transition-colors hover:border-[var(--accent)]"
        >
          <span className="block text-xl font-black text-[var(--accent)] sm:text-2xl">
            懒人模式 · 一键漫剧
          </span>
          <span className="mt-1 block text-sm leading-6 text-[var(--dim)]">
            AI 会主动问你：点进去选「AI 主动提问引导」，一步步问你定世界观、主角、档位；
            不想被问就一句话开剧。量产档直达，精品档走世界观→小说→预演门。只留出图审核和发布确认两个关，优先免费通道。
          </span>
        </button>
        <button
          type="button"
          aria-label="进入视频链接拆解模仿：粘贴视频链接一对一拆写改写"
          onClick={() => onEnter("vbreak")}
          className="mb-4 w-full rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-5 py-4 text-left transition-colors hover:border-[var(--accent)]"
        >
          <span className="block text-lg font-black text-[var(--accent)] sm:text-xl">
            视频链接拆解模仿 · 丢链接一对一拆写
          </span>
          <span className="mt-1 block text-sm leading-6 text-[var(--dim)]">
            抖音/B站/快手链接或整段分享文案丢进来，九尾自己解析拆结构、逐段模仿改写成原创，
            一键落画布或存懒人草稿。拿不到的如实标证据等级，不编造；默认 3D 国漫，不生成封面。
          </span>
        </button>
        <button
          type="button"
          aria-label="进入分工模式：长文拆解、批量改写、质检、摘要派给现有免费通道"
          onClick={() => onEnter("dispatch")}
          className="mb-4 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 py-4 text-left transition-colors hover:border-[var(--accent)]"
        >
          <span className="block text-lg font-black text-[var(--accent)] sm:text-xl">
            分工模式 · 免费通道打下手
            {dispatchStatus.data
              ? dispatchStatus.data.enabled
                ? "（已开启）"
                : "（已关闭）"
              : ""}
          </span>
          <span className="mt-1 block text-sm leading-6 text-[var(--dim)]">
            主流程不换主脑：长文拆解、批量改写、质检、摘要自动派给现有免费通道，失败自动换家，付费不自动走；结果带标注回来，派发记录可核对。
          </span>
        </button>
        <nav aria-label="精品流水线阶段" className="mb-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm">
          {["世界观", "小说", "剧本", "资产", "分镜", "预演", "成片"].map((stage, i) => (
            <span key={stage} className="flex items-center gap-2">
              <button type="button" aria-label={`精品流水线${stage}阶段，去懒人模式`}
                className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 font-semibold hover:border-[var(--accent)]"
                onClick={() => onEnter("lazy")}>
                {stage}
              </button>
              {i < 6 ? <span aria-hidden="true" className="text-[var(--dim)]">→</span> : null}
            </span>
          ))}
          <span className="w-full text-center text-xs text-[var(--dim)]">
            电影级精品流水线 · 默认量产档照常一句话开工，精品档可选：AI 主动提问定决策，冻结门/预演门一步步确认
          </span>
        </nav>
        <PortalChat
          onOpenLearn={() => onEnter("learn")}
          onOpenLazy={(story) => {
            writeChatPref("jiuwei.lazyStoryDraft", story);
            onEnter("lazy");
          }}
        />
        <nav
          aria-label="功能入口"
          className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4"
        >
          {cards.map((c) => (
            <button
              key={c.view}
              type="button"
              aria-label={c.label}
              onClick={() => onEnter(c.view)}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-5 text-center transition-colors hover:border-[var(--accent)]"
            >
              <span className="block text-lg font-semibold text-[var(--text)]">
                {c.title}
              </span>
              <span className="mt-1 block whitespace-normal break-words text-sm leading-5 text-[var(--dim)]">
                {c.sub}
              </span>
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}

/* ------------------------------ 九尾空间 ------------------------------ */

type SkillItem = ApiResponse<typeof api, "jjListSkills">["skills"][number];

/* skill .md 导入（2026-11-24）：正文上限与 jjCreateSkill /
   jjUpdateSkill 的 content 上限一致，超限在界面上明确拦住，
   不静默截断。 */
const SKILL_MD_CONTENT_LIMIT = 100000;

function stripSkillScalar(v: string): string {
  let s = v.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseSkillMarkdown(
  raw: string,
  fileName: string,
): {
  name: string;
  nameSource: "frontmatter" | "heading" | "filename" | "";
  category: string;
  description: string;
  content: string;
} {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const fm = new Map<string, string>();
  let body = text;
  if ((lines[0] ?? "").trim() === "---") {
    let close = -1;
    for (let i = 1; i < lines.length; i++) {
      const t = (lines[i] ?? "").trim();
      if (t === "---" || t === "...") {
        close = i;
        break;
      }
    }
    if (close > 0) {
      for (const line of lines.slice(1, close)) {
        const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (m && m[1] && m[2] !== undefined) {
          fm.set(m[1].toLowerCase(), stripSkillScalar(m[2]));
        }
      }
      body = lines.slice(close + 1).join("\n");
    }
  }
  let name = fm.get("name") ?? "";
  let nameSource: "frontmatter" | "heading" | "filename" | "" = name
    ? "frontmatter"
    : "";
  if (!name) {
    for (const line of body.split("\n")) {
      const m = /^#\s+(.+)$/.exec(line.trim());
      if (m && m[1]) {
        name = m[1].trim();
        nameSource = "heading";
        break;
      }
    }
  }
  if (!name) {
    const base = fileName.replace(/\.(md|markdown|txt)$/i, "").trim();
    if (base) {
      name = base;
      nameSource = "filename";
    }
  }
  let description = fm.get("description") ?? "";
  if (!description) {
    for (const line of body.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || t.startsWith("```") || t === "---") {
        continue;
      }
      description = t
        .replace(/^[-*+]\s+/, "")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .trim();
      break;
    }
  }
  return {
    name,
    nameSource,
    category: fm.get("category") ?? "",
    description,
    content: text,
  };
}

function SkillsPage({ onBack }: { onBack: () => void }) {
  const queryClient = useQueryClient();
  /* 管理页要查看/编辑/启停，正文必须齐全，所以单独拉全文版；缓存键
     与首页的轻量版分开，增删改后的 ["jj-skills"] 前缀失效两边都刷。 */
  const skills = useQuery({
    queryKey: ["jj-skills", "full"],
    queryFn: () => api.jjListSkills({ includeContent: true }),
    /* 技能全文约 50 万字：离开管理页 60 秒后释放缓存。 */
    gcTime: 60_000,
  });
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const skillFileRef = useRef<HTMLInputElement | null>(null);
  const [importedFileName, setImportedFileName] = useState("");
  const [importNote, setImportNote] = useState("");
  const [importError, setImportError] = useState("");

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setCategory("");
    setDescription("");
    setContent("");
    setFormError("");
    setImportedFileName("");
    setImportNote("");
    setImportError("");
  };
  const openEdit = (s: SkillItem) => {
    setEditingId(s.id);
    setName(s.name);
    setCategory(s.category);
    setDescription(s.description);
    setContent(s.content);
    setFormError("");
    setImportedFileName("");
    setImportNote("");
    setImportError("");
    setFormOpen(true);
  };
  const handleSkillFile = async (file: File | null) => {
    if (!file) return;
    setFormError("");
    setImportNote("");
    setImportError("");
    if (!/\.(md|markdown|txt)$/i.test(file.name)) {
      setImportedFileName(file.name);
      setImportError(
        `「${file.name}」不是 .md 文件，请选 skill 的 .md 文件再试。`,
      );
      return;
    }
    let raw = "";
    try {
      raw = await file.text();
    } catch {
      setImportedFileName(file.name);
      setImportError("这个文件没读出来，请重新选一次。");
      return;
    }
    if (!raw.trim()) {
      setImportedFileName(file.name);
      setImportError(`「${file.name}」是空文件，没有内容可导入。`);
      return;
    }
    if (raw.length > SKILL_MD_CONTENT_LIMIT) {
      setImportedFileName(file.name);
      setImportError(
        `「${file.name}」有 ${raw.length} 字，超过正文上限 ${SKILL_MD_CONTENT_LIMIT} 字，存不下全文。这次没有导入，避免存进去的是残缺内容——先把文件拆小或删减后再上传。`,
      );
      return;
    }
    const parsed = parseSkillMarkdown(raw, file.name);
    setContent(parsed.content);
    const filled: string[] = ["正文"];
    if (parsed.name && (editingId == null || parsed.nameSource !== "filename")) {
      setName(parsed.name.slice(0, 80));
      filled.push("名称");
    }
    if (parsed.description) {
      setDescription(parsed.description.slice(0, 300));
      filled.push("简介");
    }
    if (parsed.category) {
      setCategory(parsed.category.slice(0, 30));
      filled.push("分类");
    }
    setImportedFileName(file.name);
    setImportNote(
      `已导入「${file.name}」，${filled.join("、")}都填好了，检查一下再点保存。`,
    );
    setFormOpen(true);
  };
  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        name: name.trim(),
        category: category.trim(),
        description: description.trim(),
        content,
      };
      return editingId != null
        ? await api.jjUpdateSkill({ id: editingId, ...payload })
        : await api.jjCreateSkill(payload);
    },
    onSuccess: () => {
      resetForm();
      setFormOpen(false);
      setNotice(
        editingId != null
          ? "已保存修改。"
          : "技能已存入并默认启用；对话默认不带技能，在「本轮技能」里勾上它才会生效。",
      );
      void queryClient.invalidateQueries({ queryKey: ["jj-skills"] });
    },
    onError: (e) =>
      setFormError(
        `保存失败：${e instanceof Error ? e.message : String(e)}。内容还在表单里，再点一次试试。`,
      ),
  });
  const toggleEnabled = useMutation({
    mutationFn: (s: SkillItem) =>
      api.jjUpdateSkill({
        id: s.id,
        name: s.name,
        category: s.category,
        description: s.description,
        content: s.content,
        enabled: !s.enabled,
      }),
    onSuccess: (_r, s) => {
      setNotice(
        s.enabled
          ? `「${s.name}」已停用，九尾Agent 不再用它。`
          : `「${s.name}」已启用，对话时在「本轮技能」里勾上它才会生效。`,
      );
      void queryClient.invalidateQueries({ queryKey: ["jj-skills"] });
    },
    onError: (e) =>
      setNotice(
        `切换失败：${e instanceof Error ? e.message : String(e)}。请再点一次试试。`,
      ),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.jjDeleteSkill({ id }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      setNotice("已删除。");
      void queryClient.invalidateQueries({ queryKey: ["jj-skills"] });
    },
    onError: (e) =>
      setNotice(
        `删除失败：${e instanceof Error ? e.message : String(e)}。请再点一次试试。`,
      ),
  });
  const submitForm = () => {
    if (!name.trim()) {
      setFormError("先给技能起个名字。");
      return;
    }
    setFormError("");
    save.mutate();
  };
  const inputCls =
    "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]";
  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <input
        ref={skillFileRef}
        type="file"
        accept=".md,.markdown,.txt,text/markdown,text/plain"
        aria-label="上传 skill 的 .md 文件"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          void handleSkillFile(f);
          e.target.value = "";
        }}
      />
      <div className="mx-auto w-full max-w-4xl px-4 pb-10 pt-6 pt-safe sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold">九尾空间</h1>
            <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
              这里是九尾Agent 的指令库，只在本空间内部用：启用的技能会列进对话的
              「本轮技能」，勾上哪条才成为那一轮的指令，默认都不勾；出了这个空间
              不算数，也不会装到别处。停用的只存不用。
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-label="新增技能"
              onClick={() => {
                resetForm();
                setFormOpen((v) => !v);
              }}
              className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold"
            >
              新增技能
            </button>
            <button
              type="button"
              aria-label="上传 skill 的 .md 文件导入技能"
              onClick={() => {
                resetForm();
                setFormOpen(true);
                skillFileRef.current?.click();
              }}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]"
            >
              上传 .md 文件
            </button>
            <button
              type="button"
              aria-label="返回首页"
              onClick={onBack}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]"
            >
              返回首页
            </button>
          </div>
        </header>
        {notice ? (
          <p className="mt-3 text-sm text-[var(--dim)]" role="status">
            {notice}
          </p>
        ) : null}
        {formOpen ? (
          <form
            className="mt-4 flex flex-col gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
            onSubmit={(e) => {
              e.preventDefault();
              submitForm();
            }}
          >
            <p className="text-sm font-semibold">
              {editingId != null ? "编辑技能" : "新增技能"}
            </p>
            <div className="rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--bg)] px-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label="选择 skill 的 .md 文件"
                  onClick={() => skillFileRef.current?.click()}
                  className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium text-[var(--text)]"
                >
                  上传 .md 文件
                </button>
                <span className="text-xs leading-5 text-[var(--dim)]">
                  {importedFileName
                    ? `已选文件：${importedFileName}`
                    : "有现成的 skill 文件就点这里选，不用复制粘贴"}
                </span>
              </div>
              <p className="mt-1.5 text-xs leading-5 text-[var(--dim)]">
                文件全文会填进下面的正文框；文件开头写了名称、简介的话，会顺手填好对应的框。检查无误后点「保存」才算存入。
              </p>
              {importNote ? (
                <p role="status" className="mt-1.5 text-xs leading-5 text-[var(--text)]">
                  {importNote}
                </p>
              ) : null}
              {importError ? (
                <p role="alert" className="mt-1.5 text-xs leading-5 font-medium text-[var(--text)]">
                  {importError}
                </p>
              ) : null}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
                名称（必填）
                <input
                  {...FIELDS.jjCreateSkill.name}
                  aria-label="技能名称"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如：写实视频提示词模板"
                  className={inputCls}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
                分类
                <input
                  {...FIELDS.jjCreateSkill.category}
                  aria-label="技能分类"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  placeholder="如：分镜 / 提示词 / 配音"
                  className={inputCls}
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
              简介
              <input
                {...FIELDS.jjCreateSkill.description}
                aria-label="技能简介"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="一句话说清这个技能干什么"
                className={inputCls}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
              正文（九尾Agent 要遵循的指令全文：提示词 / 流程 / 模板）
              <textarea
                {...FIELDS.jjCreateSkill.content}
                aria-label="技能正文"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                rows={8}
                placeholder="把技能的完整内容粘贴或写在这里，或用上方按钮上传 .md 文件"
                className={`${inputCls} resize-y leading-6`}
              />
            </label>
            {formError ? (
              <p className="text-xs leading-5 text-[var(--text)]">{formError}</p>
            ) : null}
            <div className="flex gap-2">
              <button
                type="submit"
                aria-label="保存技能"
                disabled={save.isPending}
                className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold disabled:opacity-40"
              >
                {save.isPending ? "保存中…" : "保存"}
              </button>
              <button
                type="button"
                aria-label="取消编辑"
                onClick={() => {
                  resetForm();
                  setFormOpen(false);
                }}
                className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm text-[var(--text)]"
              >
                取消
              </button>
            </div>
          </form>
        ) : null}
        <div className="mt-5 flex flex-col gap-3">
          {skills.isPending ? (
            <p className="text-sm text-[var(--dim)]">加载中…</p>
          ) : skills.isError ? (
            <p className="text-sm text-[var(--dim)]">
              加载失败。
              <button
                type="button"
                aria-label="重新加载技能列表"
                onClick={() => void skills.refetch()}
                className="ml-2 underline"
              >
                重试
              </button>
            </p>
          ) : (skills.data?.skills.length ?? 0) === 0 ? (
            <p className="rounded-[var(--radius)] border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm leading-6 text-[var(--dim)]">
              指令库还是空的。点上方「新增技能」手写，或点「上传 .md
              文件」选一个现成的 skill 文件导入，存进来并启用；对话时在
              「本轮技能」里勾上哪条，九尾Agent 就按哪条来。
            </p>
          ) : (
            skills.data?.skills.map((s) => (
              <article
                key={s.id}
                className={`rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 ${s.enabled ? "" : "opacity-60"}`}
              >
                <div className="flex flex-wrap items-baseline gap-2">
                  <h2 className="text-base font-semibold">{s.name}</h2>
                  {s.category ? (
                    <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
                      {s.category}
                    </span>
                  ) : null}
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      s.enabled
                        ? "bg-[var(--accent)] text-[#10222a]"
                        : "border border-[var(--border)] text-[var(--dim)]"
                    }`}
                  >
                    {s.enabled ? "已启用 · 对话生效" : "已停用"}
                  </span>
                  <span className="text-xs text-[var(--dim)]">
                    更新于 {fmtDateTime(s.updatedAt)}
                  </span>
                </div>
                {s.description ? (
                  <p className="mt-1.5 text-sm leading-6 text-[var(--dim)]">
                    {s.description}
                  </p>
                ) : null}
                {expandedId === s.id ? (
                  <pre className="mt-3 max-h-80 overflow-y-auto whitespace-pre-wrap rounded-[var(--radius)] bg-[var(--bg)] p-3 text-sm leading-6 text-[var(--text)]">
                    {s.content || "（正文为空）"}
                  </pre>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-label={
                      s.enabled
                        ? `停用技能 ${s.name}：九尾Agent 不再使用它`
                        : `启用技能 ${s.name}：九尾Agent 对话时使用它`
                    }
                    disabled={toggleEnabled.isPending}
                    onClick={() => toggleEnabled.mutate(s)}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text)] disabled:opacity-40"
                  >
                    {s.enabled ? "停用" : "启用"}
                  </button>
                  <button
                    type="button"
                    aria-label={
                      expandedId === s.id
                        ? `收起技能 ${s.name} 的正文`
                        : `查看技能 ${s.name} 的正文`
                    }
                    onClick={() =>
                      setExpandedId((v) => (v === s.id ? null : s.id))
                    }
                    className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                  >
                    {expandedId === s.id ? "收起正文" : "查看正文"}
                  </button>
                  <button
                    type="button"
                    aria-label={`编辑技能 ${s.name}`}
                    onClick={() => openEdit(s)}
                    className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                  >
                    编辑
                  </button>
                  {confirmDeleteId === s.id ? (
                    <>
                      <button
                        type="button"
                        aria-label={`确认删除技能 ${s.name}`}
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(s.id)}
                        className="rounded-[var(--radius)] bg-red-500/85 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        aria-label="取消删除"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)]"
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`删除技能 ${s.name}`}
                      onClick={() => setConfirmDeleteId(s.id)}
                      className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--dim)]"
                    >
                      删除
                    </button>
                  )}
                </div>
              </article>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 九尾数据 ------------------------------ */

const NODE_STATUS_LABEL: Record<string, string> = {
  idle: "待生成",
  generating: "生成中",
  done: "已完成",
  error: "失败",
};

/* ---------------------------- 外部模型设置 ---------------------------- */

type ExtChannelInfo =
  ApiResponse<typeof api, "jjGetApiSettings">["channels"][number];

const EXT_CHANNEL_META: Record<
  ExtChannelInfo["channel"],
  { title: string; desc: string; modelPlaceholder: string }
> = {
  chat: {
    title: "对话",
    desc: "九尾Agent 与画布对话的模型下拉里点你勾选的某个模型名时走这条：POST {接口地址}/chat/completions，技能（勾选 / @ 调用）照常注入。勾选清单里的每个模型都是下拉里的一个选项，随时切换。",
    modelPlaceholder: "例如 gpt-5，或服务商控制台里的模型 ID",
  },
  image: {
    title: "生图",
    desc: "画布图片节点的模型选你勾选的某个模型名时走这条：没连参考图走 POST /images/generations；连了参考图走 POST /images/edits，参考图以像素传入。个别模型不收这两个端点（如 tt-image 系列），生成时会自动改走 POST /media/generate 异步通道出图，参考图同样以像素传入。勾选清单里的每个模型都是节点下拉里的一个选项，随时切换。",
    modelPlaceholder: "例如 gpt-image-1，或服务商的生图模型 ID",
  },
  video: {
    title: "生视频",
    desc: "画布视频节点的模型选你勾选的某个模型名时走这条。按供应商地址自动分流：硅基流动（https://api.siliconflow.cn/v1）走它官方的异步接口 POST /video/submit 提交、POST /video/status 轮询（5–15 秒、768p）；AMD 创意工场（https://creative.oneclickamd.ai，MiniMax-H3）走 POST /v2/video_generation 提交、GET /v2/query/video_generation/{任务号} 轮询（4–15 秒，画幅跟节点走，扣积分：5 秒约 6 分）；智谱走 /videos/generations。连着的图片参考以像素传入当首帧 / 尾帧。其他地址走 lk888 这类网关的 /media/generate 异步媒体通道，参数按模型自己的参数表拼。视频参考需要公网直链、传不了像素；提交失败的原因会如实写在节点上。勾选清单里的每个模型都是节点下拉里的一个选项，随时切换。",
    modelPlaceholder: "例如 minimax-h3，或服务商的视频模型 ID",
  },
  voice: {
    title: "配音",
    desc: "画布音频节点点生成时走这条：把节点里写的文本念出来，落成可播放、可下载的音频。lk888 的语音模型（doubao-tts-2.0、gem-3.8-tts、speech-2.8）走 /media/generate 异步通道，参数按模型自己的参数表拼（音色用节点里填的 voice_id，没填时必填的模型自动取音色列表里的第一个、可选的走模型默认音色）；普通 OpenAI 兼容接口走 POST /audio/speech。勾选清单里的每个模型都是节点下拉里的一个选项，随时切换。",
    modelPlaceholder: "例如 doubao-tts-2.0，或服务商的语音模型 ID",
  },
};

/* 搜索通道（2026-12-31 使用者要求「接成九尾搜索通道，真调用」）：
   第五条通道，真调用 Keenable 搜索服务，与四条 OpenAI 兼容通道
   分开存。Key 由使用者本人在这里粘贴，存服务端、只回显末 4 位；
   没填 Key 时搜索走免 Key 公共端点（限速档），界面明示。 */
function SearchChannelForm() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ["jj-search-settings"],
    queryFn: () => api.jjGetSearchSettings({}),
  });
  const info = settings.data;
  const [baseUrl, setBaseUrl] = useState("https://api.keenable.ai");
  useEffect(() => {
    if (info?.baseUrl) setBaseUrl(info.baseUrl);
  }, [info?.baseUrl]);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const [savedNote, setSavedNote] = useState("");
  const [testNote, setTestNote] = useState("");
  const save = useMutation({
    mutationFn: async (clearKey: boolean) =>
      await api.jjSaveSearchSettings({
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        clearKey,
      }),
    onSuccess: (_res, clearKey) => {
      setApiKey("");
      setError("");
      setSavedNote(
        clearKey
          ? "已保存，Key 已清除，搜索回到免 Key 限速档。"
          : "已保存。",
      );
      void queryClient.invalidateQueries({
        queryKey: ["jj-search-settings"],
      });
    },
    onError: (e) => {
      setSavedNote("");
      setError(e instanceof Error ? e.message : String(e));
    },
  });
  const test = useMutation({
    mutationFn: () => api.jjTestSearchConnection({}),
    onSuccess: (res) => setTestNote(res.message),
    onError: (e) =>
      setTestNote(
        `测试没跑通：${e instanceof Error ? e.message : String(e)}`,
      ),
  });
  return (
    <section
      aria-label="搜索通道设置（Keenable）"
      className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">搜索（Keenable）</h2>
        {info ? (
          info.hasKey ? (
            <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
              已填 Key（末 4 位 {info.keyTail}）· 走每月免费额度
            </span>
          ) : (
            <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
              免 Key 限速档（还没填 Key）
            </span>
          )
        ) : null}
      </div>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        第五条通道，真调用 Keenable 联网搜索：画布里新建「搜索」节点填查询词就能搜（也能切「抓正文」填网址抓
        Markdown），结果连到文本/脚本节点作参考；对话里让九尾查资料，它也会先真搜再带来源链接回答。没填
        Key 时走免 Key 公共端点（按 IP 限速）；在 Keenable
        控制台复制你的 Key 粘进来保存，就走每月免费 10
        万次额度。Key 只存服务端、只回显末 4 位，别把 Key 发在聊天里。
      </p>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        兜底：Parallel 免Key兜底排在 Keenable 后面，Keenable
        失败/限速时才自动切（免Key匿名档，不用填 Key、这里也不显示
        Key）；走了兜底结果里会明示「Keenable 失败，已切 Parallel
        免Key兜底」。只查公开资料，私密内容别走搜索通道。点「测试连接」会把
        Keenable 与 Parallel 兜底各真测一次、分别报告。
      </p>
      {settings.isPending ? (
        <p className="mt-3 text-sm text-[var(--dim)]">加载中…</p>
      ) : settings.isError || !info ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          搜索通道设置没加载出来。
          <button
            type="button"
            aria-label="重新加载搜索通道设置"
            onClick={() => void settings.refetch()}
            className="ml-2 underline"
          >
            重试
          </button>
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-[var(--dim)]">接口地址</span>
            <input
              aria-label="搜索通道接口地址"
              {...FIELDS.jjSaveSearchSettings.baseUrl}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.keenable.ai"
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--text)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-[var(--dim)]">
              API Key
              {info.hasKey
                ? `（已保存，末 4 位 ${info.keyTail}；留空不改）`
                : "（还没填，当前免 Key 限速档）"}
            </span>
            <input
              aria-label="搜索通道 API Key（Keenable）"
              type="password"
              autoComplete="off"
              {...FIELDS.jjSaveSearchSettings.apiKey}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="在 Keenable 控制台复制 Key 粘到这里"
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--text)]"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="保存搜索通道设置"
              disabled={save.isPending}
              onClick={() => save.mutate(false)}
              className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--accent-text)] disabled:opacity-40"
            >
              {save.isPending ? "保存中…" : "保存"}
            </button>
            <button
              type="button"
              aria-label="测试搜索通道连接（真实发一次小查询）"
              disabled={test.isPending}
              onClick={() => test.mutate()}
              className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm text-[var(--text)] disabled:opacity-40"
            >
              {test.isPending ? "测试中…" : "测试连接"}
            </button>
            {info.hasKey ? (
              <button
                type="button"
                aria-label="清除搜索通道已保存的 Key"
                disabled={save.isPending}
                onClick={() => save.mutate(true)}
                className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm text-[var(--dim)] disabled:opacity-40"
              >
                清除 Key
              </button>
            ) : null}
          </div>
          {error ? (
            <p role="alert" className="text-sm leading-6 text-[var(--text)]">
              保存失败：{error}
            </p>
          ) : null}
          {savedNote ? (
            <p role="status" className="text-sm leading-6 text-[var(--dim)]">
              {savedNote}
            </p>
          ) : null}
          {testNote ? (
            <p
              role="status"
              className="whitespace-pre-line text-sm leading-6 text-[var(--dim)]"
            >
              {testNote}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

function ExtChannelForm({ info }: { info: ExtChannelInfo }) {
  const queryClient = useQueryClient();
  const meta = EXT_CHANNEL_META[info.channel];
  const [baseUrl, setBaseUrl] = useState(info.baseUrl);
  /* 服务端地址变了（从别的通道复制过来）就同步进输入框，免得显示
     的还是旧地址、一点保存又把复制结果冲掉。 */
  useEffect(() => {
    setBaseUrl(info.baseUrl);
  }, [info.baseUrl]);
  const [model, setModel] = useState(info.model);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const [savedNote, setSavedNote] = useState("");
  const [testNote, setTestNote] = useState("");
  const [modelList, setModelList] = useState<string[] | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [modelsNote, setModelsNote] = useState("");
  /* 勾选清单（多选，2026-11-24 使用者要求）：勾中的模型逐个出现在
   * 外面的模型下拉里供随时切换。初始值 = 已存清单，并把单个模型名
   * 也算进来——它是清单上线前就在用的那个，自动勾上保证它继续
   * 出现在下拉里，不会因为这次改版突然消失。 */
  const [checkedModels, setCheckedModels] = useState<string[]>(() => {
    const init = [...info.models];
    const p = info.model.trim();
    if (p && !init.includes(p)) init.unshift(p);
    return init;
  });
  const toggleCheckedModel = (m: string, on: boolean) =>
    setCheckedModels((prev) =>
      on
        ? prev.includes(m)
          ? prev
          : [...prev, m]
        : prev.filter((x) => x !== m),
    );
  const configured = Boolean(
    info.baseUrl && (info.model || info.models.length > 0) && info.hasKey,
  );
  const save = useMutation({
    mutationFn: async (clearKey: boolean) =>
      await api.jjSaveApiSettings({
        channel: info.channel,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        models: checkedModels,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        clearKey,
      }),
    onSuccess: (_res, clearKey) => {
      setApiKey("");
      setError("");
      setSavedNote(
        clearKey ? "已保存，Key 已清除。" : "已保存。",
      );
      void queryClient.invalidateQueries({ queryKey: ["jj-api-settings"] });
    },
    onError: (e) => {
      setSavedNote("");
      setError(e instanceof Error ? e.message : String(e));
    },
  });
  const test = useMutation({
    mutationFn: () => api.jjTestApiConnection({ channel: info.channel }),
    onSuccess: (res) => setTestNote(res.note),
    onError: (e) =>
      setTestNote(
        `测试没跑通：${e instanceof Error ? e.message : String(e)}`,
      ),
  });
  const loadModels = useMutation({
    mutationFn: () => api.jjListApiModels({ channel: info.channel }),
    onSuccess: (res) => {
      setModelsNote(res.note);
      setModelList(res.ok ? res.models : null);
      setModelFilter("");
    },
    onError: (e) => {
      setModelList(null);
      setModelsNote(
        `模型没加载出来：${e instanceof Error ? e.message : String(e)}`,
      );
    },
  });
  /* 把本通道已保存的地址 + Key 复制到其他通道（2026-12-31）：勾选
     目标通道后点按钮，服务端直接复制，Key 不回传页面、不显示；
     目标通道原有的模型名与勾选清单保留。复制用的是已保存的值，
     改了地址 / Key 还没保存时先保存再复制。 */
  const [copyTargets, setCopyTargets] = useState<
    ExtChannelInfo["channel"][]
  >([]);
  const [copyNote, setCopyNote] = useState("");
  const copyChannel = useMutation({
    mutationFn: () =>
      api.jjCopyApiChannel({ from: info.channel, to: copyTargets }),
    onSuccess: (res) => {
      setCopyNote(
        `已把${meta.title}通道的地址和 Key 复制到：${res.copiedTo
          .map((c) => EXT_CHANNEL_META[c].title)
          .join("、")}。这几条通道原有的模型名和勾选清单没动；去对应通道点「加载模型」勾模型就能用。`,
      );
      setCopyTargets([]);
      void queryClient.invalidateQueries({ queryKey: ["jj-api-settings"] });
    },
    onError: (e) =>
      setCopyNote(
        `复制没成功：${e instanceof Error ? e.message : String(e)}`,
      ),
  });
  const filteredModels = modelList
    ? modelList.filter((m) =>
        m.toLowerCase().includes(modelFilter.trim().toLowerCase()),
      )
    : [];
  const inputCls =
    "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]";
  return (
    <section
      aria-label={`${meta.title}通道设置`}
      className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-[var(--text)]">
          {meta.title}
        </h2>
        <span
          className={`rounded-full border px-2.5 py-0.5 text-xs ${
            configured
              ? "border-[var(--accent)] text-[var(--text)]"
              : "border-[var(--border)] text-[var(--dim)]"
          }`}
        >
          {configured ? "已配置" : "未配置"}
        </span>
      </div>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">{meta.desc}</p>
      <div className="mt-3 flex flex-col gap-3">
        <label className="block">
          <span className="mb-1 block text-xs text-[var(--dim)]">
            接口地址（Base URL）
          </span>
          <input
            {...FIELDS.jjSaveApiSettings.baseUrl}
            aria-label={`${meta.title}通道接口地址`}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              // 地址变了，之前加载的模型列表是旧接口的，清掉免得选错。
              setModelList(null);
              setModelsNote("");
            }}
            placeholder="例如 https://api.lk888.ai/v1 或 https://api.openai.com/v1"
            className={inputCls}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-[var(--dim)]">API Key</span>
          <input
            {...FIELDS.jjSaveApiSettings.apiKey}
            type="password"
            autoComplete="off"
            aria-label={`${meta.title}通道 API Key`}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={
              info.hasKey
                ? `已保存一把 Key（末 4 位 ${info.keyHint}），留空 = 不改`
                : "粘贴这条通道用的 Key"
            }
            className={inputCls}
          />
        </label>
        <div>
          <label className="block">
            <span className="mb-1 block text-xs text-[var(--dim)]">模型名</span>
            <input
              {...FIELDS.jjSaveApiSettings.model}
              aria-label={`${meta.title}通道模型名`}
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={meta.modelPlaceholder}
              className={inputCls}
            />
          </label>
          {checkedModels.length > 0 ? (
            <div className="mt-2">
              <span className="text-xs text-[var(--dim)]">
                已勾选（保存后逐个出现在外面的模型下拉里，点一下就能切换）：
              </span>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {checkedModels.map((m) => (
                  <span
                    key={m}
                    className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--text)]"
                  >
                    <span className="break-all">{m}</span>
                    <button
                      type="button"
                      aria-label={`取消勾选模型 ${m}`}
                      onClick={() => toggleCheckedModel(m, false)}
                      className="shrink-0 px-0.5 text-[var(--dim)]"
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : (
            <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
              还没勾选任何模型：点下面「加载模型」拉回列表后勾几个常用的；或者直接在上面输入框填一个当默认。
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label={`加载${meta.title}通道的模型列表`}
              disabled={loadModels.isPending}
              onClick={() => loadModels.mutate()}
              className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
            >
              {loadModels.isPending ? "加载中…" : "加载模型"}
            </button>
            <span className="text-xs text-[var(--dim)]">
              地址和 Key 保存后点这里拉回模型列表：在列表里勾选几个常用的（可多选）再保存，勾中的会逐个出现在外面的模型下拉里，随时点一下就能切换；点模型名那一行是把它填进上面的输入框当单个默认（同时也会勾上）。列表里没有的也可以直接手填。
            </span>
          </div>
          {modelsNote ? (
            <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
              {modelsNote}
            </p>
          ) : null}
          {modelList ? (
            <div className="mt-2 overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)]">
              <div className="border-b border-[var(--border)] px-3 py-2">
                <input
                  aria-label={`筛选${meta.title}通道模型`}
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  placeholder={`筛选模型（共 ${modelList.length} 个）`}
                  className="w-full bg-transparent text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
                />
              </div>
              <ul className="max-h-56 overflow-y-auto py-1">
                {filteredModels.map((m) => {
                  const selected = m === model;
                  const checked = checkedModels.includes(m);
                  return (
                    <li key={m}>
                      <div
                        className={`flex w-full items-center gap-2 px-3 py-2 text-sm ${
                          selected ? "bg-[var(--surface)]" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          aria-label={`勾选模型 ${m} 到快捷切换清单`}
                          checked={checked}
                          onChange={(e) =>
                            toggleCheckedModel(m, e.target.checked)
                          }
                          className="size-4 shrink-0"
                        />
                        <button
                          type="button"
                          aria-label={`把模型 ${m} 填进模型名输入框`}
                          aria-pressed={selected}
                          onClick={() => {
                            setModel(m);
                            toggleCheckedModel(m, true);
                          }}
                          className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                            selected
                              ? "font-semibold text-[var(--text)]"
                              : "text-[var(--dim)]"
                          }`}
                        >
                          <span aria-hidden="true" className="w-4 shrink-0 text-center">
                            {selected ? "✓" : ""}
                          </span>
                          <span className="break-all">{m}</span>
                        </button>
                      </div>
                    </li>
                  );
                })}
                {filteredModels.length === 0 ? (
                  <li className="px-3 py-2 text-xs text-[var(--dim)]">
                    没有名字里带「{modelFilter}」的模型。
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
      {error ? (
        <p className="mt-2 text-xs leading-5 text-[var(--text)]">{error}</p>
      ) : null}
      {savedNote ? (
        <p className="mt-2 text-xs leading-5 text-[var(--dim)]">{savedNote}</p>
      ) : null}
      {testNote ? (
        <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
          测试结果：{testNote}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label={`保存${meta.title}通道设置`}
          disabled={save.isPending}
          onClick={() => save.mutate(false)}
          className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold disabled:opacity-40"
        >
          保存设置
        </button>
        <button
          type="button"
          aria-label={`测试${meta.title}通道连接`}
          disabled={test.isPending}
          onClick={() => test.mutate()}
          className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm text-[var(--text)] disabled:opacity-40"
        >
          {test.isPending ? "测试中…" : "测试连接"}
        </button>
        {info.hasKey ? (
          <button
            type="button"
            aria-label={`清除${meta.title}通道的 Key`}
            disabled={save.isPending}
            onClick={() => save.mutate(true)}
            className="rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm text-[var(--dim)] disabled:opacity-40"
          >
            清除 Key
          </button>
        ) : null}
        <span className="text-xs text-[var(--dim)]">
          测试连接和加载模型都用已保存的设置：改了地址或 Key 先保存，再点。
        </span>
      </div>
      <div className="mt-3 border-t border-[var(--border)] pt-3">
        <span className="text-xs text-[var(--dim)]">
          一把 Key 接多条通道：把{meta.title}通道已保存的地址和 Key
          复制到下面勾选的通道（服务端直接复制，Key
          不显示；目标通道原有的模型名和勾选清单保留）。改了地址或 Key
          还没保存时，先保存再复制。
        </span>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {(
            Object.keys(EXT_CHANNEL_META) as ExtChannelInfo["channel"][]
          )
            .filter((c) => c !== info.channel)
            .map((c) => (
              <label
                key={c}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text)]"
              >
                <input
                  type="checkbox"
                  aria-label={`把${meta.title}通道的地址和 Key 复制到${EXT_CHANNEL_META[c].title}通道`}
                  checked={copyTargets.includes(c)}
                  onChange={(e) =>
                    setCopyTargets((prev) =>
                      e.target.checked
                        ? [...prev, c]
                        : prev.filter((x) => x !== c),
                    )
                  }
                  className="size-4 shrink-0"
                />
                {EXT_CHANNEL_META[c].title}
              </label>
            ))}
          <button
            type="button"
            aria-label={`复制${meta.title}通道的地址和 Key 到所选通道`}
            disabled={copyChannel.isPending || copyTargets.length === 0}
            onClick={() => copyChannel.mutate()}
            className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text)] disabled:opacity-40"
          >
            {copyChannel.isPending ? "复制中…" : "复制地址和 Key 到所选通道"}
          </button>
        </div>
        {copyNote ? (
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            {copyNote}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/* 多供应商管理（2026-12-31）：每通道多个供应商按顺序故障转移。
   预置模板只填名称/地址/模型与额度说明，不预填 Key；未核实的
   第三方模板默认停用，填 Key 并手动启用后才参与转移。 */
const PROVIDER_TEMPLATES: {
  name: string;
  channel: ExtChannelKey;
  baseUrl: string;
  model: string;
  note: string;
  link?: string;
  unverified?: boolean;
}[] = [
  {
    name: "NVIDIA NIM（免费开源模型）",
    channel: "chat",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "",
    note: "注册后免费调用开源模型，模型名在控制台模型页复制。",
    link: "https://build.nvidia.com",
  },
  {
    name: "Google AI Studio Gemini（免费层）",
    channel: "chat",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "",
    note: "Gemini 免费层有速率限额，模型名以 AI Studio 为准。",
    link: "https://aistudio.google.com",
  },
  {
    name: "阿里云百炼（新号免费额度）",
    channel: "chat",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "",
    note: "新号约 100 万 token / 90 天；先在百炼控制台开启「免费额度用完即停」，防超额扣费。",
    link: "https://bailian.console.aliyun.com",
  },
  {
    name: "A6API（注册送 token）",
    channel: "chat",
    baseUrl: "",
    model: "",
    note: "第三方中转，未核实：据羊毛雷达记录注册送约 1000 万 token，入口/地址/模型以其站内说明为准，填好再启用。",
    unverified: true,
  },
  {
    name: "Dahl Inference（注册送 token）",
    channel: "chat",
    baseUrl: "",
    model: "",
    note: "第三方，未核实：据羊毛雷达记录注册送约 1 亿 token，入口/地址/模型以其站内说明为准，填好再启用。",
    unverified: true,
  },
  {
    name: "keyruo 公益站（Linux.do 登录送额度）",
    channel: "chat",
    baseUrl: "",
    model: "",
    note: "公益站，未核实：据羊毛雷达记录 Linux.do 登录送约 100 额度，入口/地址/模型以站内说明为准，填好再启用。",
    unverified: true,
  },
  {
    name: "GPT 生图 CDK",
    channel: "image",
    baseUrl: "",
    model: "",
    note: "CDK 兑换类，未核实：入口/地址/模型以兑换说明为准，填好再启用。",
    unverified: true,
  },
];

function ProvidersSection() {
  const queryClient = useQueryClient();
  const providers = useQuery({
    queryKey: ["jj-providers"],
    queryFn: () => api.jjListProviders({}),
  });
  const [note, setNote] = useState("");
  const [zhipuKey, setZhipuKey] = useState("");
  /* 每行供应商的展开区（填 Key / 换默认模型）与各自的测试结果。 */
  const [editingId, setEditingId] = useState<number | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [modelDraft, setModelDraft] = useState("");
  const [keylessDraft, setKeylessDraft] = useState(false);
  const [fallbackDraft, setFallbackDraft] = useState(false);
  const [testNotes, setTestNotes] = useState<Record<number, string>>({});
  const [testingId, setTestingId] = useState<number | null>(null);
  const [draft, setDraft] = useState<{
    channel: ExtChannelKey;
    name: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    enabled: boolean;
    keyless: boolean;
    fallbackOnly: boolean;
  } | null>(null);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-providers"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-api-settings"] });
  };
  const save = useMutation({
    mutationFn: (args: Parameters<typeof api.jjSaveProvider>[0]) =>
      api.jjSaveProvider(args),
    onSuccess: () => {
      setDraft(null);
      setNote("供应商已保存。");
      invalidate();
    },
    onError: (e) =>
      setNote(`保存失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const del = useMutation({
    mutationFn: (id: number) => api.jjDeleteProvider({ id }),
    onSuccess: invalidate,
    onError: (e) =>
      setNote(`删除失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const move = useMutation({
    mutationFn: (args: { id: number; direction: "up" | "down" }) =>
      api.jjMoveProvider(args),
    onSuccess: invalidate,
  });
  const toggle = useMutation({
    mutationFn: (p: NonNullable<typeof providers.data>["providers"][number]) =>
      api.jjSaveProvider({
        id: p.id,
        channel: p.channel,
        name: p.name,
        baseUrl: p.baseUrl,
        model: p.model,
        models: p.models,
        enabled: !p.enabled,
        keyless: p.keyless,
        fallbackOnly: p.fallbackOnly,
      }),
    onSuccess: invalidate,
  });
  const zhipu = useMutation({
    mutationFn: () => api.jjAddZhipuPreset({ apiKey: zhipuKey.trim() }),
    onSuccess: (r) => {
      setZhipuKey("");
      setNote(
        `智谱预置完成：新增 ${r.added.join("、") || "无"}${r.skipped.length > 0 ? `；已有智谱跳过 ${r.skipped.join("、")}` : ""}。`,
      );
      invalidate();
    },
    onError: (e) =>
      setNote(`智谱预置失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const testProvider = useMutation({
    mutationFn: (p: NonNullable<typeof providers.data>["providers"][number]) =>
      api.jjTestApiConnection({ channel: p.channel, providerId: p.id }),
    onMutate: (p) => setTestingId(p.id),
    onSuccess: (r, p) =>
      setTestNotes((prev) => ({ ...prev, [p.id]: r.note })),
    onError: (e, p) =>
      setTestNotes((prev) => ({
        ...prev,
        [p.id]: `测试失败：${e instanceof Error ? e.message : String(e)}`,
      })),
    onSettled: () => setTestingId(null),
  });
  const channelLabel: Record<ExtChannelKey, string> = {
    chat: "对话",
    image: "生图",
    video: "生视频",
    voice: "配音",
  };
  const inputCls =
    "w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)] outline-none";
  return (
    <section
      aria-label="多供应商故障转移"
      className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
    >
      <h2 className="text-base font-semibold">多供应商 · 自动故障转移</h2>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        每条通道可存多个供应商，按下面的顺序请求；某个返回
        429/5xx 或超时，自动切下一个。上面的单通道表单是首选配置的历史入口，这里的顺序为准。预置供应商（如
        AMD 两家）Key
        留空待你粘贴：点该行的「填 Key」填好保存即自动参与故障转移，没填时自动跳过、不挡后面的供应商；每行都有自己的「测试连接」。免Key供应商（如 Kilo Gateway）不用填 Key、请求不带 Authorization，排在通道最后只作兜底：常规供应商全部失败后才试它。
      </p>
      {note ? <p className="mt-2 text-sm text-[var(--text)]">{note}</p> : null}
      <div className="mt-3 flex flex-col gap-3">
        {(Object.keys(channelLabel) as ExtChannelKey[]).map((ch) => {
          const rows = (providers.data?.providers ?? []).filter(
            (p) => p.channel === ch,
          );
          return (
            <div key={ch}>
              <h3 className="text-sm font-medium">{channelLabel[ch]}通道</h3>
              {rows.length === 0 ? (
                <p className="mt-1 text-xs text-[var(--dim)]">
                  还没有供应商，用上面的表单保存后会自动成为首选，或从下面模板添加。
                </p>
              ) : (
                <ul className="mt-1 flex flex-col gap-1.5">
                  {rows.map((p, i) => (
                    <li
                      key={p.id}
                      className="rounded border border-[var(--border)] px-2.5 py-2 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs text-[var(--dim)]">{i + 1}.</span>
                        <span className="font-medium">{p.name || "未命名"}</span>
                        {p.keyless ? (
                          <span className="rounded border border-amber-400/60 bg-amber-400/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200">
                            免Key
                          </span>
                        ) : null}
                        {p.fallbackOnly ? (
                          <span className="rounded border border-amber-400/60 bg-amber-400/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200">
                            兜底专用
                          </span>
                        ) : null}
                        <span className="order-last w-full min-w-0 truncate text-xs text-[var(--dim)] sm:order-none sm:w-auto sm:flex-1">
                          {p.model || "未填模型"} · {p.baseUrl}
                          {p.keyless
                            ? " · 免Key（不带 Authorization）"
                            : p.hasKey
                              ? ` · Key …${p.keyTail}`
                              : " · 没填 Key（填好后自动参与）"}
                        </span>
                        <button
                          type="button"
                          aria-label={`上移供应商 ${p.name}`}
                          disabled={i === 0}
                          onClick={() => move.mutate({ id: p.id, direction: "up" })}
                          className="rounded border border-[var(--border)] px-2 py-0.5 text-xs disabled:opacity-40"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label={`下移供应商 ${p.name}`}
                          disabled={i === rows.length - 1}
                          onClick={() =>
                            move.mutate({ id: p.id, direction: "down" })
                          }
                          className="rounded border border-[var(--border)] px-2 py-0.5 text-xs disabled:opacity-40"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          aria-label={`${p.enabled ? "停用" : "启用"}供应商 ${p.name}`}
                          onClick={() => toggle.mutate(p)}
                          className="rounded border border-[var(--border)] px-2 py-0.5 text-xs"
                        >
                          {p.enabled ? "启用中" : "已停用"}
                        </button>
                        <button
                          type="button"
                          aria-label={p.keyless ? `编辑免Key供应商 ${p.name}` : `${p.hasKey ? "更换" : "填写"}供应商 ${p.name} 的 API Key`}
                          onClick={() => {
                            if (editingId === p.id) {
                              setEditingId(null);
                            } else {
                              setEditingId(p.id);
                              setKeyDraft("");
                              setModelDraft(p.model);
                              setKeylessDraft(p.keyless);
                              setFallbackDraft(p.fallbackOnly);
                            }
                          }}
                          className="rounded border border-[var(--border)] px-2 py-0.5 text-xs"
                        >
                          {p.keyless ? "编辑" : p.hasKey ? "换 Key" : "填 Key"}
                        </button>
                        <button
                          type="button"
                          aria-label={`测试供应商 ${p.name} 的连接`}
                          disabled={testingId === p.id}
                          onClick={() => testProvider.mutate(p)}
                          className="rounded border border-[var(--border)] px-2 py-0.5 text-xs disabled:opacity-40"
                        >
                          {testingId === p.id ? "测试中…" : "测试连接"}
                        </button>
                        <button
                          type="button"
                          aria-label={`删除供应商 ${p.name}`}
                          onClick={() => del.mutate(p.id)}
                          className="rounded border border-[var(--border)] px-2 py-0.5 text-xs"
                        >
                          删除
                        </button>
                      </div>
                      {p.keyless ? (
                        <p className="mt-2 rounded border border-amber-400/60 bg-amber-400/15 px-2.5 py-2 text-xs font-semibold leading-5 text-amber-100">
                          ⚠ 免Key免费模型可能记录提示词，私密资料勿走此通道。
                          {p.fallbackOnly
                            ? "兜底专用：常规供应商全部失败后才试它，绝不提前。"
                            : ""}
                        </p>
                      ) : null}
                      {p.models.length > 1 ? (
                        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                          模型清单（故障转移按此顺序试）：{p.models.join("、")}
                        </p>
                      ) : null}
                      {p.note ? (
                        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                          备注：{p.note}
                        </p>
                      ) : null}
                      {testNotes[p.id] ? (
                        <p className="mt-1 text-xs leading-5 text-[var(--text)]">
                          {testNotes[p.id]}
                        </p>
                      ) : null}
                      {editingId === p.id ? (
                        <form
                          className="mt-2 flex flex-col gap-2"
                          onSubmit={(e) => {
                            e.preventDefault();
                            save.mutate(
                              {
                                id: p.id,
                                channel: p.channel,
                                name: p.name,
                                baseUrl: p.baseUrl,
                                model: modelDraft.trim() || p.model,
                                models: p.models,
                                enabled: p.enabled,
                                keyless: keylessDraft,
                                fallbackOnly: fallbackDraft,
                                apiKey: keyDraft.trim() || undefined,
                              },
                              { onSuccess: () => setEditingId(null) },
                            );
                          }}
                        >
                          <input
                            aria-label={`供应商 ${p.name} 的 API Key`}
                            {...FIELDS.jjSaveProvider.apiKey}
                            type="password"
                            disabled={keylessDraft}
                            value={keyDraft}
                            onChange={(e) => setKeyDraft(e.target.value)}
                            placeholder={
                              keylessDraft
                                ? "免Key供应商不用填 Key（留空保存，请求不带 Authorization）"
                                : p.hasKey
                                  ? "粘贴新 Key 更换（留空保持已存 Key）"
                                  : "粘贴这家供应商的 API Key（只存服务端）"
                            }
                            className={inputCls}
                          />
                          <label className="flex items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              aria-label={`供应商 ${p.name} 是免Key供应商`}
                              checked={keylessDraft}
                              onChange={(e) => setKeylessDraft(e.target.checked)}
                            />
                            免Key供应商（不填 Key，请求不带 Authorization）
                          </label>
                          <label className="flex items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              aria-label={`供应商 ${p.name} 兜底专用`}
                              checked={fallbackDraft}
                              onChange={(e) => setFallbackDraft(e.target.checked)}
                            />
                            兜底专用（常规队列全部失败后才试，防泄露）
                          </label>
                          {keylessDraft ? (
                            <p className="rounded border border-amber-400/60 bg-amber-400/15 px-2.5 py-2 text-xs font-semibold leading-5 text-amber-100">
                              ⚠ 免Key免费模型可能记录提示词，私密资料勿走此通道。
                            </p>
                          ) : null}
                          {p.models.length > 1 ? (
                            <label className="text-xs text-[var(--dim)]">
                              默认模型（先试这个，失败再按清单顺序换）
                              <select
                                aria-label={`供应商 ${p.name} 的默认模型`}
                                value={modelDraft}
                                onChange={(e) => setModelDraft(e.target.value)}
                                className={inputCls}
                              >
                                {p.models.map((m) => (
                                  <option key={m} value={m}>
                                    {m}
                                  </option>
                                ))}
                              </select>
                            </label>
                          ) : null}
                          <div className="flex gap-2">
                            <button
                              type="submit"
                              aria-label={`保存供应商 ${p.name} 的 Key`}
                              disabled={save.isPending}
                              className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-1.5 text-sm font-medium disabled:opacity-40"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              aria-label={`取消填写供应商 ${p.name} 的 Key`}
                              onClick={() => setEditingId(null)}
                              className="rounded border border-[var(--border)] px-4 py-1.5 text-sm"
                            >
                              取消
                            </button>
                          </div>
                        </form>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-4 rounded border border-[var(--border)] px-3 py-3">
        <h3 className="text-sm font-medium">智谱一把 Key 接三通道（免费档）</h3>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          对话 glm-4.7-flash、生图 cogview-3-flash（自动关水印）、生视频
          cogvideox-flash（自动关水印）。填 Key
          后生成三条供应商配置，排在现有供应商之后参与故障转移；已有智谱的通道跳过。
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            aria-label="智谱 API Key"
            {...FIELDS.jjAddZhipuPreset.apiKey}
            type="password"
            value={zhipuKey}
            onChange={(e) => setZhipuKey(e.target.value)}
            placeholder="智谱 API Key"
            className={`${inputCls} min-w-52 flex-1`}
          />
          <button
            type="button"
            aria-label="用智谱预置生成三通道供应商"
            disabled={!zhipuKey.trim() || zhipu.isPending}
            onClick={() => zhipu.mutate()}
            className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-1.5 text-sm font-medium disabled:opacity-40"
          >
            生成智谱三通道
          </button>
        </div>
      </div>

      <div className="mt-4">
        <h3 className="text-sm font-medium">免费 API 预置模板</h3>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          点模板填入下面的表单，补上 Key（和模型名）保存即可；标注未核实的是第三方中转，默认停用，确认可用后再启用。OpenRouter
          15 个免费模型与智谱已在上面接好，不重复列。
        </p>
        <ul className="mt-2 flex flex-col gap-1.5">
          {PROVIDER_TEMPLATES.map((t) => (
            <li
              key={t.name}
              className="flex flex-wrap items-center gap-2 rounded border border-[var(--border)] px-2.5 py-2 text-sm"
            >
              <span className="font-medium">{t.name}</span>
              {t.unverified ? (
                <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
                  未核实
                </span>
              ) : null}
              <span className="min-w-0 flex-1 text-xs leading-5 text-[var(--dim)]">
                {t.note}
                {t.link ? (
                  <>
                    {" "}
                    <a
                      href={t.link}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`打开 ${t.name} 官方入口`}
                      className="underline"
                    >
                      官方入口
                    </a>
                  </>
                ) : null}
              </span>
              <button
                type="button"
                aria-label={`用模板 ${t.name} 添加供应商`}
                onClick={() =>
                  setDraft({
                    channel: t.channel,
                    name: t.name,
                    baseUrl: t.baseUrl,
                    model: t.model,
                    apiKey: "",
                    enabled: !t.unverified,
                    keyless: false,
                    fallbackOnly: false,
                  })
                }
                className="rounded border border-[var(--border)] px-2 py-0.5 text-xs"
              >
                用此模板
              </button>
            </li>
          ))}
        </ul>
      </div>

      {draft ? (
        <form
          className="mt-4 flex flex-col gap-2 rounded border border-[var(--border)] px-3 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({
              channel: draft.channel,
              name: draft.name,
              baseUrl: draft.baseUrl,
              model: draft.model,
              models: draft.model.trim() ? [draft.model.trim()] : [],
              enabled: draft.enabled,
              keyless: draft.keyless,
              fallbackOnly: draft.fallbackOnly,
              apiKey: draft.apiKey || undefined,
            });
          }}
        >
          <h3 className="text-sm font-medium">添加供应商</h3>
          <label className="text-xs text-[var(--dim)]">
            通道
            <select
              aria-label="供应商通道"
              value={draft.channel}
              onChange={(e) =>
                setDraft({ ...draft, channel: e.target.value as ExtChannelKey })
              }
              className={inputCls}
            >
              {(Object.keys(channelLabel) as ExtChannelKey[]).map((ch) => (
                <option key={ch} value={ch}>
                  {channelLabel[ch]}
                </option>
              ))}
            </select>
          </label>
          <input
            aria-label="供应商名称"
            {...FIELDS.jjSaveProvider.name}
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            placeholder="名称"
            className={inputCls}
          />
          <input
            aria-label="供应商接口地址"
            {...FIELDS.jjSaveProvider.baseUrl}
            value={draft.baseUrl}
            onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
            placeholder="接口地址 https://…/v1"
            className={inputCls}
          />
          <input
            aria-label="供应商模型名"
            {...FIELDS.jjSaveProvider.model}
            value={draft.model}
            onChange={(e) => setDraft({ ...draft, model: e.target.value })}
            placeholder="模型名"
            className={inputCls}
          />
          <input
            aria-label="供应商 API Key"
            {...FIELDS.jjSaveProvider.apiKey}
            type="password"
            disabled={draft.keyless}
            value={draft.apiKey}
            onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
            placeholder={draft.keyless ? "免Key供应商不用填 Key（留空保存）" : "API Key（只存服务端）"}
            className={inputCls}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              aria-label="保存后启用该供应商"
              checked={draft.enabled}
              onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            />
            保存后启用（参与故障转移）
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              aria-label="该供应商是免Key供应商"
              checked={draft.keyless}
              onChange={(e) => setDraft({ ...draft, keyless: e.target.checked })}
            />
            免Key供应商（不填 Key，请求不带 Authorization）
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              aria-label="该供应商兜底专用"
              checked={draft.fallbackOnly}
              onChange={(e) =>
                setDraft({ ...draft, fallbackOnly: e.target.checked })
              }
            />
            兜底专用（常规队列全部失败后才试，防泄露）
          </label>
          {draft.keyless ? (
            <p className="rounded border border-amber-400/60 bg-amber-400/15 px-2.5 py-2 text-xs font-semibold leading-5 text-amber-100">
              ⚠ 免Key免费模型可能记录提示词，私密资料勿走此通道。
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="submit"
              aria-label="保存供应商"
              disabled={save.isPending}
              className="rounded-[var(--radius)] bg-[var(--accent)] px-4 py-1.5 text-sm font-medium disabled:opacity-40"
            >
              保存供应商
            </button>
            <button
              type="button"
              aria-label="取消添加供应商"
              onClick={() => setDraft(null)}
              className="rounded border border-[var(--border)] px-4 py-1.5 text-sm"
            >
              取消
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          aria-label="手动添加供应商"
          onClick={() =>
            setDraft({
              channel: "chat",
              name: "",
              baseUrl: "",
              model: "",
              apiKey: "",
              enabled: true,
              keyless: false,
              fallbackOnly: false,
            })
          }
          className="mt-4 rounded border border-[var(--border)] px-4 py-1.5 text-sm"
        >
          + 手动添加供应商
        </button>
      )}
    </section>
  );
}

function ApiSettingsPage({ onBack, onOpenLearn }: { onBack: () => void; onOpenLearn?: () => void }) {
  const settings = useQuery({
    queryKey: ["jj-api-settings"],
    queryFn: () => api.jjGetApiSettings({}),
  });
  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-4xl px-4 pb-10 pt-6 pt-safe sm:px-6">
        <header className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold">外部模型</h1>
            <p className="mt-1 max-w-2xl text-sm leading-6 text-[var(--dim)]">
              接 OpenAI 兼容接口：对话、生图、生视频、配音四条通道各填各的接口地址、API Key；另有第五条「搜索」通道（Keenable 排第一、失败切 Parallel 免Key兜底，真联网搜索）在下面单独填
              和模型名——地址和 Key 保存后点「加载模型」，把接口返回的模型列表拉回来，在列表里勾选几个常用的（可多选）再保存，勾中的会逐个出现在对话与节点的模型下拉里，在外面点一下就能切换，不用手打、也不用回设置页。对话、生图、生视频、配音填好就能用（生视频、配音走异步通道；生视频地址填硅基流动时自动走它官方的 /video/submit 接口）。一把 Key 接多条通道时，在已保存的那条下面勾选目标通道一键复制地址和 Key，不用逐条粘贴。Key
              只存在空间服务端、只用来发你自己的请求，建议用一把额度受限的
              Key，别把 Key 发在聊天里。
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            {onOpenLearn ? (
              <button type="button" aria-label="打开代码升级（学习中心）" onClick={onOpenLearn}
                className="rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold text-[var(--text)]">
                代码升级
              </button>
            ) : null}
            <button type="button" aria-label="返回首页" onClick={onBack}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]">
              返回首页
            </button>
          </div>
        </header>
        {settings.isPending ? (
          <p className="mt-6 text-sm text-[var(--dim)]">加载中…</p>
        ) : settings.isError || !settings.data ? (
          <div className="mt-6">
            <p className="text-sm text-[var(--dim)]">
              设置没加载出来，可能是网络卡了一下。
            </p>
            <button
              type="button"
              aria-label="重新加载外部模型设置"
              onClick={() => void settings.refetch()}
              className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]"
            >
              重新加载
            </button>
          </div>
        ) : (
          <div className="mt-6 flex flex-col gap-4">
            <Suspense fallback={null}>
              <DispatchToggle />
            </Suspense>
            {settings.data.channels.map((c) => (
              <ExtChannelForm key={c.channel} info={c} />
            ))}
            <SearchChannelForm />
            <ProvidersSection />
          </div>
        )}
      </div>
    </div>
  );
}

function DataPage({ onBack }: { onBack: () => void }) {
  const stats = useQuery({
    queryKey: ["jj-stats"],
    queryFn: () => api.jjStats({}),
  });
  const batchStats = useQuery({
    queryKey: ["jj-batch-stats"],
    queryFn: () => api.jjBatchStats({}),
  });
  const d = stats.data;
  const tiles = d
    ? [
        { label: "项目总数", value: d.projectCount },
        { label: "节点总数", value: d.nodeCount },
        { label: "连线总数", value: d.edgeCount },
        { label: "已完成生成", value: d.generatedCount },
        {
          label: "累计生成耗时",
          value:
            d.totalGenSeconds >= 60
              ? `${Math.floor(d.totalGenSeconds / 60)} 分 ${Math.round(d.totalGenSeconds % 60)} 秒`
              : `${d.totalGenSeconds} 秒`,
        },
        { label: "对话消息", value: d.chatMessageCount },
        { label: "导演台场景", value: d.sceneCount },
        { label: "技能收藏", value: d.skillCount },
        { label: "回收站项目", value: d.deletedProjectCount },
      ]
    : [];
  const kindCount = (rows: { kind: string; count: number }[], kind: string) =>
    rows.find((r) => r.kind === kind)?.count ?? 0;
  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-4xl px-4 pb-10 pt-6 pt-safe sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold">九尾数据</h1>
            <p className="mt-1 text-sm text-[var(--dim)]">
              制作数据统计与历史记录，来自画布里的真实项目、节点和对话。
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              aria-label="刷新数据"
              onClick={() => void stats.refetch()}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]"
            >
              刷新
            </button>
            <button
              type="button"
              aria-label="返回首页"
              onClick={onBack}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]"
            >
              返回首页
            </button>
          </div>
        </header>
        {stats.isPending ? (
          <p className="mt-6 text-sm text-[var(--dim)]">加载中…</p>
        ) : stats.isError || !d ? (
          <p className="mt-6 text-sm text-[var(--dim)]">
            加载失败。
            <button
              type="button"
              aria-label="重新加载统计数据"
              onClick={() => void stats.refetch()}
              className="ml-2 underline"
            >
              重试
            </button>
          </p>
        ) : (
          <>
            <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {tiles.map((t) => (
                <div
                  key={t.label}
                  className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
                >
                  <p className="text-2xl font-bold tabular-nums">{t.value}</p>
                  <p className="mt-1 text-xs text-[var(--dim)]">{t.label}</p>
                </div>
              ))}
            </div>
            <section aria-label="按类型分布" className="mt-6">
              <h2 className="text-base font-semibold">按类型分布</h2>
              <div className="mt-3 overflow-hidden rounded-[var(--radius)] border border-[var(--border)]">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-[var(--surface)] text-left text-xs text-[var(--dim)]">
                      <th className="px-3 py-2 font-medium">类型</th>
                      <th className="px-3 py-2 font-medium">节点数</th>
                      <th className="px-3 py-2 font-medium">已完成生成</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
                      <tr
                        key={k}
                        className="border-t border-[var(--border)] bg-[var(--surface)]"
                      >
                        <td className="px-3 py-2">{KIND_LABEL[k]}</td>
                        <td className="px-3 py-2 tabular-nums">
                          {kindCount(d.nodesByKind, k)}
                        </td>
                        <td className="px-3 py-2 tabular-nums">
                          {kindCount(d.generatedByKind, k)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            <section aria-label="批量队列历史" className="mt-6">
              <h2 className="text-base font-semibold">批量队列历史</h2>
              {batchStats.data && batchStats.data.total > 0 ? (
                <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
                  累计批量任务 {batchStats.data.total} 个：完成{" "}
                  {batchStats.data.done}、失败 {batchStats.data.failed}
                  、已取消 {batchStats.data.cancelled}、进行中{" "}
                  {batchStats.data.active}。已完成任务预计费用合计 ¥
                  {batchStats.data.estYuanDone.toFixed(2)}
                  （按入队时单价表预估，实际以服务商账单为准）。
                </p>
              ) : (
                <p className="mt-2 text-sm text-[var(--dim)]">
                  还没有批量任务。在画布左下角点「队列」，或在分镜表勾选节点加入批量队列，这里就会有历史与预计费用汇总。
                </p>
              )}
            </section>
            <section aria-label="最近项目" className="mt-6">
              <h2 className="text-base font-semibold">最近项目</h2>
              {d.recentProjects.length === 0 ? (
                <p className="mt-2 text-sm text-[var(--dim)]">
                  还没有项目。去九尾画布里建第一个项目，这里就会有记录。
                </p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {d.recentProjects.map((p) => (
                    <li
                      key={p.id}
                      className="flex flex-wrap items-baseline justify-between gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm"
                    >
                      <span className="font-medium">{p.name}</span>
                      <span className="text-xs text-[var(--dim)]">
                        {p.nodeCount} 个节点 · 最近打开{" "}
                        {fmtDateTime(p.lastOpenedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section aria-label="历史记录" className="mt-6">
              <h2 className="text-base font-semibold">历史记录（最近创建的节点）</h2>
              {d.recentNodes.length === 0 ? (
                <p className="mt-2 text-sm text-[var(--dim)]">
                  还没有节点记录。
                </p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {d.recentNodes.map((n) => (
                    <li
                      key={n.id}
                      className="flex flex-wrap items-baseline justify-between gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm"
                    >
                      <span className="min-w-0">
                        <span className="mr-2 rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
                          {KIND_LABEL[n.kind as Kind] ?? n.kind}
                        </span>
                        <span className="font-medium">
                          {n.title || "未命名节点"}
                        </span>
                        <span className="ml-2 text-xs text-[var(--dim)]">
                          {n.projectName} ·{" "}
                          {NODE_STATUS_LABEL[n.status] ?? n.status}
                        </span>
                      </span>
                      <span className="text-xs text-[var(--dim)]">
                        {fmtDateTime(n.createdAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

/* --------------------------------- app ---------------------------------- */

export function JinjieApp({
  onExit,
  onOpenLazy,
  onOpenLearn,
  onOpenVideoBreakdown,
  rotated = false,
  rotateControl,
  initialProjectId = null,
}: {
  onExit?: () => void;
  onOpenLazy?: (story: string) => void;
  onOpenLearn?: () => void;
  onOpenVideoBreakdown?: (projectId: number) => void;
  /* 懒人模式「在原画布打开精修」直达指定项目。 */
  initialProjectId?: number | null;
  /* 手机横屏（根 App 的旋转状态）：传给画布做指针坐标换算。 */
  rotated?: boolean;
  /* 横屏切换按键（仅手机）：摆在「和 Muse 对话」按键左边。 */
  rotateControl?: ReactNode;
}) {
  const [currentProjectId, setCurrentProjectId] = useState<number | null>(
    initialProjectId,
  );
  const [focusNode, setFocusNode] = useState<{
    projectId: number;
    nodeId: number;
  } | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const projects = useQuery({
    queryKey: ["jj-projects"],
    queryFn: () => api.jjListProjects({}),
    enabled: currentProjectId != null,
  });
  const currentName =
    projects.data?.projects.find((p) => p.id === currentProjectId)?.name ?? "";

  return (
    <div className="jj-scope flex min-h-dvh flex-col overscroll-none bg-[var(--bg)]">
      {currentProjectId == null ? (
        <ProjectHome
          onOpen={setCurrentProjectId}
          onExitHome={onExit}
          onOpenGuide={() => setGuideOpen(true)}
        />
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <Canvas
              projectId={currentProjectId}
              rotated={rotated}
              focusNodeId={
                focusNode?.projectId === currentProjectId
                  ? focusNode.nodeId
                  : null
              }
              onOpenProject={(pid, nodeId) => {
                setFocusNode({ projectId: pid, nodeId });
                setCurrentProjectId(pid);
              }}
              onOpenVideoBreakdown={onOpenVideoBreakdown}
            />
            {/* 品牌条去掉后，画布内回项目列表的唯一出口：悬浮在画布
                右上角的一组按键（项目名 + 项目列表 + 返回首页 +
                使用说明），不占画布高度、不挡左侧工具栏。 */}
            <div className="absolute right-3 top-3 z-50 flex max-w-[calc(100vw-1.5rem)] items-center justify-end gap-2">
              <span className="hidden max-w-56 truncate rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--text)] shadow sm:block">
                {currentName}
              </span>
              <button
                type="button"
                aria-label="返回项目列表"
                onClick={() => setCurrentProjectId(null)}
                className="whitespace-nowrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text)] shadow"
              >
                项目列表
              </button>
              <HomeGuideButtons
                onExitHome={onExit}
                onOpenGuide={() => setGuideOpen(true)}
              />
            </div>
          </div>
          <ChatPanel rotateControl={rotateControl} onOpenLazy={onOpenLazy} onOpenLearn={onOpenLearn} />
        </>
      )}
      {guideOpen ? (
        <UsageGuideDialog onClose={() => setGuideOpen(false)} />
      ) : null}
    </div>
  );
}

/* 空间入口：先到门户首页（九尾），点「九尾画布」才进九尾。 */
/* 视图级错误兜底（闪退修复 2027-01-01）：每个一级视图独立套一层，
   单页渲染崩溃只显示该页的恢复面板（返回首页/重新加载），不再整
   空间白屏或被误认闪退。key 随 view 变化，切换视图自动复位。 */
class ViewErrorBoundary extends Component<
  { label: string; onHome: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(error: unknown): void {
    console.error(`view ${this.props.label} render failed`, error);
  }
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <p className="text-base leading-7">
          「{this.props.label}」这一页打开时出了点问题。
          <br />
          数据都存在服务端，不会丢。先回首页，或重新加载一次。
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <button
            type="button"
            aria-label="返回九尾首页"
            onClick={this.props.onHome}
            className="min-h-11 rounded-[var(--radius)] bg-[var(--accent)] px-5 text-base font-semibold text-[var(--accent-text)]"
          >
            返回首页
          </button>
          <button
            type="button"
            aria-label="重新加载页面"
            onClick={() => window.location.reload()}
            className="min-h-11 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 text-base text-[var(--text)]"
          >
            重新加载
          </button>
        </div>
      </div>
    );
  }
}

export function App() {
  const [view, setView] = useState<
    "home" | "canvas" | "skills" | "data" | "api" | "lazy" | "learn" | "style" | "prompt" | "kit" | "vbreak" | "dispatch"
  >("home");
  const [canvasProjectId, setCanvasProjectId] = useState<number | null>(null);
  /* 视频拆解从哪进来回哪去；从画布进来带当前项目可落回本画布。 */
  const [vbreakProjectId, setVbreakProjectId] = useState<number | null>(null);
  const [vbreakReturn, setVbreakReturn] = useState<"home" | "lazy" | "canvas">("home");
  const wrap = (label: string, node: ReactNode) => (
    <ViewErrorBoundary key={view} label={label} onHome={() => setView("home")}>
      {node}
    </ViewErrorBoundary>
  );
  if (view === "lazy") {
    return wrap("懒人模式",
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">
            懒人模式加载中…
          </div>
        }
      >
        <LazyWorkshop
          onBack={() => setView("home")}
          onOpenCanvas={(projectId) => {
            setCanvasProjectId(projectId);
            setView("canvas");
          }}
          onOpenVideoBreakdown={() => {
            setVbreakProjectId(null);
            setVbreakReturn("lazy");
            setView("vbreak");
          }}
        />
      </Suspense>,
    );
  }
  if (view === "canvas") {
    return wrap("画布",
      <JinjieApp
        key={canvasProjectId ?? "list"}
        initialProjectId={canvasProjectId}
        onOpenLazy={(story) => {
          writeChatPref("jiuwei.lazyStoryDraft", story);
          setView("lazy");
        }}
        onOpenLearn={() => setView("learn")}
        onOpenVideoBreakdown={(projectId) => {
          setVbreakProjectId(projectId);
          setVbreakReturn("canvas");
          setView("vbreak");
        }}
        onExit={() => {
          setCanvasProjectId(null);
          setView("home");
        }}
      />,
    );
  }
  if (view === "vbreak") {
    return wrap("视频链接拆解模仿",
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">
            视频链接拆解模仿加载中…
          </div>
        }
      >
        <VideoBreakdown
          initialProjectId={vbreakProjectId}
          onBack={() => setView(vbreakReturn)}
          onOpenCanvas={(projectId) => {
            setCanvasProjectId(projectId);
            setView("canvas");
          }}
          onOpenLazy={() => setView("lazy")}
        />
      </Suspense>,
    );
  }
  if (view === "dispatch") {
    return wrap("分工模式",
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">
            分工模式加载中…
          </div>
        }
      >
        <DispatchMode onBack={() => setView("home")} />
      </Suspense>,
    );
  }
  if (view === "learn") {
    return wrap("学习中心",
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">
            学习中心加载中…
          </div>
        }
      >
        <LearnCenter onBack={() => setView("home")} onOpenStyle={() => setView("style")} />
      </Suspense>,
    );
  }
  if (view === "style") {
    return wrap("画风实验室",
      <Suspense fallback={<div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">画风实验室加载中…</div>}>
        <StyleLab onBack={() => setView("home")} />
      </Suspense>,
    );
  }
  if (view === "kit") {
    return wrap("制作升级包",
      <Suspense fallback={<div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">制作升级包加载中…</div>}>
        <ProductionKit
          onBack={() => setView("home")}
          onOpenCanvas={(projectId) => {
            setCanvasProjectId(projectId);
            setView("canvas");
          }}
        />
      </Suspense>,
    );
  }
  if (view === "prompt") {
    return wrap("提示词优化器",
      <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
        <div className="mx-auto w-full max-w-3xl px-4 pb-16 pt-[calc(env(safe-area-inset-top,0px)+1.5rem)] sm:px-6">
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" aria-label="返回九尾首页" className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm" onClick={() => setView("home")}>
              ← 返回首页
            </button>
            <h1 className="text-2xl font-black">提示词优化器</h1>
            <span className="text-sm text-[var(--dim)]">原始想法→结构化专业提示词，懒人/画布/对话里也能一键调用</span>
          </div>
          <div className="mt-5">
            <Suspense fallback={<p className="text-sm text-[var(--dim)]">优化器加载中…</p>}>
              <PromptOptimizerPanel initialCategory="通用写作" />
            </Suspense>
          </div>
        </div>
      </div>,
    );
  }
  if (view === "skills") {
    return wrap("技能库", <SkillsPage onBack={() => setView("home")} />);
  }
  if (view === "data") {
    return wrap("数据", <DataPage onBack={() => setView("home")} />);
  }
  if (view === "api") {
    return wrap("外部模型", <ApiSettingsPage onBack={() => setView("home")} onOpenLearn={() => setView("learn")} />);
  }
  return wrap("首页", (
    <PortalHome
      onEnter={(v) => {
        if (v === "vbreak") {
          setVbreakProjectId(null);
          setVbreakReturn("home");
        }
        setView(v);
      }}
    />
  ));
}
