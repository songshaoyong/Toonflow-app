import { mkdir, readdir, readFile, stat } from "@toonflow/file";
import { basename, dirname, join } from "node:path";
import { copyFile } from "node:fs/promises";
import { resolveAssetPath, writeAssetFile } from "@/utils/assets";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { listMediaModels } from "@/utils/media/generation";
import { type Args, type CanvasRef, CliError, type CliState, type NodeRef, assembleAssetPrompt, assetAnchorLabels, assetPromptIssues, assetSegment, flag, flagAll, hasFlag, hashText, isBaseVariant, keySelectors, modelIdentity, nodeLabel, parseAnchorsFromPrompt, parseAssetKey, parseEntityKey, stableStringify } from "./cliShared";
import type { CliService } from "./service";

// cliAsset 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

export async function commandAssetImport(svc: CliService, args: Args) {
  const variantKey = flag(args, "key");
  if (variantKey) {
    // 手动上传通道：工作区图片登记为变体当前图/候选（不自动 QC/主图/入库）。
    if (!parseAssetKey(variantKey)) throw new CliError("PARAM_INVALID", `asset import --key 须变体 key：${variantKey}`, "未扣费；例 cast/敖月.常态", 2, true);
    const imagePath = flag(args, "path") ?? flag(args, "target");
    if (!imagePath) throw new CliError("PARAM_INVALID", "asset import --key 须 --path <工作区图片路径>", "未扣费；先 resource upload --file <本地图>", 2, true);
    const { path: absolute } = await resolveWorkspacePath(svc.cwd, imagePath);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `工作区图片不存在：${imagePath}`, "未扣费；先 resource upload 上传", 2, true);
    const refs = await svc.listCanvasRefs();
    const [item] = svc.selectNodes(refs, [variantKey]);
    item!.node.data = {
      ...item!.node.data,
      outputs: { image: { dataType: "IMAGE", value: { url: imagePath, mimeType: `image/${imagePath.split(".").pop()?.replace("jpg", "jpeg") ?? "png"}` } } },
    };
    await svc.writeCanvases([item!.canvas]);
    return { key: variantKey, image: imagePath, candidates: await svc.candidateList(item!), hint: `qc verdict --key ${variantKey} 看图判定后 asset main 选主图` };
  }
  const sourcePath = flag(args, "path");
  if (!sourcePath) throw new CliError("PARAM_INVALID", "library import 须 --path <素材库相对路径>", "未扣费；先 library list --query <词>", 2, true);
  const resolved = await resolveAssetPath(sourcePath);
  const info = await stat(resolved.path).catch(() => null);
  if (!info?.isFile()) throw new CliError("TARGET_NOT_FOUND", `素材不存在：${sourcePath}`, "未扣费；先 library list 查准确路径", 2, true);
  const target = flag(args, "target") ?? `assets/imported/${basename(sourcePath)}`;
  const { path: targetPath } = await resolveWorkspacePath(svc.cwd, target, true);
  await mkdir(dirname(targetPath), { recursive: true });
  await copyFile(resolved.path, targetPath);
  return { source: sourcePath, workspacePath: target, size: info.size };
}

// ---- 二期实体资产命令族 ----
export function assetConfirmHash(svc: CliService, item: NodeRef, record: any) {
  return hashText(stableStringify({
    prompt: String(item.node.data?.prompt ?? ""),
    basic: record?.fields?.basic ?? "", voice: record?.fields?.voice ?? "",
  }));
}

