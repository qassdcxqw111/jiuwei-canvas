// 3D 导演台数据表：表名带 dd_ 前缀，与画布的 jj_ 表完全分开。
// 一个场景行就是一个导演项目，`doc` 存完整场景 JSON（自定义结构，
// 灵感来自 kunpeng-director 的 DirectorSceneFile v2，但不等同于 v2）；
// dd_reports 存第一阶段来源调研报告的 markdown 文本，由 ddSeedContent
// 从包内文本写入。

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const ddScenes = sqliteTable("dd_scenes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  doc: text("doc").notNull(),
  /* Per-node independence (owner 2026-11-17): every director-desk
     node owns its OWN stage. A scene row stamped with the canvas
     asset id of a stage3d node belongs to that node alone — the desk
     opened from that node reads/writes only its own rows. NULL =
     the standalone desk pool (the header 「3D导演台」 switch), which
     is likewise walled off from every node's scenes. Rows stored
     before this column existed are NULL, so the owner's existing
     desk work stays with the standalone desk and every node starts
     from its own blank stage. */
  ownerAssetId: integer("owner_asset_id"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const ddReports = sqliteTable("dd_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
