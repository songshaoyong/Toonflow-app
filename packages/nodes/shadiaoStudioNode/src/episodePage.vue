<template>
  <!-- 分集视频页（照即梦截图）：集卡片网格，生成视频/导出/编辑 -->
  <div class="episodePage" @wheel.stop>
    <div class="pageHead">
      <div>
        <h2>分集视频</h2>
        <p class="hint">共 {{ episodeCount }} 集 · 已生成 {{ generatedShots }}/{{ studio.timeline.value.length }} 个分镜片段</p>
      </div>
      <span class="headSpacer"></span>
      <button class="btnGhost" @click="addEpisode">+ 新增一集</button>
      <button class="btnGhost" @click="studio.batchGenerate">批量生成</button>
      <button class="btnGhost" @click="studio.sampleKeyShots">关键镜样片</button>
    </div>
    <div class="episodeGrid">
      <div v-for="ep in episodes" :key="ep.no" class="episodeCard">
        <div class="thumb">▶</div>
        <div class="episodeInfo">
          <span class="badge">{{ ep.no === 1 ? (generatedShots ? "生成中" : "待生成") : "待生成" }}</span>
          <span v-if="ep.no === 1" class="badge">{{ studio.totalSec.value.toFixed(0) }}s</span>
          <div class="episodeTitle">第 {{ ep.no }} 集：{{ ep.title }}</div>
          <div class="hint small">角色 {{ ep.characters }} · 场景 {{ ep.scenes }}<template v-if="ep.no === 1"> · 分镜视频 {{ generatedShots }}/{{ studio.timeline.value.length }}</template></div>
          <div class="episodeActions">
            <template v-if="ep.no === 1">
              <button class="btnPrimary" @click="studio.batchGenerate">生成视频</button>
              <button class="btnGhost" @click="studio.exportPost">导出</button>
              <button class="btnGhost" @click="studio.page.value = 'editor'">编辑</button>
            </template>
            <template v-else>
              <button class="btnPrimary" @click="studio.generateScript">生成脚本</button>
              <button class="btnGhost" @click="studio.page.value = 'script'">我有脚本</button>
              <button class="btnGhost" @click="studio.exportPost">导出</button>
            </template>
            <button class="btnGhost">···</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 分集视频页组件：照即梦集卡片形态。
 * 当前数据模型只有第 1 集的真实分镜（board.segments），其余集按项目集数占位展示，
 * 按钮分别接批量生成/导出/剪辑器/剧本页；多集数据模型扩展时只改这里的 episodes 计算。
 */
import { computed } from "vue";
import type { studioStore } from "./useStudio";

const props = defineProps<{ studio: studioStore }>();
const studio = props.studio;

const episodeCount = computed(() => studio.board.value?.settings.episodes || 1);
const generatedShots = computed(() => studio.timeline.value.filter((t) => t.sh.aiVideo).length);

/** 集卡片数据：第 1 集用真实资产计数，其余集标题取分集大纲行或占位 */
const episodes = computed(() => {
  const assets = studio.board.value?.assets || [];
  const characters = assets.filter((a) => a.kind === "character").length;
  const scenes = assets.filter((a) => a.kind === "scene").length;
  const outlineLines = (studio.board.value?.script.outline || "").split("\n").filter(Boolean);
  return Array.from({ length: Math.min(episodeCount.value, 30) }, (_, i) => ({
    no: i + 1,
    title: i === 0 ? studio.projectName.value : outlineLines[i] || "待定标题",
    characters,
    scenes,
  }));
});

/** 新增一集 = 项目集数 +1 并保存设置 */
async function addEpisode() {
  if (!studio.board.value) return;
  studio.board.value.settings.episodes += 1;
  await studio.saveSettings();
}
</script>

<style scoped>
.episodePage { height: 100%; overflow-y: auto; padding-right: 6px; }
.pageHead { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 14px; }
.pageHead h2 { margin: 4px 0 2px; font-size: 22px; }
.headSpacer { flex: 1; }
.episodeGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 14px; }
.episodeCard { display: flex; gap: 14px; background: #1c1e24; border-radius: 12px; padding: 16px; }
.thumb { width: 90px; height: 110px; flex: none; background: #24262e; border-radius: 8px; display: flex; align-items: center; justify-content: center; color: #8a919e; font-size: 20px; }
.episodeInfo { flex: 1; min-width: 0; }
.episodeTitle { font-weight: 700; margin: 8px 0 4px; }
.small { font-size: 12px; }
.episodeActions { display: flex; gap: 6px; margin-top: 12px; flex-wrap: wrap; }
</style>
