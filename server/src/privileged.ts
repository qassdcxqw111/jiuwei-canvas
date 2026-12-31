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
import { mkdir, open, realpath, rm, stat } from "node:fs/promises";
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
});
