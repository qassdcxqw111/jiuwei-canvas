// 镜界画布进阶版 · 宿主侧特权处理（部署时补齐）
//
// 资源包的 server/src/actions.ts 通过 @space/privileged 引用了两个
// 契约：probeVideoFile 与 readVideoChunk。视频生成任务只回传成片
// 文件在磁盘上的路径，服务端动作再经这两个契约把文件读进来：
// probeVideoFile 查文件大小并用 ffprobe 量分辨率（量不到时宽高
// 为 0，动作侧会自己解析 MP4 容器兜底）；readVideoChunk 按偏移
// 分块读文件内容（base64）。路径可以是绝对路径，也可以是相对
// 家目录的路径（如 workspace/xxx.mp4），在这里统一解析。

import { execFile } from "node:child_process";
import { mkdir, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const execFileAsync = promisify(execFile);

export const privileged = definePrivilegedContracts({
  probeVideoFile: {
    request: z.object({
      path: z.string().min(1).max(2000),
    }),
    response: z.object({
      size: z.number(),
      width: z.number(),
      height: z.number(),
    }),
    timeoutMs: 30_000,
  },
  readVideoChunk: {
    request: z.object({
      path: z.string().min(1).max(2000),
      offset: z.number().int().min(0),
      length: z.number().int().positive().max(8 * 1024 * 1024),
    }),
    response: z.object({
      dataBase64: z.string(),
      bytesRead: z.number(),
    }),
    timeoutMs: 60_000,
  },
  /* 上传视频的片段截取 / 画面裁剪（2026-11-24 新增）：服务端读不回
     blob 字节，客户端把源视频字节随动作传进来，动作再经
     writeVideoChunk 分块写到宿主临时目录，processVideoFile 用
     ffmpeg 真处理（截取按秒重编码、裁剪取画面中央最大目标画幅
     矩形），产物仍留在临时目录、由动作侧用现成的 probeVideoFile /
     readVideoChunk 读回存 blob，最后 removeVideoJobFiles 清理。 */
  writeVideoChunk: {
    request: z.object({
      token: z.string().min(1).max(80),
      offset: z.number().int().min(0),
      dataBase64: z.string().min(1).max(8_000_000),
    }),
    response: z.object({
      bytesWritten: z.number(),
    }),
    timeoutMs: 60_000,
  },
  processVideoFile: {
    request: z.object({
      token: z.string().min(1).max(80),
      op: z.enum(["trim", "crop"]),
      startSec: z.number().min(0).max(86400).optional(),
      endSec: z.number().min(0).max(86400).optional(),
      ratioW: z.number().int().positive().max(100).optional(),
      ratioH: z.number().int().positive().max(100).optional(),
    }),
    response: z.object({
      outPath: z.string(),
      size: z.number(),
      width: z.number(),
      height: z.number(),
    }),
    timeoutMs: 600_000,
  },
  removeVideoJobFiles: {
    request: z.object({
      token: z.string().min(1).max(80),
    }),
    response: z.object({
      ok: z.literal(true),
    }),
    timeoutMs: 30_000,
  },
  /* 懒人模式整集合成（2027-01-01）：生成完成时服务端手里有媒体
     字节，顺手按 run/集缓存到宿主临时目录；合成时 ffmpeg 真拼接
     逐镜视频、逐镜配音、烧录字幕、本地氛围配乐与 AI 生成标识，
     默认 1080×1920/25fps。token/fileId 都做白名单校验，产物仍走
     readVideoChunk 读回存 blob。缓存缺失时动作侧如实报错并让页面
     端补传，不假装合成成功。 */
  writeLazyMediaChunk: {
    request: z.object({
      token: z.string().min(1).max(80),
      fileId: z.string().min(1).max(80),
      offset: z.number().int().min(0),
      dataBase64: z.string().min(1).max(8_000_000),
    }),
    response: z.object({ bytesWritten: z.number() }),
    timeoutMs: 60_000,
  },
  composeLazyEpisode: {
    request: z.object({
      token: z.string().min(1).max(80),
      width: z.number().int().min(240).max(2160),
      height: z.number().int().min(240).max(3840),
      fps: z.number().int().min(12).max(60),
      musicMood: z.string().max(40),
      clips: z
        .array(
          z.object({
            videoFileId: z.string().min(1).max(80),
            voiceFileId: z.string().max(80),
            videoBase64: z.string().max(48_000_000).default(""),
            voiceBase64: z.string().max(16_000_000).default(""),
            durationSec: z.number().min(1).max(30),
            subtitle: z.string().max(500),
          }),
        )
        .min(1)
        .max(40),
    }),
    response: z.object({
      outPath: z.string(),
      size: z.number(),
      width: z.number(),
      height: z.number(),
      durationSec: z.number(),
      dataBase64: z.string(),
    }),
    timeoutMs: 900_000,
  },
  removeLazyMedia: {
    request: z.object({
      token: z.string().min(1).max(80),
      fileId: z.string().max(80).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    timeoutMs: 30_000,
  },
  makeLazyMusic: {
    request: z.object({
      token: z.string().min(1).max(80),
      durationSec: z.number().min(3).max(600),
      mood: z.string().max(40),
    }),
    response: z.object({
      outPath: z.string(),
      size: z.number(),
      durationSec: z.number(),
      dataBase64: z.string(),
    }),
    timeoutMs: 300_000,
  },
});

/* 视频处理任务的临时文件目录与命名：token 由动作侧生成，只许
   字母、数字与连字符，防目录穿越。 */
function videoJobPaths(token: string): { dir: string; src: string; out: string } {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(token)) {
    throw new Error("视频处理任务标识不对");
  }
  const dir = resolve(tmpdir(), "jj-video-jobs");
  return {
    dir,
    src: resolve(dir, `${token}.src`),
    out: resolve(dir, `${token}.out.mp4`),
  };
}

async function probeDims(
  filePath: string,
): Promise<{ width: number; height: number; duration: number }> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 20_000, maxBuffer: 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ width?: unknown; height?: unknown }>;
    format?: { duration?: unknown };
  };
  const stream = parsed.streams?.[0];
  const width =
    stream && typeof stream.width === "number" && stream.width > 0
      ? stream.width
      : 0;
  const height =
    stream && typeof stream.height === "number" && stream.height > 0
      ? stream.height
      : 0;
  const duration =
    parsed.format && typeof parsed.format.duration === "string"
      ? Number(parsed.format.duration)
      : 0;
  return { width, height, duration: Number.isFinite(duration) ? duration : 0 };
}

