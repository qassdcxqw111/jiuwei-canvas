# 九尾 · 网页版

AI 漫剧无限画布的独立网页版：纯静态页面 + 浏览器直连免费 API，数据只存本地浏览器。没有后端服务器，托管关了、断网打开本地版也能继续编辑（生成需要联网调 API）。

## 三种打开方式（互为备份）

1. **单文件版（最省事）**：`dist-single/index.html`（约 491KB）双击就能打开，也能拖到任何免费静态托管（GitHub Pages / Cloudflare Pages / Netlify Drop）直接上线。
2. **本地服务版**：`./start.sh`（Windows 双击 `start.bat`），打开 http://127.0.0.1:4173/
3. **托管版（GitHub Pages）**：本目录在 `qassdcxqw111/jiuwei-canvas` 的 `web/` 下，仓库根 `docs/` 是现成构建产物（与 `web/dist/` 同步）。开启只需仓库主人点一次：仓库 Settings → Pages → Build and deployment → Source 选 **Deploy from a branch** → Branch 选 **main**、文件夹选 **/docs** → Save，约 1 分钟后发布地址 https://qassdcxqw111.github.io/jiuwei-canvas/ 即可打开。Pages 未开启前，也可先用 CDN 直达单文件版 https://cdn.statically.io/gh/qassdcxqw111/jiuwei-canvas/main/web/dist-single/index.html 。（Actions 自动发布工作流文件因 GitHub App 无 workflow 权限未能推送，本地备在 `jiuwei-canvas/.github/workflows/pages.yml`，需要时由仓库主人在网页端新建该文件即可切换 Source 为 GitHub Actions。）相对路径 `base: './'`，子路径托管不用改配置。

切换方法：三处是同一份代码、同一套数据格式。在一处点「导出」拿 JSON，到另一处点「导入」即可搬家（媒体本体存在浏览器 IndexedDB，不随 JSON 走，见下）。

## 功能

- **画布**：React Flow（@xyflow/react，MIT）底座；文本/图片/视频/音频/资产五类节点；连线恒定线宽（`non-scaling-stroke`）+ 箭头，缩多小都看得清；全景/泳道两种布局；小地图、缩放、框选多选、网格吸附、连线改接、连接校验（禁自连/重复连）。
- **懒人入口**：一问一答访谈（想法→题材→主角→冲突→规模→结局）→ 决策卡 → 一键铺画布（立项→角色资产→分镜→生图→视频→配音）。接了对话 API 时决策卡由 AI 生成，没接用本地模板并如实标注。
- **画风库 24 种**：与九尾空间同一份数据（`src/data/styles.ts` 自空间版 `styleLibrary.ts` 迁移），锚点句/负面词/一致性难度/糊脸风险齐全；生图自动带锚点、避负面。
- **API 通道**：对话/生图/生视频/配音四通道供应商预设（智谱、OpenRouter、Kilo 免 Key、Groq、硅基流动、百炼、魔搭、Pollinations、Agnes、Cloudflare、自定义 OpenAI 兼容）。Key 只填在设置页、只存浏览器 localStorage，绝不进代码/仓库/导出文件。2027-01-02 实测：智谱/硅基/百炼/Groq/OpenRouter/Kilo/Pollinations 的 `/models` 均返回 CORS 允许头，浏览器可直连；其余标「待实测」，设置页点「测试直连」当场验，不通如实提示需代理。生视频/配音本版先做配置与连通测试，异步生成待接（节点上会如实报错，不假装）。
- **运行**：单节点 AI 生成（文本/资产走对话通道，生图走生图通道）；「运行整链」按拓扑序逐个跑，失败原因写回节点。
- **本地持久化**：项目/节点/连线存 IndexedDB 自动保存；媒体是 Blob 存 IndexedDB、显示用 objectURL，绝不 base64 塞进状态。多项目切换/新建/删除。
- **导入导出**：导出 `jiuwei-web` JSON（不含 Key、不含媒体本体）；导入兼容本格式、通用 `{nodes,edges}`、空间版风格 `{project,nodes,edges}` / `{data:{nodes,edges}}`，未知节点类型降级为文本节点，悬空连线自动丢弃。

## 与空间版数据互通

- 画风库同一份定义，风格名/锚点/负面词两边一致。
- 网页版导出 JSON 可按上表形状导入；空间版项目若导出为 `{project:{name,styleName},nodes:[{id,position,data:{kind,title,content,status}}],edges:[{source,target}]}` 形状即可直接导入网页版。媒体文件需另行搬运后在节点上重新上传（JSON 里只有本机 mediaId）。
- Key 不互通：两边各自填，网页版只存本机浏览器。

## 借鉴的开源做法（只学架构/交互，不抄受限代码）

- **React Flow / xyflow（MIT）官方示例与性能实践**：`nodeTypes`/`edgeTypes` 模块级定义、节点组件 `memo`、只渲染视口内元素（`onlyRenderVisibleElements`）、连接校验 `isValidConnection`、连线改接 `onReconnect`、MiniMap/Controls/Background。
- **ComfyUI 前端 / litegraph（节点画布 UX）**：Ctrl+F 查找节点跳转、右键菜单加节点/运行/删除、删中间节点时连线自动绕接（keep links）、按类型分色、整链按拓扑序队列运行、泳道分组整理。
- **tldraw / Excalidraw（只学架构，不用其代码与许可证受限部分）**：本地优先持久化、键盘优先（撤销/重做/复制粘贴/复制一份）、JSON 导入导出即搬家。
- 明确排除：tldraw（源码可用但商用需授权）、Excalidraw（整包应用非节点底座）——与此前调研结论一致。

## 开发

```bash
npm install
npm run dev          # 开发
npm run build        # dist/ 静态产物（代码分割：flow 独立 chunk）
npm run build:single # dist-single/index.html 单文件版
```

## 安全口径

- 代码与仓库零 Key、零凭据；供应商预设只有公开接口地址与模型名。
- 免 Key 通道（Kilo/Pollinations）部分免费模型可能记录提示词，只跑不敏感的活。
- 不绑卡、不实名：托管只用免费静态托管或本地。
