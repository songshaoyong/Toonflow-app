import { appendFile, mkdir, readdir, readFile, writeAtomic } from "@toonflow/file";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { getMediaPrice } from "@/utils/media/generation";
import { cliCommands, cliCommandHelp, cliHelpText, cliProtocolVersion, cliVersion, commandFlags, currencyOf, dispatchBudgetCaps, findCliCommand, type CliCurrency, type DispatchBudget } from "./registry";
import { type Args, type CanvasFile, type CanvasNode, type CanvasRef, type CliEnvelope, CliError, type CliState, type NodeRef, assetPromptIssues, configHash, flag, generationTypes, hasFlag, hashText, modelIdentity, nodeKey, nodeLabel, nodeStatus, parseArgs, parseAssetKey, reservedDirectories, safeParseMode, truncateText, validateArgs, withStateLock } from "./cliShared";
import * as cliCanvas from "./cliCanvas";
import * as cliNode from "./cliNode";
import * as cliRef from "./cliRef";
import * as cliCredit from "./cliCredit";
import * as cliAsset from "./cliAsset";
import * as cliLibrary from "./cliLibrary";
import * as cliProduction from "./cliProduction";
import * as cliMisc from "./cliMisc";

export { parseAssetKey, parseEntityKey, assetPromptIssues, assembleAssetPrompt, withStateLock } from "./cliShared";
export type { AssetKeyParts, CliEnvelope } from "./cliShared";

