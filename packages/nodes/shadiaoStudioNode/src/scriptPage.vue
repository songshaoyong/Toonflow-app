<template>
  <!-- 剧本页（照即梦截图）：左目录 + 中剧本正文区 + 底部确认条 -->
  <div class="scriptPage">
    <aside class="catalog">
      <div class="catalogHead">目录</div>
      <button class="catalogItem active">📖 剧本</button>
      <div class="catalogHint">共 {{ episodeCount }} 集</div>
      <button v-for="n in episodeList" :key="n" class="catalogItem" @click="currentEpisode = n">
        第 {{ n }} 集
      </button>
    </aside>
    <main class="scriptMain" @wheel.stop>
      <h2>剧本</h2>
      <p class="hint">剧本累计生成 {{ scriptChars }} 字 · 来源 {{ studio.board.value?.script.source || "规则版" }}</p>
      <div class="scriptTabs">
        <button
          v-for="tab in scriptTabs"
          :key="tab.key"
          :class="{ active: activeTab === tab.key }"
          @click="activeTab = tab.key"
        >
          {{ tab.label }}
        </button>
      </div>
      <template v-if="studio.board.value">
        <div class="episodeHead">▾ 共 {{ episodeCount }} 集</div>
        <div class="episodeHead">▾ {{ currentEpisode }}. 第 {{ currentEpisode }} 集</div>
        <textarea v-model="studio.board.value.script[activeTab]" class="scriptText" rows="18"></textarea>
      </template>
      <p v-else class="hint">先在右侧 Agent 输入剧情生成剧本</p>
      <div class="bottomBar">
        <span class="hint">剧本确认后，可以继续生成资产素材</span>
        <button class="btnGhost" @click="studio.generateScript">Agent重写</button>
        <button class="btnGhost" @click="studio.saveScript">保存剧本</button>
        <button class="btnPrimary" @click="goAssets">回到资产页</button>
      </div>
    </main>
  </div>
</template>

<script setup lang="ts">
/**
 * 剧本页组件：故事设定 / 分集大纲 / 剧本正文 / 剧本医生四页签，
 * 左侧集目录。只负责展示与编辑回传，保存动作走 useStudio。
 */
import { computed, ref } from "vue";
import { scriptTabs } from "./studioConstants";
import type { studioStore } from "./useStudio";

const props = defineProps<{ studio: studioStore }>();
const studio = props.studio;

const activeTab = ref<(typeof scriptTabs)[number]["key"]>("body");
const currentEpisode = ref(1);

/** 总集数来自项目设置，目录最多列 20 集避免撑爆 */
const episodeCount = computed(() => studio.board.value?.settings.episodes || 1);
const episodeList = computed(() => Array.from({ length: Math.min(episodeCount.value, 20) }, (_, i) => i + 1));
/** 剧本总字数（照即梦「剧本累计生成 N 字」） */
const scriptChars = computed(() => {
  const script = studio.board.value?.script;
  if (!script) return 0;
  return scriptTabs.reduce((n, tab) => n + (script[tab.key]?.length || 0), 0);
});

/** 底部条：保存并确认剧本阶段后跳资产页（照即梦流程顺序） */
async function goAssets() {
  await studio.saveScript();
  await studio.confirmStage("script");
  studio.page.value = "assets";
}
</script>

<style scoped>
.scriptPage { display: flex; height: 100%; min-height: 0; }
.catalog { width: 180px; flex: none; background: #1c1e24; border-radius: 10px; padding: 12px; margin-right: 12px; overflow-y: auto; }
.catalogHead { font-weight: 700; margin-bottom: 10px; }
.catalogItem { display: block; width: 100%; text-align: left; background: transparent; color: #ccc; border: 0; border-radius: 6px; padding: 7px 10px; cursor: pointer; }
.catalogItem.active { background: #2c2f38; color: #fff; }
.catalogHint { color: #8a919e; font-size: 12px; margin: 10px 0 4px; }
.scriptMain { flex: 1; overflow-y: auto; min-width: 0; padding-right: 6px; }
.scriptMain h2 { margin: 4px 0; font-size: 22px; }
.scriptTabs { display: flex; gap: 6px; margin: 14px 0; }
.scriptTabs button { background: transparent; color: #ccc; border: 0; border-radius: 999px; padding: 6px 16px; cursor: pointer; }
.scriptTabs button.active { background: #2c2f38; color: #fff; }
.episodeHead { font-weight: 600; margin: 10px 0 6px; }
.scriptText { width: 100%; line-height: 1.7; }
.bottomBar { display: flex; align-items: center; gap: 8px; justify-content: flex-end; background: #1c1e24; border-radius: 999px; padding: 8px 14px; margin-top: 14px; position: sticky; bottom: 0; }
.bottomBar .hint { margin-right: auto; }
</style>
