// 镜界画布进阶版 · 作者：九尾 · V1.1.0（2026-11-21）
// 数据表：表名统一带 jj_ 前缀，项目、节点、连线、对话都只存这里。
// 导演台的数据表（dd_ 前缀）见 directorSchema.ts，由本文件一并导出。


import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const jjProjects = sqliteTable("jj_projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  lastOpenedAt: integer("last_opened_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Soft delete: set when the user deletes the project; the row, its nodes,
  // edges and media stay in place until permanent deletion, so a deleted
  // project can be restored from the trash.
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

export const jjNodes = sqliteTable("jj_nodes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .references(() => jjProjects.id),
  kind: text("kind", {
    enum: ["text", "image", "video", "audio", "stage3d", "search"],
  }).notNull(),
  x: real("x").notNull().default(0),
  y: real("y").notNull().default(0),
  w: real("w").notNull().default(300),
  h: real("h").notNull().default(200),
  z: integer("z").notNull().default(0),
  title: text("title").notNull().default(""),
  prompt: text("prompt").notNull().default(""),
  content: text("content").notNull().default(""),
  blobKey: text("blob_key"),
  mimeType: text("mime_type"),
  status: text("status", {
    enum: ["idle", "generating", "done", "error"],
  })
    .notNull()
    .default("idle"),
  statusNote: text("status_note").notNull().default(""),
  settingsJson: text("settings_json").notNull().default("{}"),
  /* 导演台节点导出存档 (kind "stage3d", owner 2026-11-18): same
     contract as the main canvas's assets.desk_exports_json — the
     desk's exported video (max 1) and screenshots (max 3) live ON
     the node: { videoKey: string|null, shotKeys: string[] }. */
  deskExportsJson: text("desk_exports_json").notNull().default("{}"),
  genSeconds: real("gen_seconds"),
  /* 第三批开源借鉴升级（2026-12-31，只做加法、旧行全兼容）：
     timeline_order = 时间线/分镜手动排序（空 = 未排，按连线拓扑）；
     group_id = 所属节点分组（空 = 未分组）；favorite/tags_json =
     资产库收藏与标签。都不改节点原有内容/位置/连线。 */
  timelineOrder: real("timeline_order"),
  groupId: integer("group_id"),
  favorite: integer("favorite").notNull().default(0),
  tagsJson: text("tags_json").notNull().default("[]"),
  /* 画布专业版升级（2027-01-02，迁移 0043，只做加法）：locked=
     锁定位置（不可拖/拉伸）；color=节点颜色标记（空=默认）；
     collapsed=节点折叠只显标题；run_hash/run_at=上次成功运行的
     输入哈希快照（只重跑变化用，空=从未记录）。 */
  locked: integer("locked").notNull().default(0),
  color: text("color").notNull().default(""),
  collapsed: integer("collapsed").notNull().default(0),
  runHash: text("run_hash").notNull().default(""),
  runAt: integer("run_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 节点分组/帧（2026-12-31 第三批升级，借鉴 ComfyUI 分组与
   tldraw 帧的设计，只学设计自研）：项目内分组框，命名/改色/
   折叠；成员关系记在 jj_nodes.group_id，解散只清成员标记、
   不删不移节点。 */
export const jjNodeGroups = sqliteTable("jj_node_groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .references(() => jjProjects.id),
  name: text("name").notNull().default("分组"),
  color: text("color").notNull().default("#5ea9b8"),
  collapsed: integer("collapsed").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const jjEdges = sqliteTable("jj_edges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .references(() => jjProjects.id),
  fromNodeId: integer("from_node_id").notNull(),
  toNodeId: integer("to_node_id").notNull(),
  /* 连线标签与样式（迁移 0043）：label 双击连线编辑；
     style_json={dash,color,width,flow,arrow}，空对象=默认明显样式。 */
  label: text("label").notNull().default(""),
  styleJson: text("style_json").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const jjChatMessages = sqliteTable("jj_chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /* 对话归属（2026-11-24 分家）：canvas = 画布内对话面板，
     portal = 门户首页「九尾Agent」对话区。两边各存各的、互不串；
     迁移 0010 给旧行默认 canvas（历史记录留在画布那边，首页从
     空白开始——使用者拍板）。 */
  scope: text("scope", { enum: ["canvas", "portal"] })
    .notNull()
    .default("canvas"),
  /* 所属会话（迁移 0031 多会话）：旧消息按 scope 迁入各自的
     「历史对话」默认会话；新消息恒带 conversation_id。 */
  conversationId: integer("conversation_id"),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  text: text("text").notNull(),
  /* Reply state for the 「自己的 Muse」 path: that reply is written
   * back asynchronously by the the deployer's assistant (jjSaveChatReply),
   * so its row starts "pending" and lands "done" / "failed". The
   * built-in 画布 Muse path answers inside the send call and its
   * rows are born "done". */
  state: text("state", { enum: ["done", "pending", "failed"] })
    .notNull()
    .default("done"),
  /* Chat attachments (: 对话里能上传文件）: JSON array
   * of {blobKey, name, mime, size}; bytes live in blob storage. */
  attachmentsJson: text("attachments_json").notNull().default("[]"),
  /* 最近一次进度更新（迁移 0022）：pending 长任务每次
     jjUpdateChatProgress 都刷新它，jjChatList 据此判断任务是否
     卡死（20 分钟无进展自动结束并说明，不再无限 pending）。
     0 = 从未更新过，按 createdAt 算。 */
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 九尾空间 · 技能存放（2026-11-24 按使用者要求新增）：存放影像制作
   的 skill 条目——名称、分类、简介与正文（提示词 / 流程文本），由
   使用者在「九尾空间」页里自己增删改，首页「九尾数据」只统计条数。 */
/* 对话会话（2027-01-01 多会话升级）：每个 scope（canvas/portal）
   下多个会话，严格分开。标题首条用户消息自动生成可改；置顶、
   每会话独立设置（模型/勾选技能/搜索开关）、长对话摘要压缩
   （summary + summary_upto_id）都存这里。空会话不落库——新建
   先是页面本地空白，第一条消息发送时才建行。 */
export const jjChatConversations = sqliteTable("jj_chat_conversations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scope: text("scope", { enum: ["canvas", "portal"] })
    .notNull()
    .default("canvas"),
  title: text("title").notNull().default(""),
  pinned: integer("pinned").notNull().default(0),
  model: text("model").notNull().default("canvas"),
  extModel: text("ext_model").notNull().default(""),
  skillIdsJson: text("skill_ids_json").notNull().default("[]"),
  searchEnabled: integer("search_enabled").notNull().default(1),
  summary: text("summary").notNull().default(""),
  summaryUptoId: integer("summary_upto_id").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
});

export const jjSkills = sqliteTable("jj_skills", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  category: text("category").notNull().default(""),
  description: text("description").notNull().default(""),
  content: text("content").notNull().default(""),
  /* 启用开关（2026-11-24 指令库改版）：1 = 启用，九尾Agent 对话时
     会把这条技能的正文当指令用；0 = 停用，只存不用。旧行迁移时
     默认 1（保持原有「存了就能用」的行为）。 */
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 外部模型设置（2026-11-24 按使用者要求新增）：OpenAI 兼容接口的
   四条通道——对话（chat）、生图（image）、生视频（video）、配音
   （voice，2026-11-24 晚续加，迁移 0014）——各自一份接口地址 /
   API Key / 模型名。整表只用一行（id=1），没有这一行时各字段按
   空处理。Key 只存服务端：读取动作只回「有没有 Key + 末 4 位」，
   永不回传 Key 全文。
   2026-11-24 续：每条通道再加一份「勾选清单」（*_models_json，
   JSON 字符串数组，迁移 0012）——使用者在设置页加载出的模型列表
   里勾选的常用模型，逐个出现在对话 / 节点的模型下拉里供外部随时
   切换；清单为空时下拉回落到上面单个 model 字段（原行为）。 */
export const jjApiSettings = sqliteTable("jj_api_settings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  chatBaseUrl: text("chat_base_url").notNull().default(""),
  chatApiKey: text("chat_api_key").notNull().default(""),
  chatModel: text("chat_model").notNull().default(""),
  chatModelsJson: text("chat_models_json").notNull().default("[]"),
  imageBaseUrl: text("image_base_url").notNull().default(""),
  imageApiKey: text("image_api_key").notNull().default(""),
  imageModel: text("image_model").notNull().default(""),
  imageModelsJson: text("image_models_json").notNull().default("[]"),
  videoBaseUrl: text("video_base_url").notNull().default(""),
  videoApiKey: text("video_api_key").notNull().default(""),
  videoModel: text("video_model").notNull().default(""),
  videoModelsJson: text("video_models_json").notNull().default("[]"),
  voiceBaseUrl: text("voice_base_url").notNull().default(""),
  voiceApiKey: text("voice_api_key").notNull().default(""),
  voiceModel: text("voice_model").notNull().default(""),
  voiceModelsJson: text("voice_models_json").notNull().default("[]"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export * from "./directorSchema";

/* Take 定版（2026-12-31 第二批升级，借鉴 BeatDesign Takes / InvokeAI
   生成快照的设计）：图片/视频/音频节点重新生成前，当前结果自动存为
   一个 Take（媒体键 + 当时提示词 + 模型 + 时间），不覆盖丢失。
   节点主显示（jj_nodes.blob_key）始终是当前选中的那一版，is_final=1
   的 Take 是定版——下游引用、分镜表与导出读的都是节点主显示，所以
   切换定版即同步更换。存量节点现有结果在首次列 Take / 重新生成时
   视为 Take 1 补档，不丢数据。 */
export const jjNodeTakes = sqliteTable("jj_node_takes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  nodeId: integer("node_id")
    .notNull()
    .references(() => jjNodes.id),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type"),
  prompt: text("prompt").notNull().default(""),
  model: text("model").notNull().default(""),
  note: text("note").notNull().default(""),
  isFinal: integer("is_final").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 角色锁定包（2026-12-31 第二批升级，借鉴 OpenStudio Subject Lock /
   Toonflow 角色资产 / IP-Adapter 参考类型的设计）：空间级、跨项目
   复用。参考图组存 blob 键清单（上传或从图片节点选取，共享键不复制
   字节）；6 层外观锁词 + 负面词 + 参考类型（face/subject/style）+
   锁定强度（weak/medium/strong）。插入画布为带 characterPackId
   设置的文本节点，连线或 @ 引用到生成节点时自动注入锁词与参考图。
   删除角色包不影响已生成结果。 */
export const jjCharacterPacks = sqliteTable("jj_character_packs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  refType: text("ref_type", { enum: ["face", "subject", "style"] })
    .notNull()
    .default("subject"),
  lockStrength: text("lock_strength", {
    enum: ["weak", "medium", "strong"],
  })
    .notNull()
    .default("medium"),
  face: text("face").notNull().default(""),
  hair: text("hair").notNull().default(""),
  features: text("features").notNull().default(""),
  body: text("body").notNull().default(""),
  outfit: text("outfit").notNull().default(""),
  signature: text("signature").notNull().default(""),
  negative: text("negative").notNull().default(""),
  imagesJson: text("images_json").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 批量队列（2026-12-31 第二批升级，借鉴 InvokeAI/ComfyUI 队列状态机
   与 ArcReel 成本台账的设计）：任务服务端持久化，刷新不丢；执行由
   画布客户端按并发上限驱动现有生成动作，状态回写这里。est_yuan 是
   入队时按单价表算的预计费用（元），price_note 写明口径。 */
export const jjBatchTasks = sqliteTable("jj_batch_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  batchId: text("batch_id").notNull(),
  projectId: integer("project_id").notNull(),
  nodeId: integer("node_id").notNull(),
  nodeTitle: text("node_title").notNull().default(""),
  kind: text("kind").notNull().default(""),
  channel: text("channel").notNull().default(""),
  model: text("model").notNull().default(""),
  status: text("status", {
    enum: ["queued", "running", "done", "failed", "cancelled", "skipped"],
  })
    .notNull()
    .default("queued"),
  error: text("error").notNull().default(""),
  estYuan: real("est_yuan").notNull().default(0),
  priceNote: text("price_note").notNull().default(""),
  /* 队列升级（迁移 0043）：priority 插队（大者先跑）；
     input_hash 入队时输入哈希；note 跳过/中断说明；
     started/finished 耗时统计。 */
  priority: integer("priority").notNull().default(0),
  inputHash: text("input_hash").notNull().default(""),
  note: text("note").notNull().default(""),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 批量预估单价表（可编辑）：model_pattern 与节点实际模型名做包含
   匹配（不分大小写，先命中先算）；unit 取 per_image（元/张）、
   per_kchar（元/千字符，按台词字数）、per_second（元/秒，按节点
   时长）、free（免费）、quota（走 Muse 额度，不计元）。首次读取
   时按使用者已接通道的已知单价预置。 */
export const jjPriceRules = sqliteTable("jj_price_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  modelPattern: text("model_pattern").notNull(),
  unit: text("unit", {
    enum: ["per_image", "per_kchar", "per_second", "free", "quota"],
  })
    .notNull()
    .default("per_image"),
  priceYuan: real("price_yuan").notNull().default(0),
  note: text("note").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 多供应商（2026-12-31 使用者选定智谱一把 Key 接三通道）：
   每条通道可存多个供应商配置（名称/地址/Key/模型/勾选清单），
   按 sort_order 启用顺序请求，429/5xx/超时自动切下一供应商。
   迁移 0023 把原 jj_api_settings 四通道现存配置种为各通道第一个
   供应商，不丢设置；旧表保留作兼容回落。Key 只存服务端。 */
/* 配音取回缓存（2026-12-31）：ctx.blobs 没有读字节接口，agent
   合成成片需要把节点音频取回本地。jjGenerateAudio 成功时把
   音频字节副本（base64，上限 12MB，超限不缓存并在节点注明）
   存这里，jjGetNodeMedia 按 nodeId 只读返回。blob_key 对不上
   当前节点媒体时视为无缓存（如实报错，不返回旧音频冒充）。 */
export const jjNodeAudioCache = sqliteTable("jj_node_audio_cache", {
  nodeId: integer("node_id")
    .primaryKey()
    .references(() => jjNodes.id),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type").notNull().default("audio/mpeg"),
  dataBase64: text("data_base64").notNull(),
  sizeBytes: integer("size_bytes").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const jjApiProviders = sqliteTable("jj_api_providers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channel: text("channel", {
    enum: ["chat", "image", "video", "voice"],
  }).notNull(),
  name: text("name").notNull().default(""),
  baseUrl: text("base_url").notNull().default(""),
  apiKey: text("api_key").notNull().default(""),
  model: text("model").notNull().default(""),
  modelsJson: text("models_json").notNull().default("[]"),
  sortOrder: integer("sort_order").notNull().default(0),
  enabled: integer("enabled").notNull().default(1),
  /* 免Key供应商（迁移 0038，Kilo Gateway）：1 = 请求绝不带
     Authorization 头（即使误存了 Key 也不带，假 Key 反而 401），
     且不因缺 Key 被故障转移跳过。fallback_only=1 = 兜底专用：
     常规队列全部失败后才试它，绝不提前（防提示词泄露到
     免Key免费模型）；钉住供应商时直达、不受兜底限制。 */
  keyless: integer("keyless").notNull().default(0),
  fallbackOnly: integer("fallback_only").notNull().default(0),
  /* 备注（迁移 0024，AMD 预置时新增）：额度/积分口径等说明文字，
     设置页供应商行下显示；预置供应商 Key 留空时也在这里写清
     「填好后自动参与故障转移」。 */
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
});

/* 搜索通道（2026-12-31 使用者要求「接成九尾搜索通道，真调用」）：
   第五条通道，与对话/生图/生视频/配音四条 OpenAI 兼容通道分开存，
   不进 jj_api_providers（那 22 家供应商的顺序与 Key 一律不动）。
   整表只用一行（id=1）：Keenable 预设地址 + 使用者本人粘贴的 Key。
   Key 只存服务端，读取动作只回 hasKey + 末 4 位，永不回传全文、
   不写日志。Key 为空时搜索走免 Key 公共端点（限速档）。 */
export const jjSearchSettings = sqliteTable("jj_search_settings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  baseUrl: text("base_url").notNull().default("https://api.keenable.ai"),
  apiKey: text("api_key").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
});

/* 懒人模式 / 一键漫剧托管（2027-01-01）：只存流水线编排状态，
   剧本、资产、分镜、图片、视频、配音与成片全部仍是原有
   jj_projects / jj_nodes / jj_edges 节点，画布与懒人模式共用同一份
   数据。status/stage/progress 供关页面后回来续看；两个审核关分别
   落 waiting_image_review 与 waiting_publish_review，绝不自动发布。 */
export const jjLazyRuns = sqliteTable("jj_lazy_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .references(() => jjProjects.id),
  title: text("title").notNull().default(""),
  story: text("story").notNull().default(""),
  configJson: text("config_json").notNull().default("{}"),
  status: text("status", {
    enum: [
      "draft",
      "running",
      "waiting_image_review",
      "waiting_publish_review",
      "completed",
      "failed",
      "paused",
    ],
  })
    .notNull()
    .default("draft"),
  stage: text("stage", {
    enum: [
      "outline",
      "script",
      "assets",
      "storyboard",
      "images",
      "image_review",
      "video",
      "voice",
      "subtitle",
      "compose",
      "compliance",
      "publish",
      "done",
    ],
  })
    .notNull()
    .default("outline"),
  progress: integer("progress").notNull().default(0),
  message: text("message").notNull().default(""),
  error: text("error").notNull().default(""),
  currentEpisode: integer("current_episode").notNull().default(1),
  totalEpisodes: integer("total_episodes").notNull().default(1),
  skillIdsJson: text("skill_ids_json").notNull().default("[]"),
  costJson: text("cost_json").notNull().default("{}"),
  complianceJson: text("compliance_json").notNull().default("[]"),
  publishJson: text("publish_json").notNull().default("{}"),
  stateJson: text("state_json").notNull().default("{}"),
  finalNodeId: integer("final_node_id"),
  taskId: text("task_id").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 懒人合成素材缓存（迁移 0030）：特权调用的文件系统互不共享
   （沙箱实测写完下一调用 ENOENT），逐镜视频/配音字节改存这里
   分块 base64，合成时一次传给 ffmpeg 特权调用、成片字节直接
   回传。生成完成时顺手缓存，页面「补传素材」也写这里。 */
export const jjLazyMediaCache = sqliteTable(
  "jj_lazy_media_cache",
  {
    nodeId: integer("node_id").notNull(),
    offset: integer("offset").notNull(),
    dataBase64: text("data_base64").notNull(),
    mimeType: text("mime_type").notNull().default(""),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(new Date(0)),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.offset] })],
);

/* 学习中心（2027-01-01）：学过的主题/仓库记录。只读学习公开
   资料，产出要点/许可证审计/用途/技能草稿/升级方案；列表只拉
   标题计数，点开才拉正文。 */
export const jjLearningRecords = sqliteTable("jj_learning_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  input: text("input").notNull().default(""),
  sourceUrl: text("source_url").notNull().default(""),
  sourcesJson: text("sources_json").notNull().default("[]"),
  pointsJson: text("points_json").notNull().default("[]"),
  licenseJson: text("license_json").notNull().default("{}"),
  usageJson: text("usage_json").notNull().default("[]"),
  skillDraftJson: text("skill_draft_json").notNull().default("{}"),
  upgradeJson: text("upgrade_json").notNull().default("[]"),
  savedSkillId: integer("saved_skill_id"),
  upgradeSaved: integer("upgrade_saved").notNull().default(0),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
});

/* 代码升级请求（2027-01-01）：空间内发起、Muse 代理后台改代码
   构建审计发布，状态与结果回填这里，用户不用回聊天。 */
export const jjUpgradeRequests = sqliteTable("jj_upgrade_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  request: text("request").notNull().default(""),
  source: text("source").notNull().default("manual"),
  recordId: integer("record_id"),
  status: text("status", { enum: ["queued", "running", "done", "failed", "cancelled"] }).notNull().default("queued"),
  step: text("step").notNull().default(""),
  result: text("result").notNull().default(""),
  error: text("error").notNull().default(""),
  taskId: text("task_id").notNull().default(""),
  countsBefore: text("counts_before").notNull().default(""),
  countsAfter: text("counts_after").notNull().default(""),
  reportToken: text("report_token").notNull().default(""),
  versionBefore: text("version_before").notNull().default(""),
  versionAfter: text("version_after").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
});

/* 画风实验室记录（2027-01-01）：A/B对比/一致性清单/复现测试/权利核查。 */
export const jjStyleLabRecords = sqliteTable("jj_style_lab_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["ab", "consistency", "repro", "rights"] }).notNull().default("ab"),
  title: text("title").notNull().default(""),
  dataJson: text("data_json").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
});

/* 提示词库/花园（2027-01-01，学习 prompt-optimizer 功能逻辑）：
   优化结果收藏、搜索、复用、导入导出。 */
export const jjPromptLibrary = sqliteTable("jj_prompt_library", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  category: text("category").notNull().default("通用写作"),
  original: text("original").notNull().default(""),
  optimized: text("optimized").notNull().default(""),
  favorite: integer("favorite").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
});

/* 懒人整集合成分段缓存（2027-01-01 修 frame too large）：
   逐镜段合成结果分块存这里，合成可续跑——每次动作调用只编
   几镜（动作 120 秒上限装不下整集串行编码），全部段齐后
   树形拼接成整集并清掉本集段行。chunk_offset=-1 是完成
   标记行，data_base64 存 JSON {len,src} 校验完整性与素材
   指纹（素材换了自动重编该镜）。 */
export const jjLazyComposeSegments = sqliteTable(
  "jj_lazy_compose_segments",
  {
    runId: integer("run_id").notNull(),
    episode: integer("episode").notNull(),
    shotIndex: integer("shot_index").notNull(),
    chunkOffset: integer("chunk_offset").notNull(),
    dataBase64: text("data_base64").notNull().default(""),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(new Date(0)),
  },
  (t) => [
    primaryKey({
      columns: [t.runId, t.episode, t.shotIndex, t.chunkOffset],
    }),
  ],
);

/* 选题库（2027-01-01 短剧五缺口）：Keenable 搜索榜单/热点进池，
   标注热度与改编难度，导演代理选题从池里选。只借题材类型，
   不借具体作品，无授权 IP 不碰。 */
export const jjTopicPool = sqliteTable("jj_topic_pool", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  genre: text("genre").notNull().default(""),
  source: text("source").notNull().default(""),
  sourceUrl: text("source_url").notNull().default(""),
  heat: integer("heat").notNull().default(0),
  difficulty: text("difficulty").notNull().default("中"),
  difficultyNote: text("difficulty_note").notNull().default(""),
  hook: text("hook").notNull().default(""),
  picked: integer("picked").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(new Date(0)),
});

/* 制作升级包记录（2027-01-01，6 项可升级项升进九尾）：
   设定图模板版本/定妆选型/场景四视角包/方位锚点/后期工序/
   素材版本/额度台账/试产门禁等编排记录统一落这里，kind 区分，
   data_json 存结构化明细。产物本身仍是原有 jj_nodes/jj_edges/
   jj_character_packs 行，本表只记版本、选型、台账与门禁状态，
   不改存量项目/节点/供应商/技能。 */
export const jjKitRecords = sqliteTable("jj_kit_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  title: text("title").notNull().default(""),
  projectId: integer("project_id"),
  dataJson: text("data_json").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
});

/* 我的画布模板（2027-01-02，迁移 0043）：把多选节点存为可复用
   模板（种类/标题/提示词/正文/设置/尺寸/相对位置/内部连线，
   不带媒体字节），空间级跨项目复用。 */
export const jjCanvasTemplates = sqliteTable("jj_canvas_templates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().default(""),
  dataJson: text("data_json").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(new Date(0)),
});
