<template>
  <!-- 画布视图（照即梦截图的节点连线形态）：段节点 → 镜头节点，资产 @引用 -->
  <div class="canvasPage">
    <div class="canvasTools">
      <button :class="{ active: mode === 'canvas' }" @click="mode = 'canvas'">画布</button>
      <button :class="{ active: mode === 'board' }" @click="mode = 'board'">分镜</button>
      <button class="btnGhost" @click="listView = !listView">{{ listView ? "平铺" : "列表" }}</button>
      <span class="hint">节点 {{ nodeCount }} · 含 AI 生成内容</span>
    </div>
    <div class="canvasScroll" @wheel.stop>
      <!-- 画布模式：段节点连镜头节点 -->
      <section v-if="mode === 'canvas' && studio.board.value" class="canvasView">
        <div v-for="seg in studio.board.value.segments" :key="seg.id" class="segRow">
          <div class="segNode">
            <b>段 {{ seg.id }}</b><span>{{ seg.title }}</span>
            <span class="badge">{{ seg.route === "ai" ? "AI" : "沙雕" }}</span>
            <span v-if="seg.stale" class="badge staleBadge">stale</span>
          </div>
          <div class="linkLine"></div>
          <div
            v-for="sh in seg.shots"
            :key="sh.id"
            class="shotNode"
            :class="{ selected: studio.selectedShotId.value === sh.id, staleCard: sh.stale }"
            @click="studio.editShot(seg, sh)"
          >
            <b>{{ sh.id }}</b>
            <span class="badge">{{ sh.shotType }}</span>
            <span v-if="sh.keyShot" class="badge warnBadge">关键镜</span>
            <p>{{ sh.line }}</p>
            <div><span v-for="id in sh.assetRefs || []" :key="id" class="badge">@{{ studio.assetName(id) }}</span></div>
          </div>
        </div>
      </section>
      <!-- 分镜模式：镜头卡平铺/列表 -->
      <section v-if="mode === 'board' && studio.board.value">
        <template v-for="seg in studio.board.value.segments" :key="seg.id">
          <div class="segTitle">
            段 {{ seg.id }} · {{ seg.title }}
            <span class="badge">{{ seg.route }}</span>
            <span v-if="seg.stale" class="badge staleBadge">stale</span>
            <button class="btnGhost" @click="studio.addShot(seg)">+镜</button>
          </div>
          <div :class="listView ? 'shotList' : 'shotGrid'">
            <div
              v-for="sh in seg.shots"
              :key="sh.id"
              class="shotCard"
              :class="{ selected: studio.selectedShotId.value === sh.id, staleCard: sh.stale }"
              @click="studio.editShot(seg, sh)"
            >
              <b>{{ sh.id }}</b>
              <span class="badge">{{ sh.shotType }}</span>
              <span class="badge">{{ sh.camera || "固定" }}</span>
              <span class="badge">{{ sh.durationSec }}s</span>
              <span v-if="sh.keyShot" class="badge warnBadge">关键镜</span>
              <span v-if="sh.stale" class="badge staleBadge">待重跑</span>
              <p>{{ sh.line }}</p>
              <p v-if="sh.dialogue" class="hint">对白：{{ sh.dialogue }}</p>
              <span class="badge">{{ sh.route === "ai" ? "AI路线" : "沙雕路线" }}</span>
              <span v-if="sh.aiStatus" class="badge">{{ sh.aiStatus }}{{ sh.sample ? "/样片" : "" }}</span>
              <span v-if="sh.voiceStatus" class="badge">配音:{{ sh.voiceStatus }}</span>
              <div><span v-for="id in sh.assetRefs || []" :key="id" class="badge">@{{ studio.assetName(id) }}</span></div>
              <video
                v-if="sh.aiVideo"
                :src="studio.api.shotVideoUrl(sh.aiVideo)"
                muted loop playsinline
                @mouseenter="playPreview"
                @mouseleave="pausePreview"
              ></video>
              <small class="hint">表情 {{ sh.expression }} · 姿势 {{ sh.pose }}</small>
            </div>
          </div>
        </template>
      </section>
      <p v-if="!studio.board.value" class="hint">先在右侧 Agent 输入剧情生成</p>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 画布视图组件：即梦画布的节点连线形态（段→镜）与分镜卡双视图。
 * 点镜头选中，编辑在右侧 Agent 栏下方的单镜编辑区完成。
 */
import { computed, ref } from "vue";
import type { studioStore } from "./useStudio";

const props = defineProps<{ studio: studioStore }>();
const studio = props.studio;

const mode = ref<"canvas" | "board">("canvas");
const listView = ref(false);

/** 节点总数（照即梦顶栏「节点 N」） */
const nodeCount = computed(() =>
  (studio.board.value?.segments?.length || 0) + studio.timeline.value.length + (studio.board.value?.assets?.length || 0),
);

function playPreview(event: Event) { (event.target as HTMLVideoElement).play(); }
function pausePreview(event: Event) { (event.target as HTMLVideoElement).pause(); }
</script>

<style scoped>
.canvasPage { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.canvasTools { display: flex; gap: 6px; align-items: center; margin-bottom: 10px; }
.canvasTools > button { background: #24262e; color: #ccc; border: 0; border-radius: 6px; padding: 6px 16px; cursor: pointer; }
.canvasTools > button.active { background: #3b6fe0; color: #fff; }
.canvasScroll { overflow-y: auto; flex: 1; }
.canvasView { background: #14161a radial-gradient(circle, #262a33 1px, transparent 1px); background-size: 24px 24px; border-radius: 10px; padding: 18px; min-height: 100%; box-sizing: border-box; }
.segRow { display: flex; align-items: center; margin-bottom: 20px; flex-wrap: wrap; }
.segNode { background: #24304a; border: 1px solid #3b6fe0; border-radius: 10px; padding: 10px; width: 170px; display: flex; flex-direction: column; gap: 4px; }
.linkLine { width: 40px; height: 2px; background: #3b6fe0; flex: none; }
.shotNode { background: #1f222a; border: 2px solid #3a3f4a; border-radius: 10px; padding: 10px; width: 210px; margin-right: 16px; cursor: pointer; }
.shotNode.selected, .shotCard.selected { border-color: #3b6fe0; }
.shotNode.staleCard, .shotCard.staleCard { border-color: #ffb02e; }
.segTitle { margin: 14px 0 8px; font-weight: 700; }
.shotGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 10px; }
.shotList .shotCard { margin-bottom: 8px; }
.shotCard { background: #1f222a; border: 2px solid transparent; border-radius: 10px; padding: 10px; cursor: pointer; }
.shotCard video { width: 100%; border-radius: 6px; }
.warnBadge { background: #8a5a00; }
.staleBadge { background: #8a5a00; }
</style>
