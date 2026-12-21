<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <videoPlayer :key="videoUrl" :src="videoUrl" :label="videoTitle" readOnly />
      <div class="meta">{{ videoMeta }}</div>
      <div class="row">
        <el-button type="primary" @click="openEditor">点开编辑（场景编辑器）</el-button>
        <el-button :loading="busy" @click="runQc">QC 检查</el-button>
      </div>
      <div v-if="summary" class="summary">{{ summary }}</div>
      <div v-if="error" class="error">{{ error }}</div>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { computed, ref } from "vue";
import { ElButton } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";
import videoPlayer from "@toonflow/node-video/videoPlayer";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "project", type: "target", dataType: "STRING", label: "project.json路径" },
    { id: "video", type: "source", dataType: "STRING", label: "成片路径" },
  ] satisfies NodeHandle[],
});
const { node, nodeProps, outputs } = useNode({
  label: "沙雕视频生成",
  outputs: { video: { dataType: "STRING", value: "daming-replica/v5.1/我在大明的那些年8-复刻v5.1.mp4" } },
});
// 成片回写存 node.data（随画布 JSON 持久化，同 videoGenerationNode 的 data 写法）；
// 未回写时保持旧默认：桥 /video 的大明 v5.1。produce 出新片后 agent 调 setVideo 指向新片。
const data = computed(() => node.data as { videoPath?: string; videoUrl?: string; videoTitle?: string; videoMeta?: string });
// 桥地址：默认同源推导（画布在哪个主机打开，桥就在同主机 3210，跨设备可用）；
// 覆盖：window.__SHADIAO_BRIDGE_BASE__ 或 localStorage["shadiao.bridgeBase"]（如桥走反代/异端口）。
const bridgeBase = (() => {
  const override = (window as any).__SHADIAO_BRIDGE_BASE__ || localStorage.getItem("shadiao.bridgeBase");
  if (override) return String(override).replace(/\/$/, "");
  const { protocol, hostname } = window.location;
  return `${protocol}//${hostname || "127.0.0.1"}:3210`;
})();
const videoUrl = computed(() => data.value.videoUrl
  || (data.value.videoPath ? `${bridgeBase}/video?file=${encodeURIComponent(data.value.videoPath)}` : `${bridgeBase}/video`));
const videoTitle = computed(() => data.value.videoTitle || "大明8 复刻 v5.1");
const videoMeta = computed(() => data.value.videoMeta
  || (data.value.videoPath || data.value.videoUrl ? (data.value.videoPath ?? data.value.videoUrl) : "我在大明的那些年8 · 13 镜头 · 45.5s · 1280x720"));