// 服务端事务层：CLI 与画布 agent 工具共用同一执行面。
// 画布 JSON 只有这里（及既有无头执行器/前端保存）能写；key 索引由扫描派生，
// 预算/报价/决策/审计状态存工作区 .toonflow/，不进画布文件（前端保存会丢未知字段）。
// 按域拆分：canvas/node/ref/credit/asset/library/production/misc 方法体在同目录
// cli*.ts 域文件，本类留状态/画布事务/execute 与同名委托桩，行为不变。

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
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], dispatches: {}, scripts: {}, voices: {}, generatedBaselines: {}, ...parsed, assets: { expected: [], variants: {}, ...(parsed.assets ?? {}) } };
    } catch {
      return { settings: {}, budgets: {}, usage: {}, quotes: {}, decisions: {}, batches: {}, runs: [], dispatches: {}, scripts: {}, voices: {}, generatedBaselines: {}, assets: { expected: [], variants: {} } };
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

  async commandStatus() { return cliCanvas.commandStatus(this); }

  async commandCanvasList() { return cliCanvas.commandCanvasList(this); }

  async commandCanvasGet(args: Args) { return cliCanvas.commandCanvasGet(this, args); }

  async commandCanvasCreate(args: Args) { return cliCanvas.commandCanvasCreate(this, args); }

  async commandCanvasSettings(args: Args) { return cliCanvas.commandCanvasSettings(this, args); }

  async applyCanvasSettings(state: CliState, args: Args) { return cliCanvas.applyCanvasSettings(this, state, args); }

  suggestKey(node: CanvasNode, canvasName = "", videoIndex = 0) { return cliCanvas.suggestKey(this, node, canvasName, videoIndex); }

  async commandKeyAssign(args: Args) { return cliCanvas.commandKeyAssign(this, args); }

  async resolveModel(modelId: string, mediaType?: string) { return cliNode.resolveModel(this, modelId, mediaType); }

  async applyNodeFields(item: NodeRef, args: Args) { return cliNode.applyNodeFields(this, item, args); }

  nodeTemplate(type: string, label: string, key: string) { return cliNode.nodeTemplate(this, type, label, key); }

  async upsertNode(refs: CanvasRef[], args: Args, changed: Set<CanvasRef>) { return cliNode.upsertNode(this, refs, args, changed); }

  async commandNodeCreate(args: Args) { return cliNode.commandNodeCreate(this, args); }

  async commandNodeUpdate(args: Args) { return cliNode.commandNodeUpdate(this, args); }

  async commandNodeList(args: Args) { return cliNode.commandNodeList(this, args); }

  async commandNodeGet(args: Args) { return cliNode.commandNodeGet(this, args); }

  async commandNodeDelete(args: Args) { return cliNode.commandNodeDelete(this, args); }

  splitLine(line: string) { return cliNode.splitLine(this, line); }

  async commandBatch(args: Args, stdinText: string) { return cliNode.commandBatch(this, args, stdinText); }

  async createRef(refs: CanvasRef[], args: Args, changed: Set<CanvasRef>) { return cliRef.createRef(this, refs, args, changed); }

  async commandRefCreate(args: Args) { return cliRef.commandRefCreate(this, args); }

  async commandRefList(args: Args) { return cliRef.commandRefList(this, args); }

  async commandEdgeSync(args: Args) { return cliRef.commandEdgeSync(this, args); }

  // pending 口径见 cliCredit.isPending：基线/v3 哈希/存量已生成三层 excluded，
  // 改词改参才 pending，重做已生成必须 estimate --force。
  isPending(item: NodeRef, force = false, baselines?: Record<string, any>) { return cliCredit.isPending(this, item, force, baselines); }

  pendingItems(refs: CanvasRef[], args: Args, baselines?: Record<string, any>) { return cliCredit.pendingItems(this, refs, args, baselines); }

  // estimate/run 范围口径：--key 与 --all-pending 二选一；两者同给或
  // estimate 两者都不给（含 --all-pending=false 无 key）一律报错，不猜范围。
  assertExplicitScope(args: Args, commandLabel: string) { return cliCredit.assertExplicitScope(this, args, commandLabel); }

  async priceOf(item: NodeRef) { return cliCredit.priceOf(this, item); }

  async commandEstimate(args: Args) { return cliCredit.commandEstimate(this, args); }

  async commandApprove(args: Args) { return cliCredit.commandApprove(this, args); }

  // 视频引用资产解析：cliRefs 声明 + 入边来源（引用实例 cliRef.fromKey / 资产母版直连 /
  // 存量 E01/ref-<名>.<变体> 按名解析母版）。estimate/run/浏览器生成共用同一解析。
  referencedAssetKeys(refs: CanvasRef[], item: NodeRef) { return cliCredit.referencedAssetKeys(this, refs, item); }

  async validateRunItem(item: NodeRef, args: Args, refs?: CanvasRef[]) { return cliCredit.validateRunItem(this, item, args, refs); }

  async commandRun(args: Args) { return cliCredit.commandRun(this, args); }

  async commandResult(args: Args) { return cliCredit.commandResult(this, args); }

  async commandReset(args: Args) { return cliCredit.commandReset(this, args); }

  async commandNodeToolList(args: Args) { return cliNode.commandNodeToolList(this, args); }

  async commandNodeToolRun(args: Args) { return cliNode.commandNodeToolRun(this, args); }

  async commandNodeSearch(args: Args) { return cliNode.commandNodeSearch(this, args); }

  // 产物复制到工作区 out 目录：不覆盖，同名不同内容自动加序号（即梦 out/ 不覆盖规则的简化版）。
  async downloadOutputs(items: NodeRef[], outDir: string) { return cliNode.downloadOutputs(this, items, outDir); }

  async commandNodeDownload(args: Args) { return cliNode.commandNodeDownload(this, args); }

  async commandEdgeCreate(args: Args, remove: boolean) { return cliRef.commandEdgeCreate(this, args, remove); }

  async commandResourceUpload(args: Args) { return cliNode.commandResourceUpload(this, args); }

  async commandAssetList(args: Args) { return cliLibrary.commandAssetList(this, args); }

  async commandAssetImport(args: Args) { return cliAsset.commandAssetImport(this, args); }

  async commandAssetRead(args: Args) { return cliLibrary.commandAssetRead(this, args); }

  async assetSourceContent(args: Args) { return cliLibrary.assetSourceContent(this, args); }

  async commandAssetCreate(args: Args) { return cliLibrary.commandAssetCreate(this, args); }

  async commandAssetUpdate(args: Args) { return cliLibrary.commandAssetUpdate(this, args); }

  async commandAssetMkdir(args: Args) { return cliLibrary.commandAssetMkdir(this, args); }

  async commandAssetMove(args: Args) { return cliLibrary.commandAssetMove(this, args); }

  async commandAssetDelete(args: Args) { return cliLibrary.commandAssetDelete(this, args); }

  // ---- 二期实体资产命令族 ----
  assetConfirmHash(item: NodeRef, record: any) { return cliAsset.assetConfirmHash(this, item, record); }

  // 变体状态与缺口：合格 = 有图+规范过+确认+QC pass（绑主图路径）+主图及理由。
  assetStatus(refs: CanvasRef[], state: CliState, key: string) { return cliAsset.assetStatus(this, refs, state, key); }

  // 预期全集：登记预期 ∪ 已有变体节点 ∪ 被引用 fromKey（引用指向的资产自动纳入预期）。
  expectedAssetKeys(refs: CanvasRef[], state: CliState) { return cliAsset.expectedAssetKeys(this, refs, state); }

  async commandAssetExpect(args: Args) { return cliAsset.commandAssetExpect(this, args); }

  // 实体对账（只读）：cliState 与画布扫描核对，孤儿/断引用/入库未合格明示，绝不自动删除或修复。
  async commandAssetReconcile(args: Args) { return cliAsset.commandAssetReconcile(this, args); }

  async commandAssetCompleteness(args: Args) { return cliAsset.commandAssetCompleteness(this, args); }

  async candidateList(item: NodeRef) { return cliAsset.candidateList(this, item); }

  async commandAssetGet(args: Args) { return cliAsset.commandAssetGet(this, args); }

  async commandAssetEntities(args: Args) { return cliAsset.commandAssetEntities(this, args); }

  parseAnchorFlags(args: Args) { return cliAsset.parseAnchorFlags(this, args); }

  async buildAssetNode(refs: CanvasRef[], key: string, prompt: string, args: Args, changed: Set<CanvasRef>) { return cliAsset.buildAssetNode(this, refs, key, prompt, args, changed); }

  async commandAssetBuild(args: Args) { return cliAsset.commandAssetBuild(this, args); }

  async commandAssetConfirm(args: Args) { return cliAsset.commandAssetConfirm(this, args); }

  // 合格才入库母版：规范过+已确认（哈希未失效）+QC pass 绑主图+主图及理由+主图即当前图，
  // 缺一不入库（未确认/规范坏的图不许进素材库冒充母版）。失败显式记录，不假装成功。
  async maybeIngestAsset(state: CliState, key: string, item: NodeRef) { return cliAsset.maybeIngestAsset(this, state, key, item); }

  async commandAssetMain(args: Args) { return cliAsset.commandAssetMain(this, args); }

  async commandQcVerdict(args: Args) { return cliAsset.commandQcVerdict(this, args); }

  async commandQcList(args: Args) { return cliAsset.commandQcList(this, args); }

  async commandAssetDerive(args: Args) { return cliAsset.commandAssetDerive(this, args); }

  // ---- ref 生命周期 ----
  refDeclarations(refs: CanvasRef[]) { return cliRef.refDeclarations(this, refs); }

  async commandRefRelationships(args: Args) { return cliRef.commandRefRelationships(this, args); }

  async commandRefRefresh(args: Args) { return cliRef.commandRefRefresh(this, args); }

  async removeRefDeclarations(refs: CanvasRef[], predicate: (decl: any) => boolean) { return cliRef.removeRefDeclarations(this, refs, predicate); }

  async commandRefUnlink(args: Args) { return cliRef.commandRefUnlink(this, args); }

  async commandRefDissolve(args: Args) { return cliRef.commandRefDissolve(this, args); }

  async commandSkillWrite(args: Args, create: boolean) { return cliMisc.commandSkillWrite(this, args, create); }

  skillRoots() { return cliMisc.skillRoots(this); }

  async commandSkillList() { return cliMisc.commandSkillList(this); }

  async commandSkillGet(args: Args) { return cliMisc.commandSkillGet(this, args); }

  async commandModelList(args: Args) { return cliMisc.commandModelList(this, args); }

  async commandModelDescribe(args: Args) { return cliMisc.commandModelDescribe(this, args); }

  async commandDecisionCreate(args: Args) { return cliMisc.commandDecisionCreate(this, args); }

  async commandDecisionResolve(args: Args) { return cliMisc.commandDecisionResolve(this, args); }

  // ---- 三期生产链：frames/compose 本地后期（免费，本地 ffmpeg，不花积分）----
  async mediaInputs(args: Args) { return cliProduction.mediaInputs(this, args); }

  async runLocalTool(tool: string, toolArgs: string[]) { return cliProduction.runLocalTool(this, tool, toolArgs); }

  async localMediaTools() { return cliProduction.localMediaTools(this); }

  // 输出不覆盖：同名自动加序号（即梦 out/ 规则），旧审片图/成片不被静默冲掉。
  async uniqueOutPath(out: string) { return cliProduction.uniqueOutPath(this, out); }

  async probeMedia(ffprobe: string, absolute: string) { return cliProduction.probeMedia(this, ffprobe, absolute); }

  // frames 审片拼图：视频按秒抽帧、图片直接入格，拼一张带格序的审图（免费鼓励多审）。
  async commandFrames(args: Args) { return cliProduction.commandFrames(this, args); }

  // compose 本地合成：多片段按序拼接，统一画布/帧率/音频（无音轨补静音），不覆盖旧成片。
  async commandCompose(args: Args) { return cliProduction.commandCompose(this, args); }

  // ---- 三期 script/storyboard 登记：剧本/分镜 key 化 + 完整度联动 ----
  episodeArg(args: Args) { return cliProduction.episodeArg(this, args); }

  // 扫描一集：剧本节点 story/E01（或 story/E01-*）、分镜镜头 E01/Sxx、每镜引用资产。
  scriptScan(refs: CanvasRef[], episode: string) { return cliProduction.scriptScan(this, refs, episode); }

  async commandScriptRegister(args: Args, storyboardOnly = false) { return cliProduction.commandScriptRegister(this, args, storyboardOnly); }

  async commandScriptGet(args: Args) { return cliProduction.commandScriptGet(this, args); }

  async commandScriptList() { return cliProduction.commandScriptList(this); }

  // ---- 三期 voice 最小形：音色登记/查询/试听占位（未接付费 TTS，明说不假装）----
  voiceOf(state: CliState, key: string) { return cliProduction.voiceOf(this, state, key); }

  async commandVoiceList(args: Args) { return cliProduction.commandVoiceList(this, args); }

  async commandVoiceAssign(args: Args) { return cliProduction.commandVoiceAssign(this, args); }

  async commandVoiceRun(args: Args) { return cliProduction.commandVoiceRun(this, args); }

  // ---- 三期 group/layout 画布作用域最小形 ----
  nodeSize(node: CanvasNode) { return cliProduction.nodeSize(this, node); }

  absolutePosition(canvas: CanvasRef, node: CanvasNode) { return cliProduction.absolutePosition(this, canvas, node); }

  groupKeyOf(node: CanvasNode) { return cliProduction.groupKeyOf(this, node); }

  async commandGroupList(args: Args) { return cliProduction.commandGroupList(this, args); }

  async commandGroupCreate(args: Args) { return cliProduction.commandGroupCreate(this, args); }

  async commandGroupDissolve(args: Args) { return cliProduction.commandGroupDissolve(this, args); }

  layoutTargets(refs: CanvasRef[], args: Args) { return cliProduction.layoutTargets(this, refs, args); }

  async commandLayoutArrange(args: Args) { return cliProduction.commandLayoutArrange(this, args); }

  async commandLayoutAlign(args: Args) { return cliProduction.commandLayoutAlign(this, args); }

  async readLog() { return cliMisc.readLog(this); }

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
