<template>
  <!-- 右侧常驻 Agent（照即梦截图）：推进消息 + 单选选项卡 + 提交 + 底部输入 -->
  <aside class="agentPanel">
    <header class="agentHead">
      <b>{{ studio.projectName.value }}</b>
      <span class="hint">▾</span>
    </header>
    <div class="agentScroll" @wheel.stop>
      <p v-for="(line, i) in studio.agentLog.value" :key="i" class="agentMsg">{{ line }}</p>
      <p v-if="!studio.agentLog.value.length" class="agentMsg">
        说一个剧情，我从剧本、资产、分镜到成片全程推进，每步等你确认。
      </p>
      <!-- 八阶段门禁状态 -->
      <div class="stageList">
        <div v-for="stage in stageOrder" :key="stage" class="stageRow">
          <span>{{ stageNames[stage] }}</span>
          <span :class="stageClass(stage)">{{ stageText(stage) }}</span>
        </div>
      </div>
      <!-- 推进选项卡：单选 + 说明 + 提交（照即梦） -->
      <section class="optionCard">
        <div class="optionHead">推进 ▾</div>
        <p class="optionQuestion">{{ optionQuestion }}</p>
        <label
          v-for="option in studio.agentOptions.value"
          :key="option.key"
          class="optionItem"
          :class="{ selected: studio.selectedOption.value === option.key }"
        >
          <input v-model="studio.selectedOption.value" type="radio" :value="option.key" />
          <span>
            <b>{{ option.title }}</b>
            <small>{{ option.desc }}</small>
          </span>
        </label>
        <button class="btnPrimary submitBtn" @click="studio.submitAgentOption">提交</button>
      </section>
      <!-- 单镜编辑：选中镜头后出现（人工干预入口） -->
      <section v-if="studio.currentShot.value" class="shotEditor">
        <h3>单镜编辑 · {{ studio.currentShot.value.id }}</h3>
        <label>画面</label>
        <textarea v-model="studio.currentShot.value.line" rows="3"></textarea>
        <label>对白（配音）</label>
        <textarea v-model="studio.currentShot.value.dialogue" rows="2"></textarea>
        <label>景别</label>
        <select v-model="studio.currentShot.value.shotType">
          <option v-for="x in shotTypeOptions" :key="x">{{ x }}</option>
        </select>
        <label>运镜</label>
        <select v-model="studio.currentShot.value.camera">
          <option v-for="x in cameraOptions" :key="x">{{ x }}</option>
        </select>
        <label>表情</label>
        <input v-model="studio.currentShot.value.expression" />
        <label>姿势</label>
        <input v-model="studio.currentShot.value.pose" />
        <label>时长秒</label>
        <input v-model.number="studio.currentShot.value.durationSec" type="number" step="0.5" />
        <label>路线</label>
        <select v-model="studio.currentShot.value.route">
          <option value="shadiao">沙雕</option>
          <option value="ai">AI</option>
        </select>
        <label class="checkRow"><input v-model="studio.currentShot.value.keyShot" type="checkbox" /> 关键镜（样片先行）</label>
        <label>绑定资产</label>
        <div>
          <label v-for="asset in studio.board.value?.assets || []" :key="asset.id" class="checkRow inline">
            <input v-model="studio.currentShot.value.assetRefs" type="checkbox" :value="asset.id" />@{{ asset.name }}
          </label>
        </div>
        <label>AI提示词</label>
        <textarea v-model="studio.currentShot.value.aiPrompt" rows="3"></textarea>
        <p class="editorActions">
          <button class="btnPrimary" @click="studio.generateShotAi">AI生成/重生成本镜</button>
          <button class="btnGhost" @click="studio.saveShot">保存（标 stale）</button>
          <button class="btnGhost" @click="studio.deleteShot">删镜</button>
        </p>
      </section>
    </div>
    <!-- 底部输入（照即梦：技能/模型/@ + 发送） -->
    <footer class="agentInputBox">
      <textarea
        v-model="studio.agentInput.value"
        rows="3"
        :placeholder="agentInputPlaceholder"
        @keydown.enter.exact.prevent="studio.sendAgentInput"
      ></textarea>
      <div class="inputTools">
        <button class="toolBtn" title="添加参考">+</button>
        <button class="toolBtn">⚒ 技能</button>
        <button class="toolBtn">🧠 模型</button>
        <button class="toolBtn" title="添加素材">@</button>
        <span class="headSpacer"></span>
        <button class="sendBtn" @click="studio.sendAgentInput">↑</button>
      </div>
      <p class="aiNote">以上内容由 AI 生成</p>
    </footer>
  </aside>
