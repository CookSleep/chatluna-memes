<template>
  <section class="cm-gallery">
    <div class="cm-toolbar">
      <div class="cm-segmented is-filter">
        <button type="button" :class="{ 'is-active': currentGalleryTab === 'all' }" @click="currentGalleryTab = 'all'">
          全部 <span>{{ currentCollectionTotalCount }}</span>
        </button>
        <button type="button" :class="{ 'is-active': currentGalleryTab === 'local' }" @click="currentGalleryTab = 'local'">
          本地 <span>{{ currentCollection.localCount }}</span>
        </button>
        <button type="button" :class="{ 'is-active': currentGalleryTab === 'external' }" @click="currentGalleryTab = 'external'">
          外链 <span>{{ currentCollection.linkCount }}</span>
        </button>
      </div>
      <label class="cm-search">
        <Icon name="search" />
        <input v-model="gallerySearch" placeholder="搜索文件名、标签或别名" />
      </label>
      <div class="cm-toolbar-end">
        <SelectField v-model="galleryFilter" :options="galleryFilterOptions" label="筛选" class="is-narrow" />
        <SelectField v-model="gallerySort" :options="gallerySortOptions" label="排序" class="is-narrow" />
        <div class="cm-segmented is-icon">
          <button type="button" :class="{ 'is-active': galleryViewMode === 'grid' }" title="网格" @click="galleryViewMode = 'grid'"><Icon name="grid" /></button>
          <button type="button" :class="{ 'is-active': galleryViewMode === 'list' }" title="列表" @click="galleryViewMode = 'list'"><Icon name="list" /></button>
        </div>
      </div>
    </div>

    <div v-if="!currentCollection.totalCount" class="cm-empty is-dashed" @click="triggerFileInput">
      <div class="cm-empty-icon"><Icon name="upload" /></div>
      <h3>这个表情包还是空的</h3>
      <p>点击这里选择图片，或者直接把图片拖进页面。</p>
    </div>
    <div v-else-if="!galleryItems.length" class="cm-empty is-compact">
      <h3>没有匹配的图片</h3>
      <p>换个关键词或筛选条件试试。</p>
    </div>

    <template v-else>
      <div :class="['cm-image-grid', { 'is-list': galleryViewMode === 'list', 'is-selecting': selectedImages.length }]">
        <article
          v-for="item in galleryItems"
          :key="item.id"
          class="cm-image-card"
          :class="{
            'is-selected': isImageSelected(item.value),
            'is-menu-open': activeCardMenu === item.value,
          }"
          @click="handleGalleryItemClick(item, $event)"
        >
          <div class="cm-image-thumb" :title="selectedImages.length ? '点击切换选择' : '点击查看原图'">
            <img v-if="!brokenImages.has(item.id)" :src="item.src" loading="lazy" alt="" referrerpolicy="no-referrer" @error="brokenImages.add(item.id)" />
            <span v-else class="cm-thumb-fallback" :title="crossOriginHint"><Icon name="imageOff" />无法预览</span>
            <span class="cm-badge is-floating">{{ item.type === 'external' ? '外链' : getImageExtension(item.value) }}</span>
          </div>
          <button
            type="button"
            class="cm-check"
            :class="{ 'is-checked': isImageSelected(item.value) }"
            :aria-pressed="isImageSelected(item.value)"
            :title="isImageSelected(item.value) ? '取消选择' : '选择（也可以 Ctrl / ⌘ + 点击图片）'"
            @click.stop="handleGalleryItemClick(item, { ctrlKey: true, shiftKey: $event.shiftKey })"
          >
            <span v-if="getImageSelectionIndex(item.value)">{{ getImageSelectionIndex(item.value) }}</span>
            <Icon v-else name="check" />
          </button>
          <div class="cm-image-info">
            <div class="cm-image-name" :title="item.label">{{ item.label }}</div>
            <TagRow v-if="item.type === 'local' && getImageTags(item.value).length" :tags="getImageTags(item.value)" />
            <div v-else-if="item.type === 'local'" class="cm-image-sub">未标注</div>
            <div v-else class="cm-image-sub" :title="item.value">{{ item.value }}</div>
            <div class="cm-menu-anchor cm-image-menu" @click.stop>
              <button type="button" class="cm-icon-btn is-small" title="更多操作" :aria-expanded="activeCardMenu === item.value" @click="toggleCardMenu(item.value)"><Icon name="more" /></button>
              <div v-if="activeCardMenu === item.value" class="cm-menu" role="menu">
                <template v-if="item.type === 'local'">
                  <button type="button" role="menuitem" @click="openTagEditor(currentCollection.name, item.value); closeCardMenu()"><Icon name="tag" />编辑标注</button>
                  <button type="button" role="menuitem" @click="closeCardMenu(); toggleImageSelection(item.value)"><Icon name="selectAll" />{{ isImageSelected(item.value) ? '取消选择' : '选择' }}</button>
                  <button type="button" role="menuitem" :disabled="collections.length < 2" @click="closeCardMenu(); moveImage(currentCollection.name, null, item.value)"><Icon name="move" />移动到…</button>
                  <button type="button" role="menuitem" @click="openImage(item.src); closeCardMenu()"><Icon name="external" />查看原图</button>
                  <div class="cm-menu-sep"></div>
                  <button type="button" role="menuitem" class="is-danger" @click="closeCardMenu(); confirmDeleteImage(currentCollection.name, item.value)"><Icon name="trash" />删除</button>
                </template>
                <template v-else>
                  <button type="button" role="menuitem" @click="closeCardMenu(); toggleImageSelection(item.value)"><Icon name="selectAll" />{{ isImageSelected(item.value) ? '取消选择' : '选择' }}</button>
                  <button type="button" role="menuitem" @click="copyToClipboard(item.value); closeCardMenu()"><Icon name="copy" />复制链接</button>
                  <button type="button" role="menuitem" @click="openImage(item.src); closeCardMenu()"><Icon name="external" />查看原图</button>
                  <div class="cm-menu-sep"></div>
                  <button type="button" role="menuitem" class="is-danger" @click="closeCardMenu(); deleteExternalLink(currentCollection.name, item.value)"><Icon name="trash" />删除</button>
                </template>
              </div>
            </div>
          </div>
        </article>
      </div>

      <div v-if="totalPages > 1" class="cm-pagination">
        <button type="button" class="cm-btn is-small" :disabled="currentPage === 1" @click="currentPage--"><Icon name="prev" />上一页</button>
        <span>第 <b>{{ currentPage }}</b> / {{ totalPages }} 页</span>
        <button type="button" class="cm-btn is-small" :disabled="currentPage === totalPages" @click="currentPage++">下一页<Icon name="next" /></button>
      </div>
    </template>

    <SelectionBar :count="selectedImages.length" @clear="clearSelectedImages">
      <button type="button" class="cm-bar-btn" @click="toggleSelectCurrentPage"><Icon name="selectAll" />{{ areAllCurrentPageImagesSelected ? '取消本页' : '全选本页' }}</button>
      <button type="button" class="cm-bar-btn" :disabled="!selectedLocalImages.length" :title="selectedLocalImages.length ? '' : '外链不支持标注'" @click="openBulkTagEditor"><Icon name="tag" />编辑标注</button>
      <button type="button" class="cm-bar-btn" :disabled="collections.length < 2" @click="moveSelectedImages"><Icon name="move" />移动</button>
      <button type="button" class="cm-bar-btn is-danger" @click="deleteSelectedImages"><Icon name="trash" />删除</button>
    </SelectionBar>
  </section>
