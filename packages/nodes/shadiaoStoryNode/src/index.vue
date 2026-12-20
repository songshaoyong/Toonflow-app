<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="nodrag nopan panel">
      <div class="meta">给剧情 → 路线判断（沙雕 vs AI视频）→ make --dry-run 出拆分计划，不渲染不花钱</div>
      <el-input v-model="storyText" type="textarea" :rows="5" placeholder="粘贴剧情文本，或连线输入剧情" @keydown.stop />
      <div class="row">
        <el-select v-model="cast" style="width: 120px">
          <el-option label="大明班底" value="daming" />
          <el-option label="修仙班底" value="xiuxian" />
          <el-option label="虾仁班底" value="xiaren" />
        </el-select>
        <el-input v-model="episodeName" placeholder="集名（可选）" @keydown.stop />
      </div>
      <div class="row">
        <el-button :loading="busy" @click="judgeRoute">路线判断</el-button>
        <el-button type="primary" :loading="busy" @click="makePlan">出拆分计划</el-button>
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
    { id: "storyText", type: "target", dataType: "STRING", label: "剧情文本" },
    { id: "result", type: "source", dataType: "STRING", label: "路线/计划JSON" },
  ] satisfies NodeHandle[],
});
const { id, nodeProps, outputs } = useNode({
  label: "沙雕剧情",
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

const storyText = ref("");
const cast = ref("xiaren");
const episodeName = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
function currentText() { return storyText.value.trim() || incomingValue("storyText").trim(); }
async function judgeRoute() {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/route", { text: currentText() });
    const data = json.result?.data ?? {};
    const routeLabel = { shadiao: "沙雕路线", aiVideo: "AI视频路线", mixed: "混合路线（分段拼接）" }[data.route as string] ?? data.route;
    summary.value = `路线：${routeLabel}（沙雕 ${data.shadiaoScore} : AI ${data.aiScore}）`;
    lines.value = (data.reasons ?? []).slice(0, 6);
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}
async function makePlan(produce = false, contract?: unknown) {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/stage", { stage: "story", text: currentText(), cast: cast.value, name: episodeName.value, confirm: produce ? 1 : undefined, contract });
    const data = json.result?.data ?? {};
    summary.value = `${produce ? "make 正式出片" : "make --dry-run"} exit=${data.exit} · 剧情已存 ${data.storyPath ?? ""}`;
    lines.value = [data.hint ?? (produce ? "成片与画布节点见输出 JSON（缺口自动降级标注）" : "计划见输出 JSON；produce 正式出片")];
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
  name: "setStory",
  description: "把剧情原文写入此剧情节点（不执行路线判断）",
  parameters: z.strictObject({ text: z.string().min(1), cast: z.enum(["daming", "xiuxian", "xiaren"]).optional(), episodeName: z.string().optional() }),
  execute(args) {
    storyText.value = args.text;
    if (args.cast) cast.value = args.cast;
    if (args.episodeName !== undefined) episodeName.value = args.episodeName;
    return { text: storyText.value, cast: cast.value, episodeName: episodeName.value };
  },
});
nodeTools.register({
  name: "judgeRoute",
  description: "对剧情做沙雕 vs AI 视频路线判断（经桥 /route，模型版 DeepSeek），返回 route/reasons/逐段判断；可传 text 覆盖节点内剧情",
  parameters: z.strictObject({ text: z.string().optional() }),
  async execute(args) {
    if (args.text) storyText.value = args.text;
    await judgeRoute();
    return toolResult();
  },
});
nodeTools.register({
  name: "produce",
  description: "正式出片：以节点内剧情+agent自写台词表/拆分契约跑 shadiao make 全流程（多镜分镜/找素材自动降级/配音/渲染/QC/画布节点导出），不停靠问人。必须传 contract：{title,lines:[{speaker,kind,text,scene,scale,camera,description,cast:[{name,expression,pose}]}],extraShots?}，一镜一句多镜、Seedance时间行语义、AI穿插镜 type=ai 独立段；不传 contract 只会规则兜底单镜旁白，质量不合格。耗时数分钟，返回 exit 与成片路径等结果 JSON",
  parameters: z.strictObject({ text: z.string().optional(), cast: z.enum(["daming", "xiuxian", "xiaren"]).optional(), episodeName: z.string().optional(), contract: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional() }),
  async execute(args) {
    if (args.text) storyText.value = args.text;
    if (args.cast) cast.value = args.cast;
    if (args.episodeName !== undefined) episodeName.value = args.episodeName;
    await makePlan(true, args.contract);
    return toolResult();
  },
});
nodeTools.register({
  name: "makePlan",
  description: "出 make --dry-run 拆分计划（不渲染不花钱）；可传 text/cast/episodeName/contract（台词表/拆分契约）",
  parameters: z.strictObject({ text: z.string().optional(), cast: z.enum(["daming", "xiuxian", "xiaren"]).optional(), episodeName: z.string().optional(), contract: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional() }),
  async execute(args) {
    if (args.text) storyText.value = args.text;
    if (args.cast) cast.value = args.cast;
    if (args.episodeName !== undefined) episodeName.value = args.episodeName;
    await makePlan(false, args.contract);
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
