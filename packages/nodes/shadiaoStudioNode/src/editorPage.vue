<template>
  <!-- 多轨剪辑器页（照即梦截图）：左资产库/字幕/音乐库 + 中预览 + 底多轨时间轴 -->
  <div class="editorPage">
    <div class="editorTop">
      <aside class="libraryPanel">
        <div class="libraryTabs">
          <button v-for="tab in libraryTabs" :key="tab" :class="{ active: activeTab === tab }" @click="activeTab = tab">{{ tab }}</button>
        </div>
        <div class="searchRow">
          <input v-model="keyword" placeholder="搜索素材" />
          <button class="btnGhost">+</button>
        </div>
        <div class="filterRow">
          <span>全集 ▾</span><span>全部 ▾</span><span>标签 ▾</span>
        </div>
        <div class="libraryList" @wheel.stop>
          <div v-for="item in libraryItems" :key="item.name" class="libraryItem" @click="item.action?.()">
            <span>{{ item.icon }}</span><span class="itemName">{{ item.name }}</span>
          </div>
          <p v-if="!libraryItems.length" class="hint">暂无资产</p>
        </div>
      </aside>
      <main class="previewPanel">
        <video
          v-if="previewVideo"
          :src="previewVideo"
          muted
          loop
          playsinline
          @mouseenter="playPreview"
          @mouseleave="pausePreview"
        ></video>
        <div v-else class="previewEmpty">
          <p>选好素材，告诉 AI 你想怎么剪</p>
          <p>
            <button class="btnGhost" @click="studio.page.value = 'assets'">从资产库选</button>
            <button class="btnPrimary" @click="studio.page.value = 'canvas'">去画布创作 →</button>
          </p>
        </div>
        <div class="previewBar">
          <span>▶ 00:00:00 / {{ formatTime(studio.totalSec.value) }}</span>
          <span class="hint">{{ studio.board.value?.settings.ratio || "9:16" }}</span>
        </div>
      </main>
    </div>
    <footer class="timelinePanel">
      <div class="timelineTools">
        <button class="btnGhost" @click="studio.voiceAll">整片配音</button>
        <button class="btnGhost" @click="addSubtitle">添加字幕</button>
        <button class="btnGhost" @click="recognizeSubtitle">智能字幕识别 ✦</button>
        <span class="hint">总时长 {{ studio.totalSec.value.toFixed(1) }}s · BGM {{ studio.board.value?.bgm || "未设" }}</span>
        <span class="headSpacer"></span>
        <button class="btnPrimary" @click="studio.exportPost">导出</button>
      </div>
      <div class="ruler">
        <span v-for="mark in rulerMarks" :key="mark">{{ mark }}</span>
      </div>
      <div class="trackRow"><span class="trackName">👁</span>
        <div class="track">
          <div
            v-for="t in studio.timeline.value"
            :key="t.sh.id"
            class="clip"
            :class="{ ai: t.sh.route === 'ai', staleClip: t.sh.stale, selected: studio.selectedShotId.value === t.sh.id }"
            :style="{ flex: t.sh.durationSec }"
            @click="studio.editShot(t.seg, t.sh)"
          >{{ t.sh.id }} {{ t.at.toFixed(1) }}s</div>
        </div>
      </div>
      <div class="trackRow"><span class="trackName">🔊</span>
        <div class="track">
          <div v-for="t in studio.timeline.value" :key="t.sh.id" class="clip voiceClip" :style="{ flex: t.sh.durationSec }">
            {{ t.sh.dialogue ? (t.sh.voiceStatus || "待配音") : "—" }}
          </div>
        </div>
      </div>
      <div class="trackRow"><span class="trackName">字</span>
        <div class="track">
          <div v-for="t in studio.timeline.value" :key="t.sh.id" class="clip subClip" :style="{ flex: t.sh.durationSec }">
            {{ t.sh.dialogue || t.sh.line }}
          </div>
        </div>
      </div>
    </footer>
  </div>
</template>

<script setup lang="ts">
/**
 * 多轨剪辑器页组件：照即梦形态（左素材库三页签、中预览、底时间轴三轨）。
 * 时间轴数据来自 useStudio.timeline，点片段选中镜头，右侧 Agent 栏下方的单镜编辑可改。
 * 预览用静音悬停播放（节点插件规范不许原生 controls）。
 */
import { computed, ref } from "vue";
import type { studioStore } from "./useStudio";

const props = defineProps<{ studio: studioStore }>();
const studio = props.studio;

const libraryTabs = ["资产库", "字幕", "音乐库"];
const activeTab = ref("资产库");
const keyword = ref("");

