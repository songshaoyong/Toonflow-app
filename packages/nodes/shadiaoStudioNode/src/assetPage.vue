<template>
  <!-- 资产库页（照即梦截图）：分类页签 + 批量生成横幅 + 形象卡片网格 + 底部流程条 -->
  <div class="assetPage" @wheel.stop>
    <h2>资产库</h2>
    <div class="assetTabs">
      <button
        v-for="tab in assetTabs"
        :key="tab.key"
        :class="{ active: activeTab === tab.key }"
        @click="activeTab = tab.key"
      >
        {{ tab.label }} {{ tabCount(tab.key) }}
      </button>
      <span class="tabSpacer"></span>
      <button class="btnGhost" @click="studio.extractAssets">从剧本提取</button>
      <button class="btnGhost" @click="addAsset">+资产</button>
      <button class="btnGhost">批量导出 ▾</button>
      <input v-model="keyword" class="searchInput" placeholder="搜索" />
      <button class="btnGhost">全集 ▾</button>
    </div>

    <!-- 未完善形象横幅（照即梦：生成或导入角色形象图 + 批量生成） -->
    <div v-if="currentKind && incompleteOfKind.length" class="banner">
      <span>
        <b>生成或导入{{ kindNames[currentKind] }}形象图</b>
        <span class="warnText"> 有 {{ incompleteOfKind.length }} 个{{ kindNames[currentKind] }}未完善形象图</span>
        <span class="hint">，你可以手动上传或者 AI 批量生成</span>
      </span>
      <button class="btnPrimary" @click="studio.batchGenerateAssets">批量生成</button>
    </div>

    <!-- 角色/场景/道具：形象卡片网格 -->
    <div v-if="currentKind" class="assetGrid">
      <div v-for="asset in visibleAssets" :key="asset.id" class="assetCard" :class="{ selected: selectedId === asset.id }" @click="selectedId = asset.id">
        <span v-if="isLead(asset)" class="leadBadge">主角</span>
        <img v-if="asset.image" :src="studio.api.assetImageUrl(asset.image)" />
        <div v-else class="assetPlaceholder">👤</div>
        <div class="assetName">{{ asset.name }}</div>
        <div v-if="asset.image" class="hint small">1 个形象{{ asset.confirmed ? " · 已确认" : " · 待确认" }}</div>
        <div v-else class="warnText small">请完善 1 个形象</div>
      </div>
      <p v-if="!visibleAssets.length" class="hint">暂无{{ kindNames[currentKind] }}资产，先从剧本提取</p>
    </div>

    <!-- 非资产页签：文本/图片/视频/音频等，按现有数据列出 -->
    <div v-else class="assetGrid">
      <div v-for="item in otherItems" :key="item" class="assetCard">
        <div class="assetPlaceholder">{{ otherIcon }}</div>
        <div class="assetName">{{ item }}</div>
      </div>
      <p v-if="!otherItems.length" class="hint">{{ emptyText }}</p>
    </div>

    <!-- 选中资产编辑区：描述/设定图提示词/音色/生成/确认 -->
    <section v-if="selectedAsset" class="assetEditor">
      <h3>{{ selectedAsset.name }} · {{ assetImageNames[selectedAsset.kind] }}</h3>
      <label>描述</label>
      <input v-model="selectedAsset.desc" />
      <label>{{ assetImageNames[selectedAsset.kind] }}提示词</label>
      <textarea v-model="selectedAsset.prompt" rows="3"></textarea>
      <template v-if="selectedAsset.kind === 'character'">
        <label>绑定音色</label>
        <input v-model="selectedAsset.voice" />
      </template>
      <p class="editorActions">
        <button class="btnPrimary" @click="studio.generateAssetImage(selectedAsset)">生成设定图</button>
        <button class="btnGhost" @click="studio.saveAsset(selectedAsset)">保存</button>
        <button class="btnGhost" @click="studio.confirmAsset(selectedAsset)">确认资产</button>
        <span class="hint">{{ selectedAsset.imageStatus || "" }}</span>
      </p>
    </section>

    <div class="bottomBar">
      <span class="hint">角色和场景设定图会应用到整部剧集，请确认后再生成视频。</span>
      <button class="btnGhost" @click="studio.page.value = 'script'">回到剧本页</button>
      <button class="btnPrimary" @click="goEpisodes">生成分集视频</button>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 资产库页组件：照即梦的分类页签（角色/场景/道具/3D导演台/文本/图片/视频/音频/多轨剪辑器）、
 * 未完善形象计数与批量生成、形象卡片网格。选中卡片在下方编辑设定图提示词与音色。
 */
import { computed, ref } from "vue";
import { assetImageNames, assetTabs, kindNames } from "./studioConstants";
import type { studioAsset } from "./studioApi";
import type { studioStore } from "./useStudio";

const props = defineProps<{ studio: studioStore }>();
const studio = props.studio;

const activeTab = ref<string>("character");
const keyword = ref("");
const selectedId = ref("");

