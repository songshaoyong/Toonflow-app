import { writeAtomic } from "@toonflow/file";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { isHeadlessCanvasEnabled } from "@/utils/canvas/headless";
import { cliProtocolVersion, cliVersion } from "./registry";
import { type Args, type CanvasFile, type CanvasNode, type CanvasRef, CliError, type CliState, flag, hasFlag, hashText, nodeKey, nodeLabel } from "./cliShared";
import type { CliService } from "./service";

// cliCanvas 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

export async function commandStatus(svc: CliService) {
  const refs = await svc.listCanvasRefs();
  const state = await svc.readState();
  return {
    workspace: svc.cwd, canvases: refs.length,
    nodes: refs.reduce((sum, ref) => sum + ref.canvas.nodes.length, 0),
    keyedNodes: svc.allNodes(refs).filter(item => item.key).length,
    headlessEnabled: isHeadlessCanvasEnabled(),
    pendingPhase3: ["pre-review", "resource fit", "transcribe", "voice run 真 TTS（未接付费供应商）"],
    budgets: state.budgets, usage: state.usage, settings: state.settings,
    cliVersion, protocolVersion: cliProtocolVersion,
  };
}

export async function commandCanvasList(svc: CliService) {
  const refs = await svc.listCanvasRefs();
  return refs.map(ref => ({
    id: ref.id, name: ref.name, nodes: ref.canvas.nodes.length,
    edges: ref.canvas.edges.length, revision: ref.revision,
    keyed: ref.canvas.nodes.filter(node => nodeKey(node)).length,
  }));
}

export async function commandCanvasGet(svc: CliService, args: Args) {
  const refs = await svc.listCanvasRefs();
  const wanted = flag(args, "canvas");
  const selected = wanted ? [svc.pickCanvas(refs, args)] : refs;
  return {
    canvases: selected.map(ref => {
      const items = ref.canvas.nodes.map(node => ({ canvas: ref, node, key: nodeKey(node) }));
      const staleRefs = items.filter(item => item.node.data?.cliRef?.stale).map(item => item.key || item.node.id);
      return {
        id: ref.id, name: ref.name, revision: ref.revision,
        nodes: items.map(item => svc.nodeSummary(item)),
        edges: ref.canvas.edges.length,
        noKey: items.filter(item => !item.key).map(item => ({ id: item.node.id, label: nodeLabel(item.node), type: item.node.type })),
        staleRefs,
      };
    }),
    assetCompleteness: await (async () => {
      const state = await svc.readState();
      const keys = svc.expectedAssetKeys(refs, state);
      const variants = keys.map(key => svc.assetStatus(refs, state, key));
      return {
        expected: variants.length, existing: variants.filter(variant => variant.exists).length,
        qualified: variants.filter(variant => variant.qualified).length,
        incomplete: variants.filter(variant => !variant.qualified).map(variant => variant.key),
      };
    })(),
    nextHint: "无key节点用 key assign --auto --dry-run 预览补key；资产缺口 asset completeness",
  };
}

