<template>
  <section v-if="configDraft" id="cm-config-thumbnail" class="cm-card cm-config-section">
    <header class="cm-config-head">
      <span class="cm-config-icon"><Icon name="image" /></span>
      <div class="cm-config-heading">
        <h3>发送缩略图</h3>
        <p class="cm-hint">用于解决部分平台无法以小尺寸显示表情包的问题。开启后，按下方名单规则对对应 Bot 发图时自动缩放，其他 Bot 与管理页预览仍保持原图。</p>
      </div>
      <SwitchToggle v-model="configDraft.thumbnailEnabled" label="启用按 Bot 发送缩略图" />
    </header>

    <div class="cm-config-body" :class="{ 'is-off': !configDraft.thumbnailEnabled }">
      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>缩略图最大边长</label>
          <p>长边超过此尺寸时等比缩放，GIF 动图保持原样。</p>
        </div>
        <div class="cm-setting-control">
          <SettingNumber
            v-model="configDraft.thumbnailMaxSize"
            unit="px"
            label="缩略图最大边长（px）"
            :min="rules.thumbnailMaxSize.min"
            :max="rules.thumbnailMaxSize.max"
            :error="configErrors.thumbnailMaxSize"
            wide
          />
          <p v-if="configErrors.thumbnailMaxSize" class="cm-field-error">{{ configErrors.thumbnailMaxSize }}</p>
        </div>
      </div>

      <div class="cm-setting">
        <div class="cm-setting-text">
          <label>名单模式</label>
          <p v-if="configDraft.thumbnailFilterMode === 'whitelist'">只对下方名单中的 Bot 发送缩略图；名单为空时不会对任何 Bot 生效。</p>
          <p v-else>对所有 Bot 发送缩略图，排除下方名单中的 Bot；名单为空时对全部 Bot 生效。</p>
        </div>
        <div class="cm-setting-control">
          <SegmentedControl v-model="configDraft.thumbnailFilterMode" :options="filterModeOptions" label="名单模式" />
        </div>
      </div>

      <div class="cm-setting is-block">
        <div class="cm-setting-text">
          <div class="cm-setting-head">
            <label for="cm-cfg-thumbnail-bots">{{ configDraft.thumbnailFilterMode === 'whitelist' ? '白名单 Bot' : '黑名单 Bot' }}</label>
            <button
              v-if="configDraft.thumbnailBotList.length"
              type="button"
              class="cm-btn is-small is-ghost"
              @click="configDraft.thumbnailBotList = []"
            >清空（{{ configDraft.thumbnailBotList.length }}）</button>
          </div>
          <p>支持平台名（如 <code>qq</code>）、Bot ID 或 <code>平台:BotID</code>（如 <code>qq:123456</code>）。<br />按回车添加，支持用逗号、空格或换行一次粘贴多个。</p>
        </div>
        <div class="cm-setting-control">
          <div
            class="cm-chip-box"
            :class="{ 'is-invalid': configErrors.thumbnailBotList }"
            @click="$event.target === $event.currentTarget && thumbnailBotInputEl?.focus()"
          >
            <span v-for="entry in configDraft.thumbnailBotList" :key="entry" class="cm-tag is-alias is-removable cm-mono">
              <span class="cm-tag-text" :title="entry">{{ entry }}</span>
              <button type="button" title="移除" @click.stop="removeThumbnailBot(entry)">×</button>
            </span>
            <input
              id="cm-cfg-thumbnail-bots"
              ref="thumbnailBotInputEl"
              v-model="thumbnailBotInput"
              class="cm-chip-input cm-mono"
              :placeholder="configDraft.thumbnailBotList.length ? '继续添加…' : '输入平台名（如 qq）、Bot ID 或 platform:BotID 后按回车添加'"
              spellcheck="false"
              autocomplete="off"
              @keydown.enter.prevent="$event.isComposing || commitThumbnailBotInput()"
              @paste="onPasteThumbnailBots"
            />
            <button
              v-if="thumbnailBotInput.trim()"
              type="button"
              class="cm-btn is-small is-soft"
              @click.stop="commitThumbnailBotInput()"
            >添加</button>
          </div>
          <p v-if="configErrors.thumbnailBotList" class="cm-field-error">{{ configErrors.thumbnailBotList }}</p>
          <p v-else-if="configDraft.thumbnailFilterMode === 'whitelist' && !configDraft.thumbnailBotList.length" class="cm-hint">当前白名单为空，缩略图不会对任何 Bot 生效。</p>
        </div>
      </div>
    </div>
  </section>
</template>
<script lang="ts">
import { defineComponent, ref } from 'vue'
import Icon from '../../shared/Icon.vue'
import SegmentedControl from '../../shared/SegmentedControl.vue'
import SwitchToggle from '../../shared/SwitchToggle.vue'
import SettingNumber from './SettingNumber.vue'
import { useDashboardContext } from '../../../composables/dashboardContext'
import { NUMBER_RULES } from '../../../../src/settings'

const filterModeOptions = [
  { value: 'whitelist', label: '白名单' },
  { value: 'blacklist', label: '黑名单' },
] as const

export default defineComponent({
  name: 'ThumbnailSettingsSection',
  components: { Icon, SegmentedControl, SwitchToggle, SettingNumber },
  setup() {
    const { configDraft, configErrors, thumbnailBotInput, commitThumbnailBotInput } = useDashboardContext()
    const thumbnailBotInputEl = ref<HTMLInputElement | null>(null)

    function onPasteThumbnailBots(event: ClipboardEvent) {
      const text = event.clipboardData?.getData('text') || ''
      if (!/[\s,，;；]/.test(text.trim())) return
      event.preventDefault()
      const el = thumbnailBotInputEl.value
      const current = thumbnailBotInput.value
      const start = el?.selectionStart ?? current.length
      const end = el?.selectionEnd ?? current.length
      const combined = current.slice(0, start) + text + current.slice(end)
      if (!commitThumbnailBotInput(combined)) thumbnailBotInput.value = combined
    }

    function removeThumbnailBot(entry: string) {
      const draft = configDraft.value
      if (!draft) return
      draft.thumbnailBotList = draft.thumbnailBotList.filter((item) => item !== entry)
    }

    return {
      configDraft,
      configErrors,
      thumbnailBotInput,
      commitThumbnailBotInput,
      filterModeOptions,
      rules: NUMBER_RULES,
      thumbnailBotInputEl,
      onPasteThumbnailBots,
      removeThumbnailBot,
    }
  },
})
</script>
