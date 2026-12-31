import { z } from "zod";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { cliCommands } from "./registry";
import { executeCli } from "./service";

// 画布 agent 工具由 CLI 注册表机械生成：工具名=命令组，参数=argv 数组，
// 执行走与外部 CLI 完全相同的 argv 解析+校验+信封+日志代码路径。无命令不许有工具。
export function createCliAgentTools(cwd: string, dispatchId?: string): ToolDefinition[] {
  const groups = new Map<string, typeof cliCommands>();
  for (const command of cliCommands) {
    if (command.path[0] === "agent") continue; // agent 上下文内禁用自派单
    const group = command.path[0]!;
    groups.set(group, [...(groups.get(group) ?? []), command]);
  }
  return [...groups.entries()].map(([group, commands]) => {
    const parameters = z.strictObject({
      argv: z.array(z.string()).min(1).max(100)
        .describe(`完整 argv，第一个元素必须是命令路径（如 ["batch","--batch-id","x"]、["credit","estimate","--key","E01/"]），不含 toonflow 前缀。可用命令：${commands.map(command => command.usage).join("；")}`),
      stdinText: z.string().max(200000).optional().describe("batch 命令的 stdin 文本，每行一条编辑"),
    });
    return {
      name: `toonflow_${group}`,
      label: `Toonflow CLI ${group}`,
      description: `与外部 toonflow CLI 同一命令面（${group} 组）：${commands.map(command => command.summary).join("；")}。花钱命令须先 credit estimate 报价、credit approve 批准，再 node run；结果不明只用 node result 续查绝不重提。`,
      promptGuidelines: [
        "画布操作优先用 toonflow_* CLI 工具（key 寻址 cast/<名>.<造型>、E01/S03），不要直接改画布 JSON。",
        "报价两轮：estimate 轮只报价不提交，approve 后才 run；零参考视频会被拦截，先 ref create 连资产图。",
      ],
      parameters: z.toJSONSchema(parameters),
      executionMode: "sequential" as const,
      async execute(_id: string, params: unknown, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const parsed = parameters.parse(params);
        const envelope = await executeCli(cwd, parsed.argv, { actor: "canvas-agent", dispatchId, stdinText: parsed.stdinText });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(envelope) }],
          details: envelope as unknown as Record<string, unknown>,
        };
      },
    } as ToolDefinition;
  });
}
