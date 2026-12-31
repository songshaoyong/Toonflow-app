import { mkdir, readdir, readFile, stat, writeAtomic } from "@toonflow/file";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { canvasSchemas } from "@toonflow/tool-canvas/runtime";
import type { CanvasContext, CanvasToolCall, MediaModel, NodeToolInfo } from "@toonflow/tools-scaffold/runtime";
import { lockWorkspaceFiles, resolveWorkspacePath, renameWorkspaceFile } from "@/utils/workspace/files";
import { listNodeNames, readNode } from "@/utils/plugins/nodes";
import { getMediaPrice, listMediaModels } from "@/utils/media/generation";
import * as mediaTasks from "@/utils/media/tasks";
import { currentIdentity } from "@/utils/multiTenant/context";
import { writeAssetFile } from "@/utils/assets";
import { currencyOf, dispatchBudgetCaps, type DispatchBudget } from "@/utils/cli/registry";

type NodeHandleLike = {
  id?: string;
  type?: string;
  dataType?: string | string[];
  label?: string;
};

type CanvasNode = {
  id: string;
  type?: string;
  label?: unknown;
  parentNode?: string;
  position: { x: number; y: number };
  selected?: boolean;
  data: Record<string, unknown>;
  [key: string]: unknown;
};

type CanvasEdge = {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  [key: string]: unknown;
};

type CanvasFile = {
  toonflowCanvas: true;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: { x: number; y: number; zoom: number };
};

type NodeSummary = { id: string; type?: string; label: string; labelTruncated?: boolean; selected: boolean };
type EdgeSummary = { id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null };
type OmittedValue = { path: string[]; reason: string; total?: number; nextOffset?: number };
type ValueOptions = { textOffset: number; textLimit: number; valueOffset: number; valueLimit: number };

const encoder = new TextEncoder();
const responseBytes = 64 * 1024;
const pageBytes = 52 * 1024;
const scanLimit = 2000;
const reservedDirectories = new Set(["assets", ".agent", ".toonflowpresence"]);
const maxNodeWidth = 320;
const maxNodeHeight = 220;

function jsonSize(value: unknown, limit = responseBytes) {
  let remaining = limit;
  const ancestors = new Set<object>();
  function measure(current: unknown, depth: number) {
    if (remaining < 0) return;
    if (typeof current === "string") {
      if (current.length > remaining) { remaining = -1; return; }
      remaining -= encoder.encode(JSON.stringify(current)).length;
    } else if (current === null || typeof current !== "object") {
      remaining -= (JSON.stringify(current) ?? "null").length;
    } else {
      const prototype = Object.getPrototypeOf(current);
      if (depth > 64 || ancestors.has(current) || typeof Reflect.get(current, "toJSON") === "function"
        || (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null)) { remaining = -1; return; }
      ancestors.add(current);
      remaining -= 2;
      let count = 0;
      if (Array.isArray(current)) {
        if (current.length > remaining) remaining = -1;
        else for (let index = 0; index < current.length && remaining >= 0; index++) {
          if (index) remaining--;
          measure(current[index], depth + 1);
        }
      } else {
        for (const key in current) {
          if (!Object.hasOwn(current, key)) continue;
          const entry = Reflect.get(current, key);
          if (entry === undefined || typeof entry === "function") continue;
          if (count++) remaining--;
          measure(key, depth + 1);
          remaining--;
          measure(entry, depth + 1);
          if (remaining < 0) break;
        }
      }
      ancestors.delete(current);
    }
  }
  measure(value, 0);
  return limit - remaining;
}

// ACT: 与前端 canvasQueries 的投影规则保持一致，仅遍历有界字段和字符串，不调用节点自定义 toJSON。
function projectValue(value: unknown, options: ValueOptions, path: string[] = []) {
  const truncated: OmittedValue[] = [];
  let remaining = 36 * 1024;
  let visited = 0;
  const ancestors = new Set<object>();
  function omit(path: string[], reason: string, extra: Partial<OmittedValue> = {}) {
    const entry = { path, reason, ...extra };
    truncated.push(entry);
    remaining -= jsonSize(entry) + 1;
    return null;
  }
  function copy(current: unknown, path: string[], depth: number): unknown {
    if (jsonSize(path, 2048) > 2048) return omit(path.slice(0, -1), "pathBytesLimit");
    const reserve = jsonSize(path) + 1024;
    if (remaining < reserve || ++visited > 256) return omit(path, "budget");
    if (typeof current === "string") {
      const offset = options.textOffset;
      const end = Math.min(current.length, offset + options.textLimit, offset + Math.floor((remaining - reserve) / 6));
      const text = current.slice(offset, end);
      remaining -= jsonSize(text);
      if (offset > 0 || end < current.length) omit(path, "text", { total: current.length, ...(end < current.length ? { nextOffset: end } : {}) });
      return text;
    }
    if (current === null || typeof current === "number" || typeof current === "boolean") { remaining -= 32; return current; }
    if (typeof current !== "object") return null;
    if (path.length >= 64) return omit(path, "pathDepthLimit");
    if (depth >= 6) return omit(path, "depth");
    if (ancestors.has(current)) return omit(path, "circular");
    ancestors.add(current);
    const offset = depth === 0 ? options.valueOffset : 0;
    const result: unknown[] | Record<string, unknown> = Array.isArray(current) ? [] : Object.create(null);
    let count = 0;
    if (Array.isArray(current)) {
      for (let index = offset; index < current.length; index++) {
        if (count >= options.valueLimit || remaining < reserve || visited >= 256) {
          omit(path, "entries", { total: current.length, nextOffset: index });
          break;
        }
        (result as unknown[]).push(copy(current[index], [...path, String(index)], depth + 1));
        count++;
      }
      if (offset > 0 && offset + count >= current.length) omit(path, "entries", { total: current.length });
    } else {
      let index = 0;
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue;
        if (index++ < offset) continue;
        if (count >= options.valueLimit || remaining < reserve || visited >= 256) {
          omit(path, "entries", { nextOffset: index - 1 });
          break;
        }
        if (key.length > 256) { omit(path, "keyTooLong", { nextOffset: index }); break; }
        remaining -= jsonSize(key) + 2;
        (result as Record<string, unknown>)[key] = copy(Reflect.get(current, key), [...path, key], depth + 1);
        count++;
      }
      if (offset > 0 && !truncated.some(item => item.path === path)) omit(path, "entries");
    }
    ancestors.delete(current);
    return result;
  }
  return { value: copy(value, path, 0), truncated };
}

function nodeLabel(node: CanvasNode) {
  const label = typeof node.data?.label === "string" ? node.data.label : typeof node.label === "string" ? node.label : node.id;
  return label;
}

function canvasNodeSummary(node: CanvasNode): NodeSummary {
  const label = nodeLabel(node);
  return { id: node.id, type: node.type, label: label.slice(0, 512), ...(label.length > 512 ? { labelTruncated: true } : {}), selected: !!node.selected };
}

function canvasEdgeSummary(edge: CanvasEdge): EdgeSummary {
  return { id: edge.id, source: edge.source, target: edge.target, sourceHandle: edge.sourceHandle, targetHandle: edge.targetHandle };
}

function encodeCursor(offset: number) {
  return JSON.stringify({ o: offset });
}

function decodeCursor(cursor: string | undefined) {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(cursor) as { o?: unknown };
    if (!parsed || typeof parsed !== "object" || !Number.isSafeInteger(parsed.o) || (parsed.o as number) < 0) throw new Error("bad");
    return parsed.o as number;
  } catch {
    throw new Error("分页游标无效。首次查询请省略 cursor；续页时请原样传入上次返回的 nextCursor。");
  }
}

function isTypeCompatible(sourceType: NodeHandleLike["dataType"], targetType: NodeHandleLike["dataType"]) {
  const list = (value: NodeHandleLike["dataType"]) => (Array.isArray(value) ? value : [value])
    .filter((item): item is string => typeof item === "string")
    .flatMap(item => item.split(",")).map(item => item.trim()).filter(Boolean);
  const sourceTypes = list(sourceType);
  const targetTypes = list(targetType);
  return sourceTypes.length > 0 && targetTypes.length > 0
    && (sourceTypes.includes("*") || targetTypes.includes("*") || sourceTypes.some(type => targetTypes.includes(type)));
}

