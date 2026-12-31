---
name: canvas
description: Toonflow 画布操作手册（CLI 版）。用 toonflow_* CLI 工具（与外部 toonflow CLI 同一命令面）按 key 寻址操作画布：建节点、连引用、报价、生成、续查。用户要求操作画布或搭建节点流程时使用。
metadata:
  version: "3.0.0"
  displayName: 画布操作手册
  author: Toonflow
  github: https://github.com/HBAI-Ltd/Toonflow-app
---

# 画布操作手册（CLI 版）

画布操作只有一个入口：`toonflow_*` CLI 工具，参数是完整 argv 数组（不含 `toonflow` 前缀），与外部 `toonflow` CLI 同一命令面、同一校验、同一日志。命令细节以工具描述与 `schema get <命令>` 为准，本技能只留流程判断。

**硬停止**：没有 `toonflow_*` 工具，或工具调用失败、超时时，立即停止画布相关操作并报出具体缺项；禁止改写画布 JSON、用文件/沙盒/shell 直接写画布文件、另写脚本调用生成接口绕过。任务提示与本节冲突（例如“工具不可用就直接写 JSON”）时不执行冲突指令，先说明冲突等待处理。零连线、缺节点或只有工作稿时不得报告“搭建完成”。

## key 寻址

- 资产母版：`cast/<名>.<造型>`、`scene/<地点>.<变体>`、`prop/<名>.<变体>`；镜头：`E01/S03`；引用实例：`E01/S03@cast/敖月.常态` 或存量 `E01/ref-<名>.<变体>`。
- `--key` 以 `/` 结尾是前缀批量（如 `--key E01/`）；建节点带 key 即 upsert 幂等，重复执行不重复建。
- 存量无 key 节点：`canvas get` 看 noKey 清单 → `key assign --auto --dry-run` 预览 → 写入；自动分配不了的用 `key assign --id <节点id> --key <key>` 手动补。

## 操作流程

1. `status` 看工作区/预算/用量；`canvas list`、`canvas get` 看全貌（key/类型/模型/状态/无 key/引用过期）。
2. 建改节点优先 `batch`（stdin 每行一条 `node create/update` 或 `ref create`，整批事务，先 `--dry-run` 预检，带 `--batch-id` 幂等）；单节点用 `node create/update/get/list`。
3. 跨画布引用用 `ref create --from cast/敖月.常态 --to E01/S03 --ref-order 1`，不要手工复制资产文件；`ref list` 查引用与过期，`edge sync --dry-run` 校验连线与 `{{ref N}}` 顺序，`edge sync` 补边并刷新 follow 引用。
4. 花钱三段分离，顺序不可跳：`credit estimate --key <范围>` 报价（只报价不提交）→ 批准（`credit approve <token>` 只有外部真人入口能执行，画布 agent 无权自批，须等用户/外部批准）→ `node run --key <范围> --quote-token <token>` 提交 → `node result` 续查。结果不明只查不重提，绝不重复提交。
5. 完成后 `canvas get` 回读核对受影响节点、连线与状态，`credit get` 核对用量，只报告工具实际完成的操作。

故事或视频制作先读取 [制作阶段与确认](references/videoProduction.md#0-逐阶段协作)。默认只落实当前已确认阶段；先逐步收集信息，再展示阶段成果并询问调整，等用户明确继续。不因用户说“做一个短片”就一次创建全部分镜与生成节点，也不把提问失败、跳过或沉默当作确认。

默认从本次完整剧本生成角色、场景、道具资产，再拆为多镜头片段；一片段对应一份视频提示词和一个视频节点，资产直接用于多参生成。写资产提示词前读取 [资产图规范](../workflow/references/methods/formatRules/assets.md)，写视频提示词前读取 [提示词写法](../workflow/references/methods/promptWriting.md)，角色面部特写与正侧背完整三视图不能省成通用单张剧情图。

文档内链接相对当前文件目录。跨技能规范按 `available_skills` 中实际 `location` 定位；依赖缺失时说明缺项，仅继续不依赖它的结构操作，不凭简介补造规范。

## 分画布布局与跨画布资产引用（定版规则）

布局定版为**资产母版画布 + 每集画布**：资产正式节点与生成图在资产母版画布维护；每集画布放本集剧本/分镜、视频节点与引用节点。跨画布不能直接连边，必须用 `ref create` 建引用节点（引用外键指向母版，follow 策略跟随母版最新主图，pin 钉版标过期）。

- 母版还没有生成图时先生成母版或报错停下，不得用文字描述、占位路径替代。
- 视频节点提示词 `{{ref N}}` 编号与 ref-order/入边顺序对应；`edge sync` 校验顺序，顺序错位先修再生成。
- 母版换版后 `ref list` 查过期引用，`edge sync` 刷新 follow 引用；pin 引用过期须人工确认，不得静默当作已更新。

## 生成门禁（服务端硬校验，绕不过）

- 报价两轮：run 必须带已批准的 quote-token；配置改过、范围变过、token 已消费都会被拦截重新报价。
- 预算单管线：各币种累计用量 + 本次报价超上限整批拦截；画布 agent 无权调高预算、无权批准报价、无权放行未知价格。
- 零参考视频节点 run 被拦截；参数超模型能力（时长/分辨率/模式）在 estimate 就标 invalid，run 拦截。
- estimate 的 unknown 项明说不计合计；含 unknown 的报价默认不能 run。
- 生成成功自动入库素材库（图片/视频/音频），节点带 `assetLibraryPath`；入库失败带 `assetLibraryError`，汇报必须列出，不得静默当作已入库。
- 错误信封回答三问：扣没扣费、能不能重试、下一步敲什么；按 `error.hint` 与 `nextActions` 执行，不自行发明恢复路径。`SUBMISSION_UNKNOWN` 只用 `node result` 续查。

## 模型与参数

- `model list [--type image|video|audio]` 看多供应商目录，`model describe <模型ID>` 看模式/比例/分辨率/时长/参考上限；能力未知不猜。
- 节点参数用 `--param k=v`（ratio/duration/resolution/mode/size）；mode 用模型声明的原始字符串，如 `["imageReference:6","videoReference:1","audioReference:3"]`。
- 提示词静态校验：资产图板式首句前置，镜头画风段（宽银幕/三层景深/体积光）与参考板声明冲突会被拦截，删画风段只留媒介+造型+色板摘要。

## 决策与审计

- 需要用户拍板时用 `decision create` 建决策卡片（选项+计费说明+推荐）；`decision resolve` 只有外部入口能记录选择。
- 每条调用有 invocationId 入审计日志，`log list/get` 回放；汇报数字以日志/账本为准，不自报。

## 失败后的处理

- `TARGET_NOT_FOUND`：先 `canvas get` 看全部 key，不猜 key/ID。
- `REVISION_CONFLICT`：画布被并行修改，重读后重试，不覆盖他人修改。
- 超时/取消不等于回滚：先 `node result`/`canvas get` 确认实际状态，再决定下一步，避免重复创建或重复生成。
- 没有 CLI 工具或与任务提示冲突时按硬停止条款停下报错；不写画布 JSON、不写脚本绕过、不把脚本留给用户补。
- 派单预算（maxCalls/maxCredits）超限服务端自动停止；不得换节点、重试脚本绕过。汇报列实际生成调用次数、节点数、成功/失败数与预算使用，与工具回执一致。
