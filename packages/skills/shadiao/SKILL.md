---
name: shadiao
description: 沙雕动画制作手册（本部署默认制作路线）。在 Toonflow 无限画布上用真实下载素材（非 AI 生图）制作沙雕动画：先判断 AI 视频路线还是沙雕路线，沙雕路线以找素材替代生图，素材库优先、语雀站内补下载入库，再走 shadiao 节点流水线分镜、配音、渲染、质检。用户只给出故事或剧情要做成动画（哪怕没说“沙雕”）、问某段该走 AI 还是沙雕、要找人物/场景/表情/动作/道具素材时使用；只有用户明确要求真人写实或 AI 生成视频时才不用本手册。
metadata:
  version: "1.0.0"
  displayName: 沙雕动画制作手册
  author: Toonflow
  github: https://github.com/HBAI-Ltd/Toonflow-app
---

# 沙雕动画制作手册

沙雕动画的基本路线与 Toonflow 原有 agent 流程不动，只做两处关键替换：

1. **生图改找素材**：原流程里 agent 生成角色/场景/道具图片的步骤，在沙雕路线一律改为到素材库里找真实素材；找不到再去语雀素材站站内搜索、下载、入库。禁止用 AI 生图冒充沙雕素材，禁止手绘表情/道具/特效凑数。
2. **先判断路线**：每个段落先判断走 AI 视频路线还是沙雕路线（见 [路线判断](references/routeJudgment.md)）。能用沙雕素材解决的段落走沙雕；只有沙雕素材解决不了的段落才拆成独立 AI 视频节点穿插。

模型默认 DeepSeek（经 CodeBuddy CLI 适配器接入，适配器由宿主提供）；本手册不绑定模型与密钥。

## 最短路径（默认执行，produce 前 ≤8 次工具调用 / ≤6 轮）

第15–16轮实测：前置 14–18.7 分钟里工具执行只占秒级，耗时在探索轮次与同一分镜反复重写（分镜文本→校验→落文件→contract 各写一遍）。默认严格走下面五步，不加步：

1. **读本手册一次**（skillOperator list+read）。**默认不读 references**——本手册已含全部默认决策；仅当某步报错或确需判 AI 段举证/语雀下载细节时，才按需读对应一份 reference（一次一份）。
2. **一轮并行三调用**（互不依赖，同轮发出）：`nodeTools(story, node:setStory, {text:剧情原文, cast, episodeName})` + `nodeTools(character, node:loadCast, {cast})` + `nodeTools(asset, node:findAssets, {queries:[剧情里的角色/场景/关键物名词，一次列全]})`。画布节点 id 固定为 story/storyboard/asset/library/character/editor/voice/render/qc/video，函数名以本手册为准——**禁止开工探索**：不调 getCanvas/getCanvasEdges/getCanvasNodes/findCanvasNodes/getNodeTools/ls，不查旧状态（getVideo/produceStatus/loadCast 重查）。仅当 nodeTools 返回未知节点/未知函数错误时，才 getCanvasNodes 查一次纠正。findAssets 只查一次；searchLibrary 仅在 findAssets 有关键缺口时补查一次，缺口按决策停靠规则自动降级，不反复换词重查。
3. **一次写成 contract**（模板见下），这是唯一一次分镜创作：不在思考里先写一版分镜再抄成 contract，不比较多套方案，不复述本手册规则。每轮思考只做本步决策。路线默认全沙雕直接写进 contract；仅当确有素材解决不了的段落才调一次 `node:judgeRoute` 并标 extraShots（见 AI 穿插规则），否则不调。
4. **校验留痕最多一次**：`nodeTools(storyboard, node:validateScript, {text})`，text 由 contract 机械拼接（头部三行 + 每行 `description` + `speaker：「text」` + 禁止行），不另行创作分镜文本。校验无论过否，下一轮直接 produce 同一份 contract，**不改写、不重新规划**（格式问题 make 会再校验，contract 是事实源）。禁止默认调 setScriptFile / makePlan（预检不改变成片，只多一轮重写 contract）。
5. **提交 produce prepare（草稿）**：`nodeTools(story, node:produce, {text:剧情原文, cast, episodeName, contract, idempotencyKey, mode:"prepare"})`，contract 与第 3 步逐字相同。轮询 produceStatus（waitSec=55）到 terminal，终态 result.data.files.project 是草稿工程路径。**不要 mode=final 一键出片绕过编辑**（仅兼容旧路径）。prepare 若因同名旧集精修冲突失败（conflict/精修保护），**禁止复用旧工程冒充本轮草稿**：episodeName 加后缀（如「-2」）换新 idempotencyKey 重提 prepare 一次。
6. **编辑器精修（必走）**：`nodeTools(editor, node:inspectProject, {file:files.project})` 拿 rev+能力枚举+镜头摘要 → 一次 `nodeTools(editor, node:editProject, {file, baseRev:rev, ops:[...]})` 全片批量精修（表情/姿势 beats、站位、关键帧、相机、字幕，见下「编辑器接口」）→ **必须目检 editProject 返回的图片附件预览拼图**（着地/表情/构图/字幕/遮挡）并结合 diagnostics/layout 数值判断，有明确问题再 editProject 纠正一次（同一镜头最多两轮）；汇报必须写目检结论。editProject 不可跳过（只 inspect 不 edit 等于没精修、没预览）。
7. **正式出片**：`nodeTools(editor, node:renderProject, {file})` 异步渲染，轮询 produceStatus 传其 jobId 到 terminal → qc 节点 runQc → video 节点 setVideo 回写。

