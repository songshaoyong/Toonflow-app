<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">分镜脚本 .txt 校验（script validate）；同场景不碎片化，AI 视频段单独拆节点</div>
      <el-input v-model="scriptFile" placeholder="分镜脚本路径（shadiao-animation 内 .txt）" @keydown.stop />
      <div class="row">
        <el-button type="primary" :loading="busy" @click="validateScript">校验分镜</el-button>
        <el-button :loading="busy" @click="stageGuide">阶段说明</el-button>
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
    { id: "scriptFile", type: "target", dataType: "STRING", label: "分镜脚本路径" },
    { id: "result", type: "source", dataType: "STRING", label: "校验结果JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕分镜",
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

const scriptFile = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
const scriptText = ref("");
async function runStage(withFile: boolean) {
  busy.value = true; error.value = "";
  try {
    const file = withFile ? (scriptFile.value.trim() || incomingValue("scriptFile").trim()) : "";
    const json = await callBridge("/stage", { stage: "storyboard", file, text: scriptText.value || undefined });
    const data = json.result?.data ?? {};
    summary.value = data.executed ? `${data.executed} exit=${data.exit}` : data.desc;
    lines.value = [data.hint ?? "", `产物：${(data.artifacts ?? []).join(" / ")}`].filter(Boolean);
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}
const validateScript = () => runStage(true);
const stageGuide = () => runStage(false);

function toolResult() {
  if (error.value) throw new Error(error.value);
  let result: unknown = outputs.value.result.value;
  try { result = JSON.parse(outputs.value.result.value); } catch { /* 保留原文 */ }
  return { summary: summary.value, lines: lines.value, result };
}

nodeTools.register({
  name: "setScriptFile",
  description: "设置分镜脚本路径（shadiao-animation 内 .txt，Seedance 式分镜）",
  parameters: z.strictObject({ file: z.string().min(1) }),
  execute(args) { scriptFile.value = args.file; return { file: scriptFile.value }; },
});
nodeTools.register({
  name: "validateScript",
  description: "校验分镜脚本（shadiao script validate）；传 text=<分镜全文> 桥代落盘校验（无需写 shadiao 目录），或传 file 路径",
  parameters: z.strictObject({ file: z.string().optional(), text: z.string().optional() }),
  async execute(args) {
    if (args.file) scriptFile.value = args.file;
    if (args.text) scriptText.value = args.text;
    await validateScript();
    return toolResult();
  },
});
nodeTools.register({
  name: "stageGuide",
  description: "返回分镜阶段说明与产物清单（不校验文件）",
  parameters: z.strictObject({}),
  async execute() { await stageGuide(); return toolResult(); },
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
