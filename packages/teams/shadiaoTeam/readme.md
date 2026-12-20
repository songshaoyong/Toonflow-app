# 沙雕动画团队

本地团队：director 统筹，routeJudge 逐段判断 AI 视频路线还是沙雕路线，assetFinder 以找素材替代生图，reviewer 审阅。基本路线与 Toonflow 原有 agent 流程一致，只做两处替换——生图改找素材、先判路线；素材解决不了的段落才独立走 AI 视频节点。

素材来源：自有素材库 `~/workspace/shadiao-animation/library/`（248 包）优先，缺失到语雀《AN动画素材网》站内搜索下载并经 `shadiao library ingest` 入库。硬规则：真素材不手绘、同源一套、透明表情、人物着地、不用 AI 除非解决不了。完整规则见全局技能 `packages/skills/shadiao/`（含路线判断、找素材、节点流水线三份 references）；团队内 `skills/shadiao` 是私有精简版，`knowledge/continuity.md` 是私有连续性知识。私有表示不会注册到其他团队的资源目录，不表示内容对本机用户保密。

team.json 声明成员、委派关系和资源访问范围；成员只使用已授予的读取能力（read/ls），本团队包不执行消耗算力的媒体生成、不自动写入工作区。模型由宿主提供，默认 DeepSeek 经 CodeBuddy CLI 适配器接入（适配器不在本包内）；团队包不包含密钥，不监听端口。

运行 `bun run build` 生成 build/agents/shadiaoTeam 目录和 shadiaoTeam.agent.zip。开发环境中首次构建可安装到 data/agents/shadiaoTeam；该目录已存在时默认保留其中所有改动。确认要用源码完整替换开发安装副本时，使用 `NODE_ENV=dev bun run build --sync`；该命令会删除安装副本中不再属于源码的文件。

对外 A2A 访问由宿主提供地址、认证、模型与工作区。
