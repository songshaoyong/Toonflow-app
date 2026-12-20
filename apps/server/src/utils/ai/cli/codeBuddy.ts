import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "@/lib/i18n";
import type { CliAdapter } from "@/utils/ai/cli/adapters";

// CodeBuddy 给 MCP 工具加“mcp__服务名__”前缀；通用层注册的 MCP 服务名是 toonflow。
const toolPrefix = "mcp__toonflow__";
// 沙雕路线默认模型：DeepSeek。模型 ID 填 default 或留空时使用它。
const defaultModel = "deepseek-v4.1-flash";

// CodeBuddy Code 经 ACP 接入（codebuddy --acp），使用命令行已登录的账号。
// 自带工具用 --tools "" 关闭，只保留 Toonflow 经 MCP 桥提供的工具；
// --strict-mcp-config 忽略用户自己的 MCP 配置，避免外部工具混入。
const codeBuddy: CliAdapter = {
  id: "codeBuddy",
  label: "CodeBuddy（DeepSeek 默认）",
  modelHint: "模型 ID 填 CodeBuddy 的模型名，默认 deepseek-v4.1-flash；填 default 使用默认模型。",
  command: "codebuddy",
  extraPaths: ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".bun/bin"), join(homedir(), ".npm-global/bin"), join(homedir(), ".local/bin")],
  // ACP 与 --tools 开关只针对 2.191.x 核对过，其他版本拒绝启动，避免自带工具重新出现。
  checkVersion(version) {
    if (!/^2\.191\./.test(version.trim())) throw new Error(t`暂不支持 CodeBuddy ${version}，目前只适配 2.191.x 版本`);
  },
  async prepare({ model }) {
    const id = !model || model === "default" ? defaultModel : model;
    return { args: ["--acp", "--model", id, "--tools", "", "--strict-mcp-config", "--no-session-persistence"] };
  },
  // ACT: --tools "" 关闭自带工具、--strict-mcp-config 只用会话传入的 MCP 服务，
  // 没有可核查的合成配置；运行中由通用层拦截非 Toonflow 工具调用。CodeBuddy 升级后重新核对。
  async audit() {},
  catalogModel: defaultModel,
  modelId: value => value,
  modelValue: id => id,
  loginHint: "在终端运行 codebuddy 登录国内站",
  toolName: name => toolPrefix + name,
  toonflowTool(update) {
    const meta = update._meta as { codeBuddy?: { toolName?: unknown } } | undefined;
    const name = meta?.codeBuddy?.toolName;
    if (typeof name === "string" && name.startsWith(toolPrefix)) return name.slice(toolPrefix.length);
    return update.title?.startsWith(toolPrefix) ? update.title.slice(toolPrefix.length) : undefined;
  },
  exitReason: stderr => stderr.split("\n").filter(line => /error/i.test(line)).pop()?.trim(),
};

export default codeBuddy;
