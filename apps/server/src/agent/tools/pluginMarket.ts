import { z } from "zod";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { QuestionContext } from "@toonflow/tools-scaffold/runtime";
import { searchPluginMarketSchema, searchPluginMarket } from "@/lib/pluginMarket";

// 市场只留搜索（只读）：installMarketPlugin 不装配给 agent，安装走界面由用户人工确认，
// 防 agent 自行下载安装可执行插件绕过写工具收敛。
export function createPluginMarketTools(_question?: QuestionContext): ToolDefinition[] {
  return [{
    name: "searchPluginMarket", label: "搜索插件市场",
    description: "按关键词或类型搜索 Toonflow 插件市场，返回可用于安装的市场条目 ID。安装须用户在 Toonflow 界面人工确认，agent 不能直接安装。",
    parameters: z.toJSONSchema(searchPluginMarketSchema, { io: "input", target: "draft-07" }),
    async execute(_id, params, signal) {
      const details = await searchPluginMarket(params, signal);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  }];
}
