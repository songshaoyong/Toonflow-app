import { mkdir, stat } from "@toonflow/file";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { type Args, type CanvasNode, type CanvasRef, CliError, type CliState, flag, flagAll, hasFlag, keySelectors, nodeKey, nodeLabel, parseAssetKey, parseEntityKey } from "./cliShared";
import type { CliService } from "./service";

// cliProduction 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

// ---- 三期生产链：frames/compose 本地后期（免费，本地 ffmpeg，不花积分）----
export async function mediaInputs(svc: CliService, args: Args) {
  const inputs: { key: string | null; path: string; absolute: string }[] = [];
  const selectors = keySelectors(args);
  if (selectors.length) {
    const refs = await svc.listCanvasRefs();
    for (const item of svc.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") })) {
      const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
      const urls = Object.values(outputs).map((output: any) => output?.value?.url).filter((url: any) => typeof url === "string" && url && !/^https?:\/\//.test(url));
      if (!urls.length) throw new CliError("TARGET_NOT_FOUND", `${item.key} 没有本地产物文件`, "未扣费；先 node run 生成，或用 --file 指定工作区媒体文件", 2, true);
      for (const url of urls) {
        const { path: absolute } = await resolveWorkspacePath(svc.cwd, url);
        inputs.push({ key: item.key, path: url, absolute });
      }
    }
  }
  for (const file of flagAll(args, "file").flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean)) {
    const { path: absolute } = await resolveWorkspacePath(svc.cwd, file);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `工作区媒体文件不存在：${file}`, "未扣费；--file 是工作区相对路径，本地文件先 resource upload --file 上传", 2, true);
    inputs.push({ key: null, path: file, absolute });
  }
  if (!inputs.length) throw new CliError("PARAM_INVALID", "须 --key <节点key或前缀> 或 --file <工作区媒体路径>（可重复）", "未扣费；例 frames --key E01/ --out review/E01.png", 2, true);
  return inputs;
}

