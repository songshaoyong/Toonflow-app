import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type Args, type CanvasRef, CliError, type NodeRef, flag, generationTypes, hasFlag, hashText, keySelectors, nodeKey, nodeLabel, parseAssetKey } from "./cliShared";
import type { CliService } from "./service";

// cliRef 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

export async function createRef(svc: CliService, refs: CanvasRef[], args: Args, changed: Set<CanvasRef>) {
  const fromKey = flag(args, "from");
  const toKey = flag(args, "to");
  if (!fromKey || !toKey) throw new CliError("PARAM_INVALID", "ref create 须 --from 与 --to", "未扣费；例 ref create --from cast/敖月.常态 --to E01/S03", 2, true);
  const [source] = svc.selectNodes(refs, [fromKey]);
  const [target] = svc.selectNodes(refs, [toKey]);
  if (source!.node.id === target!.node.id && source!.canvas.id === target!.canvas.id) {
    throw new CliError("PARAM_INVALID", `引用不能自环：${fromKey} → ${toKey}`, "未扣费；--from 与 --to 须为不同节点", 2, true);
  }
  // 未合格资产禁止连到视频：QC fail/未 QC/未选主图/未确认/规范不合格一律拦截（派生到图片节点不受此限）。
  if (parseAssetKey(fromKey) && generationTypes[target!.node.type ?? ""] === "video") {
    const status = svc.assetStatus(refs, await svc.readState(), fromKey);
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
    const existing = svc.allNodes(refs).find(item => item.key === refKey);
    if (existing) {
      referenceNode = existing;
    } else {
      const node = svc.nodeTemplate("remote-imageNode", `${nodeLabel(source!.node)}（引用）`, refKey);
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

export async function commandRefCreate(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const changed = new Set<CanvasRef>();
  const created = await svc.createRef(refs, args, changed);
  if (!hasFlag(args, "dry-run")) await svc.writeCanvases([...changed]);
  return { dryRun: hasFlag(args, "dry-run"), ...created };
}

export async function commandRefList(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const selectors = keySelectors(args);
  const sources = new Map(svc.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
  const match = (key: string) => !selectors.length
    || selectors.some(selector => selector.endsWith("/") ? key.startsWith(selector) : key === selector);
  const entries = new Map<string, any>();
  for (const item of svc.allNodes(refs).filter(entry => entry.node.data?.cliRef)) {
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
  for (const item of svc.allNodes(refs)) {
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

export async function commandEdgeSync(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const wanted = flag(args, "canvas");
  const selected = wanted ? [svc.pickCanvas(refs, args)] : refs;
  const dryRun = hasFlag(args, "dry-run");
  const byKey = new Map(svc.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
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
  if (toWrite.length) await svc.writeCanvases(toWrite);
  return { dryRun, report };
}

// ---- ref 生命周期 ----
export function refDeclarations(svc: CliService, refs: CanvasRef[]) {
  const entries: any[] = [];
  for (const item of svc.allNodes(refs)) {
    for (const decl of Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : []) {
      entries.push({ from: decl.fromKey, to: item.key, refKey: decl.refKey, refOrder: decl.refOrder, policy: decl.policy });
    }
  }
  return entries;
}

export async function commandRefRelationships(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? flag(args, "from") ?? "";
  if (!key) throw new CliError("PARAM_INVALID", "ref relationships 须 --key", "未扣费；例 ref relationships --key cast/敖月.常态", 2, true);
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  const declarations = svc.refDeclarations(refs);
  const instances = svc.allNodes(refs).filter(item => item.node.data?.cliRef)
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

export async function commandRefRefresh(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  const fromKey = flag(args, "from") ?? "";
  if (!key && !fromKey) throw new CliError("PARAM_INVALID", "ref refresh 须 --key <引用实例/镜头> 或 --from <母版>", "未扣费；例 ref refresh --key E01/S03@cast/敖月.常态", 2, true);
  const refs = await svc.listCanvasRefs();
  const byKey = new Map(svc.allNodes(refs).filter(item => item.key).map(item => [item.key, item]));
  const declarations = svc.refDeclarations(refs)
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
  if (changed.size) await svc.writeCanvases([...changed]);
  return { refreshed, hint: "pin 引用显式 refresh 才更新到母版最新主图；follow 本会自动跟随" };
}

export async function removeRefDeclarations(svc: CliService, refs: CanvasRef[], predicate: (decl: any) => boolean) {
  const changed = new Set<CanvasRef>();
  const removed: any[] = [];
  for (const item of svc.allNodes(refs)) {
    const declarations = Array.isArray(item.node.data?.cliRefs) ? item.node.data.cliRefs : [];
    const kept = declarations.filter((decl: any) => !predicate(decl));
    const dropped = declarations.filter((decl: any) => predicate(decl));
    if (!dropped.length) continue;
    item.node.data = { ...item.node.data, cliRefs: kept };
    changed.add(item.canvas);
    for (const decl of dropped) {
      removed.push({ from: decl.fromKey, to: item.key, refKey: decl.refKey });
      const instance = svc.allNodes(refs).find(entry => entry.key === decl.refKey && entry.key !== decl.fromKey);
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

export async function commandRefUnlink(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? "";
  if (!key) throw new CliError("PARAM_INVALID", "ref unlink 须 --key <引用实例>", "未扣费；例 ref unlink --key E01/S03@cast/敖月.常态 --yes", 2, true);
  const refs = await svc.listCanvasRefs();
  const matches = svc.refDeclarations(refs).filter(entry => entry.refKey === key);
  if (!matches.length) throw new CliError("TARGET_NOT_FOUND", `引用不存在：${key}`, "未扣费；ref list 看引用实例", 2, true);
  if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
    return { dryRun: true, unlink: matches, hint: "确认后加 --yes：删引用实例与连线，保留镜头节点" };
  }
  const { removed, changed } = await svc.removeRefDeclarations(refs, decl => decl.refKey === key);
  await svc.writeCanvases([...changed]);
  return { unlinked: removed };
}

export async function commandRefDissolve(svc: CliService, args: Args) {
  const key = keySelectors(args)[0] ?? flag(args, "from") ?? "";
  if (!key) throw new CliError("PARAM_INVALID", "ref dissolve 须 --key <母版>", "未扣费；例 ref dissolve --key cast/敖月.常态 --yes", 2, true);
  const refs = await svc.listCanvasRefs();
  const matches = svc.refDeclarations(refs).filter(entry => entry.from === key);
  if (hasFlag(args, "dry-run") || !hasFlag(args, "yes")) {
    return { dryRun: true, dissolve: matches, hint: matches.length ? "确认后加 --yes：解除全部引用（删引用实例/连线/声明），母版与镜头节点保留" : "该母版无引用" };
  }
  const { removed, changed } = await svc.removeRefDeclarations(refs, decl => decl.fromKey === key);
  if (changed.size) await svc.writeCanvases([...changed]);
  return { dissolved: removed };
}

export async function commandEdgeCreate(svc: CliService, args: Args, remove: boolean) {
  const fromKey = flag(args, "from");
  const toKey = flag(args, "to");
  if (!fromKey || !toKey) throw new CliError("PARAM_INVALID", `edge ${remove ? "delete" : "create"} 须 --from 与 --to`, "未扣费；例 edge create --from cast/敖月.常态 --to E01/S03", 2, true);
  const refs = await svc.listCanvasRefs();
  const [source] = svc.selectNodes(refs, [fromKey], { includeRefs: true });
  const [target] = svc.selectNodes(refs, [toKey], { includeRefs: true });
  if (!remove && source!.node.id === target!.node.id && source!.canvas.id === target!.canvas.id) {
    throw new CliError("PARAM_INVALID", `连线不能自环：${fromKey} → ${toKey}`, "未扣费；--from 与 --to 须为不同节点", 2, true);
  }
  if (source!.canvas.id !== target!.canvas.id) {
    throw new CliError("PARAM_INVALID", `跨画布不能直连（${source!.canvas.name} → ${target!.canvas.name}）`,
      "未扣费；跨画布用 ref create 建引用节点+连线", 2, true);
  }
  if (!remove && parseAssetKey(fromKey) && generationTypes[target!.node.type ?? ""] === "video") {
    const status = svc.assetStatus(refs, await svc.readState(), fromKey);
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
    await svc.writeCanvases([canvas]);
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
  await svc.writeCanvases([canvas]);
  return { from: fromKey, to: toKey, canvas: canvas.name, created: true };
}
