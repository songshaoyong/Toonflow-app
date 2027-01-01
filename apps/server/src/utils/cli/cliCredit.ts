import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getMediaPrice, listMediaModels } from "@/utils/media/generation";
import { createHeadlessCanvasContext } from "@/utils/canvas/headless";
import { currencyOf, dispatchBudgetCaps, type CliCurrency } from "./registry";
import { type Args, type CanvasRef, CliError, type NodeRef, assetPromptIssues, configHash, flag, generationTypes, hasFlag, hashText, keySelectors, modelIdentity, nodeKey, nodeStatus, parseArgs, parseAssetKey, safeParseMode } from "./cliShared";
import type { CliService } from "./service";

// cliCredit 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

// pending 口径（与即梦一致）：真待生成 = 无产物，或配置相对上次生成已变更。
// 已生成判定三层，任一成立即 excluded，绝不重报重生成重扣：
// 1) cliState 基线（generatedBaselines）产物标识对上：v3 哈希不等才 pending
//    （改词/改参/换参考图），标注字段变化不进 v3 哈希不误报；
// 2) 节点 cliConfigHash 为 v3（run 回写的是生成后规范化节点的哈希）：不等才 pending；
// 3) 存量无 hash / v2 旧哈希：v2 是生成前全字段哈希，生成后执行器规范化
//    （size ""→"2K"）与入库标注必然漂移、无法复算，视为已生成不重报，
//    estimate 时为其在 cliState 建立基线（见 seedLegacyBaselines），
//    之后改词靠基线检出。想重做已生成节点必须显式 estimate --force。
export function outputIdOf(item: NodeRef): string {
  const task = item.node.data?.mediaTask as Record<string, any> | undefined;
  if (task?.taskId) return `task:${task.taskId}`;
  const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
  const urls = Object.values(outputs).map((output: any) => output?.value?.url).filter(Boolean).sort();
  return urls.length ? `output:${urls.join("|")}` : "";
}

export function isPending(svc: CliService, item: NodeRef, force = false, baselines?: Record<string, any>) {
  const task = item.node.data?.mediaTask as Record<string, any> | undefined;
  if (task && ["submitting", "running"].includes(String(task.state))) return false;
  const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
  if (!Object.keys(outputs).length) return true;
  if (force) return true;
  const baseline = baselines?.[item.key];
  if (baseline && baseline.outputId === outputIdOf(item)) return baseline.hash !== configHash(item);
  const savedHash = item.node.data?.cliConfigHash;
  if (savedHash && String(savedHash).startsWith("v3:")) return savedHash !== configHash(item);
  return false;
}

// estimate 范围内的生成节点（pending 与 excluded 同一范围口径）。
export function scopedItems(svc: CliService, refs: CanvasRef[], args: Args): NodeRef[] {
  const selectors = keySelectors(args);
  return hasFlag(args, "all-pending")
    ? svc.allNodes(refs).filter(item => item.key && generationTypes[item.node.type ?? ""] && !svc.isRefInstance(item))
    : svc.selectNodes(refs, selectors, { generationOnly: true, includeRefs: hasFlag(args, "refs") });
}

export function pendingItems(svc: CliService, refs: CanvasRef[], args: Args, baselines?: Record<string, any>): NodeRef[] {
  // 范围必须显式：--all-pending 才全量，--key 才按 key；无 key 不默认全量
  // （--all-pending=false 更不能读成全量），estimate 入口先校验 scope。
  return scopedItems(svc, refs, args).filter(item => svc.isPending(item, hasFlag(args, "force"), baselines));
}

// estimate/run 范围口径：--key 与 --all-pending 二选一；两者同给或
// estimate 两者都不给（含 --all-pending=false 无 key）一律报错，不猜范围。
export function assertExplicitScope(svc: CliService, args: Args, commandLabel: string) {
  const selectors = keySelectors(args);
  if (hasFlag(args, "all-pending") && selectors.length) {
    throw new CliError("PARAM_INVALID", `${commandLabel} --key 与 --all-pending 不能同给（范围二选一）`,
      "未扣费；按 key 用 --key <key>，全量待生成用 --all-pending", 2, true);
  }
  return selectors;
}