// 变体状态与缺口：合格 = 有图+规范过+确认+QC pass（绑主图路径）+主图及理由。
export function assetStatus(svc: CliService, refs: CanvasRef[], state: CliState, key: string) {
  const parts = parseAssetKey(key)!;
  const item = svc.allNodes(refs).find(entry => entry.key === key && !svc.isRefInstance(entry));
  const record = state.assets.variants[key] ?? {};
  const prompt = String(item?.node.data?.prompt ?? "");
  const issues = item ? assetPromptIssues(key, prompt) : [];
  const outputUrl = (Object.values(item?.node.data?.outputs ?? {})[0] as any)?.value?.url ?? null;
  const hasImage = typeof outputUrl === "string" && !!outputUrl;
  const confirmed = !!item && !!record.confirm && record.confirm.promptHash === svc.assetConfirmHash(item, record);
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
  const voice = parts.type === "cast" ? svc.voiceOf(state, key) : null;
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
export function expectedAssetKeys(svc: CliService, refs: CanvasRef[], state: CliState) {
  const keys = new Set<string>(state.assets.expected.filter(key => parseAssetKey(key)));
  for (const item of svc.allNodes(refs)) {
    if (parseAssetKey(item.key) && !svc.isRefInstance(item)) keys.add(item.key);
    const fromKey = item.node.data?.cliRef?.fromKey;
    if (typeof fromKey === "string" && parseAssetKey(fromKey)) keys.add(fromKey);
    for (const decl of Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : []) {
      if (typeof decl?.fromKey === "string" && parseAssetKey(decl.fromKey)) keys.add(decl.fromKey);
    }
  }
  return [...keys].sort();
}

export async function commandAssetExpect(svc: CliService, args: Args) {
  const keys = keySelectors(args);
  if (!keys.length) throw new CliError("PARAM_INVALID", "asset expect 须 --key cast/<实体>.<变体>", "未扣费；例 asset expect --key cast/敖月.冻僵", 2, true);
  for (const key of keys) {
    if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `预期 key 须 cast/scene/prop/<实体>.<变体>：${key}`, "未扣费；例 cast/敖月.冻僵、scene/雪坳.夜晚、prop/玄铁令牌.常态", 2, true);
  }
  const remove = hasFlag(args, "remove");
  const expected = await svc.updateState(state => {
    const set = new Set(state.assets.expected);
    for (const key of keys) remove ? set.delete(key) : set.add(key);
    state.assets.expected = [...set].sort();
    return state.assets.expected;
  });
  return { expected, changed: keys, removed: remove, hint: "asset completeness 看三栏缺口" };
}

