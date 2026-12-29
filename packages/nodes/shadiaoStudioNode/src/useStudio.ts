/**
 * 短剧工作室 · 状态与业务动作（composable）
 *
 * 职责：持有项目数据 board、当前页面、选中镜头等界面状态，
 * 并封装全部业务动作（发剧情、提取资产、生成、确认门禁、导出…）。
 * 页面组件只读状态、调用动作，不直接碰 API，保证逻辑只有一份。
 *
 * 数据流：动作 → studioApi 请求 → 服务端返回完整 board → apply() 整体替换。
 * 服务端是唯一事实源，前端不做乐观合并，避免和门禁/stale 状态不一致。
 */
import { computed, ref } from "vue";
import { createStudioApi, type studioAsset, type studioBoard, type studioSegment, type studioShot } from "./studioApi";
import { stageNames, stageOrder, type studioPageKey } from "./studioConstants";

/** Agent 推进选项卡的一项（照即梦：单选 + 标题 + 说明） */
export interface agentOption {
  key: string;
  title: string;
  desc: string;
}

export function useStudio(slug = "board-demo") {
  const api = createStudioApi(slug);

  // ---- 基础状态 ----
  const board = ref<studioBoard | null>(null);
  const page = ref<studioPageKey>("assets");
  const msg = ref("");
  const projectName = ref("虾仁穿越救女孩");
  const story = ref("虾仁穿越到废墟，听见小女孩哭声。饿狼逼近小女孩，虾仁挡在她前面，举起剑。虾仁一拳打退饿狼，抱起小女孩离开废墟。");
  const agentInput = ref("");
  const agentLog = ref<string[]>([]);
  const selectedOption = ref("");

  // ---- 选中镜头（分镜/画布/剪辑器共用，右侧单镜编辑读它） ----
  const selectedShotId = ref("");
  const currentSegment = ref<studioSegment | null>(null);
  const currentShot = ref<studioShot | null>(null);

  // ---- 派生数据 ----
  /** 全部镜头摊平并算起始时间，给剪辑器时间轴用 */
  const timeline = computed(() => {
    const out: { seg: studioSegment; sh: studioShot; at: number }[] = [];
    let at = 0;
    board.value?.segments?.forEach((seg) => seg.shots.forEach((sh) => { out.push({ seg, sh, at }); at += sh.durationSec; }));
    return out;
  });
  const totalSec = computed(() => timeline.value.reduce((n, t) => n + t.sh.durationSec, 0));
  /** 未完善形象的资产数（资产库横幅「有 N 个角色未完善形象图」） */
  const incompleteAssets = computed(() => (board.value?.assets || []).filter((a) => !a.image));
  /** 下一个未确认阶段，Agent 推进卡围绕它出选项 */
  const nextStage = computed(() => stageOrder.find((k) => board.value?.stages?.[k]?.status !== "confirmed") || "");

  /** 资产 id → 名称（分镜 @引用显示） */
  function assetName(id: string) {
    return board.value?.assets?.find((a) => a.id === id)?.name || id;
  }

  /** 把服务端返回的完整 board 落到本地状态；非 board 返回原样透传 */
  function apply(data: any) {
    if (data?.result?.ok && data.result.data?.segments) board.value = data.result.data;
    return data;
  }

  /** 重新拉取项目数据 */
  async function reload() {
    apply(await api.getBoard());
  }

  // ---- 项目与剧本 ----
  /** 只发剧情生成全流程骨架（即梦式一键入口） */
  async function fromStory(text?: string) {
    if (text) story.value = text;
    apply(await api.fromStory(story.value, projectName.value));
    msg.value = `已生成 rev ${board.value?.rev}`;
    logAgent(`已按剧情生成项目骨架：${board.value?.segments?.length || 0} 段、${timeline.value.length} 镜。先确认剧本，再完善资产形象图。`);
  }
  async function saveSettings() {
    if (!board.value) return;
    apply(await api.saveSettings(board.value.settings));
    msg.value = "设置已保存";
  }
  async function saveScript() {
    if (!board.value) return;
    const { setting, outline, body, doctor } = board.value.script;
    apply(await api.saveScript({ setting, outline, body, doctor }));
    msg.value = "剧本已保存，下游 stale";
  }
  async function generateScript() {
    apply(await api.generateScript());
    msg.value = "剧本已重写";
  }

  // ---- 资产 ----
  async function extractAssets() {
    apply(await api.extractAssets());
    msg.value = "资产已提取并绑定分镜";
    logAgent(`资产提取完成：共 ${board.value?.assets?.length || 0} 个，其中 ${incompleteAssets.value.length} 个未完善形象图。`);
  }
  async function addAsset(name: string, kind: string) {
    apply(await api.addAsset(name, kind));
  }
  async function saveAsset(asset: studioAsset) {
    apply(await api.saveAsset(asset));
    msg.value = "资产已保存，需重新确认";
  }
  /** 生成单个资产设定图；积分上限由网关控制，未批准时服务端回 needs-approval 不扣费 */
  async function generateAssetImage(asset: studioAsset) {
    msg.value = `生成${asset.name}设定图…`;
    apply(await api.generateAssetImage(asset.id));
    const status = board.value?.assets.find((x) => x.id === asset.id)?.imageStatus;
    msg.value = `${asset.name}设定图 ${status}`;
  }
  /** 批量生成未完善形象（照即梦资产库「批量生成」按钮） */
  async function batchGenerateAssets() {
    for (const asset of [...incompleteAssets.value]) await generateAssetImage(asset);
    logAgent(`批量生成结束，未完善形象还剩 ${incompleteAssets.value.length} 个。`);
  }
  async function confirmAsset(asset: studioAsset) {
    apply(await api.confirmAsset(asset.id));
    msg.value = `${asset.name}已确认`;
  }

  // ---- 分镜 ----
  /** 选中镜头进入编辑（画布/分镜/时间轴点击共用） */
  function editShot(seg: studioSegment, sh: studioShot) {
    selectedShotId.value = sh.id;
    currentSegment.value = seg;
    currentShot.value = sh;
    if (!sh.aiPrompt) sh.aiPrompt = sh.line;
    if (!sh.assetRefs) sh.assetRefs = [];
  }
  async function saveShot() {
    if (!currentSegment.value || !currentShot.value) return;
    apply(await api.saveShot(currentSegment.value.id, currentShot.value));
    msg.value = `已保存，下游 stale，rev ${board.value?.rev}`;
  }
  async function deleteShot() {
    if (!currentSegment.value || !currentShot.value) return;
    apply(await api.deleteShot(currentSegment.value.id, currentShot.value.id));
    currentShot.value = null;
    selectedShotId.value = "";
  }
  async function addShot(seg: studioSegment) {
    apply(await api.addShot(seg.id));
  }

  // ---- 生成 / 配音 / 导出 ----
  /** 轮询生成进度：有镜头 aiStatus=running 就每 8 秒刷新，直到全部结束 */
  function pollJobs() {
    const timer = setInterval(async () => {
      await reload();
      const running = board.value?.segments?.some((s) => s.shots.some((sh) => sh.aiStatus === "running"));
      if (!running) { clearInterval(timer); msg.value = "生成完成"; }
    }, 8000);
  }
  async function generateShotAi() {
    if (!currentSegment.value || !currentShot.value) return;
    const est = await api.estimateVideo(2.33);
    msg.value = `预估 ${est.result?.data?.etaSec || "?"}s 成本 ${est.result?.data?.cost ?? "?"}`;
    const data = await api.generateShotAi(currentSegment.value.id, currentShot.value.id, currentShot.value.aiPrompt);
    msg.value = `AI job ${data.result?.data?.jobId || ""} 生成中…`;
    pollJobs();
  }
  async function sampleKeyShots() {
    const data = await api.sampleKeyShots();
    msg.value = data.result?.ok ? "关键镜样片生成中" : `样片失败：${data.result?.data?.error || ""}`;
    if (data.result?.ok) pollJobs();
  }
  async function batchGenerate() {
    const data = await api.batchGenerate();
    msg.value = data.result?.ok ? `批量生成 ${data.result.data.jobs.length} 镜` : "批量失败";
    if (data.result?.ok) pollJobs();
  }
  async function voiceAll() {
    msg.value = "配音中…";
    const data = apply(await api.voiceAll());
    msg.value = `配音完成 ${(data.result?.data?.voicedShots || []).length} 镜`;
  }
  async function exportPost() {
    const data = await api.exportPost();
    await reload();
    msg.value = `已导出 ${data.result?.data?.movie || "制作包+字幕"}`;
  }

  // ---- 阶段门禁与 Agent 推进 ----
  async function confirmStage(stage: string) {
    const data = await api.confirmStage(stage);
    if (!data.result?.ok) { msg.value = data.result?.data?.error || "确认失败"; return false; }
    apply(data);
    msg.value = `${stageNames[stage]}已确认`;
    return true;
  }
  function logAgent(text: string) {
    agentLog.value = [text, ...agentLog.value].slice(0, 6);
  }
  /** Agent 推进选项：按下一个未确认阶段生成（照即梦单选卡形态） */
  const agentOptions = computed<agentOption[]>(() => {
    const stage = nextStage.value;
    if (!stage) return [{ key: "done", title: "全部阶段已确认", desc: "可以导出成片，或继续微调分镜后重跑" }];
    const name = stageNames[stage];
    return [
      { key: "confirm", title: `确认${name}，进入下一步`, desc: `当前「${name}」待确认，确认后解锁下一阶段` },
      { key: "review", title: `先审阅${name}`, desc: "停在当前阶段逐项检查，调整后再确认" },
      { key: "custom", title: "填写其他要求", desc: "在下方输入框写你的想法，Agent 按要求调整" },
    ];
  });
  /** 提交 Agent 选项：confirm 真确认门禁，review 跳到对应页面，custom 用输入框内容发剧情 */
  async function submitAgentOption() {
    const key = selectedOption.value || agentOptions.value[0]?.key;
    if (key === "confirm" && nextStage.value) {
      if (await confirmStage(nextStage.value)) logAgent(`「${stageNames[nextStage.value]}」已确认，继续推进。`);
    } else if (key === "review") {
      const pageByStage: Record<string, studioPageKey> = {
        project: "assets", script: "script", assets: "assets", storyboard: "canvas",
        sample: "episodes", video: "episodes", voice: "editor", post: "editor",
      };
      page.value = pageByStage[nextStage.value] || "assets";
    } else if (key === "custom" && agentInput.value.trim()) {
      await fromStory(agentInput.value.trim());
      agentInput.value = "";
    }
    selectedOption.value = "";
  }
  /** Agent 输入框发送：有内容当新剧情/修改要求处理 */
  async function sendAgentInput() {
    const text = agentInput.value.trim();
    if (!text) return;
    agentInput.value = "";
    await fromStory(text);
  }

  return {
    api, board, page, msg, projectName, story, agentInput, agentLog, selectedOption,
    selectedShotId, currentSegment, currentShot,
    timeline, totalSec, incompleteAssets, nextStage, agentOptions,
    assetName, reload, fromStory, saveSettings, saveScript, generateScript,
    extractAssets, addAsset, saveAsset, generateAssetImage, batchGenerateAssets, confirmAsset,
    editShot, saveShot, deleteShot, addShot,
    generateShotAi, sampleKeyShots, batchGenerate, voiceAll, exportPost,
    confirmStage, submitAgentOption, sendAgentInput,
  };
}

export type studioStore = ReturnType<typeof useStudio>;
