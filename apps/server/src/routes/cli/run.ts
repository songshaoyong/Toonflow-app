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
  actor: z.enum(["external-ai", "canvas-agent", "human-browser"]).optional(),
  dispatchId: z.string().max(128).optional(),
}), async (req, res) => {
  const { directory, argv, stdinText, actor, dispatchId } = req.body as {
    directory: string; argv: string[]; stdinText?: string; actor?: string; dispatchId?: string;
  };
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const envelope = await executeCli(cwd, argv, { actor: actor ?? "external-ai", dispatchId, stdinText });
  res.set("Cache-Control", "no-store").json(success(envelope));
});
