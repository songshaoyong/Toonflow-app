<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="row">
        <el-input v-model="keyword" placeholder="查素材库：皇帝 / 大殿正面 / 草帽" @keydown.stop />
        <el-button :loading="loading" @click="search">查库</el-button>
      </div>
      <div v-if="summary" class="summary">{{ summary }}</div>
      <div v-for="hit in hits" :key="hit.id" class="hit">{{ hit.name }} · {{ hit.category }} · {{ (hit.tags || []).slice(0, 3).join("/") }}</div>
      <div v-if="error" class="error">{{ error }}</div>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { ref } from "vue";
import { ElButton, ElInput } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "query", type: "target", dataType: "STRING", label: "查询词" },
    { id: "result", type: "source", dataType: "STRING", label: "查库结果JSON" },
  ] satisfies NodeHandle[],
});
const { nodeProps, outputs } = useNode({
  label: "沙雕素材查库",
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
const keyword = ref("皇帝");
const hits = ref<any[]>([]);
const summary = ref("");
const error = ref("");
const loading = ref(false);
async function search() {
  loading.value = true; error.value = "";
  try {
    const res = await fetch(`${bridgeBase}/search?q=${encodeURIComponent(keyword.value)}`);
    const json = await res.json();
    const data = json.result?.data ?? {};
    hits.value = (data.packs ?? []).slice(0, 8);
    summary.value = `命中 ${data.total ?? 0} 包（248 包素材库）`;
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动：${e?.message ?? e}`; }
  loading.value = false;
}

function toolResult() {
  if (error.value) throw new Error(error.value);
  let result: unknown = outputs.value.result.value;
  try { result = JSON.parse(outputs.value.result.value); } catch { /* 保留原文 */ }
  return { summary: summary.value, hits: hits.value, result };
}
nodeTools.register({
  name: "searchLibrary",
  description: "按关键词查自有素材库（经桥 /search），返回命中包清单",
  parameters: z.strictObject({ keyword: z.string().min(1) }),
  async execute(args) {
    keyword.value = args.keyword;
    await search();
    return toolResult();
  },
});

</script>
<style scoped>
.panel { padding: 8px; min-width: 280px; }
.row { display: flex; gap: 6px; }
.summary { margin-top: 8px; font-weight: 600; }
.hit { margin-top: 4px; font-size: 12px; opacity: 0.85; }
.error { margin-top: 8px; color: #e5484d; font-size: 12px; }
</style>