超预算处理：produce 前调用已达 8 次仍未提交时，停止一切探索与校验，立即用现有信息写 contract 并 produce prepare；缺的信息按降级规则处理，不补查。编辑阶段预算：inspect 1 次 + editProject 1–2 次 + renderProject 1 次，不逐镜调用。**editProject 后必须 renderProject 出片+QC+setVideo 回写才算交付，禁止精修完就汇报结束（第26轮卡点：精修两轮后未渲染）**；ops 思考超过 2 分钟立即按配方提交，不逐 op 推敲。

### contract 直达模板（照填，不设计新结构）

```json
{"title":"集名","lines":[
 {"speaker":"旁白","kind":"旁白","text":"≤20字一句","scene":"场景名","scale":"全景","camera":"缓慢推近",
  "description":"≤40字：景别+运镜+站位着地+动作+表情","cast":[{"name":"角色名","expression":"neutral","pose":"stand"}]}
]}
```

- **10–12 镜**（一镜一句；剧情事件少取 10，多取 12，不写 13 镜以上），节拍骨架固定：开场全景交代（1–2 镜）→ 主角反应近景（1–2）→ 冲突/危机出现中景（2–3）→ 爆点特写/快速推近（2–3）→ 收尾全景（1）。景别按此骨架轮换，不逐镜 deliberation 选景别。
- 每行上限：text ≤20 字、description ≤40 字、cast ≤3 人；`flip` 仅为 true 时写。description 只写画面事实，不写心理/氛围长句。
- expression/pose 直接用班底枚举，不自创中文词（自创词必降级），**以 loadCast 返回枚举为准且只认这一份，不与本手册任何旧说法对照纠结**：虾仁 expression ∈ neutral/cold/angry/shock/fear/smile/smile_closed/bigsmile/blank/sad/cry/sleep/talk，pose ∈ stand/point-front/point-side/raise-hand/walk/run/jump/fall/sweep/guard/charge（run/sweep 循环码自动展开帧）；小女孩已是角色包 expression ∈ neutral/smile/bigsmile/cry/sad/shock/fear/blank/angry/talk，pose ∈ stand/point/thumb/wave/reach/thanks/scared/sit/fall/back/walk/run（walk/run 循环码自动展开帧，奔逃直接写 run）；饿狼已是角色包 expression ∈ neutral/talk，pose ∈ stand/front/growl/howl/walk/run/pounce/down/hurt（walk/run/pounce 循环码自动展开帧）。拿不到枚举就 neutral/stand，不猜。
- **contract 一次写成、禁止逐字计数推敲**：text/description 字数上限靠写短句自然满足，不逐行数字数、不反复改写同一行；写完立即 produce，校验报错只改报错行一次。思考超过 2 分钟还没调用 produce 就是跑偏，立即用当前 contract 调用。
- scene 用 findAssets 命中或班底 defaultScene 的场景名（如废墟），全片同场景不换名。

