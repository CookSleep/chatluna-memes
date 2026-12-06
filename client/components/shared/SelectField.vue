<template><div ref="container" class="cm-select"></div></template>
<script lang="ts">
import { defineComponent, onBeforeUnmount, onMounted, ref, watchEffect, type PropType } from 'vue'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SelectControl, type SelectOption } from './SelectControl'
import '../../styles/select.css'

export type SelectFieldOption = SelectOption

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
  setup(props, { emit }) {
    const container = ref<HTMLDivElement>()
    let root: Root | undefined

    onMounted(() => {
      root = createRoot(container.value!)
      watchEffect(() => root?.render(createElement(SelectControl, {
        value: props.modelValue,
        label: props.label,
        options: props.options,
        placeholder: props.placeholder,
        searchable: props.searchable,
        disabled: props.disabled,
        noMatchText: props.noMatchText,
        onChange: (value: string) => emit('update:modelValue', value),
      })))
    })

    onBeforeUnmount(() => queueMicrotask(() => root?.unmount()))

    return { container }
  },
})
</script>
