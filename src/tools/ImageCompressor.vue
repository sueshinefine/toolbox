<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ToolLayout from '../components/ToolLayout.vue'
import { buildZip, crc32 } from '../composables/useZip'

const quality = ref(75)
const format = ref('auto')
const maxSide = ref(0)

const items = ref([])
const processing = ref(false)
const zipping = ref(false)
const zipProgress = ref('')
const dragOver = ref(false)
const errorMsg = ref('')
// 跳过/忽略类提示与真正的错误分开展示，避免信息性文案用红色报错样式
const noticeMsg = ref('')
const previewItem = ref(null)
const previewMode = ref('after')
const fileInput = ref(null)
const previewPanel = ref(null)
const previewCloseBtn = ref(null)
// 打开预览前的焦点位置，关闭时归还，否则键盘用户会回到页面首部
let previewFocusFrom = null

let uid = 0
let dragDepth = 0
// 组件卸载后中断进行中的压缩，避免继续占用解码/编码资源并持有 items 闭包
let disposed = false

// 入口规模上限，避免超大批量图片在内存中同时驻留
const MAX_FILES = 50
const MAX_FILE_MB = 50
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024
// 浏览器画布安全面积，超过后强制等比降采样（iOS Safari 上限约 16.7M 像素）
const MAX_CANVAS_PIXELS = 16000000

// WebP 编码支持检测（旧 Safari 不支持时自动回退 JPEG/PNG）
const webpSupported = (() => {
  try {
    return document
      .createElement('canvas')
      .toDataURL('image/webp')
      .startsWith('data:image/webp')
  } catch {
    return false
  }
})()

const hasItems = computed(() => items.value.length > 0)
const pendingCount = computed(
  () => items.value.filter((item) => item.status === 'ready' || item.status === 'error').length
)
const doneCount = computed(() => items.value.filter((item) => item.status === 'done').length)
const allDone = computed(() => hasItems.value && doneCount.value === items.value.length)
const totalOriginal = computed(() => items.value.reduce((sum, item) => sum + item.size, 0))
// 汇总只统计已完成部分，避免压缩过程中把待压缩图片计入导致节省率虚高
const doneOriginal = computed(() =>
  items.value.reduce((sum, item) => sum + (item.status === 'done' ? item.size : 0), 0)
)
const totalResult = computed(() =>
  items.value.reduce((sum, item) => sum + (item.status === 'done' ? item.resultSize : 0), 0)
)
const totalSaved = computed(() =>
  doneOriginal.value ? Math.max(0, (1 - totalResult.value / doneOriginal.value) * 100) : 0
)
const overallProgress = computed(() =>
  hasItems.value
    ? items.value.reduce((sum, item) => sum + item.progress, 0) / items.value.length
    : 0
)
// 压缩或打包进行中统一锁住会改变结果的交互，避免中途改参数或删图跑到旧数据上
const busy = computed(() => processing.value || zipping.value)
// 添加图片时指纹计算跨多个任务边界，这期间同样不能清空/移除/开始压缩，否则列表会回填或中途插入新项
const adding = ref(0)
const resultsLocked = computed(() => busy.value || adding.value > 0)
const qualityDisabled = computed(() => resultsLocked.value || format.value === 'png')

onMounted(() => {
  window.addEventListener('paste', onPaste)
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('paste', onPaste)
  window.removeEventListener('keydown', onKeydown)
  for (const item of items.value) releaseItem(item)
})

// 修改参数后已有结果失效，回到待压缩状态，避免下载到与参数不符的旧结果
watch([quality, format, maxSide], () => {
  if (busy.value) return
  // 参数变更会让全部结果失效，正在预览的图也在其列，必须一并关闭
  closePreview(false)
  for (const item of items.value) {
    if (item.status !== 'done') continue
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl)
    item.status = 'ready'
    item.progress = 0
    item.stage = ''
    item.resultBlob = null
    item.resultUrl = ''
    item.resultSize = 0
    item.outName = ''
    item.note = ''
  }
})