## 开工纪律（只给故事时直接开工）

- 用户只发故事或剧情原文时，直接按本手册开工，不先对齐、不问图片或视频模型、不问画风与画幅：默认横屏 16:9、沙雕扁平素材风、已有班底与画布节点优先复用。素材缺口与 AI 段按「决策停靠规则」自行处理，不问人；仅耗积分生成停靠。
- 固定顺序即上「最短路径」五步（并行 setStory/loadCast/findAssets → 一次写 contract → validateScript 留痕一次 → produce）；配音/渲染/质检由 produce 的 make 全流程完成，不在 produce 前逐节点手动走。references 只在报错/判 AI/语雀下载时按需读一份。
- 画布上已有 shadiao 节点时复用并更新其内容，不另建一套生图节点；节点 id 与函数名以「最短路径」为准，不开工探索画布（报错才查一次）。
- 剧情原文逐字写入剧情节点，不改写、不润色；扩写台词与分镜是后续步骤，不回写覆盖原文。
- 全程不停靠：路线判断后产出分镜文本与 contract，找素材后直接 produce；validateScript 校验最多试 1 次，校验报错不循环修格式——contract 才是进成片的事实源，分镜文本只是节点留痕，produce 的 make 会再校验。素材缺口自动近似绑定/降级表达并标注 degraded，语雀下载清单登记待补。**出片调用剧情节点 `produce` 函数并必须传 `contract`**（正式 make 全流程：配音/渲染/QC/画布节点），不要只跑 makePlan dry-run 就结束。禁止只抛问题就结束。
- **produce 是异步 job（防超时误判）**：`produce` 提交后秒回 `jobId`+`status`（queued/running），make 在桥后台跑数分钟，提交返回不等于出片完成。随后轮询剧情节点 `produceStatus`（可传 `waitSec` 0–55 有界等待）直到 `terminal=true`：`succeeded` 读 result 报成片路径、QC 与降级项；`failed`=make 非零退出（看 error.exit/result 修因后 `force=true` 重提）；`timeout`=job 超时被终止（不是逻辑失败，加大超时后 `force=true` 重提）；`cancelled`/`interrupted` 同理 force 重提。**running 长时间不返回、轮询或工具调用超时都不等于失败**——继续查状态，不要重复提交 produce（同 payload 重提会被幂等去重返回同一 job，`deduplicated=true`；改了 contract/剧情就是新 payload，可传新的 `idempotencyKey` 区分）。丢了 jobId 时 `produceStatus` 不传参查本节点最近一次，或桥 `/produce/jobs` 找回。**出片成功后必须回写视频节点**：`succeeded` 后调用视频节点（`shadiaoVideo`）`setVideo({videoPath: 终态 finalMp4.path, title: 集名, meta: 时长/镜头/QC 一行摘要})`，节点预览与成片路径输出才指向新片；不回写节点仍显示旧片（大明 v5.1），汇报时不得把旧预览当新片。回写后可用同节点 `getVideo` 核对、`runQc` 对新片质检。
- **台词表/拆分契约（质量关键）**：produce 前先自写多镜分镜并转成 contract 传入，否则 make 规则兜底只出单镜旁白、质量不合格。contract 格式：`{title, lines:[{speaker,kind:"对白|旁白|内心",text,scene,scale:"全景|中景|近景|特写",camera:"固定|缓慢推近|快速推近",description:"Seedance时间行式精细描述：景别/运镜/站位着地/动作/表情",cast:[{name,expression,pose,flip}]}], extraShots:[{type:"ai",description,duration,insertAfter}]}`。一镜一句、10–12 镜、按「contract 直达模板」节拍骨架切换景别，description ≤40 字/行。
- **班底选择**：虾仁剧情 cast=`xiaren`（虾仁/小女孩/饿狼/旁白，废墟场景）；大明 cast=`daming`；修仙 cast=`xiuxian`。cast 内角色名与 contract speaker/cast.name 逐字一致。
- **AI 穿插按规则**：追逐/打斗等素材解决不了的镜头在 contract 里标 extraShots type=ai 独立段（前后结构化段拼接）；生成不可用/耗积分未批时 make 自动降级沙雕表达标注，不停靠、不删段。能用素材解决的不标 AI。

