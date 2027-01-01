/* 九尾风格库（2027-01-01，使用者：「九尾的风格也能自己选择
   包括懒人，去调研多种风格」）：画风实验室 / 懒人选择器 /
   画布单点生图 / 制作升级包共用同一份定义，前后端同源，
   避免各处各维护一份风格串。只学风格描述，不用具体作品 /
   IP / 工作室名做锚点（合家欢3D动画、田园手绘为中性改名）。
   24 种可选：16 种立体/写实类 + 8 种 2D 类（2027-01-01
   使用者拍板「2D类也纳入可选」）。2D 类进懒人/画风实验室/
   画布/换皮/升级包可选与 AI 自动选卡候选池，但默认仍
   3D国漫，无明确题材匹配时 AI 不默认选 2D。
   存量别名（赛博/国漫/半写实厚涂）只做查表映射，
   存量 run/项目的已存画风名不改写。 */

export type StyleMode = "manhua" | "short";

export interface StyleDef {
  name: string;
  category: string;
  genre: string;
  modes: StyleMode[];
  difficulty: string;
  blurRisk: string;
  freeFit: string;
  copyrightRisk: string;
  anchor: string;
  negative: string;
  swatch: string;
}

export const STYLE_LIBRARY: StyleDef[] = [
  {
    name: "3D国漫", category: "古风", genre: "武侠仙侠古装",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "中",
    freeFit: "高", copyrightRisk: "低",
    anchor: "3D国漫立体建模，精致角色建模体积光影，飘逸传统服饰，宏大古风场景云雾层次，电影级光影，成年面孔比例修长",
    negative: "平面插画，娃娃脸幼态，塑料低模感，硬线稿平涂，文字水印",
    swatch: "linear-gradient(135deg,#2b6f7e,#7fb069 55%,#e9c46a)",
  },
  {
    name: "半写实精致厚涂", category: "都市/古风", genre: "都市言情古风女主",
    modes: ["manhua", "short"], difficulty: "中高", blurRisk: "高",
    freeFit: "中", copyrightRisk: "低",
    anchor: "3D半写实国漫插画风，精致厚涂CG质感，真人立体骨相加二次元精致美化，成年面孔杏仁眼玻璃瞳，柔和腮红粉润唇，笔触融合无硬线稿，克制珠光柔光",
    negative: "平面二次元脸，娃娃脸，照片真人脸，塑料3D，满屏闪钻，网红同脸，文字水印",
    swatch: "linear-gradient(135deg,#e8b4b8,#f3d9cf 55%,#a8c3cf)",
  },
  {
    name: "写实真人感", category: "都市", genre: "都市短剧现实题材",
    modes: ["short"], difficulty: "高", blurRisk: "高",
    freeFit: "中", copyrightRisk: "中（肖像深伪须AI声明）",
    anchor: "写实真人感摄影，真实皮肤纹理保留毛孔，成年面孔自然五官，手机实拍轻微手抖感，柔和自然光，浅景深",
    negative: "过度磨皮，塑料皮肤，网红脸，幼态，动漫脸，文字水印",
    swatch: "linear-gradient(135deg,#3a3a3a,#8a7967 55%,#d9c7a7)",
  },
  {
    name: "都市言情柔光", category: "都市", genre: "豪门甜宠逆袭言情",
    modes: ["manhua", "short"], difficulty: "中高", blurRisk: "高",
    freeFit: "中", copyrightRisk: "低",
    anchor: "都市言情柔光半写实CG，精致雕塑感五官，细腻肌肤次表面散射，暖金水晶灯光与城市夜景霓虹，考究服装材质折光，成年男女主",
    negative: "廉价影楼感，过度磨皮，塑料脸，幼态，文字水印",
    swatch: "linear-gradient(135deg,#7a4a63,#d9a05b 55%,#f2e3c9)",
  },
  {
    name: "悬疑冷峻电影感", category: "悬疑", genre: "悬疑推理都市暗线",
    modes: ["manhua", "short"], difficulty: "高", blurRisk: "高",
    freeFit: "中", copyrightRisk: "低",
    anchor: "电影感写实摄影，蓝调低饱和，单侧硬光大面积暗部，胶片颗粒，雨夜逆光，成年面孔克制表演",
    negative: "明亮糖水色，动漫脸，过度磨皮，恐怖血腥特写，文字水印",
    swatch: "linear-gradient(135deg,#10151f,#33526b 55%,#8fb3c7)",
  },
  {
    name: "赛博朋克霓虹", category: "科幻", genre: "科幻都市未来探案",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "中",
    freeFit: "高", copyrightRisk: "低（避真实品牌标识）",
    anchor: "赛博朋克立体CG，蓝紫霓虹雨夜，义体与全息界面光影，高对比轮廓光，湿滑地面反射，成年角色",
    negative: "可读品牌文字，平面插画，低模塑料，幼态，水印",
    swatch: "linear-gradient(135deg,#0f0c29,#302b63 55%,#00f5d4)",
  },
  {
    name: "机甲硬表面", category: "科幻", genre: "机甲科幻冒险",
    modes: ["manhua"], difficulty: "中高", blurRisk: "低",
    freeFit: "中", copyrightRisk: "中（军事符号叠加有定性风险，避军装军衔）",
    anchor: "机甲硬表面3D渲染，金属装甲板件与液压结构，磨损划痕真实材质，体积光与尘埃，成年驾驶员",
    negative: "真实军徽标识，血腥，平面插画，玩具塑料感，文字水印",
    swatch: "linear-gradient(135deg,#23272e,#5b6672 55%,#c96f2e)",
  },
  {
    name: "蒸汽朋克", category: "科幻/冒险", genre: "冒险机械异世界",
    modes: ["manhua"], difficulty: "中", blurRisk: "中",
    freeFit: "高", copyrightRisk: "低",
    anchor: "蒸汽朋克3D渲染，黄铜齿轮铜管与蒸汽，维多利亚工业美学，暖色灯光，皮革金属材质，成年角色",
    negative: "现代电子屏，平面插画，幼态，文字水印",
    swatch: "linear-gradient(135deg,#3d2c1e,#a97c50 55%,#e0c084)",
  },
  {
    name: "暗黑哥特", category: "悬疑/奇幻", genre: "暗黑童话悬疑奇幻",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "中",
    freeFit: "高", copyrightRisk: "中（恐怖尺度克制）",
    anchor: "暗黑哥特3D渲染，深暗色调哥特建筑玫瑰窗，烛光冷月光对比，华丽暗纹服装，成年角色克制表情",
    negative: "血腥恐怖特写，幼态，廉价游戏CG，文字水印",
    swatch: "linear-gradient(135deg,#14101d,#4a2c4d 55%,#9a6a8a)",
  },
  {
    name: "合家欢3D动画", category: "治愈/喜剧", genre: "家庭温情喜剧萌宠",
    modes: ["manhua", "short"], difficulty: "低中", blurRisk: "低",
    freeFit: "高", copyrightRisk: "中（不用工作室名，造型自创）",
    anchor: "合家欢3D动画渲染，圆润造型次表面散射皮肤，全局光照暖黄灯光，柔软布料材质，成年角色比例不幼态，温馨场景",
    negative: "幼态大头娃娃脸，抄袭式造型，平面插画，文字水印",
    swatch: "linear-gradient(135deg,#e9a13b,#f4d35e 55%,#8ecae6)",
  },
  {
    name: "黏土定格", category: "治愈/喜剧", genre: "喜剧治愈反差萌",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "低",
    freeFit: "高", copyrightRisk: "低",
    anchor: "黏土定格动画质感，手工捏塑痕迹与指纹纹理，微缩布景实拍光影，圆润造型，成年角色",
    negative: "光滑塑料3D，写实真人脸，平面插画，文字水印",
    swatch: "linear-gradient(135deg,#c96f4a,#e9c46a 55%,#7fb069)",
  },
  {
    name: "立体纸雕", category: "治愈", genre: "治愈绘本成年叙事",
    modes: ["manhua"], difficulty: "低中", blurRisk: "低",
    freeFit: "高", copyrightRisk: "低",
    anchor: "立体纸雕多层纸张裁切堆叠，纤维纹理层间投影，暖光漫反射，低饱和配色，圆润造型",
    negative: "扁平插画，冷光锐边，高饱和，文字水印",
    swatch: "linear-gradient(135deg,#d8c3a5,#eae0d5 55%,#a3b18a)",
  },
  {
    name: "国风3D重彩", category: "古风", genre: "神话仙侠史诗",
    modes: ["manhua"], difficulty: "中高", blurRisk: "中",
    freeFit: "中", copyrightRisk: "低",
    anchor: "国风3D重彩渲染，石青石绿矿物色，华贵纹样与祥云装饰，庄严仪式感构图，立体建模体积光影，成年角色",
    negative: "平面壁画照抄，廉价插画，幼态，文字水印",
    swatch: "linear-gradient(135deg,#1d4e5f,#2a9d8f 55%,#e9c46a)",
  },
  {
    name: "硬派武侠3D", category: "古风/动作", genre: "武侠打斗江湖",
    modes: ["manhua"], difficulty: "中", blurRisk: "中",
    freeFit: "高", copyrightRisk: "低（打斗卸械不伤人）",
    anchor: "硬派武侠3D渲染，硬朗线条感建模，肌肉张力与衣料动态，强对比光影，成年侠客，兵器交击火星",
    negative: "血腥伤口，平面漫画格，幼态，文字水印",
    swatch: "linear-gradient(135deg,#2b2d42,#8d0801 55%,#e0aa3e)",
  },
  {
    name: "复古港风写实", category: "都市/年代", genre: "年代剧都市怀旧",
    modes: ["short"], difficulty: "高", blurRisk: "高",
    freeFit: "中", copyrightRisk: "中（避明星脸品牌）",
    anchor: "复古港风写实摄影，胶片颗粒暖黄霓虹，九十年代都市街景氛围，成年面孔自然妆发，浅景深",
    negative: "明星脸，品牌标识，过度磨皮，动漫脸，文字水印",
    swatch: "linear-gradient(135deg,#4a2c2a,#c1666b 55%,#e4b363)",
  },
  {
    name: "废土工业写实", category: "科幻/末世", genre: "末世废土冒险",
    modes: ["manhua", "short"], difficulty: "中高", blurRisk: "中",
    freeFit: "中", copyrightRisk: "中（暴力尺度克制）",
    anchor: "废土工业写实CG，锈蚀金属与尘土材质，低饱和灰黄色调，硬光长影，成年角色实用服装",
    negative: "血腥，军事标识，廉价游戏CG，文字水印",
    swatch: "linear-gradient(135deg,#3a352c,#8a7d5c 55%,#c96f2e)",
  },
  /* ---- 2D 类 8 种（2027-01-01 纳入可选，漫剧/短剧均可选；
     负面词按各卡自身，不含平面二维类禁令） ---- */
  {
    name: "水墨国风", category: "2D", genre: "古风江湖山水",
    modes: ["manhua", "short"], difficulty: "中高", blurRisk: "低",
    freeFit: "中", copyrightRisk: "低",
    anchor: "水墨国风平面绘画，宣纸留白，墨色浓淡干湿，成年人物修长比例，山水云雾层次，克制矿物色点缀",
    negative: "3D建模感，娃娃脸幼态，照片真人，满屏繁复，文字水印",
    swatch: "linear-gradient(135deg,#e8e4da,#9aa5a1 55%,#2f3e46)",
  },
  {
    name: "古风工笔", category: "2D", genre: "古装言情宫廷",
    modes: ["manhua", "short"], difficulty: "高", blurRisk: "低",
    freeFit: "中", copyrightRisk: "低",
    anchor: "古风工笔重彩，细线勾勒，矿物色平涂罩染，成年人物端庄仪态，纹样精细，绢本质感",
    negative: "塑料3D，幼态，粗糙涂抹，文字水印",
    swatch: "linear-gradient(135deg,#7f5539,#ddb892 55%,#606c38)",
  },
  {
    name: "港漫硬派", category: "2D", genre: "江湖都市硬派动作",
    modes: ["manhua", "short"], difficulty: "中高", blurRisk: "低",
    freeFit: "中", copyrightRisk: "低（打斗卸械不伤人）",
    anchor: "港漫硬派线条，强对比排线阴影，成年硬朗面孔，肌肉张力，城市江湖氛围，浓烈配色",
    negative: "血腥伤口，幼态，柔焦糖水色，文字水印",
    swatch: "linear-gradient(135deg,#1b263b,#e07a2f 55%,#f2e3c9)",
  },
  {
    name: "美式漫画", category: "2D", genre: "冒险都市英雄题材",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "低",
    freeFit: "高", copyrightRisk: "中（造型自创，不借具体角色）",
    anchor: "美式漫画墨线，分格叙事感，成年英雄比例，强明暗块面，网点质感，鲜明配色",
    negative: "抄袭式造型，幼态，照片真人，文字水印",
    swatch: "linear-gradient(135deg,#17365d,#c0392b 55%,#f4d35e)",
  },
  {
    name: "像素风", category: "2D", genre: "复古游戏感轻喜剧",
    modes: ["manhua", "short"], difficulty: "低中", blurRisk: "低",
    freeFit: "高", copyrightRisk: "低（不用具体游戏素材）",
    anchor: "像素艺术，清晰像素块，限定调色板，成年角色剪影可读，复古游戏场景层次，无抗锯齿糊边",
    negative: "高清写实，模糊像素，幼态大头，文字水印",
    swatch: "linear-gradient(135deg,#22223b,#4a4e69 55%,#9a8c98)",
  },
  {
    name: "田园手绘", category: "2D", genre: "乡村治愈生活流",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "低",
    freeFit: "中", copyrightRisk: "中（不用工作室名，造型自创）",
    anchor: "田园手绘动画质感，水彩背景，柔和线条，成年人物自然比例，乡村自然光，温暖生活气息",
    negative: "抄袭式造型，幼态，塑料3D，文字水印",
    swatch: "linear-gradient(135deg,#7fb069,#d9ed92 55%,#fefae0)",
  },
  {
    name: "日系赛璐璐", category: "2D", genre: "都市青春成年向",
    modes: ["manhua", "short"], difficulty: "中", blurRisk: "低",
    freeFit: "高", copyrightRisk: "中（造型自创）",
    anchor: "日系赛璐璐平涂，清晰线稿，两段阴影，成年人物比例，通透色彩，简洁背景层次",
    negative: "娃娃脸幼态，照片真人，厚涂油腻，文字水印",
    swatch: "linear-gradient(135deg,#a8dadc,#f1faee 55%,#e63946)",
  },
  {
    name: "韩漫条漫厚涂", category: "2D", genre: "都市言情条漫",
    modes: ["manhua", "short"], difficulty: "中高", blurRisk: "中",
    freeFit: "中", copyrightRisk: "低",
    anchor: "韩漫条漫厚涂，精致成年面孔，柔和渐变上色，细腻发丝高光，都市言情氛围，竖版构图",
    negative: "幼态，网红同脸，塑料3D，文字水印",
    swatch: "linear-gradient(135deg,#e8b4b8,#f7ede2 55%,#84a59d)",
  },
];

