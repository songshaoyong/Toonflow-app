import { Router } from "express";
import { mkdir, readdir } from "@toonflow/file";
import { resolve } from "node:path";
import u from "@/utils";
import { error, success } from "@/lib/responseFormat";

const router = Router();

// 沙雕部署（台式机容器）：服务端预设默认工作目录，首页打开即已选好，不需要本机文件夹选择器。
// 在服务器工作区根下复用已有的空「未命名项目*」文件夹，没有就新建（重名自动加编号），
// 保证返回的目录是空的，首页输入剧情可直接开始。
export default router.post("/", async (req, res) => {
  if (!u.workspace.isLocalWorkspaceRequest(req)) {
    return res.status(403).json(error("仅允许本机页面预设工作目录", null, 403));
  }
  const root = await u.workspace.getWorkspaceRoot();
  const entries = await readdir(root, { withFileTypes: true });
  const names = new Set(entries.map(entry => entry.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^未命名项目\d*$/.test(entry.name)) continue;
    const directory = resolve(root, entry.name);
    if ((await readdir(directory)).length === 0) {
      res.set("Cache-Control", "no-store");
      return res.json(success({ directory }));
    }
  }
  for (let index = 1; ; index++) {
    const name = index === 1 ? "未命名项目" : `未命名项目${index}`;
    if (names.has(name)) continue;
    const directory = resolve(root, name);
    await mkdir(directory, { mode: 0o700 });
    res.set("Cache-Control", "no-store");
    return res.json(success({ directory }));
  }
});
