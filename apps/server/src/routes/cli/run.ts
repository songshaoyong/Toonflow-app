import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { executeCli, verifyDispatchToken } from "@/utils/cli/service";

// CLI 事务入口：外部 toonflow 客户端与画布 agent 工具共用同一 argv 执行面。
export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  argv: z.array(z.string().max(20000)).max(200),
  stdinText: z.string().max(500000).optional(),
  actor: z.enum(["external-ai", "canvas-agent", "human-browser"]).optional(),
  dispatchId: z.string().max(128).optional(),
}), async (req, res) => {
  const { directory, argv, stdinText } = req.body as {
    directory: string; argv: string[]; stdinText?: string;
  };
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // actor 服务端判定：请求体自称 external-ai/human-browser 一律不认。
  // 带服务端派单令牌（x-toonflow-context）才是 canvas-agent（不能 approve/调预算）；
  // 无令牌是外部入口本身（song/外部 AI 的 CLI），按 external-ai 计。
  const token = req.header("x-toonflow-context") ?? "";
  const dispatchId = token ? await verifyDispatchToken(cwd, token) : null;
  if (token && !dispatchId) {
    throw Object.assign(new Error("派单上下文令牌无效"), { status: 403 });
  }
  const envelope = await executeCli(cwd, argv, {
    actor: dispatchId ? "canvas-agent" : "external-ai",
    dispatchId: dispatchId ?? undefined, stdinText,
  });
  res.set("Cache-Control", "no-store").json(success(envelope));
});
