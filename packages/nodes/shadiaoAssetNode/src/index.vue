<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">多关键词找素材替代生图：命中绑库内包，缺口列清单停靠确认，不擅自生图</div>
      <el-input v-model="queriesText" type="textarea" :rows="4" placeholder="每行或逗号分隔：皇帝，大殿正面，草帽" @keydown.stop />
      <div class="row">
        <el-select v-model="category" style="width: 120px">
          <el-option label="不限分类" value="" />
          <el-option v-for="item in categories" :key="item" :label="item" :value="item" />
        </el-select>
        <el-button type="primary" :loading="busy" @click="findAssets">找素材</el-button>
      </div>
      <div v-if="summary" class="summary">{{ summary }}</div>
      <div v-for="line in lines" :key="line" class="line">{{ line }}</div>
      <div v-if="error" class="error">{{ error }}</div>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { ref } from "vue";
import { ElButton, ElInput, ElOption, ElSelect } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "queries", type: "target", dataType: "STRING", label: "关键词清单" },
    { id: "result", type: "source", dataType: "STRING", label: "找素材结果JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕找素材",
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

const categories = ["人物", "场景", "表情", "动作", "特效", "道具", "角色包"];
const queriesText = ref("皇帝，大殿正面，草帽");
const category = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
async function findAssets() {
  busy.value = true; error.value = "";
  try {
    const text = queriesText.value.trim() || incomingValue("queries");
    const queries = text.split(/[,，、\n]+/).map((item) => item.trim()).filter(Boolean);
    const json = await callBridge("/find", { queries, category: category.value });
    const data = json.result?.data ?? {};
    summary.value = `命中 ${data.found ?? 0}/${data.queries ?? 0}，缺口 ${(data.missing ?? []).length} 个`;
    lines.value = (data.results ?? []).slice(0, 10).map((item: any) =>
      item.found ? `✓ ${item.query} → ${item.best?.name}（${item.best?.category}，共 ${item.total} 包）` : `✗ ${item.query}：${item.verdict}`);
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
  name: "findAssets",
  description: "多关键词找素材替代生图（经桥 /find 查自有素材库）：命中返回库内包，缺口返回 missing 与语雀下载清单 downloadList，停靠确认不擅自生图",
  parameters: z.strictObject({
    queries: z.array(z.string().min(1)).min(1),
    category: z.enum(["", "人物", "场景", "表情", "动作", "特效", "道具", "角色包"]).optional(),
  }),
  async execute(args) {
    queriesText.value = args.queries.join("，");
    if (args.category !== undefined) category.value = args.category;
    await findAssets();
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
