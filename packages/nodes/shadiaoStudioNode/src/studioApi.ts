/**
 * 短剧工作室 · 桥 API 客户端
 *
 * 职责：只负责和沙雕桥（bridge.py，默认同主机 3210 端口）通信，
 * 不持有任何界面状态。所有页面/组件都通过 useStudio 调用这里，
 * 不要在组件里直接 fetch，方便以后换后端地址或加鉴权时只改一处。
 *
 * 接口约定（与 bridge.py 的 /board/* 对应）：
 * - 读：GET  /board/get?slug=xxx
 * - 写：POST /board/*，body 必须带 slug，返回 { result: { ok, data } }
 * - data 为完整 board 对象时，useStudio 会整体替换本地状态（服务端为准）。
 */

/** 资产：角色/场景/道具，形象图生成后 image 为桥内相对路径 */
export interface studioAsset {
  id: string;
  name: string;
  kind: "character" | "scene" | "prop";
  desc?: string;
  prompt?: string;
  voice?: string;
  image?: string;
  imageStatus?: string;
  confirmed?: boolean;
}

/** 镜头：分镜最小单位，assetRefs 为绑定的资产 id 列表（即梦的 @引用） */
export interface studioShot {
  id: string;
  line: string;
  dialogue?: string;
  shotType?: string;
  camera?: string;
  expression?: string;
  pose?: string;
  durationSec: number;
  route?: "ai" | "shadiao";
  keyShot?: boolean;
  stale?: boolean;
  assetRefs?: string[];
  aiPrompt?: string;
  aiStatus?: string;
  aiVideo?: string;
  sample?: boolean;
  voiceStatus?: string;
}

/** 段：一段剧情拆出的镜头组，route 决定整段走 AI 还是沙雕 */
export interface studioSegment {
  id: string;
  title: string;
  route?: string;
  stale?: boolean;
  shots: studioShot[];
}

/** 阶段门禁状态：pending 待确认 / confirmed 已确认 / stale 上游改动待重跑 */
export interface studioStage {
  status: "pending" | "confirmed" | "stale" | string;
}

/** 项目全量数据（服务端 board 对象），前端只做展示与编辑回传 */
export interface studioBoard {
  rev: number;
  settings: { style: string; ratio: string; language: string; episodes: number; mode: string };
  script: { setting: string; outline: string; body: string; doctor: string; source?: string };
  assets: studioAsset[];
  segments: studioSegment[];
  stages: Record<string, studioStage>;
  bgm?: string;
  export?: { movie?: string };
}

/** 桥地址推导：优先页面注入/本地存储覆盖，否则按画布同主机 + 3210 端口 */
export function resolveBridgeBase(): string {
  const override = (window as any).__SHADIAO_BRIDGE_BASE__ || localStorage.getItem("shadiao.bridgeBase");
  if (override) return String(override).replace(/\/$/, "");
  const { protocol, hostname } = window.location;
  return `${protocol}//${hostname || "127.0.0.1"}:3210`;
}

/** 创建 API 客户端。slug 是项目标识，同一画布多项目时改这里传入即可 */
export function createStudioApi(slug: string) {
  const bridgeBase = resolveBridgeBase();

  /** 统一请求入口：有 body 走 POST JSON，无 body 走 GET */
  async function request(path: string, body?: Record<string, unknown>): Promise<any> {
    const res = await fetch(`${bridgeBase}${path}`, body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, ...body }) }
      : undefined);
    return res.json();
  }

  return {
    bridgeBase,
    slug,
    /** 拉取项目全量数据 */
    getBoard: () => request(`/board/get?slug=${slug}`),
    /** 只发剧情：Agent 生成项目/剧本/资产/分镜 */
    fromStory: (text: string, name: string) => request("/board/fromStory", { text, name }),
    /** 保存项目设置（风格/比例/语言/集数/模式） */
    saveSettings: (settings: studioBoard["settings"]) => request("/board/settings", { ...settings }),
    /** 保存剧本四字段，或 generate=true 让 Agent 重写 */
    saveScript: (script: Record<string, string>) => request("/board/script", script),
    generateScript: () => request("/board/script", { generate: true }),
    /** 从剧本提取资产并自动绑定分镜 */
    extractAssets: () => request("/board/assets/extract", {}),
    addAsset: (name: string, kind: string) => request("/board/asset/add", { name, kind }),
    saveAsset: (asset: studioAsset) =>
      request("/board/asset", { assetId: asset.id, desc: asset.desc, prompt: asset.prompt, voice: asset.voice }),
    /** 生成资产设定图（人物三视图/场景基准/道具三视图），积分上限由网关控制 */
    generateAssetImage: (assetId: string) => request("/board/asset/generate", { assetId }),
    confirmAsset: (assetId: string) => request("/board/asset/confirm", { assetId, confirmed: true }),
    /** 保存单镜编辑（服务端会把下游阶段标 stale） */
    saveShot: (segmentId: string, shot: studioShot) =>
      request("/board/shot", {
        segmentId,
        shotId: shot.id,
        fields: {
          line: shot.line, dialogue: shot.dialogue, shotType: shot.shotType, camera: shot.camera,
          expression: shot.expression, pose: shot.pose, durationSec: shot.durationSec,
          route: shot.route, keyShot: shot.keyShot, assetRefs: shot.assetRefs, aiPrompt: shot.aiPrompt,
        },
      }),
    deleteShot: (segmentId: string, shotId: string) => request("/board/shot/delete", { segmentId, shotId }),
    addShot: (segmentId: string) => request("/board/shot/add", { segmentId }),
    /** 单镜 AI 生成/重生成（异步 job，靠轮询 getBoard 看 aiStatus） */
    generateShotAi: (segmentId: string, shotId: string, prompt?: string) =>
      request("/board/shot/ai", { segmentId, shotId, prompt }),
    /** 关键镜样片先行 / 批量生成全部 AI 镜 */
    sampleKeyShots: () => request("/board/sample", {}),
    batchGenerate: () => request("/board/batch", {}),
    /** 逐镜配音（角色音色绑定在资产 voice 字段） */
    voiceAll: () => request("/board/voice", {}),
    /** 后期导出：拼接成片 + 字幕 + 制作包 */
    exportPost: () => request("/board/post/export", {}),
    /** 确认某个阶段门禁，未确认不能进下一阶段 */
    confirmStage: (stage: string) => request("/board/confirm", { stage }),
    /** 生成前预估耗时/成本 */
    estimateVideo: (seconds: number) => request(`/ai/estimate?kind=video&seconds=${seconds}`),
    /** 资产图片地址（桥静态文件） */
    assetImageUrl: (file: string) => `${bridgeBase}/assetfile?file=${encodeURIComponent(file)}`,
    /** 镜头视频地址（桥静态文件） */
    shotVideoUrl: (file: string) => `${bridgeBase}/video?file=${encodeURIComponent(file)}`,
  };
}

export type studioApi = ReturnType<typeof createStudioApi>;
