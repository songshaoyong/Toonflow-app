<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">Godot 渲染 · daming-replica/v5.1/project.json</div>
      <div class="row">
        <el-button :loading="busy" @click="runBriefing">管线状态</el-button>
        <el-button :loading="busy" @click="runQc">成片 QC</el-button>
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

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "project", type: "target", dataType: "STRING", label: "project.json路径" },
    { id: "result", type: "source", dataType: "STRING", label: "渲染与QC JSON" },
  ] satisfies NodeHandle[],
});
const { nodeProps, outputs } = useNode({
  label: "沙雕渲染QC",
  outputs: { result: { dataType: "STRING", value: "" } },
});
// 桥地址：默认同源推导（画布在哪个主机打开，桥就在同主机 3210，跨设备可用）；
// 覆盖：window.__SHADIAO_BRIDGE_BASE__ 或 localStorage["shadiao.bridgeBase"]（如桥走反代/异端口）。
const bridgeBase = (() => {
  const override = (window as any).__SHADIAO_BRIDGE_BASE__ || localStorage.getItem("shadiao.bridgeBase");
  if (override) return String(override).replace(/\/$/, "");
  const { protocol, hostname } = window.location;
  return `${protocol}//${hostname || "127.0.0.1"}:3210`;
})();
const busy = ref(false);
const summary = ref("");
const error = ref("");
async function call(path: string, label: string) {
  busy.value = true; error.value = "";
  try {
    const res = await fetch(`${bridgeBase}${path}`);
    const json = await res.json();
    summary.value = `${label} exit=${json.exit}（shadiao CLI）`;
    outputs.value.result.value = JSON.stringify(json.result?.data ?? {});
  } catch (e: any) { error.value = `桥服务未启动：${e?.message ?? e}`; }
  busy.value = false;
}
const runBriefing = () => call("/briefing", "briefing");
const runQc = () => call("/qc", "qc");
</script>
<style scoped>
.panel { padding: 8px; min-width: 300px; }
.meta { font-size: 12px; opacity: 0.85; }
.row { display: flex; gap: 6px; margin-top: 8px; }
.summary { margin-top: 8px; font-weight: 600; }
.error { margin-top: 8px; color: #e5484d; font-size: 12px; }
</style>