function onKeydown(event) {
  if (!previewItem.value) return
  if (event.key === 'Escape') {
    closePreview()
    return
  }
  if (event.key !== 'Tab') return
  // 弹层内循环焦点，与 aria-modal 声明保持一致（否则 Tab 会跳进背景控件）
  const panel = previewPanel.value
  if (!panel) return
  const focusables = [
    ...panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
  ].filter((el) => !el.disabled)
  if (!focusables.length) {
    event.preventDefault()
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (!panel.contains(document.activeElement)) {
    event.preventDefault()
    first.focus()
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

function onPaste(event) {
  const files = [...(event.clipboardData?.items || [])]
    .filter((item) => item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean)
  if (files.length) {
    event.preventDefault()
    addFiles(files)
  }
}

function onDragEnter(event) {
  if (![...(event.dataTransfer?.types || [])].includes('Files')) return
  // 处理中不接受新文件，不要给出可放置的高亮反馈
  if (busy.value) return
  dragDepth++
  dragOver.value = true
}

function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragOver.value = false
}

function onDrop(event) {
  dragDepth = 0
  dragOver.value = false
  if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files)
}

// 用内容指纹（大小 + 首尾各 4KB 的 CRC）查重：粘贴或网页拖入的 File 每次 lastModified 都不同，时间戳不可靠
async function contentKey(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer())
    // 头部可能整段是元数据（带大 EXIF 的 JPEG），补尾部 4KB 避免退化成只比大小
    const tail = file.size > 4096
      ? new Uint8Array(await file.slice(-4096).arrayBuffer())
      : head
    return `${file.size}:${crc32(head).toString(16)}:${crc32(tail).toString(16)}`
  } catch {
    // 读不到内容时退回元信息组合，宁可少去重也不误删
    return `${file.size}:${file.name}:${file.lastModified || 0}`
  }
}

function pickFiles() {
  if (busy.value) {
    noticeMsg.value = '正在处理中，请稍候再添加图片'
    return
  }
  fileInput.value?.click()
}

// 串行化添加：指纹计算是异步的，并行调用会让两次添加都基于旧的 seen 集合
let addQueue = Promise.resolve()
function addFiles(fileList) {
  const snapshot = [...fileList]
  addQueue = addQueue
    .then(() => addFilesInner(snapshot))
    // 链上不吞异常，否则一次失败会让后续所有添加永久失效
    .catch((error) => {
      console.error('添加图片失败', error)
      errorMsg.value = '添加图片失败，请重试'
    })
  return addQueue
}

async function addFilesInner(fileList) {
  if (disposed) return
  if (busy.value) {
    noticeMsg.value = '正在处理中，请稍候再添加图片'
    return
  }
  adding.value++
  try {
    await appendFiles(fileList)
  } finally {
    adding.value--
  }
}

async function appendFiles(fileList) {
  const candidates = [...fileList].filter(
    (file) =>
      file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name)
  )
  if (!candidates.length) {
    errorMsg.value = '未发现可压缩的图片文件'
    noticeMsg.value = ''
    return
  }
  const messages = []
  const tooLarge = candidates.filter((file) => file.size > MAX_FILE_BYTES)
  const incoming = candidates.filter((file) => file.size <= MAX_FILE_BYTES)
  if (tooLarge.length) {
    const names = tooLarge.slice(0, 3).map((file) => file.name).join('、')
    messages.push(`${names}${tooLarge.length > 3 ? ' 等' : ''} 超过 ${MAX_FILE_MB}MB，已跳过`)
  }
  // 先查重、再按剩余配额截断，避免重复文件先被配额砍掉导致少收图片
  const seen = new Set(
    items.value.map((item) => item.fingerprint).filter(Boolean)
  )
  let skipped = 0
  const unique = []
  for (const file of incoming) {
    const fingerprint = await contentKey(file)
    // 指纹计算期间组件可能已卸载，此时再建对象 URL 没人会回收
    if (disposed) return
    if (seen.has(fingerprint)) {
      skipped++
      continue
    }
    seen.add(fingerprint)
    unique.push({ file, fingerprint })
  }
  const room = Math.max(0, MAX_FILES - items.value.length)
  const accepted = unique.slice(0, room)
  if (unique.length > room) {
    messages.push(`一次最多处理 ${MAX_FILES} 张，已跳过 ${unique.length - room} 张`)
  }
  if (skipped) messages.push(`已跳过 ${skipped} 个重复文件`)
  if (!accepted.length) {
    // 全部被跳过属于提示而非错误
    noticeMsg.value = messages.join('；') || '没有可添加的图片'
    errorMsg.value = ''
    return
  }
  if (disposed) return
  for (const { file, fingerprint } of accepted) {
    const item = {
      id: ++uid,
      file,
      fingerprint,
      name: file.name || `粘贴的图片-${uid}.png`,
      size: file.size,
      url: URL.createObjectURL(file),
      width: 0,
      height: 0,
      status: 'ready',
      progress: 0,
      stage: '',
      resultBlob: null,
      resultUrl: '',
      resultSize: 0,
      outWidth: 0,
      outHeight: 0,
      outName: '',
      note: '',
      error: ''
    }
    items.value.push(item)
    // 取响应式代理再探测尺寸，直接改原始对象不会触发视图更新
    probeSize(items.value[items.value.length - 1])
  }
  noticeMsg.value = messages.join('；')
  errorMsg.value = ''
}

