<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">结构化场景细节编辑在场景编辑器进行，project.json 为事实源；AI 视频段只在片段级保留/替换</div>
      <el-input v-model="projectFile" placeholder="project.json 路径（shadiao-animation 内）" @keydown.stop />
      <div class="row">
        <el-button type="primary" :loading="busy" @click="openEditor">打开场景编辑器</el-button>
        <el-button :loading="busy" @click="validateProject">校验细节项目</el-button>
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
import { nodeSkeleton, useNode, useNodeInputs, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "projectFile", type: "target", dataType: "STRING", label: "project.json路径" },
    { id: "result", type: "source", dataType: "STRING", label: "编辑器/校验JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕场景编辑",
  outputs: { result: { dataType: "STRING", value: "" } },
});
const bridgeBase = "http://127.0.0.1:3210";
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

const projectFile = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
function currentFile() { return projectFile.value.trim() || incomingValue("projectFile").trim(); }
async function openEditor() {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/stage", { stage: "editor", file: currentFile() });
    const data = json.result?.data ?? {};
    const url = (window as any).__shadiaoEditorUrl || data.editorUrl;
    summary.value = data.desc;
    lines.value = [data.hint ?? ""].filter(Boolean);
    outputs.value.result.value = JSON.stringify(data);
    if (url) window.open(url, "_blank");
    else error.value = "编辑器地址未配置（桥环境变量 SHADIAO_EDITOR_URL 或 window.__shadiaoEditorUrl）";
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}
async function validateProject() {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/stage", { stage: "editor", file: currentFile() });
    const data = json.result?.data ?? {};
    summary.value = data.executed ? `${data.executed} exit=${data.exit}` : "未传 project.json，只返回阶段说明";
    lines.value = [data.hint ?? "", `产物：${(data.artifacts ?? []).join(" / ")}`].filter(Boolean);
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}
</script>
<style scoped>
.panel { padding: 8px; min-width: 300px; }
.row { display: flex; gap: 6px; margin-top: 8px; }
.meta { font-size: 12px; opacity: 0.85; margin-bottom: 6px; }
.summary { margin-top: 8px; font-weight: 600; font-size: 12px; white-space: pre-wrap; }
.line { margin-top: 4px; font-size: 12px; opacity: 0.9; white-space: pre-wrap; }
.error { margin-top: 8px; color: #e5484d; font-size: 12px; white-space: pre-wrap; }
</style>
