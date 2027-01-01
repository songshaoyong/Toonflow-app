// CLI 命令注册表：单一事实源。画布 agent 工具定义由此机械生成，
// 工具调用与外部 CLI 走同一 argv 解析+校验+信封+日志代码路径（同一个 CLI 原则）。
// flags 是机器可读 schema：未知 flag 一律报错（绝不静默忽略，尤其花钱命令），
// bool flag 不吞下一个位置参数。每条命令 --help 由本表生成，help 不执行命令。
export const cliVersion = "1.4.1";
export const cliProtocolVersion = 1;

export type CliFlagKind = "value" | "bool";
export type CliCommand = {
  path: string[];
  summary: string;
  usage: string;
  flags?: Record<string, CliFlagKind>;
  maxPositional?: number;
  write?: boolean;
  spend?: boolean;
};

// 全局开关：所有命令可用。jq/full 由客户端消费，server/workspace 由客户端绑定注入。
export const globalCliFlags: Record<string, CliFlagKind> = {
  json: "bool", help: "bool", full: "bool",
  jq: "value", server: "value", workspace: "value",
};

// 币种口径单一事实源：credits=即梦积分、rhCoins=RunningHub 币、localSeconds=本地秒。
// 派单预算三币种都计，任一币种超上限即拦截（不只 credits）。
export type CliCurrency = "credits" | "rhCoins" | "localSeconds";
export type DispatchBudget = { maxCalls?: number; maxCredits?: number; maxRhCoins?: number; maxLocalSeconds?: number };
export const dispatchBudgetCaps: Record<CliCurrency, keyof DispatchBudget> = {
  credits: "maxCredits", rhCoins: "maxRhCoins", localSeconds: "maxLocalSeconds",
};
export function currencyOf(providerId: string, modelId?: string): CliCurrency {
  // jimeng 网关同时挂即梦模型与 RunningHub workflow:/app: 模型：币种看模型来源，
  // workflow:/app: 前缀一律 rhCoins（哪怕 providerId=jimeng），不能只看 providerId
  // 把 RH 消费记成即梦积分（estimate/预算/账本/派单 usedByCurrency 同此口径）。
  if (/^(workflow|app):/i.test(modelId ?? "")) return "rhCoins";
  if (providerId === "jimeng") return "credits";
  if (/runninghub|rh/i.test(providerId)) return "rhCoins";
  if (/tela|minimax|local/i.test(providerId)) return "localSeconds";
  return "credits";
}

const v = "value" as const;
const b = "bool" as const;

