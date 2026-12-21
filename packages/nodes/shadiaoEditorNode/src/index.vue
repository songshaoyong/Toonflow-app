<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">结构化场景细节编辑在场景编辑器进行，project.json 为事实源；AI 视频段只在片段级保留/替换</div>
      <el-input v-model="projectFile" placeholder="project.json 路径（shadiao-animation 内）" @keydown.stop />
      <el-input v-model="editorNode" placeholder="编辑器节点 id（?node=，可选）" @keydown.stop />
      <div class="row">
        <el-button type="primary" :loading="busy" @click="() => openEditor()">打开场景编辑器</el-button>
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
import { nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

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

const projectFile = ref("");
const editorNode = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
// 预览图 base64 只进工具结果 images（canvas 工具转 image content 供模型
// 目检），绝不写进 outputs/画布 JSON，避免 MB 级数据落盘。
const previewImages = ref<{ label?: string; mimeType: string; data: string }[]>([]);
function currentFile() { return projectFile.value.trim() || incomingValue("projectFile").trim(); }
async function openEditor(shouldOpen = true) {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/stage", { stage: "editor", file: currentFile(), node: editorNode.value.trim() });
    const data = json.result?.data ?? {};
    const url = (window as any).__shadiaoEditorUrl || data.editorUrl;
    summary.value = data.desc;
    lines.value = [url ? `跳转链接：${url}` : "", data.hint ?? ""].filter(Boolean);
    outputs.value.result.value = JSON.stringify(data);
    if (url && shouldOpen) window.open(url, "_blank");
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

function toolResult() {
  if (error.value) throw new Error(error.value);
  let result: unknown = outputs.value.result.value;
  try { result = JSON.parse(outputs.value.result.value); } catch { /* 保留原文 */ }
  // images 约定：canvas 工具把 images 转成 image content 附件给模型，
  // 文本结果里只留元数据（见 packages/tools/canvas）。
  return previewImages.value.length
    ? { summary: summary.value, lines: lines.value, result, images: previewImages.value }
    : { summary: summary.value, lines: lines.value, result };
}

nodeTools.register({
  name: "editorLink",
  description: "生成场景编辑器跳转链接（不自动打开窗口），可传 project.json 路径 file 与编辑器节点 id node",
  parameters: z.strictObject({ file: z.string().optional(), node: z.string().optional() }),
  async execute(args) {
    if (args.file !== undefined) projectFile.value = args.file;
    if (args.node !== undefined) editorNode.value = args.node;
    await openEditor(false);
    return toolResult();
  },
});
nodeTools.register({
  name: "validateProject",
  description: "校验结构化场景细节项目 project.json（shadiao project validate）；可传 file",
  parameters: z.strictObject({ file: z.string().optional() }),
  async execute(args) {
    if (args.file !== undefined) projectFile.value = args.file;
    await validateProject();
    return toolResult();
  },
});


async function editCall(path: string, body: Record<string, unknown>) {
  busy.value = true; error.value = ""; previewImages.value = [];
  try {
    const json = await callBridge(path, body);
    const data = json.result?.data ?? json.result ?? {};
    if (Array.isArray(data.previewImages)) {
      previewImages.value = data.previewImages
        .filter((im: any) => typeof im?.data === "string" && typeof im?.mimeType === "string")
        .map((im: any) => ({ label: im.label, mimeType: im.mimeType, data: im.data }));
      data.previewImages = data.previewImages.map((im: any) => ({ label: im.label, mimeType: im.mimeType, path: im.path, bytes: im.bytes, attached: true }));
    }
    summary.value = data.ok === false || json.exit
      ? `编辑接口返回 exit=${json.exit}（看 result.errors 按 allowed 修正整批重提）`
      : `编辑接口成功 rev=${data.rev ?? ""} ${(data.applied ?? []).join("；")}`;
    lines.value = [data.hint ?? "",
      ...(data.preview ?? []).map((f: any) => `预览帧 ${f.shot} ${f.path}`),
      previewImages.value.length ? `预览拼图已附图片附件（${previewImages.value.length} 张）供目检` : (data.previewImageNote ?? ""),
      ...(data.diagnostics ?? []).map((d: any) => `诊断 ${d.shot} ${d.code}`)].filter(Boolean);
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `编辑接口失败：${e?.message ?? e}`; }
  busy.value = false;
}

nodeTools.register({
  name: "inspectProject",
  description: "查看 detail 工程紧凑摘要：镜头/图层/演员/字幕/相机 + 角色能力枚举（合法 pose/expression，静态角色不能换表情）+ 当前 rev。editProject 前先 inspect 拿 rev 与枚举，不要猜字段、不要读整份 project.json。file 为 shadiao-animation 内 project.json 路径（produce prepare 终态 result.data.files.project）",
  parameters: z.strictObject({ file: z.string().optional() }),
  async execute(args) {
    if (args.file !== undefined) projectFile.value = args.file;
    await editCall("/edit/inspect", { file: currentFile() });
    return toolResult();
  },
});
nodeTools.register({
  name: "editProject",
  description: "用语义 ops 批量编辑 detail 工程（与 GUI 编辑器同一 project.json，人工可打开联调；不要操作 GUI、不要手写整份 JSON）。一次提交全片修改：ops 数组元素 {op,shot,...}，op ∈ performance{actor,beats:[{at相对秒,pose,expression}]} / transform{actor|cx,groundY,height,dx,dy,flip,z,visible} / keyframes{actor,prop,points:[{at,value,ease}]} / element{action:addLayer|removeLayer,layer|layerId} / scene{background:{src},camera:{scale0,scale1,panx0,panx1}} / subtitle{text} / shot{action:duplicate|remove|retime,duration} / setFields{layer,fields}。baseRev 传 inspect 的 rev（版本冲突会拒绝覆盖，重新 inspect 再提）。整批原子：任一 op 非法零写入且错误带 allowed 合法值，修正后整批重提。成功返回新 rev、applied、diagnostics 数值诊断（出框/着地/重叠/遮挡）、layout 包围盒、preview 同源预览帧路径，且预览拼图以图片附件随结果返回——必须目检图片（着地/表情/构图/字幕/遮挡）再决定是否纠正；若结果无图片附件禁止声称目检，以 diagnostics/layout 为准。同一镜头自纠最多两轮",
  parameters: z.strictObject({ file: z.string().optional(), baseRev: z.number().optional(), ops: z.array(z.record(z.string(), z.unknown())).min(1) }),
  async execute(args) {
    if (args.file !== undefined) projectFile.value = args.file;
    await editCall("/edit/apply", { file: currentFile(), ops: args.ops, baseRev: args.baseRev });
    return toolResult();
  },
});
nodeTools.register({
  name: "renderProject",
  description: "从已编辑工程正式渲染出片（finalize，异步 job 立即返回 jobId）：detail render 读当前 project.json 直出 out/final.mp4，不重跑 make 骨架、编辑不被冲掉。随后轮询 story 节点 produceStatus（传 jobId）直到 terminal，成功后 qc 节点 runQc + video 节点 setVideo 回写。file 为 project.json 路径",
  parameters: z.strictObject({ file: z.string().optional(), idempotencyKey: z.string().optional(), force: z.boolean().optional() }),
  async execute(args) {
    if (args.file !== undefined) projectFile.value = args.file;
    await editCall("/renderProject", { file: currentFile(), idempotencyKey: args.idempotencyKey, force: args.force ? 1 : undefined });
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
