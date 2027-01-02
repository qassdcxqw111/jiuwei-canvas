# 九尾 · 网页版

AI 漫剧无限画布的独立网页版：纯静态页面 + 浏览器直连免费 API，数据只存本地浏览器。没有后端服务器，托管关了、断网打开本地版也能继续编辑（生成需要联网调 API）。

## 三种打开方式（互为备份）

1. **单文件版（最省事）**：`dist-single/index.html`（约 552KB）双击就能打开，也能拖到任何免费静态托管（GitHub Pages / Cloudflare Pages / Netlify Drop）直接上线。
2. **本地服务版**：`./start.sh`（Windows 双击 `start.bat`），打开 http://127.0.0.1:4173/
3. **托管版（GitHub Pages）**：本目录在 `qassdcxqw111/jiuwei-canvas` 的 `web/` 下，仓库根 `docs/` 是现成构建产物（与 `web/dist/` 同步）。开启只需仓库主人点一次：仓库 Settings → Pages → Build and deployment → Source 选 **Deploy from a branch** → Branch 选 **main**、文件夹选 **/docs** → Save，约 1 分钟后发布地址 https://qassdcxqw111.github.io/jiuwei-canvas/ 即可打开。Pages 未开启前，也可先用 CDN 直达单文件版 https://cdn.statically.io/gh/qassdcxqw111/jiuwei-canvas/main/web/dist-single/index.html 。（Actions 自动发布工作流文件因 GitHub App 无 workflow 权限未能推送，本地备在 `jiuwei-canvas/.github/workflows/pages.yml`，需要时由仓库主人在网页端新建该文件即可切换 Source 为 GitHub Actions。）相对路径 `base: './'`，子路径托管不用改配置。

切换方法：三处是同一份代码、同一套数据格式。在一处点「导出」拿 JSON，到另一处点「导入」即可搬家（媒体本体存在浏览器 IndexedDB，不随 JSON 走，见下）。

## 功能

- **画布**：React Flow（@xyflow/react，MIT）底座；文本/图片/视频/音频/资产/分组六类节点；连线恒定线宽 + 箭头，曲线/折线/直线三走向、标签、流动动画；全景/泳道布局、一键拓扑整理、对齐/分布、小地图、框选多选、网格吸附、连线改接、连接校验（禁自连/重复/成环/连分组）。
- **节点编辑**：选中浮动工具条（运行/复制/静音/旁路/折叠/删除）、边角拉伸、双击标题/内容节点内直接编辑、颜色标记、固定、历史版本回退、媒体下载/清除。
- **分组**：框选 Ctrl+G 成组（拖框整组移动、整组运行、解组保留节点）；懒人铺画布自动整组框住流水线。
- **建节点**：双击空白速建搜索、拖线落到空白处建节点并自动连线、节点库 10 个漫剧模板（立项/定妆/空镜/信物/分镜/生图/图生视频/配音/旁白/合规）点击或拖拽上画布、右键菜单、Ctrl+K 命令面板。
- **懒人入口**：一问一答访谈 8 问（想法→题材→主角→冲突→规模→结局→平台→镜数）→ 可编辑决策卡（剧名/故事/角色/分镜逐项可改、加删镜、合规体检扫军事/血腥/未成年红灯词）→ 一键铺画布或追加到现有画布。接了对话 API 时决策卡由 AI 生成，没接用本地模板并如实标注。
- **画风库 24 种**：与九尾空间同一份数据；生图/生视频自动带锚点、避负面。
- **API 通道四条全接通**：对话/生图/生视频/配音供应商预设（Kilo 免 Key 排第一、智谱、OpenRouter、Groq、硅基流动、百炼、魔搭、Pollinations、Agnes、Cloudflare、自定义）。**首次打开自动启用免 Key：Kilo 对话（LLM7 兜底）+ Pollinations 老接口生图兜底，不填任何 Key 也能直接聊/生图**；设置页顶部有「一键启用免Key通道」按钮，没填 Key 的通道不会被调用、测试时中文提示去用免 Key（不再只报 401）。Pollinations 对话/OpenAI 形接口 2027-01-02 实测已需 Key，老生图接口仍免 Key。**为什么不直接调用九尾空间里填好的 Key**：空间是私有的、没有给外部网页调用的公开接口（动作只能在 Muse 内以主人身份调用），Key 按设计不下发浏览器；强行公开空间会把通道暴露给任何拿到链接的人。所以网页版走免 Key。生视频异步提交→轮询→下载：智谱 CogVideoX（免费档）、Agnes（限时免费）、硅基 MiniMax-H3（付费约 ¥0.5/秒慎开），上游图片自动作首帧；配音 /audio/speech 同步合成（硅基 CosyVoice，音色/语速可调），台词取音频节点或上游分镜。Key 只存浏览器 localStorage，可一键复制到同地址其他通道。运行时一家失败自动换下一家已启用的（故障转移），全失败原因逐家写回节点。
- **运行队列**：整链/选中/整组/单节点入队，Ctrl+Enter 入队、Ctrl+Shift+Enter 插队、Ctrl+Alt+Enter 中断；队列与运行历史侧栏（Q）；整链默认只重跑变化的节点（内容/上游/画风指纹，省额度），可切全部重跑；静音节点不跑、旁路节点上游直通下游。
- **分镜表/资产清单**：按连线对齐分镜与其生图/视频/配音状态，导出 CSV/Markdown；资产清单看定妆/空镜完成度，点击跳转。
- **快捷键**：Ctrl+K 命令面板、Ctrl+F 查找、Ctrl+G 分组、Ctrl+M 静音、Ctrl+B 旁路、Alt+C 折叠、P 固定、L 藏线、. 适配、方向键微移、Ctrl+S/O 导出导入、Ctrl+Z/Y 撤销重做、Ctrl+A/C/V/D。
- **手机适配**：底部五键栏（懒人/加节点/运行/队列/更多）、单指拖动画布、双指缩放、检查器底部抽屉、大号连线把手。
- **本地持久化**：项目/节点/连线/分组存 IndexedDB 自动保存；媒体 Blob 存 IndexedDB；多项目切换。导入导出 JSON（不含 Key、不含媒体本体），兼容空间版形状。