export const cliCommands: CliCommand[] = [
  { path: ["version"], summary: "CLI 与协议版本", usage: "toonflow version" },
  { path: ["status"], summary: "服务健康/绑定/预算余量/执行器可用性", usage: "toonflow status" },
  { path: ["init"], summary: "绑定工作区（返回绑定信息，客户端写 .toonflow/config.json）", usage: "toonflow init --workspace <目录> [--server <地址>] [--provider <id>] [--model <id>]", flags: { provider: v, model: v } },
  { path: ["canvas", "list"], summary: "画布清单：名/节点数/连线数/revision", usage: "toonflow canvas list" },
  { path: ["canvas", "get"], summary: "画布全貌：key/类型/模型/状态/资产 + 无key清单 + 引用过期清单", usage: "toonflow canvas get [--canvas <画布名或ID>]", flags: { canvas: v } },
  { path: ["canvas", "create"], summary: "新建画布", usage: "toonflow canvas create --title <标题> [--route ai-drama|shadiao|auto]", flags: { title: v, route: v }, maxPositional: 1, write: true },
  { path: ["canvas", "settings"], summary: "项目/画布设置：风格/比例/路线/各币种预算上限（预算仅外部入口可改）", usage: "toonflow canvas settings [--canvas <画布>] [--style <风格>] [--ratio 16:9] [--route ai-drama] [--budget-credits <n|none>] [--budget-rh <n|none>] [--budget-local <n|none>]", flags: { canvas: v, style: v, ratio: v, route: v, palette: v, "budget-credits": v, "budget-rh": v, "budget-local": v, "require-video-reference": b }, write: true },
  { path: ["key", "assign"], summary: "存量无key节点按 label 建议 key，dry-run 预览后写入", usage: "toonflow key assign --auto [--dry-run] | key assign --id <节点id> --key <key> [--canvas <画布>] [--dry-run]", flags: { auto: b, "dry-run": b, id: v, key: v, canvas: v, "base-revision": v }, write: true },
  { path: ["node", "list"], summary: "按 key 前缀回读核验节点（前缀默认不含引用实例，--refs 才含）", usage: "toonflow node list [--key E01/] [--config] [--limit 100] [--refs]", flags: { key: v, config: b, limit: v, refs: b } },
  { path: ["node", "get"], summary: "单节点详情与影响面", usage: "toonflow node get --key cast/敖月.常态", flags: { key: v, refs: b } },
  { path: ["node", "search"], summary: "按关键词搜节点 key/名称/提示词", usage: "toonflow node search <关键词> [--limit 50]", flags: { limit: v }, maxPositional: 8 },
  { path: ["node", "create"], summary: "建节点（带 key 即 upsert 幂等；--param 只许生成参数白名单，受控字段 prompt/model/outputs/cliKey/cliRef 等禁写）", usage: "toonflow node create --type image|video|role|scene|prop|text|audio|imageNode --key <key> --name <名> [--prompt <文>|--prompt-file <文件#锚点>] [--model <模型ID>] [--param k=v] [--asset <工作区图片路径>] [--canvas <画布>] [--dry-run]", flags: { type: v, key: v, name: v, prompt: v, "prompt-file": v, model: v, param: v, asset: v, canvas: v, "dry-run": b, "base-revision": v }, write: true },
  { path: ["node", "update"], summary: "改节点（前缀批量一次事务，默认不含引用实例；--param 白名单同 node create，资产提示词走规范校验）", usage: "toonflow node update --key E01/ [--name <名>] [--prompt <文>] [--model <模型ID>] [--param k=v] [--refs] [--dry-run]", flags: { key: v, name: v, prompt: v, "prompt-file": v, model: v, param: v, refs: b, "dry-run": b, "base-revision": v }, write: true },
  { path: ["node", "delete"], summary: "删节点（先 dry-run 看影响面，--yes 才真删）", usage: "toonflow node delete --key <key> [--dry-run|--yes] [--refs]", flags: { key: v, "dry-run": b, yes: b, refs: b }, write: true },
  { path: ["node", "download"], summary: "节点产物复制到工作区 out/（不覆盖，旧版自动改名）", usage: "toonflow node download --key E01/ [--out out/E01] [--refs]", flags: { key: v, out: v, refs: b }, write: true },
  { path: ["batch"], summary: "stdin 批量编辑事务（无生成/删除，dry-run 预检，batch-id 幂等，跨画布全校验后落盘）", usage: "toonflow batch [--dry-run] [--batch-id <id>] < edits.txt", flags: { "dry-run": b, "batch-id": v, "base-revision": v }, write: true },
  { path: ["ref", "create"], summary: "跨画布引用声明：母版→镜头引用节点+连线", usage: "toonflow ref create --from cast/敖月.常态 --to E01/S03 [--ref-order 1] [--policy follow|pin] [--dry-run]", flags: { from: v, to: v, "ref-order": v, policy: v, "dry-run": b }, write: true },
  { path: ["ref", "list"], summary: "引用实例清单：来源/版本/过期状态", usage: "toonflow ref list [--key E01/]", flags: { key: v } },
  { path: ["ref", "relationships"], summary: "影响面：谁引用了该母版/镜头引用了谁（含派生变体）", usage: "toonflow ref relationships --key cast/敖月.常态", flags: { key: v } },
  { path: ["ref", "refresh"], summary: "刷新引用到母版最新主图（follow 自动跟随，pin 显式刷新才更新）", usage: "toonflow ref refresh --key E01/S03@cast/敖月.常态 | --key E01/S03 | --from cast/敖月.常态", flags: { key: v, from: v } },
  { path: ["ref", "unlink"], summary: "解除单个引用：删引用实例与连线，保留镜头节点", usage: "toonflow ref unlink --key E01/S03@cast/敖月.常态 [--dry-run|--yes]", flags: { key: v, "dry-run": b, yes: b }, write: true },
  { path: ["ref", "dissolve"], summary: "解除某母版全部引用（先 dry-run 看后果，--yes 才执行）", usage: "toonflow ref dissolve --key cast/敖月.常态 [--dry-run|--yes]", flags: { key: v, "dry-run": b, yes: b }, write: true },
  { path: ["edge", "create"], summary: "同画布连线（跨画布用 ref create）", usage: "toonflow edge create --from <key> --to <key> [--dry-run]", flags: { from: v, to: v, canvas: v, "dry-run": b }, write: true },
  { path: ["edge", "delete"], summary: "删同画布连线（--yes 才真删）", usage: "toonflow edge delete --from <key> --to <key> [--dry-run|--yes]", flags: { from: v, to: v, canvas: v, "dry-run": b, yes: b }, write: true },
  { path: ["edge", "sync"], summary: "连线自愈：按引用外键补边、清失效、校验 {{ref N}} 顺序", usage: "toonflow edge sync [--canvas <画布>] [--dry-run]", flags: { canvas: v, "dry-run": b }, write: true },
  { path: ["credit", "estimate"], summary: "报价：视频引用资产未 qualified 一律 invalid（--allow-no-ref 不放行）；只报真待生成（未生成/配置变更；存量有产物不重报），逐项分币种+quote-token 绑定清单，不扣费；范围必须显式 --key 或 --all-pending（二选一，无 key 不默认全量）", usage: "toonflow credit estimate (--key cast/ | --all-pending) [--force 重报已生成] [--allow-no-ref] [--allow-anchor-only 参考图不支持时明确降级为锚点复用]", flags: { key: v, "all-pending": b, force: b, "allow-no-ref": b, "allow-anchor-only": b, refs: b } },
  { path: ["credit", "approve"], summary: "批准报价（仅外部入口；画布 agent 自批被服务端拒绝）", usage: "toonflow credit approve <quote-token>", flags: { "quote-token": v }, maxPositional: 1, write: true },
  { path: ["credit", "get"], summary: "账本实扣与各币种预算余量", usage: "toonflow credit get" },
  { path: ["credit", "runs"], summary: "生成流水", usage: "toonflow credit runs" },
  { path: ["node", "run"], summary: "提交生成（须 quote-token 已批准且清单未变，硬门禁校验；--dry-run 只预检不消费报价不扣费；不带 --key/--all-pending 按 quote 绑定清单，--all-pending=false 无 key 报错防误读）", usage: "toonflow node run (--key E01/ | --all-pending) --quote-token <t> [--wait 480] [--allow-no-ref] [--dry-run]", flags: { key: v, "quote-token": v, wait: v, "allow-no-ref": b, "allow-anchor-only": b, "allow-unknown-price": b, "dry-run": b, "all-pending": b, refs: b, out: v }, write: true, spend: true },
  { path: ["node", "result"], summary: "续查生成结果，只查不重提；--out 把产物复制到工作区目录", usage: "toonflow node result --key E01/ | --all-running [--wait 480] [--out out/E01]", flags: { key: v, "all-running": b, wait: v, out: v, refs: b } },
  { path: ["node", "reset"], summary: "释放卡死节点，绝不重提", usage: "toonflow node reset --key E01/S03", flags: { key: v, refs: b }, write: true },
  { path: ["node", "tool", "list"], summary: "节点函数清单（核心节点，含沙雕节点）", usage: "toonflow node tool list --key cast/敖月.常态", flags: { key: v } },
  { path: ["node", "tool", "run"], summary: "调用节点函数（生成类禁止须 estimate/run；资产节点 setPrompt 走规范校验、setConfig 禁带受控字段）", usage: "toonflow node tool run --key <key> --tool node:setPrompt --args-json '{\"prompt\":\"...\"}'", flags: { key: v, tool: v, "args-json": v }, write: true },
  { path: ["resource", "upload"], summary: "上传本地文件到工作区 assets/uploads 并登记（客户端传文件，服务端验大小/哈希）", usage: "toonflow resource upload --file <本地文件> [--target assets/uploads/<名>]", flags: { file: v, path: v, target: v }, write: true },
  { path: ["asset", "list"], summary: "实体资产清单（cast/scene/prop 实体+变体数+待完善）；全局素材文件库用 library list（--library 为 deprecated 兼容）", usage: "toonflow asset list [--type cast|scene|prop]", flags: { query: v, limit: v, type: v, library: b } },
  { path: ["asset", "expect"], summary: "登记预期变体清单（完整度三栏的预期栏；已有节点与被引用 fromKey 自动纳入）", usage: "toonflow asset expect --key cast/敖月.冻僵 [--key scene/雪坳.夜晚] [--remove]", flags: { key: v, remove: b }, write: true },
  { path: ["asset", "completeness"], summary: "完整度三栏摘要（默认 totals+逐实体计数+缺口分类汇总，--full 逐变体明细）：预期/已有/合格与下一步命令；预期靠 asset expect/script register 登记+已有/被引用自动纳入，totals.voiceMissing 报音色缺口", usage: "toonflow asset completeness [--type cast|scene|prop] [--key cast/敖月] [--full]", flags: { type: v, key: v } },
  { path: ["asset", "reconcile"], summary: "实体对账（只读）：cliState 与画布核对，孤儿记录/预期无节点/重复key/断引用/入库未合格明示，绝不自动删除", usage: "toonflow asset reconcile [--full]" },
  { path: ["asset", "get"], summary: "实体/变体详情：变体、字段、候选图、主图、QC、派生、影响面", usage: "toonflow asset get --key cast/敖月 | --key cast/敖月.常态", flags: { key: v } },
  { path: ["asset", "build"], summary: "程序拼装资产提示词建节点（板式首句/画风摘要≤80字/锚点/排除段固定拼装，规范硬校验）", usage: "toonflow asset build --key cast/敖月.常态 --style <画风摘要≤80字> --anchor 身高体型=高挑纤细 --anchor 发型=白霜长发 --anchor 面部=冰蓝眼 --anchor 服装=白衣 --anchor 标志物=冰蓝发簪 [--name <名>] [--model <模型ID>] [--basic <基础信息>] [--voice <音色>] [--canvas <画布>] [--dry-run]", flags: { key: v, style: v, anchor: v, name: v, model: v, basic: v, voice: v, canvas: v, "dry-run": b }, write: true },
  { path: ["asset", "confirm"], summary: "设定确认硬关口：记录提示词/字段哈希（仅外部入口；未确认或改词后 estimate invalid、run 拦截）", usage: "toonflow asset confirm --key cast/敖月.常态 [--basic <基础信息>] [--voice <音色>]", flags: { key: v, basic: v, voice: v }, write: true },
  { path: ["asset", "main"], summary: "选主图记理由（仅外部入口；--reason 必填，QC fail 候选拒绝选主图，换主图报影响面，合格后才入库母版）", usage: "toonflow asset main --key cast/敖月.常态 --candidate 1 --reason \"板式完整脸对\" [--dry-run]", flags: { key: v, candidate: v, reason: v, "dry-run": b }, write: true },
  { path: ["asset", "derive"], summary: "状态变体派生自已合格基础母版（母版须 qualified：规范+确认+QC pass+主图；禁止变体派生变体；自动带母版参考边与锚点，模型不支持参考图时 estimate/run 明说拦截或 --allow-anchor-only 降级）", usage: "toonflow asset derive --from cast/敖月.常态 --key cast/敖月.冻僵 --change <状态变化> [--anchor 服装=白衣覆霜] [--style <摘要>] [--model <模型ID>] [--dry-run]", flags: { from: v, key: v, change: v, style: v, anchor: v, name: v, model: v, canvas: v, "dry-run": b }, write: true },
  { path: ["qc", "verdict"], summary: "QC 结论回写（pass 仅外部入口，fail 画布 agent 可记；--reason 必填，绑定候选图路径）", usage: "toonflow qc verdict --key cast/敖月.常态 --pass|--fail --reason \"无头三视图成立\" [--candidate 1]", flags: { key: v, pass: b, fail: b, reason: v, candidate: v }, write: true },
  { path: ["qc", "list"], summary: "QC 记录清单", usage: "toonflow qc list [--key cast/]", flags: { key: v } },
  { path: ["asset", "import"], summary: "实体层导入：带 --key 登记为变体候选/当前图（手动上传通道）；不带 --key 为 deprecated 兼容（改用 library import）", usage: "toonflow asset import --key cast/敖月.常态 --path <工作区图片路径>", flags: { path: v, target: v, key: v }, write: true },
  { path: ["library", "list"], summary: "全局素材文件库清单（与实体 asset 分开：这里是文件，不是 cast/scene/prop 实体）", usage: "toonflow library list [--query <词>] [--limit 50]", flags: { query: v, limit: v } },
  { path: ["library", "read"], summary: "素材文件库：读素材文本/文件信息+revision", usage: "toonflow library read --path <素材库相对路径>", flags: { path: v } },
  { path: ["library", "create"], summary: "素材文件库：新建素材文件（不覆盖）", usage: "toonflow library create --path <路径> --source <工作区相对文件>", flags: { path: v, source: v, content: v }, write: true },
  { path: ["library", "update"], summary: "素材文件库：替换素材文件（须revision）", usage: "toonflow library update --path <路径> --source <工作区相对文件> --revision <sha256>", flags: { path: v, source: v, content: v, revision: v }, write: true },
  { path: ["library", "mkdir"], summary: "素材文件库：新建文件夹", usage: "toonflow library mkdir --path <路径>", flags: { path: v }, write: true },
  { path: ["library", "move"], summary: "素材文件库：移动/重命名素材文件", usage: "toonflow library move --path <路径> --target <新路径>", flags: { path: v, target: v }, write: true },
  { path: ["library", "delete"], summary: "素材文件库：删除素材文件（须--yes，agent禁用）", usage: "toonflow library delete --path <路径> --yes", flags: { path: v, yes: b }, write: true },
  { path: ["library", "import"], summary: "素材文件库：把素材库文件导入工作区", usage: "toonflow library import --path <素材库相对路径> [--target <工作区相对路径>]", flags: { path: v, target: v }, write: true },
  { path: ["asset", "read"], summary: "[deprecated→library read] 素材文件库旧命令，保留兼容", usage: "toonflow asset read --path <素材库相对路径>（改用 library read）", flags: { path: v } },
  { path: ["asset", "create"], summary: "[deprecated→library create] 素材文件库旧命令，保留兼容", usage: "toonflow asset create --path <路径> --source <工作区相对文件>（改用 library create）", flags: { path: v, source: v, content: v }, write: true },
  { path: ["asset", "update"], summary: "[deprecated→library update] 素材文件库旧命令，保留兼容", usage: "toonflow asset update --path <路径> --source <工作区相对文件> --revision <sha256>（改用 library update）", flags: { path: v, source: v, content: v, revision: v }, write: true },
  { path: ["asset", "mkdir"], summary: "[deprecated→library mkdir] 素材文件库旧命令，保留兼容", usage: "toonflow asset mkdir --path <路径>（改用 library mkdir）", flags: { path: v }, write: true },
  { path: ["asset", "move"], summary: "[deprecated→library move] 素材文件库旧命令，保留兼容", usage: "toonflow asset move --path <路径> --target <新路径>（改用 library move）", flags: { path: v, target: v }, write: true },
  { path: ["asset", "delete"], summary: "[deprecated→library delete] 素材文件库旧命令，保留兼容（须--yes，agent禁用）", usage: "toonflow asset delete --path <路径> --yes（改用 library delete）", flags: { path: v, yes: b }, write: true },
  { path: ["skill", "create"], summary: "新建技能/资料文件（不覆盖）", usage: "toonflow skill create <技能名> --content <文>|--content-file <工作区文件> [--scope workspace|global] [--path references/x.md]", flags: { content: v, "content-file": v, scope: v, path: v, name: v }, maxPositional: 1, write: true },
  { path: ["skill", "update"], summary: "修改技能/资料文件", usage: "toonflow skill update <技能名> --content <文> [--scope workspace|global] [--path references/x.md]", flags: { content: v, "content-file": v, scope: v, path: v, name: v }, maxPositional: 1, write: true },
  { path: ["skill", "list"], summary: "技能清单（全局+工作区）", usage: "toonflow skill list" },
  { path: ["skill", "get"], summary: "读技能正文（带内容哈希）", usage: "toonflow skill get <技能名> [--path references/x.md]", flags: { path: v, name: v }, maxPositional: 1 },
  { path: ["model", "list"], summary: "模型目录（多供应商统一）", usage: "toonflow model list [--type image|video|audio]", flags: { type: v } },
  { path: ["model", "describe"], summary: "模型能力：模式/比例/分辨率/时长/参考上限", usage: "toonflow model describe <模型ID>", flags: { model: v }, maxPositional: 1 },
  { path: ["decision", "create"], summary: "决策卡片（选项+计费说明+推荐）", usage: "toonflow decision create --title <标题> --option \"标题|说明|recommended\"", flags: { title: v, option: v }, write: true },
  { path: ["decision", "resolve"], summary: "记录决策选择（仅外部入口）", usage: "toonflow decision resolve <id> --choice 1", flags: { choice: v }, maxPositional: 1, write: true },
  { path: ["decision", "get"], summary: "查决策卡片", usage: "toonflow decision get <id>", maxPositional: 1 },
  { path: ["log", "list"], summary: "审计日志（可按 dispatch 过滤）", usage: "toonflow log list [--dispatch <id>] [--limit 50]", flags: { dispatch: v, limit: v } },
  { path: ["log", "get"], summary: "回放单条调用", usage: "toonflow log get <invocation_id>", maxPositional: 1 },
  { path: ["schema", "get"], summary: "命令自描述（usage+flags schema+退出码）", usage: "toonflow schema get node create", maxPositional: 3 },
  { path: ["frames"], summary: "审片拼图（本地 ffmpeg 免费）：视频按秒抽帧/图片入格拼一张审图，不覆盖旧图", usage: "toonflow frames --key E01/ --out review/E01.png [--every 1] [--cols 4] [--max 24] | frames --file <工作区视频> --out review/x.png", flags: { key: v, file: v, out: v, every: v, cols: v, max: v, refs: b }, write: true },
  { path: ["compose"], summary: "本地合成（ffmpeg 免费）：多视频片段按序拼接统一画布/帧率/音频，不覆盖旧成片", usage: "toonflow compose --key E01/ --out out/E01.mp4 [--width 1280] [--height 720] | compose --file a.mp4 --file b.mp4 --out out/x.mp4", flags: { key: v, file: v, out: v, width: v, height: v, refs: b }, write: true },
  { path: ["script", "register"], summary: "登记一集剧本/分镜：扫描 story/E01 剧本节点与 E01/Sxx 镜头，引用资产自动进完整度预期栏", usage: "toonflow script register --episode E01 [--script-key story/E01] [--expect cast/敖月.冻僵]", flags: { episode: v, "script-key": v, expect: v }, write: true },
  { path: ["script", "get"], summary: "一集完整度联动：剧本节点/镜头清单/每镜引用资产合格状态/可生成镜头数", usage: "toonflow script get --episode E01", flags: { episode: v }, maxPositional: 1 },
  { path: ["script", "list"], summary: "集清单：登记状态/剧本key/镜头数/预期资产数", usage: "toonflow script list" },
  { path: ["storyboard", "register"], summary: "登记一集分镜（同 script register 的镜头扫描，不覆盖已登记剧本key）", usage: "toonflow storyboard register --episode E01 [--expect cast/敖月.冻僵]", flags: { episode: v, expect: v }, write: true },
  { path: ["storyboard", "get"], summary: "一集分镜完整度（同 script get）", usage: "toonflow storyboard get --episode E01", flags: { episode: v }, maxPositional: 1 },
  { path: ["storyboard", "list"], summary: "集清单（同 script list）", usage: "toonflow storyboard list" },
  { path: ["voice", "list"], summary: "音色登记清单与缺口（cast 变体逐个；TTS 未接明示）", usage: "toonflow voice list [--key cast/敖月]", flags: { key: v } },
  { path: ["voice", "assign"], summary: "登记音色（实体级覆盖全部变体，或变体级；只登记不生成）", usage: "toonflow voice assign --key cast/敖月 --voice 清亮少年音 [--note <备注>]", flags: { key: v, voice: v, note: v }, write: true },
  { path: ["voice", "run"], summary: "试听占位：TTS 未接付费供应商，不生成不扣费，明说不假装", usage: "toonflow voice run --key cast/敖月.常态", flags: { key: v } },
  { path: ["group", "list"], summary: "画布分组清单：组key/成员/位置/尺寸", usage: "toonflow group list [--canvas <画布>]", flags: { canvas: v } },
  { path: ["group", "create"], summary: "建组：同画布同层节点成组（canvasGroup 节点，key=group/<组名>，dry-run 预览）", usage: "toonflow group create --key E01/ --name 第1集分镜 [--dry-run]", flags: { key: v, name: v, refs: b, "dry-run": b }, write: true },
  { path: ["group", "dissolve"], summary: "解组：成员保留并换算回画布坐标，只删组框（--yes 才执行）", usage: "toonflow group dissolve --key group/第1集分镜 [--dry-run|--yes]", flags: { key: v, "dry-run": b, yes: b }, write: true },
  { path: ["layout", "arrange"], summary: "网格排版：按 key 序排节点或组内成员（dry-run 预览位置）", usage: "toonflow layout arrange --key E01/ [--cols 4] [--dry-run] | layout arrange --key group/第1集分镜", flags: { key: v, cols: v, "gap-x": v, "gap-y": v, refs: b, "dry-run": b }, write: true },
  { path: ["layout", "align"], summary: "对齐：左对齐（--axis x）或顶对齐（--axis y），dry-run 预览", usage: "toonflow layout align --key E01/ --axis x [--dry-run]", flags: { key: v, axis: v, refs: b, "dry-run": b }, write: true },
  { path: ["agent", "dispatch"], summary: "派单正式入口（客户端调 /api/agent，预算必填且三币种都计，服务端登记 dispatch 并绑 CLI 预算）", usage: "toonflow agent dispatch --prompt-file task.md --budget 300 [--budget-rh <RH币上限>] [--budget-local <本地秒上限>] [--provider <id>] [--model <id>]", flags: { "prompt-file": v, prompt: v, budget: v, "budget-rh": v, "budget-local": v, provider: v, model: v }, write: true, spend: true },
  { path: ["agent", "status"], summary: "派单状态：预算/已用/CLI 调用聚合", usage: "toonflow agent status <dispatch_id> | agent status --dispatch <id>", flags: { dispatch: v }, maxPositional: 1 },
];

