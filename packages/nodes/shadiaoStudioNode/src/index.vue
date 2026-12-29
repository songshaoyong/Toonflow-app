<template>
  <nodeSkeleton v-bind="nodeProps">
    <!-- 短剧工作室主壳（照即梦截图）：左图标栏 + 顶栏 + 中页面 + 右 Agent -->
    <div class="nodrag nopan shadiaoStudio" @keydown.stop>
      <!-- 左侧图标栏：剧本/资产库/分集视频/多轨剪辑器/画布 -->
      <nav class="iconRail">
        <button
          v-for="item in studioPages"
          :key="item.key"
          class="railBtn"
          :class="{ active: studio.page.value === item.key }"
          :title="item.label"
          @click="studio.page.value = item.key"
        >
          <span class="railIcon">{{ item.icon }}</span>
          <span class="railLabel">{{ item.label }}</span>
        </button>
      </nav>
      <div class="studioMain">
        <!-- 顶栏：项目名 + 列表/画布 + 风格 + 比例（照即梦） -->
        <header class="topBar">
          <input v-model="studio.projectName.value" class="nameInput" placeholder="项目名称" />
          <div class="viewSwitch">
            <button :class="{ active: studio.page.value !== 'canvas' }" @click="studio.page.value = 'assets'">▦ 列表</button>
            <button :class="{ active: studio.page.value === 'canvas' }" @click="studio.page.value = 'canvas'">🧩 画布</button>
          </div>
          <template v-if="studio.board.value">
            <input v-model="studio.board.value.settings.style" class="styleInput" placeholder="风格" title="风格" />
            <select v-model="studio.board.value.settings.ratio" title="比例">
              <option v-for="ratio in ratioOptions" :key="ratio">{{ ratio }}</option>
            </select>
            <select v-model="studio.board.value.settings.mode" title="模式">
              <option value="collab">协作</option>
              <option value="auto">全自动</option>
            </select>
            <button class="btnGhost" @click="studio.saveSettings">保存设置</button>
          </template>
          <span class="headSpacer"></span>
          <span class="msgText">{{ studio.msg.value }}</span>
          <button class="btnGhost" @click="studio.reload">刷新</button>
        </header>
        <!-- 中部页面：按左侧图标栏切换 -->
        <section class="pageBody">
          <scriptPage v-if="studio.page.value === 'script'" :studio="studio" />
          <assetPage v-else-if="studio.page.value === 'assets'" :studio="studio" />
          <episodePage v-else-if="studio.page.value === 'episodes'" :studio="studio" />
          <editorPage v-else-if="studio.page.value === 'editor'" :studio="studio" />
          <canvasPage v-else :studio="studio" />
        </section>
      </div>
      <!-- 右侧常驻 Agent -->
      <agentPanel :studio="studio" />
    </div>
  </nodeSkeleton>
</template>

<script setup lang="ts">
/**
 * 短剧工作室节点 · 主壳
 *
 * 模块划分（维护先看 docs/02-架构设计.md）：
 * - studioApi.ts       桥 API 客户端与数据类型
 * - studioConstants.ts 页签/阶段/枚举等常量文案
 * - useStudio.ts       状态与全部业务动作
 * - scriptPage.vue     剧本页        assetPage.vue   资产库页
 * - episodePage.vue    分集视频页    editorPage.vue  多轨剪辑器页
 * - canvasPage.vue     画布/分镜视图 agentPanel.vue  右侧 Agent 面板
 * 本文件只负责装配：图标栏、顶栏、页面切换，并注册节点工具给画布 Agent 调用。
 */
import { onMounted, watch } from "vue";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";
import agentPanel from "./agentPanel.vue";
import assetPage from "./assetPage.vue";
import canvasPage from "./canvasPage.vue";
import editorPage from "./editorPage.vue";
import episodePage from "./episodePage.vue";
import scriptPage from "./scriptPage.vue";
import { ratioOptions, studioPages } from "./studioConstants";
import { useStudio } from "./useStudio";

defineOptions({
  inheritAttrs: false,
  handles: [
    { id: "story", type: "target", dataType: "STRING", label: "剧情" },
    { id: "result", type: "source", dataType: "STRING", label: "工作室状态JSON" },
  ] satisfies NodeHandle[],
});
const { nodeProps, outputs } = useNode({
  label: "短剧工作室",
  outputs: { result: { dataType: "STRING", value: "" } },
});

const studio = useStudio();

