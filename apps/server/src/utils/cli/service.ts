import { appendFile, mkdir, readdir, readFile, stat, writeAtomic } from "@toonflow/file";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, sep } from "node:path";
import { copyFile } from "node:fs/promises";
import { createAssetDirectory, getAssetsDirectory, moveAsset, readAssetFile, removeAsset, resolveAssetPath, writeAssetFile } from "@/utils/assets";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { getMediaPrice, listMediaModels } from "@/utils/media/generation";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { createHeadlessCanvasContext, isHeadlessCanvasEnabled } from "@/utils/canvas/headless";
import { cliCommands, cliCommandHelp, cliHelpText, cliProtocolVersion, cliVersion, commandFlags, currencyOf, dispatchBudgetCaps, findCliCommand, type CliCommand, type CliCurrency, type DispatchBudget } from "./registry";

// 服务端事务层：CLI 与画布 agent 工具共用同一执行面。
// 画布 JSON 只有这里（及既有无头执行器/前端保存）能写；key 索引由扫描派生，
// 预算/报价/决策/审计状态存工作区 .toonflow/，不进画布文件（前端保存会丢未知字段）。

export type CliEnvelope = {
  status: "success" | "error" | "running";
  data: unknown;
  error: { code: string; message: string; hint: string; details?: unknown; retryable: boolean; submitted: boolean } | null;
  context: { command: string; invocationId: string; workspace: string; actor: string; revision?: string };
  nextActions: { argv: string[]; reason: string; requiresApproval?: boolean }[];
  exitCode: number;
};

type CanvasNode = { id: string; type?: string; label?: unknown; position: { x: number; y: number }; selected?: boolean; data: Record<string, any>; [key: string]: unknown };
type CanvasEdge = { id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null; [key: string]: unknown };
type CanvasFile = { toonflowCanvas: true; nodes: CanvasNode[]; edges: CanvasEdge[]; viewport: { x: number; y: number; zoom: number } };
type CanvasRef = { id: string; name: string; canvas: CanvasFile; revision: string };
type NodeRef = { canvas: CanvasRef; node: CanvasNode; key: string };

type CliState = {
  settings: Record<string, any>;
  budgets: Record<string, number>;
  usage: Record<string, number>;
  quotes: Record<string, any>;
  decisions: Record<string, any>;
  batches: Record<string, any>;
  runs: any[];
  dispatches: Record<string, any>;
  // 二期实体资产状态（预期清单/字段/确认/QC/主图/派生/入库）存 cliState 而非节点 cliAsset 字段：
  // 前端保存画布可能丢未知节点字段，cliState 是服务端事务层独占写，不与画布双写；
  // 漂移靠 key 寻址 + 确认哈希绑提示词 + 主图/QC 绑图片路径检测（改词/换图自动失效），
  // 节点被删的孤儿记录在 completeness 以 staleRecords 明示，不假装合格。
  assets: { expected: string[]; variants: Record<string, any> };
  // 三期：剧本/分镜登记（集→剧本key/镜头key/预期资产）与音色登记（实体或变体key→音色描述）。
  scripts: Record<string, any>;
  voices: Record<string, any>;
};

class CliError extends Error {
  code: string; hint: string; exitCode: number; retryable: boolean; submitted: boolean; details?: unknown;
  constructor(code: string, message: string, hint: string, exitCode = 2, retryable = false, submitted = false, details?: unknown) {
    super(message);
    this.code = code; this.hint = hint; this.exitCode = exitCode; this.retryable = retryable; this.submitted = submitted; this.details = details;
  }
}

const reservedDirectories = new Set(["assets", ".agent", ".toonflowpresence", ".toonflow"]);
const generationTypes: Record<string, "image" | "video" | "audio"> = {
  "remote-imageGenerationNode": "image",
  "remote-videoGenerationNode": "video",
  "remote-audioGenerationNode": "audio",
};
const createTypeMap: Record<string, string> = {
  image: "remote-imageGenerationNode", role: "remote-imageGenerationNode", scene: "remote-imageGenerationNode",
  prop: "remote-imageGenerationNode", video: "remote-videoGenerationNode", audio: "remote-audioGenerationNode",
  text: "remote-textNode", imageNode: "remote-imageNode",
};

function hashText(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// 长文本默认截断（--full 时 execute 层不截断信封；摘要层始终给短版，node get 的 data 是全量）。
function truncateText(text: string, limit = 500) {
  return text.length > limit ? `${text.slice(0, limit)}…[截断 ${text.length - limit} 字，node get 看全量]` : text;
}

// bool flag 统一解析（服务端/客户端/batch 行同一语义）：
// --yes 与 --yes=true 生效；--yes=false 明确不生效（绝不能当真删/真放行）；
// --yes=<其他值> 在 validateArgs 报错。bool 不吞位置参数（--yes <id> 的 id 仍是位置参数）。
// value flag 缺值用哨兵标记，与合法值 "true" 区分（如 --prompt true 不误报缺值）。
const missingFlagValue = "\u0000missing";
const boolFlagNames = new Set(["json", "help", "full", "dry-run", "yes", "auto", "config", "refs",
  "all-pending", "all-running", "force", "allow-no-ref", "allow-unknown-price", "require-video-reference",
  "pass", "fail", "library", "remove", "allow-anchor-only"]);
function parseArgs(rest: string[], command?: CliCommand) {
  const kinds = command ? commandFlags(command) : null;
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  const push = (name: string, value: string) => flags.set(name, [...(flags.get(name) ?? []), value]);
  for (let index = 0; index < rest.length; index++) {
    const item = rest[index]!;
    if (item.startsWith("--") && item.length > 2) {
      const eq = item.indexOf("=");
      if (eq > 2) {
        push(item.slice(2, eq), item.slice(eq + 1));
      } else {
        const name = item.slice(2);
        const isBool = kinds ? kinds[name] === "bool" : boolFlagNames.has(name);
        const next = rest[index + 1];
        if (!isBool && kinds?.[name] !== "bool" && next !== undefined && !next.startsWith("--")) {
          push(name, next);
          index++;
        } else if (!isBool && kinds && kinds[name] === "value") {
          push(name, missingFlagValue);
        } else {
          // bool flag，或未知 flag（validateArgs 会报错，先按 bool 占位不吞位置参数）
          push(name, "true");
        }
      }
    } else if (item === "-j") {
      push("json", "true");
    } else if (item === "-h") {
      push("help", "true");
    } else {
      positional.push(item);
    }
  }
  return { flags, positional };
}

type Args = ReturnType<typeof parseArgs>;

// 未知 flag/多余位置参数/bool 非法值一律报错：花钱命令绝不因拼错 flag 静默真跑（如 run --dryrun、--yes=maybe）。
function validateArgs(command: CliCommand, args: Args) {
  const allowed = commandFlags(command);
  for (const [name, values] of args.flags) {
    const kind = allowed[name];
    if (!kind) {
      throw new CliError("PARAM_INVALID", `未知参数 --${name}（${command.path.join(" ")}）`,
        `未扣费；跑 toonflow ${command.path.join(" ")} --help 看可用参数`, 2, true);
    }
    if (kind === "value" && values.some(value => value === missingFlagValue)) {
      throw new CliError("PARAM_INVALID", `--${name} 缺少值`, `未扣费；用法 ${command.usage}`, 2, true);
    }
    if (kind === "bool" && values.some(value => value !== "true" && value !== "false")) {
      throw new CliError("PARAM_INVALID", `--${name} 是开关，只接受 --${name}、--${name}=true 或 --${name}=false（收到 =${values.find(value => value !== "true" && value !== "false")}）`,
        `未扣费；用法 ${command.usage}`, 2, true);
    }
  }
  // --jq 表达式执行前校验（与客户端同一子集）：非法直接报错，绝不先执行命令再在打印时炸。
  for (const expr of args.flags.get("jq") ?? []) {
    if (!/^\.[A-Za-z_$][\w$]*(\[\d*\])*(\.[A-Za-z_$][\w$]*(\[\d*\])*)*$/.test(expr)) {
      throw new CliError("PARAM_INVALID", `--jq 表达式非法：${expr}`,
        "未扣费、未执行；只支持 .a.b[0].c / .a.items[].key 路径", 2, true);
    }
  }
  const maxPositional = command.maxPositional ?? 0;
  if (args.positional.length > maxPositional) {
    throw new CliError("PARAM_INVALID", `多余参数：${args.positional.slice(maxPositional).join(" ")}`,
      `未扣费；用法 ${command.usage}`, 2, true);
  }
}

const flag = (args: Args, name: string) => args.flags.get(name)?.at(-1);
const flagAll = (args: Args, name: string) => args.flags.get(name) ?? [];
// =false 不生效：以最后一个值为准（--yes --yes=false 不删，--yes=false --yes 才删）。
const hasFlag = (args: Args, name: string) => flag(args, name) === "true";
const keySelectors = (args: Args) => flagAll(args, "key").flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);

function nodeKey(node: CanvasNode) {
  return typeof node.data?.cliKey === "string" ? node.data.cliKey : "";
}
function nodeLabel(node: CanvasNode) {
  return typeof node.data?.label === "string" ? node.data.label : typeof node.label === "string" ? node.label : node.id;
}
function nodeStatus(node: CanvasNode) {
  const task = node.data?.mediaTask as Record<string, any> | undefined;
  if (task && ["submitting", "running"].includes(String(task.state))) return "running";
  if (task?.state === "failed") return "failed";
  const outputs = node.data?.outputs && typeof node.data.outputs === "object" ? node.data.outputs : {};
  if (Object.keys(outputs).length) return task?.state === "succeeded" ? "succeeded" : "ready";
  return generationTypes[node.type ?? ""] ? "ready" : "idle";
}
function modelIdentity(node: CanvasNode): { providerId: string; modelId: string } | null {
  try {
    const value = JSON.parse(String(node.data?.model ?? ""));
    if (Array.isArray(value) && value.length === 2 && value.every(item => typeof item === "string")) {
      return { providerId: value[0], modelId: value[1] };
    }
  } catch { /* 非 JSON 模型字段视为未选 */ }
  return null;
}
// 配置哈希 v2：含 --param 写入的任意字段 + 引用入边（来源 key/端口），
// 改参数/换参考图都使旧报价失效、节点重回 pending。只排除产物与运行态字段。
// 旧版 hash（无 v2: 前缀）视为存量已生成不重报，避免升级后全量重生成重扣。
const configHashExcludedFields = new Set([
  "outputs", "mediaTask", "cliConfigHash", "handles", "label", "cliKey", "cliRef",
  "error", "status", "progress", "taskId", "selected",
]);
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function configHash(item: NodeRef) {
  const data = Object.fromEntries(Object.entries(item.node.data ?? {})
    .filter(([key]) => !configHashExcludedFields.has(key)));
  const incoming = item.canvas.canvas.edges
    .filter(edge => edge.target === item.node.id)
    .map(edge => {
      const source = item.canvas.canvas.nodes.find(node => node.id === edge.source);
      return [source ? nodeKey(source) || source.id : edge.source, edge.sourceHandle ?? "", edge.targetHandle ?? ""];
    })
    .sort((left, right) => left.join(" ").localeCompare(right.join(" ")));
  return `v2:${hashText(stableStringify({ type: item.node.type, data, incoming }))}`;
}


// ---- 二期实体资产：cast/scene/prop/<实体>.<变体> key 派生实体，不上数据库、不另建索引 ----
export type AssetKeyParts = { type: "cast" | "scene" | "prop"; entity: string; variant: string; entityKey: string };
export function parseAssetKey(key: string): AssetKeyParts | null {
  const match = /^(cast|scene|prop)\/([^.@/]+)\.([^.@/]+)$/.exec(key ?? "");
  if (!match) return null;
  return { type: match[1] as AssetKeyParts["type"], entity: match[2]!, variant: match[3]!, entityKey: `${match[1]}/${match[2]}` };
}
export function parseEntityKey(key: string): { type: string; entity: string; entityKey: string } | null {
  const match = /^(cast|scene|prop)\/([^.@/]+)$/.exec(key ?? "");
  return match ? { type: match[1]!, entity: match[2]!, entityKey: key } : null;
}
const isBaseVariant = (variant: string) => /^(常态|默认|基础|基础造型)$/.test(variant) || variant.startsWith("定妆");
// 资产板不拥有镜头：镜头词进资产提示词一律拦截（排除段里的"无边缘光"不算）。
const assetLensWords = ["宽银幕", "景深", "体积光", "边缘光", "轮廓光", "逆光", "丁达尔", "氛围光", "电影镜头", "广角镜头", "长焦", "焦段", "光圈", "运镜", "推镜", "拉镜", "摇镜", "跟拍", "航拍"];
// 状态词：常态/默认/基础变体与画风摘要里禁止（状态只进状态变体）。
const assetStateWords = ["冻僵", "受伤", "战损", "战斗", "奔跑", "哭泣", "怒吼", "倒地", "昏迷", "流血", "濒死", "挣扎", "逃亡", "搏斗", "挥剑", "施法"];
const assetAnchorLabels: Record<string, string[]> = {
  cast: ["身高体型", "发型", "面部", "服装", "标志物"],
  scene: ["空间布局", "材质配色", "地标", "时段天气"],
  prop: ["形制", "材质", "尺寸", "关键结构"],
};
function assetSegment(prompt: string, label: string) {
  const match = new RegExp(`${label}：([^。\\n]*)`).exec(prompt);
  return match ? match[1]!.trim() : null;
}
// 资产规范硬校验：返回问题清单（空=合格），每条给改法。node create/update/batch/estimate/run 共用。
export function assetPromptIssues(key: string, prompt: string): string[] {
  const parts = parseAssetKey(key);
  if (!parts) return [];
  const issues: string[] = [];
  const text = (prompt ?? "").trim();
  if (!text) return [`${key} 提示词为空：用 asset build --key ${key} --style <画风摘要> --anchor ... 程序拼装`];
  const first = text.split(/[。\n]/)[0] ?? "";
  if (parts.type === "cast") {
    for (const [needle, label] of [["头肩特写", "头肩特写"], ["无头", "无头三视图"], ["正面", "正面全身"], ["侧面", "侧面全身"], ["背面", "背面全身"], ["全身", "全身"], ["无缝背景", "浅灰白无缝背景"], ["均匀漫射", "均匀漫射"]] as const) {
      if (!first.includes(needle)) issues.push(`第一句板式声明缺「${label}」：首句须为角色定妆板（头肩特写+无头正面/侧面/背面全身、浅灰白无缝背景、均匀漫射），用 asset build 拼装`);
    }
    if (!/浅灰白|浅灰|近白/.test(first)) issues.push("第一句背景须浅灰白/浅灰/近白无缝背景");
  } else if (parts.type === "scene") {
    if (!/场景主视图|空间主视图|场景全景/.test(first)) issues.push("第一句须场景主视图声明（单幅空间全景），用 asset build 拼装");
  } else {
    if (!/道具参考板|道具资产/.test(first)) issues.push("第一句须道具参考板声明，用 asset build 拼装");
    if (!(/正面/.test(first) && /侧面/.test(first) && /背面/.test(first))) issues.push("第一句板式须含正面/侧面/背面展示");
    if (!/无缝背景/.test(first) || !/均匀漫射/.test(first)) issues.push("第一句须浅灰白无缝背景、均匀漫射");
  }
  const style = assetSegment(text, "画风摘要");
  if (style === null) {
    issues.push("缺独立「画风摘要：…。」段（≤80字，媒介+造型语言+色板+材质；取消画风全文首槽，资产/视频画风分离）");
  } else {
    if (style.length > 80) issues.push(`画风摘要 ${style.length} 字超 80 字上限：只留媒介+造型+色板+材质，删镜头/状态描述`);
    if (!style) issues.push("画风摘要为空");
    for (const word of assetLensWords) if (style.includes(word)) issues.push(`画风摘要含镜头词「${word}」：资产画风不写镜头光影`);
    for (const word of assetStateWords) if (style.includes(word)) issues.push(`画风摘要含状态词「${word}」：状态只进状态变体`);
  }
  for (const label of assetAnchorLabels[parts.type]!) {
    const value = assetSegment(text, label) ?? new RegExp(`${label}：([^；。\\n]*)`).exec(text)?.[1]?.trim();
    if (!value || value.length < 2 || /[{}]|待填|TODO|xxx/i.test(value)) {
      issues.push(`缺主体锚点「${label}：…」逐项写实（asset build --anchor ${label}=<内容>）`);
    }
  }
  const exclusion = assetSegment(text, "排除");
  if (exclusion === null) {
    issues.push("缺必备「排除：…。」段（无文字、无水印等）");
  } else {
    if (!/无水印/.test(exclusion)) issues.push("排除段须含无水印");
    if (!/无文字|无说明字/.test(exclusion)) issues.push("排除段须含无文字");
    if (parts.type === "cast" && !/无场景/.test(exclusion)) issues.push("角色排除段须含无场景");
    if (parts.type === "cast" && !/无额外角色|无其他人物/.test(exclusion)) issues.push("角色排除段须含无额外角色");
    if (parts.type !== "cast" && !/无人物/.test(exclusion)) issues.push("排除段须含无人物");
    if (parts.type === "prop" && !/无手/.test(exclusion)) issues.push("道具排除段须含无手部");
  }
  const body = text.replace(/排除：[^。\n]*/g, "");
  for (const word of assetLensWords) {
    if (body.includes(word)) issues.push(`资产提示词含镜头词「${word}」：板不拥有镜头光影，删掉（视频画风段不要灌进资产）`);
  }
  if (isBaseVariant(parts.variant)) {
    const cleaned = body.replace(new RegExp(`无(${assetStateWords.join("|")})`, "g"), "");
    for (const word of assetStateWords) {
      if (cleaned.includes(word)) issues.push(`常态/基础变体含状态词「${word}」：常态只交中性定妆，状态另建变体 asset derive`);
    }
  }
  if (/[{}]/.test(text.replace(/\{\{ref \d+\}\}/g, ""))) issues.push("提示词含未填占位符 {}");
  // 尾部反板式指令：首句声明再对，尾部一句"只要特写"就能把板式推翻，必须全文查。
  // 先剥掉否定语境（禁止单人特写占满画面/无额外角色等），再查反板式词。
  const antiBoardScan = text.replace(/(禁止|不要出现|无|没有)[^，。；\n]*/g, "");
  for (const phrase of ["不要三视图", "不用三视图", "无需三视图", "取消三视图", "只要特写", "只出特写", "只画特写",
    "只要头肩", "只画头肩", "特写占满", "占满画面", "不要全身", "不用全身", "不要正侧背", "单人特写", "单个特写",
    "close-up only", "only a close-up", "only a portrait", "no turnaround", "single portrait only"]) {
    if (antiBoardScan.toLowerCase().includes(phrase)) {
      issues.push(`提示词含反板式指令「${phrase}」：定妆板必须头肩特写+无头正/侧/背全身四格，删掉尾部推翻板式的指令`);
    }
  }
  // 排除段必须是最后一段：排除段之后再有任何指令文本一律拦截（尾部灌注/反板式藏身处）。
  const exclusionTail = /排除：[^。\n]*。([\s\S]*)$/.exec(text);
  if (exclusionTail && exclusionTail[1]!.trim()) {
    issues.push(`排除段之后还有文本「${exclusionTail[1]!.trim().slice(0, 40)}…」：排除段须为最后一段，尾部指令/灌注删掉`);
  }
  // 规范外长段：只许板式首句/英文板式声明/画风摘要/锚点/状态变化/参考/排除段，
  // 其余 >40 字的段落视为画风全文灌注或藏指令，拦截并给改法。
  const allowedSegment = (segment: string, index: number) => index === 0
    || /^(画风摘要|状态变化|参考|排除)：/.test(segment)
    || /^(Character design sheet|Prop reference sheet|Environment concept sheet)\b/.test(segment)
    || assetAnchorLabels[parts.type]!.some(label => segment.startsWith(`${label}：`));
  text.split(/[。\n]/).map(segment => segment.trim()).filter(Boolean).forEach((segment, index) => {
    if (!allowedSegment(segment, index) && segment.length > 40) {
      issues.push(`提示词含规范外长段（${segment.length}字）「${segment.slice(0, 40)}…」：只许板式首句/画风摘要≤80字/逐项锚点/排除段，灌注文本删掉，用 asset build 拼装`);
    }
  });
  if (text.length > 650) issues.push(`提示词 ${text.length} 字过长（上限650）：画风全文灌注会淹没主体，改画风摘要≤80字+逐项锚点，用 asset build 拼装`);
  return [...new Set(issues)];
}
// 固定段程序拼装：板式首句/画风摘要/锚点/排除段顺序写死，AI 只填 style 与锚点值。
export function assembleAssetPrompt(parts: AssetKeyParts, style: string, anchors: Map<string, string>, extra = "") {
  const first = parts.type === "cast"
    ? "角色定妆板四格横排：第一格头肩特写，第二至四格依次无头正面、侧面、背面全身三视图，三具全身从颈部到脚完整可见同比例，浅灰白无缝背景，均匀漫射光，不裁切不重叠，禁止单人特写占满画面"
    : parts.type === "scene"
      ? "场景主视图：单幅空间全景，前中后景完整，结构清楚，均匀漫射光"
      : "道具参考板：正面、侧面、背面与局部细节四格展示，浅灰白无缝背景，均匀漫射光，完整不裁切";
  const exclusion = parts.type === "cast"
    ? "排除：无场景、无额外角色、无无关道具、无文字、无水印、无尺寸标注"
    : parts.type === "scene"
      ? "排除：无人物、无人影、无剧情动作、无文字、无水印、无标注"
      : "排除：无人物、无手部、无额外物件、无剧情背景、无文字、无水印";
  const anchorText = assetAnchorLabels[parts.type]!.map(label => `${label}：${anchors.get(label) ?? ""}`).join("；");
  // 英文 character design sheet 四格空间声明：图片模型对英文板式布局执行率更高，
  // 与中文首句同义重复声明四格位置，锚点仍中文逐项（同脸靠锚点，不靠翻译）。
  const sheet = parts.type === "cast"
    ? "Character design sheet, four equal vertical panels side by side in one row: panel 1 head-and-shoulders portrait, panel 2 headless front full body, panel 3 headless side full body, panel 4 headless back full body, same character, same outfit, full bodies visible from neck to feet, plain light grey background。"
    : parts.type === "prop"
      ? "Prop reference sheet, four equal panels side by side: front view, side view, back view and detail close-up of the same prop, plain light grey background。"
      : "Environment concept sheet: one single wide establishing view of the space, clear foreground, midground and background。";
  return `${first}。${sheet}画风摘要：${style.trim()}。${anchorText}。${extra ? `${extra.trim().replace(/。$/, "")}。` : ""}${exclusion}。`;
}
function parseAnchorsFromPrompt(type: string, prompt: string) {
  const anchors = new Map<string, string>();
  for (const label of assetAnchorLabels[type] ?? []) {
    const value = new RegExp(`${label}：([^；。\\n]*)`).exec(prompt)?.[1]?.trim();
    if (value) anchors.set(label, value);
  }
  return anchors;
}

// cliState 单写者锁：同一工作区的报价/批准/预算/账本读改写串行，避免并发覆盖。
const stateLocks = new Map<string, Promise<unknown>>();
export function withStateLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const previous = stateLocks.get(cwd) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  stateLocks.set(cwd, run.catch(() => undefined));
  return run;
}

export class CliService {
  cwd: string;
  actor: string;
  dispatchId?: string;
  constructor(cwd: string, actor = "external-ai", dispatchId?: string) {
    this.cwd = cwd;
    this.actor = actor;
    this.dispatchId = dispatchId;
  }

  statePath() { return join(this.cwd, ".toonflow", "cliState.json"); }
  logPath() { return join(this.cwd, ".toonflow", "cliLog.jsonl"); }