const busy = ref(false);
const summary = ref("");
const error = ref("");
const qcResult = ref<unknown>(null);
function openEditor() {
  const url = (window as any).__shadiaoEditorUrl as string | undefined;
  if (url) window.open(url, "_blank");
  else error.value = "编辑器地址未配置（window.__shadiaoEditorUrl），精修在现有编辑器 Space 进行，项目 JSON 为事实源";
}
async function runQc() {
  busy.value = true; error.value = "";
  try {
    const file = data.value.videoPath ? `?file=${encodeURIComponent(data.value.videoPath)}` : "";
    const res = await fetch(`${bridgeBase}/qc${file}`);
    const json = await res.json();
    const qcData = json.result?.data ?? {};
    summary.value = `QC exit=${json.exit} · ${qcData.duration ?? "?"}s · ${qcData.loudness?.integrated_lufs ?? "?"} LUFS · 检查 ${(qcData.checks ?? []).filter((c: any) => c.ok).length}/${(qcData.checks ?? []).length} 过`;
    qcResult.value = qcData;
  } catch (e: any) { error.value = `桥服务未启动：${e?.message ?? e}`; }
  busy.value = false;
}
// setVideo 回写：videoPath 先经桥只读校验（须在 shadiao-animation 内、.mp4、文件存在），
// 校验不过不写，避免预览指向不存在/越界路径；url 为直链时跳过桥校验、清掉旧 videoPath。
async function setVideo(args: { videoPath?: string; url?: string; title?: string; meta?: string }) {
  error.value = "";
  let checked: { path: string; sizeBytes?: number } | undefined;
  if (args.videoPath) {
    let json: any;
    try {
      const res = await fetch(`${bridgeBase}/video/check?file=${encodeURIComponent(args.videoPath)}`);
      json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json?.error ?? `桥返回 ${res.status}`);
    } catch (e: any) {
      error.value = `setVideo 校验失败，未回写：${e?.message ?? e}（videoPath 须为 shadiao-animation 内的 .mp4 绝对或相对路径，produce 成功后传 produceStatus 的 finalMp4.path）`;
      throw new Error(error.value);
    }
    checked = json;
  }
  if (checked) {
    data.value.videoPath = checked.path;
    delete data.value.videoUrl;
    outputs.value.video.value = checked.path;
  } else if (args.url) {
    data.value.videoUrl = args.url;
    delete data.value.videoPath;
    outputs.value.video.value = args.url;
  }
  if (args.title !== undefined) data.value.videoTitle = args.title;
  else if (checked) data.value.videoTitle = checked.path.split("/").pop() ?? checked.path;
  if (args.meta !== undefined) data.value.videoMeta = args.meta;
  else if (checked) data.value.videoMeta = checked.path;
  summary.value = `成片已回写：${videoTitle.value}`;
  return { video: outputs.value.video.value, videoPath: data.value.videoPath ?? "", url: videoUrl.value,
    title: videoTitle.value, meta: videoMeta.value, sizeBytes: checked?.sizeBytes };
}

nodeTools.register({
  name: "getVideo",
  description: "读取此视频节点当前成片：video=成片路径输出，url=预览地址，title/meta=节点显示标题与说明",
  parameters: z.strictObject({}),
  execute() {
    return { video: outputs.value.video.value, videoPath: data.value.videoPath ?? "",
      url: videoUrl.value, title: videoTitle.value, meta: videoMeta.value };
  },
});
nodeTools.register({
  name: "setVideo",
  description: "把新成片回写到此视频节点，预览与成片路径输出随之指向新片（随画布保存）。produce 成功（produceStatus terminal=true 且 succeeded）后必须调用：videoPath 传终态 result/progress 的 finalMp4.path（shadiao-animation 内的 .mp4，桥只读校验存在性，校验不过不回写并报错）；title 传集名/标题，meta 传一行说明（如时长/镜头数/QC 摘要）。也可用 url 传 http(s) 直链替代 videoPath（二选一，videoPath 优先）。不调用则节点仍显示旧片",
  parameters: z.strictObject({
    videoPath: z.string().min(1).optional(),
    url: z.string().url().optional(),
    title: z.string().optional(),
    meta: z.string().optional(),
  }).refine((args) => Boolean(args.videoPath || args.url), "videoPath 与 url 至少传一个"),
  execute(args) { return setVideo(args); },
});
nodeTools.register({
  name: "runQc",
  description: "对当前成片（setVideo 回写的新片，未回写则大明 v5.1）跑 QC 检查（时长/响度/检查项）",
  parameters: z.strictObject({}),
  async execute() {
    await runQc();
    if (error.value) throw new Error(error.value);
    return { summary: summary.value, result: qcResult.value };
  },
});

</script>
<style scoped>
.panel { padding: 8px; width: 420px; --nodeMediaHeight: 236px; }
.meta { margin-top: 8px; font-size: 12px; opacity: 0.85; word-break: break-all; }
.row { display: flex; gap: 6px; margin-top: 8px; }
.summary { margin-top: 8px; font-weight: 600; }
.error { margin-top: 8px; color: #e5484d; font-size: 12px; }
</style>
