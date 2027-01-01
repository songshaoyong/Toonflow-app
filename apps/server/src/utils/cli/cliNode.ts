import { mkdir, readFile, stat } from "@toonflow/file";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { copyFile } from "node:fs/promises";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { listMediaModels } from "@/utils/media/generation";
import { createHeadlessCanvasContext } from "@/utils/canvas/headless";
import { cliCommands } from "./registry";
import { type Args, type CanvasNode, type CanvasRef, CliError, type NodeRef, assetPromptIssues, createTypeMap, flag, flagAll, generationTypes, hasFlag, keySelectors, nodeLabel, parseArgs, parseAssetKey, validateArgs } from "./cliShared";
import type { CliService } from "./service";

// cliNode 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

export async function resolveModel(svc: CliService, modelId: string, mediaType?: string) {
  const models = await listMediaModels();
  const hits = models.filter(model => model.modelId === modelId || `${model.providerId}/${model.modelId}` === modelId);
  const hit = mediaType ? hits.find(model => (model as any).type === mediaType) ?? hits[0] : hits[0];
  if (!hit) {
    throw new CliError("PARAM_INVALID", `找不到模型：${modelId}`, "未扣费；先跑 model list 查准确模型ID", 2, true);
  }
  return hit;
}

export async function applyNodeFields(svc: CliService, item: NodeRef, args: Args) {
  // --param 只许生成参数白名单：prompt/model/outputs/cliKey/cliRef/cliRefs/mediaTask 等
  // 受控字段一律禁写，改提示词走 --prompt（资产规范校验）、改模型走 --model（目录校验），
  // 产物/引用/任务状态只能由生成与 ref 命令写。node create/update/batch 共用本入口。
  const paramWhitelist = new Set(["ratio", "size", "duration", "resolution", "mode", "generateAudio",
    "language", "sampleRate", "format", "seed", "negativePrompt", "width", "height", "fps", "quality"]);
  for (const pair of flagAll(args, "param")) {
    const field = pair.slice(0, pair.indexOf("="));
    if (!paramWhitelist.has(field)) {
      throw new CliError("PARAM_INVALID", `--param 禁写受控字段「${field}」（${item.key}）`,
        `未扣费、未写入；--param 只许 ${[...paramWhitelist].join("/")}；改提示词用 --prompt、改模型用 --model、引用用 ref create`, 2, true);
    }
  }
  const name = flag(args, "name");
  if (name) item.node.data = { ...item.node.data, label: name };
  const prompt = flag(args, "prompt");
  if (prompt !== undefined) {
    // 资产 key 提示词硬门禁（create/update/batch 同一入口）：不合格整命令拦截并给改法，非资产不误伤。
    const issues = assetPromptIssues(item.key, prompt);
    if (issues.length) {
      throw new CliError("PARAM_INVALID", `${item.key} 资产规范不合格：${issues.join("；")}`,
        `未扣费、未写入；用 asset build --key ${item.key} --style <画风摘要≤80字> --anchor ... 程序拼装，或按上列逐项改`, 2, true, false, { issues });
    }
    item.node.data = { ...item.node.data, prompt };
  }
  const modelId = flag(args, "model");
  if (modelId) {
    const mediaType = generationTypes[item.node.type ?? ""];
    const model = await svc.resolveModel(modelId, mediaType);
    item.node.data = { ...item.node.data, model: JSON.stringify([model.providerId, model.modelId]) };
  }
  const asset = flag(args, "asset");
  if (asset) {
    if (parseAssetKey(item.key)) {
      throw new CliError("PARAM_INVALID", `资产变体 ${item.key} 禁用 --asset 直写产物（绕 QC/主图）`,
        `未扣费；手动图走 asset import --key ${item.key} --path <工作区图片> 登记候选，再 qc verdict + asset main`, 2, true);
    }
    if (item.node.type !== "remote-imageNode") {
      throw new CliError("PARAM_INVALID", "--asset 只用于 imageNode（本地图节点）",
        "未扣费；node create --type imageNode --asset <路径> 建图，再 ref create/edge create 连到镜头", 2, true);
    }
    item.node.data = { ...item.node.data, outputs: { image: { dataType: "IMAGE", value: { url: asset } } } };
  }
  for (const pair of flagAll(args, "param")) {
    const eq = pair.indexOf("=");
    if (eq < 1) throw new CliError("PARAM_INVALID", `参数格式应为 k=v：${pair}`, "未扣费；例 --param ratio=16:9", 2, true);
    const field = pair.slice(0, eq);
    const raw = pair.slice(eq + 1);
    const value = raw === "true" ? true : raw === "false" ? false : Number.isFinite(Number(raw)) && raw.trim() !== "" ? Number(raw) : raw;
    item.node.data = { ...item.node.data, [field]: value };
  }
}

