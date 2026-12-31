// CLI 命令注册表：单一事实源。画布 agent 工具定义由此机械生成，
// 工具调用与外部 CLI 走同一 argv 解析+校验+信封+日志代码路径（同一个 CLI 原则）。
export type CliCommand = {
  path: string[];
  summary: string;
  usage: string;
  write?: boolean;
  spend?: boolean;
};

export const cliCommands: CliCommand[] = [
  { path: ["status"], summary: "服务健康/绑定/预算余量/执行器可用性", usage: "toonflow status" },
  { path: ["init"], summary: "绑定工作区（返回绑定信息，客户端写 .toonflow/config.json）", usage: "toonflow init --workspace <名> [--server <地址>]" },
  { path: ["canvas", "list"], summary: "画布清单：名/节点数/连线数/revision", usage: "toonflow canvas list" },
  { path: ["canvas", "get"], summary: "画布全貌：key/类型/模型/状态/资产 + 无key清单 + 引用过期清单", usage: "toonflow canvas get [--canvas <画布名或ID>]" },
  { path: ["canvas", "create"], summary: "新建画布", usage: "toonflow canvas create --title <标题> [--route ai-drama|shadiao|auto]", write: true },
  { path: ["canvas", "settings"], summary: "项目/画布设置：风格/比例/路线/各币种预算上限", usage: "toonflow canvas settings [--canvas <画布>] [--style <风格>] [--ratio 16:9] [--route ai-drama] [--budget-credits <n|none>] [--budget-rh <n|none>]", write: true },
  { path: ["key", "assign"], summary: "存量无key节点按 label 建议 key，dry-run 预览后写入", usage: "toonflow key assign --auto [--dry-run] | key assign --id <节点id> --key <key> [--canvas <画布>] [--dry-run]", write: true },
  { path: ["node", "list"], summary: "按 key 前缀回读核验节点", usage: "toonflow node list [--key E01/] [--config] [--limit 100]" },
  { path: ["node", "get"], summary: "单节点详情与影响面", usage: "toonflow node get --key cast/敖月.常态" },
  { path: ["node", "create"], summary: "建节点（带 key 即 upsert 幂等）", usage: "toonflow node create --type image|video|role|scene|prop|text|audio --key <key> --name <名> [--prompt <文>] [--model <模型ID>] [--param k=v] [--canvas <画布>]", write: true },
  { path: ["node", "update"], summary: "改节点（前缀批量一次事务）", usage: "toonflow node update --key E01/ [--name <名>] [--prompt <文>] [--model <模型ID>] [--param k=v]", write: true },
  { path: ["node", "delete"], summary: "删节点（先 dry-run 看影响面，--yes 才真删）", usage: "toonflow node delete --key <key> [--dry-run|--yes]", write: true },
  { path: ["batch"], summary: "stdin 批量编辑事务（无生成/删除，dry-run 预检，batch-id 幂等）", usage: "toonflow batch [--dry-run] [--batch-id <id>] < edits.txt", write: true },
  { path: ["ref", "create"], summary: "跨画布引用声明：母版→镜头引用节点+连线", usage: "toonflow ref create --from cast/敖月.常态 --to E01/S03 [--ref-order 1] [--policy follow|pin]", write: true },
  { path: ["ref", "list"], summary: "引用实例清单：来源/版本/过期状态", usage: "toonflow ref list [--key E01/]" },
  { path: ["edge", "sync"], summary: "连线自愈：按引用外键补边、清失效、校验 {{ref N}} 顺序", usage: "toonflow edge sync [--canvas <画布>] [--dry-run]", write: true },
  { path: ["credit", "estimate"], summary: "报价：逐项分币种+unknown明说+quote-token，不扣费", usage: "toonflow credit estimate --key cast/ | --all-pending" },
  { path: ["credit", "approve"], summary: "批准报价（报价两轮关口落命令）", usage: "toonflow credit approve <quote-token>", write: true },
  { path: ["credit", "get"], summary: "账本实扣与各币种预算余量", usage: "toonflow credit get" },
  { path: ["credit", "runs"], summary: "生成流水", usage: "toonflow credit runs" },
  { path: ["node", "run"], summary: "提交生成（须 quote-token 已批准，硬门禁校验）", usage: "toonflow node run --key E01/ --quote-token <t> [--wait 480] [--allow-no-ref]", write: true, spend: true },
  { path: ["node", "result"], summary: "续查生成结果，只查不重提", usage: "toonflow node result --key E01/ | --all-running [--wait 480]" },
  { path: ["node", "reset"], summary: "释放卡死节点，绝不重提", usage: "toonflow node reset --key E01/S03", write: true },
  { path: ["node", "tool", "list"], summary: "节点函数清单（核心节点）", usage: "toonflow node tool list --key cast/敖月.常态" },
  { path: ["node", "tool", "run"], summary: "调用节点函数（生成类禁止，须 estimate/run）", usage: "toonflow node tool run --key <key> --tool node:setPrompt --args-json '{\"prompt\":\"...\"}'", write: true },
  { path: ["asset", "list"], summary: "全局素材库清单/搜索", usage: "toonflow asset list [--query <词>] [--limit 50]" },
  { path: ["asset", "import"], summary: "全局素材导入当前工作区", usage: "toonflow asset import --path <素材库相对路径> [--target <工作区相对路径>]", write: true },
  { path: ["asset", "read"], summary: "读素材文本/文件信息+revision", usage: "toonflow asset read --path <素材库相对路径>" },
  { path: ["asset", "create"], summary: "新建素材（不覆盖）", usage: "toonflow asset create --path <路径> --source <工作区相对文件>", write: true },
  { path: ["asset", "update"], summary: "替换素材（须revision）", usage: "toonflow asset update --path <路径> --source <工作区相对文件> --revision <sha256>", write: true },
  { path: ["asset", "mkdir"], summary: "新建素材文件夹", usage: "toonflow asset mkdir --path <路径>", write: true },
  { path: ["asset", "move"], summary: "移动/重命名素材", usage: "toonflow asset move --path <路径> --target <新路径>", write: true },
  { path: ["asset", "delete"], summary: "删除素材（须--yes，agent禁用）", usage: "toonflow asset delete --path <路径> --yes", write: true },
  { path: ["skill", "create"], summary: "新建技能/资料文件（不覆盖）", usage: "toonflow skill create <技能名> --content <文>|--content-file <工作区文件> [--scope workspace|global] [--path references/x.md]", write: true },
  { path: ["skill", "update"], summary: "修改技能/资料文件", usage: "toonflow skill update <技能名> --content <文> [--scope workspace|global] [--path references/x.md]", write: true },
  { path: ["skill", "list"], summary: "技能清单（全局+工作区）", usage: "toonflow skill list" },
  { path: ["skill", "get"], summary: "读技能正文（带内容哈希）", usage: "toonflow skill get <技能名> [--path references/x.md]" },
  { path: ["model", "list"], summary: "模型目录（多供应商统一）", usage: "toonflow model list [--type image|video|audio]" },
  { path: ["model", "describe"], summary: "模型能力：模式/比例/分辨率/时长/参考上限", usage: "toonflow model describe <模型ID>" },
  { path: ["decision", "create"], summary: "决策卡片（选项+计费说明+推荐）", usage: "toonflow decision create --title <标题> --option \"标题|说明|recommended\"", write: true },
  { path: ["decision", "resolve"], summary: "记录决策选择", usage: "toonflow decision resolve <id> --choice 1", write: true },
  { path: ["decision", "get"], summary: "查决策卡片", usage: "toonflow decision get <id>" },
  { path: ["log", "list"], summary: "审计日志（可按 dispatch 过滤）", usage: "toonflow log list [--dispatch <id>] [--limit 50]" },
  { path: ["log", "get"], summary: "回放单条调用", usage: "toonflow log get <invocation_id>" },
  { path: ["schema", "get"], summary: "命令自描述", usage: "toonflow schema get node create" },
  { path: ["agent", "dispatch"], summary: "派单正式入口（客户端调 /api/agent，预算必填）", usage: "toonflow agent dispatch --prompt-file task.md --budget 300 --provider <id> --model <id>", write: true, spend: true },
  { path: ["agent", "status"], summary: "派单日志聚合状态", usage: "toonflow agent status <dispatch_id>" },
];

export function findCliCommand(argv: string[]) {
  const sorted = [...cliCommands].sort((a, b) => b.path.length - a.path.length);
  const hit = sorted.find(command => command.path.every((part, index) => argv[index] === part));
  return hit ? { command: hit, rest: argv.slice(hit.path.length) } : null;
}

export function cliHelpText() {
  const lines = [
    "toonflow — Toonflow 画布 CLI（画布 agent 与外部 AI 同一个命令面）",
    "",
    "工作流: init 绑定 → model list 查模型 → batch 建卡 → node list 核对 → key assign 补key",
    "        → credit estimate 报价 → credit approve 批准 → node run 生成 → node result 续查",
    "等待建议: 图片约40-60s/张，视频约79s起；run/result 用 --wait 480",
    "",
    ...cliCommands.map(command => `  ${command.usage.padEnd(72)} # ${command.summary}`),
    "",
    "通用: -j JSON信封 / --dry-run 预检 / --key 可重复逗号分隔、以/结尾为前缀 / 错误含扣费·重试·下一步三答",
  ];
  return lines.join("\n");
}
