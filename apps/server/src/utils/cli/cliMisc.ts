import { mkdir, readdir, readFile, stat, writeAtomic } from "@toonflow/file";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { listMediaModels } from "@/utils/media/generation";
import { currencyOf } from "./registry";
import { type Args, CliError, flag, flagAll, hashText } from "./cliShared";
import type { CliService } from "./service";

// cliMisc 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

export async function commandSkillWrite(svc: CliService, args: Args, create: boolean) {
  const name = args.positional[0] ?? flag(args, "name");
  let content = flag(args, "content");
  const contentFile = flag(args, "content-file");
  if (content === undefined && contentFile) {
    const { path } = await resolveWorkspacePath(svc.cwd, contentFile);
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
  const roots = svc.skillRoots().filter(entry => !scope || entry.scope === scope);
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

export function skillRoots(svc: CliService) {
  const dataDir = process.env.TOONFLOW_DATA_DIR ?? "";
  return [
    { scope: "workspace", root: join(svc.cwd, "skill") },
    ...(dataDir ? [{ scope: "global", root: join(dataDir, "skills") }] : []),
  ];
}

export async function commandSkillList(svc: CliService) {
  const skills: any[] = [];
  for (const { scope, root } of svc.skillRoots()) {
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

export async function commandSkillGet(svc: CliService, args: Args) {
  const name = args.positional[0] ?? flag(args, "name");
  if (!name || /[\\/]/.test(name)) throw new CliError("PARAM_INVALID", "skill get 须技能名", "未扣费；先 skill list", 2, true);
  const relPath = flag(args, "path") ?? "SKILL.md";
  if (relPath.includes("..")) throw new CliError("PARAM_INVALID", "skill path 不能越出技能目录", "未扣费", 2, false);
  for (const { scope, root } of svc.skillRoots()) {
    const text = await readFile(join(root, name, relPath), "utf8").catch(() => null);
    if (text !== null) return { name, scope, path: relPath, hash: hashText(text), content: text };
  }
  throw new CliError("TARGET_NOT_FOUND", `技能不存在：${name}`, "未扣费；先 skill list", 2, true);
}

export async function commandModelList(svc: CliService, args: Args) {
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

export async function commandModelDescribe(svc: CliService, args: Args) {
  const modelId = args.positional[0] ?? flag(args, "model");
  if (!modelId) throw new CliError("PARAM_INVALID", "model describe 须模型ID", "未扣费；先 model list", 2, true);
  const model = await svc.resolveModel(modelId) as any;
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

export async function commandDecisionCreate(svc: CliService, args: Args) {
  const title = flag(args, "title") ?? "决策";
  const options = flagAll(args, "option").map(raw => {
    const [optionTitle, description, mark] = raw.split("|");
    return { title: optionTitle, description: description ?? "", recommended: mark === "recommended" };
  });
  if (options.length < 2) throw new CliError("PARAM_INVALID", "决策卡片至少两个 --option", "未扣费；格式 --option \"标题|说明|recommended\"", 2, true);
  const id = `d_${randomUUID().slice(0, 8)}`;
  return svc.updateState(state => {
    state.decisions[id] = { id, title, options, choice: null, createdAt: new Date().toISOString(), actor: svc.actor };
    return state.decisions[id];
  });
}

export async function commandDecisionResolve(svc: CliService, args: Args) {
  const id = args.positional[0];
  return svc.updateState(state => {
    const decision = id ? state.decisions[id] : undefined;
    if (!decision) throw new CliError("TARGET_NOT_FOUND", `决策不存在：${id}`, "未扣费；log list 查 decision create 记录", 2, true);
    const choice = Number(flag(args, "choice") ?? 0);
    if (!decision.options[choice - 1]) throw new CliError("PARAM_INVALID", `选项序号无效：${choice}`, "未扣费；--choice 从 1 开始", 2, true);
    decision.choice = choice;
    decision.resolvedAt = new Date().toISOString();
    decision.resolvedBy = svc.actor;
    return decision;
  });
}

export async function readLog(svc: CliService): Promise<any[]> {
  try {
    const text = await readFile(svc.logPath(), "utf8");
    return text.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}