## 编辑器接口（agent 用编辑器做片，不是操作 GUI）

编辑器为方便 agent 使用而设计：你不操作 GUI、不手写整份 project.json，而是用语义 ops 批量编辑与 GUI 同一份工程（人工可打开同一文件联调，你的修改与人工修改靠 rev 版本号防覆盖）。

- **inspectProject**：返回镜头/图层/演员摘要、角色能力枚举（合法 pose/expression）、当前 rev。表情姿势只能用枚举值；虾仁/小女孩/饿狼均已是角色包可换表情姿势；工程里若是旧静态 libraryRef 整身图层，performance op 会原地转角色包姿势层（保留站位精修），diagnostics 报 STATIC_PACK_LAYER 必须这样修。选表情先看 capabilities.expressionNotes：虾仁 blank=痛苦 grimace 不是茫然、sleep=模糊歪脸慎用，醒来茫然用 neutral→shock。pose 可用循环动作码 run/walk/pounce/sweep（自动展开帧序列）。
- **editProject ops**（一次全片批量，时间用镜头内相对秒）：
  - `performance{shot,actor,beats:[{at,pose,expression}]}` 表演节拍，如醒来 shock→站起 angry；系统自动合成同源姿势表情图层。
  - `transform{shot,actor,cx,groundY,height,dx,dy,flip,z,visible}` 站位大小朝向；脚底 groundY 保持基线 700 附近，着地不悬空。
  - `keyframes{shot,actor,prop:"cx|groundY|height|rot|alpha",points:[{at,value,ease}]}` 运动整段替换。
  - `scene{shot,camera:{scale0,scale1,panx0,panx1},grade:{color,contrast},bgGrade:{desat,gain,blurMid,blurSoft}}` 相机只作用背景；grade 调色、bgGrade 背景虚化（AN 式细活，数值有合法区间）。
  - `tag{shot,style:"vertical|horizontal",name,sub,cx,cy,scale}` 名牌竖牌/横牌；diagnostics 报 TAG_TITLE_OVERLAP 时 tag 移 cy≥104；报 TAG_ACTOR_OVERLAP（名牌压角色，饿狼宽身常见）用 `tag{shot,avoidActor:true}` 自动避让；报 POSE_STATIC_LONG 用 performance 加拍点。
  - `subtitle{shot,text}` 只改字幕文本（配音不变）；`element{action:addLayer|removeLayer,...}` 增删真素材图层；`shot{action:duplicate|remove|retime,duration}` 镜头增删改时长（自动联动时间轴）。
