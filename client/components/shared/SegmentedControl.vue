<template>
  <div class="cm-segmented" role="radiogroup" :aria-label="label || undefined">
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      role="radio"
      :aria-checked="modelValue === option.value"
      :class="{ 'is-active': modelValue === option.value }"
      @click="$emit('update:modelValue', option.value)"
    >{{ option.label }}</button>
  </div>
</template>
<script lang="ts">
import { defineComponent, type PropType } from 'vue'

export interface SegmentedOption {
  value: string
  label: string
}

export default defineComponent({
  name: 'SegmentedControl',
  props: {
    modelValue: { type: String, required: true },
    options: { type: Array as PropType<readonly SegmentedOption[]>, required: true },
    label: { type: String, default: '' },
  },
  emits: ['update:modelValue'],
})
</script>