/* 存量别名：只查表，不改写已存名字。 */
const STYLE_ALIASES: Record<string, string> = {
  "赛博": "赛博朋克霓虹",
  "国漫": "3D国漫",
  "半写实厚涂": "半写实精致厚涂",
};

export function styleByName(name: string): StyleDef | undefined {
  const key = STYLE_ALIASES[name.trim()] ?? name.trim();
  return STYLE_LIBRARY.find((s) => s.name === key);
}

/* 2D 类子集与判定：注入负面词时 2D 风格不叠加平面禁令。 */
export const STYLE_2D_STYLES: StyleDef[] = STYLE_LIBRARY.filter(
  (s) => s.category === "2D",
);
export function is2DStyle(name: string): boolean {
  return styleByName(name)?.category === "2D";
}

export function stylesForMode(mode: StyleMode): StyleDef[] {
  return STYLE_LIBRARY.filter((s) => s.modes.includes(mode));
}

export const STYLE_CATEGORIES: string[] = [
  ...new Set(STYLE_LIBRARY.flatMap((s) => s.category.split("/"))),
];

/* 生效锚点：用户手写锚点优先；为空或还是别的风格的库锚点
   （换了风格没同步）时用当前风格的库锚点，保证注入的是
   所选风格的风格串而不是旧风格残留。 */
export function effectiveStyleAnchor(
  styleName: string,
  storedAnchor: string,
): string {
  const def = styleByName(styleName);
  const stored = storedAnchor.trim();
  if (!def) return stored;
  if (!stored) return def.anchor;
  if (stored === def.anchor) return stored;
  const isOtherLibraryAnchor = STYLE_LIBRARY.some(
    (s) => s.name !== def.name && s.anchor === stored,
  );
  return isOtherLibraryAnchor ? def.anchor : stored;
}