export async function commandCanvasCreate(svc: CliService, args: Args) {
  const title = flag(args, "title") ?? args.positional[0];
  if (!title || /[<>:"/\\|?*\x00-\x1f]/.test(title)) {
    throw new CliError("PARAM_INVALID", "画布标题无效", "未扣费；用法 canvas create --title <标题>", 2, true);
  }
  const refs = await svc.listCanvasRefs();
  const existing = refs.find(ref => ref.name === title);
  if (existing) return { id: existing.id, name: existing.name, created: false, revision: existing.revision };
  const id = `${title}.json`;
  const { path } = await resolveWorkspacePath(svc.cwd, id);
  const canvas: CanvasFile = { toonflowCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  const text = `${JSON.stringify(canvas, null, 2)}\n`;
  await writeAtomic(path, text);
  await svc.updateState(state => {
    state.settings[id] = { ...(state.settings[id] ?? {}), route: flag(args, "route") ?? "ai-drama" };
  });
  return { id, name: title, created: true, revision: hashText(text) };
}

export async function commandCanvasSettings(svc: CliService, args: Args) {
  return svc.updateState(async state => svc.applyCanvasSettings(state, args));
}

export async function applyCanvasSettings(svc: CliService, state: CliState, args: Args) {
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

export function suggestKey(svc: CliService, node: CanvasNode, canvasName = "", videoIndex = 0): string | null {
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

export async function commandKeyAssign(svc: CliService, args: Args) {
  const manualId = flag(args, "id");
  const manualKey = flag(args, "key");
  if (manualId || manualKey) {
    if (!manualId || !manualKey) {
      throw new CliError("PARAM_INVALID", "手动补 key 须同时给 --id 与 --key", "未扣费；先 canvas get 看无 key 节点 id，再 key assign --id <id> --key <key>", 2, true);
    }
    const refs = await svc.listCanvasRefs();
    const wantedCanvas = flag(args, "canvas");
    const hits = svc.allNodes(refs).filter(item => item.node.id === manualId && (!wantedCanvas || item.canvas.name === wantedCanvas || item.canvas.id === wantedCanvas));
    if (!hits.length) throw new CliError("TARGET_NOT_FOUND", `找不到节点 id：${manualId}`, "未扣费；先 canvas get 看无 key 清单", 2, true);
    if (hits.length > 1) throw new CliError("PARAM_INVALID", `节点 id 在多个画布重复：${manualId}`, "未扣费；加 --canvas 指定画布", 2, true);
    const item = hits[0]!;
    const taken = svc.allNodes(refs).find(entry => entry.key === manualKey && entry.node.id !== manualId);
    if (taken) throw new CliError("PARAM_INVALID", `key 已被占用：${manualKey}（${taken.canvas.name} ${nodeLabel(taken.node)}）`, "未扣费；换一个 key", 2, true);
    const previousKey = item.key || null;
    svc.assertBaseRevision([item.canvas], flag(args, "base-revision"));
    if (!hasFlag(args, "dry-run")) {
      item.node.data = { ...item.node.data, cliKey: manualKey };
      await svc.writeCanvas(item.canvas, flag(args, "base-revision"));
    }
    return { dryRun: hasFlag(args, "dry-run"), assigned: 1, canvas: item.canvas.name, id: manualId, label: nodeLabel(item.node), previousKey, key: manualKey };
  }
  const refs = await svc.listCanvasRefs();
  const taken = new Set(svc.allNodes(refs).map(item => item.key).filter(Boolean));
  const plan: { canvas: string; id: string; label: string; key: string | null; conflict?: boolean }[] = [];
  const videoCounters = new Map<string, number>();
  for (const item of svc.allNodes(refs).filter(entry => !entry.key)) {
    const videoIndex = item.node.type === "remote-videoGenerationNode"
      ? (videoCounters.set(item.canvas.id, (videoCounters.get(item.canvas.id) ?? 0) + 1), videoCounters.get(item.canvas.id)!)
      : 0;
    let key = svc.suggestKey(item.node, item.canvas.name, videoIndex);
    let conflict = false;
    if (key && taken.has(key)) { conflict = true; key = null; }
    if (key) taken.add(key);
    plan.push({ canvas: item.canvas.name, id: item.node.id, label: nodeLabel(item.node), key, ...(conflict ? { conflict } : {}) });
  }
  const changed = new Set<CanvasRef>();
  for (const entry of plan) {
    if (!entry.key) continue;
    const item = svc.allNodes(refs).find(candidate => candidate.node.id === entry.id && candidate.canvas.name === entry.canvas);
    if (!item) continue;
    if (!hasFlag(args, "dry-run")) item.node.data = { ...item.node.data, cliKey: entry.key };
    changed.add(item.canvas);
  }
  svc.assertBaseRevision([...changed], flag(args, "base-revision"));
  if (hasFlag(args, "dry-run")) return { dryRun: true, plan, assignable: plan.filter(item => item.key).length, unassigned: plan.filter(item => !item.key).length };
  await svc.writeCanvases([...changed], flag(args, "base-revision"));
  return { assigned: plan.filter(item => item.key).length, unassigned: plan.filter(item => !item.key), plan };
}