- **事务语义**：baseRev 传 inspect 的 rev；任一 op 非法整批零写入，错误带 allowed 合法值，修正后整批重提，不要逐个试。成功返回新 rev、applied、diagnostics（出框/悬浮/重叠/遮挡/重脸等带数值的程序诊断）、layout（触及镜头每层包围盒 bbox/cx/groundY/height）、preview 同源预览帧路径，预览拼图以图片附件随工具结果返回。
- **预览纪律**：editProject 返回的图片附件是触及镜头的同源预览拼图，必须目检（着地/表情/构图/字幕/遮挡）并结合 diagnostics 数值与 layout 包围盒判断，发现问题再 editProject 纠正；汇报时说明目检结论。若某次结果没有图片附件（如 previewImageNote 说明未附图），禁止声称目检，以 diagnostics/layout 为准并如实说明。同一镜头自纠最多两轮，未解决列入交付缺陷，不无限循环。
- **精修重点**（草稿粗搭的已知欠缺，优先修）：表情与台词情绪对齐（爆点镜 shock/angry、收尾 smile）、姿势与动作对齐（追逐 run、指向 point-side、跌倒 fall）、人物站位不重叠不出框、景别切换靠 transform 放大做近景特写、字幕与台词一致。
- **ops 预算（防 deliberation 卡死）**：inspect 后直接套配方写 ops，不逐镜分析工程 JSON：每镜最多 2 个 op（主角 performance 1 个 + 必要时 transform/keyframes 1 个），全片 ≤24 ops，一次提交。站位数值照 inspect 摘要微调（cx±120、height 按景别 420/560/680 三档、groundY=700），不推导像素几何、不复述每层图层。写 ops 的思考超过一轮即按配方默认提交，问题靠预览拼图+diagnostics 纠正。

## 硬规则（不可违反）

- **真素材，不手绘**：表情、道具、特效、人物、场景必须是下载的真实素材。手绘/程序绘制的替代品一律不合格；缺口走近似绑定/降级表达，不停靠。
- **同源一套**：同一角色的表情、动作、道具用同一素材包的一整套，禁止跨包混搭（拼贴感的根源）。原作就是一人一套固定表情、只切换不混搭。
- **透明表情**：表情必须是无边框透明底、只有五官特征，没有白色椭圆底、没有光晕。带白底/椭圆底的表情先处理成透明底再用，处理不了就换素材。
- **人物着地**：人物脚底锚点落在地面基线上，站位、身高比例全片统一，不悬空、不漂移、不忽大忽小。
- **不用 AI，除非解决不了**：AI 生图/生视频只用于沙雕素材确实解决不了的段落，举证写入分镜节点后默认同意直接建独立 AI 节点，不等确认；生成不可用/耗积分未批时降级沙雕程式化表达并标注。AI 段落独立成节点，不与结构化段落混在一个节点里。
- **汇报口径（降级如实标注，禁止粉饰）**：交付汇报必须逐项列出 degraded/降级项，措辞与事实一致——近似绑定只能称「近似替代（degraded）」，禁止称「真素材/真废墟/真狼/同源包」；只有查库真命中或语雀下载入库的素材才可称真素材。背景是园林/街道就写园林/街道，饿狼是赤鬃兽就写赤鬃兽替代。汇报模板：成片路径/QC/镜头数 + 降级清单（逐项：元素→实际素材→degraded）+ 待补清单（语雀 Q 编号）。findAssets 返回 degraded=true 或 nearBinding 的元素，汇报中必须出现且标注 degraded，漏报=不合格；场景背景降级（如废墟→园林/街道）同样必须逐项列出，不得只报人物降级。
- **授权口径**：语雀素材站内称个人使用、禁止分享转售；商业/变现发布前须取得书面授权，未确认前在交付说明中如实标注，不声称已获商用授权。

## 素材来源（按顺序）

1. **自有素材库**（248 包）：`~/workspace/shadiao-animation/library/`，先查库再谈下载。检索：`~/workspace/shadiao-animation/cli/shadiao library search <关键词...>`（可加 `--category/--tag/--style`），或 `python3 ~/workspace/shadiao-animation/library/search.py <关键词>`。人读目录 `library/catalog.md`，一眼选图看 `library/contact-sheets/<类别>.jpg`。
2. **语雀《AN动画素材网》**：`yuque.com/shadiaodonghuajiaoxue1/mr9cyl`（需登录态）。库里没有时到站内搜索对应素材包，下载后**必须经入库流程**登记：`shadiao library ingest <下载包> --name 包名 --source <语雀页面URL> --category <类别> --tags <标签>`。禁止把下载文件散放在库外直接引用。
3. 两处都没有：自动降级——近似绑定库内包或降级表达，标注 degraded，语雀清单登记待补，继续制作；不手绘、不 AI 生图凑数、不停靠问人、不改剧情。

找素材的完整方法见 [找素材替代生图](references/findMaterials.md)。