function probeSize(item) {
  const img = new Image()
  img.onload = () => {
    if (disposed) return
    item.width = img.naturalWidth
    item.height = img.naturalHeight
  }
  img.src = item.url
}

function releaseItem(item) {
  URL.revokeObjectURL(item.url)
  if (item.resultUrl) URL.revokeObjectURL(item.resultUrl)
}

function removeItem(item) {
  if (resultsLocked.value) return
  const index = items.value.indexOf(item)
  if (index < 0) return
  releaseItem(item)
  items.value.splice(index, 1)
  if (previewItem.value === item) closePreview(false)
  // 列表变了，上一条跳过提示已过期
  noticeMsg.value = ''
}

function clearAll() {
  if (resultsLocked.value) return
  for (const item of items.value) releaseItem(item)
  items.value = []
  closePreview(false)
  errorMsg.value = ''
  noticeMsg.value = ''
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片解码失败'))
    img.src = src
  })
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function setStage(item, progress, stage) {
  item.progress = progress
  item.stage = stage
}

// 在缩略画布上采样判断是否含透明像素，决定「智能」模式的输出格式
function detectAlpha(img) {
  const side = 64
  const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) return true
  }
  return false
}

function resolveMime(hasAlpha) {
  if (format.value === 'png') return 'image/png'
  if (format.value === 'jpeg') return 'image/jpeg'
  if (format.value === 'webp') return webpSupported ? 'image/webp' : 'image/jpeg'
  // 智能：含透明走 WebP/PNG 保留透明，否则 WebP/JPEG 追求体积
  if (hasAlpha) return webpSupported ? 'image/webp' : 'image/png'
  return webpSupported ? 'image/webp' : 'image/jpeg'
}

function encodeCanvas(canvas, mime) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('编码失败'))),
      mime,
      quality.value / 100
    )
  })
}

function extOf(mime) {
  return { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png' }[mime] || 'img'
}

function renameExt(name, ext) {
  return name.replace(/\.[^.]+$/, '') + '.' + ext
}

// 读文件头判断是否为动图：APNG 靠 PNG 块序列里的 acTL 块（扩展名几乎都是 .png），
// GIF 按图形控制扩展出现次数判断，避免把单帧 GIF 也当成动图跳过压缩
async function isAnimatedImage(item) {
  const type = item.file.type
  const named = /\.(gif|apng)$/i.test(item.name)
  let head
  try {
    head = new Uint8Array(await item.file.slice(0, 8192).arrayBuffer())
  } catch {
    // 头部读取失败时退回 MIME/扩展名判断，宁可保留原文件也不误伤动图
    return type === 'image/gif' || type === 'image/apng' || named
  }
  if (head.length > 12 && String.fromCharCode(head[1], head[2], head[3]) === 'PNG') {
    return pngHasAnimation(head)
  }
  if (head.length > 6 && String.fromCharCode(head[0], head[1], head[2]) === 'GIF') {
    let frames = 0
    for (let i = 0; i < head.length - 1; i++) {
      if (head[i] === 0x21 && head[i + 1] === 0xf9 && ++frames > 1) return true
    }
    return false
  }
  return type === 'image/apng' || named
}

// 按 PNG 块结构逐块扫描 acTL，命中即 APNG；遇到 IDAT/IEND 或越界即判定为静态
function pngHasAnimation(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 8
  while (pos + 8 <= bytes.length) {
    const length = view.getUint32(pos)
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7])
    if (type === 'acTL') return true
    if (type === 'IDAT' || type === 'IEND') return false
    pos += 12 + length
  }
  return false
}