## 与空间版数据互通

- 画风库同一份定义，风格名/锚点/负面词两边一致。
- 网页版导出 JSON 可按上表形状导入；空间版项目若导出为 `{project:{name,styleName},nodes:[{id,position,data:{kind,title,content,status}}],edges:[{source,target}]}` 形状即可直接导入网页版。媒体文件需另行搬运后在节点上重新上传（JSON 里只有本机 mediaId）。
- Key 不互通：两边各自填，网页版只存本机浏览器。

## 借鉴的开源做法（只学架构/交互，不抄受限代码）

- **React Flow / xyflow（MIT）官方示例**：NodeToolbar 浮动工具条、NodeResizer 拉伸、SubFlow 分组（parentId 相对坐标）、Add Node On Edge Drop 拖线建节点、连接校验防环、EdgeLabelRenderer 连线标签、节点库拖拽上画布、模块级 nodeTypes + memo + 只渲染视口内元素。
- **ComfyUI 前端 / litegraph（节点画布 UX）**：运行队列+历史侧栏、Ctrl+Enter 入队/Ctrl+Shift+Enter 插队/Ctrl+Alt+Enter 中断、Ctrl+G 分组、Ctrl+M 静音、Ctrl+B 旁路、Alt+C 折叠、P 固定、L 藏线、双击空白速搜建节点、删中间节点连线绕接、只重跑变化节点、分组框标题栏。
- **Flowise / Langflow（AI 工作流画布）**：左侧节点库+分类模板、右侧属性检查器、模板一键上画布。
- **tldraw / Excalidraw（只学架构）**：本地优先持久化、键盘优先、JSON 导入导出即搬家。
- 明确排除：tldraw（源码可用但商用需授权）、Excalidraw（整包应用非节点底座）。

## 开发

```bash
npm install
npm run dev          # 开发
npm run build        # dist/ 静态产物（代码分割：flow 独立 chunk）
npm run build:single # dist-single/index.html 单文件版
```

## 安全口径

- 代码与仓库零 Key、零凭据；供应商预设只有公开接口地址与模型名。
- 免 Key 通道（Kilo/LLM7 对话、Pollinations 老接口生图）部分免费模型可能记录提示词，只跑不敏感的活；LLM7/Pollinations 按网络限流可能 429，运行时自动换家。
- 不绑卡、不实名：托管只用免费静态托管或本地。
