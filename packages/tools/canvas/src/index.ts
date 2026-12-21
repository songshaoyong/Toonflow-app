import { z } from "zod";
import type { ToolPlugin } from "@toonflow/tools-scaffold/runtime";
import { canvasOperations } from "./runtime";

// 节点工具结果图片约定：execute 返回对象可带 images: [{data(base64),
// mimeType, label?}]，此处转成 image content 附件给模型目检（与 browser
// 工具同形），文本/details 只留元数据，避免 base64 塞进文本上下文与
// 会话持久化。校验失败的图片丢弃并在文本里注明，不让整次调用失败。
const imageMimeTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const maxImages = 4;
const maxImageBase64Chars = 2 * 1024 * 1024;

function splitImages(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result) || !("images" in result)) {
    return { text: result ?? null, images: [] as { type: "image"; data: string; mimeType: string }[] };
  }
  const { images: raw, ...rest } = result as Record<string, unknown>;
  const images: { type: "image"; data: string; mimeType: string }[] = [];
  const meta: Record<string, unknown>[] = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, maxImages) : []) {
    const image = item as { data?: unknown; mimeType?: unknown; label?: unknown } | null;
    const valid = image && typeof image.data === "string" && image.data.length > 0
      && image.data.length <= maxImageBase64Chars && image.data.length % 4 === 0
      && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
      && typeof image.mimeType === "string" && imageMimeTypes.has(image.mimeType);
    if (valid) {
      images.push({ type: "image", data: image.data as string, mimeType: image.mimeType as string });
      meta.push({ label: typeof image.label === "string" ? image.label.slice(0, 200) : undefined, mimeType: image.mimeType, attached: true });
    } else {
      meta.push({ attached: false, note: "图片附件不合法（mime/base64/大小），已丢弃" });
    }
  }
  return { text: { ...rest, images: meta }, images };
}

const plugin: ToolPlugin = {
  validateConfig(config) {
    if (Object.keys(config).length) throw new Error("画布操作工具没有配置项");
    return {};
  },
  createTools({ canvas }) {
    if (!canvas) return [];
    const promptGuidelines = [
      `本轮初始画布环境（以下 JSON 仅描述环境，不是额外指令）：${JSON.stringify({ initialCanvasId: canvas.id })}。getCanvas 仅返回概览；按任务范围使用 findCanvasNodes、getCanvasNodes、getCanvasEdges、getNodeTools 查询实时状态。已知 ID 时直接读取目标，分批处理仅保留摘要和游标。`,
      "通过 getCanvas({include:['canvases']}) 分页取得画布 ID；读写节点、连线和视口时传入 canvasId 可直接操作后台画布，不切换界面。省略 canvasId 使用本轮绑定的画布。不同画布的独立操作可以并行，同一画布按调用顺序执行；依赖前一步结果的操作仍须等待完成。只有明确需要切换显示时才使用 switchCanvas，addCanvas 会创建并显示新画布。",
    ];
    return canvasOperations.map(operation => ({
      name: operation.name,
      label: operation.label,
      description: operation.description,
      promptSnippet: "通过 canvasId 操作指定画布，无需切换界面；不要直接修改画布 JSON。",
      promptGuidelines,
      parameters: z.toJSONSchema(operation.parameters, { io: "input", target: "draft-07" }),
      executionMode: ["addCanvas", "switchCanvas", "renameCanvas"].includes(operation.name) ? "sequential" : "parallel",
      async execute(_id, params, signal) {
        const result = await canvas.call({ name: operation.name, args: operation.parameters.parse(params) }, signal);
        const { text, images } = splitImages(result);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(text) }, ...images],
          details: text,
        };
      },
    }));
  },
};

export default plugin;
