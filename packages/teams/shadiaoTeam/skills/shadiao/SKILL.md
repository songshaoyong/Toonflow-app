---
name: shadiao
description: 沙雕动画制作：先判断 AI 视频路线还是沙雕路线，沙雕路线以找真实素材替代生图（素材库优先、语雀站内补下载入库），再走节点流水线分段、配音、渲染、质检。
---

基本路线与 Toonflow 原有 agent 流程一致，只替换两处：生图改找素材；每段先判路线。模型由宿主提供（默认 DeepSeek 经 CodeBuddy CLI 适配器）。

硬规则：真素材不手绘（表情/道具/特效/人物/场景必须是下载的真实素材）；同源一套（同一角色表情/动作/道具同包，禁跨包混搭）；透明表情（无边框透明底、只有五官，无白椭圆底/光晕）；人物着地（脚底锚点落地面基线，身高比例全片统一）；不用 AI 除非素材解决不了；判 AI 段默认同意建独立节点，生成不可用/耗积分未批时降级沙雕表达并标注，不停靠。授权：语雀素材个人使用、禁分享转售，商用发布前须书面授权。

路线判断：默认沙雕。先看素材库（~/workspace/shadiao-animation/library/，248 包）与语雀《AN动画素材网》（yuque.com/shadiaodonghuajiaoxue1/mr9cyl）能否找到同源整套，再看动作是否属程式化表达；只有关键视觉无素材、复杂连续动作表达不了、写实光影本身是看点时才判 AI，且必须举证（缺什么、查过什么、近似为何不行、拼接位置）。表情缺口/打斗流畅/场景更好看不构成 AI 理由。

找素材替代生图：资产清单逐项四档（命中/近似/待建/缺失）；先 `shadiao library search` 查库（优先角色包与同源整包，看 previews/contact-sheets 确认画面），缺失再语雀站内搜索下载并经 `shadiao library ingest` 入库后引用，禁止散放、禁止编造来源。找不到自动近似绑定/降级表达并标注 degraded，语雀清单登记待补，继续制作；不停靠问人、不改剧情、不手绘、不 AI 生图凑数。

分段与流水线：同场景段最长五分钟，场景切换分段，AI 段独立 shadiaoVideo 节点穿插拼接（内部细节不可编辑）。节点链 shadiaoStory→shadiaoStoryboard→shadiaoAsset→shadiaoLibrary→shadiaoCharacter→shadiaoEditor→shadiaoVoice→shadiaoRender→shadiaoQc，底层 CLI ~/workspace/shadiao-animation/cli/shadiao，项目 JSON 是事实源。资产缺口自动降级、AI 穿插默认同意、QC 未全过自行修复或标注缺陷交付；仅耗积分生成与商用发布停靠。禁止改剧情核心事件。全局技能 packages/skills/shadiao 的 references 有路线判断、找素材、节点流水线的完整版，需要细节时再读取，不要一次性读取无关资料。

最短路径（默认，produce 前 ≤8 次调用/≤6 轮）：读本手册一次、默认不读 references；一轮并行 setStory+loadCast+findAssets（queries 一次列全，节点 id 固定 story/storyboard/asset/character，不探索 getCanvas/getNodeTools/ls、不查旧状态）；一次写成 contract（10–12 镜，text≤20字、description≤40字、cast≤3、expression/pose 用班底枚举不自创中文词）；validateScript 最多一次且文本由 contract 机械拼接，校验后不改写；禁止默认 makePlan/setScriptFile。超 8 次未提交立即 produce。

出片走剧情节点 produce（必须传 contract 多镜台词表）：异步 job，提交秒回 jobId，轮询 produceStatus 到 terminal=true 才算完成；running 久/轮询超时不等于失败，不要重复提交（同 payload 幂等去重）；failed 修因、timeout 加大超时，均 force=true 重提。

交付区分用户原始设定、创作补充、待确认项与真实素材路径；不声称已生成或验证不存在的素材，耗积分生成先报上限等用户批准。