</template>
<script lang="ts">
import { defineComponent, reactive, watch } from 'vue'
import Icon from '../../shared/Icon.vue'
import SelectField from '../../shared/SelectField.vue'
import SelectionBar from '../../shared/SelectionBar.vue'
import TagRow from '../../shared/TagRow.vue'
import { useDashboardContext } from '../../../composables/dashboardContext'
import { CROSS_ORIGIN_HINT, getImageExtension } from '../../../utils/format'
import { useSelectionShortcuts } from '../../../utils/selection'

const galleryFilterOptions = [
  { value: 'all', label: '全部图片' },
  { value: 'selected', label: '只看已选' },
] as const

const gallerySortOptions = [
  { value: 'name', label: '文件名 A→Z' },
  { value: 'nameDesc', label: '文件名 Z→A' },
] as const

export default defineComponent({
  name: 'ImageGallery',
  components: { Icon, SelectField, SelectionBar, TagRow },
  setup() {
    const {
      collections,
      currentCollection,
      currentCollectionTotalCount,
      currentGalleryTab,
      gallerySearch,
      galleryFilter,
      gallerySort,
      galleryViewMode,
      galleryItems,
      galleryRefreshTick,
      currentPage,
      totalPages,
      selectedImages,
      selectedLocalImages,
      areAllCurrentPageImagesSelected,
      activeCardMenu,
      isImageSelected,
      getImageSelectionIndex,
      getImageTags,
      handleGalleryItemClick,
      toggleCardMenu,
      closeCardMenu,
      toggleImageSelection,
      clearSelectedImages,
      toggleSelectCurrentPage,
      selectAllCurrentPageImages,
      triggerFileInput,
      openTagEditor,
      openBulkTagEditor,
      moveImage,
      moveSelectedImages,
      openImage,
      confirmDeleteImage,
      deleteSelectedImages,
      copyToClipboard,
      deleteExternalLink,
    } = useDashboardContext()
    const brokenImages = reactive(new Set<string>())
    watch(() => galleryRefreshTick.value, () => brokenImages.clear())
    useSelectionShortcuts({
      selectAll: selectAllCurrentPageImages,
      clear: () => {
        if (activeCardMenu.value) {
          closeCardMenu()
          return true
        }
        if (!selectedImages.value.length) return false
        clearSelectedImages()
        return true
      },
    })
    return {
      collections,
      currentCollection,
      currentCollectionTotalCount,
      currentGalleryTab,
      gallerySearch,
      galleryFilter,
      gallerySort,
      galleryViewMode,
      galleryItems,
      currentPage,
      totalPages,
      selectedImages,
      selectedLocalImages,
      areAllCurrentPageImagesSelected,
      activeCardMenu,
      isImageSelected,
      getImageSelectionIndex,
      getImageTags,
      handleGalleryItemClick,
      toggleCardMenu,
      closeCardMenu,
      toggleImageSelection,
      clearSelectedImages,
      toggleSelectCurrentPage,
      triggerFileInput,
      openTagEditor,
      openBulkTagEditor,
      moveImage,
      moveSelectedImages,
      openImage,
      confirmDeleteImage,
      deleteSelectedImages,
      copyToClipboard,
      deleteExternalLink,
      brokenImages,
      galleryFilterOptions,
      gallerySortOptions,
      crossOriginHint: CROSS_ORIGIN_HINT,
      getImageExtension,
    }
  },
})
</script>
