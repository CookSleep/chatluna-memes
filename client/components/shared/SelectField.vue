<template>
  <el-select
    class="cm-select"
    :model-value="modelValue"
    :aria-label="label || undefined"
    :placeholder="placeholder || undefined"
    :filterable="searchable"
    :disabled="disabled"
    :no-match-text="noMatchText || undefined"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <el-option v-for="option in options" :key="option.value" :value="option.value" :label="option.label">
      <span v-if="option.badge" class="cm-model-option">
        <span class="cm-truncate">{{ option.label }}</span>
        <span class="cm-badge" :class="option.badgeTone ? `is-${option.badgeTone}` : 'is-accent'">{{ option.badge }}</span>
      </span>
      <span v-else>{{ option.label }}</span>
    </el-option>
  </el-select>
</template>
<script lang="ts">
import { defineComponent, type PropType } from 'vue'

export interface SelectFieldOption {
  value: string
  label: string
  badge?: string
  badgeTone?: 'accent' | 'warning'
}

export default defineComponent({
  name: 'SelectField',
  props: {
    modelValue: { type: String, required: true },
    options: { type: Array as PropType<readonly SelectFieldOption[]>, required: true },
    label: { type: String, default: '' },
    placeholder: { type: String, default: '' },
    searchable: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    noMatchText: { type: String, default: '' },
  },
  emits: ['update:modelValue'],
})
</script>