/* 安全加固（部署时加）：probeVideoFile / readVideoChunk 只许读
   ~/workspace 内（视频生成回填的成片）和系统临时目录 jj-video-jobs
   子目录内（片段截取 / 裁剪产物）的文件，宿主其它路径一律拒绝。
   先按词法路径判一次，再用 realpath 复核，防符号链接绕出白名单。 */
function allowedVideoRoots(): string[] {
  return [
    resolve(homedir(), "workspace"),
    resolve(tmpdir(), "jj-video-jobs"),
  ];
}

function isUnderRoot(filePath: string, root: string): boolean {
  return filePath.startsWith(root + sep);
}

async function resolveVideoPath(path: string): Promise<string> {
  const candidate = isAbsolute(path) ? resolve(path) : resolve(homedir(), path);
  const roots = allowedVideoRoots();
  if (!roots.some((root) => isUnderRoot(candidate, root))) {
    throw new Error("视频文件路径不在允许范围内");
  }
  const realCandidate = await realpath(candidate);
  const realRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return root;
      }
    }),
  );
  if (!realRoots.some((root) => isUnderRoot(realCandidate, root))) {
    throw new Error("视频文件路径不在允许范围内");
  }
  return realCandidate;
}

function lazyMediaDir(token: string): string {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(token)) {
    throw new Error("懒人模式任务标识不对");
  }
  /* 沙箱实测：特权调用的系统临时目录互不共享（写完下一调用就
     ENOENT），合成缓存必须落在 workspace 下的专用目录才跨调用
     可读；token/fileId 白名单防穿越，合成/配乐读回后由动作侧
     清理。目录在 workspace 根下隐藏，不进任何项目数据。 */
  return resolve(homedir(), "workspace", ".jj-lazy-media", token);
}

function lazyMediaPath(token: string, fileId: string): string {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(fileId) || fileId.includes("..")) {
    throw new Error("懒人模式素材标识不对");
  }
  return resolve(lazyMediaDir(token), fileId);
}

function assTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function assEscape(text: string): string {
  return text
    .replace(/\\/g, "＼")
    .replace(/\{/g, "｛")
    .replace(/\}/g, "｝")
    .replace(/\r?\n/g, "\\N")
    .trim();
}

function musicFrequencies(mood: string): number[] {
  if (/悬疑|紧张|暗/.test(mood)) return [110, 130.81, 164.81, 196];
  if (/热血|燃|战斗/.test(mood)) return [146.83, 220, 293.66, 440];
  if (/甜|治愈|温暖/.test(mood)) return [261.63, 329.63, 392, 523.25];
  if (/古风|武侠|江湖/.test(mood)) return [196, 246.94, 293.66, 392];
  return [220, 261.63, 329.63, 392];
}

