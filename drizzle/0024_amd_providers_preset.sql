ALTER TABLE jj_api_providers ADD COLUMN note TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled, note)
SELECT 'chat', 'AMD Token Factory', 'https://developer.amd.com.cn/radeon/api/v1', '', 'DeepSeek-V4.1-Flash', '["DeepSeek-V4.1-Flash","DeepSeek-V4-Flash","GLM-5.3-Flash","Qwen4-35B-A3B","Qwen3.8-27B","MiMo-V2.6-Flash","Hy4.1-flash","Gemma-4-31B-IT","Muse-Glimmer-1.5-30B"]', COALESCE((SELECT sort_order FROM jj_api_providers WHERE channel = 'chat' AND base_url LIKE '%open.bigmodel.cn%' ORDER BY sort_order ASC, id ASC LIMIT 1), -1) + 1, 1, '每天免费 $5、北京时间 0 点重置、60 次/分钟。Key 留空待本人粘贴，填好后自动参与故障转移（排在智谱之后、A6API 之前）；没填 Key 时自动跳过，不挡后面的供应商。'
WHERE NOT EXISTS (SELECT 1 FROM jj_api_providers WHERE channel = 'chat' AND base_url LIKE '%developer.amd.com.cn%');
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled, note)
SELECT 'video', 'AMD 创意工场 MiniMax-H3', 'https://creative.oneclickamd.ai', '', 'MiniMax-H3', '["MiniMax-H3"]', COALESCE((SELECT sort_order FROM jj_api_providers WHERE channel = 'video' AND base_url LIKE '%open.bigmodel.cn%' ORDER BY sort_order ASC, id ASC LIMIT 1), -1) + 1, 1, '首登送 100 积分、每日签到 20 积分、5 秒视频扣 6 积分、结果保留 7 天。与对话通道是两把不同的 Key，留空待本人粘贴，填好后自动参与故障转移（排在智谱 cogvideox-flash 之后）；没填 Key 时自动跳过。'
WHERE NOT EXISTS (SELECT 1 FROM jj_api_providers WHERE channel = 'video' AND base_url LIKE '%creative.oneclickamd.ai%');