export function nodeTemplate(svc: CliService, type: string, label: string, key: string): CanvasNode {
  const handles: Record<string, any[]> = {
    "remote-textNode": [
      { id: "in", type: "target", dataType: ["VIDEO", "IMAGE", "STRING", "FILE"], label: "输入" },
      { id: "text", type: "source", dataType: "STRING", label: "文本输出" },
    ],
    "remote-imageGenerationNode": [
      { id: "in", type: "target", dataType: ["IMAGE", "STRING"], label: "图片、文本输入" },
      { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
    ],
    "remote-videoGenerationNode": [
      { id: "in", type: "target", dataType: ["IMAGE", "VIDEO", "AUDIO", "STRING"], label: "参考输入" },
      { id: "video", type: "source", dataType: "VIDEO", label: "视频输出" },
    ],
    "remote-audioGenerationNode": [
      { id: "in", type: "target", dataType: ["IMAGE", "AUDIO", "STRING"], label: "输入" },
      { id: "audio", type: "source", dataType: "AUDIO", label: "音频输出" },
    ],
    "remote-imageNode": [
      { id: "in", type: "target", dataType: "IMAGE", label: "来源图片" },
      { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
    ],
  };
  return {
    id: randomUUID(), type, position: { x: 0, y: 0 },
    data: {
      handles: handles[type] ?? handles["remote-textNode"], label, cliKey: key,
      prompt: "", promptModel: [], model: "", ratio: "16:9", other: {}, outputs: {},
      ...(type === "remote-videoGenerationNode" ? { resolution: "", mode: "", generateAudio: true } : {}),
      ...(type === "remote-imageGenerationNode" ? { size: "" } : {}),
    },
  };
}

export async function upsertNode(svc: CliService, refs: CanvasRef[], args: Args, changed: Set<CanvasRef>): Promise<NodeRef> {
  const key = flag(args, "key");
  if (!key) throw new CliError("PARAM_INVALID", "node create 必须带 --key", "未扣费；key 例 cast/敖月.常态、E01/S03", 2, true);
  const existing = svc.allNodes(refs).find(item => item.key === key);
  if (existing) {
    await svc.applyNodeFields(existing, args);
    changed.add(existing.canvas);
    return existing;
  }
  const typeName = flag(args, "type") ?? (key.startsWith("E") ? "video" : "image");
  if (parseAssetKey(key) && !["image", "role", "scene", "prop"].includes(typeName)) {
    throw new CliError("PARAM_INVALID", `资产变体 ${key} 只能建图片生成节点（收到 --type ${typeName}）`,
      "未扣费；用 asset build --key <变体> 程序拼装建资产节点", 2, true);
  }
  const type = createTypeMap[typeName];
  if (!type) throw new CliError("PARAM_INVALID", `未知节点类型：${typeName}`, "未扣费；可选 image|video|role|scene|prop|text|audio", 2, true);
  const canvas = svc.pickCanvas(refs, args, key);
  const node = svc.nodeTemplate(type, flag(args, "name") ?? key, key);
  const index = canvas.canvas.nodes.length;
  node.position = { x: (index % 5) * 360, y: Math.floor(index / 5) * 280 };
  canvas.canvas.nodes.push(node);
  const item = { canvas, node, key };
  await svc.applyNodeFields(item, args);
  changed.add(canvas);
  return item;
}

export async function commandNodeCreate(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const changed = new Set<CanvasRef>();
  const item = await svc.upsertNode(refs, args, changed);
  svc.assertBaseRevision([...changed], flag(args, "base-revision"));
  if (!hasFlag(args, "dry-run")) await svc.writeCanvases([...changed], flag(args, "base-revision"));
  return { dryRun: hasFlag(args, "dry-run"), node: svc.nodeSummary(item, true, hasFlag(args, "full")) };
}

export async function commandNodeUpdate(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const items = svc.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
  const changed = new Set<CanvasRef>();
  for (const item of items) {
    await svc.applyNodeFields(item, args);
    changed.add(item.canvas);
  }
  svc.assertBaseRevision([...changed], flag(args, "base-revision"));
  if (!hasFlag(args, "dry-run")) await svc.writeCanvases([...changed], flag(args, "base-revision"));
  return { dryRun: hasFlag(args, "dry-run"), updated: items.map(item => svc.nodeSummary(item, true, hasFlag(args, "full"))) };
}

export async function commandNodeList(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const selectors = keySelectors(args);
  const items = selectors.length ? svc.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") }) : svc.allNodes(refs).filter(item => item.key && (hasFlag(args, "refs") || !svc.isRefInstance(item)));
  const limit = Math.min(Math.max(Number(flag(args, "limit") ?? 100) || 100, 1), 500);
  return { total: items.length, nodes: items.slice(0, limit).map(item => svc.nodeSummary(item, hasFlag(args, "config"), hasFlag(args, "full"))) };
}

export async function commandNodeGet(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const [item] = svc.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
  const referencedBy = svc.allNodes(refs)
    .filter(entry => entry.node.data?.cliRef?.fromKey === item!.key)
    .map(entry => entry.key);
  return {
    ...svc.nodeSummary(item!, true, hasFlag(args, "full")),
    data: item!.node.data,
    incoming: svc.incomingEdges(item!.canvas, item!.node.id),
    referencedBy,
  };
}

export async function commandNodeDelete(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const items = svc.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
  const impact = items.map(item => ({
    key: item.key, canvas: item.canvas.name,
    edges: item.canvas.canvas.edges.filter(edge => edge.source === item.node.id || edge.target === item.node.id).length,
    referencedBy: svc.allNodes(refs).filter(entry => entry.node.data?.cliRef?.fromKey === item.key).map(entry => entry.key),
  }));
  // 删母版有引用拦截：被引用实例/镜头声明/派生变体指向的资产节点不许删，先 unlink/dissolve。
  const state = await svc.readState();
  const blocked = impact.filter(entry => entry.referencedBy.length
    || Object.entries(state.assets.variants).some(([variantKey, record]: [string, any]) => record?.derivedFrom === entry.key && variantKey !== entry.key)
    || svc.allNodes(refs).some(other => Array.isArray(other.node.data?.cliRefs)
      && other.node.data.cliRefs.some((decl: any) => decl.fromKey === entry.key && decl.refKey === entry.key)));
  if (blocked.length) {
    throw new CliError("PRECONDITION_FAILED",
      `母版被引用不能删：${blocked.map(entry => `${entry.key}（引用：${entry.referencedBy.join("、") || "派生/声明"}）`).join("；")}`,
      "未扣费、未删；先 ref relationships --key <母版> 看影响面，ref unlink/dissolve 解除引用后再删", 3, true, false, { impact });
  }
  if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
    return { dryRun: true, impact, hint: "确认后加 --yes 真删（只删节点不删文件）" };
  }
  const changed = new Set<CanvasRef>();
  for (const item of items) {
    item.canvas.canvas.nodes = item.canvas.canvas.nodes.filter(node => node.id !== item.node.id);
    item.canvas.canvas.edges = item.canvas.canvas.edges.filter(edge => edge.source !== item.node.id && edge.target !== item.node.id);
    changed.add(item.canvas);
  }
  await svc.writeCanvases([...changed]);
  // 删变体节点清其确认/QC/主图记录，防同 key 重建后旧记录复活假装合格（预期清单保留）。
  const assetKeys = items.map(item => item.key).filter(key => parseAssetKey(key));
  if (assetKeys.length) {
    await svc.updateState(state => { for (const key of assetKeys) delete state.assets.variants[key]; });
  }
  return { deleted: impact };
}

export function splitLine(svc: CliService, line: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of line.matchAll(pattern)) tokens.push(match[1] ?? match[2] ?? match[3]!);
  return tokens;
}

