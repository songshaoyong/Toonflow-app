import { appendFile, mkdir, readdir, readFile, stat, writeAtomic } from "@toonflow/file";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { getMediaPrice, listMediaModels } from "@/utils/media/generation";
import { createHeadlessCanvasContext, isHeadlessCanvasEnabled } from "@/utils/canvas/headless";
import { cliCommands, cliHelpText, findCliCommand } from "./registry";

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

function parseArgs(rest: string[]) {
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const item = rest[index]!;
    if (item.startsWith("--")) {
      const eq = item.indexOf("=");
      if (eq > 2) {
        const name = item.slice(2, eq);
        flags.set(name, [...(flags.get(name) ?? []), item.slice(eq + 1)]);
      } else {
        const name = item.slice(2);
        const next = rest[index + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags.set(name, [...(flags.get(name) ?? []), next]);
          index++;
        } else {
          flags.set(name, [...(flags.get(name) ?? []), "true"]);
        }
      }
    } else if (item === "-j") {
      flags.set("json", ["true"]);
    } else {
      positional.push(item);
    }
  }
  return { flags, positional };
}

type Args = ReturnType<typeof parseArgs>;
const flag = (args: Args, name: string) => args.flags.get(name)?.at(-1);
const flagAll = (args: Args, name: string) => args.flags.get(name) ?? [];
const hasFlag = (args: Args, name: string) => args.flags.has(name);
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
function configHash(node: CanvasNode) {
  const data = node.data ?? {};
  return hashText(JSON.stringify({
    type: node.type, prompt: data.prompt ?? "", model: data.model ?? "", size: data.size ?? "",
    ratio: data.ratio ?? "", duration: data.duration ?? "", resolution: data.resolution ?? "",
    mode: data.mode ?? "", other: data.other ?? {},
  }));
}
function currencyOf(providerId: string) {
  if (providerId === "jimeng") return "credits";
  if (/runninghub|rh/i.test(providerId)) return "rhCoins";
  if (/tela|minimax|local/i.test(providerId)) return "localSeconds";
  return "credits";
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
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], ...parsed };
    } catch {
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [] };
    }
  }

  async writeState(state: CliState) {
    await mkdir(dirname(this.statePath()), { recursive: true });
    await writeAtomic(this.statePath(), `${JSON.stringify(state, null, 2)}\n`);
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

  allNodes(refs: CanvasRef[]): NodeRef[] {
    return refs.flatMap(canvas => canvas.canvas.nodes.map(node => ({ canvas, node, key: nodeKey(node) })));
  }

  selectNodes(refs: CanvasRef[], selectors: string[], options: { generationOnly?: boolean } = {}): NodeRef[] {
    const all = this.allNodes(refs).filter(item => item.key);
    if (!selectors.length) return options.generationOnly ? all.filter(item => generationTypes[item.node.type ?? ""]) : all;
    const matched: NodeRef[] = [];
    for (const selector of selectors) {
      const hits = selector.endsWith("/")
        ? all.filter(item => item.key.startsWith(selector))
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

  nodeSummary(item: NodeRef, config = false) {
    const identity = modelIdentity(item.node);
    const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
    const firstOutput = Object.values(outputs)[0] as any;
    return {
      key: item.key || null, id: item.node.id, canvas: item.canvas.name, canvasId: item.canvas.id,
      type: item.node.type, label: nodeLabel(item.node), status: nodeStatus(item.node),
      model: identity ? `${identity.providerId}/${identity.modelId}` : null,
      asset: firstOutput?.value?.url ?? null,
      ...(config ? {
        prompt: String(item.node.data?.prompt ?? ""), ratio: item.node.data?.ratio ?? null,
        size: item.node.data?.size ?? null, duration: item.node.data?.duration ?? null,
        resolution: item.node.data?.resolution ?? null, mode: item.node.data?.mode ?? null,
        configHash: configHash(item.node),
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
      protocolVersion: 1,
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
    const state = await this.readState();
    state.settings[id] = { ...(state.settings[id] ?? {}), route: flag(args, "route") ?? "ai-drama" };
    await this.writeState(state);
    return { id, name: title, created: true, revision: hashText(text) };
  }

  async commandCanvasSettings(args: Args) {
    const state = await this.readState();
    const canvasId = flag(args, "canvas") ?? "_workspace";
    const current = { ...(state.settings[canvasId] ?? {}) };
    for (const name of ["style", "ratio", "route", "palette"]) {
      const value = flag(args, name);
      if (value !== undefined) current[name] = value;
    }
    if (hasFlag(args, "require-video-reference")) current.requireVideoReference = flag(args, "require-video-reference") !== "false";
    state.settings[canvasId] = current;
    const budgetCredits = flag(args, "budget-credits");
    const budgetRh = flag(args, "budget-rh");
    if (budgetCredits !== undefined) state.budgets.credits = Number(budgetCredits);
    if (budgetRh !== undefined) state.budgets.rhCoins = Number(budgetRh);
    await this.writeState(state);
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
    if (hasFlag(args, "dry-run")) return { dryRun: true, plan, assignable: plan.filter(item => item.key).length, unassigned: plan.filter(item => !item.key).length };
    const changed = new Set<CanvasRef>();
    for (const entry of plan) {
      if (!entry.key) continue;
      const item = this.allNodes(refs).find(candidate => candidate.node.id === entry.id && candidate.canvas.name === entry.canvas);
      if (!item) continue;
      item.node.data = { ...item.node.data, cliKey: entry.key };
      changed.add(item.canvas);
    }
    for (const ref of changed) await this.writeCanvas(ref);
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
    if (!hasFlag(args, "dry-run")) for (const ref of changed) await this.writeCanvas(ref, flag(args, "base-revision"));
    return { dryRun: hasFlag(args, "dry-run"), node: this.nodeSummary(item, true) };
  }

  async commandNodeUpdate(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args));
    const changed = new Set<CanvasRef>();
    for (const item of items) {
      await this.applyNodeFields(item, args);
      changed.add(item.canvas);
    }
    if (!hasFlag(args, "dry-run")) for (const ref of changed) await this.writeCanvas(ref, flag(args, "base-revision"));
    return { dryRun: hasFlag(args, "dry-run"), updated: items.map(item => this.nodeSummary(item, true)) };
  }

  async commandNodeList(args: Args) {
    const refs = await this.listCanvasRefs();
    const selectors = keySelectors(args);
    const items = selectors.length ? this.selectNodes(refs, selectors) : this.allNodes(refs).filter(item => item.key);
    const limit = Math.min(Math.max(Number(flag(args, "limit") ?? 100) || 100, 1), 500);
    return { total: items.length, nodes: items.slice(0, limit).map(item => this.nodeSummary(item, hasFlag(args, "config"))) };
  }

  async commandNodeGet(args: Args) {
    const refs = await this.listCanvasRefs();
    const [item] = this.selectNodes(refs, keySelectors(args));
    const referencedBy = this.allNodes(refs)
      .filter(entry => entry.node.data?.cliRef?.fromKey === item!.key)
      .map(entry => entry.key);
    return {
      ...this.nodeSummary(item!, true),
      data: item!.node.data,
      incoming: this.incomingEdges(item!.canvas, item!.node.id),
      referencedBy,
    };
  }

  async commandNodeDelete(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args));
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
    for (const ref of changed) await this.writeCanvas(ref);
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
        if (tokens[0] === "node" && tokens[1] === "create") {
          const lineArgs = parseArgs(tokens.slice(2));
          const prompt = flag(lineArgs, "prompt") ?? "";
          if (prompt) this.staticValidatePrompt(prompt, flag(lineArgs, "key") ?? "", warnings);
          const item = await this.upsertNode(refs, lineArgs, changed);
          results.push({ line: index + 1, op: "node create", key: item.key, canvas: item.canvas.name });
        } else if (tokens[0] === "node" && tokens[1] === "update") {
          const lineArgs = parseArgs(tokens.slice(2));
          const items = this.selectNodes(refs, keySelectors(lineArgs));
          for (const item of items) {
            await this.applyNodeFields(item, lineArgs);
            changed.add(item.canvas);
          }
          results.push({ line: index + 1, op: "node update", keys: items.map(item => item.key) });
        } else if (tokens[0] === "ref" && tokens[1] === "create") {
          const lineArgs = parseArgs(tokens.slice(2));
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
    if (!dryRun) {
      for (const ref of changed) await this.writeCanvas(ref, flag(args, "base-revision"));
    }
    const result = { dryRun, batchId: batchId ?? null, lines: lines.length, results, warnings, canvases: [...changed].map(ref => ref.name) };
    if (batchId && !dryRun) {
      state.batches[batchId] = result;
      await this.writeState(state);
    }
    return result;
  }

  async createRef(refs: CanvasRef[], args: Args, changed: Set<CanvasRef>) {
    const fromKey = flag(args, "from");
    const toKey = flag(args, "to");
    if (!fromKey || !toKey) throw new CliError("PARAM_INVALID", "ref create 须 --from 与 --to", "未扣费；例 ref create --from cast/敖月.常态 --to E01/S03", 2, true);
    const [source] = this.selectNodes(refs, [fromKey]);
    const [target] = this.selectNodes(refs, [toKey]);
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
    if (!hasFlag(args, "dry-run")) for (const ref of changed) await this.writeCanvas(ref);
    return { dryRun: hasFlag(args, "dry-run"), ...created };
  }

  async commandRefList(args: Args) {
    const refs = await this.listCanvasRefs();
    const selectors = keySelectors(args);
    const sources = new Map(this.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
    const items = this.allNodes(refs).filter(item => item.node.data?.cliRef)
      .filter(item => !selectors.length || selectors.some(selector => selector.endsWith("/") ? item.key.startsWith(selector) : item.key === selector));
    return {
      refs: items.map(item => {
        const cliRef = item.node.data.cliRef;
        const source = sources.get(cliRef.fromKey);
        const sourceOutputs = source?.node.data?.outputs ?? {};
        const currentVersion = hashText(JSON.stringify(sourceOutputs));
        return {
          key: item.key, from: cliRef.fromKey, policy: cliRef.policy, refOrder: cliRef.refOrder,
          stale: cliRef.policy === "pin" && currentVersion !== cliRef.mainVersion,
          sourceExists: !!source,
        };
      }),
    };
  }

  async commandEdgeSync(args: Args) {
    const refs = await this.listCanvasRefs();
    const wanted = flag(args, "canvas");
    const selected = wanted ? [this.pickCanvas(refs, args)] : refs;
    const report: any[] = [];
    for (const ref of selected) {
      const nodeIds = new Set(ref.canvas.nodes.map(node => node.id));
      const before = ref.canvas.edges.length;
      const valid = ref.canvas.edges.filter(edge => nodeIds.has(edge.source) && nodeIds.has(edge.target));
      const removed = before - valid.length;
      const orderIssues: string[] = [];
      for (const node of ref.canvas.nodes) {
        const prompt = String(node.data?.prompt ?? "");
        const markers = [...prompt.matchAll(/\{\{ref (\d+)\}\}/g)].map(match => Number(match[1]));
        const incoming = valid.filter(edge => edge.target === node.id && edge.targetHandle === "in").length;
        for (const marker of markers) if (marker > incoming) orderIssues.push(`${nodeKey(node) || node.id} 的 {{ref ${marker}}} 无对应入边（入边 ${incoming}）`);
      }
      if (!hasFlag(args, "dry-run") && removed) {
        ref.canvas.edges = valid;
        await this.writeCanvas(ref);
      }
      report.push({ canvas: ref.name, edges: before, removedStale: removed, orderIssues });
    }
    return { dryRun: hasFlag(args, "dry-run"), report };
  }

  pendingItems(refs: CanvasRef[], args: Args): NodeRef[] {
    const selectors = keySelectors(args);
    const items = hasFlag(args, "all-pending") || !selectors.length
      ? this.allNodes(refs).filter(item => item.key && generationTypes[item.node.type ?? ""])
      : this.selectNodes(refs, selectors, { generationOnly: true });
    return items.filter(item => {
      const task = item.node.data?.mediaTask as Record<string, any> | undefined;
      if (task && ["submitting", "running"].includes(String(task.state))) return false;
      const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
      if (!Object.keys(outputs).length) return true;
      return item.node.data?.cliConfigHash !== configHash(item.node);
    });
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
      return { amount: typeof amount === "number" ? amount : null, currency: currencyOf(identity.providerId), ...identity };
    } catch {
      return { amount: null, currency: currencyOf(identity.providerId), ...identity };
    }
  }

  async commandEstimate(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.pendingItems(refs, args);
    const lines: any[] = [];
    const totals: Record<string, number> = {};
    for (const item of items) {
      const price = await this.priceOf(item);
      if (price.amount !== null) totals[price.currency] = (totals[price.currency] ?? 0) + price.amount;
      lines.push({
        key: item.key, canvas: item.canvas.name, type: generationTypes[item.node.type ?? ""],
        model: price.modelId ? `${price.providerId}/${price.modelId}` : null,
        amount: price.amount, currency: price.currency, unknown: price.amount === null,
        configHash: configHash(item.node),
      });
    }
    const state = await this.readState();
    const quoteToken = `q_${randomUUID().slice(0, 8)}`;
    state.quotes[quoteToken] = {
      keys: lines.map(line => line.key), hashes: Object.fromEntries(lines.map(line => [line.key, line.configHash])),
      totals, unknownCount: lines.filter(line => line.unknown).length, approved: false, createdAt: new Date().toISOString(), actor: this.actor,
    };
    await this.writeState(state);
    return {
      items: lines, totals,
      unknownCount: lines.filter(line => line.unknown).length,
      budgets: state.budgets, usage: state.usage,
      quoteToken, approved: false,
      hint: "报价两轮：本轮只报价不提交；批准后 credit approve <token>，再 node run --quote-token <token>",
    };
  }

  async commandApprove(args: Args) {
    const token = args.positional[0] ?? flag(args, "quote-token");
    const state = await this.readState();
    const quote = token ? state.quotes[token] : undefined;
    if (!quote) throw new CliError("QUOTE_STALE", "报价不存在或已失效", "未扣费；重新 credit estimate 报价", 3, true);
    quote.approved = true;
    quote.approvedAt = new Date().toISOString();
    quote.approvedBy = this.actor;
    await this.writeState(state);
    return { quoteToken: token, approved: true, keys: quote.keys, totals: quote.totals };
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
        if (duration && !durations.includes(duration)) {
          throw new CliError("PARAM_INVALID", `${item.key} 时长 ${duration}s 超出模型能力（可选 ${durations.join("/")}）`,
            "未扣费；改时长后重新报价；model describe 查能力", 2, true);
        }
        const resolutions = [...new Set(model.durationResolutionMap.flatMap((row: any) => row.resolution))] as string[];
        const resolution = String(item.node.data?.resolution ?? "");
        if (resolution && !resolutions.includes(resolution)) {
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
    if (!quote.approved) throw new CliError("QUOTE_STALE", "报价尚未批准（报价两轮关口）", "未扣费；先 credit approve <token>", 3, true);
    const refs = await this.listCanvasRefs();
    const selectors = keySelectors(args);
    const items = selectors.length
      ? this.selectNodes(refs, selectors, { generationOnly: true })
      : this.selectNodes(refs, quote.keys, { generationOnly: true });
    for (const item of items) {
      if (!quote.keys.includes(item.key)) {
        throw new CliError("QUOTE_STALE", `${item.key} 不在报价范围内（报A跑B拦截）`, "未扣费；重新 estimate 报价", 3, true);
      }
      if (quote.hashes[item.key] !== configHash(item.node)) {
        throw new CliError("QUOTE_STALE", `${item.key} 配置已变，报价失效`, "未扣费；重新 estimate+approve", 3, true);
      }
      await this.validateRunItem(item, args);
    }
    // 预算单管线：累计用量 + 本次报价 ≤ 各币种上限，任一超限整批拦截
    for (const [currency, amount] of Object.entries(quote.totals as Record<string, number>)) {
      const cap = state.budgets[currency];
      if (cap !== undefined && (state.usage[currency] ?? 0) + amount > cap) {
        throw new CliError("BUDGET_EXCEEDED", `${currency} 预算超限：已用 ${state.usage[currency] ?? 0} + 本次 ${amount} > 上限 ${cap}`,
          "未扣费；调高上限需 song 批准（canvas settings --budget-credits），或缩小范围重新报价", 4, false);
      }
    }
    if ((quote as any).unknownCount > 0 && !hasFlag(args, "allow-unknown-price")) {
      throw new CliError("QUOTE_STALE", `报价含 ${(quote as any).unknownCount} 项无法估价, 预算无法核对`,
        "未扣费; 先给模型补单价, 或外部入口显式 --allow-unknown-price 放行(入日志)", 3, true);
    }
    if (this.actor === "canvas-agent" && hasFlag(args, "allow-unknown-price")) {
      throw new CliError("PERMISSION_DENIED", "画布 agent 无权放行未知价格", "未扣费; 等外部入口放行", 3, false);
    }
    const runnable = items.filter(item => {
      const task = item.node.data?.mediaTask as Record<string, any> | undefined;
      if (task && ["submitting", "running"].includes(String(task.state))) return false;
      const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
      if (Object.keys(outputs).length && item.node.data?.cliConfigHash === configHash(item.node)) return false;
      return true;
    });
    const skipped = items.filter(item => !runnable.includes(item)).map(item => item.key);
    const headless = await createHeadlessCanvasContext(this.cwd, {});
    const submitted: any[] = [];
    try {
      for (const item of runnable) {
        const mediaType = generationTypes[item.node.type ?? ""]!;
        const toolName = mediaType === "image" ? "node:generateImage" : mediaType === "video" ? "node:generateVideo" : "node:generateAudio";
        const result = await headless.context.call({
          name: "nodeTools",
          args: { canvasId: item.canvas.id, nodeId: item.node.id, name: toolName, args: {} },
        }) as any;
        submitted.push({ key: item.key, canvas: item.canvas.name, status: result?.status ?? "generating" });
        item.node.data = { ...item.node.data, cliConfigHash: configHash(item.node) };
      }
    } finally {
      headless.dispose();
    }
    const changed = new Set(runnable.map(item => item.canvas));
    const freshRefs = await this.listCanvasRefs();
    for (const ref of changed) {
      const fresh = freshRefs.find(entry => entry.id === ref.id);
      if (!fresh) continue;
      for (const item of runnable.filter(entry => entry.canvas.id === ref.id)) {
        const node = fresh.canvas.nodes.find(entry => entry.id === item.node.id);
        if (node) node.data = { ...node.data, cliConfigHash: item.node.data.cliConfigHash };
      }
      await this.writeCanvas(fresh);
    }
    for (const [currency, amount] of Object.entries(quote.totals as Record<string, number>)) {
      state.usage[currency] = (state.usage[currency] ?? 0) + amount;
    }
    state.runs.push({ at: new Date().toISOString(), actor: this.actor, keys: runnable.map(item => item.key), skipped, totals: quote.totals, quoteToken: token });
    delete state.quotes[token!];
    await this.writeState(state);
    const waitSeconds = Number(flag(args, "wait") ?? 0) || 0;
    if (waitSeconds > 0) {
      const result = await this.commandResult(parseArgs(["--key", items.map(item => item.key).join(","), "--wait", String(waitSeconds)]));
      return { submitted, totals: quote.totals, result };
    }
    return { submitted, skipped, totals: quote.totals, hint: "用 node result --key <key> 续查，只查不重提" };
  }

  async commandResult(args: Args) {
    const refs = await this.listCanvasRefs();
    let items: NodeRef[];
    if (hasFlag(args, "all-running")) {
      items = this.allNodes(refs).filter(item => item.key && nodeStatus(item.node) === "running");
    } else {
      items = this.selectNodes(refs, keySelectors(args), { generationOnly: true });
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
          if (status?.status === "running" || status?.status === "generating") running++;
          results.push({ key: item.key, canvas: item.canvas.name, ...status });
        }
        if (!running || Date.now() >= deadline) {
          return { results, running, hint: running ? "仍在生成，稍后 node result 续查，绝不重提" : "全部终态" };
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 5000));
      }
    } finally {
      headless.dispose();
    }
  }

  async commandReset(args: Args) {
    const refs = await this.listCanvasRefs();
    const items = this.selectNodes(refs, keySelectors(args), { generationOnly: true });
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

  async commandModelList(args: Args) {
    const models = await listMediaModels();
    const type = flag(args, "type");
    return {
      models: models
        .filter(model => !type || (model as any).type === type)
        .map(model => ({
          providerId: model.providerId, modelId: model.modelId, label: (model as any).label ?? model.modelId,
          type: (model as any).type ?? null, currency: currencyOf(model.providerId),
        })),
    };
  }

  async commandModelDescribe(args: Args) {
    const modelId = args.positional[0] ?? flag(args, "model");
    if (!modelId) throw new CliError("PARAM_INVALID", "model describe 须模型ID", "未扣费；先 model list", 2, true);
    const model = await this.resolveModel(modelId) as any;
    return {
      providerId: model.providerId, modelId: model.modelId, label: model.label ?? model.modelId, type: model.type ?? null,
      currency: currencyOf(model.providerId),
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
    const state = await this.readState();
    const id = `d_${randomUUID().slice(0, 8)}`;
    state.decisions[id] = { id, title, options, choice: null, createdAt: new Date().toISOString(), actor: this.actor };
    await this.writeState(state);
    return state.decisions[id];
  }

  async commandDecisionResolve(args: Args) {
    const id = args.positional[0];
    const state = await this.readState();
    const decision = id ? state.decisions[id] : undefined;
    if (!decision) throw new CliError("TARGET_NOT_FOUND", `决策不存在：${id}`, "未扣费；log list 查 decision create 记录", 2, true);
    const choice = Number(flag(args, "choice") ?? 0);
    if (!decision.options[choice - 1]) throw new CliError("PARAM_INVALID", `选项序号无效：${choice}`, "未扣费；--choice 从 1 开始", 2, true);
    decision.choice = choice;
    decision.resolvedAt = new Date().toISOString();
    decision.resolvedBy = this.actor;
    await this.writeState(state);
    return decision;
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
      if (!argv.length || argv[0] === "--help" || argv[0] === "help") {
        envelope = this.ok(invocationId, "help", { help: cliHelpText() });
      } else {
        const found = findCliCommand(argv);
        if (!found) {
          throw new CliError("PARAM_INVALID", `未知命令：${argv.join(" ")}`, "未扣费；跑 toonflow --help 看工作流地图", 2, true);
        }
        const args = parseArgs(found.rest);
        const path = found.command.path.join(" ");
        // 权限分级: 同一个CLI不等于同一权限。批准报价/调预算/决策拍板只有外部真人入口,
        // 画布agent不能自批自涨(设计: agent无权调高自己上限、报价两轮关口)。
        if (this.actor === "canvas-agent" && ["credit approve", "decision resolve"].includes(path)) {
          throw new CliError("PERMISSION_DENIED", `画布 agent 无权执行 ${path}`, "未扣费; 等 song/外部入口批准后再继续", 3, false);
        }
        if (this.actor === "canvas-agent" && path === "canvas settings" && (hasFlag(args, "budget-credits") || hasFlag(args, "budget-rh"))) {
          throw new CliError("PERMISSION_DENIED", "画布 agent 无权调高预算上限", "未扣费; 预算由 song/外部入口设置", 3, false);
        }
        let data: unknown;
        switch (path) {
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
          case "batch": data = await this.commandBatch(args, stdinText); break;
          case "ref create": data = await this.commandRefCreate(args); break;
          case "ref list": data = await this.commandRefList(args); break;
          case "edge sync": data = await this.commandEdgeSync(args); break;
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
            data = { ...command, envelope: "{status,data,error,context,nextActions}", exitCodes: "0成功 2参数 3需确认 4预算 5拒绝未扣费 6结果不确定" };
            break;
          }
          case "agent status": {
            const entries = (await this.readLog()).filter(entry => entry.dispatchId === args.positional[0]);
            data = { dispatchId: args.positional[0], calls: entries.length, entries };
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
          nextActions: [], exitCode: error.exitCode,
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
      nextActions: [], exitCode: 0,
    };
  }
}

function safeParseMode(raw: unknown) {
  try { return JSON.parse(String(raw)); } catch { return raw; }
}

export async function executeCli(cwd: string, argv: string[], options: { actor?: string; dispatchId?: string; stdinText?: string } = {}) {
  return new CliService(cwd, options.actor ?? "external-ai", options.dispatchId).execute(argv, options.stdinText ?? "");
}

/** 浏览器点生成与 CLI 同一预算管线：工作区设了预算上限时，超限/无法估价一律拦截不扣费。 */
export async function assertBrowserGenerationAllowed(
  cwd: string,
  mediaType: "image" | "video" | "audio",
  request: Record<string, unknown>,
  nodeId?: string,
  canvasPath?: string,
) {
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
  const currency = currencyOf(String(request.providerId ?? ""));
  const cap = state.budgets[currency];
  if (cap === undefined) return null;
  let amount: number | undefined;
  try {
    const quote = await getMediaPrice(cwd, mediaType, request as never);
    amount = (quote as any)?.totalAmount;
  } catch { amount = undefined; }
  if (amount === undefined) {
    throw Object.assign(new Error("BUDGET_EXCEEDED：无法估价，不能核对预算上限，已拦截不扣费"), { status: 402, code: "BUDGET_EXCEEDED" });
  }
  if ((state.usage[currency] ?? 0) + amount > cap) {
    throw Object.assign(new Error(`BUDGET_EXCEEDED：${currency} 已用 ${state.usage[currency] ?? 0} + 本次 ${amount} > 上限 ${cap}，已拦截不扣费`),
      { status: 402, code: "BUDGET_EXCEEDED" });
  }
  return { currency, amount };
}

export async function recordBrowserGenerationUsage(cwd: string, charge: { currency: string; amount: number } | null, label: string) {
  if (!charge) return;
  const service = new CliService(cwd, "human-browser");
  const state = await service.readState();
  state.usage[charge.currency] = (state.usage[charge.currency] ?? 0) + charge.amount;
  state.runs.push({ at: new Date().toISOString(), actor: "human-browser", keys: [label], totals: { [charge.currency]: charge.amount } });
  await service.writeState(state);
}