export function findCliCommand(argv: string[]) {
  const sorted = [...cliCommands].sort((a, b) => b.path.length - a.path.length);
  const hit = sorted.find(command => command.path.every((part, index) => argv[index] === part));
  return hit ? { command: hit, rest: argv.slice(hit.path.length) } : null;
}

export function commandFlags(command: CliCommand): Record<string, CliFlagKind> {
  return { ...globalCliFlags, ...(command.flags ?? {}) };
}

export function cliCommandHelp(command: CliCommand) {
  const flags = Object.entries(command.flags ?? {})
    .map(([name, kind]) => `  --${name}${kind === "value" ? " <值>" : ""}`)
    .join("\n");
  return [
    `toonflow ${command.path.join(" ")} — ${command.summary}`,
    `用法: ${command.usage}`,
    flags ? `参数:\n${flags}` : "参数: 无（通用开关除外）",
    "通用: -j/--json JSON信封 / --jq <路径> 取字段 / --full 不截断 / --help 本帮助（不执行）",
    ...(command.spend ? ["花钱命令: 先 credit estimate 报价 → credit approve 批准 → 再 run；--dry-run 只预检"] : []),
  ].join("\n");
}

export function cliHelpText(group?: string) {
  const commands = group ? cliCommands.filter(command => command.path[0] === group) : cliCommands;
  const lines = [
    "toonflow — Toonflow 画布 CLI（画布 agent 与外部 AI 同一个命令面）",
    "",
    "工作流: init 绑定 → model list 查模型 → asset expect 登记预期 → asset build/derive 建资产（规范硬校验）→ asset completeness 查三栏缺口",
    "        → asset confirm 设定确认（外部）→ credit estimate 报价 → credit approve 批准 → node run 生成 → node result 续查",
    "        → qc verdict 质检回写 → asset main 选主图记理由（QC pass+主图才入库）→ ref create 连镜头（未合格资产拦截）→ 视频 estimate/run",
    "        batch 建镜头卡 → script register 登记集 → node list 核对 → key assign 补key；credit estimate 只报真待生成",
    "        视频生成后 frames 审片拼图 → qc verdict → compose 本地合成成片（frames/compose 免费）",
    "等待建议: 图片约40-60s/张，视频约79s起；run/result 用 --wait 480",
    "命名: asset=实体层（cast/scene/prop 变体），library=全局素材文件库；asset read/create/update/mkdir/move/delete 为 deprecated 兼容，改用 library *",
    "三期生产链: script register 登记集→script get 完整度联动；voice assign 登记音色（TTS 未接，voice run 只报占位不扣费）；frames 审片拼图/compose 本地合成免费；group/layout 画布分组排版",
    "未做（明示，不假装完成）: pre-review、resource fit、transcribe、voice run 真 TTS——本期无此能力",
    "每条命令 --help 看参数（不执行）；未知 flag 直接报错，绝不静默忽略",
    "",
    ...commands.map(command => `  ${command.usage.padEnd(72)} # ${command.summary}`),
    "",
    "通用: -j JSON信封 / --jq <路径> / --full 不截断 / --dry-run 预检 / --key 可重复逗号分隔、以/结尾为前缀（默认不含引用实例，--refs 才含）",
  ];
  return lines.join("\n");
}