export async function commandBatch(svc: CliService, args: Args, stdinText: string) {
  const batchId = flag(args, "batch-id");
  const state = await svc.readState();
  if (batchId && state.batches[batchId]) return { ...state.batches[batchId], idempotentReplay: true };
  const lines = stdinText.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (!lines.length) throw new CliError("PARAM_INVALID", "batch 输入为空", "未扣费；stdin 每行一条 node create/update 或 ref create", 2, true);
  const refs = await svc.listCanvasRefs();
  const changed = new Set<CanvasRef>();
  const warnings: string[] = [];
  const results: any[] = [];
  // 整批在内存草稿上顺序执行，任一行失败整批不写（事务回滚）。
  for (let index = 0; index < lines.length; index++) {
    const tokens = svc.splitLine(lines[index]!);
    try {
      const lineCommand = cliCommands.find(command => command.path.join(" ") === tokens.slice(0, 2).join(" "));
      let parsedLineArgs: Args | null = null;
      if (lineCommand && ["node create", "node update", "ref create"].includes(lineCommand.path.join(" "))) {
        parsedLineArgs = parseArgs(tokens.slice(2), lineCommand);
        validateArgs(lineCommand, parsedLineArgs);
        // 行内 --dry-run/--help/全局开关不得被静默忽略后真执行：整批拒绝、零写入。
        // 预检用 batch 本身的 --dry-run；--dry-run=false 明确不预检，按正常行执行。
        if (hasFlag(parsedLineArgs, "dry-run") || hasFlag(parsedLineArgs, "help")) {
          throw new CliError("PARAM_INVALID", "batch 行内不许 --dry-run/--help",
            "未扣费、整批未写；预检把 --dry-run 加在 batch 命令上：toonflow batch --dry-run", 2, true);
        }
        const globalInLine = ["json", "full", "jq", "server", "workspace"].find(name => flag(parsedLineArgs!, name) !== undefined);
        if (globalInLine) {
          throw new CliError("PARAM_INVALID", `batch 行内不许全局参数 --${globalInLine}`,
            "未扣费、整批未写；全局参数加在 batch 命令上", 2, true);
        }
        if (flag(parsedLineArgs, "base-revision") !== undefined) {
          throw new CliError("PARAM_INVALID", "batch 行内不许 --base-revision",
            "未扣费、整批未写；--base-revision 加在 batch 命令上", 2, true);
        }
      }
      if (tokens[0] === "node" && tokens[1] === "create") {
        const lineArgs = parsedLineArgs!;
        const item = await svc.upsertNode(refs, lineArgs, changed);
        results.push({ line: index + 1, op: "node create", key: item.key, canvas: item.canvas.name });
      } else if (tokens[0] === "node" && tokens[1] === "update") {
        const lineArgs = parsedLineArgs!;
        const items = svc.selectNodes(refs, keySelectors(lineArgs), { includeRefs: hasFlag(lineArgs, "refs") });
        for (const item of items) {
          await svc.applyNodeFields(item, lineArgs);
          changed.add(item.canvas);
        }
        results.push({ line: index + 1, op: "node update", keys: items.map(item => item.key) });
      } else if (tokens[0] === "ref" && tokens[1] === "create") {
        const lineArgs = parsedLineArgs!;
        const created = await svc.createRef(refs, lineArgs, changed);
        results.push({ line: index + 1, op: "ref create", ...created });
      } else if (tokens[0] === "node" && (tokens[1] === "run" || tokens[1] === "delete")) {
        throw new CliError("PARAM_INVALID", "batch 内不许生成/删除", "未扣费；生成走 credit estimate→approve→node run，删除走 node delete", 2, true);
      } else {
        throw new CliError("PARAM_INVALID", `batch 不支持的行：${lines[index]}`, "未扣费；只支持 node create/update、ref create", 2, true);
      }
    } catch (error) {
      if (error instanceof CliError) error.details = { line: index + 1, text: lines[index] };
      throw error;
    }
  }
  const dryRun = hasFlag(args, "dry-run");
  svc.assertBaseRevision([...changed], flag(args, "base-revision"));
  if (!dryRun) await svc.writeCanvases([...changed], flag(args, "base-revision"));
  const result = { dryRun, batchId: batchId ?? null, lines: lines.length, results, warnings, canvases: [...changed].map(ref => ref.name) };
  if (batchId && !dryRun) {
    await svc.updateState(current => { current.batches[batchId] = result; });
  }
  return result;
}

