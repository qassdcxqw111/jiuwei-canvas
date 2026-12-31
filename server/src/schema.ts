// 镜界画布进阶版 · 作者：九尾 · V1.1.0（2026-11-21）
// 数据表：表名统一带 jj_ 前缀，项目、节点、连线、对话都只存这里。
// 导演台的数据表（dd_ 前缀）见 directorSchema.ts，由本文件一并导出。


import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
    enum: ["text", "image", "video", "audio", "stage3d"],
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
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* 九尾空间 · 技能存放（2026-11-24 按使用者要求新增）：存放影像制作
   的 skill 条目——名称、分类、简介与正文（提示词 / 流程文本），由
   使用者在「九尾空间」页里自己增删改，首页「九尾数据」只统计条数。 */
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
    enum: ["queued", "running", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("queued"),
  error: text("error").notNull().default(""),
  estYuan: real("est_yuan").notNull().default(0),
  priceNote: text("price_note").notNull().default(""),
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