function normalizeCanvasName(name: string) {
  const value = name.trim();
  if (!value || value.length > 120 || /[<>:"/\\|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
    throw new Error("画布名称不是有效文件名");
  }
  return value;
}

function coreNodeTemplates(): Record<string, (label: string) => Record<string, unknown>> {
  return {
    "remote-textNode": label => ({
      handles: [
        { id: "in", type: "target", dataType: ["VIDEO", "IMAGE", "STRING", "FILE"], label: "视频、图片、文本、文件输入" },
        { id: "text", type: "source", dataType: "STRING", label: "文本输出" },
      ],
      label,
      prompt: "",
      promptModel: [],
      model: "",
      text: "",
      outputs: {},
    }),
    "remote-imageGenerationNode": label => ({
      handles: [
        { id: "in", type: "target", dataType: ["IMAGE", "STRING"], label: "图片、文本输入" },
        { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
      ],
      label,
      prompt: "",
      promptModel: [],
      inpaintPrompt: "",
      inpaintPromptModel: [],
      model: "",
      size: "",
      ratio: "16:9",
      other: {},
      outputs: {},
    }),
    "remote-videoGenerationNode": label => ({
      handles: [
        { id: "in", type: "target", dataType: ["IMAGE", "VIDEO", "AUDIO", "STRING"], label: "图片、视频、音频、文本输入" },
        { id: "video", type: "source", dataType: "VIDEO", label: "视频输出" },
      ],
      label,
      prompt: "",
      promptModel: [],
      model: "",
      resolution: "",
      mode: "",
      generateAudio: true,
      ratio: "9:16",
      other: {},
      outputs: {},
    }),
    "remote-audioGenerationNode": label => ({
      handles: [
        { id: "in", type: "target", dataType: ["IMAGE", "AUDIO", "STRING"], label: "图片或音频限1个，文本不限" },
        { id: "audio", type: "source", dataType: "AUDIO", label: "音频输出" },
      ],
      label,
      prompt: "",
      promptModel: [],
      model: "",
      language: "zh-CN",
      sampleRate: 24000,
      format: "mp3",
      other: {},
      outputs: {},
    }),
    "remote-imageNode": label => ({
      handles: [
        { id: "in", type: "target", dataType: "IMAGE", label: "来源图片" },
        { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
      ],
      label,
      outputs: {},
    }),
    "remote-videoNode": label => ({
      handles: [{ id: "video", type: "source", dataType: "VIDEO", label: "视频输出" }],
      label,
      outputs: {},
    }),
    "remote-audioNode": label => ({
      handles: [{ id: "audio", type: "source", dataType: "AUDIO", label: "音频输出" }],
      label,
      outputs: {},
    }),
  };
}

const nodeVolatileFields = new Set([
  "outputs", "status", "mediaSize", "candidates", "error", "mediaTask", "initialized", "selected",
  "prompt", "promptModel", "inpaintPrompt", "inpaintPromptModel", "text", "textSnapshot", "textPath", "label",
]);

// ==================== 核心节点 nodeTools（服务端无头实现） ====================

const coreNodeTypes = new Set([
  "remote-textNode", "remote-imageNode", "remote-videoNode", "remote-audioNode",
  "remote-imageGenerationNode", "remote-videoGenerationNode", "remote-audioGenerationNode",
]);

const defaultVideoRatios = ["16:9", "9:16", "1:1", "4:3", "3:4"];
const audioLanguageOptions = [
  { label: "中文", value: "zh-CN" },
  { label: "英文", value: "en" },
];
const audioSampleRateOptions = [8000, 16000, 24000, 48000];
const audioFormatOptions = ["wav", "mp3", "pcm", "ogg_opus"];

type HeadlessNodeToolDefinition = { name: `node:${string}`; description: string; schema: z.ZodType };

const emptySchema = z.strictObject({});
const promptSchema = z.strictObject({ prompt: z.string() });
const textSchema = z.strictObject({ text: z.string() });
const mediaPathSchema = (kind: "image" | "video" | "audio") => z.strictObject({
  path: z.string().min(1).max(4096),
  mimeType: z.string().regex(new RegExp(`^${kind}/[a-zA-Z0-9.+-]+$`)),
});
const imageConfigSchema = z.strictObject({
  providerId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  size: z.string().min(1).optional(),
  ratio: z.string().min(1).optional(),
  other: z.record(z.string(), z.json()).optional(),
}).refine(args => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供");
const videoConfigSchema = z.strictObject({
  providerId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  duration: z.number().positive().optional(),
  resolution: z.string().min(1).optional(),
  ratio: z.string().min(1).optional(),
  mode: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  generateAudio: z.boolean().optional(),
  other: z.record(z.string(), z.json()).optional(),
}).refine(args => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供");
const audioConfigSchema = z.strictObject({
  providerId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  language: z.string().optional(),
  sampleRate: z.number().int().positive().optional(),
  format: z.string().optional(),
  other: z.record(z.string(), z.json()).optional(),
}).refine(args => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供");

const generationStatusTool = (): HeadlessNodeToolDefinition => ({
  name: "node:getGenerationStatus",
  description: "查询节点生成或恢复状态（idle/running/succeeded/failed）、当前输出和最近一次错误。生成或恢复失败即结束任务，可直接重新生成；仅画布关闭时中断的任务会在重新打开后自动复查",
  schema: emptySchema,
});
const cancelGenerationTool = (): HeadlessNodeToolDefinition => ({
  name: "node:cancelGeneration",
  description: "明确放弃当前任务并停止等待，允许之后重新生成；结果未知时须先核对供应商任务。cancellationRequested 表示已发出停止请求，不会删除已有输出，不能保证供应商撤销任务或费用",
  schema: emptySchema,
});

function nodeToolCatalogForType(type: string | undefined): HeadlessNodeToolDefinition[] {
  switch (type) {
    case "remote-textNode":
      return [{ name: "node:setText", description: "修改此节点的文本输出", schema: textSchema }];
    case "remote-imageNode":
      return [{ name: "node:setImage", description: "选择工作区内已有的图片文件作为此节点的输出，path 使用工作区相对路径", schema: mediaPathSchema("image") }];
    case "remote-videoNode":
      return [{ name: "node:setVideo", description: "选择工作区内已有的视频文件作为此节点的输出，path 使用工作区相对路径", schema: mediaPathSchema("video") }];
    case "remote-audioNode":
      return [{ name: "node:setAudio", description: "选择工作区内已有的音频文件作为此节点的输出，path 使用工作区相对路径", schema: mediaPathSchema("audio") }];
    case "remote-imageGenerationNode":
      return [
        {
          name: "node:getConfig",
          description: "读取此图片生成节点的当前模型、分辨率、比例、自定义配置 other 及可选图片模型能力，models 中的 rules 声明自定义字段，不含密钥；未声明分辨率或比例时分别使用 2K、16:9",
          schema: emptySchema,
        },
        {
          name: "node:setConfig",
          description: "修改此图片生成节点的模型、分辨率、比例或自定义配置 other；先用 getConfig 查询可选能力，providerId 与 modelId 必须同时提供；other 按目标模型 rules 的 field 和值要求填写，仅更新传入字段，其余保留，切换模型时使用新模型默认值；不修改提示词、不启动生成",
          schema: imageConfigSchema,
        },
        {
          name: "node:setPrompt",
          description: "修改此节点的普通图片生成提示词，仅接收 prompt，支持 {{ref 1}} 等参考标记；分辨率 size、比例 ratio 等配置须先用 node:getConfig 查询能力，再单独调用 node:setConfig；不修改局部重绘提示词，不启动生成",
          schema: promptSchema,
        },
        {
          name: "node:generateImage",
          description: "启动此节点的后台普通图片生成，使用普通生成提示词、模型、分辨率、比例和参考图片；局部重绘模式下须先退出；立即返回已开始，用 getGenerationStatus 查询完成结果，cancelGeneration 停止生成",
          schema: emptySchema,
        },
        generationStatusTool(),
        cancelGenerationTool(),
      ];
    case "remote-videoGenerationNode":
      return [
        {
          name: "node:getConfig",
          description: "读取此视频生成节点的当前配置、自定义配置 other、可选视频模型能力及适合当前引用的模式，models 中的 rules 声明自定义字段，不含密钥；ratios 为当前时长与分辨率的可选比例，其他组合见 durationResolutionMap",
          schema: emptySchema,
        },
        {
          name: "node:setConfig",
          description: "修改此视频生成节点的模型、时长、分辨率、比例、模式、声音或自定义配置 other；先用 getConfig 查询能力，providerId 与 modelId 必须同时提供；other 按目标模型 rules 的 field 和值要求填写，仅更新传入字段，其余保留，切换模型时使用新模型默认值；mode 使用返回的原始字符串或数组，须匹配当前引用；不修改提示词、不启动生成",
          schema: videoConfigSchema,
        },
        {
          name: "node:setPrompt",
          description: "修改此节点的视频生成提示词，仅接收 prompt，支持 {{ref 1}} 等参考标记；时长 duration、分辨率等配置须先用 node:getConfig 查询能力，再单独调用 node:setConfig；不启动生成",
          schema: promptSchema,
        },
        {
          name: "node:generateVideo",
          description: "启动此节点的后台视频生成，使用当前提示词、模型、模式、时长、分辨率、比例和参考素材；立即返回已开始，用 getGenerationStatus 查询完成结果，cancelGeneration 停止生成",
          schema: emptySchema,
        },
        generationStatusTool(),
        cancelGenerationTool(),
      ];
    case "remote-audioGenerationNode":
      return [
        {
          name: "node:getConfig",
          description: "读取此音频生成节点的配置、自定义配置 other、可选音频模型、语种、采样率、输出格式与输入数量限制，models 中的 rules 声明自定义字段，不含密钥；文本不限，图片与音频互斥且合计最多一个，具体模型能力由供应商校验",
          schema: emptySchema,
        },
        {
          name: "node:setConfig",
          description: "修改音频生成模型、语种、采样率、格式或自定义配置 other；先用 getConfig 查询选项，providerId 与 modelId 必须同时提供；other 按目标模型 rules 的 field 和值要求填写，仅更新传入字段，其余保留，切换模型时使用新模型默认值；不修改提示词、不启动生成",
          schema: audioConfigSchema,
        },
        {
          name: "node:setPrompt",
          description: "修改此节点的音频生成提示词或待朗读文本，仅接收 prompt，支持 {{ref 1}} 等参考标记；语种 language、采样率 sampleRate、格式 format 等配置须先用 node:getConfig 查询能力，再单独调用 node:setConfig；不启动生成",
          schema: promptSchema,
        },
        {
          name: "node:generateAudio",
          description: "使用当前提示词、模型、语种、采样率、格式和可选参考图片或音频启动后台生成；图片与音频互斥且合计最多一个，文本不限；立即返回已开始，用 getGenerationStatus 查询结果、cancelGeneration 停止",
          schema: emptySchema,
        },
        generationStatusTool(),
        cancelGenerationTool(),
      ];
    default:
      return [];
  }
}

function modelKeyOf(choice: { providerId: string; modelId: string }) {
  return JSON.stringify([choice.providerId, choice.modelId]);
}

function parseModelKey(raw: unknown): { providerId: string; modelId: string } | null {
  try {
    const value = JSON.parse(String(raw ?? ""));
    if (!Array.isArray(value) || value.length !== 2 || !value.every(item => typeof item === "string")) return null;
    return { providerId: value[0], modelId: value[1] };
  } catch {
    return null;
  }
}

function findHeadlessModel(models: MediaModel[], identity: { providerId: string; modelId: string } | null | undefined) {
  if (!identity) return undefined;
  return models.find(model => model.providerId === identity.providerId && (model.modelId === identity.modelId
    || (identity.providerId === "multiTenant" && (model as { routeId?: string }).routeId === identity.modelId)));
}

function collectFormFields(rules: unknown, fields: Map<string, Record<string, unknown>> = new Map()) {
  if (!Array.isArray(rules)) return fields;
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const item = rule as Record<string, unknown>;
    if (typeof item.field === "string") fields.set(item.field, item);
    collectFormFields(item.children, fields);
    if (Array.isArray(item.control)) for (const control of item.control) collectFormFields((control as Record<string, unknown>)?.rule, fields);
  }
  return fields;
}

function modelFormValues(model: MediaModel, values: Record<string, unknown> = {}, updates: Record<string, unknown> = {}) {
  const fields = collectFormFields((model as { rules?: unknown }).rules);
  for (const [field, value] of Object.entries(updates)) {
    const rule = fields.get(field);
    if (!rule) throw new Error(`当前模型不支持自定义配置 ${field}，请查看 getConfig 返回的模型 rules`);
    const type = String(rule.type ?? "").toLowerCase();
    const props = (rule.props ?? {}) as Record<string, unknown>;
    const options = type === "switch" ? [props.activeValue ?? true, props.inactiveValue ?? false]
      : Array.isArray(rule.options) ? (rule.options as { value?: unknown }[]).map(option => option?.value) : undefined;
    if (options) {
      const multiple = type === "checkbox" || props.multiple === true;
      if (multiple ? Array.isArray(value) && value.every(item => options.includes(item)) : options.includes(value)) continue;
      throw new Error(`自定义配置 ${field} 须为${multiple ? "数组，元素取自" : "以下取值之一"}：${JSON.stringify(options)}，收到 ${JSON.stringify(value)}`);
    }
    const valueKinds: Record<string, string> = { input: "string", inputnumber: "number" };
    const kindOf = (value: unknown) => Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    const expected = valueKinds[type] ?? (rule.value === undefined || rule.value === null ? undefined : kindOf(rule.value));
    if (expected && value !== null && kindOf(value) !== expected) throw new Error(`自定义配置 ${field} 须为 ${expected} 类型，收到 ${JSON.stringify(value)}`);
  }
  const nextValues = { ...values, ...updates };
  return Object.fromEntries([...fields].map(([field, rule]) => [field, Object.hasOwn(nextValues, field) ? nextValues[field] : rule.value]));
}

function imageSizeOptions(choice: MediaModel | undefined) {
  return choice?.imageSizes?.length ? choice.imageSizes : ["2K"];
}

function imageRatioOptions(choice: MediaModel | undefined) {
  return choice?.imageRatios?.length ? choice.imageRatios : ["16:9"];
}

function videoDurations(choice: MediaModel) {
  return [...new Set((choice.durationResolutionMap ?? []).flatMap(item => item.duration))].sort((a, b) => a - b);
}

function videoResolutions(choice: MediaModel, duration?: number) {
  return [...new Set((choice.durationResolutionMap ?? []).filter(item => item.duration.includes(duration!)).flatMap(item => item.resolution))]
    .sort((left, right) => (Number.parseFloat(left) || Infinity) - (Number.parseFloat(right) || Infinity));
}

function videoRatios(choice: MediaModel, duration?: number, resolution?: string) {
  const mappings = choice.durationResolutionMap ?? [];
  if (!mappings.length) return [...defaultVideoRatios];
  const rows = mappings.filter(row => (duration === undefined || row.duration.includes(duration))
    && (!resolution || row.resolution.includes(resolution)));
  return [...new Set(rows.flatMap(row => row.ratio?.length ? row.ratio : defaultVideoRatios))];
}

function selectVideoRatio(ratios: string[], current: string) {
  if (ratios.includes(current)) return current;
  return ratios.includes("9:16") ? "9:16" : ratios[0] ?? "";
}

type IncomingReference = { dataType?: string; value?: unknown };

function collectIncomingReferences(canvas: CanvasFile, node: CanvasNode): IncomingReference[] {
  const nodeById = new Map(canvas.nodes.map(item => [item.id, item]));
  const orderValue = (node.data?.referenceOrder as Record<string, unknown> | undefined)?.in;
  const order = Array.isArray(orderValue) ? orderValue.map(item => String(item)) : [];
  const orderIndex = new Map(order.map((item, index) => [item, index]));
  const edges = canvas.edges.filter(edge => edge.target === node.id && edge.targetHandle === "in");
  const keyOf = (edge: CanvasEdge) => encodeURIComponent(JSON.stringify([edge.source, edge.sourceHandle]));
  return edges
    .map((edge, index) => ({ edge, index }))
    .sort((left, right) => {
      const leftOrder = orderIndex.get(keyOf(left.edge));
      const rightOrder = orderIndex.get(keyOf(right.edge));
      if (leftOrder === undefined && rightOrder === undefined) return left.index - right.index;
      if (leftOrder === undefined) return 1;
      if (rightOrder === undefined) return -1;
      return leftOrder - rightOrder;
    })
    .map(({ edge }) => {
      const source = nodeById.get(edge.source);
      const output = source?.data?.outputs && typeof source.data.outputs === "object"
        ? (source.data.outputs as Record<string, unknown>)[String(edge.sourceHandle)]
        : undefined;
      if (!output || typeof output !== "object") return { dataType: undefined, value: undefined };
      const record = output as { dataType?: unknown; value?: unknown };
      return { dataType: typeof record.dataType === "string" ? record.dataType : undefined, value: record.value };
    });
}

function matchingVideoModes(choice: MediaModel | undefined, counts: { image: number; video: number; audio: number }) {
  return ((choice?.mode ?? []) as unknown[]).filter(mode => {
    if (Array.isArray(mode)) {
      return counts.image + counts.video + counts.audio > 0 && Object.entries(counts).every(([type, count]) =>
        count <= Number(String(mode.find(item => String(item).startsWith(`${type}Reference:`)) ?? "").split(":")[1] ?? 0));
    }
    if (mode === "text") return counts.image + counts.video + counts.audio === 0;
    if (counts.video || counts.audio) return false;
    if (mode === "singleImage") return counts.image === 1;
    if (mode === "startEndRequired") return counts.image === 2;
    return ["endFrameOptional", "startFrameOptional"].includes(String(mode)) && counts.image >= 1 && counts.image <= 2;
  });
}

function referencePrompt(prompt: string, references: IncomingReference[]) {
  return [
    prompt.trim(),
    ...references.flatMap((item, index) => item.dataType === "STRING" && typeof item.value === "string" && item.value.trim() ? [`参考 ${index + 1}：\n${item.value.trim()}`] : []),
  ].filter(Boolean).join("\n\n");
}

function promptReferencesMedia(references: IncomingReference[], prompt: string) {
  for (const item of references) {
    if (!item.dataType || item.value === undefined || item.value === null) throw new Error("引用节点暂无内容，请先补充引用内容");
  }
  for (const match of prompt.matchAll(/\{\{ref (\d+)\}\}/g)) {
    const reference = references[Number(match[1]) - 1];
    if (!reference) throw new Error(`引用标记 ${match[0]} 没有对应素材，请重新选择引用`);
    if (reference.dataType === "STRING" && !(typeof reference.value === "string" && reference.value.trim())) throw new Error(`参考 ${match[1]} 的文本为空，请补充内容或移除提示词中的引用`);
  }
}

export function isHeadlessCanvasContext(value: unknown): value is CanvasContext {
  return !!value && headlessContexts.has(value as CanvasContext);
}

/** 无头画布执行器开关：环境变量 TOONFLOW_CANVAS_HEADLESS=0/false/off/no 时停用。 */
export function isHeadlessCanvasEnabled() {
  const raw = String(process.env.TOONFLOW_CANVAS_HEADLESS ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

/** 派单提示是否要求画布操作（无浏览器桥且无头执行器停用时据此直接报错，不静默降级）。 */
export function promptRequestsCanvas(prompt: string) {
  return /(画布|canvas)/i.test(String(prompt || ""));
}

const headlessContexts = new WeakSet<object>();

export async function createHeadlessCanvasContext(cwd: string, options: { budget?: DispatchBudget } = {}): Promise<{ context: CanvasContext; dispose: () => void }> {
  const budget = options.budget;
  const budgetUsed = { calls: 0, credits: 0, rhCoins: 0, localSeconds: 0 };
  let defaultCanvasId = "";
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const selections = new Map<string, Set<string>>();

  const canvases = await listCanvases();
  defaultCanvasId = canvases[0]?.id ?? "";
  if (defaultCanvasId) {
    try {
      const canvas = await readCanvas(defaultCanvasId);
      selections.set(defaultCanvasId, new Set(canvas.nodes.filter(node => node.selected).map(node => node.id)));
    } catch {
      defaultCanvasId = "";
    }
  }

  async function withFileLock<T>(paths: string[], task: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const release = lockWorkspaceFiles(paths);
        try {
          return await task();
        } finally {
          release();
        }
      } catch (error) {
        if ((error as { code?: string })?.code === "EBUSY" && attempt < 40) {
          await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
          continue;
        }
        throw error;
      }
    }
  }

  async function listCanvases(): Promise<{ id: string; name: string }[]> {
    const entries: { relativePath: string; name: string }[] = [];
    const rootEntries = await readdir(cwd, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of rootEntries) {
      if (entry.isDirectory()) {
        if (reservedDirectories.has(entry.name.toLowerCase())) continue;
        const children = await readdir(join(cwd, entry.name), { withFileTypes: true }).catch(() => []);
        for (const child of children) {
          if (child.isFile() && /\.json$/i.test(child.name)) entries.push({ relativePath: `${entry.name}/${child.name}`, name: child.name });
        }
      } else if (entry.isFile() && /\.json$/i.test(entry.name)) {
        entries.push({ relativePath: entry.name, name: entry.name });
      }
    }
    const loaded: { id: string; name: string }[] = [];
    for (const entry of entries) {
      const path = join(cwd, entry.relativePath);
      try {
        const data = JSON.parse(await readFile(path, "utf8")) as Partial<CanvasFile>;
        if (data?.toonflowCanvas !== true || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) continue;
        loaded.push({ id: entry.relativePath.split(sep).join("/"), name: entry.name.slice(0, -5) });
      } catch {
        // 非画布或损坏 JSON 跳过
      }
    }
    return loaded.sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { numeric: true }));
  }

  async function listNodeTypes(): Promise<{ type: string; label: string }[]> {
    const names = await listNodeNames();
    const types: { type: string; label: string }[] = [];
    for (const name of names) {
      try {
        const metadata = await readNode(name);
        if (metadata.enabled === false) continue;
        types.push({ type: `remote-${name}`, label: metadata.displayName || name });
      } catch {
        // 损坏或当前不可用的节点不列出
      }
    }
    return types.sort((left, right) => left.type.localeCompare(right.type));
  }

  async function readCanvas(canvasId: string): Promise<CanvasFile> {
    if (!canvasId) throw new Error("请先选择画布");
    const { path } = await resolveWorkspacePath(cwd, canvasId);
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info?.isFile()) throw new Error("画布不存在：" + canvasId);
    let data: unknown;
    try {
      data = JSON.parse(await readFile(path, "utf8"));
    } catch {
      throw new Error("画布文件格式无效");
    }
    const canvas = data as Partial<CanvasFile>;
    if (canvas?.toonflowCanvas !== true || !Array.isArray(canvas.nodes) || !Array.isArray(canvas.edges)
      || !canvas.viewport || ![canvas.viewport.x, canvas.viewport.y, canvas.viewport.zoom].every(Number.isFinite) || canvas.viewport.zoom <= 0) {
      throw new Error("画布文件格式无效");
    }
    for (const node of canvas.nodes) if (!node || typeof node.id !== "string") throw new Error("画布文件格式无效");
    for (const edge of canvas.edges) if (!edge || typeof edge.id !== "string" || typeof edge.source !== "string" || typeof edge.target !== "string") throw new Error("画布文件格式无效");
    return canvas as CanvasFile;
  }

  async function mutateCanvas<T>(canvasId: string, task: (canvas: CanvasFile, path: string) => T | Promise<T>): Promise<T> {
    if (!canvasId) throw new Error("请先选择画布");
    const { path } = await resolveWorkspacePath(cwd, canvasId);
    return withFileLock([path], async () => {
      const canvas = await readCanvas(canvasId);
      const result = await task(canvas, path);
      const text = `${JSON.stringify(canvas, null, 2)}\n`;
      await writeAtomic(path, text);
      return result;
    });
  }

  function selectedSet(canvasId: string, canvas?: CanvasFile) {
    let set = selections.get(canvasId);
    if (!set) {
      set = new Set((canvas?.nodes ?? []).filter(node => node.selected).map(node => node.id));
      selections.set(canvasId, set);
    }
    return set;
  }

  function findNode(canvas: CanvasFile, nodeId: string) {
    const node = canvas.nodes.find(item => item.id === nodeId);
    if (!node) throw new Error(`节点不存在：${nodeId}`);
    return node;
  }

  function nodeInfo(node: CanvasNode) {
    return { node: { ...canvasNodeSummary(node), position: { x: node.position.x, y: node.position.y } } };
  }

  function canvasOverview(canvasId: string, canvas: CanvasFile | null) {
    return {
      canvasId,
      id: canvasId,
      nodeCount: canvas?.nodes.length ?? 0,
      edgeCount: canvas?.edges.length ?? 0,
      selectedCount: selectedSet(canvasId, canvas ?? undefined).size,
      viewport: canvas ? { ...canvas.viewport } : { x: 0, y: 0, zoom: 1 },
      hasMore: false,
      nextCursor: null,
    };
  }

  function fitViewport(nodes: CanvasNode[]) {
    if (!nodes.length) return { x: 0, y: 0, zoom: 1 };
    const minX = Math.min(...nodes.map(node => node.position.x));
    const maxX = Math.max(...nodes.map(node => node.position.x + maxNodeWidth));
    const minY = Math.min(...nodes.map(node => node.position.y));
    const maxY = Math.max(...nodes.map(node => node.position.y + maxNodeHeight));
    const width = Math.max(1, maxX - minX + 80);
    const height = Math.max(1, maxY - minY + 80);
    const zoom = Math.min(1, Math.max(0.1, Math.min(1200 / width, 800 / height)));
    return {
      x: Math.round((600 - (minX + maxX) / 2 * zoom) * 100) / 100,
      y: Math.round((400 - (minY + maxY) / 2 * zoom) * 100) / 100,
      zoom: Math.round(zoom * 100) / 100,
    };
  }

  async function resolveTemplateData(type: string, label: string): Promise<Record<string, unknown>> {
    const core = coreNodeTemplates()[type];
    if (core) return structuredClone(core(label));
    // ACT: 非核心节点暂无静态模板，尝试从工作区已有同类型节点克隆骨架并清掉内容与运行态字段。
    for (const list of await listCanvases()) {
      try {
        const canvas = await readCanvas(list.id);
        const sample = canvas.nodes.find(node => node.type === type);
        if (!sample) continue;
        const data = structuredClone(sample.data);
        for (const key of nodeVolatileFields) delete data[key];
        return { ...data, label, handles: Array.isArray(data.handles) ? data.handles : [], outputs: {} };
      } catch {
        // ignore broken canvas
      }
    }
    return { label, handles: [], outputs: {} };
  }

  async function ingestGeneratedImage(canvasId: string, nodeId: string, file: { path: string; mimeType: string }, mediaType: "image" | "video" | "audio" = "image") {
    // 实体资产图（cast/scene/prop 变体）生成后不自动进全局素材库：
    // QC pass + 选主图记理由后由 CLI asset main/qc verdict 入库为母版，未 QC 不得入库。
    // 非资产生成保持原自动入库行为。
    try {
      const preCanvas = await readCanvas(canvasId);
      const preNode = findNode(preCanvas, nodeId);
      const cliKey = typeof preNode.data.cliKey === "string" ? preNode.data.cliKey : "";
      if (/^(cast|scene|prop)\/[^.@/]+\.[^.@/]+$/.test(cliKey)) {
        await mutateCanvas(canvasId, target => {
          const targetNode = findNode(target, nodeId);
          targetNode.data = { ...targetNode.data, assetLibraryStatus: "待QC+主图后入库（未QC不入库母版）" };
        });
        return;
      }
    } catch { /* 读不到节点时走原入库路径，下方会显式记录失败 */ }
    try {
      const { path } = await resolveWorkspacePath(cwd, file.path);
      const content = await readFile(path);
      const canvas = await readCanvas(canvasId);
      const node = findNode(canvas, nodeId);
      const label = nodeLabel(node);
      const category = mediaType === "video" ? "视频" : mediaType === "audio" ? "音频"
        : /^角色/.test(label) ? "角色" : /^场景/.test(label) ? "场景" : /^道具/.test(label) ? "道具" : "图片";
      const project = basename(cwd) || "项目";
      const extension = (file.path.split(".").pop() || "png").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
      const stem = (label || "生成图片").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80);
      const libraryPath = `${project}/${category}/${stem}-${Date.now().toString(36)}.${extension}`;
      const saved = await writeAssetFile(libraryPath, content);
      await mutateCanvas(canvasId, target => {
        const targetNode = findNode(target, nodeId);
        const { assetLibraryError: _cleared, ...rest } = targetNode.data;
        targetNode.data = { ...rest, assetLibraryPath: saved.path };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[HeadlessCanvas] 生成图入库素材库失败：", message);
      await mutateCanvas(canvasId, target => {
        const targetNode = findNode(target, nodeId);
        targetNode.data = { ...targetNode.data, assetLibraryError: message };
      }).catch(() => {});
    }
  }

  async function nodeModelsOfType(type: "image" | "video" | "audio") {
    return (await listMediaModels()).filter(model => model.type === type);
  }

  async function setMediaNodeOutput(canvasId: string, nodeId: string, kind: "image" | "video" | "audio", path: string, mimeType: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { path: absolute } = await resolveWorkspacePath(cwd, path);
    const info = await stat(absolute);
    if (!info.isFile()) throw new Error("文件不存在或不是普通文件");
    const label = kind === "image" ? "图片" : kind === "video" ? "视频" : "音频";
    if (!info.size || info.size > 100 * 1024 * 1024) throw new Error(`${label}不能为空且不能超过 100 MB`);
    const handle = kind;
    const output = { dataType: kind === "image" ? "IMAGE" : kind === "video" ? "VIDEO" : "AUDIO", value: { url: path, mimeType } };
    return mutateCanvas(canvasId, canvas => {
      const node = findNode(canvas, nodeId);
      const outputs = node.data.outputs && typeof node.data.outputs === "object" ? { ...(node.data.outputs as Record<string, unknown>) } : {};
      outputs[handle] = output;
      node.data = { ...node.data, outputs };
      return output;
    });
  }

  function videoCountsOf(refs: IncomingReference[]) {
    return {
      image: refs.filter(item => item.dataType === "IMAGE").length,
      video: refs.filter(item => item.dataType === "VIDEO").length,
      audio: refs.filter(item => item.dataType === "AUDIO").length,
    };
  }

  function selectedVideoMode(choice: MediaModel | undefined, rawMode: unknown) {
    const modes = ((choice?.mode ?? []) as unknown[]);
    const match = modes.find(item => JSON.stringify(item) === rawMode);
    if (match !== undefined) return match;
    try { return JSON.parse(String(rawMode ?? "")); } catch { return undefined; }
  }

  function videoConfigResult(choice: MediaModel | undefined, data: Record<string, unknown>, refs: IncomingReference[], models: MediaModel[]) {
    const ident = parseModelKey(data.model);
    return {
      config: {
        providerId: choice?.providerId ?? ident?.providerId ?? "",
        modelId: choice?.modelId ?? ident?.modelId ?? "",
        duration: data.duration,
        resolution: data.resolution,
        ratio: data.ratio,
        mode: selectedVideoMode(choice, data.mode),
        generateAudio: data.generateAudio,
        other: { ...(data.other && typeof data.other === "object" ? data.other as Record<string, unknown> : {}) },
      },
      models,
      ratios: videoRatios(choice ?? ({ durationResolutionMap: [] } as unknown as MediaModel), data.duration as number | undefined, data.resolution as string | undefined),
      matchingModes: matchingVideoModes(choice, videoCountsOf(refs)),
    };
  }

  function normalizeVideoData(data: Record<string, unknown>, choice: MediaModel, refs: IncomingReference[]) {
    const durations = videoDurations(choice);
    const duration = durations.includes(Number(data.duration)) ? Number(data.duration) : durations[0];
    const resolutions = videoResolutions(choice, duration);
    const resolution = resolutions.includes(String(data.resolution ?? "")) ? String(data.resolution) : resolutions[0] ?? "";
    const ratios = videoRatios(choice, duration, resolution);
    const ratio = selectVideoRatio(ratios, String(data.ratio ?? ""));
    const matches = matchingVideoModes(choice, videoCountsOf(refs));
    const modes = (choice.mode ?? []) as unknown[];
    let mode = matches.find(item => JSON.stringify(item) === data.mode)
      ?? matches.find(Array.isArray) ?? matches.find(item => item === "singleImage")
      ?? matches.find(item => item === "endFrameOptional") ?? matches[0]
      ?? modes.find(item => JSON.stringify(item) === data.mode)
      ?? modes.find(Array.isArray) ?? modes[0];
    if (choice.audio !== "optional") data.generateAudio = choice.audio === true;
    data.duration = duration;
    data.resolution = resolution;
    data.ratio = ratio;
    data.mode = mode === undefined ? "" : JSON.stringify(mode);
    return mode;
  }

  async function startNodeGeneration(canvasId: string, nodeId: string, mediaType: "image" | "video" | "audio", signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const canvas = await readCanvas(canvasId);
    const node = findNode(canvas, nodeId);
    const data = { ...node.data } as Record<string, any>;
    const existingTask = data.mediaTask as Record<string, unknown> | undefined;
    if (existingTask && ["submitting", "running"].includes(String(existingTask.state))) {
      throw new Error(mediaType === "image" ? "图片正在生成，请等待完成" : mediaType === "video" ? "视频正在生成，请等待完成" : "音频正在生成，请等待完成");
    }
    const models = await nodeModelsOfType(mediaType);
    const ident = parseModelKey(data.model);
    const choice = findHeadlessModel(models, ident);
    if (!choice) throw new Error(mediaType === "image" ? "请先选择图片模型" : mediaType === "video" ? "请先选择视频模型" : "请先选择音频模型");
    const rawPrompt = String(data.prompt ?? "");
    if (!rawPrompt.trim()) throw new Error(mediaType === "audio" ? "请输入生成提示词或待朗读文本" : "请输入生成提示词");
    const refs = collectIncomingReferences(canvas, node);
    promptReferencesMedia(refs, rawPrompt);
    const prompt = referencePrompt(rawPrompt, refs);
    const identity = { providerId: choice.providerId, modelId: choice.modelId };
    let request: Record<string, unknown>;
    const normalized: Record<string, unknown> = {};

    if (mediaType === "image") {
      const sizes = imageSizeOptions(choice);
      const ratios = imageRatioOptions(choice);
      let size = String(data.size ?? "");
      if (!sizes.includes(size)) size = [...sizes].sort((a, b) => (Number.parseFloat(a) || Infinity) - (Number.parseFloat(b) || Infinity))[0]!;
      let ratio = String(data.ratio ?? "");
      if (!ratios.includes(ratio)) ratio = ratios.includes("16:9") ? "16:9" : ratios[0]!;
      normalized.size = size;
      normalized.ratio = ratio;
      if (!data.other || typeof data.other !== "object") normalized.other = {};
      const images = refs.flatMap(item => item.dataType === "IMAGE" && item.value && typeof item.value === "object"
        ? [{ path: String((item.value as { url?: unknown }).url ?? ""), mimeType: String((item.value as { mimeType?: unknown }).mimeType ?? "") }] : [])
        .filter(item => item.path && item.mimeType);
      request = {
        ...identity, prompt, size, ratio,
        ...(data.other && typeof data.other === "object" && Object.keys(data.other).length ? { other: data.other } : {}),
        outputDirectory: `assets/${nodeId}`,
        ...(images.length ? { images } : {}),
      };
    } else if (mediaType === "video") {
      const mode = normalizeVideoData(data, choice, refs);
      const selectedMode = selectedVideoMode(choice, data.mode);
      const frameMode = ["startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(selectedMode));
      const matches = matchingVideoModes(choice, videoCountsOf(refs));
      if (Array.isArray(choice.mode) && choice.mode.length && !matches.length) throw new Error("当前模型没有适合这些参考素材的生成模式，请更换模型或调整引用");
      const images: { path: string; mimeType: string }[] = [];
      const videos: { path: string; mimeType: string }[] = [];
      const audios: { path: string; mimeType: string }[] = [];
      let imageIndex = 0, videoIndex = 0, audioIndex = 0;
      const referenceOrder: unknown[] = [];
      for (const item of refs) {
        if (item.dataType === "IMAGE" && item.value && typeof item.value === "object") {
          images.push({ path: String((item.value as { url?: unknown }).url ?? ""), mimeType: String((item.value as { mimeType?: unknown }).mimeType ?? "") });
          referenceOrder.push({ type: "image", index: imageIndex++ });
        } else if (item.dataType === "VIDEO" && item.value && typeof item.value === "object") {
          videos.push({ path: String((item.value as { url?: unknown }).url ?? ""), mimeType: String((item.value as { mimeType?: unknown }).mimeType ?? "") });
          referenceOrder.push({ type: "video", index: videoIndex++ });
        } else if (item.dataType === "AUDIO" && item.value && typeof item.value === "object") {
          audios.push({ path: String((item.value as { url?: unknown }).url ?? ""), mimeType: String((item.value as { mimeType?: unknown }).mimeType ?? "") });
          referenceOrder.push({ type: "audio", index: audioIndex++ });
        } else {
          referenceOrder.push({ type: "text" });
        }
      }
      const usableImages = images.filter(item => item.path && item.mimeType);
      const firstFrame = frameMode && (selectedMode !== "startFrameOptional" || usableImages.length > 1) ? usableImages[0] : undefined;
      const lastFrame = frameMode ? usableImages[selectedMode === "startFrameOptional" && usableImages.length === 1 ? 0 : 1] : undefined;
      normalized.duration = data.duration;
      normalized.resolution = data.resolution;
      normalized.ratio = data.ratio;
      normalized.mode = data.mode;
      normalized.generateAudio = data.generateAudio;
      if (!data.other || typeof data.other !== "object") normalized.other = {};
      const resolvedOrder = referenceOrder.map(reference => {
        const item = reference as { type?: string; index?: number };
        if (frameMode && item.type === "image") return { type: item.index === 0 && firstFrame ? "firstFrame" : "lastFrame" };
        return reference;
      });
      request = {
        ...identity, prompt,
        ...(selectedMode !== undefined ? { mode: selectedMode } : {}),
        duration: data.duration, resolution: data.resolution, ratio: data.ratio,
        ...(data.generateAudio !== undefined ? { generateAudio: data.generateAudio } : {}),
        ...(data.other && typeof data.other === "object" && Object.keys(data.other).length ? { other: data.other } : {}),
        outputDirectory: `assets/${nodeId}`,
        ...(frameMode ? {} : { images: usableImages }),
        ...(videos.filter(item => item.path && item.mimeType).length ? { videos: videos.filter(item => item.path && item.mimeType) } : {}),
        ...(audios.filter(item => item.path && item.mimeType).length ? { audios: audios.filter(item => item.path && item.mimeType) } : {}),
        ...(firstFrame ? { firstFrame } : {}),
        ...(lastFrame ? { lastFrame } : {}),
        ...(referenceOrder.length ? { referenceOrder: resolvedOrder } : {}),
      };
      void mode;
    } else {
      if (!audioLanguageOptions.some(item => item.value === data.language) || !audioSampleRateOptions.includes(Number(data.sampleRate))
        || !audioFormatOptions.includes(String(data.format))) throw new Error("请重新选择有效的语种、采样率和输出格式");
      const mediaRefs = refs.filter(item => item.dataType === "IMAGE" || item.dataType === "AUDIO");
      if (mediaRefs.length > 1) throw new Error("图片和音频不能同时引用，且合计最多引用一个；文本数量不限");
      const images = refs.flatMap(item => item.dataType === "IMAGE" && item.value && typeof item.value === "object"
        ? [{ path: String((item.value as { url?: unknown }).url ?? ""), mimeType: String((item.value as { mimeType?: unknown }).mimeType ?? "") }] : []).filter(item => item.path && item.mimeType);
      const audios = refs.flatMap(item => item.dataType === "AUDIO" && item.value && typeof item.value === "object"
        ? [{ path: String((item.value as { url?: unknown }).url ?? ""), mimeType: String((item.value as { mimeType?: unknown }).mimeType ?? "") }] : []).filter(item => item.path && item.mimeType);
      if (!data.other || typeof data.other !== "object") normalized.other = {};
      request = {
        ...identity, prompt,
        language: String(data.language), sampleRate: Number(data.sampleRate), format: String(data.format),
        ...(data.other && typeof data.other === "object" && Object.keys(data.other).length ? { other: data.other } : {}),
        outputDirectory: `assets/${nodeId}`,
        ...(images.length ? { images } : {}),
        ...(audios.length ? { audios } : {}),
      };
    }

    // 派单预算三币种都计：币种看模型来源（workflow:/app: = rhCoins，哪怕 provider=jimeng），
    // 核对对应上限，未设上限的币种按 0（未授权）。
    let estimatedAmount = 0;
    let estimatedCurrency = currencyOf(choice.providerId, choice.modelId);
    if (budget?.maxCalls !== undefined && budgetUsed.calls + 1 > budget.maxCalls) {
      throw new Error(`已达到本次派单的生成调用上限（${budget.maxCalls} 次），已自动停止继续生成`);
    }
    if (budget) {
      const quote = await getMediaPrice(cwd, mediaType, request as never, signal);
      const amount = quote?.totalAmount;
      if (amount === undefined) throw new Error("无法获取本次生成的估价，不能核对派单预算上限，已停止生成");
      const cap = budget[dispatchBudgetCaps[estimatedCurrency]] ?? 0;
      if (budgetUsed[estimatedCurrency] + amount > cap) {
        throw new Error(`已达到本次派单的 ${estimatedCurrency} 上限（${cap}），已自动停止（已用 ${budgetUsed[estimatedCurrency]}，本次需 ${amount}）`);
      }
      estimatedAmount = amount;
    }
    const owner = currentIdentity();
    const taskId = randomUUID();
    const baseTask = { taskId, directory: cwd, canvasPath: canvasId, nodeId, mediaType, providerId: choice.providerId, modelId: choice.modelId, state: "submitting" };
    await mutateCanvas(canvasId, target => {
      const targetNode = findNode(target, nodeId);
      targetNode.data = { ...targetNode.data, ...normalized, mediaTask: baseTask };
    });
    try {
      await mediaTasks.start(cwd, taskId, mediaType, request as never, { nodeId, canvasPath: canvasId }, owner);
      budgetUsed.calls += 1;
      budgetUsed[estimatedCurrency] += estimatedAmount;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await mutateCanvas(canvasId, target => {
        const targetNode = findNode(target, nodeId);
        const task = targetNode.data.mediaTask as Record<string, unknown> | undefined;
        targetNode.data = { ...targetNode.data, mediaTask: { ...(task ?? baseTask), state: "failed", resumable: false, error: message } };
      }).catch(() => {});
      throw error;
    }
    await mutateCanvas(canvasId, target => {
      const targetNode = findNode(target, nodeId);
      const task = targetNode.data.mediaTask as Record<string, unknown> | undefined;
      if (task && task.taskId === taskId) targetNode.data = { ...targetNode.data, mediaTask: { ...task, state: "running" } };
    }).catch(() => {});
    void (async () => {
      try {
        const files = await mediaTasks.wait(cwd, taskId, owner);
        const first = files[0];
        await mutateCanvas(canvasId, target => {
          const targetNode = findNode(target, nodeId);
          const outputs = { ...(targetNode.data.outputs && typeof targetNode.data.outputs === "object" ? targetNode.data.outputs as Record<string, unknown> : {}) };
          if (first) {
            outputs[mediaType] = { dataType: mediaType === "image" ? "IMAGE" : mediaType === "video" ? "VIDEO" : "AUDIO", value: { url: first.path, mimeType: first.mimeType } };
          }
          const task = targetNode.data.mediaTask as Record<string, unknown> | undefined;
          targetNode.data = { ...targetNode.data, outputs, mediaTask: { ...(task ?? baseTask), taskId, state: "succeeded", applied: true } };
        });
        if (first) await ingestGeneratedImage(canvasId, nodeId, first, mediaType);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await mutateCanvas(canvasId, target => {
          const targetNode = findNode(target, nodeId);
          const task = targetNode.data.mediaTask as Record<string, unknown> | undefined;
          targetNode.data = { ...targetNode.data, mediaTask: { ...(task ?? baseTask), taskId, state: "failed", resumable: false, error: message } };
        }).catch(() => {});
      }
    })();
    return { status: "generating" };
  }

  async function nodeGenerationStatus(canvasId: string, nodeId: string) {
    const canvas = await readCanvas(canvasId);
    const node = findNode(canvas, nodeId);
    const data = node.data as Record<string, any>;
    const task = data.mediaTask as Record<string, any> | undefined;
    const outputs = data.outputs && typeof data.outputs === "object" ? data.outputs : {};
    if (!task || typeof task.taskId !== "string") return { status: "idle", outputs };
    let state = String(task.state ?? "running");
    let errorText = typeof task.error === "string" ? task.error : "";
    let resumable = task.resumable === true;
    let applied = task.applied === true;
    let filesFromResult: { path: string; mimeType: string; mediaType?: string }[] = [];
    const owner = currentIdentity();
    try {
      const [snap] = await mediaTasks.status(cwd, [task.taskId], true, owner);
      state = String(snap.state);
      resumable = snap.resumable;
      const result = (snap as { result?: { data?: { path: string; mimeType: string; mediaType?: string }[] | null; message?: string } }).result;
      if (state === "succeeded") {
        filesFromResult = result?.data ?? [];
      } else if (state === "failed" || state === "cancelled") {
        errorText = result?.message || errorText || (state === "cancelled" ? "生成已取消" : "媒体生成失败");
      }
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    }
    if (state === "succeeded" && !applied && filesFromResult[0]) {
      const mediaType = String(task.mediaType);
      const first = filesFromResult[0]!;
      await mutateCanvas(canvasId, target => {
        const targetNode = findNode(target, nodeId);
        const nextOutputs = { ...(targetNode.data.outputs && typeof targetNode.data.outputs === "object" ? targetNode.data.outputs as Record<string, unknown> : {}) };
        nextOutputs[mediaType] = { dataType: mediaType === "image" ? "IMAGE" : mediaType === "video" ? "VIDEO" : "AUDIO", value: { url: first.path, mimeType: first.mimeType } };
        const current = targetNode.data.mediaTask as Record<string, unknown> | undefined;
        targetNode.data = { ...targetNode.data, outputs: nextOutputs, mediaTask: { ...(current ?? task), state: "succeeded", applied: true } };
      });
      applied = true;
    } else if ((state === "failed" || state === "cancelled") && String(task.state) !== state) {
      await mutateCanvas(canvasId, target => {
        const targetNode = findNode(target, nodeId);
        const current = targetNode.data.mediaTask as Record<string, unknown> | undefined;
        targetNode.data = { ...targetNode.data, mediaTask: { ...(current ?? task), state, resumable: false, error: errorText } };
      }).catch(() => {});
    }
    const fresh = await readCanvas(canvasId);
    const freshNode = findNode(fresh, nodeId);
    const freshData = freshNode.data as Record<string, any>;
    const freshOutputs = freshData.outputs && typeof freshData.outputs === "object" ? freshData.outputs : {};
    const summary = { taskId: String(task.taskId), state, resumable };
    const status = state === "succeeded" ? "succeeded" : state === "failed" || state === "cancelled" ? "failed" : "running";
    const budgetInfo = budget ? { budget: { usedCalls: budgetUsed.calls, usedCredits: budgetUsed.credits, usedByCurrency: { credits: budgetUsed.credits, rhCoins: budgetUsed.rhCoins, localSeconds: budgetUsed.localSeconds }, ...budget } } : {};
    const assetLibraryPath = typeof freshData.assetLibraryPath === "string" ? freshData.assetLibraryPath : undefined;
    const assetLibraryError = typeof freshData.assetLibraryError === "string" ? freshData.assetLibraryError : undefined;
    return {
      status, outputs: freshOutputs, task: summary,
      ...(errorText ? { error: errorText } : {}),
      ...(assetLibraryPath ? { assetLibraryPath } : {}),
      ...(assetLibraryError ? { assetLibraryError } : {}),
      ...budgetInfo,
    };
  }

  async function cancelNodeGeneration(canvasId: string, nodeId: string) {
    const canvas = await readCanvas(canvasId);
    const node = findNode(canvas, nodeId);
    const data = node.data as Record<string, any>;
    const task = data.mediaTask as Record<string, any> | undefined;
    let cancellationRequested = false;
    if (task && typeof task.taskId === "string") {
      const state = String(task.state ?? "");
      cancellationRequested = ["submitting", "running", "interrupted"].includes(state) || (!state && !task.applied);
      if (cancellationRequested) {
        await mediaTasks.cancel(cwd, [task.taskId], currentIdentity());
        await mutateCanvas(canvasId, target => {
          const targetNode = findNode(target, nodeId);
          const current = targetNode.data.mediaTask as Record<string, unknown> | undefined;
          targetNode.data = { ...targetNode.data, mediaTask: { ...(current ?? task), state: "cancelled", resumable: false, error: "生成已取消" } };
        });
      }
    }
    const status = await nodeGenerationStatus(canvasId, nodeId);
    return { ...status, cancellationRequested };
  }

  async function runNodeTool(canvasId: string, nodeId: string, rawName: string, rawArgs: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const canvasBefore = await readCanvas(canvasId);
    const nodeBefore = findNode(canvasBefore, nodeId);
    const type = String(nodeBefore.type || "");
    if (!coreNodeTypes.has(type)) {
      throw new Error(`无头不支持：节点 ${nodeLabel(nodeBefore)}（${type || "未知类型"}）不是内置核心节点，服务端无法调用它的节点函数`);
    }
    const def = nodeToolCatalogForType(type).find(item => item.name === rawName);
    if (!def) throw new Error(`节点未注册函数 ${rawName}，请先通过 getNodeTools 查询可用节点函数`);
    const args = def.schema.parse(rawArgs) as Record<string, any>;
    const name = rawName.slice(5);
    const data = nodeBefore.data as Record<string, any>;

    if (type === "remote-textNode" && name === "setText") {
      signal?.throwIfAborted();
      const text = String(args.text ?? "");
      const textPath = `assets/${nodeId}/content.md`;
      const { path } = await resolveWorkspacePath(cwd, textPath, true);
      await withFileLock([path], async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeAtomic(path, text);
      });
      signal?.throwIfAborted();
      return mutateCanvas(canvasId, canvas => {
        const node = findNode(canvas, nodeId);
        const outputs = node.data.outputs && typeof node.data.outputs === "object" ? { ...(node.data.outputs as Record<string, unknown>) } : {};
        outputs.text = { dataType: "STRING", value: text };
        node.data = { ...node.data, text, textPath, outputs };
        return { text };
      });
    }
    if (type === "remote-imageNode" && name === "setImage") return setMediaNodeOutput(canvasId, nodeId, "image", args.path, args.mimeType, signal);
    if (type === "remote-videoNode" && name === "setVideo") return setMediaNodeOutput(canvasId, nodeId, "video", args.path, args.mimeType, signal);
    if (type === "remote-audioNode" && name === "setAudio") return setMediaNodeOutput(canvasId, nodeId, "audio", args.path, args.mimeType, signal);

    if (type === "remote-imageGenerationNode") {
      if (name === "getConfig") {
        const models = await nodeModelsOfType("image");
        const ident = parseModelKey(data.model);
        return {
          config: {
            providerId: ident?.providerId ?? "",
            modelId: ident?.modelId ?? "",
            size: data.size,
            ratio: data.ratio,
            other: { ...(data.other && typeof data.other === "object" ? data.other as Record<string, unknown> : {}) },
          },
          models,
        };
      }
      if (name === "setConfig") {
        const models = await nodeModelsOfType("image");
        return mutateCanvas(canvasId, canvas => {
          const node = findNode(canvas, nodeId);
          const currentData = node.data as Record<string, any>;
          const currentTask = currentData.mediaTask as Record<string, unknown> | undefined;
          if (currentTask && ["submitting", "running"].includes(String(currentTask.state))) throw new Error("节点正在生成或删除，请稍后修改配置");
          const currentIdent = parseModelKey(currentData.model);
          const currentModel = findHeadlessModel(models, currentIdent);
          const choice = args.modelId === undefined ? currentModel : findHeadlessModel(models, { providerId: String(args.providerId), modelId: String(args.modelId) });
          if (!choice) throw new Error("请选择 getConfig 返回的有效图片模型");
          const sizes = imageSizeOptions(choice);
          const ratios = imageRatioOptions(choice);
          if (args.size !== undefined && !sizes.includes(args.size)) throw new Error(`当前模型不支持分辨率 ${args.size}，可选：${sizes.join("、")}`);
          if (args.ratio !== undefined && !ratios.includes(args.ratio)) throw new Error(`当前模型不支持比例 ${args.ratio}，可选：${ratios.join("、")}`);
          const sameModel = !!currentModel && !!currentIdent && currentModel.providerId === currentIdent.providerId && currentModel.modelId === currentIdent.modelId;
          const other = modelFormValues(choice, sameModel && currentData.other && typeof currentData.other === "object" ? currentData.other : {}, args.other ?? {});
          let size = args.size ?? String(currentData.size ?? "");
          if (!sizes.includes(size)) size = [...sizes].sort((a, b) => (Number.parseFloat(a) || Infinity) - (Number.parseFloat(b) || Infinity))[0]!;
          let ratio = args.ratio ?? String(currentData.ratio ?? "");
          if (!ratios.includes(ratio)) ratio = ratios.includes("16:9") ? "16:9" : ratios[0]!;
          node.data = { ...currentData, model: modelKeyOf(choice), size, ratio, other, prompt: currentData.prompt ?? "", promptModel: currentData.promptModel ?? [] };
          return {
            config: { providerId: choice.providerId, modelId: choice.modelId, size, ratio, other },
            models,
          };
        });
      }
      if (name === "setPrompt") {
        return mutateCanvas(canvasId, canvas => {
          const node = findNode(canvas, nodeId);
          const prompt = String(args.prompt ?? "");
          node.data = { ...node.data, prompt, promptModel: prompt.split("\n").map(text => [{ type: "Write", text }]) };
          return { prompt };
        });
      }
      if (name === "generateImage") return startNodeGeneration(canvasId, nodeId, "image", signal);
    }

    if (type === "remote-videoGenerationNode") {
      if (name === "getConfig") {
        const models = await nodeModelsOfType("video");
        const ident = parseModelKey(data.model);
        const choice = findHeadlessModel(models, ident);
        const refs = collectIncomingReferences(canvasBefore, nodeBefore);
        return videoConfigResult(choice, data, refs, models);
      }
      if (name === "setConfig") {
        const models = await nodeModelsOfType("video");
        return mutateCanvas(canvasId, canvas => {
          const node = findNode(canvas, nodeId);
          const currentData = node.data as Record<string, any>;
          const currentTask = currentData.mediaTask as Record<string, unknown> | undefined;
          if (currentTask && ["submitting", "running"].includes(String(currentTask.state))) throw new Error("节点正在生成或删除，请稍后修改配置");
          const refs = collectIncomingReferences(canvas, node);
          const counts = videoCountsOf(refs);
          const currentIdent = parseModelKey(currentData.model);
          const currentModel = findHeadlessModel(models, currentIdent);
          const choice = args.modelId === undefined ? currentModel : findHeadlessModel(models, { providerId: String(args.providerId), modelId: String(args.modelId) });
          if (!choice) throw new Error("请选择 getConfig 返回的有效视频模型");
          const durations = videoDurations(choice);
          if (args.duration !== undefined && !durations.includes(args.duration)) throw new Error(`当前模型不支持时长 ${args.duration}，可选：${durations.join("、")}`);
          const duration = args.duration ?? (durations.includes(Number(currentData.duration)) ? Number(currentData.duration) : durations[0]);
          const resolutions = videoResolutions(choice, duration);
          if (args.resolution !== undefined && !resolutions.includes(args.resolution)) throw new Error(`当前时长不支持分辨率 ${args.resolution}，可选：${resolutions.join("、")}`);
          const resolution = args.resolution ?? (resolutions.includes(String(currentData.resolution ?? "")) ? String(currentData.resolution) : resolutions[0] ?? "");
          const ratios = videoRatios(choice, duration, resolution);
          if (args.ratio !== undefined && !ratios.includes(args.ratio)) throw new Error(`当前模型不支持比例 ${args.ratio}，可选：${ratios.join("、")}`);
          const ratio = args.ratio ?? selectVideoRatio(ratios, String(currentData.ratio ?? ""));
          if (args.mode !== undefined && !matchingVideoModes(choice, counts).some(item => JSON.stringify(item) === JSON.stringify(args.mode))) {
            throw new Error("所选模式不受当前模型支持或不适用于当前引用，请根据模型能力及已连接素材选择");
          }
          if (args.generateAudio !== undefined && choice.audio !== "optional" && args.generateAudio !== (choice.audio === true)) {
            throw new Error("当前模型不支持切换声音，请查看 getConfig 返回的 audio 能力");
          }
          const sameModel = !!currentModel && !!currentIdent && currentModel.providerId === currentIdent.providerId && currentModel.modelId === currentIdent.modelId;
          const other = modelFormValues(choice, sameModel && currentData.other && typeof currentData.other === "object" ? currentData.other : {}, args.other ?? {});
          currentData.model = modelKeyOf(choice);
          currentData.duration = duration;
          currentData.resolution = resolution;
          currentData.ratio = ratio;
          if (args.mode !== undefined) currentData.mode = JSON.stringify(args.mode);
          if (args.generateAudio !== undefined) currentData.generateAudio = args.generateAudio;
          currentData.other = other;
          currentData.prompt ??= "";
          currentData.promptModel ??= [];
          normalizeVideoData(currentData, choice, refs);
          node.data = currentData;
          return videoConfigResult(choice, currentData, refs, models);
        });
      }
      if (name === "setPrompt") {
        return mutateCanvas(canvasId, canvas => {
          const node = findNode(canvas, nodeId);
          const prompt = String(args.prompt ?? "");
          node.data = { ...node.data, prompt, promptModel: prompt.split("\n").map(text => [{ type: "Write", text }]) };
          return { prompt };
        });
      }
      if (name === "generateVideo") return startNodeGeneration(canvasId, nodeId, "video", signal);
    }

    if (type === "remote-audioGenerationNode") {
      if (name === "getConfig") {
        const models = await nodeModelsOfType("audio");
        const ident = parseModelKey(data.model);
        return {
          config: {
            providerId: ident?.providerId ?? "",
            modelId: ident?.modelId ?? "",
            language: data.language,
            sampleRate: data.sampleRate,
            format: data.format,
            other: { ...(data.other && typeof data.other === "object" ? data.other as Record<string, unknown> : {}) },
          },
          models,
          languages: audioLanguageOptions,
          sampleRates: audioSampleRateOptions,
          formats: audioFormatOptions,
          inputLimits: { text: "unlimited", imageOrAudio: 1 },
        };
      }
      if (name === "setConfig") {
        const models = await nodeModelsOfType("audio");
        return mutateCanvas(canvasId, canvas => {
          const node = findNode(canvas, nodeId);
          const currentData = node.data as Record<string, any>;
          const currentTask = currentData.mediaTask as Record<string, unknown> | undefined;
          if (currentTask && ["submitting", "running"].includes(String(currentTask.state))) throw new Error("音频正在处理或节点已关闭，请稍后修改配置");
          const currentIdent = parseModelKey(currentData.model);
          const currentModel = findHeadlessModel(models, currentIdent);
          const choice = args.modelId === undefined ? currentModel : findHeadlessModel(models, { providerId: String(args.providerId), modelId: String(args.modelId) });
          if (!choice) throw new Error("请选择 getConfig 返回的有效音频模型");
          if (args.language !== undefined && !audioLanguageOptions.some(item => item.value === args.language)) throw new Error("请选择 getConfig 返回的有效语种");
          if (args.sampleRate !== undefined && !audioSampleRateOptions.includes(args.sampleRate)) throw new Error("请选择 getConfig 返回的有效采样率");
          if (args.format !== undefined && !audioFormatOptions.includes(args.format)) throw new Error("请选择 getConfig 返回的有效输出格式");
          const sameModel = !!currentModel && !!currentIdent && currentModel.providerId === currentIdent.providerId && currentModel.modelId === currentIdent.modelId;
          const other = modelFormValues(choice, sameModel && currentData.other && typeof currentData.other === "object" ? currentData.other : {}, args.other ?? {});
          currentData.model = modelKeyOf(choice);
          if (args.language !== undefined) currentData.language = args.language;
          if (args.sampleRate !== undefined) currentData.sampleRate = args.sampleRate;
          if (args.format !== undefined) currentData.format = args.format;
          currentData.other = other;
          currentData.prompt ??= "";
          currentData.promptModel ??= [];
          node.data = currentData;
          return {
            config: { providerId: choice.providerId, modelId: choice.modelId, language: currentData.language, sampleRate: currentData.sampleRate, format: currentData.format, other },
            models,
            languages: audioLanguageOptions,
            sampleRates: audioSampleRateOptions,
            formats: audioFormatOptions,
            inputLimits: { text: "unlimited", imageOrAudio: 1 },
          };
        });
      }
      if (name === "setPrompt") {
        return mutateCanvas(canvasId, canvas => {
          const node = findNode(canvas, nodeId);
          const prompt = String(args.prompt ?? "");
          node.data = { ...node.data, prompt, promptModel: prompt.split("\n").map(text => [{ type: "Write", text }]) };
          return { prompt };
        });
      }
      if (name === "generateAudio") return startNodeGeneration(canvasId, nodeId, "audio", signal);
    }

    if (name === "getGenerationStatus") return nodeGenerationStatus(canvasId, nodeId);
    if (name === "cancelGeneration") return cancelNodeGeneration(canvasId, nodeId);
    throw new Error(`节点未注册函数 ${rawName}，请先通过 getNodeTools 查询可用节点函数`);
  }

  async function executeRead(request: CanvasToolCall, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const name = request.name;
    if (name === "getCanvas") {
      const args = canvasSchemas.getCanvas.parse(request.args);
      const offset = decodeCursor(args.cursor);
      const targetId = args.canvasId ?? defaultCanvasId;
      const canvas = targetId ? await readCanvas(targetId) : null;
      const includeCanvases = args.include?.includes("canvases") ?? false;
      const includeNodeTypes = args.include?.includes("nodeTypes") ?? false;
      const canvasList = includeCanvases ? await listCanvases() : [];
      const typeList = includeNodeTypes ? await listNodeTypes() : [];
      const total = Math.max(canvasList.length, typeList.length);
      const canvasItems: unknown[] = [];
      const typeItems: unknown[] = [];
      let cursor = offset;
      while (cursor < total && canvasItems.length + typeItems.length < args.limit * 2) {
        const canvasItem = canvasList[cursor];
        const typeItem = typeList[cursor];
        if (canvasItem) canvasItems.push(canvasItem);
        if (typeItem) typeItems.push(typeItem);
        cursor++;
        if (cursor - offset >= args.limit) break;
      }
      const hasMore = cursor < total;
      return {
        canvasId: targetId,
        id: targetId,
        nodeCount: canvas?.nodes.length ?? 0,
        edgeCount: canvas?.edges.length ?? 0,
        selectedCount: targetId ? selectedSet(targetId, canvas ?? undefined).size : 0,
        viewport: canvas ? { ...canvas.viewport } : { x: 0, y: 0, zoom: 1 },
        ...(includeCanvases ? { canvases: canvasItems, canvasCount: canvasList.length } : {}),
        ...(includeNodeTypes ? { availableNodeTypes: typeItems, nodeTypeCount: typeList.length } : {}),
        hasMore,
        nextCursor: hasMore ? encodeCursor(cursor) : null,
      };
    }
    const targetId = "canvasId" in (request.args ?? {}) && typeof request.args.canvasId === "string" ? request.args.canvasId : defaultCanvasId;
    const canvas = await readCanvas(targetId);
    if (name === "findCanvasNodes") {
      const args = canvasSchemas.findCanvasNodes.parse({ ...request.args, canvasId: undefined });
      const offset = decodeCursor(args.cursor);
      const nodes = canvas.nodes;
      const keyword = args.query?.trim().toLocaleLowerCase();
      const types = args.types?.length ? new Set(args.types) : undefined;
      const selected = selectedSet(targetId, canvas);
      const items: unknown[] = [];
      let bytes = 0;
      const start = offset;
      let cursor = offset;
      while (cursor < nodes.length && cursor - start < scanLimit && items.length < args.limit) {
        const node = nodes[cursor]!;
        const label = nodeLabel(node);
        const type = node.type ?? "";
        if ((!types || types.has(type)) && (!args.selectedOnly || selected.has(node.id)) && (!keyword || `${node.id} ${label}`.toLocaleLowerCase().includes(keyword))) {
          const summary = canvasNodeSummary({ ...node, selected: selected.has(node.id) });
          const size = jsonSize(summary) + 1;
          if (bytes + size > pageBytes) {
            if (!items.length) throw new Error("单项结果超过读取预算");
            break;
          }
          bytes += size;
          items.push(summary);
        }
        cursor++;
      }
      const hasMore = cursor < nodes.length;
      return { canvasId: targetId, nodes: items, scanned: cursor - start, totalNodes: nodes.length, hasMore, nextCursor: hasMore ? encodeCursor(cursor) : null };
    }
    if (name === "getCanvasNodes") {
      const args = canvasSchemas.getCanvasNodes.parse({ ...request.args, canvasId: undefined });
      const offset = decodeCursor(args.cursor);
      const ids = [...new Set(args.nodeIds)];
      const items: unknown[] = [];
      let bytes = 0;
      let cursor = offset;
      while (cursor < ids.length) {
        const node = findNode(canvas, ids[cursor]!);
        const selected = selectedSet(targetId, canvas).has(node.id);
        const fields: Record<string, unknown> = {
          label: typeof node.data.label === "string" ? node.data.label : node.label ?? node.id,
          type: node.type,
          position: { x: node.position.x, y: node.position.y },
          ports: node.data.handles ?? [],
          outputs: node.data.outputs ?? {},
          data: node.data,
        };
        let projected: unknown;
        let path: string[] = [];
        if (args.path) {
          path = args.path;
          projected = fields;
          for (const part of path) {
            if (!projected || typeof projected !== "object" || !Object.hasOwn(projected, part)) throw new Error(`节点 ${node.id} 不存在路径 ${path.join(".")}`);
            projected = Reflect.get(projected, part);
          }
          if (args.textOffset > 0 && typeof projected !== "string") throw new Error("textOffset 仅用于字符串路径");
          if (args.valueOffset > 0 && (!projected || typeof projected !== "object")) throw new Error("valueOffset 仅用于数组或对象路径");
        } else {
          projected = Object.create(null);
          for (const field of args.fields) {
            (projected as Record<string, unknown>)[field] = field === "data" && args.dataKeys
              ? Object.fromEntries(args.dataKeys.filter(key => Object.hasOwn(node.data, key)).map(key => [key, node.data[key]])) : fields[field];
          }
        }
        const preview = projectValue(projected, args, path);
        if (!args.path) {
          preview.truncated = preview.truncated.flatMap(item => item.path.length ? [item]
            : args.fields.slice(item.nextOffset ?? 0).map(field => ({ path: [field], reason: "budget" })));
        }
        const summary = canvasNodeSummary({ ...node, selected });
        const value = args.path
          ? { id: node.id, path, value: preview.value, truncated: preview.truncated }
          : { id: node.id, ...(preview.value as object), selected: summary.selected, truncated: preview.truncated };
        const size = jsonSize(value) + 1;
        if (bytes + size > pageBytes) {
          if (!items.length) throw new Error("单项结果超过读取预算，请缩小 fields、dataKeys、names 或 textLimit；函数参数定义不会截断");
          break;
        }
        bytes += size;
        items.push(value);
        cursor++;
      }
      const hasMore = cursor < ids.length;
      return { canvasId: targetId, nodes: items, hasMore, nextCursor: hasMore ? encodeCursor(cursor) : null };
    }
    if (name === "getCanvasEdges") {
      const args = canvasSchemas.getCanvasEdges.parse({ ...request.args, canvasId: undefined });
      const offset = decodeCursor(args.cursor);
      const ids = args.nodeIds ? new Set(args.nodeIds) : undefined;
      ids?.forEach(nodeId => findNode(canvas, nodeId));
      const edges = canvas.edges;
      const start = offset;
      const items: unknown[] = [];
      let bytes = 0;
      let cursor = offset;
      while (cursor < edges.length && cursor - start < scanLimit && items.length < args.limit) {
        const edge = edges[cursor]!;
        if (!ids || (args.direction !== "incoming" && ids.has(edge.source)) || (args.direction !== "outgoing" && ids.has(edge.target))) {
          const summary = canvasEdgeSummary(edge);
          const size = jsonSize(summary) + 1;
          if (bytes + size > pageBytes) {
            if (!items.length) throw new Error("单项结果超过读取预算");
            break;
          }
          bytes += size;
          items.push(summary);
        }
        cursor++;
      }
      const hasMore = cursor < edges.length;
      return { canvasId: targetId, edges: items, scanned: cursor - start, totalEdges: edges.length, hasMore, nextCursor: hasMore ? encodeCursor(cursor) : null };
    }
    if (name === "getNodeTools") {
      const args = canvasSchemas.getNodeTools.parse({ ...request.args, canvasId: undefined });
      const offset = decodeCursor(args.cursor);
      const names = args.names ? new Set(args.names) : undefined;
      const list: NodeToolInfo[] = [];
      for (const nodeId of [...new Set(args.nodeIds)]) {
        const node = findNode(canvas, nodeId);
        if (!coreNodeTypes.has(String(node.type))) continue;
        for (const def of nodeToolCatalogForType(node.type)) {
          if (names && !names.has(def.name)) continue;
          list.push({
            nodeId,
            name: def.name,
            nodeLabel: nodeLabel(node),
            description: def.description,
            parameters: z.toJSONSchema(def.schema, { io: "input", target: "draft-07" }) as Record<string, unknown>,
          });
        }
      }
      const items = list.slice(offset, offset + args.limit);
      const hasMore = offset + items.length < list.length;
      return { canvasId: targetId, nodeTools: items, hasMore, nextCursor: hasMore ? encodeCursor(offset + items.length) : null };
    }
    throw new Error(`未知画布查询：${name}`);
  }

  async function executeWrite(request: CanvasToolCall, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const name = request.name;
    const args = request.args ?? {};
    const requestedCanvasId = typeof (args as { canvasId?: unknown }).canvasId === "string" && (args as { canvasId: string }).canvasId
      ? (args as { canvasId: string }).canvasId : defaultCanvasId;

    switch (name) {
      case "addCanvas": {
        const { name: rawName } = canvasSchemas.addCanvas.parse(args);
        const nameValue = rawName !== undefined ? normalizeCanvasName(rawName) : undefined;
        const initial = `${JSON.stringify({ toonflowCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, null, 2)}\n`;
        if (nameValue) {
          const id = `${nameValue}.json`;
          const { path } = await resolveWorkspacePath(cwd, id, true);
          try {
            await writeAtomic(path, initial, { exclusive: true });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`已存在同名画布：${nameValue}`);
            throw error;
          }
          defaultCanvasId = id;
          selections.set(id, new Set());
          return canvasOverview(id, await readCanvas(id));
        }
        for (let number = 1; ; number++) {
          const id = `画布${number}.json`;
          const { path } = await resolveWorkspacePath(cwd, id, true);
          try {
            await writeAtomic(path, initial, { exclusive: true });
            defaultCanvasId = id;
            selections.set(id, new Set());
            return canvasOverview(id, await readCanvas(id));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
      }
      case "switchCanvas": {
        const { canvasId } = canvasSchemas.switchCanvas.parse(args);
        const canvas = await readCanvas(canvasId);
        defaultCanvasId = canvasId;
        return canvasOverview(canvasId, canvas);
      }
      case "renameCanvas": {
        const { canvasId: targetArg, name: rawName } = canvasSchemas.renameCanvas.parse(args);
        const targetId = targetArg ?? defaultCanvasId;
        if (!targetId) throw new Error("请先选择画布");
        const nextName = normalizeCanvasName(rawName);
        const currentName = basename(targetId, ".json");
        if (nextName === currentName) return canvasOverview(targetId, await readCanvas(targetId));
        const targetIdNext = `${dirname(targetId) === "." ? "" : `${dirname(targetId).split(sep).join("/")}/`}${nextName}.json`;
        if (targetIdNext.toLowerCase() === targetId.toLowerCase()) return canvasOverview(targetId, await readCanvas(targetId));
        const source = await resolveWorkspacePath(cwd, targetId);
        const target = await resolveWorkspacePath(cwd, targetIdNext, true);
        return withFileLock([source.path, target.path], async () => {
          await readCanvas(targetId);
          const exists = await stat(target.path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (exists) throw new Error("已存在同名文件或目录");
          await renameWorkspaceFile(source.path, target.path);
          if (selections.has(targetId)) {
            selections.set(targetIdNext, selections.get(targetId)!);
            selections.delete(targetId);
          }
          if (defaultCanvasId === targetId) defaultCanvasId = targetIdNext;
          return canvasOverview(targetIdNext, await readCanvas(targetIdNext));
        });
      }
      case "addNode": {
        const argsNode = canvasSchemas.addNode.parse({ ...args, canvasId: requestedCanvasId });
        const types = await listNodeTypes();
        const hit = types.find(item => item.type === argsNode.type);
        if (!hit) throw new Error("节点类型未启用或尚未加载，请先查询 getCanvas");
        const data = await resolveTemplateData(hit.type, argsNode.label ?? hit.label);
        const id = randomUUID();
        const node: CanvasNode = {
          id,
          type: hit.type,
          position: { x: argsNode.position.x, y: argsNode.position.y },
          data: { ...data, label: argsNode.label ?? hit.label },
        };
        return mutateCanvas(requestedCanvasId, async canvas => {
          canvas.nodes.push(node);
          return nodeInfo(node);
        });
      }
      case "deleteNodes": {
        const { nodeIds } = canvasSchemas.deleteNodes.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          const idSet = new Set(nodeIds);
          for (const id of nodeIds) findNode(canvas, id);
          for (const node of canvas.nodes) {
            if (idSet.has(node.id)) continue;
            if (node.parentNode && idSet.has(node.parentNode)) throw new Error(`请先删除此节点的子节点：${node.parentNode}`);
          }
          const edgeIds = canvas.edges.filter(edge => idSet.has(edge.source) || idSet.has(edge.target)).map(edge => edge.id);
          canvas.nodes = canvas.nodes.filter(node => !idSet.has(node.id));
          canvas.edges = canvas.edges.filter(edge => !idSet.has(edge.source) && !idSet.has(edge.target));
          const selected = selections.get(requestedCanvasId);
          for (const id of nodeIds) selected?.delete(id);
          return { nodeIds, removedEdgeIds: edgeIds.slice(0, 100), removedEdgeCount: edgeIds.length, truncated: edgeIds.length > 100 };
        });
      }
      case "moveNodes": {
        const { moves } = canvasSchemas.moveNodes.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          for (const move of moves) findNode(canvas, move.nodeId);
          for (const move of moves) {
            const node = findNode(canvas, move.nodeId);
            node.position = { x: move.position.x, y: move.position.y };
          }
          return { nodes: moves.map(move => nodeInfo(findNode(canvas, move.nodeId))) };
        });
      }
      case "renameNodes": {
        const { renames } = canvasSchemas.renameNodes.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          for (const rename of renames) findNode(canvas, rename.nodeId);
          for (const rename of renames) {
            const node = findNode(canvas, rename.nodeId);
            node.data = { ...node.data, label: rename.label };
            if (typeof node.label === "string") node.label = rename.label;
          }
          return { nodes: renames.map(rename => nodeInfo(findNode(canvas, rename.nodeId))) };
        });
      }
      case "connectNodes": {
        const { connections } = canvasSchemas.connectNodes.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          const entries: { id: string; connection: typeof connections[number]; isNew: boolean }[] = [];
          for (const connection of connections) {
            const sourceNode = findNode(canvas, connection.source);
            const targetNode = findNode(canvas, connection.target);
            const existing = canvas.edges.find(edge => edge.source === connection.source && edge.target === connection.target
              && edge.sourceHandle === connection.sourceHandle && edge.targetHandle === connection.targetHandle);
            if (existing) {
              entries.push({ id: existing.id, connection, isNew: false });
              continue;
            }
            const sourceHandles = Array.isArray(sourceNode.data.handles) ? sourceNode.data.handles as NodeHandleLike[] : [];
            const targetHandles = Array.isArray(targetNode.data.handles) ? targetNode.data.handles as NodeHandleLike[] : [];
            const sourceHandle = sourceHandles.find(item => item?.id === connection.sourceHandle && item.type === "source");
            const targetHandle = targetHandles.find(item => item?.id === connection.targetHandle && item.type === "target");
            if (connection.source === connection.target || !sourceHandle || !targetHandle
              || !isTypeCompatible(sourceHandle.dataType, targetHandle.dataType)) {
              throw new Error(`连接无效：${connection.source} -> ${connection.target}，请检查端口方向、数据类型以及目标节点的连接规则`);
            }
            const id = randomUUID();
            const edge: CanvasEdge = {
              id,
              source: connection.source,
              target: connection.target,
              sourceHandle: connection.sourceHandle,
              targetHandle: connection.targetHandle,
              type: "simplebezier",
              animated: false,
              data: {},
            };
            canvas.edges.push(edge);
            entries.push({ id, connection, isNew: true });
          }
          return { edges: entries.map(entry => canvasEdgeSummary(canvas.edges.find(edge => edge.id === entry.id)!)) };
        });
      }
      case "deleteEdges": {
        const { edgeIds } = canvasSchemas.deleteEdges.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          const idSet = new Set(edgeIds);
          for (const edgeId of edgeIds) {
            if (!canvas.edges.some(edge => edge.id === edgeId)) throw new Error(`连线不存在：${edgeId}`);
          }
          const nodeIds = [...new Set(canvas.edges.filter(edge => idSet.has(edge.id)).flatMap(edge => [edge.source, edge.target]))];
          canvas.edges = canvas.edges.filter(edge => !idSet.has(edge.id));
          return { edgeIds, nodes: nodeIds.map(id => nodeInfo(findNode(canvas, id))) };
        });
      }
      case "selectNodes": {
        const { nodeIds } = canvasSchemas.selectNodes.parse({ ...args, canvasId: requestedCanvasId });
        const canvas = await readCanvas(requestedCanvasId);
        for (const id of nodeIds) findNode(canvas, id);
        const selected = new Set(nodeIds);
        selections.set(requestedCanvasId, selected);
        for (const node of canvas.nodes) node.selected = selected.has(node.id);
        return { selectedNodeIds: nodeIds.slice(0, 100), selectedCount: selected.size, truncated: nodeIds.length > 100 };
      }
      case "arrangeCanvas": {
        canvasSchemas.arrangeCanvas.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          const topLevel = canvas.nodes.filter(node => !node.parentNode);
          const depth = new Map<string, number>();
          const depthOf = (id: string, seen = new Set<string>()): number => {
            if (depth.has(id)) return depth.get(id)!;
            if (seen.has(id)) return 0;
            seen.add(id);
            const parents = canvas.edges.filter(edge => edge.target === id && topLevel.some(node => node.id === edge.source)).map(edge => edge.source);
            const value = parents.length ? Math.max(...parents.map(parent => depthOf(parent, seen))) + 1 : 0;
            depth.set(id, value);
            return value;
          };
          const sorted = [...topLevel].sort((left, right) => left.position.y - right.position.y || left.position.x - right.position.x || left.id.localeCompare(right.id));
          const columns = new Map<number, number>();
          for (const node of sorted) {
            const column = depthOf(node.id);
            const row = columns.get(column) ?? 0;
            columns.set(column, row + 1);
            node.position = { x: column * (maxNodeWidth + 80), y: row * (maxNodeHeight + 60) };
          }
          const viewport = fitViewport(topLevel);
          canvas.viewport = viewport;
          const ids = topLevel.map(node => node.id);
          return { arrangedNodeIds: ids.slice(0, 100), arrangedCount: ids.length, truncated: ids.length > 100, viewport };
        });
      }
      case "fitCanvas": {
        const { nodeIds } = canvasSchemas.fitCanvas.parse({ ...args, canvasId: requestedCanvasId });
        return mutateCanvas(requestedCanvasId, canvas => {
          nodeIds?.forEach(id => findNode(canvas, id));
          const targetIds = nodeIds ?? canvas.nodes.map(node => node.id);
          const targetSet = new Set(targetIds);
          const viewport = fitViewport(canvas.nodes.filter(node => targetSet.has(node.id)));
          canvas.viewport = viewport;
          return {
            fitted: true,
            ...(nodeIds ? { nodeIds: nodeIds.slice(0, 100) } : {}),
            nodeCount: targetIds.length,
            truncated: (nodeIds?.length ?? 0) > 100,
            viewport,
          };
        });
      }
      case "nodeTools": {
        const nodeArgs = canvasSchemas.nodeTools.parse({ ...args, canvasId: requestedCanvasId });
        return runNodeTool(requestedCanvasId, nodeArgs.nodeId, nodeArgs.name, nodeArgs.args, signal);
      }
      case "transcribeAudio":
      case "developPlugin":
        throw new Error("无头画布不支持浏览器专属操作");
      default:
        throw new Error(`未知画布操作：${name}`);
    }
  }

  async function execute(request: CanvasToolCall, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (disposed) throw new Error("画布调用所属对话已结束");
    const readNames = new Set(["getCanvas", "findCanvasNodes", "getCanvasNodes", "getCanvasEdges", "getNodeTools"]);
    if (readNames.has(request.name)) return executeRead(request, signal);
    return executeWrite(request, signal);
  }

  const context: CanvasContext = {
    get id() { return defaultCanvasId; },
    tools: [],
    getNodeLabel: () => undefined,
    call(request, signal) {
      const run = queue.then(async () => {
        if (signal?.aborted) throw signal.reason ?? new DOMException("已停止生成", "AbortError");
        const schema = request.name === "developPlugin" || request.name === "transcribeAudio"
          ? undefined : canvasSchemas[request.name as keyof typeof canvasSchemas];
        if (!schema) throw new Error("画布操作不存在");
        const args = (schema as z.ZodType).parse(request.args) as Record<string, unknown>;
        return execute({ name: request.name, args }, signal);
      });
      queue = run.then(() => {}, () => {});
      return run;
    },
  };
  headlessContexts.add(context);

  return {
    context,
    dispose() {
      disposed = true;
    },
  };
}