/** 左侧素材清单：资产库列资产+已生成片段，字幕列对白，音乐库列 BGM */
const libraryItems = computed(() => {
  const items: { icon: string; name: string; action?: () => void }[] = [];
  if (activeTab.value === "资产库") {
    (studio.board.value?.assets || []).forEach((a) => items.push({ icon: a.image ? "🖼" : "👤", name: a.name }));
    studio.timeline.value.filter((t) => t.sh.aiVideo).forEach((t) =>
      items.push({ icon: "▶", name: `${t.sh.id}.mp4`, action: () => studio.editShot(t.seg, t.sh) }));
  } else if (activeTab.value === "字幕") {
    studio.timeline.value.filter((t) => t.sh.dialogue).forEach((t) =>
      items.push({ icon: "字", name: t.sh.dialogue as string, action: () => studio.editShot(t.seg, t.sh) }));
  } else if (studio.board.value?.bgm) {
    items.push({ icon: "🎵", name: studio.board.value.bgm });
  }
  return items.filter((i) => i.name.includes(keyword.value));
});

/** 预览视频：选中镜头的片段优先，否则第一个已生成片段 */
const previewVideo = computed(() => {
  const file = studio.currentShot.value?.aiVideo || studio.timeline.value.find((t) => t.sh.aiVideo)?.sh.aiVideo;
  return file ? studio.api.shotVideoUrl(file) : "";
});
function playPreview(event: Event) { (event.target as HTMLVideoElement).play(); }
function pausePreview(event: Event) { (event.target as HTMLVideoElement).pause(); }

/** 时间轴刻度（每 20 秒一个标记，照即梦 ruler） */
const rulerMarks = computed(() => {
  const marks: string[] = [];
  for (let sec = 0; sec <= Math.max(studio.totalSec.value, 20); sec += 20) marks.push(formatTime(sec));
  return marks;
});
function formatTime(sec: number) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `00:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** 添加字幕：给选中镜头填对白（字幕轨直接读 dialogue） */
async function addSubtitle() {
  if (!studio.currentShot.value) { studio.msg.value = "先点时间轴片段选中镜头"; return; }
  const text = prompt("字幕/对白", studio.currentShot.value.dialogue || "");
  if (text === null) return;
  studio.currentShot.value.dialogue = text;
  await studio.saveShot();
}
/** 智能字幕识别：当前用分镜对白生成字幕轨，真实语音识别接入后换这里 */
function recognizeSubtitle() {
  const count = studio.timeline.value.filter((t) => t.sh.dialogue).length;
  studio.msg.value = `字幕轨已按对白生成 ${count} 条`;
}
</script>

<style scoped>
.editorPage { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.editorTop { flex: 1; display: flex; gap: 12px; min-height: 0; }
.libraryPanel { width: 240px; flex: none; background: #1c1e24; border-radius: 10px; padding: 12px; display: flex; flex-direction: column; }
.libraryTabs { display: flex; gap: 4px; margin-bottom: 10px; }
.libraryTabs button { background: transparent; color: #bbb; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
.libraryTabs button.active { background: #2c2f38; color: #fff; }
.searchRow { display: flex; gap: 6px; }
.searchRow input { flex: 1; min-width: 0; }
.filterRow { display: flex; gap: 14px; color: #8a919e; font-size: 12px; margin: 10px 0; }
.libraryList { overflow-y: auto; flex: 1; }
.libraryItem { display: flex; gap: 10px; align-items: center; padding: 8px 6px; border-radius: 6px; cursor: pointer; }
.libraryItem:hover { background: #24262e; }
.itemName { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.previewPanel { flex: 1; background: #1c1e24; border-radius: 10px; display: flex; flex-direction: column; align-items: center; justify-content: center; min-width: 0; padding: 12px; }
.previewPanel video { max-width: 100%; max-height: calc(100% - 40px); border-radius: 8px; }
.previewEmpty { text-align: center; color: #ccc; }
.previewBar { display: flex; gap: 16px; margin-top: 10px; color: #8a919e; }
.timelinePanel { background: #1c1e24; border-radius: 10px; padding: 10px 14px; margin-top: 12px; }
.timelineTools { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.headSpacer { flex: 1; }
.ruler { display: flex; justify-content: space-between; color: #8a919e; font-size: 11px; margin: 0 0 6px 40px; }
.trackRow { display: flex; align-items: center; gap: 8px; margin: 3px 0; }
.trackName { width: 32px; flex: none; text-align: center; color: #8a919e; }
.track { display: flex; gap: 3px; flex: 1; overflow-x: auto; }
.clip { background: #3b6fe0; border-radius: 5px; padding: 6px 4px; font-size: 11px; text-align: center; min-width: 56px; cursor: pointer; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.clip.ai { background: #7a3be0; }
.clip.staleClip { background: #8a5a00; }
.clip.selected { outline: 2px solid #fff; }
.clip.voiceClip { background: #2e7d5b; cursor: default; }
.clip.subClip { background: #4a4f5a; cursor: default; }
</style>