/** 当前页签对应的资产类型，非资产页签为空串 */
const currentKind = computed(() => assetTabs.find((t) => t.key === activeTab.value)?.kind || "");
const allAssets = computed(() => studio.board.value?.assets || []);
/** 当前类型下按关键词过滤的资产 */
const visibleAssets = computed(() =>
  allAssets.value.filter((a) => a.kind === currentKind.value && a.name.includes(keyword.value)),
);
const incompleteOfKind = computed(() => visibleAssets.value.filter((a) => !a.image));
const selectedAsset = computed(() => allAssets.value.find((a) => a.id === selectedId.value));

/** 页签计数：资产类数资产，视频数已生成镜头，音频数已配音镜头，文本为剧本 1 份 */
function tabCount(key: string): number {
  const tab = assetTabs.find((t) => t.key === key);
  if (tab?.kind) return allAssets.value.filter((a) => a.kind === tab.kind).length;
  if (key === "text") return studio.board.value ? 1 : 0;
  if (key === "video") return studio.timeline.value.filter((t) => t.sh.aiVideo).length;
  if (key === "audio") return studio.timeline.value.filter((t) => t.sh.voiceStatus).length;
  return 0;
}

/** 第一个角色标「主角」（照即梦卡片左上角蓝标） */
function isLead(asset: studioAsset) {
  return asset.kind === "character" && allAssets.value.find((a) => a.kind === "character")?.id === asset.id;
}

/** 非资产页签的内容清单 */
const otherItems = computed<string[]>(() => {
  if (activeTab.value === "text") return studio.board.value ? ["剧本"] : [];
  if (activeTab.value === "image") return allAssets.value.filter((a) => a.image).map((a) => `${a.name}形象图`);
  if (activeTab.value === "video") return studio.timeline.value.filter((t) => t.sh.aiVideo).map((t) => `${t.sh.id} 片段`);
  if (activeTab.value === "audio") return studio.timeline.value.filter((t) => t.sh.voiceStatus).map((t) => `${t.sh.id} 配音`);
  return [];
});
const otherIcon = computed(() => ({ text: "📄", image: "🖼", video: "🎬", audio: "🔊", director3d: "🎥", editor: "🎞" } as Record<string, string>)[activeTab.value] || "📁");
const emptyText = computed(() =>
  activeTab.value === "director3d" ? "3D导演台为后期项，尚未接入" : "暂无内容，生成后会出现在这里",
);

/** 手动新增资产（名称+类型走浏览器 prompt，简单够用） */
async function addAsset() {
  const name = prompt("资产名");
  if (!name) return;
  const kind = prompt("类型 character/scene/prop", currentKind.value || "character");
  await studio.addAsset(name, kind || "character");
}

/** 底部条：确认资产阶段后进入分集视频（照即梦流程顺序） */
async function goEpisodes() {
  await studio.confirmStage("assets");
  studio.page.value = "episodes";
}
</script>

<style scoped>
.assetPage { height: 100%; overflow-y: auto; padding-right: 6px; }
.assetPage h2 { margin: 4px 0 12px; font-size: 22px; }
.assetTabs { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-bottom: 12px; }
.assetTabs > button { background: transparent; color: #bbb; border: 0; border-radius: 999px; padding: 6px 14px; cursor: pointer; }
.assetTabs > button.active { background: #2c2f38; color: #fff; }
.tabSpacer { flex: 1; }
.searchInput { width: 110px; }
.banner { display: flex; align-items: center; justify-content: space-between; gap: 10px; background: #24262e; border-radius: 10px; padding: 12px 16px; margin-bottom: 14px; }
.warnText { color: #ff8a3d; }
.assetGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 14px; }
.assetCard { position: relative; cursor: pointer; }
.assetCard img { width: 100%; height: 150px; object-fit: contain; background: #fff; border-radius: 10px; }
.assetCard.selected img, .assetCard.selected .assetPlaceholder { outline: 2px solid #3b6fe0; }
.assetPlaceholder { height: 150px; background: #1c1e24; border-radius: 10px; display: flex; align-items: center; justify-content: center; font-size: 28px; color: #555b66; }
.leadBadge { position: absolute; top: 8px; left: 8px; background: #2f7de1; color: #fff; font-size: 11px; border-radius: 4px; padding: 2px 6px; z-index: 1; }
.assetName { margin-top: 8px; font-weight: 600; }
.small { font-size: 12px; margin-top: 2px; }
.assetEditor { background: #1c1e24; border-radius: 10px; padding: 14px; margin-top: 16px; }
.assetEditor h3 { margin: 0 0 6px; }
.editorActions { display: flex; gap: 8px; align-items: center; }
.bottomBar { display: flex; align-items: center; gap: 8px; justify-content: flex-end; background: #1c1e24; border-radius: 999px; padding: 8px 14px; margin-top: 16px; position: sticky; bottom: 0; }
.bottomBar .hint { margin-right: auto; }
</style>
