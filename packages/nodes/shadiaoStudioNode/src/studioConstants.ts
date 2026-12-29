/**
 * 短剧工作室 · 全局常量与文案
 *
 * 所有枚举、页签、阶段名集中放这里，页面组件只引用不硬编码，
 * 以后改文案/加页签/加阶段只动这个文件。
 */

/** 左侧图标栏页面（照即梦：剧本/资产库/分集视频/多轨剪辑器，外加画布视图） */
export const studioPages = [
  { key: "script", label: "剧本", icon: "📖" },
  { key: "assets", label: "资产库", icon: "🗂" },
  { key: "episodes", label: "分集视频", icon: "🎬" },
  { key: "editor", label: "多轨剪辑器", icon: "🎞" },
  { key: "canvas", label: "画布", icon: "🧩" },
] as const;
export type studioPageKey = (typeof studioPages)[number]["key"];

/** 资产库页签（照即梦顺序），kind 为空表示非资产类页签（文本/图片/视频/音频等） */
export const assetTabs = [
  { key: "character", label: "角色", kind: "character" },
  { key: "scene", label: "场景", kind: "scene" },
  { key: "prop", label: "道具", kind: "prop" },
  { key: "director3d", label: "3D导演台", kind: "" },
  { key: "text", label: "文本", kind: "" },
  { key: "image", label: "图片", kind: "" },
  { key: "video", label: "视频", kind: "" },
  { key: "audio", label: "音频", kind: "" },
  { key: "editor", label: "多轨剪辑器", kind: "" },
] as const;

/** 资产类型中文名 */
export const kindNames: Record<string, string> = { character: "角色", scene: "场景", prop: "道具" };

/** 资产设定图叫法：角色三视图 / 场景基准图 / 道具三视图 */
export const assetImageNames: Record<string, string> = {
  character: "人物三视图",
  scene: "场景基准图",
  prop: "道具三视图",
};

/** 剧本三阶段页签（照即梦：故事设定/分集大纲/剧本正文，剧本医生为咱们的附加项） */
export const scriptTabs = [
  { key: "setting", label: "故事设定" },
  { key: "outline", label: "分集大纲" },
  { key: "body", label: "剧本正文" },
  { key: "doctor", label: "剧本医生" },
] as const;

/** 八阶段门禁顺序与中文名，Agent 推进选项按这个顺序找下一个未确认阶段 */
export const stageOrder = ["project", "script", "assets", "storyboard", "sample", "video", "voice", "post"] as const;
export const stageNames: Record<string, string> = {
  project: "项目设置",
  script: "剧本",
  assets: "资产设定",
  storyboard: "分镜绑定",
  sample: "关键镜样片",
  video: "视频生成",
  voice: "配音",
  post: "后期导出",
};

/** 项目比例选项（即梦顶栏显示当前比例，如 9:16） */
export const ratioOptions = ["9:16", "16:9", "21:9", "1:1", "4:3", "3:4"];

/** 分镜景别 / 运镜选项 */
export const shotTypeOptions = ["全景", "中景", "近景", "特写"];
export const cameraOptions = ["固定", "推近", "拉远", "摇移", "跟随", "环绕", "升降"];

/** Agent 输入框占位文案（照即梦） */
export const agentInputPlaceholder = "输入想法、剧本或上传参考，支持 / 使用技能，@ 添加素材，和短剧 Agent 一起创作";
