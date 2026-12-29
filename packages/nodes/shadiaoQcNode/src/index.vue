<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">成片质检：时长/响度/检查项；路径留空默认大明 v5.1 成片</div>
      <el-input v-model="videoFile" placeholder="成片 mp4 路径（shadiao-animation 内，可留空）" @keydown.stop />
      <div class="row">
        <el-button type="primary" :loading="busy" @click="runQc">跑 QC</el-button>
        <el-button :loading="busy" @click="runBriefing">管线状态</el-button>
      </div>
      <div v-if="summary" class="summary">{{ summary }}</div>
      <div v-for="line in lines" :key="line" class="line">{{ line }}</div>
      <div v-if="error" class="error">{{ error }}</div>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { ref } from "vue";
import { ElButton, ElInput } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "videoFile", type: "target", dataType: "STRING", label: "成片mp4路径" },
    { id: "result", type: "source", dataType: "STRING", label: "QC结果JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕质检",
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
const inputs = useNodeInputs();
function incomingValue(handleId: string) {
  const value = inputs.getTargetValues(id, handleId)[0]?.value;
  return typeof value === "string" ? value : "";
}
async function callBridge(path: string, body?: Record<string, unknown>) {
  const res = await fetch(`${bridgeBase}${path}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : undefined);
  const json = await res.json();
  if (!res.ok) throw new Error(json?.result?.data?.error ?? json?.error ?? `桥返回 ${res.status}`);
  return json;
}

const videoFile = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
async function runQc() {
  busy.value = true; error.value = "";
  try {
    const file = videoFile.value.trim() || incomingValue("videoFile").trim();
    const json = await callBridge("/qc", { file });
    const data = json.result?.data ?? {};
    const checks = data.checks ?? [];
    summary.value = `QC exit=${json.exit} · ${data.duration ?? "?"}s · ${data.loudness?.integrated_lufs ?? "?"} LUFS · 检查 ${checks.filter((item: any) => item.ok).length}/${checks.length} 过`;
    lines.value = checks.filter((item: any) => !item.ok).slice(0, 6).map((item: any) => `✗ ${item.name ?? item.id ?? "检查项"}：${item.detail ?? item.message ?? ""}`);
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}
async function runBriefing() {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/briefing");
    summary.value = `briefing exit=${json.exit}（详情见输出 JSON）`;
    lines.value = [];
    outputs.value.result.value = JSON.stringify(json.result?.data ?? {});
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}

function toolResult() {
  if (error.value) throw new Error(error.value);
  let result: unknown = outputs.value.result.value;
  try { result = JSON.parse(outputs.value.result.value); } catch { /* 保留原文 */ }
  return { summary: summary.value, lines: lines.value, result };
}

nodeTools.register({
  name: "runQc",
  description: "成片质检（shadiao qc）：传成片 mp4 路径 file，省略用默认成片；返回时长/响度/检查项",
  parameters: z.strictObject({ file: z.string().optional() }),
  async execute(args) {
    if (args.file !== undefined) videoFile.value = args.file;
    await runQc();
    return toolResult();
  },
});
nodeTools.register({
  name: "pipelineStatus",
  description: "查管线状态（shadiao briefing）",
  parameters: z.strictObject({}),
  async execute() { await runBriefing(); return toolResult(); },
});

</script>
<style scoped>
.panel { padding: 8px; min-width: 300px; }
.row { display: flex; gap: 6px; margin-top: 8px; }
.meta { font-size: 12px; opacity: 0.85; margin-bottom: 6px; }
.summary { margin-top: 8px; font-weight: 600; font-size: 12px; white-space: pre-wrap; }
.line { margin-top: 4px; font-size: 12px; opacity: 0.9; white-space: pre-wrap; }
.error { margin-top: 8px; color: #e5484d; font-size: 12px; white-space: pre-wrap; }
</style>
