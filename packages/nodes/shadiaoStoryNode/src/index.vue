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
        <el-button v-if="lastJobId" :loading="busy" @click="checkProduceStatus(0)">查出片状态</el-button>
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
  if (!res.ok) {
    const data = json?.result?.data ?? {};
    throw new Error([data.error ?? json?.error ?? `桥返回 ${res.status}`,
      data.errorKind ? `errorKind=${data.errorKind}` : "", data.jobId ? `jobId=${data.jobId}` : ""]
      .filter(Boolean).join("；"));
  }
  return json;
}

const storyText = ref("");
const cast = ref("xiaren");
const episodeName = ref("");
const busy = ref(false);
const summary = ref("");
const lines = ref<string[]>([]);
const error = ref("");
const lastJobId = ref("");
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
async function makePlan(contract?: unknown) {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/stage", { stage: "story", text: currentText(), cast: cast.value, name: episodeName.value, contract });
    const data = json.result?.data ?? {};
    summary.value = `make --dry-run exit=${data.exit} · 剧情已存 ${data.storyPath ?? ""}`;
    lines.value = [data.hint ?? "计划见输出 JSON；produce 异步提交正式出片 job"];
    outputs.value.result.value = JSON.stringify(data);
  } catch (e: any) { error.value = `桥服务未启动或参数有误：${e?.message ?? e}`; }
  busy.value = false;
}

// produce 异步 job：提交立即返回 jobId（make 在桥后台跑数分钟），轮询 produceStatus 看结果。
// 这样画布工具调用不会因 make 长耗时先超时、被误判失败后重复提交；同 payload 重提桥会幂等去重。
function showJob(data: any) {
  if (data.jobId) lastJobId.value = data.jobId;
  const statusLabel = { queued: "排队中", running: "出片中", succeeded: "出片完成", failed: "出片失败",
    timeout: "job 超时被终止", cancelled: "已取消", interrupted: "桥重启中断" }[data.status as string] ?? data.status;
  summary.value = `produce job ${data.jobId ?? ""}：${statusLabel}（已耗时 ${data.elapsedSec ?? 0}s${data.deduplicated ? "，幂等去重未重复跑" : ""}）`;
  lines.value = [data.nextAction ?? data.hint ?? "",
    data.error ? `errorKind=${data.error.kind ?? ""} ${data.error.message ?? ""}` : "",
    data.progress?.finalMp4?.updatedDuringJob ? `成片：${data.progress.finalMp4.path}` : ""].filter(Boolean);
  outputs.value.result.value = JSON.stringify(data);
}
async function submitProduce(contract?: unknown, idempotencyKey?: string, force?: boolean, mode?: string) {
  busy.value = true; error.value = "";
  try {
    const json = await callBridge("/produce", { text: currentText(), cast: cast.value, name: episodeName.value, contract, idempotencyKey, mode, force: force ? 1 : undefined });
    showJob(json.result?.data ?? {});
  } catch (e: any) { error.value = `produce 提交失败（参数/桥问题，job 未创建）：${e?.message ?? e}`; }
  busy.value = false;
}
async function checkProduceStatus(waitSec = 0, jobId?: string) {
  busy.value = true; error.value = "";
  try {
    const target = jobId || lastJobId.value;
    if (!target) throw new Error("还没有 jobId：先调用 produce 提交，或传 jobId");
    // 有界等待：最多等 55s 就返回当前状态，running 不是失败，调用方隔一会儿再查
    const deadline = Date.now() + Math.max(0, Math.min(55, waitSec)) * 1000;
    for (;;) {
      const json = await callBridge(`/produce/status?jobId=${encodeURIComponent(target)}`);
      const data = json.result?.data ?? {};
      showJob(data);
      if (data.terminal || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  } catch (e: any) { error.value = `查 produce 状态失败（不等于 job 失败，稍后重试查询）：${e?.message ?? e}`; }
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
  description: "正式出片（异步 job，立即返回）：以节点内剧情+agent自写台词表/拆分契约提交 shadiao make 全流程 job（多镜分镜/找素材自动降级/配音/渲染/QC/画布节点导出），不停靠问人。必须传 contract：{title,lines:[{speaker,kind,text,scene,scale,camera,description,cast:[{name,expression,pose}]}],extraShots?}，一镜一句多镜、Seedance时间行语义、AI穿插镜 type=ai 独立段；不传 contract 只会规则兜底单镜旁白，质量不合格。提交秒回 jobId+status（queued/running），make 在后台跑数分钟；随后必须轮询 produceStatus 直到 terminal=true 才算出片结束，running 不是失败、不要重复提交（同 payload 重提会被幂等去重返回同一 job）。failed/timeout 后修因并 force=true 才新建 job 重提。mode=prepare 只出草稿工程不渲染（draft→editor 节点 editProject 精修→renderProject 出片，默认制作路径）；mode 缺省 final 一键出片仅兼容旧路径",
  parameters: z.strictObject({ text: z.string().optional(), cast: z.enum(["daming", "xiuxian", "xiaren"]).optional(), episodeName: z.string().optional(), contract: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(), idempotencyKey: z.string().optional(), force: z.boolean().optional(), mode: z.enum(["prepare", "final"]).optional() }),
  async execute(args) {
    if (args.text) storyText.value = args.text;
    if (args.cast) cast.value = args.cast;
    if (args.episodeName !== undefined) episodeName.value = args.episodeName;
    await submitProduce(args.contract, args.idempotencyKey, args.force, args.mode);
    return toolResult();
  },
});
nodeTools.register({
  name: "produceStatus",
  description: "查询 produce 异步 job 状态（不传 jobId 查本节点最近一次 produce）。status：queued排队/running出片中/succeeded完成/failed make非零退出/timeout job超时被终止/cancelled已取消/interrupted桥重启中断；terminal=true 才结束，终态 result 含成片路径/QC/降级项。waitSec 有界等待（0–55，缺省 0）：等满仍 running 就返回当前状态，这不是失败，隔 30–60s 再查；查询本身报错也不等于 job 失败。按返回的 nextAction 行动，不要因长时间 running 重复提交 produce",
  parameters: z.strictObject({ jobId: z.string().optional(), waitSec: z.number().min(0).max(55).optional() }),
  async execute(args) {
    await checkProduceStatus(args.waitSec ?? 0, args.jobId);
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
    await makePlan(args.contract);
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
