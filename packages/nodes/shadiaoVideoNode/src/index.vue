<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <videoPlayer :src="videoUrl" label="大明8 复刻 v5.1" readOnly />
      <div class="meta">我在大明的那些年8 · 13 镜头 · 45.5s · 1280x720</div>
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
import { ref } from "vue";
import { ElButton } from "element-plus";
import { nodeSkeleton, useNode, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";
import videoPlayer from "@toonflow/node-video/videoPlayer";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "project", type: "target", dataType: "STRING", label: "project.json路径" },
    { id: "video", type: "source", dataType: "STRING", label: "成片路径" },
  ] satisfies NodeHandle[],
});
const { nodeProps, outputs } = useNode({
  label: "沙雕视频生成",
  outputs: { video: { dataType: "STRING", value: "daming-replica/v5.1/我在大明的那些年8-复刻v5.1.mp4" } },
});
const videoUrl = "http://127.0.0.1:3210/video";
const busy = ref(false);
const summary = ref("");
const error = ref("");
function openEditor() {
  const url = (window as any).__shadiaoEditorUrl as string | undefined;
  if (url) window.open(url, "_blank");
  else error.value = "编辑器地址未配置（window.__shadiaoEditorUrl），精修在现有编辑器 Space 进行，项目 JSON 为事实源";
}
async function runQc() {
  busy.value = true; error.value = "";
  try {
    const res = await fetch("http://127.0.0.1:3210/qc");
    const json = await res.json();
    const data = json.result?.data ?? {};
    summary.value = `QC exit=${json.exit} · ${data.duration ?? "?"}s · ${data.loudness?.integrated_lufs ?? "?"} LUFS · 检查 ${(data.checks ?? []).filter((c: any) => c.ok).length}/${(data.checks ?? []).length} 过`;
    outputs.value.video.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动：${e?.message ?? e}`; }
  busy.value = false;
}
</script>
<style scoped>
.panel { padding: 8px; width: 420px; --nodeMediaHeight: 236px; }
.meta { margin-top: 8px; font-size: 12px; opacity: 0.85; }
.row { display: flex; gap: 6px; margin-top: 8px; }
.summary { margin-top: 8px; font-weight: 600; }
.error { margin-top: 8px; color: #e5484d; font-size: 12px; }
</style>
