import { mkdir, readdir, readFile, stat } from "@toonflow/file";
import { join, relative, sep } from "node:path";
import { createAssetDirectory, getAssetsDirectory, moveAsset, readAssetFile, removeAsset, writeAssetFile } from "@/utils/assets";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { type Args, CliError, flag, hasFlag } from "./cliShared";
import type { CliService } from "./service";

// cliLibrary 域：service.ts 按域拆分，方法体原样搬移（this→svc），行为不变。

export async function commandAssetList(svc: CliService, args: Args) {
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

export async function commandAssetRead(svc: CliService, args: Args) {
  const path = flag(args, "path");
  if (!path) throw new CliError("PARAM_INVALID", "asset read 须 --path", "未扣费；先 library list", 2, true);
  const file = await readAssetFile(path);
  const text = /\.(md|txt|json|ya?ml|csv)$/i.test(path) ? Buffer.from(file.content).toString("utf8").slice(0, 20000) : null;
  return { path: file.path, revision: file.revision, size: file.content.byteLength, text };
}

export async function assetSourceContent(svc: CliService, args: Args): Promise<Uint8Array> {
  const source = flag(args, "source");
  const content = flag(args, "content");
  if (source) {
    const { path } = await resolveWorkspacePath(svc.cwd, source);
    return readFile(path) as Promise<Uint8Array>;
  }
  if (content !== undefined) return Buffer.from(content, "utf8");
  throw new CliError("PARAM_INVALID", "须 --source <工作区相对文件> 或 --content <文本>", "未扣费", 2, true);
}

export async function commandAssetCreate(svc: CliService, args: Args) {
  const path = flag(args, "path");
  if (!path) throw new CliError("PARAM_INVALID", "asset create 须 --path", "未扣费", 2, true);
  return writeAssetFile(path, await svc.assetSourceContent(args));
}

export async function commandAssetUpdate(svc: CliService, args: Args) {
  const path = flag(args, "path");
  const revision = flag(args, "revision");
  if (!path || !revision) throw new CliError("PARAM_INVALID", "library update 须 --path 与 --revision（先 library read）", "未扣费", 2, true);
  return writeAssetFile(path, await svc.assetSourceContent(args), revision);
}

export async function commandAssetMkdir(svc: CliService, args: Args) {
  const path = flag(args, "path");
  if (!path) throw new CliError("PARAM_INVALID", "asset mkdir 须 --path", "未扣费", 2, true);
  await createAssetDirectory(path);
  return { path, created: true };
}

export async function commandAssetMove(svc: CliService, args: Args) {
  const path = flag(args, "path");
  const target = flag(args, "target");
  if (!path || !target) throw new CliError("PARAM_INVALID", "asset move 须 --path 与 --target", "未扣费", 2, true);
  await moveAsset(path, target);
  return { path, target };
}

export async function commandAssetDelete(svc: CliService, args: Args) {
  const path = flag(args, "path");
  if (!path) throw new CliError("PARAM_INVALID", "asset delete 须 --path", "未扣费", 2, true);
  if (!hasFlag(args, "yes")) return { dryRun: true, path, hint: "确认删除加 --yes（不可恢复）" };
  await removeAsset(path);
  return { path, deleted: true };
}
