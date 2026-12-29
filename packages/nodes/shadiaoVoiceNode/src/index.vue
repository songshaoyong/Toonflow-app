<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">逐句配音（班底声线+哈希缓存+口型）；勾选确认才真执行，未勾选只看阶段说明</div>
      <el-input v-model="linesFile" placeholder="台词表 JSON 路径（shadiao-animation 内）" @keydown.stop />
      <div class="row">
        <el-select v-model="cast" style="width: 120px">
          <el-option label="大明班底" value="daming" />
          <el-option label="修仙班底" value="xiuxian" />
        </el-select>
        <el-checkbox v-model="confirmed">确认真配音</el-checkbox>
      </div>
      <div class="row">
        <el-button type="primary" :loading="busy" @click="runVoice">{{ confirmed ? "开始配音" : "查看说明" }}</el-button>
      </div>
      <div v-if="summary" class="summary">{{ summary }}</div>
      <div v-for="line in lines" :key="line" class="line">{{ line }}</div>
      <div v-if="error" class="error">{{ error }}</div>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { ref } from "vue";
import { ElButton, ElCheckbox, ElInput, ElOption, ElSelect } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "linesFile", type: "target", dataType: "STRING", label: "台词表JSON路径" },
    { id: "result", type: "source", dataType: "STRING", label: "配音结果JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕配音",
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

const linesFile = ref("");
const cast = ref("daming");
const confirmed = ref(false);
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
async function runVoice() {
  busy.value = true; error.value = "";
  try {
    const file = linesFile.value.trim() || incomingValue("linesFile").trim();
    const json = await callBridge("/stage", { stage: "voice", file, cast: cast.value, confirm: confirmed.value ? 1 : 0 });
    const data = json.result?.data ?? {};
    summary.value = data.executed ? `voice exit=${data.exit}` : data.desc;
    lines.value = [data.hint ?? "", `产物：${(data.artifacts ?? []).join(" / ")}`].filter(Boolean);
    outputs.value.result.value = JSON.stringify(data);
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
  name: "voiceGuide",
  description: "配音阶段说明（不真配音）：传台词表 JSON 路径 file 与班底 cast",
  parameters: z.strictObject({ file: z.string().optional(), cast: z.enum(["daming", "xiuxian"]).optional() }),
  async execute(args) {
    if (args.file !== undefined) linesFile.value = args.file;
    if (args.cast) cast.value = args.cast;
    confirmed.value = false;
    await runVoice();
    return toolResult();
  },
});
nodeTools.register({
  name: "runVoice",
  description: "真配音：逐句配音+口型轨。confirm 必须为 true 才执行；file 为台词表 JSON 路径",
  parameters: z.strictObject({ file: z.string().min(1), cast: z.enum(["daming", "xiuxian"]).optional(), confirm: z.literal(true) }),
  async execute(args) {
    linesFile.value = args.file;
    if (args.cast) cast.value = args.cast;
    confirmed.value = true;
    await runVoice();
    return toolResult();
  },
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
