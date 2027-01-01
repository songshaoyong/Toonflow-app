import { createHash } from "node:crypto";
import { commandFlags, type CliCommand } from "./registry";

// CLI 共享层：类型/错误/参数解析/key 与资产规范纯函数。service 与各域文件共用，
// 域文件只依赖这里 + CliService 类型，不互相 import（防循环与越改越差）。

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

export type CanvasNode = { id: string; type?: string; label?: unknown; position: { x: number; y: number }; selected?: boolean; data: Record<string, any>; [key: string]: unknown };
export type CanvasEdge = { id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null; [key: string]: unknown };
export type CanvasFile = { toonflowCanvas: true; nodes: CanvasNode[]; edges: CanvasEdge[]; viewport: { x: number; y: number; zoom: number } };
export type CanvasRef = { id: string; name: string; canvas: CanvasFile; revision: string };
export type NodeRef = { canvas: CanvasRef; node: CanvasNode; key: string };

export type CliState = {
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
  // 已生成基线：key → 生成时 v3 配置哈希 + 产物标识（taskId/产物路径）。
  // 存 cliState 而非只靠节点 cliConfigHash：存量 v2 哈希是生成前全字段哈希，
  // 生成后执行器规范化（size ""→"2K"）+ 入库标注（assetLibraryStatus/Path）
  // 必然漂移，无法复算；基线在 estimate 时为存量已生成节点一次性建立
  // （当前配置视为生成配置，安全方向不重报），之后改词/改参哈希不等才 pending。
  generatedBaselines: Record<string, { hash: string; outputId: string; at: string; source: string }>;
};

export class CliError extends Error {
  code: string; hint: string; exitCode: number; retryable: boolean; submitted: boolean; details?: unknown;
  constructor(code: string, message: string, hint: string, exitCode = 2, retryable = false, submitted = false, details?: unknown) {
    super(message);
    this.code = code; this.hint = hint; this.exitCode = exitCode; this.retryable = retryable; this.submitted = submitted; this.details = details;
  }
}

export const reservedDirectories = new Set(["assets", ".agent", ".toonflowpresence", ".toonflow"]);
export const generationTypes: Record<string, "image" | "video" | "audio"> = {
  "remote-imageGenerationNode": "image",
  "remote-videoGenerationNode": "video",
  "remote-audioGenerationNode": "audio",
};
export const createTypeMap: Record<string, string> = {
  image: "remote-imageGenerationNode", role: "remote-imageGenerationNode", scene: "remote-imageGenerationNode",
  prop: "remote-imageGenerationNode", video: "remote-videoGenerationNode", audio: "remote-audioGenerationNode",
  text: "remote-textNode", imageNode: "remote-imageNode",
};

