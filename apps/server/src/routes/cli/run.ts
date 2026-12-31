import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { executeCli } from "@/utils/cli/service";

// CLI 事务入口：外部 toonflow 客户端与画布 agent 工具共用同一 argv 执行面。
export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  argv: z.array(z.string().max(20000)).max(200),
  stdinText: z.string().max(500000).optional(),
}), async (req, res) => {
  const { directory, argv, stdinText } = req.body as {
    directory: string; argv: string[]; stdinText?: string;
  };
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // actor 服务端判定：HTTP 入口是外部入口本身（song/外部 AI 的 CLI），一律 external-ai；
  // 请求体自称 actor/dispatchId 不认。canvas-agent 身份只来自进程内 agent 工具注入。
  const envelope = await executeCli(cwd, argv, { actor: "external-ai", stdinText });
  res.set("Cache-Control", "no-store").json(success(envelope));
});