async function runFfmpeg(args: string[], label: string): Promise<void> {
  try {
    await execFileAsync("ffmpeg", args, {
      timeout: 840_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    const stderr =
      e && typeof e === "object" && "stderr" in e
        ? String((e as { stderr: unknown }).stderr).slice(-1200)
        : "";
    throw new Error(
      `${label}失败${stderr ? `：${stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ")}` : ""}`,
    );
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async probeVideoFile(args) {
    const filePath = await resolveVideoPath(args.path);
    const st = await stat(filePath);
    if (!st.isFile()) {
      return { size: 0, width: 0, height: 0 };
    }
    let width = 0;
    let height = 0;
    try {
      const { stdout } = await execFileAsync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height",
          "-of",
          "json",
          filePath,
        ],
        { timeout: 20_000, maxBuffer: 1024 * 1024 },
      );
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{ width?: unknown; height?: unknown }>;
      };
      const stream = parsed.streams?.[0];
      if (stream) {
        if (typeof stream.width === "number" && stream.width > 0) {
          width = stream.width;
        }
        if (typeof stream.height === "number" && stream.height > 0) {
          height = stream.height;
        }
      }
    } catch {
      // ffprobe unavailable or unparseable: width/height stay 0 and the
      // action falls back to measuring the MP4 container itself.
    }
    return { size: st.size, width, height };
  },

  async readVideoChunk(args) {
    const filePath = await resolveVideoPath(args.path);
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(args.length);
      const { bytesRead } = await handle.read(
        buffer,
        0,
        args.length,
        args.offset,
      );
      return {
        dataBase64: buffer.subarray(0, bytesRead).toString("base64"),
        bytesRead,
      };
    } finally {
      await handle.close();
    }
  },

  async writeVideoChunk(args) {
    const { dir, src } = videoJobPaths(args.token);
    await mkdir(dir, { recursive: true });
    const bytes = Buffer.from(args.dataBase64, "base64");
    const handle = await open(src, args.offset === 0 ? "w" : "r+");
    try {
      const { bytesWritten } = await handle.write(bytes, 0, bytes.length, args.offset);
      return { bytesWritten };
    } finally {
      await handle.close();
    }
  },

  async processVideoFile(args) {
    const { src, out } = videoJobPaths(args.token);
    const st = await stat(src).catch(() => null);
    if (!st || !st.isFile() || st.size <= 0) {
      throw new Error("源视频文件没写进来，处理不了");
    }
    const dims = await probeDims(src);
    if (dims.width <= 0 || dims.height <= 0) {
      throw new Error("读不出这段视频的画面尺寸，处理不了");
    }
    const ffArgs: string[] = ["-y"];
    if (args.op === "trim") {
      const start = args.startSec ?? 0;
      const end = args.endSec ?? dims.duration;
      if (!(end > start)) throw new Error("截取的结束时间要比开始时间大");
      if (dims.duration > 0 && start >= dims.duration) {
        throw new Error("截取的开始时间已经超出视频时长");
      }
      /* -ss / -to 放在 -i 前是输入定位：配合重编码（不用 -c copy）
         切点仍然精确，又比输出定位快得多。 */
      ffArgs.push(
        "-ss",
        String(start),
        "-to",
        String(end),
        "-i",
        src,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        out,
      );
    } else {
      const rw = args.ratioW ?? 0;
      const rh = args.ratioH ?? 0;
      if (rw <= 0 || rh <= 0) throw new Error("裁剪画幅没给对");
      /* 画面中央取目标画幅的最大矩形；宽高取偶数（H.264 要求）。 */
      let cw = dims.width;
      let ch = Math.floor((dims.width * rh) / rw);
      if (ch > dims.height) {
        ch = dims.height;
        cw = Math.floor((dims.height * rw) / rh);
      }
      cw -= cw % 2;
      ch -= ch % 2;
      if (cw < 16 || ch < 16) throw new Error("按这个画幅裁不出有效的画面");
      const cx = Math.floor((dims.width - cw) / 2);
      const cy = Math.floor((dims.height - ch) / 2);
      ffArgs.push(
        "-i",
        src,
        "-vf",
        `crop=${cw}:${ch}:${cx}:${cy}`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        out,
      );
    }
    try {
      await execFileAsync("ffmpeg", ffArgs, {
        timeout: 540_000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (e) {
      const stderr =
        e && typeof e === "object" && "stderr" in e
          ? String((e as { stderr: unknown }).stderr).slice(-600)
          : "";
      throw new Error(
        `视频处理失败${stderr ? `：${stderr.trim().split("\n").filter(Boolean).slice(-2).join(" ")}` : ""}`,
      );
    }
    const outStat = await stat(out).catch(() => null);
    if (!outStat || outStat.size <= 0) {
      throw new Error("视频处理完了但产物是空的");
    }
    const outDims = await probeDims(out).catch(() => ({
      width: 0,
      height: 0,
      duration: 0,
    }));
    return {
      outPath: out,
      size: outStat.size,
      width: outDims.width,
      height: outDims.height,
    };
  },

  async removeVideoJobFiles(args) {
    const { src, out } = videoJobPaths(args.token);
    await rm(src, { force: true }).catch(() => undefined);
    await rm(out, { force: true }).catch(() => undefined);
    return { ok: true as const };
  },

  async writeLazyMediaChunk(args) {
    const dir = lazyMediaDir(args.token);
    await mkdir(dir, { recursive: true });
    const filePath = lazyMediaPath(args.token, args.fileId);
    const bytes = Buffer.from(args.dataBase64, "base64");
    const handle = await open(filePath, args.offset === 0 ? "w" : "r+");
    try {
      const { bytesWritten } = await handle.write(
        bytes,
        0,
        bytes.length,
        args.offset,
      );
      return { bytesWritten };
    } finally {
      await handle.close();
    }
  },

  async removeLazyMedia(args) {
    if (args.fileId) {
      await rm(lazyMediaPath(args.token, args.fileId), { force: true }).catch(
        () => undefined,
      );
    } else {
      await rm(lazyMediaDir(args.token), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    return { ok: true as const };
  },

  async makeLazyMusic(args) {
    const dir = lazyMediaDir(args.token);
    await mkdir(dir, { recursive: true });
    const out = resolve(dir, "music.mp3");
    const freqs = musicFrequencies(args.mood);
    const inputs: string[] = [];
    for (const f of freqs) {
      inputs.push(
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${f}:sample_rate=44100:duration=${args.durationSec}`,
      );
    }
    const labels = freqs.map((_, i) => `[${i}:a]`).join("");
    const filter =
      `${labels}amix=inputs=${freqs.length}:duration=first:dropout_transition=0,` +
      `tremolo=f=0.18:d=0.35,lowpass=f=1800,afade=t=in:st=0:d=1.2,` +
      `afade=t=out:st=${Math.max(0, args.durationSec - 1.5)}:d=1.5,volume=0.16[a]`;
    await runFfmpeg(
      [
        "-y",
        ...inputs,
        "-filter_complex",
        filter,
        "-map",
        "[a]",
        "-codec:a",
        "libmp3lame",
        "-b:a",
        "128k",
        out,
      ],
      "本地氛围配乐生成",
    );
    const st = await stat(out);
    const data = await readFile(out);
    return {
      outPath: out,
      size: st.size,
      durationSec: args.durationSec,
      dataBase64: data.toString("base64"),
    };
  },

  async composeLazyEpisode(args) {
    const dir = lazyMediaDir(args.token);
    await mkdir(dir, { recursive: true });
    const out = resolve(dir, "final.mp4");
    const totalSec = args.clips.reduce((sum, c) => sum + c.durationSec, 0);

    /* 字幕与 AI 标识用 ASS 烧录：台词在底部，AI 生成标识前 4 秒
       明显显示、之后保留小标识。字体走系统 Noto Sans CJK。 */
    let cursor = 0;
    const events: string[] = [];
    for (const clip of args.clips) {
      const start = cursor;
      const end = cursor + clip.durationSec;
      if (clip.subtitle.trim()) {
        events.push(
          `Dialogue: 0,${assTime(start)},${assTime(end)},Subtitle,,0,0,0,,${assEscape(clip.subtitle)}`,
        );
      }
      cursor = end;
    }
    events.push(
      `Dialogue: 1,${assTime(0)},${assTime(Math.min(4, totalSec))},AiLabel,,0,0,0,,AI 生成`,
    );
    if (totalSec > 4) {
      events.push(
        `Dialogue: 1,${assTime(4)},${assTime(totalSec)},AiSmall,,0,0,0,,AI 生成`,
      );
    }
    const assPath = resolve(dir, "subtitles.ass");
    const fontSize = Math.max(30, Math.round(args.width / 24));
    await writeFile(
      assPath,
      [
        "[Script Info]",
        "ScriptType: v4.00+",
        `PlayResX: ${args.width}`,
        `PlayResY: ${args.height}`,
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        `Style: Subtitle,Noto Sans CJK SC,${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H99000000,-1,0,0,0,100,100,0,0,1,3,1,2,48,48,${Math.round(args.height * 0.07)},1`,
        `Style: AiLabel,Noto Sans CJK SC,${Math.round(fontSize * 0.9)},&H00FFFFFF,&H000000FF,&H00000000,&H99000000,-1,0,0,0,100,100,0,0,1,2,0,7,36,36,36,1`,
        `Style: AiSmall,Noto Sans CJK SC,${Math.max(20, Math.round(fontSize * 0.55))},&HCCFFFFFF,&H000000FF,&H00000000,&H66000000,0,0,0,0,100,100,0,0,1,1,0,7,28,28,28,1`,
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ...events,
        "",
      ].join("\n"),
      "utf8",
    );

    const inputs: string[] = [];
    const filters: string[] = [];
    let inputIndex = 0;
    const segmentLabels: string[] = [];
    for (let i = 0; i < args.clips.length; i++) {
      const clip = args.clips[i] as (typeof args.clips)[number];
      const videoPath = lazyMediaPath(args.token, clip.videoFileId);
      if (clip.videoBase64) {
        await writeFile(videoPath, Buffer.from(clip.videoBase64, "base64"));
      }
      const videoStat = await stat(videoPath).catch(() => null);
      if (!videoStat || videoStat.size <= 0) {
        throw new Error(
          `第 ${i + 1} 镜视频素材不在合成缓存里（${clip.videoFileId}），请在页面端点「补传素材并合成」`,
        );
      }
      inputs.push("-i", videoPath);
      const vIndex = inputIndex++;
      filters.push(
        `[${vIndex}:v]trim=duration=${clip.durationSec},setpts=PTS-STARTPTS,` +
          `scale=${args.width}:${args.height}:force_original_aspect_ratio=increase,` +
          `crop=${args.width}:${args.height},fps=${args.fps},setsar=1,format=yuv420p[v${i}]`,
      );
      let voiceIndex = -1;
      if (clip.voiceFileId) {
        const voicePath = lazyMediaPath(args.token, clip.voiceFileId);
        if (clip.voiceBase64) {
          await writeFile(voicePath, Buffer.from(clip.voiceBase64, "base64"));
        }
        const voiceStat = await stat(voicePath).catch(() => null);
        if (voiceStat && voiceStat.size > 0) {
          inputs.push("-i", voicePath);
          voiceIndex = inputIndex++;
        }
      }
      if (voiceIndex >= 0) {
        filters.push(
          `[${voiceIndex}:a]aresample=44100,apad,atrim=duration=${clip.durationSec},asetpts=PTS-STARTPTS,volume=1.0[a${i}]`,
        );
      } else {
        filters.push(
          `anullsrc=channel_layout=stereo:sample_rate=44100,atrim=duration=${clip.durationSec},asetpts=PTS-STARTPTS[a${i}]`,
        );
      }
      segmentLabels.push(`[v${i}][a${i}]`);
    }

    const freqs = musicFrequencies(args.musicMood);
    const musicStart = inputIndex;
    for (const f of freqs) {
      inputs.push(
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${f}:sample_rate=44100:duration=${totalSec}`,
      );
      inputIndex++;
    }
    const musicLabels = freqs.map((_, i) => `[${musicStart + i}:a]`).join("");
    filters.push(
      `${segmentLabels.join("")}concat=n=${args.clips.length}:v=1:a=1[vcat][acat]`,
    );
    filters.push(
      `${musicLabels}amix=inputs=${freqs.length}:duration=first:dropout_transition=0,` +
        `tremolo=f=0.18:d=0.35,lowpass=f=1800,afade=t=in:st=0:d=1.2,` +
        `afade=t=out:st=${Math.max(0, totalSec - 1.5)}:d=1.5,volume=0.10[bgm]`,
    );
    filters.push(
      `[acat][bgm]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`,
    );
    const assEscaped = assPath.replace(/\\/g, "/").replace(/:/g, "\\:");
    filters.push(`[vcat]ass='${assEscaped}'[vout]`);

    await runFfmpeg(
      [
        "-y",
        ...inputs,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[vout]",
        "-map",
        "[aout]",
        "-r",
        String(args.fps),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-maxrate",
        "6000k",
        "-bufsize",
        "12000k",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-movflags",
        "+faststart",
        "-t",
        String(totalSec),
        out,
      ],
      "整集合成",
    );
    const st = await stat(out);
    const dims = await probeDims(out).catch(() => ({
      width: args.width,
      height: args.height,
      duration: totalSec,
    }));
    const data = await readFile(out);
    return {
      outPath: out,
      size: st.size,
      width: dims.width || args.width,
      height: dims.height || args.height,
      durationSec: dims.duration || totalSec,
      dataBase64: data.toString("base64"),
    };
  },
});
