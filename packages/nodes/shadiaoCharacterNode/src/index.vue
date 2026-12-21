<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">班底/角色包：一角色一套同源素材（表情/动作/道具/声线固定），场景只引用</div>
      <div class="row">
        <el-select v-model="cast" style="width: 140px">
          <el-option label="全部班底" value="" />
          <el-option label="大明班底" value="daming" />
          <el-option label="修仙班底" value="xiuxian" />
          <el-option label="虾仁班底" value="xiaren" />
        </el-select>
        <el-button type="primary" :loading="busy" @click="loadCast">查班底</el-button>
      </div>
      <div v-if="summary" class="summary">{{ summary }}</div>
      <div v-for="line in lines" :key="line" class="line">{{ line }}</div>
      <div v-if="error" class="error">{{ error }}</div>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { ref } from "vue";
import { ElButton, ElOption, ElSelect } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "castId", type: "target", dataType: "STRING", label: "班底id" },
    { id: "result", type: "source", dataType: "STRING", label: "班底JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕角色包",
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

const cast = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
async function loadCast() {
  busy.value = true; error.value = "";
  try {
    const castId = cast.value || incomingValue("castId").trim();
    const json = await callBridge("/stage", { stage: "character", cast: castId });
    const data = json.result?.data ?? {};
    const inner = data.result?.data ?? {};
    summary.value = `${data.executed} exit=${data.exit}`;
    const casts = inner.casts ?? [inner];
    // cast show 的 characters 是以角色名为键的对象、场景在 defaultScene；cast list 摘要才是数组，两形都认
    const nameList = (value: any) => Array.isArray(value) ? value : Object.keys(value ?? {});
    lines.value = casts.filter((item: any) => item?.id).map((item: any) =>
      `${item.name ?? item.id}：角色 ${nameList(item.characters ?? item.ensemble).join("/")} · 场景 ${nameList(item.scenes ?? (item.defaultScene ? [item.defaultScene] : [])).join("/")}`);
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
  name: "loadCast",
  description: "查班底/角色包（一角色一套同源素材）；cast 传 daming/xiuxian/xiaren 查单个，省略查全部",
  parameters: z.strictObject({ cast: z.enum(["", "daming", "xiuxian", "xiaren"]).optional() }),
  async execute(args) {
    if (args.cast !== undefined) cast.value = args.cast;
    await loadCast();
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