function finishItem(item) {
  if (item.resultUrl) URL.revokeObjectURL(item.resultUrl)
  item.resultUrl = URL.createObjectURL(item.resultBlob)
  item.resultSize = item.resultBlob.size
  setStage(item, 100, '完成')
  item.status = 'done'
}

async function compressItem(item) {
  item.status = 'working'
  item.error = ''
  item.note = ''
  let easeTimer = null
  try {
    setStage(item, 6, '读取图片')
    await nextFrame()
    if (disposed) return
    const img = await loadImage(item.url)
    setStage(item, 30, '解码完成')
    await nextFrame()
    if (disposed) return

    const notes = []
    const animated = await isAnimatedImage(item)
    if (disposed) return
    if (animated) {
      // 动图经 Canvas 重编码只会保留首帧，直接保留原文件避免静默丢帧
      item.resultBlob = item.file
      item.outName = item.name
      item.outWidth = img.naturalWidth
      item.outHeight = img.naturalHeight
      item.note = '动图重编码会丢失动画，已保留原文件'
      finishItem(item)
      return
    }

    const limit = Number(maxSide.value) || 0
    let scale = limit
      ? Math.min(1, limit / Math.max(img.naturalWidth, img.naturalHeight))
      : 1
    // 记录缩放来源：用户最长边生效 / 仅因画布面积上限被动降采样
    const limitDownscaled = scale < 1
    let areaDownscaled = false
    // 超出画布安全面积时强制等比降采样，避免 toBlob/getContext 返回 null
    const rawPixels = img.naturalWidth * img.naturalHeight * scale * scale
    if (rawPixels > MAX_CANVAS_PIXELS) {
      scale *= Math.sqrt(MAX_CANVAS_PIXELS / rawPixels)
      areaDownscaled = true
      notes.push('分辨率过高，已自动降采样')
    }
    const downscaled = scale < 1
    const width = Math.max(1, Math.round(img.naturalWidth * scale))
    const height = Math.max(1, Math.round(img.naturalHeight * scale))

    const hasAlpha = format.value === 'auto' ? detectAlpha(img) : false
    const mime = resolveMime(hasAlpha)

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('CANVAS_UNAVAILABLE')
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    if (mime === 'image/jpeg') {
      // JPEG 不支持透明，铺白底避免透明区域变黑
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, width, height)
    }
    ctx.drawImage(img, 0, 0, width, height)
    setStage(item, 55, '编码中')
    await nextFrame()
    if (disposed) return

    // 编码是同步阻塞的原子操作，用缓动条推进到 94% 表达「进行中」
    easeTimer = setInterval(() => {
      item.progress = Math.min(94, item.progress + (95 - item.progress) * 0.12)
    }, 90)
    let blob
    try {
      blob = await encodeCanvas(canvas, mime)
    } finally {
      clearInterval(easeTimer)
      easeTimer = null
    }
    // 编码是最后一个耗时 await，卸载后不能再产出结果（finishItem 会新建无人回收的对象 URL）
    if (disposed) return

    if (!downscaled && blob.size >= item.size) {
      // 未缩放且压完反而更大：保留原文件，保证 ZIP 不会比原图更胖
      item.resultBlob = item.file
      item.outName = item.name
      item.outWidth = img.naturalWidth
      item.outHeight = img.naturalHeight
      notes.push('原图已最优，保留原文件')
    } else {
      item.resultBlob = blob
      item.outName = renameExt(item.name, extOf(blob.type))
      item.outWidth = width
      item.outHeight = height
      // 尺寸约束优先于体积：缩放后即使没变小也保留缩放结果，提示按实际降采样原因区分
      if (blob.size >= item.size) {
        if (limitDownscaled) notes.push('已按最长边缩放，体积未降低')
        else if (areaDownscaled) notes.push('体积未降低')
      }
      if (format.value === 'webp' && !webpSupported) notes.push('浏览器不支持 WebP，已输出 JPEG')
    }
    item.note = notes.join('；')
    finishItem(item)
  } catch (error) {
    if (disposed) return
    console.error('压缩失败', error)
    item.status = 'error'
    item.progress = 0
    item.stage = ''
    item.error =
      error.message === 'CANVAS_UNAVAILABLE'
        ? '浏览器无法创建该尺寸画布，请缩小图片或设置最长边限制'
        : '压缩失败，请重试或更换图片'
  } finally {
    if (easeTimer) clearInterval(easeTimer)
  }
  await nextFrame()
}