  async readState(): Promise<CliState> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath(), "utf8"));
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], dispatches: {}, scripts: {}, voices: {}, ...parsed, assets: { expected: [], variants: {}, ...(parsed.assets ?? {}) } };
    } catch {
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], dispatches: {}, scripts: {}, voices: {}, assets: { expected: [], variants: {} } };
    }
  }

  async writeState(state: CliState) {
    await mkdir(dirname(this.statePath()), { recursive: true });
    await writeAtomic(this.statePath(), `${JSON.stringify(state, null, 2)}\n`);
  }

  async updateState<T>(mutate: (state: CliState) => T | Promise<T>): Promise<T> {
    return withStateLock(this.cwd, async () => {
      const state = await this.readState();
      const result = await mutate(state);
      await this.writeState(state);
      return result;
    });
  }

  async appendLog(entry: Record<string, unknown>) {
    try {
      await mkdir(dirname(this.logPath()), { recursive: true });
      await appendFile(this.logPath(), `${JSON.stringify(entry)}\n`);
    } catch { /* 日志失败不阻断命令，信封仍带 invocationId */ }
  }

  async listCanvasRefs(): Promise<CanvasRef[]> {
    const entries: string[] = [];
    const rootEntries = await readdir(this.cwd, { withFileTypes: true }).catch(() => []);
    for (const entry of rootEntries) {
      if (entry.isDirectory()) {
        if (reservedDirectories.has(entry.name.toLowerCase())) continue;
        const children = await readdir(join(this.cwd, entry.name), { withFileTypes: true }).catch(() => []);
        for (const child of children) if (child.isFile() && /\.json$/i.test(child.name)) entries.push(`${entry.name}/${child.name}`);
      } else if (entry.isFile() && /\.json$/i.test(entry.name)) {
        entries.push(entry.name);
      }
    }
    const refs: CanvasRef[] = [];
    for (const id of entries) {
      try {
        const { path } = await resolveWorkspacePath(this.cwd, id);
        const text = await readFile(path, "utf8");
        const data = JSON.parse(text) as Partial<CanvasFile>;
        if (data?.toonflowCanvas !== true || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) continue;
        refs.push({ id, name: basename(id).slice(0, -5), canvas: data as CanvasFile, revision: hashText(text) });
      } catch { /* 非画布或损坏 JSON 跳过 */ }
    }
    return refs.sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { numeric: true }));
  }

  async writeCanvas(ref: CanvasRef, baseRevision?: string) {
    const { path } = await resolveWorkspacePath(this.cwd, ref.id);
    const release = lockWorkspaceFiles([path]);
    try {
      const currentText = await readFile(path, "utf8").catch(() => "");
      const currentRevision = hashText(currentText);
      if (currentRevision !== (baseRevision ?? ref.revision)) {
        throw new CliError("REVISION_CONFLICT", `画布 ${ref.name} 已被修改（当前 revision ${currentRevision}）`,
          "未扣费；可重试：先 canvas get 重读，再带新 revision 重跑", 2, true);
      }
      const text = `${JSON.stringify(ref.canvas, null, 2)}\n`;
      await writeAtomic(path, text);
      ref.revision = hashText(text);
    } finally {
      release();
    }
  }

  // --base-revision 真校验：调用方声明的 revision 必须与每个将被写的画布当前 revision 一致，
  // 不一致（或跨多画布只给一个 revision）直接冲突报错、零写入。dry-run 同样校验。
  assertBaseRevision(refs: CanvasRef[], baseRevision?: string) {
    if (baseRevision === undefined) return;
    const unique = [...new Map(refs.map(ref => [ref.id, ref])).values()];
    const mismatched = unique.filter(ref => ref.revision !== baseRevision);
    if (mismatched.length) {
      throw new CliError("REVISION_CONFLICT",
        `--base-revision ${baseRevision} 与画布当前 revision 不一致：${mismatched.map(ref => `${ref.name}=${ref.revision}`).join("、")}`,
        "未扣费、未写任何画布；先 canvas get 重读 revision 再带新值重跑（跨多画布写入不能只给一个 base-revision）", 2, true);
    }
  }

  // 跨画布原子写：先全校验 revision 并快照原文，再逐个落盘；任一失败回滚已写画布，
  // 不留第一画布已落盘、第二画布冲突的半成品。
  async writeCanvases(refs: CanvasRef[], baseRevision?: string) {
    const unique = [...new Map(refs.map(ref => [ref.id, ref])).values()];
    this.assertBaseRevision(unique, baseRevision);
    if (unique.length === 1) return this.writeCanvas(unique[0]!);
    const snapshots: { ref: CanvasRef; path: string; text: string }[] = [];
    for (const ref of unique) {
      const { path } = await resolveWorkspacePath(this.cwd, ref.id);
      const text = await readFile(path, "utf8").catch(() => "");
      if (hashText(text) !== ref.revision) {
        throw new CliError("REVISION_CONFLICT", `画布 ${ref.name} 已被修改（当前 revision ${hashText(text)}）`,
          "未扣费、未写任何画布；可重试：先 canvas get 重读再重跑", 2, true);
      }
      snapshots.push({ ref, path, text });
    }
    const written: typeof snapshots = [];
    try {
      for (const snapshot of snapshots) {
        const text = `${JSON.stringify(snapshot.ref.canvas, null, 2)}\n`;
        await writeAtomic(snapshot.path, text);
        snapshot.ref.revision = hashText(text);
        written.push(snapshot);
      }
    } catch (error) {
      for (const snapshot of written) {
        await writeAtomic(snapshot.path, snapshot.text).catch(() => undefined);
        snapshot.ref.revision = hashText(snapshot.text);
      }
      throw new CliError("INTERNAL", `跨画布写入失败已回滚 ${written.length} 个画布：${error instanceof Error ? error.message : String(error)}`,
        "未扣费；可重试同一命令", 5, true);
    }
  }

  allNodes(refs: CanvasRef[]): NodeRef[] {
    return refs.flatMap(canvas => canvas.canvas.nodes.map(node => ({ canvas, node, key: nodeKey(node) })));
  }

  // 引用实例（跨画布引用节点）与母版身份分离：前缀批量默认排除，--refs 才含；
  // 精确 key 命中引用实例是显式寻址，照常返回。
  isRefInstance(item: NodeRef) {
    return !!item.node.data?.cliRef || item.key.includes("@") || /^E\d+\/ref-/.test(item.key);
  }

  selectNodes(refs: CanvasRef[], selectors: string[], options: { generationOnly?: boolean; includeRefs?: boolean } = {}): NodeRef[] {
    const all = this.allNodes(refs).filter(item => item.key);
    if (!selectors.length) {
      const pool = options.includeRefs ? all : all.filter(item => !this.isRefInstance(item));
      return options.generationOnly ? pool.filter(item => generationTypes[item.node.type ?? ""]) : pool;
    }
    const matched: NodeRef[] = [];
    for (const selector of selectors) {
      const hits = selector.endsWith("/")
        ? all.filter(item => item.key.startsWith(selector) && (options.includeRefs || !this.isRefInstance(item)))
        : all.filter(item => item.key === selector);
      if (!hits.length) {
        const near = all.filter(item => item.key.includes(selector.replace(/\/$/, ""))).slice(0, 5).map(item => item.key);
        throw new CliError("TARGET_NOT_FOUND", `找不到 key：${selector}`,
          `未扣费；先跑 canvas get 看全部 key${near.length ? `；相近：${near.join("、")}` : ""}`, 2, true);
      }
      for (const hit of hits) if (!matched.includes(hit)) matched.push(hit);
    }
    return options.generationOnly ? matched.filter(item => generationTypes[item.node.type ?? ""]) : matched;
  }

  pickCanvas(refs: CanvasRef[], args: Args, keyHint = ""): CanvasRef {
    const wanted = flag(args, "canvas");
    if (wanted) {
      const hit = refs.find(ref => ref.id === wanted || ref.name === wanted || ref.id === `${wanted}.json`);
      if (!hit) throw new CliError("TARGET_NOT_FOUND", `找不到画布：${wanted}`, "未扣费；先跑 canvas list", 2, true);
      return hit;
    }
    if (/^(cast|scene|prop)\//.test(keyHint)) {
      return refs.find(ref => /资产/.test(ref.name)) ?? refs[0]!;
    }
    const episode = /^E(\d+)\//.exec(keyHint);
    if (episode) {
      const number = Number(episode[1]);
      return refs.find(ref => ref.name.includes(`第${number}集`) || ref.name.includes(`E${String(number).padStart(2, "0")}`)) ?? refs[0]!;
    }
    if (!refs.length) throw new CliError("TARGET_NOT_FOUND", "工作区还没有画布", "未扣费；先跑 canvas create --title <标题>", 2, true);
    return refs[0]!;
  }

  incomingEdges(ref: CanvasRef, nodeId: string) {
    return ref.canvas.edges.filter(edge => edge.target === nodeId && edge.targetHandle === "in");
  }

  nodeSummary(item: NodeRef, config = false, full = false) {
    const identity = modelIdentity(item.node);
    const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
    const firstOutput = Object.values(outputs)[0] as any;
    return {
      key: item.key || null, id: item.node.id, canvas: item.canvas.name, canvasId: item.canvas.id,
      type: item.node.type, label: nodeLabel(item.node), status: nodeStatus(item.node),
      model: identity ? `${identity.providerId}/${identity.modelId}` : null,
      asset: firstOutput?.value?.url ?? null,
      ...(config ? {
        prompt: full ? String(item.node.data?.prompt ?? "") : truncateText(String(item.node.data?.prompt ?? "")), ratio: item.node.data?.ratio ?? null,
        size: item.node.data?.size ?? null, duration: item.node.data?.duration ?? null,
        resolution: item.node.data?.resolution ?? null, mode: item.node.data?.mode ?? null,
        configHash: configHash(item),
        incomingRefs: this.incomingEdges(item.canvas, item.node.id).length,
      } : {}),
    };
  }

  async commandStatus() {
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    return {
      workspace: this.cwd, canvases: refs.length,
      nodes: refs.reduce((sum, ref) => sum + ref.canvas.nodes.length, 0),
      keyedNodes: this.allNodes(refs).filter(item => item.key).length,
      headlessEnabled: isHeadlessCanvasEnabled(),
      pendingPhase3: ["pre-review", "resource fit", "transcribe", "voice run 真 TTS（未接付费供应商）"],
      budgets: state.budgets, usage: state.usage, settings: state.settings,
      cliVersion, protocolVersion: cliProtocolVersion,
    };
  }

  async commandCanvasList() {
    const refs = await this.listCanvasRefs();
    return refs.map(ref => ({
      id: ref.id, name: ref.name, nodes: ref.canvas.nodes.length,
      edges: ref.canvas.edges.length, revision: ref.revision,
      keyed: ref.canvas.nodes.filter(node => nodeKey(node)).length,
    }));
  }

  async commandCanvasGet(args: Args) {
    const refs = await this.listCanvasRefs();
    const wanted = flag(args, "canvas");
    const selected = wanted ? [this.pickCanvas(refs, args)] : refs;
    return {
      canvases: selected.map(ref => {
        const items = ref.canvas.nodes.map(node => ({ canvas: ref, node, key: nodeKey(node) }));
        const staleRefs = items.filter(item => item.node.data?.cliRef?.stale).map(item => item.key || item.node.id);
        return {
          id: ref.id, name: ref.name, revision: ref.revision,
          nodes: items.map(item => this.nodeSummary(item)),
          edges: ref.canvas.edges.length,
          noKey: items.filter(item => !item.key).map(item => ({ id: item.node.id, label: nodeLabel(item.node), type: item.node.type })),
          staleRefs,
        };
      }),
      assetCompleteness: await (async () => {
        const state = await this.readState();
        const keys = this.expectedAssetKeys(refs, state);
        const variants = keys.map(key => this.assetStatus(refs, state, key));
        return {
          expected: variants.length, existing: variants.filter(variant => variant.exists).length,
          qualified: variants.filter(variant => variant.qualified).length,
          incomplete: variants.filter(variant => !variant.qualified).map(variant => variant.key),
        };
      })(),
      nextHint: "无key节点用 key assign --auto --dry-run 预览补key；资产缺口 asset completeness",
    };
  }

  async commandCanvasCreate(args: Args) {
    const title = flag(args, "title") ?? args.positional[0];
    if (!title || /[<>:"/\\|?*\x00-\x1f]/.test(title)) {
      throw new CliError("PARAM_INVALID", "画布标题无效", "未扣费；用法 canvas create --title <标题>", 2, true);
    }
    const refs = await this.listCanvasRefs();
    const existing = refs.find(ref => ref.name === title);
    if (existing) return { id: existing.id, name: existing.name, created: false, revision: existing.revision };
    const id = `${title}.json`;
    const { path } = await resolveWorkspacePath(this.cwd, id);
    const canvas: CanvasFile = { toonflowCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const text = `${JSON.stringify(canvas, null, 2)}\n`;
    await writeAtomic(path, text);
    await this.updateState(state => {
      state.settings[id] = { ...(state.settings[id] ?? {}), route: flag(args, "route") ?? "ai-drama" };
    });
    return { id, name: title, created: true, revision: hashText(text) };
  }

  async commandCanvasSettings(args: Args) {
    return this.updateState(async state => this.applyCanvasSettings(state, args));
  }

  async applyCanvasSettings(state: CliState, args: Args) {
    const canvasId = flag(args, "canvas") ?? "_workspace";
    const current = { ...(state.settings[canvasId] ?? {}) };
    for (const name of ["style", "ratio", "route", "palette"]) {
      const value = flag(args, name);
      if (value !== undefined) current[name] = value;
    }
    if (flag(args, "require-video-reference") !== undefined) current.requireVideoReference = hasFlag(args, "require-video-reference");
    state.settings[canvasId] = current;
    for (const [flagName, currency] of [["budget-credits", "credits"], ["budget-rh", "rhCoins"], ["budget-local", "localSeconds"]] as const) {
      const value = flag(args, flagName);
      if (value === undefined) continue;
      if (value === "none") { delete state.budgets[currency]; continue; }
      const amount = Number(value);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new CliError("PARAM_INVALID", `--${flagName} 须为非负数或 none（收到 ${value}）`, "未扣费；预算写成 NaN 等于无上限，拒绝落盘", 2, true);
      }
      state.budgets[currency] = amount;
    }
    return { canvas: canvasId, settings: current, budgets: state.budgets, usage: state.usage };
  }

  suggestKey(node: CanvasNode, canvasName = "", videoIndex = 0): string | null {
    const label = nodeLabel(node).trim();
    const episodeMatch = /第(\d+)集/.exec(canvasName) ?? /第(\d+)集/.exec(label);
    const episode = episodeMatch ? `E${String(Number(episodeMatch[1])).padStart(2, "0")}` : "";
    const reference = /^引用-(角色|场景|道具|生物)-(.+?)(?:-(三视图|冻僵状态|常态|基准图))?$/.exec(label);
    if (reference && episode) {
      const variant = reference[3] === "冻僵状态" ? "冻僵" : reference[3] ? "常态" : "默认";
      return `${episode}/ref-${reference[2]}.${variant}`;
    }
    const role = /^角色-(.+?)(?:-(三视图|冻僵状态|常态|基础形象))?$/.exec(label);
    if (role) return `cast/${role[1]}.${role[2] === "冻僵状态" ? "冻僵" : "常态"}`;
    const scene = /^场景-(.+?)(?:-(基准图|常态))?$/.exec(label);
    if (scene) return `scene/${scene[1]}.默认`;
    const prop = /^(?:道具|生物)-(.+)$/.exec(label);
    if (prop) return `prop/${prop[1]}.常态`;
    const shot = /^E(\d+)[\/\- ]?S(\d+)/i.exec(label);
    if (shot) return `E${String(Number(shot[1])).padStart(2, "0")}/S${String(Number(shot[2])).padStart(2, "0")}`;
    if (node.type === "remote-videoGenerationNode" && episode && videoIndex > 0) {
      return `${episode}/S${String(videoIndex).padStart(2, "0")}`;
    }
    if (node.type === "remote-textNode" && episode && /剧本|分镜/.test(label)) return `story/${episode}-${label}`;
    return null;
  }

  async commandKeyAssign(args: Args) {
    const manualId = flag(args, "id");
    const manualKey = flag(args, "key");
    if (manualId || manualKey) {
      if (!manualId || !manualKey) {
        throw new CliError("PARAM_INVALID", "手动补 key 须同时给 --id 与 --key", "未扣费；先 canvas get 看无 key 节点 id，再 key assign --id <id> --key <key>", 2, true);
      }
      const refs = await this.listCanvasRefs();
      const wantedCanvas = flag(args, "canvas");
      const hits = this.allNodes(refs).filter(item => item.node.id === manualId && (!wantedCanvas || item.canvas.name === wantedCanvas || item.canvas.id === wantedCanvas));
      if (!hits.length) throw new CliError("TARGET_NOT_FOUND", `找不到节点 id：${manualId}`, "未扣费；先 canvas get 看无 key 清单", 2, true);
      if (hits.length > 1) throw new CliError("PARAM_INVALID", `节点 id 在多个画布重复：${manualId}`, "未扣费；加 --canvas 指定画布", 2, true);
      const item = hits[0]!;
      const taken = this.allNodes(refs).find(entry => entry.key === manualKey && entry.node.id !== manualId);
      if (taken) throw new CliError("PARAM_INVALID", `key 已被占用：${manualKey}（${taken.canvas.name} ${nodeLabel(taken.node)}）`, "未扣费；换一个 key", 2, true);
      const previousKey = item.key || null;
      this.assertBaseRevision([item.canvas], flag(args, "base-revision"));
      if (!hasFlag(args, "dry-run")) {
        item.node.data = { ...item.node.data, cliKey: manualKey };
        await this.writeCanvas(item.canvas, flag(args, "base-revision"));
      }
      return { dryRun: hasFlag(args, "dry-run"), assigned: 1, canvas: item.canvas.name, id: manualId, label: nodeLabel(item.node), previousKey, key: manualKey };
    }
    const refs = await this.listCanvasRefs();
    const taken = new Set(this.allNodes(refs).map(item => item.key).filter(Boolean));
    const plan: { canvas: string; id: string; label: string; key: string | null; conflict?: boolean }[] = [];
    const videoCounters = new Map<string, number>();
    for (const item of this.allNodes(refs).filter(entry => !entry.key)) {
      const videoIndex = item.node.type === "remote-videoGenerationNode"
        ? (videoCounters.set(item.canvas.id, (videoCounters.get(item.canvas.id) ?? 0) + 1), videoCounters.get(item.canvas.id)!)
        : 0;
      let key = this.suggestKey(item.node, item.canvas.name, videoIndex);
      let conflict = false;
      if (key && taken.has(key)) { conflict = true; key = null; }
      if (key) taken.add(key);
      plan.push({ canvas: item.canvas.name, id: item.node.id, label: nodeLabel(item.node), key, ...(conflict ? { conflict } : {}) });
    }
    const changed = new Set<CanvasRef>();
    for (const entry of plan) {
      if (!entry.key) continue;
      const item = this.allNodes(refs).find(candidate => candidate.node.id === entry.id && candidate.canvas.name === entry.canvas);
      if (!item) continue;
      if (!hasFlag(args, "dry-run")) item.node.data = { ...item.node.data, cliKey: entry.key };
      changed.add(item.canvas);
    }
    this.assertBaseRevision([...changed], flag(args, "base-revision"));
    if (hasFlag(args, "dry-run")) return { dryRun: true, plan, assignable: plan.filter(item => item.key).length, unassigned: plan.filter(item => !item.key).length };
    await this.writeCanvases([...changed], flag(args, "base-revision"));
    return { assigned: plan.filter(item => item.key).length, unassigned: plan.filter(item => !item.key), plan };
  }

  async resolveModel(modelId: string, mediaType?: string) {
    const models = await listMediaModels();
    const hits = models.filter(model => model.modelId === modelId || `${model.providerId}/${model.modelId}` === modelId);
    const hit = mediaType ? hits.find(model => (model as any).type === mediaType) ?? hits[0] : hits[0];
    if (!hit) {
      throw new CliError("PARAM_INVALID", `找不到模型：${modelId}`, "未扣费；先跑 model list 查准确模型ID", 2, true);
    }
    return hit;
  }

  async applyNodeFields(item: NodeRef, args: Args) {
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
      const model = await this.resolveModel(modelId, mediaType);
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

  nodeTemplate(type: string, label: string, key: string): CanvasNode {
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

  async upsertNode(refs: CanvasRef[], args: Args, changed: Set<CanvasRef>): Promise<NodeRef> {
    const key = flag(args, "key");
    if (!key) throw new CliError("PARAM_INVALID", "node create 必须带 --key", "未扣费；key 例 cast/敖月.常态、E01/S03", 2, true);
    const existing = this.allNodes(refs).find(item => item.key === key);
    if (existing) {
      await this.applyNodeFields(existing, args);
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
    const canvas = this.pickCanvas(refs, args, key);
    const node = this.nodeTemplate(type, flag(args, "name") ?? key, key);
    const index = canvas.canvas.nodes.length;
    node.position = { x: (index % 5) * 360, y: Math.floor(index / 5) * 280 };
    canvas.canvas.nodes.push(node);
    const item = { canvas, node, key };
    await this.applyNodeFields(item, args);
    changed.add(canvas);
    return item;
  }

  async commandNodeCreate(args: Args) {
    const refs = await this.listCanvasRefs();
    const changed = new Set<CanvasRef>();
    const item = await this.upsertNode(refs, args, changed);
    this.assertBaseRevision([...changed], flag(args, "base-revision"));
    if (!hasFlag(args, "dry-run")) await this.writeCanvases([...changed], flag(args, "base-revision"));
    return { dryRun: hasFlag(args, "dry-run"), node: this.nodeSummary(item, true, hasFlag(args, "full")) };
  }

  async commandNodeUpdate(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
    const changed = new Set<CanvasRef>();
    for (const item of items) {
      await this.applyNodeFields(item, args);
      changed.add(item.canvas);
    }
    this.assertBaseRevision([...changed], flag(args, "base-revision"));
    if (!hasFlag(args, "dry-run")) await this.writeCanvases([...changed], flag(args, "base-revision"));
    return { dryRun: hasFlag(args, "dry-run"), updated: items.map(item => this.nodeSummary(item, true, hasFlag(args, "full"))) };
  }

  async commandNodeList(args: Args) {
    const refs = await this.listCanvasRefs();
    const selectors = keySelectors(args);
    const items = selectors.length ? this.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") }) : this.allNodes(refs).filter(item => item.key && (hasFlag(args, "refs") || !this.isRefInstance(item)));
    const limit = Math.min(Math.max(Number(flag(args, "limit") ?? 100) || 100, 1), 500);
    return { total: items.length, nodes: items.slice(0, limit).map(item => this.nodeSummary(item, hasFlag(args, "config"), hasFlag(args, "full"))) };
  }

  async commandNodeGet(args: Args) {
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
    const referencedBy = this.allNodes(refs)
      .filter(entry => entry.node.data?.cliRef?.fromKey === item!.key)
      .map(entry => entry.key);
    return {
      ...this.nodeSummary(item!, true, hasFlag(args, "full")),
      data: item!.node.data,
      incoming: this.incomingEdges(item!.canvas, item!.node.id),
      referencedBy,
    };
  }

  async commandNodeDelete(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
    const impact = items.map(item => ({
      key: item.key, canvas: item.canvas.name,
      edges: item.canvas.canvas.edges.filter(edge => edge.source === item.node.id || edge.target === item.node.id).length,
      referencedBy: this.allNodes(refs).filter(entry => entry.node.data?.cliRef?.fromKey === item.key).map(entry => entry.key),
    }));
    // 删母版有引用拦截：被引用实例/镜头声明/派生变体指向的资产节点不许删，先 unlink/dissolve。
    const state = await this.readState();
    const blocked = impact.filter(entry => entry.referencedBy.length
      || Object.entries(state.assets.variants).some(([variantKey, record]: [string, any]) => record?.derivedFrom === entry.key && variantKey !== entry.key)
      || this.allNodes(refs).some(other => Array.isArray(other.node.data?.cliRefs)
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
    await this.writeCanvases([...changed]);
    // 删变体节点清其确认/QC/主图记录，防同 key 重建后旧记录复活假装合格（预期清单保留）。
    const assetKeys = items.map(item => item.key).filter(key => parseAssetKey(key));
    if (assetKeys.length) {
      await this.updateState(state => { for (const key of assetKeys) delete state.assets.variants[key]; });
    }
    return { deleted: impact };
  }

  splitLine(line: string): string[] {
    const tokens: string[] = [];
    const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
    for (const match of line.matchAll(pattern)) tokens.push(match[1] ?? match[2] ?? match[3]!);
    return tokens;
  }

  async commandBatch(args: Args, stdinText: string) {
    const batchId = flag(args, "batch-id");
    const state = await this.readState();
    if (batchId && state.batches[batchId]) return { ...state.batches[batchId], idempotentReplay: true };
    const lines = stdinText.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
    if (!lines.length) throw new CliError("PARAM_INVALID", "batch 输入为空", "未扣费；stdin 每行一条 node create/update 或 ref create", 2, true);
    const refs = await this.listCanvasRefs();
    const changed = new Set<CanvasRef>();
    const warnings: string[] = [];
    const results: any[] = [];
    // 整批在内存草稿上顺序执行，任一行失败整批不写（事务回滚）。
    for (let index = 0; index < lines.length; index++) {
      const tokens = this.splitLine(lines[index]!);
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
          const item = await this.upsertNode(refs, lineArgs, changed);
          results.push({ line: index + 1, op: "node create", key: item.key, canvas: item.canvas.name });
        } else if (tokens[0] === "node" && tokens[1] === "update") {
          const lineArgs = parsedLineArgs!;
          const items = this.selectNodes(refs, keySelectors(lineArgs), { includeRefs: hasFlag(lineArgs, "refs") });
          for (const item of items) {
            await this.applyNodeFields(item, lineArgs);
            changed.add(item.canvas);
          }
          results.push({ line: index + 1, op: "node update", keys: items.map(item => item.key) });
        } else if (tokens[0] === "ref" && tokens[1] === "create") {
          const lineArgs = parsedLineArgs!;
          const created = await this.createRef(refs, lineArgs, changed);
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
    this.assertBaseRevision([...changed], flag(args, "base-revision"));
    if (!dryRun) await this.writeCanvases([...changed], flag(args, "base-revision"));
    const result = { dryRun, batchId: batchId ?? null, lines: lines.length, results, warnings, canvases: [...changed].map(ref => ref.name) };
    if (batchId && !dryRun) {
      await this.updateState(current => { current.batches[batchId] = result; });
    }
    return result;
  }

  async createRef(refs: CanvasRef[], args: Args, changed: Set<CanvasRef>) {
    const fromKey = flag(args, "from");
    const toKey = flag(args, "to");
    if (!fromKey || !toKey) throw new CliError("PARAM_INVALID", "ref create 须 --from 与 --to", "未扣费；例 ref create --from cast/敖月.常态 --to E01/S03", 2, true);
    const [source] = this.selectNodes(refs, [fromKey]);
    const [target] = this.selectNodes(refs, [toKey]);
    if (source!.node.id === target!.node.id && source!.canvas.id === target!.canvas.id) {
      throw new CliError("PARAM_INVALID", `引用不能自环：${fromKey} → ${toKey}`, "未扣费；--from 与 --to 须为不同节点", 2, true);
    }
    // 未合格资产禁止连到视频：QC fail/未 QC/未选主图/未确认/规范不合格一律拦截（派生到图片节点不受此限）。
    if (parseAssetKey(fromKey) && generationTypes[target!.node.type ?? ""] === "video") {
      const status = this.assetStatus(refs, await this.readState(), fromKey);
      if (!status.qualified) {
        throw new CliError("QC_FAILED", `${fromKey} 未合格不能被视频引用：${status.gaps.map(gap => gap.reason).join("；")}`,
          `未扣费、未连线；先 asset completeness --key ${parseAssetKey(fromKey)!.entityKey} 看缺口，补齐确认/QC pass/选主图后再 ref create`, 3, true, false, { gaps: status.gaps });
      }
    }
    const refOrder = Number(flag(args, "ref-order") ?? 1) || 1;
    const policy = flag(args, "policy") ?? "follow";
    const sourceOutputs = source!.node.data?.outputs && typeof source!.node.data.outputs === "object" ? source!.node.data.outputs : {};
    const mainVersion = hashText(JSON.stringify(sourceOutputs));
    let referenceNode: NodeRef;
    if (source!.canvas.id === target!.canvas.id) {
      referenceNode = source!;
    } else {
      const refKey = `${toKey}@${fromKey}`;
      const existing = this.allNodes(refs).find(item => item.key === refKey);
      if (existing) {
        referenceNode = existing;
      } else {
        const node = this.nodeTemplate("remote-imageNode", `${nodeLabel(source!.node)}（引用）`, refKey);
        node.position = { x: target!.node.position.x - 400, y: target!.node.position.y + (refOrder - 1) * 260 };
        target!.canvas.canvas.nodes.push(node);
        referenceNode = { canvas: target!.canvas, node, key: refKey };
      }
      const firstOutput = Object.values(sourceOutputs)[0] as any;
      referenceNode.node.data = {
        ...referenceNode.node.data,
        cliRef: { fromKey, policy, refOrder, mainVersion, stale: false },
        outputs: firstOutput ? { image: firstOutput } : {},
      };
      changed.add(target!.canvas);
    }
    const exists = target!.canvas.canvas.edges.some(edge => edge.source === referenceNode.node.id && edge.target === target!.node.id && edge.targetHandle === "in");
    if (!exists) {
      target!.canvas.canvas.edges.push({
        id: randomUUID(), source: referenceNode.node.id, target: target!.node.id,
        sourceHandle: "image", targetHandle: "in",
      });
      changed.add(target!.canvas);
    }
    // 引用声明记在目标节点 cliRefs 上，edge sync 据此补边/校验顺序（同画布也记）。
    const declarations = Array.isArray(target!.node.data?.cliRefs) ? [...target!.node.data.cliRefs] : [];
    const declaration = { fromKey, refKey: referenceNode.key, refOrder, policy };
    const existingIndex = declarations.findIndex((entry: any) => entry.fromKey === fromKey);
    if (existingIndex >= 0) declarations[existingIndex] = declaration;
    else declarations.push(declaration);
    target!.node.data = { ...target!.node.data, cliRefs: declarations };
    // referenceOrder 与 {{ref N}} 对应：按 refOrder 排序写入目标节点
    const orderEntries = target!.canvas.canvas.edges
      .filter(edge => edge.target === target!.node.id && edge.targetHandle === "in")
      .map(edge => {
        const sourceNode = target!.canvas.canvas.nodes.find(node => node.id === edge.source);
        return { edge, order: Number(sourceNode?.data?.cliRef?.refOrder ?? 99) };
      })
      .sort((left, right) => left.order - right.order)
      .map(({ edge }) => encodeURIComponent(JSON.stringify([edge.source, edge.sourceHandle])));
    target!.node.data = {
      ...target!.node.data,
      referenceOrder: { ...((target!.node.data?.referenceOrder as object) ?? {}), in: orderEntries },
    };
    changed.add(target!.canvas);
    return { from: fromKey, to: toKey, refKey: referenceNode.key, refOrder, policy, crossCanvas: source!.canvas.id !== target!.canvas.id };
  }

  async commandRefCreate(args: Args) {
    const refs = await this.listCanvasRefs();
    const changed = new Set<CanvasRef>();
    const created = await this.createRef(refs, args, changed);
    if (!hasFlag(args, "dry-run")) await this.writeCanvases([...changed]);
    return { dryRun: hasFlag(args, "dry-run"), ...created };
  }

  async commandRefList(args: Args) {
    const refs = await this.listCanvasRefs();
    const selectors = keySelectors(args);
    const sources = new Map(this.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
    const match = (key: string) => !selectors.length
      || selectors.some(selector => selector.endsWith("/") ? key.startsWith(selector) : key === selector);
    const entries = new Map<string, any>();
    for (const item of this.allNodes(refs).filter(entry => entry.node.data?.cliRef)) {
      const cliRef = item.node.data.cliRef;
      const source = sources.get(cliRef.fromKey);
      const currentVersion = hashText(JSON.stringify(source?.node.data?.outputs ?? {}));
      entries.set(item.key, {
        key: item.key, from: cliRef.fromKey, policy: cliRef.policy, refOrder: cliRef.refOrder,
        stale: currentVersion !== cliRef.mainVersion,
        sourceExists: !!source,
      });
    }
    // 存量引用声明在目标 cliRefs 上（edge sync 回填），同样列出。
    for (const item of this.allNodes(refs)) {
      const declarations = Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : [];
      for (const declaration of declarations) {
        if (entries.has(declaration.refKey)) continue;
        const source = sources.get(declaration.fromKey);
        entries.set(declaration.refKey, {
          key: declaration.refKey, from: declaration.fromKey, policy: declaration.policy,
          refOrder: declaration.refOrder, to: item.key,
          stale: false, sourceExists: !!source,
        });
      }
    }
    return { refs: [...entries.values()].filter(entry => match(entry.key) || (entry.to && match(entry.to))) };
  }

  async commandEdgeSync(args: Args) {
    const refs = await this.listCanvasRefs();
    const wanted = flag(args, "canvas");
    const selected = wanted ? [this.pickCanvas(refs, args)] : refs;
    const dryRun = hasFlag(args, "dry-run");
    const byKey = new Map(this.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
    // 存量引用节点 key 形如 E01/ref-<名>.<变体>，母版在 cast/scene/prop 下同名。
    const resolveMaster = (refKey: string): string | null => {
      const parsed = /^E\d+\/ref-(.+)\.([^.]+)$/.exec(refKey);
      if (!parsed) return null;
      const candidates = [...byKey.keys()].filter(key => new RegExp(`^(cast|scene|prop)/${parsed[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`).test(key));
      return candidates.find(key => key.endsWith(`.${parsed[2]}`)) ?? candidates[0] ?? null;
    };
    const report: any[] = [];
    const toWrite: CanvasRef[] = [];
    for (const ref of selected) {
      const nodeIds = new Set(ref.canvas.nodes.map(node => node.id));
      const before = ref.canvas.edges.length;
      let edges = ref.canvas.edges.filter(edge => nodeIds.has(edge.source) && nodeIds.has(edge.target));
      const removed = before - edges.length;
      const added: string[] = [];
      const refreshed: string[] = [];
      const orderIssues: string[] = [];
      let changed = removed > 0;
      for (const node of ref.canvas.nodes) {
        let declarations = Array.isArray(node.data?.cliRefs) ? node.data.cliRefs : [];
        if (!declarations.length) {
          const incomingEdges = edges.filter(edge => edge.target === node.id && edge.targetHandle === "in");
          const derived = incomingEdges.map((edge, index) => {
            const sourceNode = ref.canvas.nodes.find(entry => entry.id === edge.source);
            const sourceKey = sourceNode ? nodeKey(sourceNode) : "";
            const fromKey = sourceNode?.data?.cliRef?.fromKey ?? resolveMaster(sourceKey) ?? sourceKey;
            return sourceKey && fromKey ? { fromKey, refKey: sourceKey, refOrder: Number(sourceNode?.data?.cliRef?.refOrder ?? index + 1), policy: sourceNode?.data?.cliRef?.policy ?? "follow" } : null;
          }).filter(Boolean);
          if (derived.length) {
            declarations = derived;
            if (!dryRun) {
              node.data = { ...node.data, cliRefs: declarations };
              changed = true;
              for (const declaration of declarations as any[]) {
                const reference = byKey.get(declaration.refKey);
                const source = byKey.get(declaration.fromKey);
                if (reference && source && reference.node.id !== source.node.id && !reference.node.data?.cliRef) {
                  reference.node.data = {
                    ...reference.node.data,
                    cliRef: {
                      fromKey: declaration.fromKey, policy: declaration.policy, refOrder: declaration.refOrder,
                      mainVersion: hashText(JSON.stringify(source.node.data?.outputs ?? {})), stale: false,
                    },
                  };
                }
              }
            }
          }
        }
        for (const declaration of declarations) {
          if (declaration.fromKey === declaration.refKey) {
            const master = resolveMaster(declaration.refKey);
            if (master) {
              declaration.fromKey = master;
              if (!dryRun) {
                node.data = { ...node.data, cliRefs: declarations };
                const referenceNode = byKey.get(declaration.refKey);
                if (referenceNode && referenceNode.node.data?.cliRef?.fromKey === declaration.refKey) {
                  const source = byKey.get(master);
                  referenceNode.node.data = {
                    ...referenceNode.node.data,
                    cliRef: {
                      ...referenceNode.node.data.cliRef, fromKey: master,
                      mainVersion: hashText(JSON.stringify(source?.node.data?.outputs ?? {})),
                    },
                  };
                }
                changed = true;
              }
            }
          }
          const reference = byKey.get(declaration.refKey);
          const source = byKey.get(declaration.fromKey);
          if (!reference || reference.canvas.id !== ref.id) {
            orderIssues.push(`${nodeKey(node) || node.id} 的引用 ${declaration.fromKey} 无同画布引用节点（先 ref create）`);
            continue;
          }
          // follow 引用跟随母版最新主图：版本变了刷新 outputs。
          if (declaration.policy !== "pin" && source && reference.node.id !== source.node.id) {
            const sourceOutputs = source.node.data?.outputs ?? {};
            const version = hashText(JSON.stringify(sourceOutputs));
            const cliRef = reference.node.data?.cliRef;
            if (cliRef && cliRef.mainVersion !== version) {
              const firstOutput = Object.values(sourceOutputs)[0] as any;
              if (!dryRun) {
                reference.node.data = {
                  ...reference.node.data,
                  cliRef: { ...cliRef, mainVersion: version, stale: false },
                  outputs: firstOutput ? { image: firstOutput } : {},
                };
              }
              refreshed.push(reference.key);
              changed = true;
            }
          }
          const exists = edges.some(edge => edge.source === reference.node.id && edge.target === node.id && edge.targetHandle === "in");
          if (!exists) {
            if (!dryRun) {
              edges = [...edges, {
                id: randomUUID(), source: reference.node.id, target: node.id,
                sourceHandle: "image", targetHandle: "in",
              }];
            }
            added.push(`${declaration.refKey} -> ${nodeKey(node) || node.id}`);
            changed = true;
          }
        }
        // referenceOrder 按 refOrder 重建，与 {{ref N}} 对应。
        if (declarations.length && !dryRun) {
          const orderEntries = edges
            .filter(edge => edge.target === node.id && edge.targetHandle === "in")
            .map(edge => {
              const declaration = declarations.find((entry: any) => byKey.get(entry.refKey)?.node.id === edge.source);
              return { edge, order: Number(declaration?.refOrder ?? 99) };
            })
            .sort((left, right) => left.order - right.order)
            .map(({ edge }) => encodeURIComponent(JSON.stringify([edge.source, edge.sourceHandle])));
          const current = JSON.stringify((node.data?.referenceOrder as any)?.in ?? []);
          if (current !== JSON.stringify(orderEntries)) {
            node.data = { ...node.data, referenceOrder: { ...((node.data?.referenceOrder as object) ?? {}), in: orderEntries } };
            changed = true;
          }
        }
        const prompt = String(node.data?.prompt ?? "");
        const markers = [...prompt.matchAll(/\{\{ref (\d+)\}\}/g)].map(match => Number(match[1]));
        const incoming = edges.filter(edge => edge.target === node.id && edge.targetHandle === "in").length
          + (dryRun ? added.filter(entry => entry.endsWith(`-> ${nodeKey(node) || node.id}`)).length : 0);
        for (const marker of markers) if (marker > incoming) orderIssues.push(`${nodeKey(node) || node.id} 的 {{ref ${marker}}} 无对应入边（入边 ${incoming}）`);
        const orders = declarations.map((entry: any) => Number(entry.refOrder)).sort((a: number, b: number) => a - b);
        orders.forEach((order: number, index: number) => {
          if (order !== index + 1) orderIssues.push(`${nodeKey(node) || node.id} refOrder 不连续：${orders.join("/")}`);
        });
      }
      if (!dryRun && changed) {
        ref.canvas.edges = edges;
        toWrite.push(ref);
      }
      report.push({ canvas: ref.name, edges: before, removedStale: removed, added, refreshed, orderIssues });
    }
    if (toWrite.length) await this.writeCanvases(toWrite);
    return { dryRun, report };
  }

  // pending 口径（与即梦一致）：真待生成 = 无产物，或配置相对上次成功已变更。
  // 存量节点有产物但无 cliConfigHash（CLI 上线前生成的）视为已生成，绝不重报重生成重扣；
  // 想重做已生成节点必须显式 estimate --force，报价清单会标 force。
  isPending(item: NodeRef, force = false) {
    const task = item.node.data?.mediaTask as Record<string, any> | undefined;
    if (task && ["submitting", "running"].includes(String(task.state))) return false;
    const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
    if (!Object.keys(outputs).length) return true;
    if (force) return true;
    const savedHash = item.node.data?.cliConfigHash;
    // 无 hash 或旧版 hash（v2 前算法）都视为存量已生成不重报；下次生成后写入 v2 hash。
    if (!savedHash || !String(savedHash).startsWith("v2:")) return false;
    return savedHash !== configHash(item);
  }

  pendingItems(refs: CanvasRef[], args: Args): NodeRef[] {
    // 范围必须显式：--all-pending 才全量，--key 才按 key；无 key 不默认全量
    // （--all-pending=false 更不能读成全量），estimate 入口先校验 scope。
    const selectors = keySelectors(args);
    const items = hasFlag(args, "all-pending")
      ? this.allNodes(refs).filter(item => item.key && generationTypes[item.node.type ?? ""] && !this.isRefInstance(item))
      : this.selectNodes(refs, selectors, { generationOnly: true, includeRefs: hasFlag(args, "refs") });
    return items.filter(item => this.isPending(item, hasFlag(args, "force")));
  }

  // estimate/run 范围口径：--key 与 --all-pending 二选一；两者同给或
  // estimate 两者都不给（含 --all-pending=false 无 key）一律报错，不猜范围。
  assertExplicitScope(args: Args, commandLabel: string) {
    const selectors = keySelectors(args);
    if (hasFlag(args, "all-pending") && selectors.length) {
      throw new CliError("PARAM_INVALID", `${commandLabel} --key 与 --all-pending 不能同给（范围二选一）`,
        "未扣费；按 key 用 --key <key>，全量待生成用 --all-pending", 2, true);
    }
    return selectors;
  }

  async priceOf(item: NodeRef): Promise<{ amount: number | null; currency: string; providerId: string; modelId: string }> {
    const identity = modelIdentity(item.node);
    const mediaType = generationTypes[item.node.type ?? ""]!;
    if (!identity) return { amount: null, currency: "credits", providerId: "", modelId: "" };
    const data = item.node.data;
    const request: Record<string, unknown> = {
      providerId: identity.providerId, modelId: identity.modelId,
      prompt: String(data.prompt ?? "（报价）"),
      ...(mediaType === "image" ? { size: data.size || "2K", ratio: data.ratio || "16:9" } : {}),
      ...(mediaType === "video" ? {
        duration: Number(data.duration ?? 10), resolution: data.resolution || "768P", ratio: data.ratio || "16:9",
        ...(data.mode ? { mode: safeParseMode(data.mode) } : {}),
      } : {}),
      ...(mediaType === "audio" ? { language: data.language || "zh-CN", sampleRate: Number(data.sampleRate ?? 24000), format: data.format || "mp3" } : {}),
      ...(data.other && typeof data.other === "object" && Object.keys(data.other).length ? { other: data.other } : {}),
    };
    try {
      const quote = await getMediaPrice(this.cwd, mediaType, request as never);
      const amount = (quote as any)?.totalAmount;
      return { amount: typeof amount === "number" ? amount : null, currency: currencyOf(identity.providerId, identity.modelId), ...identity };
    } catch {
      return { amount: null, currency: currencyOf(identity.providerId, identity.modelId), ...identity };
    }
  }

  async commandEstimate(args: Args) {
    const selectors = this.assertExplicitScope(args, "credit estimate");
    if (!hasFlag(args, "all-pending") && !selectors.length) {
      throw new CliError("PARAM_INVALID", "credit estimate 须显式范围：--key <key> 或 --all-pending（无 key 不默认全量，--all-pending=false 不是全量）",
        "未扣费；例 credit estimate --key cast/ 或 credit estimate --all-pending", 2, true);
    }
    const refs = await this.listCanvasRefs();
    const items = this.pendingItems(refs, args);
    const lines: any[] = [];
    const totals: Record<string, number> = {};
    for (const item of items) {
      const price = await this.priceOf(item);
      let invalid: string | null = null;
      try {
        await this.validateRunItem(item, args, refs);
      } catch (error) {
        invalid = error instanceof Error ? error.message : String(error);
      }
      if (!invalid && price.amount !== null) totals[price.currency] = (totals[price.currency] ?? 0) + price.amount;
      lines.push({
        key: item.key, canvas: item.canvas.name, type: generationTypes[item.node.type ?? ""],
        model: price.modelId ? `${price.providerId}/${price.modelId}` : null,
        amount: invalid ? null : price.amount, currency: price.currency, unknown: !invalid && price.amount === null,
        invalid,
        effective: {
          ratio: item.node.data?.ratio || "16:9",
          ...(generationTypes[item.node.type ?? ""] === "image" ? { size: item.node.data?.size || "2K" } : {}),
          ...(generationTypes[item.node.type ?? ""] === "video" ? {
            duration: Number(item.node.data?.duration ?? 0) || null,
            resolution: item.node.data?.resolution || null,
            incomingRefs: this.incomingEdges(item.canvas, item.node.id).length,
            referencedAssets: this.referencedAssetKeys(refs, item),
          } : {}),
        },
        configHash: configHash(item),
      });
    }
    const quoteToken = `q_${randomUUID().slice(0, 8)}`;
    const invalidCount = lines.filter(line => line.invalid).length;
    const scope = hasFlag(args, "all-pending") ? "all-pending" : "keys";
    const force = hasFlag(args, "force");
    // quote 绑定清单：key+配置哈希+金额的清单哈希，approve/run 核对同一清单，防报A跑B/清单漂移。
    const manifestHash = hashText(JSON.stringify(lines.map(line => [line.key, line.configHash, line.amount, line.currency])));
    const generatedTotal = this.allNodes(refs).filter(item => item.key && generationTypes[item.node.type ?? ""]
      && !this.isRefInstance(item) && !this.isPending(item)).length;
    const state = await this.updateState(current => {
      current.quotes[quoteToken] = {
        keys: lines.map(line => line.key), hashes: Object.fromEntries(lines.map(line => [line.key, line.configHash])),
        totals, amounts: Object.fromEntries(lines.map(line => [line.key, { amount: line.amount, currency: line.currency }])),
        unknownCount: lines.filter(line => line.unknown).length, invalidCount,
        scope, force, manifestHash,
        approved: false, createdAt: new Date().toISOString(), actor: this.actor,
      };
      return current;
    });
    return {
      items: lines, totals, scope, force, manifestHash,
      pendingCount: lines.length,
      alreadyGeneratedExcluded: scope === "all-pending" && !force ? generatedTotal : 0,
      unknownCount: lines.filter(line => line.unknown).length,
      invalidCount,
      budgets: state.budgets, usage: state.usage,
      quoteToken, approved: false,
      hint: !lines.length
        ? "无真待生成节点（已有产物不重报）；改配置或 estimate --force 才重报已生成"
        : invalidCount
          ? "有节点参数无效（见 items.invalid），改参后重新 estimate；报价两轮：批准后 credit approve <token>，再 node run"
          : "报价两轮：本轮只报价不提交；批准后 credit approve <token>，再 node run --quote-token <token>（清单已绑定 quote）",
    };
  }

  async commandApprove(args: Args) {
    const token = args.positional[0] ?? flag(args, "quote-token");
    return this.updateState(state => {
      const quote = token ? state.quotes[token] : undefined;
      if (!quote) throw new CliError("QUOTE_STALE", "报价不存在或已失效", "未扣费；重新 credit estimate 报价", 3, true);
      quote.approved = true;
      quote.approvedAt = new Date().toISOString();
      quote.approvedBy = this.actor;
      return { quoteToken: token, approved: true, keys: quote.keys, totals: quote.totals, scope: quote.scope ?? "keys", force: !!quote.force, manifestHash: quote.manifestHash ?? null, invalidCount: quote.invalidCount ?? 0 };
    });
  }

  // 视频引用资产解析：cliRefs 声明 + 入边来源（引用实例 cliRef.fromKey / 资产母版直连 /
  // 存量 E01/ref-<名>.<变体> 按名解析母版）。estimate/run/浏览器生成共用同一解析。
  referencedAssetKeys(refs: CanvasRef[], item: NodeRef): string[] {
    const keys = new Set<string>();
    const add = (key: unknown) => { if (typeof key === "string" && parseAssetKey(key)) keys.add(key); };
    for (const decl of Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : []) add(decl?.fromKey);
    const all = this.allNodes(refs);
    for (const edge of this.incomingEdges(item.canvas, item.node.id)) {
      const source = item.canvas.canvas.nodes.find(node => node.id === edge.source);
      if (!source) continue;
      add(source.data?.cliRef?.fromKey);
      add(nodeKey(source));
      const legacy = /^E\d+\/ref-(.+)\.([^.]+)$/.exec(nodeKey(source));
      if (legacy) {
        const candidates = all.map(entry => entry.key)
          .filter(key => new RegExp(`^(cast|scene|prop)/${legacy[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`).test(key));
        add(candidates.find(key => key.endsWith(`.${legacy[2]}`)) ?? candidates[0]);
      }
    }
    return [...keys].sort();
  }

  async validateRunItem(item: NodeRef, args: Args, refs?: CanvasRef[]) {
    const mediaType = generationTypes[item.node.type ?? ""]!;
    const identity = modelIdentity(item.node);
    if (!String(item.node.data?.prompt ?? "").trim()) {
      throw new CliError("PARAM_INVALID", `${item.key} 提示词为空`, "未扣费；补提示词后重新报价", 2, true);
    }
    // 资产硬门禁：规范不合格或设定未确认（或确认后改词）estimate 标 invalid、run 拦截。
    if (parseAssetKey(item.key)) {
      const issues = assetPromptIssues(item.key, String(item.node.data?.prompt ?? ""));
      if (issues.length) {
        throw new CliError("PARAM_INVALID", `${item.key} 资产规范不合格：${issues.join("；")}`,
          `未扣费；asset build --key ${item.key} 程序拼装后 asset confirm 再报价`, 2, true, false, { issues });
      }
      const state = await this.readState();
      const record = state.assets.variants[item.key];
      if (!record?.confirm) {
        throw new CliError("PRECONDITION_FAILED", `${item.key} 设定未确认`,
          `未扣费；外部入口 asset confirm --key ${item.key} 确认提示词/字段后再 estimate/run（画布 agent 不得自确认）`, 3, true);
      }
      if (record.confirm.promptHash !== this.assetConfirmHash(item, record)) {
        throw new CliError("PRECONDITION_FAILED", `${item.key} 确认后提示词/字段已改，确认失效`,
          `未扣费；重新 asset confirm --key ${item.key} 后再 estimate/run`, 3, true);
      }
    }
    if (!identity) throw new CliError("PARAM_INVALID", `${item.key} 未选模型`, "未扣费；node update --model <模型ID> 后重新报价", 2, true);
    // 参考图同脸诚实门禁：图片节点有图片入边但模型只声明 text 模式（供应商不传参考图），
    // 不假装同脸——estimate invalid/run 拦截，明确降级须 --allow-anchor-only（只靠锚点复用）。
    if (mediaType === "image") {
      const imageIncoming = this.incomingEdges(item.canvas, item.node.id).filter(edge => {
        const source = item.canvas.canvas.nodes.find(node => node.id === edge.source);
        return Object.values(source?.data?.outputs ?? {}).some((output: any) => output?.dataType === "IMAGE");
      });
      if (imageIncoming.length && !hasFlag(args, "allow-anchor-only")) {
        const models = await listMediaModels();
        const model = models.find(entry => entry.providerId === identity.providerId && entry.modelId === identity.modelId) as any;
        const modes = Array.isArray(model?.mode) ? model.mode.flatMap((mode: any) => Array.isArray(mode) ? mode : [mode]).map(String) : [];
        const supportsReference = modes.some((mode: string) => /imageReference|multiReference|singleImage|startFrame|endFrame|image/i.test(mode) && mode !== "text");
        if (!supportsReference) {
          throw new CliError("PARAM_INVALID",
            `${item.key} 模型 ${identity.providerId}/${identity.modelId} 未声明参考图模式（mode=${modes.join("/") || "未声明"}），参考图不会被供应商使用，不能假装同脸`,
            "未扣费；换支持参考图的模型，或明确降级 estimate/run 加 --allow-anchor-only（只靠锚点块逐字复用，同脸不保证）", 2, true);
        }
      }
    }
    if (mediaType === "video") {
      // 引用资产合格门禁：存量连线/事后变坏同样拦截，特写代替三视图不许被视频引用生成。
      // --allow-no-ref 只放行零参考，不放行未合格引用。
      const allRefs = refs ?? await this.listCanvasRefs();
      const referenced = this.referencedAssetKeys(allRefs, item);
      if (referenced.length) {
        const state = await this.readState();
        const unqualified = referenced
          .map(key => this.assetStatus(allRefs, state, key))
          .filter(status => !status.qualified);
        if (unqualified.length) {
          throw new CliError("QC_FAILED",
            `${item.key} 引用的资产未合格，禁止视频生成：${unqualified.map(status => `${status.key}（${status.gaps.map(gap => gap.reason).join("；") || "未合格"}）`).join("；")}`,
            "未扣费；先 asset completeness 看缺口，补齐规范/确认/QC pass/选主图后重新 estimate（--allow-no-ref 不放行未合格引用）",
            3, true, false, { unqualified: unqualified.map(status => ({ key: status.key, gaps: status.gaps })) });
        }
      }
      const incoming = this.incomingEdges(item.canvas, item.node.id);
      const imageIncoming = incoming.filter(edge => {
        const source = item.canvas.canvas.nodes.find(node => node.id === edge.source);
        const outputs = source?.data?.outputs ?? {};
        return Object.values(outputs).some((output: any) => output?.dataType === "IMAGE");
      });
      if (!imageIncoming.length && !hasFlag(args, "allow-no-ref")) {
        throw new CliError("NO_REFERENCE", `${item.key} 视频节点零图片参考，生成不会参考资产图`,
          "未扣费；先 ref create 连资产图，或显式 --allow-no-ref 放行（入日志）", 3, true);
      }
      const models = await listMediaModels();
      const model = models.find(entry => entry.providerId === identity.providerId && entry.modelId === identity.modelId) as any;
      if (model?.durationResolutionMap?.length) {
        const durations = [...new Set(model.durationResolutionMap.flatMap((row: any) => row.duration))] as number[];
        const duration = Number(item.node.data?.duration ?? 0);
        if (!durations.includes(duration)) {
          throw new CliError("PARAM_INVALID", `${item.key} 时长 ${duration}s 超出模型能力（可选 ${durations.join("/")}）`,
            "未扣费；改时长后重新报价；model describe 查能力", 2, true);
        }
        const resolutions = [...new Set(model.durationResolutionMap.flatMap((row: any) => row.resolution))] as string[];
        const resolution = String(item.node.data?.resolution ?? "");
        if (!resolutions.includes(resolution)) {
          throw new CliError("PARAM_INVALID", `${item.key} 分辨率 ${resolution} 不在模型选项（${resolutions.join("/")}）`,
            "未扣费；改分辨率后重新报价", 2, true);
        }
      }
    }
  }

  async commandRun(args: Args) {
    const token = flag(args, "quote-token");
    const state = await this.readState();
    const quote = token ? state.quotes[token] : undefined;
    if (!quote) throw new CliError("QUOTE_STALE", "run 必须带有效 quote-token", "未扣费；先 credit estimate 报价、credit approve 批准", 3, true);
    const dryRun = hasFlag(args, "dry-run");
    const scopeSelectors = this.assertExplicitScope(args, "node run");
    if (flag(args, "all-pending") === "false" && !scopeSelectors.length) {
      throw new CliError("PARAM_INVALID", `node run --all-pending=false 无 --key 范围不明（quote 范围=${quote.scope ?? "keys"}，不按全量/清单猜）`,
        "未扣费；按 key 用 --key <key>，全量用 --all-pending，不带范围开关按 quote 绑定清单", 2, true);
    }
    if (!quote.approved && !dryRun) throw new CliError("QUOTE_STALE", "报价尚未批准（报价两轮关口）", "未扣费；先 credit approve <token>", 3, true);
    const refs = await this.listCanvasRefs();
    // run --all-pending 清单确认：当前真待生成清单必须与 quote 绑定清单完全一致，
    // 多了/少了都停下重新报价，杜绝照旧报价全量重生成重扣。
    if (hasFlag(args, "all-pending")) {
      if (quote.scope !== "all-pending") {
        throw new CliError("QUOTE_STALE", "run --all-pending 须配 estimate --all-pending 的 quote", "未扣费；重新 credit estimate --all-pending 报价", 3, true);
      }
      const currentKeys = this.pendingItems(refs, parseArgs(["--all-pending", ...(quote.force ? ["--force"] : [])])).map(item => item.key).sort();
      const quotedKeys = [...quote.keys].sort();
      if (JSON.stringify(currentKeys) !== JSON.stringify(quotedKeys)) {
        const added = currentKeys.filter(key => !quotedKeys.includes(key));
        const removed = quotedKeys.filter(key => !currentKeys.includes(key));
        throw new CliError("QUOTE_STALE", `待生成清单已变（新增 ${added.join("、") || "无"}；已不在待生成 ${removed.join("、") || "无"}）`,
          "未扣费；重新 credit estimate --all-pending 看新清单再批准", 3, true, false, { added, removed });
      }
    }
    const validationErrors: string[] = [];
    const selectors = keySelectors(args);
    const items = selectors.length
      ? this.selectNodes(refs, selectors, { generationOnly: true, includeRefs: hasFlag(args, "refs") })
      : quote.keys.length ? this.selectNodes(refs, quote.keys, { generationOnly: true, includeRefs: true }) : [];
    for (const item of items) {
      if (!quote.keys.includes(item.key)) {
        throw new CliError("QUOTE_STALE", `${item.key} 不在报价范围内（报A跑B拦截）`, "未扣费；重新 estimate 报价", 3, true);
      }
      if (quote.hashes[item.key] !== configHash(item)) {
        throw new CliError("QUOTE_STALE", `${item.key} 配置已变，报价失效`, "未扣费；重新 estimate+approve", 3, true);
      }
      if (dryRun) {
        // dry-run 预检收集问题不拦截，让 AI 一次看全会卡在哪。
        try { await this.validateRunItem(item, args, refs); }
        catch (error) { validationErrors.push(error instanceof Error ? error.message : String(error)); }
      } else {
        await this.validateRunItem(item, args, refs);
      }
    }
    if (!dryRun && (quote as any).invalidCount > 0) {
      throw new CliError("PARAM_INVALID", `报价含 ${(quote as any).invalidCount} 项参数无效节点`, "未扣费；看 estimate 的 items.invalid 改参后重新报价", 2, true);
    }
    if (!dryRun && (quote as any).unknownCount > 0 && !hasFlag(args, "allow-unknown-price")) {
      throw new CliError("QUOTE_STALE", `报价含 ${(quote as any).unknownCount} 项无法估价, 预算无法核对`,
        "未扣费; 先给模型补单价, 或外部入口显式 --allow-unknown-price 放行(入日志)", 3, true);
    }
    if (this.actor === "canvas-agent" && hasFlag(args, "allow-unknown-price")) {
      throw new CliError("PERMISSION_DENIED", "画布 agent 无权放行未知价格", "未扣费; 等外部入口放行", 3, false);
    }
    // 与 pending 同口径：有产物（存量无 hash 也算）且配置未变不重提交，除非 quote 是 --force 清单。
    const runnable = items.filter(item => this.isPending(item, !!quote.force));
    const skipped = items.filter(item => !runnable.includes(item)).map(item => item.key);
    // 预算/记账只算真正提交的节点（跳过的 running/已成功不重复计）。
    const currencyForItem = (item: NodeRef, fallback: string) => {
      const identity = modelIdentity(item.node);
      return identity ? currencyOf(identity.providerId, identity.modelId) : fallback;
    };
    const runnableTotals: Record<string, number> = {};
    for (const item of runnable) {
      const entry = (quote as any).amounts?.[item.key];
      if (entry && typeof entry.amount === "number") {
        const currency = currencyForItem(item, entry.currency);
        runnableTotals[currency] = (runnableTotals[currency] ?? 0) + entry.amount;
      }
    }
    const effectiveTotals: Record<string, number> = Object.keys(runnableTotals).length || !runnable.length ? runnableTotals : quote.totals;
    for (const [currency, amount] of Object.entries(effectiveTotals as Record<string, number>)) {
      const cap = state.budgets[currency];
      if (cap !== undefined && (state.usage[currency] ?? 0) + amount > cap) {
        throw new CliError("BUDGET_EXCEEDED", `${currency} 预算超限：已用 ${state.usage[currency] ?? 0} + 本次 ${amount} > 上限 ${cap}`,
          "未扣费；调高上限需 song 批准（canvas settings --budget-credits），或缩小范围重新报价", 4, false);
      }
    }
    // 派单预算绑 CLI 路径：三币种都计（credits/rhCoins/localSeconds），任一超派单剩余即拦截。
    // 派单带预算时未设上限的币种按 0 上限（未授权该币种消费）：只给 --budget 的派单
    // 跑 RH/本地模型会被拦，须派单时显式给 --budget-rh/--budget-local，不静默放行。
    const dispatch = this.dispatchId ? state.dispatches?.[this.dispatchId] : undefined;
    if (dispatch?.budget) {
      for (const currency of Object.keys(dispatchBudgetCaps) as CliCurrency[]) {
        const cap = dispatch.budget[dispatchBudgetCaps[currency]] ?? 0;
        const used = dispatch.usedByCurrency?.[currency] ?? (currency === "credits" ? dispatch.usedCredits ?? 0 : 0);
        const amount = effectiveTotals[currency] ?? 0;
        if (used + amount > cap) {
          throw new CliError("BUDGET_EXCEEDED", `派单预算超限（${currency}）：已用 ${used} + 本次 ${amount} > 上限 ${cap}`,
            "未扣费；缩小范围重新报价，或等 song 调高派单预算（agent 无权自涨；RH 用 --budget-rh、本地用 --budget-local）", 4, false);
        }
      }
    }
    if (dispatch?.budget?.maxCalls !== undefined && (dispatch.usedCalls ?? 0) + runnable.length > dispatch.budget.maxCalls) {
      throw new CliError("BUDGET_EXCEEDED", `派单生成调用超限：已用 ${dispatch.usedCalls ?? 0} + 本次 ${runnable.length} > 上限 ${dispatch.budget.maxCalls}`,
        "未扣费；缩小范围重新报价", 4, false);
    }
    if (dryRun) {
      return {
        dryRun: true, approved: !!quote.approved, manifestHash: quote.manifestHash ?? null,
        wouldSubmit: runnable.map(item => item.key), skipped,
        totals: effectiveTotals, validationErrors,
        invalidCount: quote.invalidCount ?? 0, unknownCount: quote.unknownCount ?? 0,
        hint: validationErrors.length || quote.invalidCount
          ? "dry-run 未提交未扣费；先修 validationErrors/invalid 再真跑"
          : "dry-run 未消费 quote、未提交、未扣费；批准后去掉 --dry-run 真跑",
      };
    }
    // quote 原子消费：并发同 token 只有一个能进入提交。
    const consumed = await this.updateState(current => {
      const currentQuote = current.quotes[token!];
      if (!currentQuote || currentQuote.consumedAt) return false;
      currentQuote.consumedAt = new Date().toISOString();
      return true;
    });
    if (!consumed) {
      throw new CliError("QUOTE_STALE", "报价已被消费（防重复提交）", "未重复扣费；用 node result 续查已提交任务", 3, false);
    }
    const headless = await createHeadlessCanvasContext(this.cwd, {});
    const submitted: any[] = [];
    let submitError: unknown = null;
    try {
      for (const item of runnable) {
        const mediaType = generationTypes[item.node.type ?? ""]!;
        const toolName = mediaType === "image" ? "node:generateImage" : mediaType === "video" ? "node:generateVideo" : "node:generateAudio";
        const result = await headless.context.call({
          name: "nodeTools",
          args: { canvasId: item.canvas.id, nodeId: item.node.id, name: toolName, args: {} },
        }) as any;
        submitted.push({ key: item.key, canvas: item.canvas.name, status: result?.status ?? "generating" });
        item.node.data = { ...item.node.data, cliConfigHash: configHash(item) };
      }
    } catch (error) {
      submitError = error;
    } finally {
      headless.dispose();
    }
    const changed = new Set(runnable.map(item => item.canvas));
    const freshRefs = await this.listCanvasRefs();
    const toWrite: CanvasRef[] = [];
    for (const ref of changed) {
      const fresh = freshRefs.find(entry => entry.id === ref.id);
      if (!fresh) continue;
      for (const item of runnable.filter(entry => entry.canvas.id === ref.id)) {
        const node = fresh.canvas.nodes.find(entry => entry.id === item.node.id);
        if (node) node.data = { ...node.data, cliConfigHash: item.node.data.cliConfigHash };
      }
      toWrite.push(fresh);
    }
    if (toWrite.length) await this.writeCanvases(toWrite);
    const submittedTotals: Record<string, number> = {};
    for (const entry of submitted) {
      const priced = (quote as any).amounts?.[entry.key];
      const item = runnable.find(candidate => candidate.key === entry.key);
      if (priced && typeof priced.amount === "number" && item) {
        const currency = currencyForItem(item, priced.currency);
        submittedTotals[currency] = (submittedTotals[currency] ?? 0) + priced.amount;
      }
    }
    const chargedTotals = Object.keys(submittedTotals).length || !submitted.length ? submittedTotals : effectiveTotals;
    await this.updateState(current => {
      for (const [currency, amount] of Object.entries(chargedTotals)) {
        current.usage[currency] = (current.usage[currency] ?? 0) + amount;
      }
      if (this.dispatchId && current.dispatches?.[this.dispatchId]) {
        const record = current.dispatches[this.dispatchId];
        record.usedByCurrency = { credits: record.usedCredits ?? 0, rhCoins: 0, localSeconds: 0, ...(record.usedByCurrency ?? {}) };
        for (const [currency, amount] of Object.entries(chargedTotals)) {
          record.usedByCurrency[currency] = (record.usedByCurrency[currency] ?? 0) + amount;
        }
        record.usedCredits = record.usedByCurrency.credits ?? 0;
        record.usedCalls = (record.usedCalls ?? 0) + submitted.length;
      }
      current.runs.push({
        at: new Date().toISOString(), actor: this.actor, dispatchId: this.dispatchId ?? null,
        keys: submitted.map(entry => entry.key), skipped, totals: chargedTotals, quoteToken: token,
        ...(submitError ? { submitError: submitError instanceof Error ? submitError.message : String(submitError) } : {}),
      });
      delete current.quotes[token!];
    });
    if (submitError) {
      const message = submitError instanceof Error ? submitError.message : String(submitError);
      if (submitted.length) {
        throw new CliError("SUBMISSION_UNKNOWN", `已提交 ${submitted.length} 个后出错：${message}`,
          "已提交部分可能已扣费；只用 node result 续查，绝不重提", 6, false, true, { submitted });
      }
      throw new CliError("SUBMIT_REJECTED", `提交被拒绝：${message}`, "未扣费；改参后重新 estimate+approve", 5, true, false);
    }
    const waitSeconds = Number(flag(args, "wait") ?? 0) || 0;
    if (waitSeconds > 0) {
      const result = await this.commandResult(parseArgs(["--key", items.map(item => item.key).join(","), "--wait", String(waitSeconds)]));
      return { submitted, totals: chargedTotals, result };
    }
    return { submitted, skipped, totals: chargedTotals, hint: "用 node result --key <key> 续查，只查不重提" };
  }

  async commandResult(args: Args) {
    const refs = await this.listCanvasRefs();
    let items: NodeRef[];
    if (hasFlag(args, "all-running")) {
      items = this.allNodes(refs).filter(item => item.key && nodeStatus(item.node) === "running");
    } else {
      items = this.selectNodes(refs, keySelectors(args), { generationOnly: true, includeRefs: hasFlag(args, "refs") });
    }
    const waitSeconds = Math.min(Number(flag(args, "wait") ?? 0) || 0, 900);
    const deadline = Date.now() + waitSeconds * 1000;
    const headless = await createHeadlessCanvasContext(this.cwd, {});
    try {
      for (;;) {
        const results: any[] = [];
        let running = 0;
        for (const item of items) {
          const status = await headless.context.call({
            name: "nodeTools",
            args: { canvasId: item.canvas.id, nodeId: item.node.id, name: "node:getGenerationStatus", args: {} },
          }) as any;
          if (["running", "generating", "unknown", "submitting"].includes(String(status?.status))) running++;
          results.push({ key: item.key, canvas: item.canvas.name, ...status });
        }
        if (!running || Date.now() >= deadline) {
          const unknown = results.filter(entry => ["unknown", "submitting"].includes(String(entry.status)) || ["unknown", "submitting"].includes(String(entry.task?.state)));
          if (unknown.length && Date.now() >= deadline) {
            throw new CliError("SUBMISSION_UNKNOWN", `${unknown.map(entry => entry.key).join("、")} 提交结果不明`,
              "可能已扣费；只用 node result 续查，绝不重提", 6, false, true, { results });
          }
          const outDir = flag(args, "out")?.replace(/\/$/, "");
          const downloaded = outDir && !running ? await this.downloadOutputs(items, outDir) : undefined;
          return { results, running, ...(downloaded ? { out: outDir, files: downloaded } : {}), hint: running ? "仍在生成，稍后 node result 续查，绝不重提" : "全部终态" };
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 5000));
      }
    } finally {
      headless.dispose();
    }
  }

  async commandReset(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args), { generationOnly: true, includeRefs: hasFlag(args, "refs") });
    const headless = await createHeadlessCanvasContext(this.cwd, {});
    try {
      const results: any[] = [];
      for (const item of items) {
        const result = await headless.context.call({
          name: "nodeTools",
          args: { canvasId: item.canvas.id, nodeId: item.node.id, name: "node:cancelGeneration", args: {} },
        });
        results.push({ key: item.key, result });
      }
      return { reset: results, hint: "已释放；重新生成须重新 estimate+approve" };
    } finally {
      headless.dispose();
    }
  }

  async commandNodeToolList(args: Args) {
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, keySelectors(args));
    const headless = await createHeadlessCanvasContext(this.cwd, {});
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

  async commandNodeToolRun(args: Args) {
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, keySelectors(args));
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
    const headless = await createHeadlessCanvasContext(this.cwd, {});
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

  async commandNodeSearch(args: Args) {
    const keyword = args.positional.join(" ").trim().toLowerCase();
    if (!keyword) throw new CliError("PARAM_INVALID", "node search 须关键词", "未扣费；例 node search 敖月", 2, true);
    const refs = await this.listCanvasRefs();
    const limit = Math.min(Math.max(Number(flag(args, "limit") ?? 50) || 50, 1), 500);
    const hits = this.allNodes(refs).filter(item => {
      const haystack = `${item.key} ${nodeLabel(item.node)} ${item.node.type ?? ""} ${String(item.node.data?.prompt ?? "")}`.toLowerCase();
      return haystack.includes(keyword);
    });
    return { keyword, total: hits.length, nodes: hits.slice(0, limit).map(item => this.nodeSummary(item)) };
  }

  // 产物复制到工作区 out 目录：不覆盖，同名不同内容自动加序号（即梦 out/ 不覆盖规则的简化版）。
  async downloadOutputs(items: NodeRef[], outDir: string) {
    const files: any[] = [];
    for (const item of items) {
      const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
      for (const [handle, output] of Object.entries(outputs) as [string, any][]) {
        const url = output?.value?.url;
        if (typeof url !== "string" || !url || /^https?:\/\//.test(url)) {
          files.push({ key: item.key, handle, skipped: url ? "远程地址不下载" : "无产物" });
          continue;
        }
        const { path: sourcePath } = await resolveWorkspacePath(this.cwd, url).catch(() => ({ path: "" }));
        const info = sourcePath ? await stat(sourcePath).catch(() => null) : null;
        if (!info?.isFile()) {
          files.push({ key: item.key, handle, source: url, skipped: "源文件不存在" });
          continue;
        }
        const safeKey = (item.key || item.node.id).replace(/[\\/:*?"<>|]/g, "_");
        const ext = url.includes(".") ? url.slice(url.lastIndexOf(".")) : "";
        let target = `${outDir}/${safeKey}${ext}`;
        for (let index = 1; ; index++) {
          const { path: targetPath } = await resolveWorkspacePath(this.cwd, target, true);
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

  async commandNodeDownload(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args), { includeRefs: hasFlag(args, "refs") });
    const outDir = (flag(args, "out") ?? "out").replace(/\/$/, "");
    return { out: outDir, files: await this.downloadOutputs(items, outDir) };
  }

  async commandEdgeCreate(args: Args, remove: boolean) {
    const fromKey = flag(args, "from");
    const toKey = flag(args, "to");
    if (!fromKey || !toKey) throw new CliError("PARAM_INVALID", `edge ${remove ? "delete" : "create"} 须 --from 与 --to`, "未扣费；例 edge create --from cast/敖月.常态 --to E01/S03", 2, true);
    const refs = await this.listCanvasRefs();
    const [source] = this.selectNodes(refs, [fromKey], { includeRefs: true });
    const [target] = this.selectNodes(refs, [toKey], { includeRefs: true });
    if (!remove && source!.node.id === target!.node.id && source!.canvas.id === target!.canvas.id) {
      throw new CliError("PARAM_INVALID", `连线不能自环：${fromKey} → ${toKey}`, "未扣费；--from 与 --to 须为不同节点", 2, true);
    }
    if (source!.canvas.id !== target!.canvas.id) {
      throw new CliError("PARAM_INVALID", `跨画布不能直连（${source!.canvas.name} → ${target!.canvas.name}）`,
        "未扣费；跨画布用 ref create 建引用节点+连线", 2, true);
    }
    if (!remove && parseAssetKey(fromKey) && generationTypes[target!.node.type ?? ""] === "video") {
      const status = this.assetStatus(refs, await this.readState(), fromKey);
      if (!status.qualified) {
        throw new CliError("QC_FAILED", `${fromKey} 未合格不能连到视频：${status.gaps.map(gap => gap.reason).join("；")}`,
          "未扣费、未连线；补齐确认/QC pass/选主图（asset completeness 看缺口）后再连", 3, true, false, { gaps: status.gaps });
      }
    }
    const canvas = source!.canvas;
    const existing = canvas.canvas.edges.filter(edge => edge.source === source!.node.id && edge.target === target!.node.id);
    if (remove) {
      if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
        return { dryRun: true, from: fromKey, to: toKey, canvas: canvas.name, edges: existing.length, hint: "确认后加 --yes 真删连线" };
      }
      canvas.canvas.edges = canvas.canvas.edges.filter(edge => !(edge.source === source!.node.id && edge.target === target!.node.id));
      await this.writeCanvases([canvas]);
      return { from: fromKey, to: toKey, canvas: canvas.name, removed: existing.length };
    }
    if (existing.length) return { from: fromKey, to: toKey, canvas: canvas.name, created: false, edges: existing.length };
    if (hasFlag(args, "dry-run")) return { dryRun: true, from: fromKey, to: toKey, canvas: canvas.name, created: false };
    const sourceType = source!.node.type ?? "";
    canvas.canvas.edges.push({
      id: randomUUID(), source: source!.node.id, target: target!.node.id,
      sourceHandle: sourceType.includes("video") ? "video" : sourceType.includes("audio") ? "audio" : sourceType.includes("text") ? "text" : "image",
      targetHandle: "in",
    });
    await this.writeCanvases([canvas]);
    return { from: fromKey, to: toKey, canvas: canvas.name, created: true };
  }

  async commandResourceUpload(args: Args) {
    // 客户端已把本地文件传到工作区（--path），这里验存在/大小/哈希并登记返回可用路径。
    const path = flag(args, "path") ?? flag(args, "target");
    if (!path) throw new CliError("PARAM_INVALID", "resource upload 须 --file <本地文件>（客户端上传）或 --path <工作区相对路径>", "未扣费", 2, true);
    const { path: absolute } = await resolveWorkspacePath(this.cwd, path);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `工作区文件不存在：${path}`, "未扣费；外部用 resource upload --file <本地文件> 上传", 2, true);
    const content = await readFile(absolute);
    return {
      path, size: info.size, sha256: createHash("sha256").update(content).digest("hex").slice(0, 16),
      hint: `建图节点：node create --type imageNode --key <key> --asset ${path}，再 ref create/edge create 连镜头`,
    };
  }

  async commandAssetList(args: Args) {
    const root = await getAssetsDirectory();
    const query = (flag(args, "query") ?? "").toLowerCase();
    const limit = Math.min(Math.max(Number(flag(args, "limit") ?? 50) || 50, 1), 200);
    const items: { path: string; type: string; size?: number }[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 6 || items.length >= limit) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (items.length >= limit) return;
        const full = join(dir, entry.name);
        const rel = relative(root, full).split(sep).join("/");
        if (entry.isDirectory()) {
          if (!query || rel.toLowerCase().includes(query)) items.push({ path: rel, type: "directory" });
          await walk(full, depth + 1);
        } else if (entry.isFile() && (!query || rel.toLowerCase().includes(query))) {
          const info = await stat(full).catch(() => null);
          items.push({ path: rel, type: "file", size: info?.size });
        }
      }
    };
    await walk(root, 0);
    return { root: "assets", query: query || null, items, truncated: items.length >= limit };
  }

  async commandAssetImport(args: Args) {
    const variantKey = flag(args, "key");
    if (variantKey) {
      // 手动上传通道：工作区图片登记为变体当前图/候选（不自动 QC/主图/入库）。
      if (!parseAssetKey(variantKey)) throw new CliError("PARAM_INVALID", `asset import --key 须变体 key：${variantKey}`, "未扣费；例 cast/敖月.常态", 2, true);
      const imagePath = flag(args, "path") ?? flag(args, "target");
      if (!imagePath) throw new CliError("PARAM_INVALID", "asset import --key 须 --path <工作区图片路径>", "未扣费；先 resource upload --file <本地图>", 2, true);
      const { path: absolute } = await resolveWorkspacePath(this.cwd, imagePath);
      const info = await stat(absolute).catch(() => null);
      if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `工作区图片不存在：${imagePath}`, "未扣费；先 resource upload 上传", 2, true);
      const refs = await this.listCanvasRefs();
      const [item] = this.selectNodes(refs, [variantKey]);
      item!.node.data = {
        ...item!.node.data,
        outputs: { image: { dataType: "IMAGE", value: { url: imagePath, mimeType: `image/${imagePath.split(".").pop()?.replace("jpg", "jpeg") ?? "png"}` } } },
      };
      await this.writeCanvases([item!.canvas]);
      return { key: variantKey, image: imagePath, candidates: await this.candidateList(item!), hint: `qc verdict --key ${variantKey} 看图判定后 asset main 选主图` };
    }
    const sourcePath = flag(args, "path");
    if (!sourcePath) throw new CliError("PARAM_INVALID", "library import 须 --path <素材库相对路径>", "未扣费；先 library list --query <词>", 2, true);
    const resolved = await resolveAssetPath(sourcePath);
    const info = await stat(resolved.path).catch(() => null);
    if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `素材不存在：${sourcePath}`, "未扣费；先 library list 查准确路径", 2, true);
    const target = flag(args, "target") ?? `assets/imported/${basename(sourcePath)}`;
    const { path: targetPath } = await resolveWorkspacePath(this.cwd, target, true);
    await mkdir(dirname(targetPath), { recursive: true });
    await copyFile(resolved.path, targetPath);
    return { source: sourcePath, workspacePath: target, size: info.size };
  }

  async commandAssetRead(args: Args) {
    const path = flag(args, "path");
    if (!path) throw new CliError("PARAM_INVALID", "asset read 须 --path", "未扣费；先 library list", 2, true);
    const file = await readAssetFile(path);
    const text = /\.(md|txt|json|ya?ml|csv)$/i.test(path) ? Buffer.from(file.content).toString("utf8").slice(0, 20000) : null;
    return { path: file.path, revision: file.revision, size: file.content.byteLength, text };
  }

  async assetSourceContent(args: Args): Promise<Uint8Array> {
    const source = flag(args, "source");
    const content = flag(args, "content");
    if (source) {
      const { path } = await resolveWorkspacePath(this.cwd, source);
      return readFile(path) as Promise<Uint8Array>;
    }
    if (content !== undefined) return Buffer.from(content, "utf8");
    throw new CliError("PARAM_INVALID", "须 --source <工作区相对文件> 或 --content <文本>", "未扣费", 2, true);
  }

  async commandAssetCreate(args: Args) {
    const path = flag(args, "path");
    if (!path) throw new CliError("PARAM_INVALID", "asset create 须 --path", "未扣费", 2, true);
    return writeAssetFile(path, await this.assetSourceContent(args));
  }

  async commandAssetUpdate(args: Args) {
    const path = flag(args, "path");
    const revision = flag(args, "revision");
    if (!path || !revision) throw new CliError("PARAM_INVALID", "library update 须 --path 与 --revision（先 library read）", "未扣费", 2, true);
    return writeAssetFile(path, await this.assetSourceContent(args), revision);
  }

  async commandAssetMkdir(args: Args) {
    const path = flag(args, "path");
    if (!path) throw new CliError("PARAM_INVALID", "asset mkdir 须 --path", "未扣费", 2, true);
    await createAssetDirectory(path);
    return { path, created: true };
  }

  async commandAssetMove(args: Args) {
    const path = flag(args, "path");
    const target = flag(args, "target");
    if (!path || !target) throw new CliError("PARAM_INVALID", "asset move 须 --path 与 --target", "未扣费", 2, true);
    await moveAsset(path, target);
    return { path, target };
  }

  async commandAssetDelete(args: Args) {
    const path = flag(args, "path");
    if (!path) throw new CliError("PARAM_INVALID", "asset delete 须 --path", "未扣费", 2, true);
    if (!hasFlag(args, "yes")) return { dryRun: true, path, hint: "确认删除加 --yes（不可恢复）" };
    await removeAsset(path);
    return { path, deleted: true };
  }

  // ---- 二期实体资产命令族 ----
  assetConfirmHash(item: NodeRef, record: any) {
    return hashText(stableStringify({
      prompt: String(item.node.data?.prompt ?? ""),
      basic: record?.fields?.basic ?? "", voice: record?.fields?.voice ?? "",
    }));
  }

  // 变体状态与缺口：合格 = 有图+规范过+确认+QC pass（绑主图路径）+主图及理由。
  assetStatus(refs: CanvasRef[], state: CliState, key: string) {
    const parts = parseAssetKey(key)!;
    const item = this.allNodes(refs).find(entry => entry.key === key && !this.isRefInstance(entry));
    const record = state.assets.variants[key] ?? {};
    const prompt = String(item?.node.data?.prompt ?? "");
    const issues = item ? assetPromptIssues(key, prompt) : [];
    const outputUrl = (Object.values(item?.node.data?.outputs ?? {})[0] as any)?.value?.url ?? null;
    const hasImage = typeof outputUrl === "string" && !!outputUrl;
    const confirmed = !!item && !!record.confirm && record.confirm.promptHash === this.assetConfirmHash(item, record);
    const confirmStale = !!record.confirm && !confirmed;
    const qc = record.qc ?? null;
    const main = record.main ?? null;
    const mainCurrent = !!main?.path && main.path === outputUrl && !!main.reason;
    const qcPass = qc?.verdict === "pass" && !!main?.path && qc.path === main.path;
    const gaps: { reason: string; next: string[] }[] = [];
    if (!item) gaps.push({ reason: "预期变体未建节点", next: ["asset", "build", "--key", key, "--style", "<画风摘要>", "--anchor", `${assetAnchorLabels[parts.type]![0]}=<内容>`] });
    // 缺口全列：规范不合格不隐藏未确认，未确认不隐藏未生成/QC，一次看全待办。
    if (item && issues.length) gaps.push({ reason: `规范不合格：${issues.join("；")}`, next: ["asset", "build", "--key", key, "--style", "<画风摘要>", "--anchor", "..."] });
    if (item && !confirmed) gaps.push({ reason: confirmStale ? "确认后改词，确认失效" : "设定未确认", next: ["asset", "confirm", "--key", key] });
    if (item && !hasImage) gaps.push({ reason: "未生成图片", next: ["credit", "estimate", "--key", key] });
    if (item && hasImage && !mainCurrent) {
      gaps.push({ reason: main?.path && main.path !== outputUrl ? "换图后主图已过期，未重选" : "未选主图（或无理由）", next: ["asset", "main", "--key", key, "--candidate", "1", "--reason", "<理由>"] });
    }
    if (item && hasImage && qc?.verdict === "fail") gaps.push({ reason: `QC fail：${qc.reason ?? ""}（待完善，禁止连视频/入库母版）`, next: ["credit", "estimate", "--key", key, "--force"] });
    else if (item && hasImage && !qcPass) gaps.push({ reason: qc?.verdict === "pass" ? "QC pass 未绑当前主图" : "未 QC（待完善，禁止连视频/入库母版）", next: ["qc", "verdict", "--key", key, "--pass", "--reason", "<看图理由>"] });
    const qualified = !!item && hasImage && !issues.length && confirmed && mainCurrent && qcPass;
    // 音色缺口单列：qualified 是形象合格（连视频/入库门禁），音色是生产完整度，
    // 缺音色不推翻形象合格，但 completeness 必须报缺口（voice assign 登记）。
    const voice = parts.type === "cast" ? this.voiceOf(state, key) : null;
    return {
      key, entityKey: parts.entityKey, type: parts.type, entity: parts.entity, variant: parts.variant,
      exists: !!item, canvas: item?.canvas.name ?? null, label: item ? nodeLabel(item.node) : null,
      hasImage, image: outputUrl, promptIssues: issues, confirmed, confirmStale,
      fields: record.fields ?? null, derivedFrom: record.derivedFrom ?? null,
      main, qc, ingest: record.ingest ?? null, ingestError: record.ingestError ?? null,
      voice, voiceMissing: parts.type === "cast" && !voice,
      qualified, gaps, next: gaps[0]?.next ?? ["asset", "completeness", "--key", parts.entityKey],
    };
  }

  // 预期全集：登记预期 ∪ 已有变体节点 ∪ 被引用 fromKey（引用指向的资产自动纳入预期）。
  expectedAssetKeys(refs: CanvasRef[], state: CliState) {
    const keys = new Set<string>(state.assets.expected.filter(key => parseAssetKey(key)));
    for (const item of this.allNodes(refs)) {
      if (parseAssetKey(item.key) && !this.isRefInstance(item)) keys.add(item.key);
      const fromKey = item.node.data?.cliRef?.fromKey;
      if (typeof fromKey === "string" && parseAssetKey(fromKey)) keys.add(fromKey);
      for (const decl of Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : []) {
        if (typeof decl?.fromKey === "string" && parseAssetKey(decl.fromKey)) keys.add(decl.fromKey);
      }
    }
    return [...keys].sort();
  }

  async commandAssetExpect(args: Args) {
    const keys = keySelectors(args);
    if (!keys.length) throw new CliError("PARAM_INVALID", "asset expect 须 --key cast/<实体>.<变体>", "未扣费；例 asset expect --key cast/敖月.冻僵", 2, true);
    for (const key of keys) {
      if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `预期 key 须 cast/scene/prop/<实体>.<变体>：${key}`, "未扣费；例 cast/敖月.冻僵、scene/雪坳.夜晚、prop/玄铁令牌.常态", 2, true);
    }
    const remove = hasFlag(args, "remove");
    const expected = await this.updateState(state => {
      const set = new Set(state.assets.expected);
      for (const key of keys) remove ? set.delete(key) : set.add(key);
      state.assets.expected = [...set].sort();
      return state.assets.expected;
    });
    return { expected, changed: keys, removed: remove, hint: "asset completeness 看三栏缺口" };
  }

  // 实体对账（只读）：cliState 与画布扫描核对，孤儿/断引用/入库未合格明示，绝不自动删除或修复。
  async commandAssetReconcile(args: Args) {
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const all = this.allNodes(refs);
    const assetNodes = all.filter(item => parseAssetKey(item.key) && !this.isRefInstance(item));
    const nodeKeys = new Set(assetNodes.map(item => item.key));
    const expected = this.expectedAssetKeys(refs, state);
    const recordKeys = Object.keys(state.assets.variants).filter(key => parseAssetKey(key));
    const byKey = new Map<string, NodeRef[]>();
    for (const item of all.filter(entry => entry.key)) {
      byKey.set(item.key, [...(byKey.get(item.key) ?? []), item]);
    }
    const duplicateKeys = [...byKey.entries()].filter(([, items]) => items.length > 1)
      .map(([key, items]) => ({ key, nodes: items.map(item => ({ canvas: item.canvas.name, id: item.node.id })) }));
    const declarations = this.refDeclarations(refs);
    const brokenFrom = declarations.filter(decl => parseAssetKey(decl.from) && !nodeKeys.has(decl.from));
    const brokenRefKey = declarations.filter(decl => !byKey.has(decl.refKey));
    const staleInstances = all.filter(item => item.node.data?.cliRef)
      .map(item => {
        const source = all.find(entry => entry.key === item.node.data.cliRef.fromKey);
        const version = hashText(JSON.stringify(source?.node.data?.outputs ?? {}));
        return { key: item.key, from: item.node.data.cliRef.fromKey, stale: !!item.node.data.cliRef.stale || version !== item.node.data.cliRef.mainVersion, sourceExists: !!source };
      }).filter(entry => entry.stale || !entry.sourceExists);
    const statuses = expected.map(key => this.assetStatus(refs, state, key));
    const ingestedUnqualified = statuses.filter(status => status.ingest?.path && !status.qualified)
      .map(status => ({ key: status.key, ingestPath: status.ingest.path, gaps: status.gaps.map(gap => gap.reason) }));
    const qualifiedNotIngested = statuses.filter(status => status.qualified && !status.ingest?.path)
      .map(status => status.key);
    const full = hasFlag(args, "full");
    const cap = <T,>(list: T[]) => full ? list : list.slice(0, 50);
    const report = {
      summary: {
        canvases: refs.length, assetNodes: assetNodes.length, expected: expected.length,
        variantRecords: recordKeys.length,
        orphanRecords: recordKeys.filter(key => !nodeKeys.has(key)).length,
        expectedMissingNodes: expected.filter(key => !nodeKeys.has(key)).length,
        nodesWithoutRecord: assetNodes.filter(item => !state.assets.variants[item.key]).length,
        duplicateKeys: duplicateKeys.length,
        refDeclarations: declarations.length,
        brokenFrom: brokenFrom.length, brokenRefKey: brokenRefKey.length,
        staleInstances: staleInstances.length,
        ingestedUnqualified: ingestedUnqualified.length,
        qualifiedNotIngested: qualifiedNotIngested.length,
        qualified: statuses.filter(status => status.qualified).length,
      },
      orphanRecords: cap(recordKeys.filter(key => !nodeKeys.has(key))),
      expectedMissingNodes: cap(expected.filter(key => !nodeKeys.has(key))),
      nodesWithoutRecord: cap(assetNodes.filter(item => !state.assets.variants[item.key]).map(item => item.key)),
      duplicateKeys: cap(duplicateKeys),
      brokenFrom: cap(brokenFrom), brokenRefKey: cap(brokenRefKey),
      staleInstances: cap(staleInstances),
      ingestedUnqualified: cap(ingestedUnqualified),
      qualifiedNotIngested: cap(qualifiedNotIngested),
      confirmStale: cap(statuses.filter(status => status.confirmStale).map(status => status.key)),
      truncated: !full && [recordKeys, expected, duplicateKeys, declarations, staleInstances, ingestedUnqualified].some(list => list.length > 50),
      hint: "只读对账，未自动删除/修复任何记录；孤儿记录确认无用后由 song 决定清理，断引用用 ref create/edge sync 修，入库未合格先补齐合格门禁",
    };
    return report;
  }

  async commandAssetCompleteness(args: Args) {
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const type = flag(args, "type");
    const wanted = keySelectors(args)[0];
    let keys = this.expectedAssetKeys(refs, state);
    if (type) keys = keys.filter(key => parseAssetKey(key)!.type === type);
    if (wanted) {
      const entity = parseEntityKey(wanted);
      keys = keys.filter(key => entity ? parseAssetKey(key)!.entityKey === wanted : key === wanted);
    }
    const variants = keys.map(key => this.assetStatus(refs, state, key));
    const entities = new Map<string, any>();
    for (const variant of variants) {
      const entry = entities.get(variant.entityKey) ?? {
        entityKey: variant.entityKey, type: variant.type, entity: variant.entity,
        expected: 0, existing: 0, qualified: 0, variants: [],
      };
      entry.expected++; if (variant.exists) entry.existing++; if (variant.qualified) entry.qualified++;
      entry.variants.push(variant);
      entities.set(variant.entityKey, entry);
    }
    const staleRecords = Object.keys(state.assets.variants)
      .filter(key => parseAssetKey(key) && !this.allNodes(refs).some(item => item.key === key));
    const totals = {
      expected: variants.length,
      existing: variants.filter(variant => variant.exists).length,
      qualified: variants.filter(variant => variant.qualified).length,
      entities: entities.size,
      incompleteEntities: [...entities.values()].filter(entry => entry.qualified < entry.expected).length,
      voiceMissing: variants.filter(variant => variant.voiceMissing).length,
    };
    const gapCategory = (reason: string) => reason.startsWith("规范不合格") ? "规范不合格"
      : reason.startsWith("确认后改词") ? "确认失效"
      : reason.startsWith("设定未确认") ? "未确认"
      : reason.startsWith("预期变体未建") ? "预期未建节点"
      : reason.startsWith("未生成") ? "未生成"
      : reason.startsWith("换图后主图") ? "主图过期"
      : reason.startsWith("未选主图") ? "未选主图"
      : reason.startsWith("QC fail") ? "QC fail"
      : reason.startsWith("QC pass 未绑") ? "QC未绑主图"
      : reason.startsWith("未 QC") ? "未QC" : "其他";
    const gapSummary: Record<string, number> = {};
    for (const variant of variants) for (const gap of variant.gaps) {
      const category = gapCategory(gap.reason);
      gapSummary[category] = (gapSummary[category] ?? 0) + 1;
    }
    const firstIncomplete = variants.find(variant => variant.gaps.length);
    const firstGap = firstIncomplete
      ? { key: firstIncomplete.key, reason: firstIncomplete.gaps[0]!.reason, next: firstIncomplete.gaps[0]!.next }
      : null;
    if (!hasFlag(args, "full")) {
      // 默认摘要：totals + 逐实体计数 + 缺口分类汇总，真实项目一命令可读可管道解析；
      // 逐变体明细加 --full（或 --key <实体> 缩小范围后 --full）。
      return {
        totals, gapSummary, firstGap, staleRecords,
        entities: [...entities.values()].map(entry => {
          const entityGaps: Record<string, number> = {};
          for (const variant of entry.variants) for (const gap of variant.gaps) {
            const category = gapCategory(gap.reason);
            entityGaps[category] = (entityGaps[category] ?? 0) + 1;
          }
          return {
            entityKey: entry.entityKey, type: entry.type, entity: entry.entity,
            expected: entry.expected, existing: entry.existing, qualified: entry.qualified,
            incomplete: entry.expected - entry.qualified, gapSummary: entityGaps,
            incompleteVariants: entry.variants.filter((variant: any) => !variant.qualified).map((variant: any) => variant.key),
          };
        }),
        hint: "摘要模式；逐变体缺口明细加 --full，单实体 asset completeness --key <实体> --full；合格=有图+规范过+确认+QC pass+主图及理由",
      };
    }
    return {
      totals, gapSummary, firstGap,
      entities: [...entities.values()],
      staleRecords,
      hint: "缺口逐项看 entities[].variants[].gaps 与 next；合格=有图+规范过+确认+QC pass+主图及理由",
    };
  }

  async candidateList(item: NodeRef) {
    // 候选编号稳定：节点产物目录文件 + 主图/QC 记录过的路径 + 当前图，按文件 mtime 排序编号，
    // 同一候选多次枚举编号不变（选图/QC 绑定路径，不靠编号漂移）。
    const paths = new Set<string>();
    const dir = `assets/${item.node.id}`;
    const { path: absoluteDir } = await resolveWorkspacePath(this.cwd, dir).catch(() => ({ path: "" }));
    const entries = absoluteDir ? await readdir(absoluteDir, { withFileTypes: true }).catch(() => []) : [];
    for (const entry of entries) {
      if (entry.isFile() && /\.(png|jpe?g|webp|gif)$/i.test(entry.name)) paths.add(`${dir}/${entry.name}`);
    }
    const record = (await this.readState()).assets.variants[item.key] ?? {};
    for (const path of [record.main?.path, record.qc?.path,
      ...((record.qcHistory ?? []).map((entry: any) => entry?.path))]) {
      if (typeof path === "string" && path) paths.add(path);
    }
    const outputUrl = (Object.values(item.node.data?.outputs ?? {})[0] as any)?.value?.url ?? null;
    if (typeof outputUrl === "string" && outputUrl) paths.add(outputUrl);
    const withInfo = [];
    for (const path of paths) {
      const { path: absolute } = await resolveWorkspacePath(this.cwd, path).catch(() => ({ path: "" }));
      const info = absolute ? await stat(absolute).catch(() => null) : null;
      withInfo.push({ path, mtime: info?.mtimeMs ?? 0, size: info?.size });
    }
    withInfo.sort((left, right) => left.mtime - right.mtime || left.path.localeCompare(right.path));
    return withInfo.map((entry, index) => ({
      n: index + 1, path: entry.path, current: entry.path === outputUrl, size: entry.size,
    }));
  }

  async commandAssetGet(args: Args) {
    const key = keySelectors(args)[0];
    if (!key) throw new CliError("PARAM_INVALID", "asset get 须 --key cast/敖月 或 cast/敖月.常态", "未扣费；先 asset list 看实体", 2, true);
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const entity = parseEntityKey(key);
    const variantKeys = entity
      ? this.expectedAssetKeys(refs, state).filter(entry => parseAssetKey(entry)!.entityKey === key)
      : parseAssetKey(key) ? [key] : null;
    if (!variantKeys) throw new CliError("PARAM_INVALID", `key 须实体或变体：${key}`, "未扣费；例 cast/敖月、cast/敖月.常态", 2, true);
    if (!variantKeys.length) throw new CliError("TARGET_NOT_FOUND", `实体不存在：${key}`, "未扣费；asset expect 登记预期或 asset build 建变体", 2, true);
    const variants = [];
    for (const variantKey of variantKeys) {
      const status = this.assetStatus(refs, state, variantKey);
      const item = this.allNodes(refs).find(entry => entry.key === variantKey && !this.isRefInstance(entry));
      const referencedBy = this.allNodes(refs)
        .filter(entry => entry.node.data?.cliRef?.fromKey === variantKey
          || (Array.isArray(entry.node.data?.cliRefs) && entry.node.data.cliRefs.some((decl: any) => decl.fromKey === variantKey)))
        .map(entry => entry.key);
      const derived = Object.entries(state.assets.variants)
        .filter(([, record]: [string, any]) => record?.derivedFrom === variantKey).map(([derivedKey]) => derivedKey);
      variants.push({
        ...status,
        prompt: item ? String(item.node.data?.prompt ?? "") : null,
        model: item ? modelIdentity(item.node) : null,
        candidates: item ? await this.candidateList(item) : [],
        referencedBy, derivedVariants: derived,
        impact: { referencedBy: referencedBy.length, derivedVariants: derived.length },
      });
    }
    return entity
      ? { entityKey: key, type: entity.type, entity: entity.entity, variants }
      : variants[0];
  }

  async commandAssetEntities(args: Args) {
    const completeness = await this.commandAssetCompleteness(args);
    return {
      entities: completeness.entities.map((entry: any) => ({
        entityKey: entry.entityKey, type: entry.type, entity: entry.entity,
        variants: entry.expected, existing: entry.existing, qualified: entry.qualified,
        incomplete: entry.expected - entry.qualified,
      })),
      totals: completeness.totals,
      hint: "asset completeness 看三栏摘要（--full 逐变体）；全局素材文件库用 library list",
    };
  }

  parseAnchorFlags(args: Args) {
    const anchors = new Map<string, string>();
    for (const pair of flagAll(args, "anchor")) {
      const eq = pair.indexOf("=");
      if (eq < 1) throw new CliError("PARAM_INVALID", `--anchor 格式应为 标签=内容：${pair}`, "未扣费；例 --anchor 发型=白霜长发", 2, true);
      anchors.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return anchors;
  }

  async buildAssetNode(refs: CanvasRef[], key: string, prompt: string, args: Args, changed: Set<CanvasRef>) {
    const synthetic: Args = {
      flags: new Map([
        ["key", [key]], ["prompt", [prompt]],
        ...(flag(args, "name") ? [["name", [flag(args, "name")!]] as [string, string[]]] : []),
        ...(flag(args, "model") ? [["model", [flag(args, "model")!]] as [string, string[]]] : []),
        ...(flag(args, "canvas") ? [["canvas", [flag(args, "canvas")!]] as [string, string[]]] : []),
        ["type", ["image"]],
      ]),
      positional: [],
    };
    return this.upsertNode(refs, synthetic, changed);
  }

  async commandAssetBuild(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    const parts = parseAssetKey(key);
    if (!parts) throw new CliError("PARAM_INVALID", `asset build --key 须 cast/scene/prop/<实体>.<变体>：${key}`, "未扣费；例 cast/敖月.常态", 2, true);
    const style = flag(args, "style") ?? "";
    const anchors = this.parseAnchorFlags(args);
    const prompt = assembleAssetPrompt(parts, style, anchors);
    const issues = assetPromptIssues(key, prompt);
    if (issues.length) {
      throw new CliError("PARAM_INVALID", `${key} 拼装后仍不合格：${issues.join("；")}`,
        `未扣费、未写入；锚点须逐项：${assetAnchorLabels[parts.type]!.map(label => `--anchor ${label}=<内容>`).join(" ")}，画风摘要≤80字无镜头/状态词`, 2, true, false, { issues, prompt });
    }
    const refs = await this.listCanvasRefs();
    const changed = new Set<CanvasRef>();
    const item = await this.buildAssetNode(refs, key, prompt, args, changed);
    if (!hasFlag(args, "dry-run")) {
      await this.writeCanvases([...changed]);
      await this.updateState(state => {
        const record = state.assets.variants[key] ?? {};
        record.fields = {
          ...(record.fields ?? {}), style, anchors: Object.fromEntries(anchors),
          ...(flag(args, "basic") !== undefined ? { basic: flag(args, "basic") } : {}),
          ...(flag(args, "voice") !== undefined ? { voice: flag(args, "voice") } : {}),
        };
        state.assets.variants[key] = record;
        if (!state.assets.expected.includes(key)) state.assets.expected.push(key);
      });
    }
    return { dryRun: hasFlag(args, "dry-run"), key, canvas: item.canvas.name, prompt, hint: `外部入口 asset confirm --key ${key} 后 credit estimate --key ${key}` };
  }

  async commandAssetConfirm(args: Args) {
    const selectors = keySelectors(args);
    if (!selectors.length) throw new CliError("PARAM_INVALID", "asset confirm 须 --key", "未扣费；例 asset confirm --key cast/敖月.常态", 2, true);
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, selectors).filter(item => parseAssetKey(item.key));
    if (!items.length) throw new CliError("TARGET_NOT_FOUND", `无资产变体匹配：${selectors.join("、")}`, "未扣费；先 asset completeness 看变体", 2, true);
    for (const item of items) {
      const issues = assetPromptIssues(item.key, String(item.node.data?.prompt ?? ""));
      if (issues.length) {
        throw new CliError("PARAM_INVALID", `${item.key} 规范不合格不能确认：${issues.join("；")}`,
          `未扣费、未确认；先 asset build --key ${item.key} 修提示词`, 2, true, false, { issues });
      }
    }
    const confirmed = await this.updateState(state => items.map(item => {
      const record = state.assets.variants[item.key] ?? {};
      record.fields = {
        ...(record.fields ?? {}),
        ...(flag(args, "basic") !== undefined ? { basic: flag(args, "basic") } : {}),
        ...(flag(args, "voice") !== undefined ? { voice: flag(args, "voice") } : {}),
      };
      record.confirm = { promptHash: this.assetConfirmHash(item, record), at: new Date().toISOString(), by: this.actor };
      state.assets.variants[item.key] = record;
      return { key: item.key, promptHash: record.confirm.promptHash };
    }));
    return { confirmed, hint: "credit estimate 报价后 approve 再 run" };
  }

  // 合格才入库母版：规范过+已确认（哈希未失效）+QC pass 绑主图+主图及理由+主图即当前图，
  // 缺一不入库（未确认/规范坏的图不许进素材库冒充母版）。失败显式记录，不假装成功。
  async maybeIngestAsset(state: CliState, key: string, item: NodeRef) {
    const record = state.assets.variants[key] ?? {};
    const main = record.main;
    const outputUrl = (Object.values(item.node.data?.outputs ?? {})[0] as any)?.value?.url ?? null;
    const missing: string[] = [];
    if (assetPromptIssues(key, String(item.node.data?.prompt ?? "")).length) missing.push("规范不合格");
    if (!record.confirm || record.confirm.promptHash !== this.assetConfirmHash(item, record)) missing.push("设定未确认/确认失效");
    if (!main?.path || !main.reason) missing.push("未选主图（或无理由）");
    if (record.qc?.verdict !== "pass" || record.qc.path !== main?.path) missing.push("QC未pass绑主图");
    if (main?.path && main.path !== outputUrl) missing.push("主图不是当前图");
    if (missing.length) {
      return { ingested: false, reason: `未合格不入库母版：${missing.join("、")}` };
    }
    if (record.ingest?.forPath === main.path && record.ingest?.path) {
      return { ingested: true, path: record.ingest.path, already: true };
    }
    try {
      const { path: sourcePath } = await resolveWorkspacePath(this.cwd, main.path);
      const content = await readFile(sourcePath);
      const parts = parseAssetKey(key)!;
      const category = parts.type === "cast" ? "角色" : parts.type === "scene" ? "场景" : "道具";
      const extension = (main.path.split(".").pop() || "png").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
      const libraryPath = `${basename(this.cwd) || "项目"}/${category}/${parts.entity}-${parts.variant}-${hashText(main.path).slice(0, 8)}.${extension}`;
      const saved = await writeAssetFile(libraryPath, content);
      record.ingest = { path: saved.path, forPath: main.path, at: new Date().toISOString() };
      delete record.ingestError;
      state.assets.variants[key] = record;
      const { assetLibraryError: _cleared, ...rest } = item.node.data;
      item.node.data = { ...rest, assetLibraryPath: saved.path, assetLibraryStatus: "已入库母版（QC pass+主图）" };
      return { ingested: true, path: saved.path };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record.ingestError = { message, at: new Date().toISOString() };
      state.assets.variants[key] = record;
      item.node.data = { ...item.node.data, assetLibraryError: message, assetLibraryStatus: "入库失败（见 ingestError）" };
      return { ingested: false, error: message };
    }
  }

  async commandAssetMain(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `asset main --key 须变体 key：${key}`, "未扣费；例 cast/敖月.常态", 2, true);
    const reason = (flag(args, "reason") ?? "").trim();
    if (!reason) throw new CliError("PARAM_INVALID", "选主图必须记理由 --reason", "未扣费；例 asset main --key cast/敖月.常态 --candidate 1 --reason \"板式完整脸对\"", 2, true);
    const candidateNumber = Number(flag(args, "candidate") ?? 0);
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, [key]);
    const candidates = await this.candidateList(item!);
    const candidate = candidates.find(entry => entry.n === candidateNumber);
    if (!candidate) {
      throw new CliError("TARGET_NOT_FOUND", `候选图不存在：--candidate ${flag(args, "candidate") ?? "（未给）"}（共 ${candidates.length} 张）`,
        `未扣费；asset get --key ${key} 看候选编号`, 2, true, false, { candidates });
    }
    const referencedBy = this.allNodes(refs)
      .filter(entry => entry.node.data?.cliRef?.fromKey === key
        || (Array.isArray(entry.node.data?.cliRefs) && entry.node.data.cliRefs.some((decl: any) => decl.fromKey === key)))
      .map(entry => entry.key);
    const state = await this.readState();
    const previousMain = state.assets.variants[key]?.main ?? null;
    // QC fail 候选拒绝选主图：按该图最新 QC 结论判定，fail 图不能先占主图等 pass 后自动入库。
    const record = state.assets.variants[key] ?? {};
    const latestVerdict = [...(record.qcHistory ?? []), ...(record.qc ? [record.qc] : [])]
      .filter((entry: any) => entry?.path === candidate.path).at(-1);
    if (latestVerdict?.verdict === "fail") {
      throw new CliError("QC_FAILED", `候选 ${candidateNumber} 已 QC fail，不能选为主图：${latestVerdict.reason ?? ""}`,
        `未扣费、未选图；重生成或换候选后重新 qc verdict --key ${key} --candidate <n>，pass 后再 asset main`, 3, true);
    }
    if (hasFlag(args, "dry-run")) {
      return { dryRun: true, key, candidate, reason, previousMain, impact: { referencedBy }, hint: "去掉 --dry-run 执行；follow 引用自动刷新、pin 标 stale" };
    }
    const changed = new Set<CanvasRef>([item!.canvas]);
    item!.node.data = {
      ...item!.node.data,
      outputs: { image: { dataType: "IMAGE", value: { url: candidate.path, mimeType: `image/${candidate.path.split(".").pop()?.replace("jpg", "jpeg") ?? "png"}` } } },
    };
    // 换主图影响面：follow 引用刷新到新主图，pin 引用标 stale 待显式 refresh。
    const refreshed: string[] = [];
    const stale: string[] = [];
    const mainVersion = hashText(JSON.stringify(item!.node.data.outputs));
    for (const entry of this.allNodes(refs).filter(node => node.node.data?.cliRef?.fromKey === key)) {
      const cliRef = entry.node.data.cliRef;
      if (cliRef.policy === "pin") {
        entry.node.data = { ...entry.node.data, cliRef: { ...cliRef, stale: true } };
        stale.push(entry.key);
      } else {
        entry.node.data = {
          ...entry.node.data,
          cliRef: { ...cliRef, mainVersion, stale: false },
          outputs: { image: (item!.node.data.outputs as any).image },
        };
        refreshed.push(entry.key);
      }
      changed.add(entry.canvas);
    }
    let ingest: any;
    await this.updateState(async current => {
      const record = current.assets.variants[key] ?? {};
      record.main = { candidate: candidateNumber, path: candidate.path, reason, at: new Date().toISOString(), by: this.actor };
      current.assets.variants[key] = record;
      ingest = await this.maybeIngestAsset(current, key, item!);
    });
    await this.writeCanvases([...changed]);
    return { key, main: { candidate: candidateNumber, path: candidate.path, reason }, previousMain, impact: { referencedBy, refreshed, stale }, ingest };
  }

  async commandQcVerdict(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `qc verdict --key 须变体 key：${key}`, "未扣费；例 cast/敖月.常态", 2, true);
    const pass = hasFlag(args, "pass");
    const fail = hasFlag(args, "fail");
    if (pass === fail) throw new CliError("PARAM_INVALID", "qc verdict 须 --pass 或 --fail 二选一", "未扣费；例 qc verdict --key cast/敖月.常态 --fail --reason \"特写代替三视图\"", 2, true);
    const reason = (flag(args, "reason") ?? "").trim();
    if (!reason) throw new CliError("PARAM_INVALID", "QC 结论必须记理由 --reason（看图判定，不留口头结论）", "未扣费", 2, true);
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, [key]);
    const candidates = await this.candidateList(item!);
    const candidateNumber = flag(args, "candidate") ? Number(flag(args, "candidate")) : null;
    const candidate = candidateNumber !== null
      ? candidates.find(entry => entry.n === candidateNumber)
      : candidates.find(entry => entry.current) ?? candidates.at(-1);
    if (!candidate) throw new CliError("TARGET_NOT_FOUND", `${key} 无候选图可 QC`, "未扣费；先生成图片再 qc verdict", 2, true);
    let ingest: any;
    const verdict = await this.updateState(async state => {
      const record = state.assets.variants[key] ?? {};
      record.qc = { verdict: pass ? "pass" : "fail", reason, candidate: candidate.n, path: candidate.path, at: new Date().toISOString(), by: this.actor };
      record.qcHistory = [...(record.qcHistory ?? []), record.qc];
      state.assets.variants[key] = record;
      ingest = await this.maybeIngestAsset(state, key, item!);
      return record.qc;
    });
    await this.writeCanvases([item!.canvas]);
    return {
      key, qc: verdict, ingest,
      hint: pass ? `asset main --key ${key} --candidate ${candidate.n} --reason "<选图理由>"` : "已标待完善：禁止连视频/入库母版，改提示词或重生成后重新 QC",
    };
  }

  async commandQcList(args: Args) {
    const state = await this.readState();
    const selectors = keySelectors(args);
    const match = (key: string) => !selectors.length
      || selectors.some(selector => selector.endsWith("/") ? key.startsWith(selector) : key === selector || parseAssetKey(key)?.entityKey === selector);
    return {
      records: Object.entries(state.assets.variants)
        .filter(([key, record]: [string, any]) => match(key) && (record.qc || record.qcHistory?.length))
        .map(([key, record]: [string, any]) => ({ key, qc: record.qc ?? null, history: record.qcHistory ?? [] })),
    };
  }

  async commandAssetDerive(args: Args) {
    const fromKey = flag(args, "from") ?? "";
    const key = keySelectors(args)[0] ?? "";
    const fromParts = parseAssetKey(fromKey);
    const parts = parseAssetKey(key);
    if (!fromParts || !parts) throw new CliError("PARAM_INVALID", "asset derive 须 --from <母版变体> --key <状态变体>", "未扣费；例 asset derive --from cast/敖月.常态 --key cast/敖月.冻僵 --change 覆霜冻僵", 2, true);
    if (fromParts.entityKey !== parts.entityKey) throw new CliError("PARAM_INVALID", `派生须同实体：${fromKey} → ${key}`, "未扣费；状态变体挂同一实体下", 2, true);
    if (!isBaseVariant(fromParts.variant)) {
      throw new CliError("PRECONDITION_FAILED", `禁止变体派生变体：${fromKey} 不是基础/常态母版`,
        `未扣费；从基础变体派生，如 --from ${fromParts.entityKey}.常态`, 3, true);
    }
    if (isBaseVariant(parts.variant)) throw new CliError("PARAM_INVALID", `派生目标应为状态变体而非常态：${key}`, "未扣费；常态母版用 asset build", 2, true);
    const change = (flag(args, "change") ?? "").trim();
    if (!change) throw new CliError("PARAM_INVALID", "asset derive 须 --change <状态变化>", "未扣费；例 --change 全身覆霜、嘴唇发紫、衣摆结冰", 2, true);
    const refs = await this.listCanvasRefs();
    const [mother] = this.selectNodes(refs, [fromKey]);
    const motherOutput = (Object.values(mother!.node.data?.outputs ?? {})[0] as any)?.value?.url;
    if (!motherOutput) throw new CliError("PRECONDITION_FAILED", `母版 ${fromKey} 还没有图片，不能派生`, `未扣费；先生成并 QC 母版：asset completeness --key ${fromParts.entityKey}`, 3, true);
    const state = await this.readState();
    // 母版必须 qualified 才能派生：未确认/未 QC/无主图的母版派生会把不合格脸复制到所有状态变体。
    const motherStatus = this.assetStatus(refs, state, fromKey);
    if (!motherStatus.qualified) {
      throw new CliError("PRECONDITION_FAILED",
        `母版 ${fromKey} 未合格不能派生：${motherStatus.gaps.map(gap => gap.reason).join("；")}`,
        `未扣费、未建变体；先补齐母版规范/确认/QC pass/选主图：asset completeness --key ${fromParts.entityKey} --full`, 3, true,
        false, { gaps: motherStatus.gaps });
    }
    const motherRecord = state.assets.variants[fromKey] ?? {};
    const style = flag(args, "style") ?? motherRecord.fields?.style
      ?? assetSegment(String(mother!.node.data?.prompt ?? ""), "画风摘要") ?? "";
    const anchors = parseAnchorsFromPrompt(parts.type, String(mother!.node.data?.prompt ?? ""));
    for (const [label, value] of Object.entries(motherRecord.fields?.anchors ?? {})) anchors.set(label, String(value));
    for (const [label, value] of this.parseAnchorFlags(args)) anchors.set(label, value);
    const prompt = assembleAssetPrompt(parts, style, anchors,
      `状态变化：${change}。参考：使用 {{ref 1}} 母版同脸同装，仅改变状态变化项`);
    const issues = assetPromptIssues(key, prompt);
    if (issues.length) {
      throw new CliError("PARAM_INVALID", `${key} 派生拼装不合格：${issues.join("；")}`,
        "未扣费、未写入；母版锚点/画风摘要缺失时用 --style/--anchor 补齐", 2, true, false, { issues, prompt });
    }
    const changed = new Set<CanvasRef>();
    const deriveArgs: Args = {
      flags: new Map(args.flags), positional: [],
    };
    if (!flag(deriveArgs, "model") && modelIdentity(mother!.node)) {
      const identity = modelIdentity(mother!.node)!;
      deriveArgs.flags.set("model", [`${identity.providerId}/${identity.modelId}`]);
    }
    if (!flag(deriveArgs, "name")) deriveArgs.flags.set("name", [`${parts.entity}·${parts.variant}`]);
    const item = await this.buildAssetNode(refs, key, prompt, deriveArgs, changed);
    // 自动带母版参考图入边/引用声明（同画布直连+声明，跨画布建引用实例）。
    const reference = await this.createRef(refs, {
      flags: new Map([["from", [fromKey]], ["to", [key]], ["ref-order", ["1"]], ["policy", ["follow"]]]),
      positional: [],
    }, changed);
    const identity = modelIdentity(item.node);
    const models = await listMediaModels();
    const model = models.find(entry => entry.providerId === identity?.providerId && entry.modelId === identity?.modelId) as any;
    const modes = Array.isArray(model?.mode) ? model.mode.flatMap((mode: any) => Array.isArray(mode) ? mode : [mode]).map(String) : [];
    const supportsReference = modes.some((mode: string) => /imageReference|multiReference|singleImage|startFrame|endFrame|image/i.test(mode) && mode !== "text");
    if (!hasFlag(args, "dry-run")) {
      await this.writeCanvases([...changed]);
      await this.updateState(current => {
        const record = current.assets.variants[key] ?? {};
        record.derivedFrom = fromKey;
        record.fields = { ...(record.fields ?? {}), style, anchors: Object.fromEntries(anchors), basic: motherRecord.fields?.basic, voice: motherRecord.fields?.voice };
        current.assets.variants[key] = record;
        if (!current.assets.expected.includes(key)) current.assets.expected.push(key);
      });
    }
    return {
      dryRun: hasFlag(args, "dry-run"), key, derivedFrom: fromKey, canvas: item.canvas.name, prompt, reference,
      referenceSupport: supportsReference ? "模型声明参考图模式，生成走参考图同脸" : `模型未声明参考图模式（mode=${modes.join("/") || "未声明"}）：estimate/run 将拦截，明确降级加 --allow-anchor-only（锚点复用，同脸不保证）`,
      hint: `外部入口 asset confirm --key ${key} 后 credit estimate --key ${key}${supportsReference ? "" : " --allow-anchor-only"}`,
    };
  }

  // ---- ref 生命周期 ----
  refDeclarations(refs: CanvasRef[]) {
    const entries: any[] = [];
    for (const item of this.allNodes(refs)) {
      for (const decl of Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : []) {
        entries.push({ from: decl.fromKey, to: item.key, refKey: decl.refKey, refOrder: decl.refOrder, policy: decl.policy });
      }
    }
    return entries;
  }

  async commandRefRelationships(args: Args) {
    const key = keySelectors(args)[0] ?? flag(args, "from") ?? "";
    if (!key) throw new CliError("PARAM_INVALID", "ref relationships 须 --key", "未扣费；例 ref relationships --key cast/敖月.常态", 2, true);
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const declarations = this.refDeclarations(refs);
    const instances = this.allNodes(refs).filter(item => item.node.data?.cliRef)
      .map(item => ({ key: item.key, from: item.node.data.cliRef.fromKey, policy: item.node.data.cliRef.policy, stale: !!item.node.data.cliRef.stale, canvas: item.canvas.name }));
    return {
      key,
      referencedBy: declarations.filter(entry => entry.from === key),
      references: declarations.filter(entry => entry.to === key),
      instances: instances.filter(entry => entry.from === key || entry.key === key),
      derivedVariants: Object.entries(state.assets.variants)
        .filter(([, record]: [string, any]) => record?.derivedFrom === key).map(([derivedKey]) => derivedKey),
      derivedFrom: state.assets.variants[key]?.derivedFrom ?? null,
    };
  }

  async commandRefRefresh(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    const fromKey = flag(args, "from") ?? "";
    if (!key && !fromKey) throw new CliError("PARAM_INVALID", "ref refresh 须 --key <引用实例/镜头> 或 --from <母版>", "未扣费；例 ref refresh --key E01/S03@cast/敖月.常态", 2, true);
    const refs = await this.listCanvasRefs();
    const byKey = new Map(this.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
    const declarations = this.refDeclarations(refs)
      .filter(entry => (fromKey && entry.from === fromKey) || entry.refKey === key || entry.to === key);
    if (!declarations.length) throw new CliError("TARGET_NOT_FOUND", `无引用匹配：${key || fromKey}`, "未扣费；ref list 看引用实例", 2, true);
    const changed = new Set<CanvasRef>();
    const refreshed: any[] = [];
    for (const decl of declarations) {
      const source = byKey.get(decl.from);
      const instance = byKey.get(decl.refKey);
      if (!source || !instance || source.node.id === instance.node.id) {
        refreshed.push({ ...decl, refreshed: false, reason: source ? "同画布直连，无需刷新" : "母版不存在" });
        continue;
      }
      const firstOutput = Object.values(source.node.data?.outputs ?? {})[0] as any;
      instance.node.data = {
        ...instance.node.data,
        cliRef: { ...(instance.node.data.cliRef ?? {}), fromKey: decl.from, policy: decl.policy, refOrder: decl.refOrder, mainVersion: hashText(JSON.stringify(source.node.data?.outputs ?? {})), stale: false },
        outputs: firstOutput ? { image: firstOutput } : {},
      };
      changed.add(instance.canvas);
      refreshed.push({ ...decl, refreshed: true, policy: decl.policy });
    }
    if (changed.size) await this.writeCanvases([...changed]);
    return { refreshed, hint: "pin 引用显式 refresh 才更新到母版最新主图；follow 本会自动跟随" };
  }

  async removeRefDeclarations(refs: CanvasRef[], predicate: (decl: any) => boolean) {
    const changed = new Set<CanvasRef>();
    const removed: any[] = [];
    for (const item of this.allNodes(refs)) {
      const declarations = Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : [];
      const kept = declarations.filter((decl: any) => !predicate(decl));
      const dropped = declarations.filter((decl: any) => predicate(decl));
      if (!dropped.length) continue;
      item.node.data = { ...item.node.data, cliRefs: kept };
      changed.add(item.canvas);
      for (const decl of dropped) {
        removed.push({ from: decl.fromKey, to: item.key, refKey: decl.refKey });
        const instance = this.allNodes(refs).find(entry => entry.key === decl.refKey && entry.key !== decl.fromKey);
        if (instance) {
          instance.canvas.canvas.nodes = instance.canvas.canvas.nodes.filter(node => node.id !== instance.node.id);
          instance.canvas.canvas.edges = instance.canvas.canvas.edges.filter(edge => edge.source !== instance.node.id && edge.target !== instance.node.id);
          changed.add(instance.canvas);
        } else {
          item.canvas.canvas.edges = item.canvas.canvas.edges.filter(edge => {
            const source = item.canvas.canvas.nodes.find(node => node.id === edge.source);
            return !(edge.target === item.node.id && source && nodeKey(source) === decl.fromKey);
          });
        }
      }
    }
    return { removed, changed };
  }

  async commandRefUnlink(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    if (!key) throw new CliError("PARAM_INVALID", "ref unlink 须 --key <引用实例>", "未扣费；例 ref unlink --key E01/S03@cast/敖月.常态 --yes", 2, true);
    const refs = await this.listCanvasRefs();
    const matches = this.refDeclarations(refs).filter(entry => entry.refKey === key);
    if (!matches.length) throw new CliError("TARGET_NOT_FOUND", `引用不存在：${key}`, "未扣费；ref list 看引用实例", 2, true);
    if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
      return { dryRun: true, unlink: matches, hint: "确认后加 --yes：删引用实例与连线，保留镜头节点" };
    }
    const { removed, changed } = await this.removeRefDeclarations(refs, decl => decl.refKey === key);
    await this.writeCanvases([...changed]);
    return { unlinked: removed };
  }

  async commandRefDissolve(args: Args) {
    const key = keySelectors(args)[0] ?? flag(args, "from") ?? "";
    if (!key) throw new CliError("PARAM_INVALID", "ref dissolve 须 --key <母版>", "未扣费；例 ref dissolve --key cast/敖月.常态 --yes", 2, true);
    const refs = await this.listCanvasRefs();
    const matches = this.refDeclarations(refs).filter(entry => entry.from === key);
    if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
      return { dryRun: true, dissolve: matches, hint: matches.length ? "确认后加 --yes：解除全部引用（删引用实例/连线/声明），母版与镜头节点保留" : "该母版无引用" };
    }
    const { removed, changed } = await this.removeRefDeclarations(refs, decl => decl.fromKey === key);
    if (changed.size) await this.writeCanvases([...changed]);
    return { dissolved: removed };
  }

  async commandSkillWrite(args: Args, create: boolean) {
    const name = args.positional[0] ?? flag(args, "name");
    let content = flag(args, "content");
    const contentFile = flag(args, "content-file");
    if (content === undefined && contentFile) {
      const { path } = await resolveWorkspacePath(this.cwd, contentFile);
      content = await readFile(path, "utf8");
    }
    if (!name || /[\\/]/.test(name) || content === undefined) {
      throw new CliError("PARAM_INVALID", `skill ${create ? "create" : "update"} 须技能名与 --content`, "未扣费；先 skill list/get", 2, true);
    }
    const relPath = flag(args, "path") ?? "SKILL.md";
    if (relPath.includes("..")) throw new CliError("PARAM_INVALID", "skill path 不能越出技能目录", "未扣费", 2, false);
    if (relPath === "SKILL.md" && !/^\uFEFF?---[\s\S]*?name:\s*\S+[\s\S]*?description:\s*\S+/m.test(content)) {
      throw new CliError("PARAM_INVALID", "SKILL.md 须含 frontmatter name 与 description", "未扣费", 2, true);
    }
    const scope = flag(args, "scope") ?? (create ? "workspace" : undefined);
    const roots = this.skillRoots().filter(entry => !scope || entry.scope === scope);
    if (!roots.length) throw new CliError("PARAM_INVALID", `未知 scope：${scope}`, "未扣费；workspace|global", 2, true);
    for (const { scope: rootScope, root } of roots) {
      const target = join(root, name, relPath);
      const exists = await stat(target).catch(() => null);
      if (create && exists) throw new CliError("PARAM_INVALID", `技能文件已存在：${name}/${relPath}`, "未扣费；改用 skill update", 2, true);
      if (!create && !exists && roots.length > 1) continue;
      await mkdir(dirname(target), { recursive: true });
      await writeAtomic(target, content);
      return { name, scope: rootScope, path: relPath, hash: hashText(content) };
    }
    throw new CliError("TARGET_NOT_FOUND", `技能不存在：${name}`, "未扣费；先 skill list", 2, true);
  }

  skillRoots() {
    const dataDir = process.env.TOONFLOW_DATA_DIR ?? "";
    return [
      { scope: "workspace", root: join(this.cwd, "skill") },
      ...(dataDir ? [{ scope: "global", root: join(dataDir, "skills") }] : []),
    ];
  }

  async commandSkillList() {
    const skills: any[] = [];
    for (const { scope, root } of this.skillRoots()) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const text = await readFile(join(root, entry.name, "SKILL.md"), "utf8").catch(() => "");
        const description = /^description:\s*(.+)$/m.exec(text)?.[1] ?? "";
        const version = /version:\s*"?([^"\n]+)"?/.exec(text)?.[1] ?? null;
        skills.push({ name: entry.name, scope, description, version, hash: text ? hashText(text) : null });
      }
    }
    return { skills };
  }

  async commandSkillGet(args: Args) {
    const name = args.positional[0] ?? flag(args, "name");
    if (!name || /[\\/]/.test(name)) throw new CliError("PARAM_INVALID", "skill get 须技能名", "未扣费；先 skill list", 2, true);
    const relPath = flag(args, "path") ?? "SKILL.md";
    if (relPath.includes("..")) throw new CliError("PARAM_INVALID", "skill path 不能越出技能目录", "未扣费", 2, false);
    for (const { scope, root } of this.skillRoots()) {
      const text = await readFile(join(root, name, relPath), "utf8").catch(() => null);
      if (text !== null) return { name, scope, path: relPath, hash: hashText(text), content: text };
    }
    throw new CliError("TARGET_NOT_FOUND", `技能不存在：${name}`, "未扣费；先 skill list", 2, true);
  }

  async commandModelList(args: Args) {
    const models = await listMediaModels();
    const type = flag(args, "type");
    return {
      models: models
        .filter(model => !type || (model as any).type === type)
        .map(model => ({
          providerId: model.providerId, modelId: model.modelId, label: (model as any).label ?? model.modelId,
          type: (model as any).type ?? null, currency: currencyOf(model.providerId, model.modelId),
        })),
    };
  }

  async commandModelDescribe(args: Args) {
    const modelId = args.positional[0] ?? flag(args, "model");
    if (!modelId) throw new CliError("PARAM_INVALID", "model describe 须模型ID", "未扣费；先 model list", 2, true);
    const model = await this.resolveModel(modelId) as any;
    return {
      providerId: model.providerId, modelId: model.modelId, label: model.label ?? model.modelId, type: model.type ?? null,
      currency: currencyOf(model.providerId, model.modelId),
      imageSizes: model.imageSizes ?? null, imageRatios: model.imageRatios ?? null,
      durationResolutionMap: model.durationResolutionMap ?? null, mode: model.mode ?? null,
      audio: model.audio ?? null,
      capabilityKnown: !!(model.imageSizes || model.durationResolutionMap || model.mode),
      referenceImage: Array.isArray(model.mode)
        ? model.mode.flatMap((mode: any) => Array.isArray(mode) ? mode : [mode]).map(String)
            .some((mode: string) => /imageReference|multiReference|singleImage|startFrame|endFrame|image/i.test(mode) && mode !== "text")
        : null,
    };
  }

  async commandDecisionCreate(args: Args) {
    const title = flag(args, "title") ?? "决策";
    const options = flagAll(args, "option").map(raw => {
      const [optionTitle, description, mark] = raw.split("|");
      return { title: optionTitle, description: description ?? "", recommended: mark === "recommended" };
    });
    if (options.length < 2) throw new CliError("PARAM_INVALID", "决策卡片至少两个 --option", "未扣费；格式 --option \"标题|说明|recommended\"", 2, true);
    const id = `d_${randomUUID().slice(0, 8)}`;
    return this.updateState(state => {
      state.decisions[id] = { id, title, options, choice: null, createdAt: new Date().toISOString(), actor: this.actor };
      return state.decisions[id];
    });
  }

  async commandDecisionResolve(args: Args) {
    const id = args.positional[0];
    return this.updateState(state => {
      const decision = id ? state.decisions[id] : undefined;
      if (!decision) throw new CliError("TARGET_NOT_FOUND", `决策不存在：${id}`, "未扣费；log list 查 decision create 记录", 2, true);
      const choice = Number(flag(args, "choice") ?? 0);
      if (!decision.options[choice - 1]) throw new CliError("PARAM_INVALID", `选项序号无效：${choice}`, "未扣费；--choice 从 1 开始", 2, true);
      decision.choice = choice;
      decision.resolvedAt = new Date().toISOString();
      decision.resolvedBy = this.actor;
      return decision;
    });
  }

  // ---- 三期生产链：frames/compose 本地后期（免费，本地 ffmpeg，不花积分）----
  async mediaInputs(args: Args) {
    const inputs: { key: string | null; path: string; absolute: string }[] = [];
    const selectors = keySelectors(args);
    if (selectors.length) {
      const refs = await this.listCanvasRefs();
      for (const item of this.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") })) {
        const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
        const urls = Object.values(outputs).map((output: any) => output?.value?.url).filter((url: any) => typeof url === "string" && url && !/^https?:\/\//.test(url));
        if (!urls.length) throw new CliError("TARGET_NOT_FOUND", `${item.key} 没有本地产物文件`, "未扣费；先 node run 生成，或用 --file 指定工作区媒体文件", 2, true);
        for (const url of urls) {
          const { path: absolute } = await resolveWorkspacePath(this.cwd, url);
          inputs.push({ key: item.key, path: url, absolute });
        }
      }
    }
    for (const file of flagAll(args, "file").flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean)) {
      const { path: absolute } = await resolveWorkspacePath(this.cwd, file);
      const info = await stat(absolute).catch(() => null);
      if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `工作区媒体文件不存在：${file}`, "未扣费；--file 是工作区相对路径，本地文件先 resource upload --file 上传", 2, true);
      inputs.push({ key: null, path: file, absolute });
    }
    if (!inputs.length) throw new CliError("PARAM_INVALID", "须 --key <节点key或前缀> 或 --file <工作区媒体路径>（可重复）", "未扣费；例 frames --key E01/ --out review/E01.png", 2, true);
    return inputs;
  }

  async runLocalTool(tool: string, toolArgs: string[]) {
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

  async localMediaTools() {
    try {
      return await prepareWorkspaceFfmpeg();
    } catch (error) {
      throw new CliError("FFMPEG_REQUIRED", error instanceof Error ? error.message : "当前操作需要 FFmpeg",
        "未扣费（本地工具）；在插件市场下载安装 FFmpeg 或配置系统版本后重试", 5, true);
    }
  }

  // 输出不覆盖：同名自动加序号（即梦 out/ 规则），旧审片图/成片不被静默冲掉。
  async uniqueOutPath(out: string) {
    const dot = out.lastIndexOf(".");
    const stem = dot > 0 ? out.slice(0, dot) : out;
    const ext = dot > 0 ? out.slice(dot) : "";
    for (let index = 0; ; index++) {
      const candidate = index ? `${stem}.${index}${ext}` : out;
      const { path: absolute } = await resolveWorkspacePath(this.cwd, candidate, true);
      if (!await stat(absolute).catch(() => null)) {
        await mkdir(dirname(absolute), { recursive: true });
        return { path: candidate, absolute };
      }
    }
  }

  async probeMedia(ffprobe: string, absolute: string) {
    const { stdout } = await this.runLocalTool(ffprobe, ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", absolute]);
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
  async commandFrames(args: Args) {
    const inputs = await this.mediaInputs(args);
    const every = Math.max(Number(flag(args, "every") ?? 1) || 1, 0.1);
    const maxFrames = Math.min(Math.max(Number(flag(args, "max") ?? 24) || 24, 1), 64);
    const cols = Math.min(Math.max(Number(flag(args, "cols") ?? 4) || 4, 1), 8);
    const out = flag(args, "out") ?? "review/frames.png";
    if (!/\.(png|jpe?g)$/i.test(out)) throw new CliError("PARAM_INVALID", `frames --out 须图片路径（.png/.jpg）：${out}`, "未扣费；例 --out review/E01.png", 2, true);
    const tools = await this.localMediaTools();
    const { rm } = await import("@toonflow/file");
    const tmpDir = join(this.cwd, ".toonflow", `frames-${randomUUID()}`);
    await mkdir(tmpDir, { recursive: true });
    try {
      const tiles: { source: string; key: string | null; atSeconds: number | null; file: string }[] = [];
      for (const input of inputs) {
        if (tiles.length >= maxFrames) break;
        const probe = await this.probeMedia(tools.ffprobe, input.absolute);
        if (probe.hasVideo && probe.duration > 0.2) {
          const count = Math.min(Math.max(Math.floor(probe.duration / every), 1), maxFrames - tiles.length);
          for (let index = 0; index < count; index++) {
            const at = Math.min(index * every + every / 2, Math.max(probe.duration - 0.05, 0));
            const file = join(tmpDir, `tile-${String(tiles.length).padStart(3, "0")}.png`);
            await this.runLocalTool(tools.ffmpeg, ["-y", "-ss", String(at), "-i", input.absolute,
              "-frames:v", "1", "-vf", "scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2", file]);
            tiles.push({ source: input.path, key: input.key, atSeconds: Number(at.toFixed(2)), file });
          }
        } else {
          const file = join(tmpDir, `tile-${String(tiles.length).padStart(3, "0")}.png`);
          await this.runLocalTool(tools.ffmpeg, ["-y", "-i", input.absolute, "-frames:v", "1",
            "-vf", "scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2", file]);
          tiles.push({ source: input.path, key: input.key, atSeconds: null, file });
        }
      }
      if (!tiles.length) throw new CliError("TARGET_NOT_FOUND", "没有可抽帧的媒体", "未扣费；检查 --key 节点产物或 --file 路径", 2, true);
      const rows = Math.ceil(tiles.length / cols);
      const target = await this.uniqueOutPath(out);
      const filter = tiles.map((_, index) => `[${index}:v]`).join("")
        + `xstack=inputs=${tiles.length}:grid=${cols}x${rows}:padding=4:margin=4[out]`;
      await this.runLocalTool(tools.ffmpeg, ["-y",
        ...tiles.flatMap(tile => ["-i", tile.file]),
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
  async commandCompose(args: Args) {
    const inputs = await this.mediaInputs(args);
    const width = Math.min(Math.max(Number(flag(args, "width") ?? 1280) || 1280, 160), 3840);
    const height = Math.min(Math.max(Number(flag(args, "height") ?? 720) || 720, 90), 2160);
    const out = flag(args, "out") ?? "out/compose.mp4";
    if (!/\.mp4$/i.test(out)) throw new CliError("PARAM_INVALID", `compose --out 须 .mp4 路径：${out}`, "未扣费；例 --out out/E01.mp4", 2, true);
    const tools = await this.localMediaTools();
    const probes: Awaited<ReturnType<CliService["probeMedia"]>>[] = [];
    for (const input of inputs) {
      const probe = await this.probeMedia(tools.ffprobe, input.absolute);
      if (!probe.hasVideo) throw new CliError("PARAM_INVALID", `${input.path} 不是视频文件`, "未扣费；compose 只拼视频片段，图片审图用 frames", 2, true);
      probes.push(probe);
    }
    const target = await this.uniqueOutPath(out);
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
    await this.runLocalTool(tools.ffmpeg, ["-y",
      ...inputs.flatMap(input => ["-i", input.absolute]),
      "-filter_complex", filterParts.join(";"), "-map", "[vout]", "-map", "[aout]",
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-c:a", "aac", "-b:a", "160k",
      "-movflags", "+faststart", target.absolute]);
    const info = await stat(target.absolute);
    const resultProbe = await this.probeMedia(tools.ffprobe, target.absolute);
    return {
      out: target.path, size: info.size, width, height,
      duration: Number(resultProbe.duration.toFixed(2)),
      clips: inputs.map((input, index) => ({ key: input.key, source: input.path, duration: Number(probes[index]!.duration.toFixed(2)), hasAudio: probes[index]!.hasAudio })),
      cost: "本地 ffmpeg，免费不扣积分",
      hint: "frames --file <成片> 抽帧审接缝；不满意改片段后重跑 compose（旧成片不覆盖）",
    };
  }

  // ---- 三期 script/storyboard 登记：剧本/分镜 key 化 + 完整度联动 ----
  episodeArg(args: Args) {
    const raw = (flag(args, "episode") ?? args.positional[0] ?? "").trim();
    const match = /^E?(\d{1,3})$/i.exec(raw);
    if (!match) throw new CliError("PARAM_INVALID", `须 --episode E01（收到 ${raw || "空"}）`, "未扣费；例 script register --episode E01", 2, true);
    return `E${String(Number(match[1])).padStart(2, "0")}`;
  }

  // 扫描一集：剧本节点 story/E01（或 story/E01-*）、分镜镜头 E01/Sxx、每镜引用资产。
  scriptScan(refs: CanvasRef[], episode: string) {
    const all = this.allNodes(refs).filter(item => item.key && !this.isRefInstance(item));
    const scriptNode = all.find(item => item.key === `story/${episode}`)
      ?? all.find(item => item.key.startsWith(`story/${episode}-`) || item.key.startsWith(`story/${episode}/`));
    const shots = all.filter(item => new RegExp(`^${episode}/S\\d+$`).test(item.key))
      .sort((left, right) => left.key.localeCompare(right.key, "zh-CN", { numeric: true }));
    return { scriptNode: scriptNode ?? null, shots };
  }

  async commandScriptRegister(args: Args, storyboardOnly = false) {
    const episode = this.episodeArg(args);
    const refs = await this.listCanvasRefs();
    const { scriptNode, shots } = this.scriptScan(refs, episode);
    const scriptKey = flag(args, "script-key") ?? scriptNode?.key ?? null;
    if (scriptKey && !this.allNodes(refs).some(item => item.key === scriptKey)) {
      throw new CliError("TARGET_NOT_FOUND", `剧本节点不存在：${scriptKey}`,
        `未扣费；先建剧本节点 node create --type text --key story/${episode} --name 第${Number(episode.slice(1))}集剧本，或去掉 --script-key 自动扫描`, 2, true);
    }
    const referenced = [...new Set(shots.flatMap(shot => this.referencedAssetKeys(refs, shot)))].sort();
    const expectedExtra = flagAll(args, "expect").flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
    for (const key of expectedExtra) {
      if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `--expect 须资产变体 key：${key}`, "未扣费；例 --expect cast/敖月.冻僵", 2, true);
    }
    const record = await this.updateState(state => {
      const current = state.scripts[episode] ?? {};
      const next = {
        ...current,
        episode,
        scriptKey: storyboardOnly ? current.scriptKey ?? scriptKey : scriptKey,
        shotKeys: shots.map(shot => shot.key),
        referencedAssets: referenced,
        expectedAssets: [...new Set([...(current.expectedAssets ?? []), ...referenced, ...expectedExtra])].sort(),
        registeredAt: new Date().toISOString(), registeredBy: this.actor,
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

  async commandScriptGet(args: Args) {
    const episode = this.episodeArg(args);
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const record = state.scripts[episode] ?? null;
    const { scriptNode, shots } = this.scriptScan(refs, episode);
    const shotReports = shots.map(shot => {
      const assets = this.referencedAssetKeys(refs, shot).map(key => {
        const status = this.assetStatus(refs, state, key);
        return { key, qualified: status.qualified, gaps: status.gaps.map(gap => gap.reason) };
      });
      const summary = this.nodeSummary(shot, true);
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
      const status = this.assetStatus(refs, state, key);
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

  async commandScriptList() {
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const episodes = new Set<string>(Object.keys(state.scripts));
    for (const item of this.allNodes(refs)) {
      const match = /^(E\d+)\/S\d+$/.exec(item.key) ?? /^story\/(E\d+)/.exec(item.key);
      if (match) episodes.add(match[1]!);
    }
    return {
      episodes: [...episodes].sort().map(episode => {
        const { scriptNode, shots } = this.scriptScan(refs, episode);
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
  voiceOf(state: CliState, key: string) {
    const parts = parseAssetKey(key);
    const assignment = state.voices[key] ?? (parts ? state.voices[parts.entityKey] : undefined);
    const record = state.assets.variants[key] ?? {};
    const voice = assignment?.voice ?? record.fields?.voice ?? null;
    return voice ? { voice, source: assignment ? "voice assign" : "asset build/confirm --voice", note: assignment?.note ?? null } : null;
  }

  async commandVoiceList(args: Args) {
    const refs = await this.listCanvasRefs();
    const state = await this.readState();
    const castKeys = this.expectedAssetKeys(refs, state).filter(key => parseAssetKey(key)!.type === "cast");
    const wanted = keySelectors(args)[0];
    const keys = wanted ? castKeys.filter(key => key === wanted || parseAssetKey(key)!.entityKey === wanted) : castKeys;
    const items = keys.map(key => ({ key, entityKey: parseAssetKey(key)!.entityKey, voice: this.voiceOf(state, key) }));
    return {
      total: items.length,
      assigned: items.filter(item => item.voice).length,
      missing: items.filter(item => !item.voice).map(item => item.key),
      items,
      ttsConnected: false,
      hint: "音色缺口用 voice assign --key cast/<实体> --voice <音色描述> 登记（实体级覆盖全部变体）；TTS 未接，voice run 只报占位不生成不扣费",
    };
  }

  async commandVoiceAssign(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    const voice = (flag(args, "voice") ?? "").trim();
    if (!parseAssetKey(key) && !parseEntityKey(key)) {
      throw new CliError("PARAM_INVALID", `voice assign 须 --key cast/<实体> 或 cast/<实体>.<变体>（收到 ${key || "空"}）`,
        "未扣费；例 voice assign --key cast/敖月 --voice 清亮少年音、语速偏快", 2, true);
    }
    if (parseAssetKey(key)!.type !== "cast" && parseEntityKey(key)?.type !== "cast") {
      throw new CliError("PARAM_INVALID", "音色只登记角色（cast）", "未扣费；场景/道具不绑音色", 2, true);
    }
    if (!voice) throw new CliError("PARAM_INVALID", "voice assign 须 --voice <音色描述>", "未扣费；例 --voice 清亮少年音、语速偏快、带笑意", 2, true);
    const record = await this.updateState(state => {
      state.voices[key] = { voice, note: flag(args, "note") ?? null, at: new Date().toISOString(), by: this.actor };
      return state.voices[key];
    });
    return { key, ...record, scope: parseEntityKey(key) ? "实体级（覆盖全部变体）" : "变体级", hint: "voice list 回读缺口；asset completeness 含音色缺口计数" };
  }

  async commandVoiceRun(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    const state = await this.readState();
    return {
      key: key || null,
      voice: key && parseAssetKey(key) ? this.voiceOf(state, key) : null,
      status: "notConnected",
      ttsConnected: false,
      charged: 0,
      message: "TTS 未接：本命令不生成音频、不扣费、不假装试听。音色字段先用 voice assign 登记，接入付费 TTS 须 song 批准供应商与单价后另行实现 estimate/run。",
      hint: "voice list 看音色登记与缺口",
    };
  }

  // ---- 三期 group/layout 画布作用域最小形 ----
  nodeSize(node: CanvasNode) {
    const style = (node as any).style && typeof (node as any).style === "object" ? (node as any).style : {};
    const width = Number.parseFloat(String(style.width ?? "")) || 360;
    const height = Number.parseFloat(String(style.height ?? "")) || 280;
    return { width, height };
  }

  absolutePosition(canvas: CanvasRef, node: CanvasNode) {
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

  groupKeyOf(node: CanvasNode) {
    return nodeKey(node) || `group/${nodeLabel(node) || node.id.slice(0, 8)}`;
  }

  async commandGroupList(args: Args) {
    const refs = await this.listCanvasRefs();
    const wanted = flag(args, "canvas");
    const selected = wanted ? [this.pickCanvas(refs, args)] : refs;
    return {
      groups: selected.flatMap(ref => ref.canvas.nodes
        .filter(node => node.type === "canvasGroup")
        .map(node => ({
          key: this.groupKeyOf(node), id: node.id, canvas: ref.name, label: nodeLabel(node),
          position: node.position, size: this.nodeSize(node),
          members: ref.canvas.nodes.filter(entry => (entry as any).parentNode === node.id)
            .map(entry => nodeKey(entry) || entry.id),
        }))),
      hint: "group create --key E01/ --name <组名> 建组；group dissolve --key group/<组名> --yes 解组",
    };
  }

  async commandGroupCreate(args: Args) {
    const selectors = keySelectors(args);
    const name = (flag(args, "name") ?? "").trim();
    if (!selectors.length || !name) {
      throw new CliError("PARAM_INVALID", "group create 须 --key <节点key或前缀> --name <组名>", "未扣费；例 group create --key E01/ --name 第1集分镜", 2, true);
    }
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") });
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
    if (this.allNodes(refs).some(item => item.key === groupKey)) {
      throw new CliError("PARAM_INVALID", `组 key 已存在：${groupKey}`, "未扣费；换组名，或 group list 看现有组", 2, true);
    }
    const bounds = items.reduce((acc, item) => {
      const pos = this.absolutePosition(canvas, item.node);
      const size = this.nodeSize(item.node);
      return {
        minX: Math.min(acc.minX, pos.x), minY: Math.min(acc.minY, pos.y),
        maxX: Math.max(acc.maxX, pos.x + size.width), maxY: Math.max(acc.maxY, pos.y + size.height),
      };
    }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
    const parentNode = parents[0] ?? undefined;
    const parent = parentNode ? canvas.canvas.nodes.find(node => node.id === parentNode) : undefined;
    const parentPos = parent ? this.absolutePosition(canvas, parent) : { x: 0, y: 0 };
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
      const pos = this.absolutePosition(canvas, item.node);
      (item.node as any).parentNode = groupId;
      item.node.position = { x: pos.x - groupPos.x, y: pos.y - groupPos.y };
      (item.node as any).expandParent = false;
      delete (item.node as any).extent;
    }
    const firstIndex = canvas.canvas.nodes.findIndex(node => memberIds.has(node.id));
    canvas.canvas.nodes.splice(firstIndex < 0 ? canvas.canvas.nodes.length : firstIndex, 0, groupNode);
    await this.writeCanvases([canvas]);
    return { ...plan, dryRun: false, id: groupId, hint: "group list 回读；layout arrange --key group/<组名> 组内排版" };
  }

  async commandGroupDissolve(args: Args) {
    const key = keySelectors(args)[0] ?? "";
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, [key], { includeRefs: true });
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
    const groupPos = this.absolutePosition(canvas, item.node);
    const grandParent = (item.node as any).parentNode as string | undefined;
    const grandParentNode = grandParent ? canvas.canvas.nodes.find(node => node.id === grandParent) : undefined;
    const grandPos = grandParentNode ? this.absolutePosition(canvas, grandParentNode) : { x: 0, y: 0 };
    for (const member of members) {
      const pos = this.absolutePosition(canvas, member);
      if (grandParent) (member as any).parentNode = grandParent;
      else delete (member as any).parentNode;
      member.position = { x: pos.x - grandPos.x, y: pos.y - grandPos.y };
      (member as any).expandParent = false;
      delete (member as any).extent;
    }
    canvas.canvas.nodes = canvas.canvas.nodes.filter(node => node.id !== item.node.id);
    await this.writeCanvases([canvas]);
    return { key, canvas: canvas.name, dissolved: true, members: members.map(node => nodeKey(node) || node.id), hint: "group list 回读确认" };
  }

  layoutTargets(refs: CanvasRef[], args: Args) {
    const selectors = keySelectors(args);
    if (!selectors.length) {
      throw new CliError("PARAM_INVALID", "layout 须 --key <节点key或前缀> 或 --key group/<组名>", "未扣费；例 layout arrange --key E01/ --cols 4", 2, true);
    }
    const items = this.selectNodes(refs, selectors, { includeRefs: hasFlag(args, "refs") });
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

  async commandLayoutArrange(args: Args) {
    const refs = await this.listCanvasRefs();
    const { canvas, items, inGroup } = this.layoutTargets(refs, args);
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
      await this.writeCanvases([canvas]);
    }
    return {
      dryRun: hasFlag(args, "dry-run"), canvas: canvas.name, inGroup, cols, count: sorted.length, plan,
      hint: hasFlag(args, "dry-run") ? "dry-run 未写画布；去掉 --dry-run 真排版" : "canvas get 回读位置",
    };
  }

  async commandLayoutAlign(args: Args) {
    const refs = await this.listCanvasRefs();
    const { canvas, items, inGroup } = this.layoutTargets(refs, args);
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
      await this.writeCanvases([canvas]);
    }
    return {
      dryRun: hasFlag(args, "dry-run"), canvas: canvas.name, inGroup, axis, target, count: items.length, plan,
      hint: hasFlag(args, "dry-run") ? "dry-run 未写画布；去掉 --dry-run 真对齐" : "canvas get 回读位置",
    };
  }

  async readLog(): Promise<any[]> {
    try {
      const text = await readFile(this.logPath(), "utf8");
      return text.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    } catch {
      return [];
    }
  }

  async execute(argv: string[], stdinText = ""): Promise<CliEnvelope> {
    const invocationId = randomUUID();
    const commandName = argv.slice(0, 2).join(" ") || "help";
    const startedAt = new Date().toISOString();
    let envelope: CliEnvelope;
    try {
      // help 是 agent 学习面：任何位置的 --help/--help=true/-h 只回帮助，绝不执行命令
      //（batch --help 不挂 stdin）；--help=false 明确不看帮助、按正常命令执行。
      const helpWords = argv[0] === "help" ? argv.slice(1) : argv;
      const helpCommand = findCliCommand(helpWords.filter(word => !["--help", "--help=true", "-h"].includes(word)));
      if (!argv.length || argv[0] === "help"
        || argv.some(word => ["--help", "--help=true", "-h"].includes(word))) {
        const group = helpWords[0] && cliCommands.some(command => command.path[0] === helpWords[0]) ? helpWords[0] : undefined;
        const exact = helpCommand && helpCommand.rest.length === 0 ? helpCommand.command : null;
        envelope = this.ok(invocationId, "help", { help: exact ? cliCommandHelp(exact) : cliHelpText(group) });
      } else {
        const found = findCliCommand(argv);
        if (!found) {
          throw new CliError("PARAM_INVALID", `未知命令：${argv.join(" ")}`, "未扣费；跑 toonflow --help 看工作流地图", 2, true);
        }
        const args = parseArgs(found.rest, found.command);
        validateArgs(found.command, args);
        const path = found.command.path.join(" ");
        // 权限分级: 同一个CLI不等于同一权限。批准报价/调预算/决策拍板只有外部真人入口,
        // 画布agent不能自批自涨(设计: agent无权调高自己上限、报价两轮关口)。
        if (this.actor === "canvas-agent" && ["credit approve", "decision resolve"].includes(path)) {
          throw new CliError("PERMISSION_DENIED", `画布 agent 无权执行 ${path}`, "未扣费; 等 song/外部入口批准后再继续", 3, false);
        }
        if (this.actor === "canvas-agent" && ["asset confirm", "asset main"].includes(path)) {
          throw new CliError("PERMISSION_DENIED", `画布 agent 无权执行 ${path}（不得自确认/自选主图）`, "未扣费; 等 song/外部入口确认/选图后再继续", 3, false);
        }
        if (this.actor === "canvas-agent" && path === "qc verdict" && hasFlag(args, "pass")) {
          throw new CliError("PERMISSION_DENIED", "画布 agent 无权自判 QC pass（fail 可记录）", "未扣费; QC pass 由 song/外部入口看图判定", 3, false);
        }
        if (this.actor === "canvas-agent" && ["asset delete", "library delete"].includes(path)) {
          throw new CliError("PERMISSION_DENIED", "画布 agent 无权删除素材", "未扣费; 删除由 song/外部入口执行", 3, false);
        }
        if (this.actor === "canvas-agent" && path === "canvas settings" && ["budget-credits", "budget-rh", "budget-local"].some(name => flag(args, name) !== undefined)) {
          throw new CliError("PERMISSION_DENIED", "画布 agent 无权调高预算上限", "未扣费; 预算由 song/外部入口设置", 3, false);
        }
        let data: unknown;
        switch (path) {
          case "version": data = { cliVersion, protocolVersion: cliProtocolVersion, commands: cliCommands.length }; break;
          case "status": data = await this.commandStatus(); break;
          case "init": data = { workspace: this.cwd, bound: true, hint: "客户端把 server/workspace 写 .toonflow/config.json" }; break;
          case "canvas list": data = await this.commandCanvasList(); break;
          case "canvas get": data = await this.commandCanvasGet(args); break;
          case "canvas create": data = await this.commandCanvasCreate(args); break;
          case "canvas settings": data = await this.commandCanvasSettings(args); break;
          case "key assign": data = await this.commandKeyAssign(args); break;
          case "node list": data = await this.commandNodeList(args); break;
          case "node get": data = await this.commandNodeGet(args); break;
          case "node create": data = await this.commandNodeCreate(args); break;
          case "node update": data = await this.commandNodeUpdate(args); break;
          case "node delete": data = await this.commandNodeDelete(args); break;
          case "node search": data = await this.commandNodeSearch(args); break;
          case "node download": data = await this.commandNodeDownload(args); break;
          case "batch": data = await this.commandBatch(args, stdinText); break;
          case "ref create": data = await this.commandRefCreate(args); break;
          case "ref list": data = await this.commandRefList(args); break;
          case "ref relationships": data = await this.commandRefRelationships(args); break;
          case "ref refresh": data = await this.commandRefRefresh(args); break;
          case "ref unlink": data = await this.commandRefUnlink(args); break;
          case "ref dissolve": data = await this.commandRefDissolve(args); break;
          case "edge sync": data = await this.commandEdgeSync(args); break;
          case "edge create": data = await this.commandEdgeCreate(args, false); break;
          case "edge delete": data = await this.commandEdgeCreate(args, true); break;
          case "resource upload": data = await this.commandResourceUpload(args); break;
          case "credit estimate": data = await this.commandEstimate(args); break;
          case "credit approve": data = await this.commandApprove(args); break;
          case "credit get": {
            const state = await this.readState();
            data = { budgets: state.budgets, usage: state.usage, runs: state.runs.length };
            break;
          }
          case "credit runs": data = { runs: (await this.readState()).runs }; break;
          case "node run": data = await this.commandRun(args); break;
          case "node result": data = await this.commandResult(args); break;
          case "node reset": data = await this.commandReset(args); break;
          case "node tool list": data = await this.commandNodeToolList(args); break;
          case "node tool run": data = await this.commandNodeToolRun(args); break;
          case "asset list": data = (hasFlag(args, "library") || flag(args, "query") !== undefined)
            ? await this.commandAssetList(args) : await this.commandAssetEntities(args); break;
          case "asset expect": data = await this.commandAssetExpect(args); break;
          case "asset completeness": data = await this.commandAssetCompleteness(args); break;
          case "asset reconcile": data = await this.commandAssetReconcile(args); break;
          case "asset get": data = await this.commandAssetGet(args); break;
          case "asset build": data = await this.commandAssetBuild(args); break;
          case "asset confirm": data = await this.commandAssetConfirm(args); break;
          case "asset main": data = await this.commandAssetMain(args); break;
          case "asset derive": data = await this.commandAssetDerive(args); break;
          case "qc verdict": data = await this.commandQcVerdict(args); break;
          case "qc list": data = await this.commandQcList(args); break;
          case "asset import": data = await this.commandAssetImport(args); break;
          case "library list": data = await this.commandAssetList(args); break;
          case "library import": data = await this.commandAssetImport(args); break;
          case "asset read": case "library read": data = await this.commandAssetRead(args); break;
          case "asset create": case "library create": data = await this.commandAssetCreate(args); break;
          case "asset update": case "library update": data = await this.commandAssetUpdate(args); break;
          case "asset mkdir": case "library mkdir": data = await this.commandAssetMkdir(args); break;
          case "asset move": case "library move": data = await this.commandAssetMove(args); break;
          case "asset delete": case "library delete": data = await this.commandAssetDelete(args); break;
          case "skill create": data = await this.commandSkillWrite(args, true); break;
          case "skill update": data = await this.commandSkillWrite(args, false); break;
          case "skill list": data = await this.commandSkillList(); break;
          case "skill get": data = await this.commandSkillGet(args); break;
          case "model list": data = await this.commandModelList(args); break;
          case "model describe": data = await this.commandModelDescribe(args); break;
          case "decision create": data = await this.commandDecisionCreate(args); break;
          case "decision resolve": data = await this.commandDecisionResolve(args); break;
          case "decision get": {
            const state = await this.readState();
            const decision = state.decisions[args.positional[0] ?? ""];
            if (!decision) throw new CliError("TARGET_NOT_FOUND", "决策不存在", "未扣费；log list 查记录", 2, true);
            data = decision;
            break;
          }
          case "log list": {
            const dispatch = flag(args, "dispatch");
            const limit = Math.min(Number(flag(args, "limit") ?? 50) || 50, 500);
            const entries = (await this.readLog()).filter(entry => !dispatch || entry.dispatchId === dispatch);
            data = { total: entries.length, entries: entries.slice(-limit) };
            break;
          }
          case "log get": {
            const entry = (await this.readLog()).find(item => item.invocationId === args.positional[0]);
            if (!entry) throw new CliError("TARGET_NOT_FOUND", "日志不存在", "未扣费；log list 查 invocationId", 2, true);
            data = entry;
            break;
          }
          case "schema get": {
            const wanted = args.positional.join(" ");
            const command = cliCommands.find(entry => entry.path.join(" ") === wanted);
            if (!command) throw new CliError("TARGET_NOT_FOUND", `命令不存在：${wanted}`, "未扣费；schema get 后跟完整命令，如 schema get node create", 2, true);
            data = {
              ...command, flags: commandFlags(command), maxPositional: command.maxPositional ?? 0,
              help: cliCommandHelp(command),
              envelope: "{status,data,error,context,nextActions}", exitCodes: "0成功 2参数 3需确认 4预算 5拒绝未扣费 6结果不确定",
            };
            break;
          }
          case "agent status": {
            const dispatchId = args.positional[0] ?? flag(args, "dispatch");
            if (!dispatchId) throw new CliError("PARAM_INVALID", "agent status 须 dispatch_id", "未扣费；派单时客户端会打印 dispatchId，log list --dispatch <id> 查日志", 2, true);
            const entries = (await this.readLog()).filter(entry => entry.dispatchId === dispatchId);
            const state = await this.readState();
            const dispatch = state.dispatches?.[dispatchId] ?? null;
            data = {
              dispatchId, found: !!dispatch || entries.length > 0,
              budget: dispatch?.budget ?? null,
              usedCredits: dispatch?.usedByCurrency?.credits ?? dispatch?.usedCredits ?? 0,
              usedByCurrency: { rhCoins: 0, localSeconds: 0, ...(dispatch?.usedByCurrency ?? {}),
                credits: dispatch?.usedByCurrency?.credits ?? dispatch?.usedCredits ?? 0 },
              usedCalls: dispatch?.usedCalls ?? 0,
              createdAt: dispatch?.createdAt ?? null,
              calls: entries.length, entries,
              ...(dispatch || entries.length ? {} : { hint: "无此派单记录：dispatchId 来自 agent dispatch 输出，旧派单（登记机制上线前）查不到" }),
            };
            break;
          }
          case "frames": data = await this.commandFrames(args); break;
          case "compose": data = await this.commandCompose(args); break;
          case "script register": data = await this.commandScriptRegister(args); break;
          case "storyboard register": data = await this.commandScriptRegister(args, true); break;
          case "script get": case "storyboard get": data = await this.commandScriptGet(args); break;
          case "script list": case "storyboard list": data = await this.commandScriptList(); break;
          case "voice list": data = await this.commandVoiceList(args); break;
          case "voice assign": data = await this.commandVoiceAssign(args); break;
          case "voice run": data = await this.commandVoiceRun(args); break;
          case "group list": data = await this.commandGroupList(args); break;
          case "group create": data = await this.commandGroupCreate(args); break;
          case "group dissolve": data = await this.commandGroupDissolve(args); break;
          case "layout arrange": data = await this.commandLayoutArrange(args); break;
          case "layout align": data = await this.commandLayoutAlign(args); break;
          case "agent dispatch":
            throw new CliError("PARAM_INVALID", "agent dispatch 由 CLI 客户端调 /api/agent 执行，服务端事务层不自派单",
              "未扣费；外部用 toonflow agent dispatch --prompt-file task.md --budget 300", 2, false);
          default:
            throw new CliError("PARAM_INVALID", `命令未实现：${path}`, "未扣费；跑 toonflow --help", 2, false);
        }
        envelope = this.ok(invocationId, path, data);
      }
    } catch (error) {
      if (error instanceof CliError) {
        envelope = {
          status: "error", data: null,
          error: { code: error.code, message: error.message, hint: error.hint, details: error.details, retryable: error.retryable, submitted: error.submitted },
          context: { command: commandName, invocationId, workspace: this.cwd, actor: this.actor },
          nextActions: error.code === "SUBMISSION_UNKNOWN" || error.code === "GUARD_RUNNING"
            ? [{ argv: ["node", "result", "--all-running"], reason: "只查不重提" }]
            : error.code === "QUOTE_STALE"
              ? [{ argv: ["credit", "estimate", "--all-pending"], reason: "重新报价" }]
              : error.code === "NO_REFERENCE"
                ? [{ argv: ["ref", "create", "--from", "<资产key>", "--to", "<镜头key>"], reason: "先连资产图参考" }]
                : error.code === "TARGET_NOT_FOUND"
                  ? [{ argv: ["canvas", "get"], reason: "看全部 key" }]
                  : [],
          exitCode: error.exitCode,
        };
      } else {
        const message = error instanceof Error ? error.message : String(error);
        envelope = {
          status: "error", data: null,
          error: { code: "INTERNAL", message, hint: "是否扣费未知时先 node result 续查，绝不重提；log get 回放本次调用", retryable: false, submitted: false },
          context: { command: commandName, invocationId, workspace: this.cwd, actor: this.actor },
          nextActions: [], exitCode: 5,
        };
      }
    }
    await this.appendLog({
      invocationId, at: startedAt, actor: this.actor, dispatchId: this.dispatchId ?? null,
      argv, status: envelope.status, exitCode: envelope.exitCode,
      errorCode: envelope.error?.code ?? null,
    });
    return envelope;
  }

  ok(invocationId: string, command: string, data: unknown): CliEnvelope {
    return {
      status: "success", data, error: null,
      context: { command, invocationId, workspace: this.cwd, actor: this.actor },
      nextActions: this.nextActionsFor(command, data), exitCode: 0,
    };
  }

  nextActionsFor(command: string, data: any): CliEnvelope["nextActions"] {
    switch (command) {
      case "canvas get": {
        const noKey = (data?.canvases ?? []).reduce((sum: number, canvas: any) => sum + (canvas.noKey?.length ?? 0), 0);
        return noKey
          ? [{ argv: ["key", "assign", "--auto", "--dry-run"], reason: `${noKey} 个节点无 key，先预览补 key` }]
          : [{ argv: ["credit", "estimate", "--all-pending"], reason: "key 已清零，可报价待生成节点" }];
      }
      case "key assign":
        return data?.unassigned?.length
          ? [{ argv: ["canvas", "get"], reason: "仍有未分配节点，看 noKey 清单后 key assign --id <id> --key <key> 手动补" }]
          : [{ argv: ["canvas", "get"], reason: "回读验证 key 清零" }];
      case "batch":
        return data?.dryRun
          ? [{ argv: ["batch"], reason: "dry-run 通过，去掉 --dry-run 真跑同一 batch" }]
          : [{ argv: ["credit", "estimate", "--all-pending"], reason: "节点已建，报价待生成范围" }];
      case "credit estimate":
        return data?.quoteToken
          ? [{ argv: ["credit", "approve", data.quoteToken], reason: "报价两轮：批准后才能 run", requiresApproval: true }]
          : [];
      case "credit approve":
        return [{ argv: ["node", "run", "--quote-token", data?.quoteToken ?? "<token>"], reason: "已批准，提交生成" }];
      case "node run":
        return [{ argv: ["node", "result", "--all-running"], reason: "续查生成结果，只查不重提" }];
      case "node result":
        return data?.running
          ? [{ argv: ["node", "result", "--all-running", "--wait", "480"], reason: "仍在生成，继续续查绝不重提" }]
          : [{ argv: ["credit", "get"], reason: "全部终态，核对账本用量" }];
      case "ref create":
        return [{ argv: ["edge", "sync", "--dry-run"], reason: "校验引用连线与顺序" }];
      case "edge sync":
        return [{ argv: ["canvas", "get"], reason: "回读画布全貌" }];
      case "status":
        return [{ argv: ["canvas", "list"], reason: "看画布清单" }];
      case "ref list":
        return [{ argv: ["edge", "sync", "--dry-run"], reason: "校验引用连线与过期状态" }];
      case "asset completeness": {
        const firstGap = data?.firstGap
          ?? (data?.entities ?? []).flatMap((entry: any) => entry.variants ?? [])
            .find((variant: any) => variant.gaps?.length);
        return firstGap
          ? [{ argv: firstGap.next, reason: `${firstGap.key} 缺口：${firstGap.reason ?? firstGap.gaps[0].reason}` }]
          : [{ argv: ["credit", "estimate", "--all-pending"], reason: "资产全合格，可报价待生成" }];
      }
      case "asset reconcile":
        return [{ argv: ["asset", "completeness"], reason: "对账后看完整度三栏缺口" }];
      case "asset expect":
      case "asset list":
        return [{ argv: ["asset", "completeness"], reason: "看完整度三栏缺口" }];
      case "asset build":
      case "asset derive":
        return [{ argv: ["asset", "confirm", "--key", data?.key ?? "<变体key>"], reason: "设定确认（外部入口）后才能报价生成", requiresApproval: true }];
      case "asset confirm":
        return [{ argv: ["credit", "estimate", "--key", data?.confirmed?.[0]?.key ?? "cast/"], reason: "已确认，报价生成" }];
      case "qc verdict":
        return data?.qc?.verdict === "pass"
          ? [{ argv: ["asset", "main", "--key", data.key, "--candidate", String(data.qc.candidate), "--reason", "<选图理由>"], reason: "QC pass 后选主图记理由（外部入口）", requiresApproval: true }]
          : [{ argv: ["asset", "completeness"], reason: "QC fail 已标待完善，看缺口" }];
      case "asset main":
        return [{ argv: ["asset", "completeness"], reason: "主图已选，看完整度与入库状态" }];
      case "asset get":
        return [{ argv: ["asset", "completeness"], reason: "看完整度三栏" }];
      case "ref relationships":
      case "ref refresh":
      case "ref unlink":
      case "ref dissolve":
        return [{ argv: ["ref", "list"], reason: "回读引用清单" }];
      case "node create":
      case "node update":
        return [{ argv: ["credit", "estimate", "--all-pending"], reason: "报价待生成范围" }];
      case "canvas list":
        return [{ argv: ["canvas", "get"], reason: "看画布全貌与无 key 清单" }];
      case "frames":
        return [{ argv: ["qc", "verdict", "--key", "<变体key>", "--pass", "--reason", "<看图理由>"], reason: "审片拼图已出，QC 结论回写", requiresApproval: true }];
      case "compose":
        return [{ argv: ["frames", "--file", data?.out ?? "out/compose.mp4", "--out", "review/compose.png"], reason: "抽帧审成片接缝" }];
      case "script register":
      case "storyboard register":
        return [{ argv: ["script", "get", "--episode", data?.episode ?? "E01"], reason: "看本集完整度联动" }];
      case "script get":
      case "storyboard get":
        return [{ argv: ["asset", "completeness"], reason: "补引用资产缺口" }];
      case "voice assign":
      case "voice list":
        return [{ argv: ["asset", "completeness"], reason: "看音色缺口计数" }];
      case "group create":
      case "group dissolve":
        return [{ argv: ["group", "list"], reason: "回读分组" }];
      case "layout arrange":
      case "layout align":
        return [{ argv: ["canvas", "get"], reason: "回读画布位置" }];
      case "credit get":
      case "credit runs":
        return [{ argv: ["log", "list"], reason: "审计日志回放" }];
      default:
        return [{ argv: ["canvas", "get"], reason: "回读画布全貌" }];
    }
  }
}

function safeParseMode(raw: unknown) {
  try { return JSON.parse(String(raw)); } catch { return raw; }
}

/** 派单登记：服务端在 /api/agent 入口创建 dispatch 记录，预算（三币种）绑 CLI 路径。
 * agent 工具在进程内带 dispatchId 认 canvas-agent 身份；HTTP CLI 入口一律 external-ai，
 * 不再有从未下发过的派单令牌死代码。
 * 带预算的派单同时进进程内活跃表：浏览器桥生成（前端节点工具→/ai/media/generate，
 * 请求本身不带 dispatchId）按工作区绑到活跃派单核对/记账，派单结束即摘除；
 * 进程重启活跃表自然清空，不留僵尸预算。 */
const activeDispatches = new Map<string, Map<string, DispatchBudget>>();
export async function registerDispatch(cwd: string, dispatchId: string, budget?: DispatchBudget) {
  const service = new CliService(cwd, "external-ai", dispatchId);
  await service.updateState(state => {
    state.dispatches[dispatchId] = {
      budget: budget ?? null, usedCredits: 0,
      usedByCurrency: { credits: 0, rhCoins: 0, localSeconds: 0 }, usedCalls: 0,
      createdAt: new Date().toISOString(),
    };
  });
  if (budget) {
    const byId = activeDispatches.get(cwd) ?? new Map<string, DispatchBudget>();
    byId.set(dispatchId, budget);
    activeDispatches.set(cwd, byId);
  }
  await service.appendLog({
    invocationId: randomUUID(), at: new Date().toISOString(), actor: "external-ai",
    dispatchId, argv: ["agent", "dispatch"], status: "success", exitCode: 0, errorCode: null,
    budget: budget ?? null,
  });
}

export function finishDispatch(cwd: string, dispatchId: string) {
  const byId = activeDispatches.get(cwd);
  if (!byId) return;
  byId.delete(dispatchId);
  if (!byId.size) activeDispatches.delete(cwd);
}

export async function executeCli(cwd: string, argv: string[], options: { actor?: string; dispatchId?: string; stdinText?: string } = {}) {
  return new CliService(cwd, options.actor ?? "external-ai", options.dispatchId).execute(argv, options.stdinText ?? "");
}

export type BrowserGenerationCharge = { currency: CliCurrency; amount: number; dispatchIds: string[] };

/** 浏览器桥生成与 CLI 同一预算管线：
 * - 工作区有活跃带预算派单时绑派单预算（未设上限币种按 0、maxCalls 同计，
 *   多派单并行逐个核对并逐个记账，防并行绕过；期间人工点击也计入派单，fail-closed）；
 * - 全局 budgets 设了上限同样核对；两者任一在场时无法估价一律拦截不扣费；
 * - 无派单无全局上限（人工手动生成）放行，能估价则记账进 usage 账本。 */
export async function assertBrowserGenerationAllowed(
  cwd: string,
  mediaType: "image" | "video" | "audio",
  request: Record<string, unknown>,
  nodeId?: string,
  canvasPath?: string,
): Promise<BrowserGenerationCharge | null> {
  const service = new CliService(cwd, "human-browser");
  const state = await service.readState();
  const settings = state.settings[canvasPath ?? "_workspace"] ?? state.settings._workspace ?? {};
  // 浏览器点生成与 CLI 同一质量门禁（能定位节点时）：
  // 资产图生成须规范过+设定已确认（QC/主图在生成候选之后，不在此前置）；
  // 视频引用资产须 qualified（规范/确认/QC pass/主图全齐），未合格拦截不扣费。
  if (nodeId && canvasPath) {
    const refs = await service.listCanvasRefs();
    const ref = refs.find(entry => entry.id === canvasPath || entry.name === canvasPath);
    const node = ref?.canvas.nodes.find(entry => entry.id === nodeId);
    if (ref && node) {
      const item: NodeRef = { canvas: ref, node, key: nodeKey(node) };
      if (mediaType === "image" && parseAssetKey(item.key)) {
        const prompt = typeof request.prompt === "string" && request.prompt.trim()
          ? request.prompt : String(node.data?.prompt ?? "");
        const issues = assetPromptIssues(item.key, prompt);
        if (issues.length) {
          throw Object.assign(new Error(`PARAM_INVALID：${item.key} 资产规范不合格，已拦截不扣费：${issues.join("；")}（用 CLI asset build 程序拼装）`),
            { status: 400, code: "PARAM_INVALID" });
        }
        const record = state.assets.variants[item.key];
        if (!record?.confirm || record.confirm.promptHash !== service.assetConfirmHash(item, record)) {
          throw Object.assign(new Error(`PRECONDITION_FAILED：${item.key} 设定未确认或确认后改词，已拦截不扣费（外部入口 asset confirm --key ${item.key} 后再生成）`),
            { status: 400, code: "PRECONDITION_FAILED" });
        }
      }
      if (mediaType === "video") {
        const referenced = service.referencedAssetKeys(refs, item);
        const unqualified = referenced
          .map(key => service.assetStatus(refs, state, key))
          .filter(status => !status.qualified);
        if (unqualified.length) {
          throw Object.assign(new Error(`QC_FAILED：${item.key || nodeId} 引用的资产未合格，禁止视频生成，已拦截不扣费：${unqualified.map(status => `${status.key}（${status.gaps.map(gap => gap.reason).join("；")}）`).join("；")}`),
            { status: 400, code: "QC_FAILED" });
        }
        const incoming = service.incomingEdges(ref, nodeId);
        const declaredRefs = Array.isArray(node.data?.cliRefs) ? node.data.cliRefs.length : 0;
        if (!incoming.length && (settings.requireVideoReference || declaredRefs > 0)) {
          throw Object.assign(new Error("NO_REFERENCE：视频节点零参考（已声明引用但无入边，或项目要求视频参考），已拦截不扣费（与 CLI 同一门禁）"), { status: 400, code: "NO_REFERENCE" });
        }
      }
    }
  }
  const currency = currencyOf(String(request.providerId ?? ""), String(request.modelId ?? ""));
  const cap = state.budgets[currency];
  const active = [...(activeDispatches.get(cwd) ?? new Map<string, DispatchBudget>())]
    .filter(([dispatchId]) => state.dispatches?.[dispatchId]?.budget);
  let amount: number | undefined;
  try {
    const quote = await getMediaPrice(cwd, mediaType, request as never);
    amount = (quote as any)?.totalAmount;
  } catch { amount = undefined; }
  if (amount === undefined) {
    if (cap !== undefined || active.length) {
      throw Object.assign(new Error("BUDGET_EXCEEDED：无法估价，不能核对预算上限（全局/派单），已拦截不扣费；先给模型补单价或等派单结束"), { status: 402, code: "BUDGET_EXCEEDED" });
    }
    return null;
  }
  if (cap !== undefined && (state.usage[currency] ?? 0) + amount > cap) {
    throw Object.assign(new Error(`BUDGET_EXCEEDED：${currency} 已用 ${state.usage[currency] ?? 0} + 本次 ${amount} > 全局上限 ${cap}，已拦截不扣费`),
      { status: 402, code: "BUDGET_EXCEEDED" });
  }
  for (const [dispatchId, budget] of active) {
    const record = state.dispatches[dispatchId];
    const dispatchCap = budget[dispatchBudgetCaps[currency]] ?? 0;
    const used = record.usedByCurrency?.[currency] ?? (currency === "credits" ? record.usedCredits ?? 0 : 0);
    if (used + amount > dispatchCap) {
      throw Object.assign(new Error(`BUDGET_EXCEEDED：派单 ${dispatchId} ${currency} 已用 ${used} + 本次 ${amount} > 派单上限 ${dispatchCap}，已拦截不扣费（浏览器桥生成绑派单预算；RH 模型须派单给 --budget-rh）`),
        { status: 402, code: "BUDGET_EXCEEDED" });
    }
    if (budget.maxCalls !== undefined && (record.usedCalls ?? 0) + 1 > budget.maxCalls) {
      throw Object.assign(new Error(`BUDGET_EXCEEDED：派单 ${dispatchId} 生成调用已用 ${record.usedCalls ?? 0}，达上限 ${budget.maxCalls}，已拦截不扣费`),
        { status: 402, code: "BUDGET_EXCEEDED" });
    }
  }
  return { currency, amount, dispatchIds: active.map(([dispatchId]) => dispatchId) };
}

export async function recordBrowserGenerationUsage(cwd: string, charge: BrowserGenerationCharge | null, label: string) {
  if (!charge) return;
  const service = new CliService(cwd, "human-browser");
  await service.updateState(state => {
    state.usage[charge.currency] = (state.usage[charge.currency] ?? 0) + charge.amount;
    for (const dispatchId of charge.dispatchIds) {
      const record = state.dispatches?.[dispatchId];
      if (!record) continue;
      record.usedByCurrency = { credits: record.usedCredits ?? 0, rhCoins: 0, localSeconds: 0, ...(record.usedByCurrency ?? {}) };
      record.usedByCurrency[charge.currency] = (record.usedByCurrency[charge.currency] ?? 0) + charge.amount;
      record.usedCredits = record.usedByCurrency.credits ?? 0;
      record.usedCalls = (record.usedCalls ?? 0) + 1;
    }
    state.runs.push({
      at: new Date().toISOString(), actor: charge.dispatchIds.length ? "browser-bridge-dispatch" : "human-browser",
      dispatchId: charge.dispatchIds[0] ?? null, dispatchIds: charge.dispatchIds,
      keys: [label], totals: { [charge.currency]: charge.amount },
    });
  });
}