// 实体对账（只读）：cliState 与画布扫描核对，孤儿/断引用/入库未合格明示，绝不自动删除或修复。
export async function commandAssetReconcile(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const all = svc.allNodes(refs);
  const assetNodes = all.filter(item => parseAssetKey(item.key) && !svc.isRefInstance(item));
  const nodeKeys = new Set(assetNodes.map(item => item.key));
  const expected = svc.expectedAssetKeys(refs, state);
  const recordKeys = Object.keys(state.assets.variants).filter(key => parseAssetKey(key));
  const byKey = new Map<string, NodeRef[]>();
  for (const item of all.filter(entry => entry.key)) {
    byKey.set(item.key, [...(byKey.get(item.key) ?? []), item]);
  }
  const duplicateKeys = [...byKey.entries()].filter(([, items]) => items.length > 1)
    .map(([key, items]) => ({ key, nodes: items.map(item => ({ canvas: item.canvas.name, id: item.node.id })) }));
  const declarations = svc.refDeclarations(refs);
  const brokenFrom = declarations.filter(decl => parseAssetKey(decl.from) && !nodeKeys.has(decl.from));
  const brokenRefKey = declarations.filter(decl => !byKey.has(decl.refKey));
  const staleInstances = all.filter(item => item.node.data?.cliRef)
    .map(item => {
      const source = all.find(entry => entry.key === item.node.data.cliRef.fromKey);
      const version = hashText(JSON.stringify(source?.node.data?.outputs ?? {}));
      return { key: item.key, from: item.node.data.cliRef.fromKey, stale: !!item.node.data.cliRef.stale || version !== item.node.data.cliRef.mainVersion, sourceExists: !!source };
    }).filter(entry => entry.stale || !entry.sourceExists);
  const statuses = expected.map(key => svc.assetStatus(refs, state, key));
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

export async function commandAssetCompleteness(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const type = flag(args, "type");
  const wanted = keySelectors(args)[0];
  let keys = svc.expectedAssetKeys(refs, state);
  if (type) keys = keys.filter(key => parseAssetKey(key)!.type === type);
  if (wanted) {
    const entity = parseEntityKey(wanted);
    keys = keys.filter(key => entity ? parseAssetKey(key)!.entityKey === wanted : key === wanted);
  }
  const variants = keys.map(key => svc.assetStatus(refs, state, key));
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
    .filter(key => parseAssetKey(key) && !svc.allNodes(refs).some(item => item.key === key));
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

export async function candidateList(svc: CliService, item: NodeRef) {
  // 候选编号稳定：节点产物目录文件 + 主图/QC 记录过的路径 + 当前图，按文件 mtime 排序编号，
  // 同一候选多次枚举编号不变（选图/QC 绑定路径，不靠编号漂移）。
  const paths = new Set<string>();
  const dir = `assets/${item.node.id}`;
  const { path: absoluteDir } = await resolveWorkspacePath(svc.cwd, dir).catch(() => ({ path: "" }));
  const entries = absoluteDir ? await readdir(absoluteDir, { withFileTypes: true }).catch(() => []) : [];
  for (const entry of entries) {
    if (entry.isFile() && /\.(png|jpe?g|webp|gif)$/i.test(entry.name)) paths.add(`${dir}/${entry.name}`);
  }
  const record = (await svc.readState()).assets.variants[item.key] ?? {};
  for (const path of [record.main?.path, record.qc?.path,
    ...((record.qcHistory ?? []).map((entry: any) => entry?.path))]) {
    if (typeof path === "string" && path) paths.add(path);
  }
  const outputUrl = (Object.values(item.node.data?.outputs ?? {})[0] as any)?.value?.url ?? null;
  if (typeof outputUrl === "string" && outputUrl) paths.add(outputUrl);
  const withInfo = [];
  for (const path of paths) {
    const { path: absolute } = await resolveWorkspacePath(svc.cwd, path).catch(() => ({ path: "" }));
    const info = absolute ? await stat(absolute).catch(() => null) : null;
    withInfo.push({ path, mtime: info?.mtimeMs ?? 0, size: info?.size });
  }
  withInfo.sort((left, right) => left.mtime - right.mtime || left.path.localeCompare(right.path));
  return withInfo.map((entry, index) => ({
    n: index + 1, path: entry.path, current: entry.path === outputUrl, size: entry.size,
  }));
}

export async function commandAssetGet(svc: CliService, args: Args) {
  const key = keySelectors(args)[0];
  if (!key) throw new CliError("PARAM_INVALID", "asset get 须 --key cast/敖月 或 cast/敖月.常态", "未扣费；先 asset list 看实体", 2, true);
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const entity = parseEntityKey(key);
  const variantKeys = entity
    ? svc.expectedAssetKeys(refs, state).filter(entry => parseAssetKey(entry)!.entityKey === key)
    : parseAssetKey(key) ? [key] : null;
  if (!variantKeys) throw new CliError("PARAM_INVALID", `key 须实体或变体：${key}`, "未扣费；例 cast/敖月、cast/敖月.常态", 2, true);
  if (!variantKeys.length) throw new CliError("TARGET_NOT_FOUND", `实体不存在：${key}`, "未扣费；asset expect 登记预期或 asset build 建变体", 2, true);
  const variants = [];
  for (const variantKey of variantKeys) {
    const status = svc.assetStatus(refs, state, variantKey);
    const item = svc.allNodes(refs).find(entry => entry.key === variantKey && !svc.isRefInstance(entry));
    const referencedBy = svc.allNodes(refs)
      .filter(entry => entry.node.data?.cliRef?.fromKey === variantKey
        || (Array.isArray(entry.node.data?.cliRefs) && entry.node.data.cliRefs.some((decl: any) => decl.fromKey === variantKey)))
      .map(entry => entry.key);
    const derived = Object.entries(state.assets.variants)
      .filter(([, record]: [string, any]) => record?.derivedFrom === variantKey).map(([derivedKey]) => derivedKey);
    variants.push({
      ...status,
      prompt: item ? String(item.node.data?.prompt ?? "") : null,
      model: item ? modelIdentity(item.node) : null,
      candidates: item ? await svc.candidateList(item) : [],
      referencedBy, derivedVariants: derived,
      impact: { referencedBy: referencedBy.length, derivedVariants: derived.length },
    });
  }
  return entity
    ? { entityKey: key, type: entity.type, entity: entity.entity, variants }
    : variants[0];
}

export async function commandAssetEntities(svc: CliService, args: Args) {
  const completeness = await svc.commandAssetCompleteness(args);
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

export function parseAnchorFlags(svc: CliService, args: Args) {
  const anchors = new Map<string, string>();
  for (const pair of flagAll(args, "anchor")) {
    const eq = pair.indexOf("=");
    if (eq < 1) throw new CliError("PARAM_INVALID", `--anchor 格式应为 标签=内容：${pair}`, "未扣费；例 --anchor 发型=白霜长发", 2, true);
    anchors.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return anchors;
}

export async function buildAssetNode(svc: CliService, refs: CanvasRef[], key: string, prompt: string, args: Args, changed: Set<CanvasRef>) {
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
  return svc.upsertNode(refs, synthetic, changed);
}

export async function commandAssetBuild(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  const parts = parseAssetKey(key);
  if (!parts) throw new CliError("PARAM_INVALID", `asset build --key 须 cast/scene/prop/<实体>.<变体>：${key}`, "未扣费；例 cast/敖月.常态", 2, true);
  const style = flag(args, "style") ?? "";
  const anchors = svc.parseAnchorFlags(args);
  const prompt = assembleAssetPrompt(parts, style, anchors);
  const issues = assetPromptIssues(key, prompt);
  if (issues.length) {
    throw new CliError("PARAM_INVALID", `${key} 拼装后仍不合格：${issues.join("；")}`,
      `未扣费、未写入；锚点须逐项：${assetAnchorLabels[parts.type]!.map(label => `--anchor ${label}=<内容>`).join(" ")}，画风摘要≤80字无镜头/状态词`, 2, true, false, { issues, prompt });
  }
  const refs = await svc.listCanvasRefs();
  const changed = new Set<CanvasRef>();
  const item = await svc.buildAssetNode(refs, key, prompt, args, changed);
  if (!hasFlag(args, "dry-run")) {
    await svc.writeCanvases([...changed]);
    await svc.updateState(state => {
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

export async function commandAssetConfirm(svc: CliService, args: Args) {
  const selectors = keySelectors(args);
  if (!selectors.length) throw new CliError("PARAM_INVALID", "asset confirm 须 --key", "未扣费；例 asset confirm --key cast/敖月.常态", 2, true);
  const refs = await svc.listCanvasRefs();
  const items = svc.selectNodes(refs, selectors).filter(item => parseAssetKey(item.key));
  if (!items.length) throw new CliError("TARGET_NOT_FOUND", `无资产变体匹配：${selectors.join("、")}`, "未扣费；先 asset completeness 看变体", 2, true);
  for (const item of items) {
    const issues = assetPromptIssues(item.key, String(item.node.data?.prompt ?? ""));
    if (issues.length) {
      throw new CliError("PARAM_INVALID", `${item.key} 规范不合格不能确认：${issues.join("；")}`,
        `未扣费、未确认；先 asset build --key ${item.key} 修提示词`, 2, true, false, { issues });
    }
  }
  const confirmed = await svc.updateState(state => items.map(item => {
    const record = state.assets.variants[item.key] ?? {};
    record.fields = {
      ...(record.fields ?? {}),
      ...(flag(args, "basic") !== undefined ? { basic: flag(args, "basic") } : {}),
      ...(flag(args, "voice") !== undefined ? { voice: flag(args, "voice") } : {}),
    };
    record.confirm = { promptHash: svc.assetConfirmHash(item, record), at: new Date().toISOString(), by: svc.actor };
    state.assets.variants[item.key] = record;
    return { key: item.key, promptHash: record.confirm.promptHash };
  }));
  return { confirmed, hint: "credit estimate 报价后 approve 再 run" };
}

// 合格才入库母版：规范过+已确认（哈希未失效）+QC pass 绑主图+主图及理由+主图即当前图，
// 缺一不入库（未确认/规范坏的图不许进素材库冒充母版）。失败显式记录，不假装成功。
export async function maybeIngestAsset(svc: CliService, state: CliState, key: string, item: NodeRef) {
  const record = state.assets.variants[key] ?? {};
  const main = record.main;
  const outputUrl = (Object.values(item.node.data?.outputs ?? {})[0] as any)?.value?.url ?? null;
  const missing: string[] = [];
  if (assetPromptIssues(key, String(item.node.data?.prompt ?? "")).length) missing.push("规范不合格");
  if (!record.confirm || record.confirm.promptHash !== svc.assetConfirmHash(item, record)) missing.push("设定未确认/确认失效");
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
    const { path: sourcePath } = await resolveWorkspacePath(svc.cwd, main.path);
    const content = await readFile(sourcePath);
    const parts = parseAssetKey(key)!;
    const category = parts.type === "cast" ? "角色" : parts.type === "scene" ? "场景" : "道具";
    const extension = (main.path.split(".").pop() || "png").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
    const libraryPath = `${basename(svc.cwd) || "项目"}/${category}/${parts.entity}-${parts.variant}-${hashText(main.path).slice(0, 8)}.${extension}`;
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

export async function commandAssetMain(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `asset main --key 须变体 key：${key}`, "未扣费；例 cast/敖月.常态", 2, true);
  const reason = (flag(args, "reason") ?? "").trim();
  if (!reason) throw new CliError("PARAM_INVALID", "选主图必须记理由 --reason", "未扣费；例 asset main --key cast/敖月.常态 --candidate 1 --reason \"板式完整脸对\"", 2, true);
  const candidateNumber = Number(flag(args, "candidate") ?? 0);
  const refs = await svc.listCanvasRefs();
  const [item] = svc.selectNodes(refs, [key]);
  const candidates = await svc.candidateList(item!);
  const candidate = candidates.find(entry => entry.n === candidateNumber);
  if (!candidate) {
    throw new CliError("TARGET_NOT_FOUND", `候选图不存在：--candidate ${flag(args, "candidate") ?? "（未给）"}（共 ${candidates.length} 张）`,
      `未扣费；asset get --key ${key} 看候选编号`, 2, true, false, { candidates });
  }
  const referencedBy = svc.allNodes(refs)
    .filter(entry => entry.node.data?.cliRef?.fromKey === key
      || (Array.isArray(entry.node.data?.cliRefs) && entry.node.data.cliRefs.some((decl: any) => decl.fromKey === key)))
    .map(entry => entry.key);
  const state = await svc.readState();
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
  for (const entry of svc.allNodes(refs).filter(node => node.node.data?.cliRef?.fromKey === key)) {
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
  await svc.updateState(async current => {
    const record = current.assets.variants[key] ?? {};
    record.main = { candidate: candidateNumber, path: candidate.path, reason, at: new Date().toISOString(), by: svc.actor };
    current.assets.variants[key] = record;
    ingest = await svc.maybeIngestAsset(current, key, item!);
  });
  await svc.writeCanvases([...changed]);
  return { key, main: { candidate: candidateNumber, path: candidate.path, reason }, previousMain, impact: { referencedBy, refreshed, stale }, ingest };
}

export async function commandQcVerdict(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  if (!parseAssetKey(key)) throw new CliError("PARAM_INVALID", `qc verdict --key 须变体 key：${key}`, "未扣费；例 cast/敖月.常态", 2, true);
  const pass = hasFlag(args, "pass");
  const fail = hasFlag(args, "fail");
  if (pass === fail) throw new CliError("PARAM_INVALID", "qc verdict 须 --pass 或 --fail 二选一", "未扣费；例 qc verdict --key cast/敖月.常态 --fail --reason \"特写代替三视图\"", 2, true);
  const reason = (flag(args, "reason") ?? "").trim();
  if (!reason) throw new CliError("PARAM_INVALID", "QC 结论必须记理由 --reason（看图判定，不留口头结论）", "未扣费", 2, true);
  const refs = await svc.listCanvasRefs();
  const [item] = svc.selectNodes(refs, [key]);
  const candidates = await svc.candidateList(item!);
  const candidateNumber = flag(args, "candidate") ? Number(flag(args, "candidate")) : null;
  const candidate = candidateNumber !== null
    ? candidates.find(entry => entry.n === candidateNumber)
    : candidates.find(entry => entry.current) ?? candidates.at(-1);
  if (!candidate) throw new CliError("TARGET_NOT_FOUND", `${key} 无候选图可 QC`, "未扣费；先生成图片再 qc verdict", 2, true);
  let ingest: any;
  const verdict = await svc.updateState(async state => {
    const record = state.assets.variants[key] ?? {};
    record.qc = { verdict: pass ? "pass" : "fail", reason, candidate: candidate.n, path: candidate.path, at: new Date().toISOString(), by: svc.actor };
    record.qcHistory = [...(record.qcHistory ?? []), record.qc];
    state.assets.variants[key] = record;
    ingest = await svc.maybeIngestAsset(state, key, item!);
    return record.qc;
  });
  await svc.writeCanvases([item!.canvas]);
  return {
    key, qc: verdict, ingest,
    hint: pass ? `asset main --key ${key} --candidate ${candidate.n} --reason "<选图理由>"` : "已标待完善：禁止连视频/入库母版，改提示词或重生成后重新 QC",
  };
}

export async function commandQcList(svc: CliService, args: Args) {
  const state = await svc.readState();
  const selectors = keySelectors(args);
  const match = (key: string) => !selectors.length
    || selectors.some(selector => selector.endsWith("/") ? key.startsWith(selector) : key === selector || parseAssetKey(key)?.entityKey === selector);
  return {
    records: Object.entries(state.assets.variants)
      .filter(([key, record]: [string, any]) => match(key) && (record.qc || record.qcHistory?.length))
      .map(([key, record]: [string, any]) => ({ key, qc: record.qc ?? null, history: record.qcHistory ?? [] })),
  };
}

export async function commandAssetDerive(svc: CliService, args: Args) {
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
  const refs = await svc.listCanvasRefs();
  const [mother] = svc.selectNodes(refs, [fromKey]);
  const motherOutput = (Object.values(mother!.node.data?.outputs ?? {})[0] as any)?.value?.url;
  if (!motherOutput) throw new CliError("PRECONDITION_FAILED", `母版 ${fromKey} 还没有图片，不能派生`, `未扣费；先生成并 QC 母版：asset completeness --key ${fromParts.entityKey}`, 3, true);
  const state = await svc.readState();
  // 母版必须 qualified 才能派生：未确认/未 QC/无主图的母版派生会把不合格脸复制到所有状态变体。
  const motherStatus = svc.assetStatus(refs, state, fromKey);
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
  for (const [label, value] of svc.parseAnchorFlags(args)) anchors.set(label, value);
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
  const item = await svc.buildAssetNode(refs, key, prompt, deriveArgs, changed);
  // 自动带母版参考图入边/引用声明（同画布直连+声明，跨画布建引用实例）。
  const reference = await svc.createRef(refs, {
    flags: new Map([["from", [fromKey]], ["to", [key]], ["ref-order", ["1"]], ["policy", ["follow"]]]),
    positional: [],
  }, changed);
  const identity = modelIdentity(item.node);
  const models = await listMediaModels();
  const model = models.find(entry => entry.providerId === identity?.providerId && entry.modelId === identity?.modelId) as any;
  const modes = Array.isArray(model?.mode) ? model.mode.flatMap((mode: any) => Array.isArray(mode) ? mode : [mode]).map(String) : [];
  const supportsReference = modes.some((mode: string) => /imageReference|multiReference|singleImage|startFrame|endFrame|image/i.test(mode) && mode !== "text");
  if (!hasFlag(args, "dry-run")) {
    await svc.writeCanvases([...changed]);
    await svc.updateState(current => {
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