async function compressAll() {
  if (resultsLocked.value || !pendingCount.value) return
  processing.value = true
  // 重新压缩会让旧结果失效，先把预览关掉避免看到过期图
  closePreview(false)
  errorMsg.value = ''
  noticeMsg.value = ''
  try {
    for (const item of items.value) {
      if (disposed) break
      if (item.status === 'done') continue
      await compressItem(item)
    }
  } finally {
    if (!disposed) processing.value = false
  }
}

function savedPercent(item) {
  return item.size ? (1 - item.resultSize / item.size) * 100 : 0
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

function downloadItem(item) {
  if (item.status !== 'done') return
  saveBlob(item.resultBlob, item.outName)
}

function uniqueName(name, used) {
  if (!used.has(name)) {
    used.add(name)
    return name
  }
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let n = 2
  while (used.has(`${base}(${n})${ext}`)) n++
  const result = `${base}(${n})${ext}`
  used.add(result)
  return result
}

async function downloadZip() {
  if (!allDone.value || resultsLocked.value) return
  zipping.value = true
  errorMsg.value = ''
  noticeMsg.value = ''
  try {
    const used = new Set()
    const entries = items.value.map((item) => ({
      name: uniqueName(item.outName, used),
      blob: item.resultBlob
    }))
    const blob = await buildZip(entries, {
      onProgress: (done, total) => {
        zipProgress.value = `${done}/${total}`
      },
      // 组件卸载后中断打包，避免离开页面仍占内存并触发一次下载
      shouldAbort: () => disposed
    })
    if (disposed) return
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
    saveBlob(blob, `压缩图片-${stamp}.zip`)
  } catch (error) {
    if (error.message === 'ABORTED') return
    console.error('打包失败', error)
    // 打包器给出的具体原因（条目过多、超过 4GB）优先透出
    errorMsg.value = /ZIP 条目过多|超过 4GB/.test(error.message)
      ? error.message
      : 'ZIP 打包失败，请重试'
  } finally {
    if (!disposed) zipping.value = false
    zipProgress.value = ''
  }
}

async function openPreview(item) {
  if (item.status !== 'done') return
  previewFocusFrom = document.activeElement
  previewItem.value = item
  previewMode.value = 'after'
  await nextTick()
  previewCloseBtn.value?.focus()
}

// 关闭预览并把焦点还给触发元素；程序内关闭（参数变更、清空等）不需要还原
function closePreview(restoreFocus = true) {
  if (!previewItem.value) return
  previewItem.value = null
  const back = previewFocusFrom
  previewFocusFrom = null
  if (!restoreFocus) return
  nextTick(() => {
    if (back && back.isConnected) back.focus()
  })
}
</script>

<template>
  <ToolLayout>
    <div class="stack">
      <div
        class="drop-zone"
        :class="{ compact: hasItems, over: dragOver, disabled: busy }"
        tabindex="0"
        role="button"
        :aria-label="hasItems ? '继续添加图片（点击 / 拖拽 / 粘贴）' : '点击选择本地图片，或将图片拖拽到此处'"
        :aria-disabled="busy"
        @click="pickFiles"
        @keydown.enter.prevent="pickFiles"
        @keydown.space.prevent="pickFiles"
        @dragenter.prevent="onDragEnter"
        @dragover.prevent
        @dragleave.prevent="onDragLeave"
        @drop.prevent="onDrop"
      >
        <span class="drop-icon">🗜️</span>
        <div class="drop-text">
          <p>{{ hasItems ? '继续添加图片（点击 / 拖拽 / 粘贴）' : '点击选择本地图片，或将图片拖拽到此处' }}</p>
          <p v-if="!hasItems" class="muted small">支持多选 JPG / PNG / WebP / GIF，全程本地处理不上传</p>
        </div>
        <input
          ref="fileInput"
          type="file"
          accept="image/*"
          multiple
          hidden
          @click.stop
          @change="addFiles($event.target.files); $event.target.value = ''"
        />
      </div>

      <p v-if="errorMsg" class="error" role="alert">{{ errorMsg }}</p>
      <p v-else-if="noticeMsg" class="notice" role="status">{{ noticeMsg }}</p>

      <template v-if="hasItems">
        <div class="row options">
          <label class="option quality-option">
            <span class="field-label">
              压缩质量
              <b class="quality-value">{{ qualityDisabled && format === 'png' ? '无损' : quality + '%' }}</b>
            </span>
            <input
              v-model.number="quality"
              class="slider"
              type="range"
              min="10"
              max="100"
              step="5"
              :disabled="qualityDisabled"
            />
          </label>
          <label class="option">
            <span class="field-label">输出格式</span>
            <select v-model="format" class="field" :disabled="resultsLocked">
              <option value="auto">智能（推荐）</option>
              <option value="jpeg">JPEG</option>
              <option value="webp">WebP</option>
              <option value="png">PNG（无损）</option>
            </select>
          </label>
          <label class="option">
            <span class="field-label">最长边限制</span>
            <select v-model.number="maxSide" class="field" :disabled="resultsLocked">
              <option :value="0">保持原始尺寸</option>
              <option :value="2560">2560 px</option>
              <option :value="1920">1920 px</option>
              <option :value="1280">1280 px</option>
              <option :value="800">800 px</option>
            </select>
          </label>
        </div>

        <div class="row actions">
          <button
            class="btn primary compress-btn"
            type="button"
            :disabled="resultsLocked || !pendingCount"
            @click="compressAll"
          >
            {{ processing ? '压缩中…' : pendingCount ? (doneCount ? `压缩剩余 ${pendingCount} 张` : `压缩 ${items.length} 张图片`) : '已全部压缩' }}
          </button>
          <button
            class="btn zip-btn"
            type="button"
            :disabled="!allDone || resultsLocked"
            @click="downloadZip"
          >
            {{ zipping ? (zipProgress ? `打包中 ${zipProgress}` : '打包中…') : '⬇ 下载 ZIP' }}
          </button>
          <button class="btn" type="button" :disabled="resultsLocked" @click="clearAll">清空</button>
          <span class="spacer"></span>
          <span class="muted small">共 {{ items.length }} 张 · {{ formatBytes(totalOriginal) }}</span>
        </div>

        <div v-if="processing" class="overall">
          <div class="overall-head">
            <span class="small">总进度 {{ doneCount }} / {{ items.length }}</span>
            <span class="small mono">{{ Math.round(overallProgress) }}%</span>
          </div>
          <div
            class="track"
            role="progressbar"
            aria-label="整体压缩进度"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="Math.round(overallProgress)"
          >
            <div class="fill" :style="{ width: overallProgress + '%' }"></div>
          </div>
        </div>

        <div v-if="doneCount" class="stats">
          <span class="stat-label">已压缩 {{ doneCount }} 张</span>
          <span class="mono">{{ formatBytes(doneOriginal) }}</span>
          <span class="stat-arrow">→</span>
          <span class="mono strong">{{ formatBytes(totalResult) }}</span>
          <span class="save-badge">节省 {{ totalSaved.toFixed(1) }}%</span>
        </div>

        <ul class="file-list">
          <li v-for="item in items" :key="item.id" class="file-item" :class="item.status">
            <button
              class="thumb"
              type="button"
              :title="item.status === 'done' ? '点击预览压缩结果' : item.name"
              @click="openPreview(item)"
            >
              <img :src="item.status === 'done' ? item.resultUrl : item.url" :alt="item.name" />
            </button>

            <div class="info">
              <div class="name-line">
                <span class="file-name" :title="item.name">{{ item.name }}</span>
                <span v-if="item.width" class="muted small dims">
                  {{ item.width }} × {{ item.height }}
                </span>
              </div>

              <div v-if="item.status === 'working'" class="progress-line">
                <div
                  class="track"
                  role="progressbar"
                  :aria-label="item.name + ' 压缩进度'"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  :aria-valuenow="Math.round(item.progress)"
                  :aria-valuetext="item.stage"
                >
                  <div class="fill" :style="{ width: item.progress + '%' }"></div>
                </div>
                <span class="muted small stage">{{ item.stage }}</span>
                <span class="small mono percent">{{ Math.round(item.progress) }}%</span>
              </div>

              <div v-else-if="item.status === 'done'" class="result-line">
                <span class="muted small">{{ formatBytes(item.size) }}</span>
                <span class="stat-arrow small">→</span>
                <span class="small mono strong">{{ formatBytes(item.resultSize) }}</span>
                <span class="save-badge small" :class="{ flat: savedPercent(item) <= 0 }">
                  {{ savedPercent(item) > 0 ? '-' + savedPercent(item).toFixed(1) + '%' : '±0%' }}
                </span>
                <span v-if="item.note" class="muted small note">{{ item.note }}</span>
              </div>

              <p v-else-if="item.status === 'error'" class="error">{{ item.error }}</p>
              <span v-else class="muted small">{{ formatBytes(item.size) }} · 待压缩</span>
            </div>

            <div class="item-actions">
              <button
                v-if="item.status === 'done'"
                class="btn small"
                type="button"
                @click="openPreview(item)"
              >
                预览
              </button>
              <button
                v-if="item.status === 'done'"
                class="btn small"
                type="button"
                @click="downloadItem(item)"
              >
                下载
              </button>
              <button
                class="btn small remove"
                type="button"
                :disabled="resultsLocked"
                title="移除该图片"
                @click="removeItem(item)"
              >
                ✕
              </button>
            </div>
          </li>
        </ul>
      </template>

      <Teleport to="body">
        <div
          v-if="previewItem"
          ref="previewPanel"
          class="preview-mask"
          role="dialog"
          aria-modal="true"
          aria-label="压缩结果预览"
          @click.self="closePreview()"
        >
          <div class="preview-panel card">
            <div class="row preview-head">
              <span class="file-name" :title="previewItem.name">{{ previewItem.name }}</span>
              <span class="spacer"></span>
              <div class="mode-switch">
                <button
                  class="btn small"
                  :class="{ active: previewMode === 'before' }"
                  type="button"
                  :aria-pressed="previewMode === 'before'"
                  @click="previewMode = 'before'"
                >
                  原图
                </button>
                <button
                  class="btn small"
                  :class="{ active: previewMode === 'after' }"
                  type="button"
                  :aria-pressed="previewMode === 'after'"
                  @click="previewMode = 'after'"
                >
                  压缩后
                </button>
              </div>
              <button ref="previewCloseBtn" class="btn small" type="button" @click="closePreview()">关闭 ✕</button>
            </div>
            <div class="preview-body">
              <img
                :src="previewMode === 'after' ? previewItem.resultUrl : previewItem.url"
                :alt="previewItem.name"
              />
            </div>
            <div class="row preview-foot muted small">
              <template v-if="previewMode === 'after'">
                <span>{{ previewItem.outWidth }} × {{ previewItem.outHeight }}</span>
                <span class="mono">{{ formatBytes(previewItem.resultSize) }}</span>
                <span class="save-badge small">
                  {{ savedPercent(previewItem) > 0 ? '节省 ' + savedPercent(previewItem).toFixed(1) + '%' : '体积未增加' }}
                </span>
              </template>
              <template v-else>
                <span>{{ previewItem.width }} × {{ previewItem.height }}</span>
                <span class="mono">{{ formatBytes(previewItem.size) }}</span>
              </template>
              <span class="spacer"></span>
              <button class="btn small" type="button" @click="downloadItem(previewItem)">
                下载此图
              </button>
            </div>
          </div>
        </div>
      </Teleport>
    </div>
  </ToolLayout>
</template>

<style scoped>
.drop-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 52px 20px;
  border: 2px dashed var(--border);
  border-radius: var(--radius);
  background: var(--surface-soft);
  text-align: center;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.drop-zone.compact {
  flex-direction: row;
  justify-content: center;
  gap: 10px;
  padding: 14px 20px;
}

.drop-zone.compact .drop-icon {
  font-size: 22px;
}

.drop-zone.compact p {
  font-size: 14px;
}

.drop-zone:hover,
.drop-zone:focus-visible,
.drop-zone.over {
  border-color: var(--primary);
  background: var(--primary-weak);
  outline: none;
}

.drop-zone p {
  margin: 0;
}

/* 处理中禁用态：保留可聚焦（aria-disabled 而非 disabled），但要让用户看得出不可用 */
.drop-zone.disabled {
  cursor: not-allowed;
  opacity: 0.65;
}

.drop-zone.disabled:hover,
.drop-zone.disabled.over {
  border-color: var(--border);
  background: var(--surface-soft);
}

/* 键盘聚焦时保留焦点环，但不用「可用态」的高亮配色 */
.drop-zone.disabled:focus-visible {
  border-color: var(--border);
  background: var(--surface-soft);
  outline: 2px dashed var(--primary);
  outline-offset: 2px;
}

.notice {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
}

.drop-icon {
  font-size: 34px;
}

.small {
  font-size: 13px;
}

.options {
  align-items: flex-end;
}

.option {
  display: flex;
  flex-direction: column;
}

.option .field-label {
  margin-bottom: 4px;
}

.quality-option {
  min-width: 220px;
  flex: 1;
  max-width: 320px;
}

.quality-value {
  margin-left: 6px;
  color: var(--primary);
  font-family: var(--font-mono);
}

.slider {
  width: 100%;
  height: 34px;
  margin: 0;
  accent-color: var(--primary);
  cursor: pointer;
}

.slider:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.actions {
  align-items: center;
}

.compress-btn {
  padding: 9px 26px;
}

.zip-btn:not(:disabled) {
  border-color: var(--success);
  color: var(--success);
  font-weight: 600;
}

.spacer {
  flex: 1;
}

.overall {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.overall-head {
  display: flex;
  justify-content: space-between;
}

.track {
  height: 8px;
  border-radius: 999px;
  background: var(--surface-soft);
  border: 1px solid var(--border);
  overflow: hidden;
}

.fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--primary), var(--success));
  transition: width 0.18s ease;
}

.stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-soft);
  font-size: 14px;
}

.stat-label {
  font-weight: 600;
}

.stat-arrow {
  color: var(--muted);
}

.strong {
  font-weight: 700;
}

.save-badge {
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--primary-weak);
  color: var(--success);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}

.save-badge.flat {
  color: var(--muted);
}

.file-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.file-item {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  transition: border-color 0.15s ease;
}

.file-item.working {
  border-color: var(--primary);
}

.file-item.done {
  border-color: color-mix(in srgb, var(--success) 45%, var(--border));
}

.thumb {
  flex-shrink: 0;
  width: 56px;
  height: 56px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  cursor: pointer;
  /* 棋盘格底纹，方便观察透明区域 */
  background:
    repeating-conic-gradient(var(--surface-soft) 0% 25%, var(--surface) 0% 50%) 0 0 / 14px 14px;
}

.thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.name-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 600;
}

.dims {
  flex-shrink: 0;
}

.progress-line {
  display: flex;
  align-items: center;
  gap: 10px;
}

.progress-line .track {
  flex: 1;
  height: 6px;
}

.stage {
  flex-shrink: 0;
}

.percent {
  flex-shrink: 0;
  min-width: 38px;
  text-align: right;
}

.result-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.note {
  font-style: italic;
}

.item-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.remove:hover {
  border-color: var(--danger);
  color: var(--danger);
}

.preview-mask {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(10, 12, 18, 0.62);
  backdrop-filter: blur(3px);
}

.preview-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(860px, 100%);
  max-height: calc(100vh - 40px);
  padding: 16px;
}

.preview-head .file-name {
  max-width: 320px;
}

.mode-switch {
  display: inline-flex;
  gap: 4px;
}

.mode-switch .active {
  border-color: var(--primary);
  color: var(--primary);
  background: var(--primary-weak);
}

.preview-body {
  flex: 1;
  min-height: 0;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: auto;
  background:
    repeating-conic-gradient(var(--surface-soft) 0% 25%, var(--surface) 0% 50%) 0 0 / 18px 18px;
}

.preview-body img {
  max-width: 100%;
  max-height: calc(100vh - 220px);
  object-fit: contain;
  display: block;
}

.preview-foot {
  align-items: center;
}

@media (max-width: 720px) {
  .file-item {
    flex-wrap: wrap;
  }

  .info {
    flex-basis: calc(100% - 70px);
  }

  .item-actions {
    margin-left: 70px;
  }

  .preview-head .file-name {
    max-width: 140px;
  }
}
</style>