export function hashText(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// 长文本默认截断（--full 时 execute 层不截断信封；摘要层始终给短版，node get 的 data 是全量）。
export function truncateText(text: string, limit = 500) {
  return text.length > limit ? `${text.slice(0, limit)}…[截断 ${text.length - limit} 字，node get 看全量]` : text;
}

// bool flag 统一解析（服务端/客户端/batch 行同一语义）：
// --yes 与 --yes=true 生效；--yes=false 明确不生效（绝不能当真删/真放行）；
// --yes=<其他值> 在 validateArgs 报错。bool 不吞位置参数（--yes <id> 的 id 仍是位置参数）。
// value flag 缺值用哨兵标记，与合法值 "true" 区分（如 --prompt true 不误报缺值）。
export const missingFlagValue = "\u0000missing";
export const boolFlagNames = new Set(["json", "help", "full", "dry-run", "yes", "auto", "config", "refs",
  "all-pending", "all-running", "force", "allow-no-ref", "allow-unknown-price", "require-video-reference",
  "pass", "fail", "library", "remove", "allow-anchor-only"]);
export function parseArgs(rest: string[], command?: CliCommand) {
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

export type Args = ReturnType<typeof parseArgs>;

// 未知 flag/多余位置参数/bool 非法值一律报错：花钱命令绝不因拼错 flag 静默真跑（如 run --dryrun、--yes=maybe）。
export function validateArgs(command: CliCommand, args: Args) {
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

export const flag = (args: Args, name: string) => args.flags.get(name)?.at(-1);
export const flagAll = (args: Args, name: string) => args.flags.get(name) ?? [];
// =false 不生效：以最后一个值为准（--yes --yes=false 不删，--yes=false --yes 才删）。
export const hasFlag = (args: Args, name: string) => flag(args, name) === "true";
export const keySelectors = (args: Args) => flagAll(args, "key").flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);

export function nodeKey(node: CanvasNode) {
  return typeof node.data?.cliKey === "string" ? node.data.cliKey : "";
}
export function nodeLabel(node: CanvasNode) {
  return typeof node.data?.label === "string" ? node.data.label : typeof node.label === "string" ? node.label : node.id;
}
export function nodeStatus(node: CanvasNode) {
  const task = node.data?.mediaTask as Record<string, any> | undefined;
  if (task && ["submitting", "running"].includes(String(task.state))) return "running";
  if (task?.state === "failed") return "failed";
  const outputs = node.data?.outputs && typeof node.data.outputs === "object" ? node.data.outputs : {};
  if (Object.keys(outputs).length) return task?.state === "succeeded" ? "succeeded" : "ready";
  return generationTypes[node.type ?? ""] ? "ready" : "idle";
}
export function modelIdentity(node: CanvasNode): { providerId: string; modelId: string } | null {
  try {
    const value = JSON.parse(String(node.data?.model ?? ""));
    if (Array.isArray(value) && value.length === 2 && value.every(item => typeof item === "string")) {
      return { providerId: value[0], modelId: value[1] };
    }
  } catch { /* 非 JSON 模型字段视为未选 */ }
  return null;
}
// 配置哈希 v3：只含生成输入白名单（执行器 request 实际读取的字段 +
// --param 白名单字段）+ 引用入边（来源 key/端口）。改提示词/模型/参数/
// 换参考图使旧报价失效、节点重回 pending；生成后标注字段
// （assetLibraryStatus/Path、promptModel、handles 等）不进哈希，
// 入库/QC/改名绝不把已生成节点打回 pending 重报重扣（v2 全字段哈希的 P0）。
// cliRefs/referenceOrder 是入边的镜像声明，入边已覆盖，不重复进哈希
// （前端事后补写镜像字段不算配置变更）。
export const generationInputFields = [
  "prompt", "model", "ratio", "size", "duration", "resolution", "mode",
  "generateAudio", "language", "sampleRate", "format", "seed",
  "negativePrompt", "width", "height", "fps", "quality", "other",
];
const numericInputFields = new Set(["duration", "sampleRate", "seed", "width", "height", "fps"]);
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export function configHash(item: NodeRef) {
  const raw = item.node.data ?? {};
  const data: Record<string, unknown> = {};
  for (const field of generationInputFields) {
    let value = raw[field];
    // 空值与缺失同义（模板 size:"" 与未写不算配置差异）；other 空对象同理。
    if (value === undefined || value === null || value === "") continue;
    if (field === "other" && typeof value === "object" && !Object.keys(value as object).length) continue;
    if (numericInputFields.has(field) && Number.isFinite(Number(value))) value = Number(value);
    data[field] = value;
  }
  const incoming = item.canvas.canvas.edges
    .filter(edge => edge.target === item.node.id)
    .map(edge => {
      const source = item.canvas.canvas.nodes.find(node => node.id === edge.source);
      return [source ? nodeKey(source) || source.id : edge.source, edge.sourceHandle ?? "", edge.targetHandle ?? ""];
    })
    .sort((left, right) => left.join(" ").localeCompare(right.join(" ")));
  return `v3:${hashText(stableStringify({ type: item.node.type, data, incoming }))}`;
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
export const isBaseVariant = (variant: string) => /^(常态|默认|基础|基础造型)$/.test(variant) || variant.startsWith("定妆");
// 资产板不拥有镜头：镜头词进资产提示词一律拦截（排除段里的"无边缘光"不算）。
export const assetLensWords = ["宽银幕", "景深", "体积光", "边缘光", "轮廓光", "逆光", "丁达尔", "氛围光", "电影镜头", "广角镜头", "长焦", "焦段", "光圈", "运镜", "推镜", "拉镜", "摇镜", "跟拍", "航拍"];
// 状态词：常态/默认/基础变体与画风摘要里禁止（状态只进状态变体）。
export const assetStateWords = ["冻僵", "受伤", "战损", "战斗", "奔跑", "哭泣", "怒吼", "倒地", "昏迷", "流血", "濒死", "挣扎", "逃亡", "搏斗", "挥剑", "施法"];
export const assetAnchorLabels: Record<string, string[]> = {
  cast: ["身高体型", "发型", "面部", "服装", "标志物"],
  scene: ["空间布局", "材质配色", "地标", "时段天气"],
  prop: ["形制", "材质", "尺寸", "关键结构"],
};
export function assetSegment(prompt: string, label: string) {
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
export function parseAnchorsFromPrompt(type: string, prompt: string) {
  const anchors = new Map<string, string>();
  for (const label of assetAnchorLabels[type] ?? []) {
    const value = new RegExp(`${label}：([^；。\\n]*)`).exec(prompt)?.[1]?.trim();
    if (value) anchors.set(label, value);
  }
  return anchors;
}

// cliState 单写者锁：同一工作区的报价/批准/预算/账本读改写串行，避免并发覆盖。
export const stateLocks = new Map<string, Promise<unknown>>();
export function withStateLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const previous = stateLocks.get(cwd) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  stateLocks.set(cwd, run.catch(() => undefined));
  return run;
}

export function safeParseMode(raw: unknown) {
  try { return JSON.parse(String(raw)); } catch { return raw; }
}

