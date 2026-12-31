import { appendFile, mkdir, readdir, readFile, stat, writeAtomic } from "@toonflow/file";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, sep } from "node:path";
import { copyFile } from "node:fs/promises";
import { createAssetDirectory, getAssetsDirectory, moveAsset, readAssetFile, removeAsset, resolveAssetPath, writeAssetFile } from "@/utils/assets";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { getMediaPrice, listMediaModels } from "@/utils/media/generation";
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
  "all-pending", "all-running", "force", "allow-no-ref", "allow-unknown-price", "require-video-reference"]);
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
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], dispatches: {}, ...parsed };
    } catch {
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], dispatches: {} };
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
      nextHint: "无key节点用 key assign --auto --dry-run 预览补key",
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
    const name = flag(args, "name");
    if (name) item.node.data = { ...item.node.data, label: name };
    const prompt = flag(args, "prompt");
    if (prompt !== undefined) item.node.data = { ...item.node.data, prompt };
    const modelId = flag(args, "model");
    if (modelId) {
      const mediaType = generationTypes[item.node.type ?? ""];
      const model = await this.resolveModel(modelId, mediaType);
      item.node.data = { ...item.node.data, model: JSON.stringify([model.providerId, model.modelId]) };
    }
    const asset = flag(args, "asset");
    if (asset) {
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
    return { deleted: impact };
  }

  splitLine(line: string): string[] {
    const tokens: string[] = [];
    const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
    for (const match of line.matchAll(pattern)) tokens.push(match[1] ?? match[2] ?? match[3]!);
    return tokens;
  }

  staticValidatePrompt(prompt: string, key: string, warnings: string[]) {
    if (/宽银幕|三层景深|体积光/.test(prompt) && /参考板|三视图|设定图/.test(prompt)) {
      throw new CliError("PARAM_INVALID", `${key} 提示词画风段与板式声明冲突（宽银幕/景深 vs 参考板）`,
        "未扣费；资产图删镜头画风段，只留媒介+造型+色板摘要，板式首句前置", 2, true);
    }
    if (prompt.length > 500) warnings.push(`${key} 提示词 ${prompt.length} 字偏长，主体可能被画风段淹没`);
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
          const prompt = flag(lineArgs, "prompt") ?? "";
          if (prompt) this.staticValidatePrompt(prompt, flag(lineArgs, "key") ?? "", warnings);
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
        await this.validateRunItem(item, args);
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

  async validateRunItem(item: NodeRef, args: Args) {
    const mediaType = generationTypes[item.node.type ?? ""]!;
    const identity = modelIdentity(item.node);
    if (!identity) throw new CliError("PARAM_INVALID", `${item.key} 未选模型`, "未扣费；node update --model <模型ID> 后重新报价", 2, true);
    if (!String(item.node.data?.prompt ?? "").trim()) {
      throw new CliError("PARAM_INVALID", `${item.key} 提示词为空`, "未扣费；补提示词后重新报价", 2, true);
    }
    if (mediaType === "video") {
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
        try { await this.validateRunItem(item, args); }
        catch (error) { validationErrors.push(error instanceof Error ? error.message : String(error)); }
      } else {
        await this.validateRunItem(item, args);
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
    const sourcePath = flag(args, "path");
    if (!sourcePath) throw new CliError("PARAM_INVALID", "asset import 须 --path <素材库相对路径>", "未扣费；先 asset list --query <词>", 2, true);
    const resolved = await resolveAssetPath(sourcePath);
    const info = await stat(resolved.path).catch(() => null);
    if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `素材不存在：${sourcePath}`, "未扣费；先 asset list 查准确路径", 2, true);
    const target = flag(args, "target") ?? `assets/imported/${basename(sourcePath)}`;
    const { path: targetPath } = await resolveWorkspacePath(this.cwd, target, true);
    await mkdir(dirname(targetPath), { recursive: true });
    await copyFile(resolved.path, targetPath);
    return { source: sourcePath, workspacePath: target, size: info.size };
  }

  async commandAssetRead(args: Args) {
    const path = flag(args, "path");
    if (!path) throw new CliError("PARAM_INVALID", "asset read 须 --path", "未扣费；先 asset list", 2, true);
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
    if (!path || !revision) throw new CliError("PARAM_INVALID", "asset update 须 --path 与 --revision（先 asset read）", "未扣费", 2, true);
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
        if (this.actor === "canvas-agent" && path === "asset delete") {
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
          case "asset list": data = await this.commandAssetList(args); break;
          case "asset import": data = await this.commandAssetImport(args); break;
          case "asset read": data = await this.commandAssetRead(args); break;
          case "asset create": data = await this.commandAssetCreate(args); break;
          case "asset update": data = await this.commandAssetUpdate(args); break;
          case "asset mkdir": data = await this.commandAssetMkdir(args); break;
          case "asset move": data = await this.commandAssetMove(args); break;
          case "asset delete": data = await this.commandAssetDelete(args); break;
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
      case "node create":
      case "node update":
        return [{ argv: ["credit", "estimate", "--all-pending"], reason: "报价待生成范围" }];
      case "canvas list":
        return [{ argv: ["canvas", "get"], reason: "看画布全貌与无 key 清单" }];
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
  if (mediaType === "video" && settings.requireVideoReference && nodeId && canvasPath) {
    const refs = await service.listCanvasRefs();
    const ref = refs.find(entry => entry.id === canvasPath);
    const incoming = ref ? service.incomingEdges(ref, nodeId) : [];
    if (!incoming.length) {
      throw Object.assign(new Error("NO_REFERENCE：视频节点零参考，已拦截（与 CLI 同一门禁）"), { status: 400, code: "NO_REFERENCE" });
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