export async function commandNodeToolList(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const [item] = svc.selectNodes(refs, keySelectors(args));
  const headless = await createHeadlessCanvasContext(svc.cwd, {});
  try {
    const result = await headless.context.call({
      name: "getNodeTools",
      args: { canvasId: item!.canvas.id, nodeIds: [item!.node.id], limit: 50 },
    }) as any;
    return { key: item!.key, canvas: item!.canvas.name, tools: result?.nodeTools ?? [] };
  } finally {
    headless.dispose();
  }
}

export async function commandNodeToolRun(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const [item] = svc.selectNodes(refs, keySelectors(args));
  const tool = flag(args, "tool");
  if (!tool) throw new CliError("PARAM_INVALID", "node tool run 须 --tool node:<函数>", "未扣费；先 node tool list --key <key>", 2, true);
  if (/generate(Image|Video|Audio)$/.test(tool)) {
    throw new CliError("PERMISSION_DENIED", "生成类节点函数禁止直调", "未扣费；走 credit estimate→approve→node run 同一预算管线", 3, false);
  }
  let toolArgs: Record<string, unknown> = {};
  const rawArgs = flag(args, "args-json");
  if (rawArgs) {
    try { toolArgs = JSON.parse(rawArgs); } catch {
      throw new CliError("PARAM_INVALID", "--args-json 不是合法 JSON", "未扣费；例 --args-json '{\"prompt\":\"...\"}'", 2, true);
    }
  }
  // 节点函数旁路门禁：setPrompt 对资产走同一规范校验；setConfig 禁带受控字段；
  // 资产节点只许 getConfig/setConfig(模型参数)/setPrompt(规范过)/状态查询，setImage 等直写产物禁用。
  const toolName = tool.replace(/^node:/, "");
  const controlledInArgs = ["prompt", "outputs", "cliKey", "cliRef", "cliRefs", "mediaTask", "cliConfigHash", "assetLibraryPath"]
    .filter(field => field in toolArgs);
  if (toolName === "setConfig" && controlledInArgs.length) {
    throw new CliError("PARAM_INVALID", `node:setConfig 禁带受控字段：${controlledInArgs.join("、")}`,
      "未扣费、未写入；改提示词用 node update --prompt（资产规范校验）或 asset build，产物/引用只能由生成与 ref 命令写", 2, true);
  }
  if (parseAssetKey(item!.key)) {
    if (toolName === "setPrompt") {
      const issues = assetPromptIssues(item!.key, String(toolArgs.prompt ?? ""));
      if (issues.length) {
        throw new CliError("PARAM_INVALID", `${item!.key} 资产规范不合格：${issues.join("；")}`,
          `未扣费、未写入；用 asset build --key ${item!.key} 程序拼装`, 2, true, false, { issues });
      }
    } else if (!["getConfig", "setConfig", "getGenerationStatus", "cancelGeneration"].includes(toolName)) {
      throw new CliError("PERMISSION_DENIED", `资产节点 ${item!.key} 禁用 node:${toolName}（直写产物/文本绕 QC 主图）`,
        "未扣费；手动图走 asset import 登记候选，选图走 asset main，提示词走 asset build", 3, false);
    }
  }
  const headless = await createHeadlessCanvasContext(svc.cwd, {});
  try {
    const result = await headless.context.call({
      name: "nodeTools",
      args: { canvasId: item!.canvas.id, nodeId: item!.node.id, name: tool, args: toolArgs },
    });
    return { key: item!.key, tool, result: result ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError("PARAM_INVALID", message, "未扣费；node tool list 查可用函数与参数", 2, true);
  } finally {
    headless.dispose();
  }
}

export async function commandNodeSearch(svc: CliService, args: Args) {
  const keyword = args.positional.join(" ").trim().toLowerCase();
  if (!keyword) throw new CliError("PARAM_INVALID", "node search 须关键词", "未扣费；例 node search 敖月", 2, true);
  const refs = await svc.listCanvasRefs();
  const limit = Math.min(Math.max(Number(flag(args, "limit") ?? 50) || 50, 1), 500);
  const hits = svc.allNodes(refs).filter(item => {
    const haystack = `${item.key} ${nodeLabel(item.node)} ${item.node.type ?? ""} ${String(item.node.data?.prompt ?? "")}`.toLowerCase();
    return haystack.includes(keyword);
  });
  return { keyword, total: hits.length, nodes: hits.slice(0, limit).map(item => svc.nodeSummary(item)) };
}

// 产物复制到工作区 out 目录：不覆盖，同名不同内容自动加序号（即梦 out/ 不覆盖规则的简化版）。
export async function downloadOutputs(svc: CliService, items: NodeRef[], outDir: string) {
  const files: any[] = [];
  for (const item of items) {
    const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
    for (const [handle, output] of Object.entries(outputs) as [string, any][]) {
      const url = output?.value?.url;
      if (typeof url !== "string" || !url || /^https?:\/\//.test(url)) {
        files.push({ key: item.key, handle, skipped: url ? "远程地址不下载" : "无产物" });
        continue;
      }
      const { path: sourcePath } = await resolveWorkspacePath(svc.cwd, url).catch(() => ({ path: "" }));
      const info = sourcePath ? await stat(sourcePath).catch(() => null) : null;
      if (!info?.isFile()) {
        files.push({ key: item.key, handle, source: url, skipped: "源文件不存在" });
        continue;
      }
      const safeKey = (item.key || item.node.id).replace(/[\\/:*?"<>|]/g, "_");
      const ext = url.includes(".") ? url.slice(url.lastIndexOf(".")) : "";
      let target = `${outDir}/${safeKey}${ext}`;
      for (let index = 1; ; index++) {
        const { path: targetPath } = await resolveWorkspacePath(svc.cwd, target, true);
        const existing = await stat(targetPath).catch(() => null);
        if (!existing) {
          await mkdir(dirname(targetPath), { recursive: true });
          await copyFile(sourcePath, targetPath);
          files.push({ key: item.key, handle, source: url, path: target, size: info.size });
          break;
        }
        // 同大小不等于同内容：哈希一致才算 unchanged，异内容加序号新文件（不覆盖旧版）。
        if (existing.size === info.size) {
          const [sourceContent, existingContent] = await Promise.all([readFile(sourcePath), readFile(targetPath)]);
          const sameContent = createHash("sha256").update(sourceContent).digest("hex")
            === createHash("sha256").update(existingContent).digest("hex");
          if (sameContent) {
            files.push({ key: item.key, handle, source: url, path: target, size: info.size, unchanged: true });
            break;
          }
        }
        target = `${outDir}/${safeKey}.${index}${ext}`;
      }
    }
    if (!Object.keys(outputs).length) files.push({ key: item.key, skipped: "无产物（未生成）" });
  }
  return files;
}

export async function commandNodeDownload(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const items = svc.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
  const outDir = (flag(args, "out") ?? "out").replace(/\/$/, "");
  return { out: outDir, files: await svc.downloadOutputs(items, outDir) };
}

export async function commandResourceUpload(svc: CliService, args: Args) {
  // 客户端已把本地文件传到工作区（--path），这里验存在/大小/哈希并登记返回可用路径。
  const path = flag(args, "path") ?? flag(args, "target");
  if (!path) throw new CliError("PARAM_INVALID", "resource upload 须 --file <本地文件>（客户端上传）或 --path <工作区相对路径>", "未扣费", 2, true);
  const { path: absolute } = await resolveWorkspacePath(svc.cwd, path);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `工作区文件不存在：${path}`, "未扣费；外部用 resource upload --file <本地文件> 上传", 2, true);
  const content = await readFile(absolute);
  return {
    path, size: info.size, sha256: createHash("sha256").update(content).digest("hex").slice(0, 16),
    hint: `建图节点：node create --type imageNode --key <key> --asset ${path}，再 ref create/edge create 连镜头`,
  };
}