export async function runLocalTool(svc: CliService, tool: string, toolArgs: string[]) {
  const { execFile } = await import("node:child_process");
  return new Promise<{ stdout: string; stderr: string }>((resolvePromise, reject) => {
    execFile(tool, toolArgs, { maxBuffer: 16 * 1024 * 1024, timeout: 600_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new CliError("FFMPEG_FAILED", `本地 ffmpeg 失败：${String(stderr).trim().split(/\r?\n/).slice(-3).join(" / ") || error.message}`,
          "未扣费（本地工具）；检查输入文件与参数后重试", 5, true));
      } else resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export async function localMediaTools(svc: CliService) {
  try {
    return await prepareWorkspaceFfmpeg();
  } catch (error) {
    throw new CliError("FFMPEG_REQUIRED", error instanceof Error ? error.message : "当前操作需要 FFmpeg",
      "未扣费（本地工具）；在插件市场下载安装 FFmpeg 或配置系统版本后重试", 5, true);
  }
}

// 输出不覆盖：同名自动加序号（即梦 out/ 规则），旧审片图/成片不被静默冲掉。
export async function uniqueOutPath(svc: CliService, out: string) {
  const dot = out.lastIndexOf(".");
  const stem = dot > 0 ? out.slice(0, dot) : out;
  const ext = dot > 0 ? out.slice(dot) : "";
  for (let index = 0; ; index++) {
    const candidate = index ? `${stem}.${index}${ext}` : out;
    const { path: absolute } = await resolveWorkspacePath(svc.cwd, candidate, true);
    if (!await stat(absolute).catch(() => null)) {
      await mkdir(dirname(absolute), { recursive: true });
      return { path: candidate, absolute };
    }
  }
}

export async function probeMedia(svc: CliService, ffprobe: string, absolute: string) {
  const { stdout } = await svc.runLocalTool(ffprobe, ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", absolute]);
  const parsed = JSON.parse(stdout);
  const video = (parsed.streams ?? []).find((stream: any) => stream.codec_type === "video");
  const audio = (parsed.streams ?? []).find((stream: any) => stream.codec_type === "audio");
  return {
    duration: Number(parsed.format?.duration ?? video?.duration ?? 0) || 0,
    width: video?.width ?? null, height: video?.height ?? null,
    hasVideo: !!video, hasAudio: !!audio,
  };
}

// frames 审片拼图：视频按秒抽帧、图片直接入格，拼一张带格序的审图（免费鼓励多审）。
export async function commandFrames(svc: CliService, args: Args) {
  const inputs = await svc.mediaInputs(args);
  const every = Math.max(Number(flag(args, "every") ?? 1) || 1, 0.1);
  const maxFrames = Math.min(Math.max(Number(flag(args, "max") ?? 24) || 24, 1), 64);
  const cols = Math.min(Math.max(Number(flag(args, "cols") ?? 4) || 4, 1), 8);
  const out = flag(args, "out") ?? "review/frames.png";
  if (!/\.(png|jpe?g)$/i.test(out)) throw new CliError("PARAM_INVALID", `frames --out 须图片路径（.png/.jpg）：${out}`, "未扣费；例 --out review/E01.png", 2, true);
  const tools = await svc.localMediaTools();
  const { rm } = await import("@toonflow/file");
  const tmpDir = join(svc.cwd, ".toonflow", `frames-${randomUUID()}`);
  await mkdir(tmpDir, { recursive: true });
  try {
    const tiles: { source: string; key: string | null; atSeconds: number | null; file: string }[] = [];
    for (const input of inputs) {
      if (tiles.length >= maxFrames) break;
      const probe = await svc.probeMedia(tools.ffprobe, input.absolute);
      if (probe.hasVideo && probe.duration > 0.2) {
        const count = Math.min(Math.max(Math.floor(probe.duration / every), 1), maxFrames - tiles.length);
        for (let index = 0; index < count; index++) {
          const at = Math.min(index * every + every / 2, Math.max(probe.duration - 0.05, 0));
          const file = join(tmpDir, `tile-${String(tiles.length).padStart(3, "0")}.png`);
          await svc.runLocalTool(tools.ffmpeg, ["-y", "-ss", String(at), "-i", input.absolute,
            "-frames:v", "1", "-vf", "scale=472:262:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2:color=0x222222", file]);
          tiles.push({ source: input.path, key: input.key, atSeconds: Number(at.toFixed(2)), file });
        }
      } else {
        const file = join(tmpDir, `tile-${String(tiles.length).padStart(3, "0")}.png`);
        await svc.runLocalTool(tools.ffmpeg, ["-y", "-i", input.absolute, "-frames:v", "1",
          "-vf", "scale=472:262:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2:color=0x222222", file]);
        tiles.push({ source: input.path, key: input.key, atSeconds: null, file });
      }
    }
    if (!tiles.length) throw new CliError("TARGET_NOT_FOUND", "没有可抽帧的媒体", "未扣费；检查 --key 节点产物或 --file 路径", 2, true);
    const rows = Math.ceil(tiles.length / cols);
    const target = await svc.uniqueOutPath(out);
    // xstack grid 要求输入数恰等于 cols*rows，不足格用黑图补齐（无 padding 选项，格边靠抽帧 pad）。
    const blanks = cols * rows - tiles.length;
    const blankArgs = Array.from({ length: blanks }, () => ["-f", "lavfi", "-i", "color=c=0x222222:s=480x270"]).flat();
    const filter = Array.from({ length: cols * rows }, (_, index) => `[${index}:v]`).join("")
      + `xstack=inputs=${cols * rows}:grid=${cols}x${rows}[out]`;
    await svc.runLocalTool(tools.ffmpeg, ["-y",
      ...tiles.flatMap(tile => ["-i", tile.file]), ...blankArgs,
      "-filter_complex", filter, "-map", "[out]", "-frames:v", "1", target.absolute]);
    const info = await stat(target.absolute);
    return {
      out: target.path, size: info.size, tiles: tiles.length, cols, rows, everySeconds: every,
      frames: tiles.map((tile, index) => ({ index: index + 1, key: tile.key, source: tile.source, atSeconds: tile.atSeconds })),
      cost: "本地 ffmpeg，免费不扣积分",
      hint: "看拼图审片后 qc verdict 回写结论；单格对应 frames[].index 与 atSeconds",
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// compose 本地合成：多片段按序拼接，统一画布/帧率/音频（无音轨补静音），不覆盖旧成片。
export async function commandCompose(svc: CliService, args: Args) {
  const inputs = await svc.mediaInputs(args);
  const width = Math.min(Math.max(Number(flag(args, "width") ?? 1280) || 1280, 160), 3840);
  const height = Math.min(Math.max(Number(flag(args, "height") ?? 720) || 720, 90), 2160);
  const out = flag(args, "out") ?? "out/compose.mp4";
  if (!/\.mp4$/i.test(out)) throw new CliError("PARAM_INVALID", `compose --out 须 .mp4 路径：${out}`, "未扣费；例 --out out/E01.mp4", 2, true);
  const tools = await svc.localMediaTools();
  const probes: Awaited<ReturnType<CliService["probeMedia"]>>[] = [];
  for (const input of inputs) {
    const probe = await svc.probeMedia(tools.ffprobe, input.absolute);
    if (!probe.hasVideo) throw new CliError("PARAM_INVALID", `${input.path} 不是视频文件`, "未扣费；compose 只拼视频片段，图片审图用 frames", 2, true);
    probes.push(probe);
  }
  const target = await svc.uniqueOutPath(out);
  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  inputs.forEach((input, index) => {
    filterParts.push(`[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=30,setsar=1[v${index}]`);
    if (probes[index]!.hasAudio) {
      filterParts.push(`[${index}:a]aresample=48000,pan=stereo|c0=c0|c1=c0[a${index}]`);
    } else {
      filterParts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${Math.max(probes[index]!.duration, 0.1)}[a${index}]`);
    }
    concatInputs.push(`[v${index}][a${index}]`);
  });
  filterParts.push(`${concatInputs.join("")}concat=n=${inputs.length}:v=1:a=1[vout][aout]`);
  await svc.runLocalTool(tools.ffmpeg, ["-y",
    ...inputs.flatMap(input => ["-i", input.absolute]),
    "-filter_complex", filterParts.join(";"), "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-c:a", "aac", "-b:a", "160k",
    "-movflags", "+faststart", target.absolute]);
  const info = await stat(target.absolute);
  const resultProbe = await svc.probeMedia(tools.ffprobe, target.absolute);
  return {
    out: target.path, size: info.size, width, height,
    duration: Number(resultProbe.duration.toFixed(2)),
    clips: inputs.map((input, index) => ({ key: input.key, source: input.path, duration: Number(probes[index]!.duration.toFixed(2)), hasAudio: probes[index]!.hasAudio })),
    cost: "本地 ffmpeg，免费不扣积分",
    hint: "frames --file <成片> 抽帧审接缝；不满意改片段后重跑 compose（旧成片不覆盖）",
  };
}

// ---- 三期 script/storyboard 登记：剧本/分镜 key 化 + 完整度联动 ----
export function episodeArg(svc: CliService, args: Args) {
  const raw = (flag(args, "episode") ?? args.positional[0] ?? "").trim();
  const match = /^E?(\d{1,3})$/i.exec(raw);
  if (!match) throw new CliError("PARAM_INVALID", `须 --episode E01（收到 ${raw || "空"}）`, "未扣费；例 script register --episode E01", 2, true);
  return `E${String(Number(match[1])).padStart(2, "0")}`;
}

// 扫描一集：剧本节点 story/E01（或 story/E01-*）、分镜镜头 E01/Sxx、每镜引用资产。
export function scriptScan(svc: CliService, refs: CanvasRef[], episode: string) {
  const all = svc.allNodes(refs).filter(item => item.key && !svc.isRefInstance(item));
  const scriptNode = all.find(item => item.key === `story/${episode}`)
    ?? all.find(item => item.key.startsWith(`story/${episode}-`) || item.key.startsWith(`story/${episode}/`));
  const shots = all.filter(item => new RegExp(`^${episode}/S\\d+$`).test(item.key))
    .sort((left, right) => left.key.localeCompare(right.key, "zh-CN", { numeric: true }));
  return { scriptNode: scriptNode ?? null, shots };
}

export async function commandScriptRegister(svc: CliService, args: Args, storyboardOnly = false) {
  const episode = svc.episodeArg(args);
  const refs = await svc.listCanvasRefs();
  const { scriptNode, shots } = svc.scriptScan(refs, episode);
  const scriptKey = flag(args, "script-key") ?? scriptNode?.key ?? null;
  if (scriptKey && !svc.allNodes(refs).some(item => item.key === scriptKey)) {
    throw new CliError("TARGET_NOT_FOUND", `剧本节点不存在：${scriptKey}`,
      `未扣费；先建剧本节点 node create --type text --key story/${episode} --name 第${Number(episode.slice(1))}集剧本，或去掉 --script-key 自动扫描`, 2, true);
  }
  const referenced = [...new Set(shots.flatMap(shot => svc.referencedAssetKeys(refs, shot)))].sort();
  const expectedExtra = flagAll(args, "expect").flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
  for (const key of expectedExtra) {
    if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `--expect 须资产变体 key：${key}`, "未扣费；例 --expect cast/敖月.冻僵", 2, true);
  }
  const record = await svc.updateState(state => {
    const current = state.scripts[episode] ?? {};
    const next = {
      ...current,
      episode,
      scriptKey: storyboardOnly ? current.scriptKey ?? scriptKey : scriptKey,
      shotKeys: shots.map(shot => shot.key),
      referencedAssets: referenced,
      expectedAssets: [...new Set([...(current.expectedAssets ?? []), ...referenced, ...expectedExtra])].sort(),
      registeredAt: new Date().toISOString(), registeredBy: svc.actor,
    };
    state.scripts[episode] = next;
    // 完整度联动：本集引用/声明的资产自动进预期栏，「该建没建」不再靠人记。
    state.assets.expected = [...new Set([...state.assets.expected, ...next.expectedAssets])].sort();
    return next;
  });
  return {
    ...record,
    scriptFound: !!record.scriptKey, shotCount: shots.length,
    hint: record.scriptKey
      ? `script get --episode ${episode} 看本集完整度联动；asset completeness 看资产三栏`
      : `未找到剧本节点 story/${episode}：先 node create --type text --key story/${episode} 建剧本卡再登记`,
  };
}

export async function commandScriptGet(svc: CliService, args: Args) {
  const episode = svc.episodeArg(args);
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const record = state.scripts[episode] ?? null;
  const { scriptNode, shots } = svc.scriptScan(refs, episode);
  const shotReports = shots.map(shot => {
    const assets = svc.referencedAssetKeys(refs, shot).map(key => {
      const status = svc.assetStatus(refs, state, key);
      return { key, qualified: status.qualified, gaps: status.gaps.map(gap => gap.reason) };
    });
    const summary = svc.nodeSummary(shot, true);
    return {
      key: shot.key, canvas: shot.canvas.name, label: summary.label, status: summary.status,
      model: summary.model, asset: summary.asset, duration: summary.duration, resolution: summary.resolution,
      referencedAssets: assets,
      readyToRun: assets.length > 0 && assets.every(asset => asset.qualified),
    };
  });
  const expectedAssets = [...new Set([
    ...(record?.expectedAssets ?? []),
    ...shotReports.flatMap(shot => shot.referencedAssets.map(asset => asset.key)),
  ])].sort();
  const assetReports = expectedAssets.map(key => {
    const status = svc.assetStatus(refs, state, key);
    return { key, exists: status.exists, qualified: status.qualified, gaps: status.gaps.map(gap => gap.reason) };
  });
  return {
    episode, registered: !!record, record,
    script: scriptNode ? { key: scriptNode.key, canvas: scriptNode.canvas.name, label: nodeLabel(scriptNode.node) } : null,
    shots: shotReports,
    completeness: {
      shots: shotReports.length,
      shotsReady: shotReports.filter(shot => shot.readyToRun).length,
      shotsWithVideo: shotReports.filter(shot => shot.asset).length,
      expectedAssets: assetReports.length,
      qualifiedAssets: assetReports.filter(asset => asset.qualified).length,
      assets: assetReports,
    },
    hint: record
      ? "镜头 readyToRun=引用资产全合格；未合格先 asset completeness 补缺口再 estimate 视频"
      : `本集未登记：script register --episode ${episode} 登记后预期资产自动进完整度`,
  };
}

export async function commandScriptList(svc: CliService) {
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const episodes = new Set<string>(Object.keys(state.scripts));
  for (const item of svc.allNodes(refs)) {
    const match = /^(E\d+)\/S\d+$/.exec(item.key) ?? /^story\/(E\d+)/.exec(item.key);
    if (match) episodes.add(match[1]!);
  }
  return {
    episodes: [...episodes].sort().map(episode => {
      const { scriptNode, shots } = svc.scriptScan(refs, episode);
      return {
        episode, registered: !!state.scripts[episode],
        scriptKey: state.scripts[episode]?.scriptKey ?? scriptNode?.key ?? null,
        shotCount: shots.length,
        expectedAssets: state.scripts[episode]?.expectedAssets?.length ?? 0,
      };
    }),
    hint: "script get --episode E01 看单集完整度联动",
  };
}

// ---- 三期 voice 最小形：音色登记/查询/试听占位（未接付费 TTS，明说不假装）----
export function voiceOf(svc: CliService, state: CliState, key: string) {
  const parts = parseAssetKey(key);
  const assignment = state.voices[key] ?? (parts ? state.voices[parts.entityKey] : undefined);
  const record = state.assets.variants[key] ?? {};
  const voice = assignment?.voice ?? record.fields?.voice ?? null;
  return voice ? { voice, source: assignment ? "voice assign" : "asset build/confirm --voice", note: assignment?.note ?? null } : null;
}

export async function commandVoiceList(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const castKeys = svc.expectedAssetKeys(refs, state).filter(key => parseAssetKey(key)!.type === "cast");
  const wanted = keySelectors(args)[0];
  const keys = wanted ? castKeys.filter(key => key === wanted || parseAssetKey(key)!.entityKey === wanted) : castKeys;
  const items = keys.map(key => ({ key, entityKey: parseAssetKey(key)!.entityKey, voice: svc.voiceOf(state, key) }));
  return {
    total: items.length,
    assigned: items.filter(item => item.voice).length,
    missing: items.filter(item => !item.voice).map(item => item.key),
    items,
    ttsConnected: false,
    hint: "音色缺口用 voice assign --key cast/<实体> --voice <音色描述> 登记（实体级覆盖全部变体）；TTS 未接，voice run 只报占位不生成不扣费",
  };
}

export async function commandVoiceAssign(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  const voice = (flag(args, "voice") ?? "").trim();
  if (!parseAssetKey(key) && !parseEntityKey(key)) {
    throw new CliError("PARAM_INVALID", `voice assign 须 --key cast/<实体> 或 cast/<实体>.<变体>（收到 ${key || "空"}）`,
      "未扣费；例 voice assign --key cast/敖月 --voice 清亮少年音、语速偏快", 2, true);
  }
  if ((parseAssetKey(key)?.type ?? parseEntityKey(key)?.type) !== "cast") {
    throw new CliError("PARAM_INVALID", "音色只登记角色（cast）", "未扣费；场景/道具不绑音色", 2, true);
  }
  if (!voice) throw new CliError("PARAM_INVALID", "voice assign 须 --voice <音色描述>", "未扣费；例 --voice 清亮少年音、语速偏快、带笑意", 2, true);
  const record = await svc.updateState(state => {
    state.voices[key] = { voice, note: flag(args, "note") ?? null, at: new Date().toISOString(), by: svc.actor };
    return state.voices[key];
  });
  return { key, ...record, scope: parseEntityKey(key) ? "实体级（覆盖全部变体）" : "变体级", hint: "voice list 回读缺口；asset completeness 含音色缺口计数" };
}

export async function commandVoiceRun(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  const state = await svc.readState();
  return {
    key: key || null,
    voice: key && parseAssetKey(key) ? svc.voiceOf(state, key) : null,
    status: "notConnected",
    ttsConnected: false,
    charged: 0,
    message: "TTS 未接：本命令不生成音频、不扣费、不假装试听。音色字段先用 voice assign 登记，接入付费 TTS 须 song 批准供应商与单价后另行实现 estimate/run。",
    hint: "voice list 看音色登记与缺口",
  };
}

// ---- 三期 group/layout 画布作用域最小形 ----
export function nodeSize(svc: CliService, node: CanvasNode) {
  const style = (node as any).style && typeof (node as any).style === "object" ? (node as any).style : {};
  const width = Number.parseFloat(String(style.width ?? "")) || 360;
  const height = Number.parseFloat(String(style.height ?? "")) || 280;
  return { width, height };
}

export function absolutePosition(svc: CliService, canvas: CanvasRef, node: CanvasNode) {
  let x = node.position?.x ?? 0;
  let y = node.position?.y ?? 0;
  let parentId = (node as any).parentNode as string | undefined;
  const visited = new Set<string>();
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = canvas.canvas.nodes.find(entry => entry.id === parentId);
    if (!parent) break;
    x += parent.position?.x ?? 0;
    y += parent.position?.y ?? 0;
    parentId = (parent as any).parentNode;
  }
  return { x, y };
}

export function groupKeyOf(svc: CliService, node: CanvasNode) {
  return nodeKey(node) || `group/${nodeLabel(node) || node.id.slice(0, 8)}`;
}

export async function commandGroupList(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const wanted = flag(args, "canvas");
  const selected = wanted ? [svc.pickCanvas(refs, args)] : refs;
  return {
    groups: selected.flatMap(ref => ref.canvas.nodes
      .filter(node => node.type === "canvasGroup")
      .map(node => ({
        key: svc.groupKeyOf(node), id: node.id, canvas: ref.name, label: nodeLabel(node),
        position: node.position, size: svc.nodeSize(node),
        members: ref.canvas.nodes.filter(entry => (entry as any).parentNode === node.id)
          .map(entry => nodeKey(entry) || entry.id),
      }))),
    hint: "group create --key E01/ --name <组名> 建组；group dissolve --key group/<组名> --yes 解组",
  };
}

export async function commandGroupCreate(svc: CliService, args: Args) {
  const selectors = keySelectors(args);
  const name = (flag(args, "name") ?? "").trim();
  if (!selectors.length || !name) {
    throw new CliError("PARAM_INVALID", "group create 须 --key <节点key或前缀> --name <组名>", "未扣费；例 group create --key E01/ --name 第1集分镜", 2, true);
  }
  const refs = await svc.listCanvasRefs();
  const items = svc.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") });
  const canvases = [...new Set(items.map(item => item.canvas.id))];
  if (canvases.length > 1) {
    throw new CliError("PARAM_INVALID", `分组须同画布（成员分布在 ${canvases.length} 个画布）`, "未扣费；按画布分别建组，或 --canvas 缩小范围", 2, true);
  }
  const canvas = items[0]!.canvas;
  const parents = [...new Set(items.map(item => (item.node as any).parentNode ?? null))];
  if (parents.length > 1) {
    throw new CliError("PARAM_INVALID", "成员不在同一层级（有的已在别的组里）", "未扣费；先 group dissolve 解开旧组，或只选同层节点", 2, true);
  }
  const groupKey = `group/${name}`;
  if (svc.allNodes(refs).some(item => item.key === groupKey)) {
    throw new CliError("PARAM_INVALID", `组 key 已存在：${groupKey}`, "未扣费；换组名，或 group list 看现有组", 2, true);
  }
  const bounds = items.reduce((acc, item) => {
    const pos = svc.absolutePosition(canvas, item.node);
    const size = svc.nodeSize(item.node);
    return {
      minX: Math.min(acc.minX, pos.x), minY: Math.min(acc.minY, pos.y),
      maxX: Math.max(acc.maxX, pos.x + size.width), maxY: Math.max(acc.maxY, pos.y + size.height),
    };
  }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  const parentNode = parents[0] ?? undefined;
  const parent = parentNode ? canvas.canvas.nodes.find(node => node.id === parentNode) : undefined;
  const parentPos = parent ? svc.absolutePosition(canvas, parent) : { x: 0, y: 0 };
  const groupPos = { x: bounds.minX - 24, y: bounds.minY - 40 };
  const groupId = randomUUID();
  const plan = {
    dryRun: hasFlag(args, "dry-run"), key: groupKey, name, canvas: canvas.name,
    members: items.map(item => item.key),
    position: { x: groupPos.x - parentPos.x, y: groupPos.y - parentPos.y },
    size: { width: bounds.maxX - bounds.minX + 48, height: bounds.maxY - bounds.minY + 64 },
  };
  if (hasFlag(args, "dry-run")) return { ...plan, hint: "dry-run 未写画布；去掉 --dry-run 真建组" };
  const groupNode: CanvasNode = {
    id: groupId, type: "canvasGroup",
    ...(parentNode ? { parentNode } : {}),
    position: plan.position,
    style: { width: `${plan.size.width}px`, height: `${plan.size.height}px` },
    connectable: false, expandParent: false,
    data: { label: name, cliKey: groupKey },
  } as CanvasNode;
  const memberIds = new Set(items.map(item => item.node.id));
  for (const item of items) {
    const pos = svc.absolutePosition(canvas, item.node);
    (item.node as any).parentNode = groupId;
    item.node.position = { x: pos.x - groupPos.x, y: pos.y - groupPos.y };
    (item.node as any).expandParent = false;
    delete (item.node as any).extent;
  }
  const firstIndex = canvas.canvas.nodes.findIndex(node => memberIds.has(node.id));
  canvas.canvas.nodes.splice(firstIndex < 0 ? canvas.canvas.nodes.length : firstIndex, 0, groupNode);
  await svc.writeCanvases([canvas]);
  return { ...plan, dryRun: false, id: groupId, hint: "group list 回读；layout arrange --key group/<组名> 组内排版" };
}

export async function commandGroupDissolve(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  const refs = await svc.listCanvasRefs();
  const [item] = svc.selectNodes(refs, [key], { includeRefs: true });
  if (!item || item.node.type !== "canvasGroup") {
    throw new CliError("TARGET_NOT_FOUND", `找不到分组：${key}`, "未扣费；group list 看组 key", 2, true);
  }
  const canvas = item.canvas;
  const members = canvas.canvas.nodes.filter(node => (node as any).parentNode === item.node.id);
  if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
    return {
      dryRun: true, key, canvas: canvas.name,
      members: members.map(node => nodeKey(node) || node.id),
      hint: "确认后加 --yes 解组（成员保留、位置换算回画布坐标，只删组框）",
    };
  }
  const groupPos = svc.absolutePosition(canvas, item.node);
  const grandParent = (item.node as any).parentNode as string | undefined;
  const grandParentNode = grandParent ? canvas.canvas.nodes.find(node => node.id === grandParent) : undefined;
  const grandPos = grandParentNode ? svc.absolutePosition(canvas, grandParentNode) : { x: 0, y: 0 };
  for (const member of members) {
    const pos = svc.absolutePosition(canvas, member);
    if (grandParent) (member as any).parentNode = grandParent;
    else delete (member as any).parentNode;
    member.position = { x: pos.x - grandPos.x, y: pos.y - grandPos.y };
    (member as any).expandParent = false;
    delete (member as any).extent;
  }
  canvas.canvas.nodes = canvas.canvas.nodes.filter(node => node.id !== item.node.id);
  await svc.writeCanvases([canvas]);
  return { key, canvas: canvas.name, dissolved: true, members: members.map(node => nodeKey(node) || node.id), hint: "group list 回读确认" };
}

export function layoutTargets(svc: CliService, refs: CanvasRef[], args: Args) {
  const selectors = keySelectors(args);
  if (!selectors.length) {
    throw new CliError("PARAM_INVALID", "layout 须 --key <节点key或前缀> 或 --key group/<组名>", "未扣费；例 layout arrange --key E01/ --cols 4", 2, true);
  }
  const items = svc.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") });
  // --key group/<名> = 排组内成员；普通 key = 排这些节点本身（须同画布同层级）。
  if (items.length === 1 && items[0]!.node.type === "canvasGroup") {
    const canvas = items[0]!.canvas;
    const members = canvas.canvas.nodes.filter(node => (node as any).parentNode === items[0]!.node.id)
      .map(node => ({ canvas, node, key: nodeKey(node) }));
    if (!members.length) throw new CliError("TARGET_NOT_FOUND", `组内没有成员：${selectors[0]}`, "未扣费；group list 看成员", 2, true);
    return { canvas, items: members, inGroup: items[0]!.key };
  }
  const canvases = [...new Set(items.map(item => item.canvas.id))];
  if (canvases.length > 1) throw new CliError("PARAM_INVALID", "layout 须同画布节点", "未扣费；按画布分别排版", 2, true);
  const parents = [...new Set(items.map(item => (item.node as any).parentNode ?? null))];
  if (parents.length > 1) {
    throw new CliError("PARAM_INVALID", "节点不在同一层级（有的在组里）", "未扣费；组内排版用 layout arrange --key group/<组名>", 2, true);
  }
  return { canvas: items[0]!.canvas, items, inGroup: null as string | null };
}

export async function commandLayoutArrange(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const { canvas, items, inGroup } = svc.layoutTargets(refs, args);
  const cols = Math.min(Math.max(Number(flag(args, "cols") ?? 4) || 4, 1), 12);
  const gapX = Math.max(Number(flag(args, "gap-x") ?? 440) || 440, 80);
  const gapY = Math.max(Number(flag(args, "gap-y") ?? 360) || 360, 80);
  const sorted = [...items].sort((left, right) => left.key.localeCompare(right.key, "zh-CN", { numeric: true }));
  const origin = inGroup ? { x: 24, y: 40 } : {
    x: Math.min(...sorted.map(item => item.node.position?.x ?? 0)),
    y: Math.min(...sorted.map(item => item.node.position?.y ?? 0)),
  };
  const plan = sorted.map((item, index) => ({
    key: item.key,
    from: { x: item.node.position?.x ?? 0, y: item.node.position?.y ?? 0 },
    to: { x: origin.x + (index % cols) * gapX, y: origin.y + Math.floor(index / cols) * gapY },
  }));
  if (!hasFlag(args, "dry-run")) {
    sorted.forEach((item, index) => { item.node.position = plan[index]!.to; });
    if (inGroup) {
      const group = canvas.canvas.nodes.find(node => nodeKey(node) === inGroup);
      if (group) {
        const rows = Math.ceil(sorted.length / cols);
        (group as any).style = {
          ...((group as any).style ?? {}),
          width: `${24 + cols * gapX}px`, height: `${40 + rows * gapY + 24}px`,
        };
      }
    }
    await svc.writeCanvases([canvas]);
  }
  return {
    dryRun: hasFlag(args, "dry-run"), canvas: canvas.name, inGroup, cols, count: sorted.length, plan,
    hint: hasFlag(args, "dry-run") ? "dry-run 未写画布；去掉 --dry-run 真排版" : "canvas get 回读位置",
  };
}

export async function commandLayoutAlign(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const { canvas, items, inGroup } = svc.layoutTargets(refs, args);
  const axis = (flag(args, "axis") ?? "x").toLowerCase();
  if (axis !== "x" && axis !== "y") {
    throw new CliError("PARAM_INVALID", `--axis 须 x 或 y（收到 ${axis}）`, "未扣费；x=左对齐，y=顶对齐", 2, true);
  }
  const target = Math.min(...items.map(item => item.node.position?.[axis] ?? 0));
  const plan = items.map(item => ({
    key: item.key,
    from: { x: item.node.position?.x ?? 0, y: item.node.position?.y ?? 0 },
    to: { x: axis === "x" ? target : item.node.position?.x ?? 0, y: axis === "y" ? target : item.node.position?.y ?? 0 },
  }));
  if (!hasFlag(args, "dry-run")) {
    items.forEach((item, index) => { item.node.position = plan[index]!.to; });
    await svc.writeCanvases([canvas]);
  }
  return {
    dryRun: hasFlag(args, "dry-run"), canvas: canvas.name, inGroup, axis, target, count: items.length, plan,
    hint: hasFlag(args, "dry-run") ? "dry-run 未写画布；去掉 --dry-run 真对齐" : "canvas get 回读位置",
  };
}
