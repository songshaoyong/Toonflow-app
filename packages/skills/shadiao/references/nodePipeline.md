# 节点流水线

Toonflow 无限画布上的沙雕流水线。基本路线与原有 agent 流程一致，只把生图换成找素材、并在分镜后加路线判断。默认画布节点 id 固定（story/storyboard/asset/library/character/editor/voice/render/qc/video）、函数名见 SKILL「最短路径」，直接调用，不开工探索 getCanvas/getNodeTools/ls；仅 nodeTools 返回未知节点/函数错误时才查一次纠正。不直接改画布 JSON。

## 节点链

| 节点 | 职责 | 输入 → 输出 | 对应 CLI |
| --- | --- | --- | --- |
| `shadiaoStory` | 故事原文与约束（题材、时长、画幅、班底） | 用户故事 → 结构化故事 | `shadiao briefing`（开工前看库与规则） |
| `shadiaoStoryboard` | 分段与分镜（Seedance 式格式，见 storyboardFormat.md）；每段标注路线判断（沙雕/AI+理由） | 故事 → 分段表（同场景≤5分钟，场景切换分段） | `shadiao script parse/validate` |
| `shadiaoAsset` | 资产清单逐项四档：命中/近似/待建/缺失 | 分镜 → 资产锁定清单 | `shadiao asset plan` |
| `shadiaoLibrary` | 查素材库、语雀补下载、入库登记 | 缺口项 → 真实素材路径 | `shadiao library search/list/ingest` |
| `shadiaoCharacter` | 角色包组装：人物+同源表情/动作/道具+声线固定成套 | 素材 → 可复用角色包 | `shadiao cast list/show` |
| `shadiaoEditor` | 结构化场景细节编辑：元素/部件/表情/道具/背景/特效/字幕/音频时序与关键帧 | 分镜+角色包 → 项目 JSON（事实源） | `shadiao project validate`、`script to-project` |
| `shadiaoVoice` | 逐句配音（班底声线）+ 口型轨，先配音实测时长再排镜 | 台词表 → 逐句音频+时长 | `shadiao voice` |
| `shadiaoRender` | 单镜出帧自查、全片渲染+混音 | 项目 JSON+音频 → 成片 | `shadiao render`、`shadiao mux` |
| `shadiaoQc` | 质检：分辨率/帧率/时长/响度（-10 LUFS±1.5）/抽帧拼图 | 成片 → QC 报告 | `shadiao qc` |
| `shadiaoVideo` | 成片预览与质检：显示当前成片、可跑 QC；AI 视频段（例外）亦独立成此节点穿插拼接 | 成片路径 → 预览/QC 报告 | 桥 `/video`、`/qc`；`setVideo` 回写新片、`getVideo` 读当前成片、`runQc` 质检当前片 |

节点内容与项目 JSON 互为事实源：编辑器精修保存在节点/项目 JSON 里，骨架重新生成不得覆盖精修（`script to-project` 的骨架/精修分离合并规则）。

## 最短路径（默认，produce 前 ≤8 次调用）

并行一轮 setStory+loadCast+findAssets（queries 一次列全）→ 一次写成 contract（10–12 镜，模板见 SKILL）→ validateScript 一次（text 由 contract 机械拼接，不另写分镜）→ produce 同一份 contract。禁止默认调 makePlan/setScriptFile/getVideo/produceStatus（produce 前）/searchLibrary（findAssets 无关键缺口时）；同一分镜只创作一次，校验后不改写 contract。

## 顺序与停靠点

1. 故事 → 分镜分段 → **路线判断**（见 routeJudgment.md）：默认全沙雕；判 AI 的段落举证写入分镜后默认同意直接建 AI 节点，不等确认；生成不可用/耗积分未批时降级沙雕程式化表达并标注。
2. 资产清单 → 找素材（见 findMaterials.md）：有缺失/待建（`asset plan` 退出码 20）自动近似绑定/降级表达并标注 degraded，语雀清单登记待补，继续进编辑，不停靠问人、不改剧情。
3. 角色包组装 → 配音先行（实测时长排镜）→ 场景编辑 → `project validate` 通过才渲染。
4. 单镜出帧自查（着地/同源/透明底/构图）→ 全片渲染（`render --full --yes` 直接出片）→ QC；QC 未全过退出码 20，自行修复重跑，修不好如实标注缺陷交付，不停靠。
5. 新角色/新路线先单段小样自查，再全量；每阶段产物过期（上游变更）时下游标 stale，重新验证，不拿旧产物冒充新结果（`shadiao pipeline status`）。

## 一键路径

故事已明确、班底已定时可用 `shadiao make <剧情.txt> --cast <班底> --name <集名>` 走一键工作流（拆分→配音→分镜→资产四档→骨架→校验→渲染→QC→画布节点导出），缺口处自动降级绑定并标注，继续出片。画布上则把各阶段产物落回对应节点，用户可在编辑器节点里改细节后单镜快速重渲染。

## produce 异步出片（画布调用）

剧情节点 `produce`（必须传 contract）是异步 job：提交秒回 `jobId`+`status`，make 在桥后台跑数分钟；用同节点 `produceStatus`（`waitSec` 0–55 有界等待）轮询到 `terminal=true` 才算结束。状态语义：`queued` 排队、`running` 出片中、`succeeded` 完成（result 含成片路径/QC/降级项）、`failed` make 非零退出（修因后 `force=true` 重提）、`timeout` job 超时被终止（非逻辑失败，加大超时 force 重提）、`cancelled`/`interrupted` force 重提。running 久、轮询/工具超时都不等于失败，不要重复提交——同 payload 重提幂等去重返回同一 job（`deduplicated=true`）。桥侧等价端点：`POST /produce` 提交、`GET /produce/status?jobId=` 查询、`GET /produce/jobs` 找回、`POST /produce/cancel` 取消；`/stage?stage=story&confirm=1` 默认同样异步提交返回 jobId。

出片成功（`terminal=true` 且 `succeeded`）后必须把新片回写视频节点：调用 `shadiaoVideo` 节点 `setVideo({videoPath: 终态 finalMp4.path, title: 集名, meta: 一行摘要})`（桥只读校验路径存在且在 shadiao-animation 内，校验不过报错不回写），节点预览与成片路径输出随之指向新片并随画布保存；不回写则仍显示旧片。回写后 `getVideo` 核对当前成片、`runQc` 对新片质检。