export async function priceOf(svc: CliService, item: NodeRef): Promise<{ amount: number | null; currency: string; providerId: string; modelId: string }> {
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
    const quote = await getMediaPrice(svc.cwd, mediaType, request as never);
    const amount = (quote as any)?.totalAmount;
    return { amount: typeof amount === "number" ? amount : null, currency: currencyOf(identity.providerId, identity.modelId), ...identity };
  } catch {
    return { amount: null, currency: currencyOf(identity.providerId, identity.modelId), ...identity };
  }
}

export async function commandEstimate(svc: CliService, args: Args) {
  const selectors = svc.assertExplicitScope(args, "credit estimate");
  if (!hasFlag(args, "all-pending") && !selectors.length) {
    throw new CliError("PARAM_INVALID", "credit estimate 须显式范围：--key <key> 或 --all-pending（无 key 不默认全量，--all-pending=false 不是全量）",
      "未扣费；例 credit estimate --key cast/ 或 credit estimate --all-pending", 2, true);
  }
  const refs = await svc.listCanvasRefs();
  const scope = hasFlag(args, "all-pending") ? "all-pending" : "keys";
  const force = hasFlag(args, "force");
  const scoped = scopedItems(svc, refs, args);
  // 存量已生成节点（有产物、无 v3 哈希、基线缺失或产物已换）一次性建基线：
  // 当前配置视为生成配置写入 cliState（不改画布节点），本次 excluded，
  // 之后改词/改参哈希不等才重新 pending。升级前已改词想重做的用 --force。
  // v3 哈希节点不建基线：哈希不等是真改词 pending，建基线会把 pending 吞掉。
  const legacyBaselinesSeeded: string[] = [];
  const baselines = await svc.updateState(current => {
    current.generatedBaselines ??= {};
    for (const item of scoped) {
      const task = item.node.data?.mediaTask as Record<string, any> | undefined;
      if (task && ["submitting", "running"].includes(String(task.state))) continue;
      const outputs = item.node.data?.outputs && typeof item.node.data.outputs === "object" ? item.node.data.outputs : {};
      if (!Object.keys(outputs).length) continue;
      if (String(item.node.data?.cliConfigHash ?? "").startsWith("v3:")) continue;
      const outputId = outputIdOf(item);
      if (current.generatedBaselines[item.key]?.outputId === outputId) continue;
      current.generatedBaselines[item.key] = {
        hash: configHash(item), outputId, at: new Date().toISOString(), source: "estimate-legacy-seed",
      };
      legacyBaselinesSeeded.push(item.key);
    }
    return current.generatedBaselines;
  });
  const items = scoped.filter(item => svc.isPending(item, force, baselines));
  const excludedKeys = force ? [] : scoped.filter(item => !items.includes(item)).map(item => item.key);
  const lines: any[] = [];
  const totals: Record<string, number> = {};
  for (const item of items) {
    const price = await svc.priceOf(item);
    let invalid: string | null = null;
    try {
      await svc.validateRunItem(item, args, refs);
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
          incomingRefs: svc.incomingEdges(item.canvas, item.node.id).length,
          referencedAssets: svc.referencedAssetKeys(refs, item),
        } : {}),
      },
      configHash: configHash(item),
    });
  }
  const quoteToken = `q_${randomUUID().slice(0, 8)}`;
  const invalidCount = lines.filter(line => line.invalid).length;
  // quote 绑定清单：key+配置哈希+金额的清单哈希，approve/run 核对同一清单，防报A跑B/清单漂移。
  const manifestHash = hashText(JSON.stringify(lines.map(line => [line.key, line.configHash, line.amount, line.currency])));
  const state = await svc.updateState(current => {
    current.quotes[quoteToken] = {
      keys: lines.map(line => line.key), hashes: Object.fromEntries(lines.map(line => [line.key, line.configHash])),
      totals, amounts: Object.fromEntries(lines.map(line => [line.key, { amount: line.amount, currency: line.currency }])),
      unknownCount: lines.filter(line => line.unknown).length, invalidCount,
      scope, force, manifestHash,
      approved: false, createdAt: new Date().toISOString(), actor: svc.actor,
    };
    return current;
  });
  return {
    items: lines, totals, scope, force, manifestHash,
    pendingCount: lines.length,
    // excluded 按本次范围口径（--key 与 --all-pending 一致）：范围内已生成
    // 且配置未变的节点数与清单，--force 时为 0（已生成也进报价）。
    alreadyGeneratedExcluded: excludedKeys.length,
    excludedKeys,
    legacyBaselinesSeeded,
    unknownCount: lines.filter(line => line.unknown).length,
    invalidCount,
    budgets: state.budgets, usage: state.usage,
    quoteToken, approved: false,
    hint: !lines.length
      ? `无真待生成节点（已有产物不重报${legacyBaselinesSeeded.length ? `；已为 ${legacyBaselinesSeeded.length} 个存量已生成节点建立基线，之后改词/改参才重新 pending` : ""}）；改配置或 estimate --force 才重报已生成`
      : invalidCount
        ? "有节点参数无效（见 items.invalid），改参后重新 estimate；报价两轮：批准后 credit approve <token>，再 node run"
        : "报价两轮：本轮只报价不提交；批准后 credit approve <token>，再 node run --quote-token <token>（清单已绑定 quote）",
  };
}