</template>

<script setup lang="ts">
/**
 * Agent 面板组件：右侧常驻栏。
 * 上半是推进消息与八阶段状态，中部是即梦式单选推进卡，
 * 选中镜头时下方出现单镜编辑，底部是技能/模型/@ 输入框。
 * 所有动作走 useStudio，本组件只做展示与收集选择。
 */
import { computed } from "vue";
import { agentInputPlaceholder, cameraOptions, shotTypeOptions, stageNames, stageOrder } from "./studioConstants";
import type { studioStore } from "./useStudio";

const props = defineProps<{ studio: studioStore }>();
const studio = props.studio;

/** 推进卡的问题文案：围绕下一个未确认阶段 */
const optionQuestion = computed(() => {
  const stage = studio.nextStage.value;
  if (!stage) return "全部阶段已确认，下一步？";
  return `「${stageNames[stage]}」待推进，下一步？`;
});

function stageText(stage: string) {
  const status = studio.board.value?.stages?.[stage]?.status;
  return status === "confirmed" ? "已确认" : status === "stale" ? "待重跑" : "待确认";
}
function stageClass(stage: string) {
  const status = studio.board.value?.stages?.[stage]?.status;
  return status === "confirmed" ? "okText" : status === "stale" ? "staleText" : "hint";
}
</script>

<style scoped>
.agentPanel { width: 340px; flex: none; display: flex; flex-direction: column; background: #1c1e24; border-radius: 12px; min-height: 0; }
.agentHead { display: flex; gap: 6px; align-items: center; padding: 14px 16px 8px; }
.agentScroll { flex: 1; overflow-y: auto; padding: 0 16px; min-height: 0; }
.agentMsg { line-height: 1.6; color: #ddd; }
.stageList { background: #24262e; border-radius: 10px; padding: 10px 14px; margin: 12px 0; }
.stageRow { display: flex; justify-content: space-between; padding: 3px 0; }
.okText { color: #5fd35f; }
.staleText { color: #ffb02e; }
.optionCard { background: #24262e; border-radius: 12px; padding: 14px; margin-bottom: 14px; }
.optionHead { font-weight: 700; margin-bottom: 8px; }
.optionQuestion { font-weight: 600; line-height: 1.5; }
.optionItem { display: flex; gap: 10px; align-items: flex-start; border: 1px solid #3a3f4a; border-radius: 10px; padding: 12px; margin: 8px 0; cursor: pointer; }
.optionItem.selected { border-color: #fff; }
.optionItem small { display: block; color: #8a919e; margin-top: 4px; line-height: 1.5; }
.submitBtn { margin-top: 6px; padding: 8px 22px; }
.shotEditor { background: #24262e; border-radius: 12px; padding: 14px; margin-bottom: 14px; }
.shotEditor h3 { margin: 0 0 6px; }
.checkRow { display: block; color: #e8e8e8; }
.checkRow.inline { display: inline-block; margin: 2px 8px 2px 0; }
.editorActions { display: flex; gap: 6px; flex-wrap: wrap; }
.agentInputBox { padding: 10px 14px 6px; }
.agentInputBox textarea { width: 100%; background: #24262e; border-radius: 12px; padding: 12px; }
.inputTools { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
.toolBtn { background: transparent; color: #ccc; border: 0; cursor: pointer; padding: 6px 8px; }
.headSpacer { flex: 1; }
.sendBtn { width: 34px; height: 34px; border-radius: 50%; border: 0; background: #3a3f4a; color: #fff; cursor: pointer; font-size: 16px; }
.aiNote { text-align: center; color: #666d7a; font-size: 11px; margin: 6px 0 2px; }
</style>
