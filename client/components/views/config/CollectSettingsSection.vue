<template>
  <section v-if="configDraft" id="cm-config-collect" class="cm-card cm-config-section">
    <header class="cm-config-head">
      <span class="cm-config-icon"><Icon name="inbox" /></span>
      <div class="cm-config-heading">
        <h3>自动收集</h3>
        <p class="cm-hint">监听群聊中的表情包或图片，满足条件后放进待审区，由你确认后再归档。</p>
      </div>
      <SwitchToggle v-model="configDraft.autoCollect" label="自动收集群聊图片" />
    </header>

    <div class="cm-config-body" :class="{ 'is-off': !configDraft.autoCollect }">
      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>图片收集范围</label>
          <p v-if="configDraft.autoCollectScope === 'stickers'">只收集群聊中的表情包（忽略普通图片）。</p>
          <p v-else>收集群聊中的所有图片。</p>
        </div>
        <div class="cm-setting-control">
          <SegmentedControl v-model="configDraft.autoCollectScope" :options="collectScopeOptions" label="图片收集范围" />
        </div>
      </div>

      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>触发条件</label>
          <p>在同一个群里统计，设为 1 次时收到{{ configDraft.autoCollectScope === 'all' ? '图片' : '表情包' }}即收集；已在表情包或待审区里的不会重复收集。</p>
        </div>
        <div class="cm-setting-control">
          <div class="cm-setting-inline">
            <SettingNumber v-model="configDraft.emojiFrequencyWindowMinutes" unit="分钟内" label="统计窗口（分钟）" :min="rules.emojiFrequencyWindowMinutes.min" :max="rules.emojiFrequencyWindowMinutes.max" :error="configErrors.emojiFrequencyWindowMinutes" />
            <span>出现</span>
            <SettingNumber v-model="configDraft.emojiFrequencyThreshold" unit="次" label="出现次数" :min="rules.emojiFrequencyThreshold.min" :max="rules.emojiFrequencyThreshold.max" :error="configErrors.emojiFrequencyThreshold" />
          </div>
          <p v-if="configErrors.emojiFrequencyWindowMinutes || configErrors.emojiFrequencyThreshold" class="cm-field-error">
            {{ configErrors.emojiFrequencyWindowMinutes ? `统计窗口${configErrors.emojiFrequencyWindowMinutes}` : `出现次数${configErrors.emojiFrequencyThreshold}` }}
          </p>
        </div>
      </div>

      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>图片体积</label>
          <p>QQ 表情多在 5~40 KB，下限设得太高会漏掉大部分表情。</p>
        </div>
        <div class="cm-setting-control">
          <div class="cm-setting-inline">
            <SettingNumber v-model="configDraft.minEmojiSize" unit="KB" label="最小体积（KB）" :min="rules.minEmojiSize.min" :max="rules.minEmojiSize.max" :error="configErrors.minEmojiSize" />
            <span>到</span>
            <SettingNumber v-model="configDraft.maxEmojiSize" unit="MB" label="最大体积（MB）" :min="rules.maxEmojiSize.min" :max="rules.maxEmojiSize.max" :error="configErrors.maxEmojiSize" />
          </div>
          <p v-if="sizeError" class="cm-field-error">{{ sizeError }}</p>
        </div>
      </div>

      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>每群每日上限</label>
          <p>防止刷屏时待审区被塞满，按自然日计数。</p>
        </div>
        <div class="cm-setting-control">
          <SettingNumber v-model="configDraft.groupAutoCollectLimit" unit="张" label="每群每日上限" :min="rules.groupAutoCollectLimit.min" :max="rules.groupAutoCollectLimit.max" :error="configErrors.groupAutoCollectLimit" />
          <p v-if="configErrors.groupAutoCollectLimit" class="cm-field-error">{{ configErrors.groupAutoCollectLimit }}</p>
        </div>
      </div>

      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>名单模式</label>
          <p v-if="configDraft.autoCollectFilterMode === 'blacklist'">收集所有群聊，排除下方名单中的会话；名单为空时收集全部群聊。</p>
          <p v-else>只收集下方名单中的会话；名单为空时不会收集任何群聊。</p>
        </div>
        <div class="cm-setting-control">
          <SegmentedControl v-model="configDraft.autoCollectFilterMode" :options="filterModeOptions" label="名单模式" />
        </div>
      </div>

      <div class="cm-setting is-block">
        <div class="cm-setting-text">
          <div class="cm-setting-head">
            <label for="cm-cfg-collect-sessions">{{ configDraft.autoCollectFilterMode === 'whitelist' ? '白名单会话' : '黑名单会话' }}</label>
            <button
              v-if="configDraft.autoCollectSessionList.length"
              type="button"
              class="cm-btn is-small is-ghost"
              @click="configDraft.autoCollectSessionList = []"
            >清空（{{ configDraft.autoCollectSessionList.length }}）</button>
          </div>
          <p>填写群号或频道 ID，多平台可写成 <code>平台:ID</code>（如 <code>onebot:123456789</code>）。<br />按回车添加，支持用逗号、空格或换行一次粘贴多个。</p>
        </div>
        <div class="cm-setting-control">
          <div
            class="cm-chip-box"
            :class="{ 'is-invalid': configErrors.autoCollectSessionList }"
            @click="$event.target === $event.currentTarget && collectSessionInputEl?.focus()"
          >
            <span v-for="sessionId in configDraft.autoCollectSessionList" :key="sessionId" class="cm-tag is-alias is-removable cm-mono">
              <span class="cm-tag-text" :title="sessionId">{{ sessionId }}</span>
              <button type="button" title="移除" @click.stop="removeCollectSession(sessionId)">×</button>
            </span>
            <input
              id="cm-cfg-collect-sessions"
              ref="collectSessionInputEl"
              v-model="collectSessionInput"
              class="cm-chip-input cm-mono"
              :placeholder="configDraft.autoCollectSessionList.length ? '继续添加…' : '输入群号或频道 ID 后按回车添加'"
              spellcheck="false"
              autocomplete="off"
              @keydown.enter.prevent="$event.isComposing || commitCollectSessionInput()"
              @paste="onPasteCollectSessions"
            />
            <button
              v-if="collectSessionInput.trim()"
              type="button"
              class="cm-btn is-small is-soft"
              @click.stop="commitCollectSessionInput()"
            >添加</button>
          </div>
          <p v-if="configErrors.autoCollectSessionList" class="cm-field-error">{{ configErrors.autoCollectSessionList }}</p>
          <p v-else-if="configDraft.autoCollectFilterMode === 'whitelist' && !configDraft.autoCollectSessionList.length" class="cm-hint">当前白名单为空，自动收集不会生效。</p>
        </div>
      </div>
    </div>
  </section>