/** board 变化时把状态摘要写到节点输出口，供画布下游节点/Agent 读取 */
watch(studio.board, (board) => {
  if (board) outputs.value.result.value = JSON.stringify({ rev: board.rev, stages: board.stages });
});

onMounted(studio.reload);

// ---- 节点工具：画布 Agent 可直接调用（与界面操作同一套动作） ----
nodeTools.register({
  name: "fromStory",
  description: "只发剧情，Agent 生成项目/剧本/资产/分镜（即梦短剧工作室流程）",
  parameters: z.strictObject({ text: z.string().min(1), name: z.string().optional() }),
  async execute(args) {
    if (args.name) studio.projectName.value = args.name;
    await studio.fromStory(args.text);
    return { rev: studio.board.value?.rev, stages: studio.board.value?.stages };
  },
});
nodeTools.register({
  name: "confirmStage",
  description: "确认阶段门禁（project/script/assets/storyboard/sample/video/voice/post）",
  parameters: z.strictObject({ stage: z.string() }),
  async execute(args) {
    await studio.confirmStage(args.stage);
    return { msg: studio.msg.value, stages: studio.board.value?.stages };
  },
});
nodeTools.register({
  name: "studioState",
  description: "返回短剧工作室当前状态（阶段/资产/分镜数）",
  parameters: z.strictObject({}),
  async execute() {
    await studio.reload();
    return {
      rev: studio.board.value?.rev,
      stages: studio.board.value?.stages,
      assets: studio.board.value?.assets?.length,
      shots: studio.timeline.value.length,
    };
  },
});
</script>

<style>
/* 全局共享样式：以 .shadiaoStudio 为前缀，避免污染宿主画布。
   各页面组件的布局样式写在各自 scoped style 里，这里只放通用控件。 */
.shadiaoStudio { width: 1500px; height: 860px; display: flex; gap: 12px; background: #101114; color: #e8e8e8; font-size: 13px; border-radius: 10px; padding: 12px; box-sizing: border-box; }
.shadiaoStudio .iconRail { width: 64px; flex: none; display: flex; flex-direction: column; gap: 6px; padding-top: 44px; }
.shadiaoStudio .railBtn { background: transparent; border: 0; color: #9aa3b2; border-radius: 10px; padding: 10px 2px; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 4px; }
.shadiaoStudio .railBtn.active { background: #24262e; color: #fff; }
.shadiaoStudio .railIcon { font-size: 18px; }
.shadiaoStudio .railLabel { font-size: 10px; }
.shadiaoStudio .studioMain { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.shadiaoStudio .topBar { display: flex; align-items: center; gap: 8px; padding-bottom: 12px; flex-wrap: wrap; }
.shadiaoStudio .nameInput { width: 170px; font-weight: 700; }
.shadiaoStudio .styleInput { width: 150px; }
.shadiaoStudio .viewSwitch { display: flex; background: #1c1e24; border-radius: 8px; padding: 3px; }
.shadiaoStudio .viewSwitch button { background: transparent; border: 0; color: #bbb; border-radius: 6px; padding: 5px 14px; cursor: pointer; }
.shadiaoStudio .viewSwitch button.active { background: #2c2f38; color: #fff; }
.shadiaoStudio .headSpacer { flex: 1; }
.shadiaoStudio .msgText { color: #ffb02e; }
.shadiaoStudio .pageBody { flex: 1; min-height: 0; }
.shadiaoStudio .btnPrimary { background: #f2f2f2; color: #111; border: 0; border-radius: 8px; padding: 7px 16px; cursor: pointer; font-weight: 600; }
.shadiaoStudio .btnGhost { background: #24262e; color: #ddd; border: 0; border-radius: 8px; padding: 7px 14px; cursor: pointer; }
.shadiaoStudio textarea, .shadiaoStudio input, .shadiaoStudio select { background: #1c1e24; color: #eee; border: 1px solid #333842; border-radius: 8px; padding: 7px 9px; box-sizing: border-box; }
.shadiaoStudio label { display: block; font-size: 12px; color: #9aa3b2; margin: 9px 0 3px; }
.shadiaoStudio label + input, .shadiaoStudio label + textarea, .shadiaoStudio label + select { width: 100%; }
.shadiaoStudio .hint { color: #8a919e; }
.shadiaoStudio .badge { font-size: 11px; background: #2c2f38; color: #bbb; border-radius: 4px; padding: 2px 7px; margin-right: 5px; }
</style>