## 分段规则

- **同场景段最长五分钟**：同一场景内连续剧情不碎片化切段，一段最长 5 分钟；短剧集通常一集一个场景段即可。
- **场景切换分段**：场景变了就分新段，一段一个场景（一个结构化场景节点组）。
- **AI 穿插独立节点**：需要 AI 视频的段落把结构化段打断，单独建 AI 视频节点，前后与结构化段拼接；AI 节点内部细节不可在编辑器里改，只能整段保留或替换。
- 大多数场景不需要 AI：结构化场景是主体，必须支持细节级编辑（元素/部件/表情/道具/背景/特效/字幕/音频时序与关键帧），AI 段是少数例外。

## 节点流水线

画布节点（默认画布节点 id 固定 story/storyboard/asset/library/character/editor/voice/render/qc/video，直接按「最短路径」调用，不先探索；仅报错时才查画布纠正）：

`shadiaoStory`（故事）→ `shadiaoStoryboard`（分镜/分段）→ `shadiaoAsset`（资产清单）→ `shadiaoLibrary`（找素材/入库）→ `shadiaoCharacter`（角色包组装）→ `shadiaoEditor`（场景细节编辑）→ `shadiaoVoice`（配音）→ `shadiaoRender`（渲染）→ `shadiaoQc`（质检）；AI 段走 `shadiaoVideo` 独立节点穿插拼接。

每段的路线判断结果写回分镜节点；资产清单逐项标注命中/近似/缺失。流水线细节、CLI 对应命令与停靠条件见 [节点流水线](references/nodePipeline.md)。

## CLI

底层命令面：`~/workspace/shadiao-animation/cli/shadiao`（`--format json` 机器可读；退出码 0 成功 / 2 校验问题 / 10 需确认 / 20 未完成或 QC 未全过）。常用：`briefing` 看库规模与规则、`library search/list/ingest`、`asset plan` 查资产缺口、`project validate` 校验、`render` 出帧/出片、`voice` 配音、`qc` 质检、`make` 一键剧情工作流。节点与 CLI 一一对应，项目 JSON 是事实源；不绕过节点/CLI 直接改画布 JSON。

## 交付纪律

- 先小样后全量：新角色/新路线先出单段小样自查，再全量生产，不等确认停靠。
- 自测自修后再交付：每段渲染后自查着地、同源、透明底、口型/时序，修好再给用户；如实披露剩余缺陷，不拿自评分冒充用户批准。
- 花钱/耗积分的生成（AI 段）先报对象、数量与费用上限，等用户明确批准；未批准不生成。
- 只报告工具实际完成的操作；没找到的素材、没验证的段落如实说，不编造素材路径与完成状态。

## 决策停靠规则（agent 自行决定，不问人）

- **资产缺口自动处理**：查库无命中时依次执行——①近似绑定：按语义近义词查库（如废墟→古代场景合集破败景、饿狼→兽类角色包、小女孩→女历史人物小身高角色），命中即绑定并标注 `degraded`（桥 `/find` 已返回 `nearBinding` 与 `decision=auto-bind-near-and-continue`，直接采用）；②语雀清单登记：缺口写入 downloadList 供日后浏览器通道下载入库替换，不等下载；③无近似包时降级表达：旁白/字幕/特效/镜头回避传达该元素，标注 `degraded`。三步后一律继续制作，**禁止停靠问人、禁止只抛缺口就结束**。
- **AI 穿插默认同意**：路线判断判 AI 的段落直接建独立 AI 视频节点继续，不等用户确认；AI 生成不可用或需耗积分未批准时，该段自动降级为沙雕程式化表达（动作包+特效+镜头语言）并标注，不停靠、不删段。
- **禁止改剧情**：剧情原文与核心事件（人物、地点、冲突、结局）不得为迁就素材或路线改动；只能降级素材与表达方式。扩写台词不得改变核心事件走向。
- **仅两件事停靠**：耗积分/花钱的生成、商业变现发布。其余决策 agent 自行决定，交付时逐项标注降级与替代。