export async function commandApprove(svc: CliService, args: Args) {
  const token = args.positional[0] ?? flag(args, "quote-token");
  return svc.updateState(state => {
    const quote = token ? state.quotes[token] : undefined;
    if (!quote) throw new CliError("QUOTE_STALE", "报价不存在或已失效", "未扣费；重新 credit estimate 报价", 3, true);
    quote.approved = true;
    quote.approvedAt = new Date().toISOString();
    quote.approvedBy = svc.actor;
    return { quoteToken: token, approved: true, keys: quote.keys, totals: quote.totals, scope: quote.scope ?? "keys", force: !!quote.force, manifestHash: quote.manifestHash ?? null, invalidCount: quote.invalidCount ?? 0 };
  });
}

// 视频引用资产解析：cliRefs 声明 + 入边来源（引用实例 cliRef.fromKey / 资产母版直连 /
// 存量 E01/ref-<名>.<变体> 按名解析母版）。estimate/run/浏览器生成共用同一解析。
export function referencedAssetKeys(svc: CliService, refs: CanvasRef[], item: NodeRef): string[] {
  const keys = new Set<string>();
  const add = (key: unknown) => { if (typeof key === "string" && parseAssetKey(key)) keys.add(key); };
  for (const decl of Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : []) add(decl?.fromKey);
  const all = svc.allNodes(refs);
  for (const edge of svc.incomingEdges(item.canvas, item.node.id)) {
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

export async function validateRunItem(svc: CliService, item: NodeRef, args: Args, refs?: CanvasRef[]) {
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
    const state = await svc.readState();
    const record = state.assets.variants[item.key];
    if (!record?.confirm) {
      throw new CliError("PRECONDITION_FAILED", `${item.key} 设定未确认`,
        `未扣费；外部入口 asset confirm --key ${item.key} 确认提示词/字段后再 estimate/run（画布 agent 不得自确认）`, 3, true);
    }
    if (record.confirm.promptHash !== svc.assetConfirmHash(item, record)) {
      throw new CliError("PRECONDITION_FAILED", `${item.key} 确认后提示词/字段已改，确认失效`,
        `未扣费；重新 asset confirm --key ${item.key} 后再 estimate/run`, 3, true);
    }
  }
  if (!identity) throw new CliError("PARAM_INVALID", `${item.key} 未选模型`, "未扣费；node update --model <模型ID> 后重新报价", 2, true);
  // 参考图同脸诚实门禁：图片节点有图片入边但模型只声明 text 模式（供应商不传参考图），
  // 不假装同脸——estimate invalid/run 拦截，明确降级须 --allow-anchor-only（只靠锚点复用）。
  if (mediaType === "image") {
    const imageIncoming = svc.incomingEdges(item.canvas, item.node.id).filter(edge => {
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
    const allRefs = refs ?? await svc.listCanvasRefs();
    const referenced = svc.referencedAssetKeys(allRefs, item);
    if (referenced.length) {
      const state = await svc.readState();
      const unqualified = referenced
        .map(key => svc.assetStatus(allRefs, state, key))
        .filter(status => !status.qualified);
      if (unqualified.length) {
        throw new CliError("QC_FAILED",
          `${item.key} 引用的资产未合格，禁止视频生成：${unqualified.map(status => `${status.key}（${status.gaps.map(gap => gap.reason).join("；") || "未合格"}）`).join("；")}`,
          "未扣费；先 asset completeness 看缺口，补齐规范/确认/QC pass/选主图后重新 estimate（--allow-no-ref 不放行未合格引用）",
          3, true, false, { unqualified: unqualified.map(status => ({ key: status.key, gaps: status.gaps })) });
      }
    }
    const incoming = svc.incomingEdges(item.canvas, item.node.id);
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

export async function commandRun(svc: CliService, args: Args) {
  const token = flag(args, "quote-token");
  const state = await svc.readState();
  const quote = token ? state.quotes[token] : undefined;
  if (!quote) throw new CliError("QUOTE_STALE", "run 必须带有效 quote-token", "未扣费；先 credit estimate 报价、credit approve 批准", 3, true);
  const dryRun = hasFlag(args, "dry-run");
  const scopeSelectors = svc.assertExplicitScope(args, "node run");
  if (flag(args, "all-pending") === "false" && !scopeSelectors.length) {
    throw new CliError("PARAM_INVALID", `node run --all-pending=false 无 --key 范围不明（quote 范围=${quote.scope ?? "keys"}，不按全量/清单猜）`,
      "未扣费；按 key 用 --key <key>，全量用 --all-pending，不带范围开关按 quote 绑定清单", 2, true);
  }
  if (!quote.approved && !dryRun) throw new CliError("QUOTE_STALE", "报价尚未批准（报价两轮关口）", "未扣费；先 credit approve <token>", 3, true);
  const refs = await svc.listCanvasRefs();
  // run --all-pending 清单确认：当前真待生成清单必须与 quote 绑定清单完全一致，
  // 多了/少了都停下重新报价，杜绝照旧报价全量重生成重扣。
  if (hasFlag(args, "all-pending")) {
    if (quote.scope !== "all-pending") {
      throw new CliError("QUOTE_STALE", "run --all-pending 须配 estimate --all-pending 的 quote", "未扣费；重新 credit estimate --all-pending 报价", 3, true);
    }
    const currentKeys = svc.pendingItems(refs, parseArgs(["--all-pending", ...(quote.force ? ["--force"] : [])]), state.generatedBaselines).map(item => item.key).sort();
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
    ? svc.selectNodes(refs, selectors, { generationOnly: true, includeRefs: hasFlag(args, "refs") })
    : quote.keys.length ? svc.selectNodes(refs, quote.keys, { generationOnly: true, includeRefs: true }) : [];
  for (const item of items) {
    if (!quote.keys.includes(item.key)) {
      throw new CliError("QUOTE_STALE", `${item.key} 不在报价范围内（报A跑B拦截）`, "未扣费；重新 estimate 报价", 3, true);
    }
    if (quote.hashes[item.key] !== configHash(item)) {
      throw new CliError("QUOTE_STALE", `${item.key} 配置已变，报价失效`, "未扣费；重新 estimate+approve", 3, true);
    }
    if (dryRun) {
      // dry-run 预检收集问题不拦截，让 AI 一次看全会卡在哪。
      try { await svc.validateRunItem(item, args, refs); }
      catch (error) { validationErrors.push(error instanceof Error ? error.message : String(error)); }
    } else {
      await svc.validateRunItem(item, args, refs);
    }
  }
  if (!dryRun && (quote as any).invalidCount > 0) {
    throw new CliError("PARAM_INVALID", `报价含 ${(quote as any).invalidCount} 项参数无效节点`, "未扣费；看 estimate 的 items.invalid 改参后重新报价", 2, true);
  }
  if (!dryRun && (quote as any).unknownCount > 0 && !hasFlag(args, "allow-unknown-price")) {
    throw new CliError("QUOTE_STALE", `报价含 ${(quote as any).unknownCount} 项无法估价, 预算无法核对`,
      "未扣费; 先给模型补单价, 或外部入口显式 --allow-unknown-price 放行(入日志)", 3, true);
  }
  if (svc.actor === "canvas-agent" && hasFlag(args, "allow-unknown-price")) {
    throw new CliError("PERMISSION_DENIED", "画布 agent 无权放行未知价格", "未扣费; 等外部入口放行", 3, false);
  }
  // 与 pending 同口径：有产物（存量无 hash 也算）且配置未变不重提交，除非 quote 是 --force 清单。
  const runnable = items.filter(item => svc.isPending(item, !!quote.force, state.generatedBaselines));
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
  const dispatch = svc.dispatchId ? state.dispatches?.[svc.dispatchId] : undefined;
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
  const consumed = await svc.updateState(current => {
    const currentQuote = current.quotes[token!];
    if (!currentQuote || currentQuote.consumedAt) return false;
    currentQuote.consumedAt = new Date().toISOString();
    return true;
  });
  if (!consumed) {
    throw new CliError("QUOTE_STALE", "报价已被消费（防重复提交）", "未重复扣费；用 node result 续查已提交任务", 3, false);
  }
  const headless = await createHeadlessCanvasContext(svc.cwd, {});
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
    }
  } catch (error) {
    submitError = error;
  } finally {
    headless.dispose();
  }
  // 生成标记只写已提交节点，且哈希从提交后的新鲜节点算：执行器提交时已
  // 规范化 size/ratio/duration/mode 等并写回画布，用提交前旧节点算哈希
  // 必然与生成后不一致（v2 三值不一致的根源之一）。基线同步记 cliState。
  const submittedKeys = new Set(submitted.map(entry => entry.key));
  const submittedItems = runnable.filter(item => submittedKeys.has(item.key));
  const changed = new Set(submittedItems.map(item => item.canvas));
  const freshRefs = await svc.listCanvasRefs();
  const toWrite: CanvasRef[] = [];
  const newBaselines: Record<string, { hash: string; outputId: string; at: string; source: string }> = {};
  for (const ref of changed) {
    const fresh = freshRefs.find(entry => entry.id === ref.id);
    if (!fresh) continue;
    for (const item of submittedItems.filter(entry => entry.canvas.id === ref.id)) {
      const node = fresh.canvas.nodes.find(entry => entry.id === item.node.id);
      if (!node) continue;
      const freshItem = { canvas: fresh, node, key: item.key };
      const hash = configHash(freshItem);
      node.data = { ...node.data, cliConfigHash: hash };
      newBaselines[item.key] = { hash, outputId: outputIdOf(freshItem), at: new Date().toISOString(), source: "node-run" };
    }
    toWrite.push(fresh);
  }
  if (toWrite.length) await svc.writeCanvases(toWrite);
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
  await svc.updateState(current => {
    current.generatedBaselines = { ...(current.generatedBaselines ?? {}), ...newBaselines };
    for (const [currency, amount] of Object.entries(chargedTotals)) {
      current.usage[currency] = (current.usage[currency] ?? 0) + amount;
    }
    if (svc.dispatchId && current.dispatches?.[svc.dispatchId]) {
      const record = current.dispatches[svc.dispatchId];
      record.usedByCurrency = { credits: record.usedCredits ?? 0, rhCoins: 0, localSeconds: 0, ...(record.usedByCurrency ?? {}) };
      for (const [currency, amount] of Object.entries(chargedTotals)) {
        record.usedByCurrency[currency] = (record.usedByCurrency[currency] ?? 0) + amount;
      }
      record.usedCredits = record.usedByCurrency.credits ?? 0;
      record.usedCalls = (record.usedCalls ?? 0) + submitted.length;
    }
    current.runs.push({
      at: new Date().toISOString(), actor: svc.actor, dispatchId: svc.dispatchId ?? null,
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
    const result = await svc.commandResult(parseArgs(["--key", items.map(item => item.key).join(","), "--wait", String(waitSeconds)]));
    return { submitted, totals: chargedTotals, result };
  }
  return { submitted, skipped, totals: chargedTotals, hint: "用 node result --key <key> 续查，只查不重提" };
}

export async function commandResult(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  let items: NodeRef[];
  if (hasFlag(args, "all-running")) {
    items = svc.allNodes(refs).filter(item => item.key && nodeStatus(item.node) === "running");
  } else {
    items = svc.selectNodes(refs, keySelectors(args), { generationOnly: true, includeRefs: hasFlag(args, "refs") });
  }
  const waitSeconds = Math.min(Number(flag(args, "wait") ?? 0) || 0, 900);
  const deadline = Date.now() + waitSeconds * 1000;
  const headless = await createHeadlessCanvasContext(svc.cwd, {});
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
        const downloaded = outDir && !running ? await svc.downloadOutputs(items, outDir) : undefined;
        return { results, running, ...(downloaded ? { out: outDir, files: downloaded } : {}), hint: running ? "仍在生成，稍后 node result 续查，绝不重提" : "全部终态" };
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, 5000));
    }
  } finally {
    headless.dispose();
  }
}

export async function commandReset(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const items = svc.selectNodes(refs, keySelectors(args), { generationOnly: true, includeRefs: hasFlag(args, "refs") });
  const headless = await createHeadlessCanvasContext(svc.cwd, {});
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