</template>
<script lang="ts">
import { computed, defineComponent, ref } from 'vue'
import Icon from '../../shared/Icon.vue'
import SegmentedControl from '../../shared/SegmentedControl.vue'
import SwitchToggle from '../../shared/SwitchToggle.vue'
import SettingNumber from './SettingNumber.vue'
import { useDashboardContext } from '../../../composables/dashboardContext'
import { NUMBER_RULES } from '../../../../src/settings'

const collectScopeOptions = [
  { value: 'stickers', label: '表情包' },
  { value: 'all', label: '所有图片' },
] as const

const filterModeOptions = [
  { value: 'blacklist', label: '黑名单' },
  { value: 'whitelist', label: '白名单' },
] as const

export default defineComponent({
  name: 'CollectSettingsSection',
  components: { Icon, SegmentedControl, SwitchToggle, SettingNumber },
  setup() {
    const { configDraft, configErrors, collectSessionInput, commitCollectSessionInput } = useDashboardContext()
    const collectSessionInputEl = ref<HTMLInputElement | null>(null)

    const sizeError = computed(() => {
      const minErr = configErrors.value.minEmojiSize
      if (minErr) return minErr.startsWith('最小体积') ? minErr : `最小体积${minErr}`
      const maxErr = configErrors.value.maxEmojiSize
      if (maxErr) return `最大体积${maxErr}`
      return ''
    })

    function onPasteCollectSessions(event: ClipboardEvent) {
      const text = event.clipboardData?.getData('text') || ''
      if (!/[\s,，;；]/.test(text.trim())) return
      event.preventDefault()
      const el = collectSessionInputEl.value
      const current = collectSessionInput.value
      const start = el?.selectionStart ?? current.length
      const end = el?.selectionEnd ?? current.length
      const combined = current.slice(0, start) + text + current.slice(end)
      if (!commitCollectSessionInput(combined)) collectSessionInput.value = combined
    }

    function removeCollectSession(sessionId: string) {
      const draft = configDraft.value
      if (!draft) return
      draft.autoCollectSessionList = draft.autoCollectSessionList.filter((item) => item !== sessionId)
    }

    return {
      configDraft,
      configErrors,
      collectSessionInput,
      commitCollectSessionInput,
      collectScopeOptions,
      filterModeOptions,
      rules: NUMBER_RULES,
      collectSessionInputEl,
      sizeError,
      onPasteCollectSessions,
      removeCollectSession,
    }
  },
})
</script>
