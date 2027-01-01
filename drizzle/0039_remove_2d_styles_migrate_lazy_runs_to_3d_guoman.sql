UPDATE jj_nodes SET content = replace(content, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), prompt = replace(prompt, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), prompt = replace(prompt, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), prompt = replace(prompt, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), prompt = replace(prompt, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), prompt = replace(prompt, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), prompt = replace(prompt, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, '2D国风动态漫', '3D国漫'), prompt = replace(prompt, '2D国风动态漫', '3D国漫')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET content = replace(content, '2D国风', '3D国漫'), prompt = replace(prompt, '2D国风', '3D国漫')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET settings_json = replace(settings_json, '"styleCard":"动态漫"', '"styleCard":"国漫"')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET settings_json = replace(settings_json, '"styleCard":"二次元"', '"styleCard":"国漫"')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET settings_json = replace(settings_json, '"styleCard":"水墨"', '"styleCard":"国漫"')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET settings_json = replace(settings_json, '"styleCard":"Q版"', '"styleCard":"国漫"')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET settings_json = replace(settings_json, '"styleCard":"日系"', '"styleCard":"国漫"')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_nodes SET settings_json = replace(settings_json, '"styleCard":"韩漫"', '"styleCard":"国漫"')
WHERE project_id IN (SELECT project_id FROM jj_lazy_runs WHERE config_json LIKE '%"style":"2D国风"%'  OR config_json LIKE '%"style":"日系"%'  OR config_json LIKE '%"style":"韩漫"%'  OR config_json LIKE '%"style":"水墨"%' );
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), hair = replace(hair, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), features = replace(features, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), body = replace(body, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), outfit = replace(outfit, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), signature = replace(signature, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), negative = replace(negative, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), hair = replace(hair, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), features = replace(features, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), body = replace(body, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), outfit = replace(outfit, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), signature = replace(signature, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), negative = replace(negative, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), hair = replace(hair, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), features = replace(features, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), body = replace(body, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), outfit = replace(outfit, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), signature = replace(signature, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), negative = replace(negative, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), hair = replace(hair, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), features = replace(features, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), body = replace(body, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), outfit = replace(outfit, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), signature = replace(signature, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), negative = replace(negative, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), hair = replace(hair, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), features = replace(features, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), body = replace(body, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), outfit = replace(outfit, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), signature = replace(signature, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), negative = replace(negative, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), hair = replace(hair, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), features = replace(features, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), body = replace(body, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), outfit = replace(outfit, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), signature = replace(signature, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩'), negative = replace(negative, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '2D国风动态漫', '3D国漫'), hair = replace(hair, '2D国风动态漫', '3D国漫'), features = replace(features, '2D国风动态漫', '3D国漫'), body = replace(body, '2D国风动态漫', '3D国漫'), outfit = replace(outfit, '2D国风动态漫', '3D国漫'), signature = replace(signature, '2D国风动态漫', '3D国漫'), negative = replace(negative, '2D国风动态漫', '3D国漫');
--> statement-breakpoint
UPDATE jj_character_packs SET face = replace(face, '2D国风', '3D国漫'), hair = replace(hair, '2D国风', '3D国漫'), features = replace(features, '2D国风', '3D国漫'), body = replace(body, '2D国风', '3D国漫'), outfit = replace(outfit, '2D国风', '3D国漫'), signature = replace(signature, '2D国风', '3D国漫'), negative = replace(negative, '2D国风', '3D国漫');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '动态漫，粗线条，强对比光影，剪影清晰，速度线，饱和色彩，轮廓锐利，关键帧构图', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '二次元，细线条，柔和光影，大眼比例，清透色彩，发丝分组，瞳孔高光，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '水墨国风，飞白笔触，大面积留白，墨色层次，宣纸质感，淡彩点缀，轮廓写意，远山虚化', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, 'Q版画风，三头身比例，圆润轮廓，粗线条，明亮色彩，夸张表情，柔和光影，简化背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '日系动画，赛璐璐上色，细线条，清透光影，发丝分组，瞳孔高光，修长比例，干净背景', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '韩漫画风，修长比例，通透肤色，精致五官，细线条，柔和光影，唇色鲜明，干净轮廓', '3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"styleCard":"动态漫"', '"styleCard":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"styleCard\":\"动态漫\"', '\"styleCard\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"card":"动态漫"', '"card":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"card\":\"动态漫\"', '\"card\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"abCard":"动态漫"', '"abCard":""');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"abCard\":\"动态漫\"', '\"abCard\":\"\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '与「动态漫」接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）', '画风判断确定，跳过A/B对比不浪费额度');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"styleCard":"二次元"', '"styleCard":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"styleCard\":\"二次元\"', '\"styleCard\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"card":"二次元"', '"card":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"card\":\"二次元\"', '\"card\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"abCard":"二次元"', '"abCard":""');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"abCard\":\"二次元\"', '\"abCard\":\"\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '与「二次元」接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）', '画风判断确定，跳过A/B对比不浪费额度');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"styleCard":"水墨"', '"styleCard":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"styleCard\":\"水墨\"', '\"styleCard\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"card":"水墨"', '"card":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"card\":\"水墨\"', '\"card\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"abCard":"水墨"', '"abCard":""');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"abCard\":\"水墨\"', '\"abCard\":\"\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '与「水墨」接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）', '画风判断确定，跳过A/B对比不浪费额度');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"styleCard":"Q版"', '"styleCard":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"styleCard\":\"Q版\"', '\"styleCard\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"card":"Q版"', '"card":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"card\":\"Q版\"', '\"card\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"abCard":"Q版"', '"abCard":""');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"abCard\":\"Q版\"', '\"abCard\":\"\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '与「Q版」接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）', '画风判断确定，跳过A/B对比不浪费额度');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"styleCard":"日系"', '"styleCard":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"styleCard\":\"日系\"', '\"styleCard\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"card":"日系"', '"card":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"card\":\"日系\"', '\"card\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"abCard":"日系"', '"abCard":""');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"abCard\":\"日系\"', '\"abCard\":\"\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '与「日系」接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）', '画风判断确定，跳过A/B对比不浪费额度');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"styleCard":"韩漫"', '"styleCard":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"styleCard\":\"韩漫\"', '\"styleCard\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"card":"韩漫"', '"card":"国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"card\":\"韩漫\"', '\"card\":\"国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"abCard":"韩漫"', '"abCard":""');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"abCard\":\"韩漫\"', '\"abCard\":\"\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '与「韩漫」接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）', '画风判断确定，跳过A/B对比不浪费额度');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"style":"2D国风"', '"style":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"style\":\"2D国风\"', '\"style\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"choice":"2D国风"', '"choice":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"choice\":\"2D国风\"', '\"choice\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"style":"日系"', '"style":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"style\":\"日系\"', '\"style\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"choice":"日系"', '"choice":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"choice\":\"日系\"', '\"choice\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"style":"韩漫"', '"style":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"style\":\"韩漫\"', '\"style\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"choice":"韩漫"', '"choice":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"choice\":\"韩漫\"', '\"choice\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"style":"水墨"', '"style":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"style\":\"水墨\"', '\"style\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '"choice":"水墨"', '"choice":"3D国漫"');
--> statement-breakpoint
UPDATE jj_lazy_runs SET config_json = replace(config_json, '\"choice\":\"水墨\"', '\"choice\":\"3D国漫\"');
--> statement-breakpoint
UPDATE jj_lazy_runs
SET config_json = replace(replace(config_json, '2D国风动态漫', '3D国漫'), '2D国风', '3D国漫'),
    publish_json = replace(replace(publish_json, '2D国风动态漫', '3D国漫'), '2D国风', '3D国漫'),
    compliance_json = replace(compliance_json, '2D国风', '3D国漫'),
    message = replace(message, '2D国风', '3D国漫')
WHERE config_json LIKE '%2D国风%' OR publish_json LIKE '%2D国风%'
   OR compliance_json LIKE '%2D国风%' OR message LIKE '%2D国风%';
--> statement-breakpoint
UPDATE jj_lazy_runs
SET config_json = replace(replace(config_json, '\"abNeeded\":true', '\"abNeeded\":false'), '"abNeeded":true', '"abNeeded":false')
WHERE config_json LIKE '%\"abCard\":\"\"%' OR config_json LIKE '%"abCard":""%';
