import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "@/lib/i18n";
import type { CliAdapter, SessionUpdate } from "@/utils/ai/cli/adapters";

// CodeBuddy 给 MCP 工具加“mcp__服务名__”前缀；通用层注册的 MCP 服务名是 toonflow。
const toolPrefix = "mcp__toonflow__";
// 沙雕路线默认模型：DeepSeek。模型 ID 填 default 或留空时使用它。
const defaultModel = "deepseek-v4.1-flash";
// CodeBuddy 2.191.x 自带工具清单（2026-12-20 实测枚举）。逐个作为独立参数传给
// --disallowedTools 才会生效；逗号或空格拼成一个参数时不解析（实测 Bash 仍可执行）。
// 不能用 --tools "" 关闭自带工具：它连 MCP 工具一起从模型上下文里拿掉，模型只能把
// 调用写成 DSML 文字（2026-12-20 验收第 2 轮实测）。MCP 工具经 ToolSearch 检索、
// DeferExecuteTool 执行，这三个包装工具必须保留并由通用层按 benignTool 放行。
const builtinTools = [
  "Read", "Write", "Edit", "Bash", "Glob", "Grep", "EnterPlanMode", "ExitPlanMode",
  "TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "WebFetch", "WebSearch",
  "TaskStop", "TaskOutput", "SendMessage", "ViewImage", "LibraryUpload", "Agent",
  "Skill", "Artifact", "ArtifactControl", "CronCreate", "CronDelete", "CronList",
  "EnterWorktree", "ImageGen", "LeaveWorktree", "LSP", "Monitor", "NotebookEdit",
  "PushNotification", "ReportFindings", "TeamCreate", "TeamDelete", "VideoGen",
  "Workflow", "TodoWrite", "KillShell", "BashOutput", "SlashCommand",
  "AskUserQuestion", "Task",
];
const wrapperTools = new Set(["ToolSearch", "DeferExecuteTool", "WaitForMcpServers"]);

// ACP tool_call 的真实工具名在 _meta["codebuddy.ai/toolName"]（2026-12-20 实测），
// 标题只是给人看的写法。
function metaToolName(update: SessionUpdate) {
  const meta = update._meta as Record<string, unknown> | undefined;
  const name = meta?.["codebuddy.ai/toolName"];
  return typeof name === "string" ? name : undefined;
}

// CodeBuddy Code 经 ACP 接入（codebuddy --acp），使用命令行已登录的账号。
// 自带工具用 --disallowedTools 逐个禁用，只保留 Toonflow 经 MCP 桥提供的工具；
// --strict-mcp-config 忽略用户自己的 MCP 配置，避免外部工具混入。
const codeBuddy: CliAdapter = {
  id: "codeBuddy",
  label: "CodeBuddy（DeepSeek 默认）",
  modelHint: "模型 ID 填 CodeBuddy 的模型名，默认 deepseek-v4.1-flash；填 default 使用默认模型。",
  command: "codebuddy",
  extraPaths: ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".bun/bin"), join(homedir(), ".npm-global/bin"), join(homedir(), ".local/bin")],
  // ACP 与工具开关只针对 2.191.x 核对过，其他版本拒绝启动，避免自带工具重新出现。
  checkVersion(version) {
    if (!/^2\.191\./.test(version.trim())) throw new Error(t`暂不支持 CodeBuddy ${version}，目前只适配 2.191.x 版本`);
  },
  async prepare({ model }) {
    const id = !model || model === "default" ? defaultModel : model;
    return { args: ["--acp", "--model", id, "--disallowedTools", ...builtinTools, "--strict-mcp-config", "--no-session-persistence"] };
  },
  // ACT: --disallowedTools 逐个禁用自带工具、--strict-mcp-config 只用会话传入的 MCP 服务，
  // 没有可核查的合成配置；运行中由通用层拦截非 Toonflow 工具调用。CodeBuddy 升级后重新核对自带工具清单。
  async audit() {},
  catalogModel: defaultModel,
  modelId: value => value,
  modelValue: id => id,
  loginHint: "在终端运行 codebuddy 登录国内站",
  toolName: name => toolPrefix + name,
  toonflowTool(update) {
    const name = metaToolName(update);
    if (name?.startsWith(toolPrefix)) return name.slice(toolPrefix.length);
    return update.title?.startsWith(toolPrefix) ? update.title.slice(toolPrefix.length) : undefined;
  },
  benignTool(update) {
    const name = metaToolName(update) ?? update.title;
    return name !== undefined && wrapperTools.has(name);
  },
  exitReason: stderr => stderr.split("\n").filter(line => /error/i.test(line)).pop()?.trim(),
};

export default codeBuddy;
