<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import ToolLayout from '../components/ToolLayout.vue'

const SIZE = 4
const BEST_KEY = 'toolbox:2048:best'
const FLAG_MS = 200

const tiles = ref([])
const score = ref(0)
const best = ref(0)
const steps = ref(0)
// playing：进行中；won：拼出 2048；over：无处可走
const status = ref('playing')
const snapshot = ref(null)
const continueAfterWin = ref(false)

let seed = 1
let timers = []

/* ---------------- 定时器管理，卸载时统一清理 ---------------- */
function schedule(fn, ms) {
  const id = window.setTimeout(() => {
    timers = timers.filter((timer) => timer !== id)
    fn()
  }, ms)
  timers.push(id)
  return id
}

function clearTimers() {
  timers.forEach((id) => window.clearTimeout(id))
  timers = []
}

/* ---------------- 棋盘数据 ---------------- */
function liveTiles() {
  return tiles.value.filter((tile) => !tile.dead)
}

function addRandomTile() {
  const occupied = new Set(
    tiles.value.filter((tile) => !tile.dead).map((tile) => tile.r * SIZE + tile.c)
  )
  const cells = []
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (!occupied.has(r * SIZE + c)) cells.push({ r, c })
    }
  }
  if (!cells.length) return

  const cell = cells[Math.floor(Math.random() * cells.length)]
  tiles.value.push({
    id: seed++,
    value: Math.random() < 0.9 ? 2 : 4,
    r: cell.r,
    c: cell.c,
    isNew: true,
    pop: false,
    dead: false
  })
  const added = tiles.value[tiles.value.length - 1]
  // 出场动画播完就摘掉标记，后续重渲染不会重复播放
  schedule(() => {
    added.isNew = false
  }, FLAG_MS)
}

/* ---------------- 移动合并 ---------------- */
// 每一行/列从「移动方向的边缘」开始，依次取格子
function cellsOf(line, dir) {
  const cells = []
  for (let i = 0; i < SIZE; i++) {
    if (dir === 'left') cells.push({ r: line, c: i })
    else if (dir === 'right') cells.push({ r: line, c: SIZE - 1 - i })
    else if (dir === 'up') cells.push({ r: i, c: line })
    else cells.push({ r: SIZE - 1 - i, c: line })
  }
  return cells
}

function snapshotOf() {
  return {
    score: score.value,
    steps: steps.value,
    tiles: liveTiles().map((tile) => ({ value: tile.value, r: tile.r, c: tile.c }))
  }
}

function move(dir) {
  if (status.value !== 'playing') return

  const grid = Array.from({ length: SIZE }, () => new Array(SIZE).fill(null))
  liveTiles().forEach((tile) => {
    grid[tile.r][tile.c] = tile
  })

  const before = snapshotOf()
  const absorbed = []
  let moved = false
  let gained = 0

  for (let line = 0; line < SIZE; line++) {
    const cells = cellsOf(line, dir)
    let target = 0
    let anchor = null // 上一个落定的方块，可与后一个同值方块合并

    for (let i = 0; i < cells.length; i++) {
      const tile = grid[cells[i].r][cells[i].c]
      if (!tile) continue

      if (anchor && anchor.value === tile.value) {
        // 合并：滑块先滑到前一个方块的位置，再由它翻倍
        const dest = cells[target - 1]
        if (tile.r !== dest.r || tile.c !== dest.c) moved = true
        tile.r = dest.r
        tile.c = dest.c
        tile.dead = true
        absorbed.push(tile.id)

        anchor.value *= 2
        anchor.pop = true
        gained += anchor.value
        anchor = null // 一次移动里同一个方块只合并一次
        moved = true
      } else {
        const dest = cells[target]
        if (tile.r !== dest.r || tile.c !== dest.c) moved = true
        tile.r = dest.r
        tile.c = dest.c
        anchor = tile
        target++
      }
    }
  }

  if (!moved) return

  snapshot.value = before
  score.value += gained
  steps.value += 1
  if (score.value > best.value) {
    best.value = score.value
    persistBest()
  }

  addRandomTile()

  if (absorbed.length) {
    schedule(() => {
      tiles.value = tiles.value.filter((tile) => !absorbed.includes(tile.id))
    }, FLAG_MS)
  }

  schedule(() => {
    tiles.value.forEach((tile) => {
      tile.pop = false
    })
  }, FLAG_MS)

  checkState()
}

/* ---------------- 局面判断 ---------------- */
function canMove(live) {
  if (live.length < SIZE * SIZE) return true
  const grid = Array.from({ length: SIZE }, () => new Array(SIZE).fill(0))
  live.forEach((tile) => {
    grid[tile.r][tile.c] = tile.value
  })
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (c + 1 < SIZE && grid[r][c] === grid[r][c + 1]) return true
      if (r + 1 < SIZE && grid[r][c] === grid[r + 1][c]) return true
    }
  }
  return false
}

function checkState() {
  const live = liveTiles()
  if (!continueAfterWin.value && live.some((tile) => tile.value >= 2048)) {
    status.value = 'won'
    return
  }
  if (!canMove(live)) status.value = 'over'
}

/* ---------------- 流程控制 ---------------- */
function newGame() {
  clearTimers()
  seed += 1
  tiles.value = []
  score.value = 0
  steps.value = 0
  snapshot.value = null
  continueAfterWin.value = false
  status.value = 'playing'
  addRandomTile()
  addRandomTile()
}

function keepPlaying() {
  continueAfterWin.value = true
  status.value = 'playing'
}

function undo() {
  const saved = snapshot.value
  if (!saved) return
  clearTimers()
  seed += 1
  tiles.value = saved.tiles.map((tile) => ({
    id: seed++,
    value: tile.value,
    r: tile.r,
    c: tile.c,
    isNew: false,
    pop: false,
    dead: false
  }))
  score.value = saved.score
  steps.value = saved.steps
  snapshot.value = null
  status.value = 'playing'
}

function persistBest() {
  try {
    localStorage.setItem(BEST_KEY, String(best.value))
  } catch {
    /* 隐私模式下可能不可写，忽略即可 */
  }
}

/* ---------------- 键盘 ---------------- */
const KEY_MAP = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
  a: 'left',
  A: 'left',
  d: 'right',
  D: 'right',
  w: 'up',
  W: 'up',
  s: 'down',
  S: 'down'
}

function onKeyDown(e) {
  const dir = KEY_MAP[e.key]
  if (dir) {
    e.preventDefault()
    move(dir)
    return
  }

  const tag = e.target instanceof HTMLElement ? e.target.tagName : ''
  if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(tag)) return

  if (e.key === 'z' || e.key === 'Z') {
    e.preventDefault()
    undo()
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault()
    newGame()
  } else if (e.key === 'Enter' || e.key === ' ') {
    if (status.value === 'won') {
      e.preventDefault()
      keepPlaying()
    } else if (status.value === 'over') {
      e.preventDefault()
      newGame()
    }
  }
}

/* ---------------- 触摸 / 鼠标滑动 ---------------- */
let startPoint = null

function onPointerDown(e) {
  if (status.value !== 'playing') return
  startPoint = { x: e.clientX, y: e.clientY }
}

function onPointerUp(e) {
  if (!startPoint) return
  const dx = e.clientX - startPoint.x
  const dy = e.clientY - startPoint.y
  startPoint = null
  if (Math.hypot(dx, dy) < 24) return
  if (Math.abs(dx) > Math.abs(dy)) move(dx > 0 ? 'right' : 'left')
  else move(dy > 0 ? 'down' : 'up')
}

/* ---------------- 样式工具 ---------------- */
function tileClasses(tile) {
  return [
    tile.value <= 2048 ? `v-${tile.value}` : 'v-super',
    `d${String(tile.value).length}`,
    {
      light: tile.value >= 8,
      'is-new': tile.isNew,
      'is-pop': tile.pop
    }
  ]
}

/* ---------------- 生命周期 ---------------- */
onMounted(() => {
  try {
    const saved = Number(localStorage.getItem(BEST_KEY))
    if (Number.isFinite(saved) && saved > 0) best.value = saved
  } catch {
    /* 读取失败不影响游戏 */
  }
  newGame()
  window.addEventListener('keydown', onKeyDown)
})

onBeforeUnmount(() => {
  clearTimers()
  window.removeEventListener('keydown', onKeyDown)
})
</script>

<template>
  <ToolLayout>
    <div class="stack">
      <div class="topbar">
        <div class="score-box">
          <span>得分</span>
          <b>{{ score }}</b>
        </div>
        <div class="score-box">
          <span>最高分</span>
          <b>{{ best }}</b>
        </div>
        <div class="score-box steps">
          <span>步数</span>
          <b>{{ steps }}</b>
        </div>
        <span class="spacer"></span>
        <button class="btn small" type="button" :disabled="!snapshot" @click="undo">撤销</button>
        <button class="btn primary small" type="button" @click="newGame">新游戏</button>
      </div>

      <div
        class="board"
        @pointerdown="onPointerDown"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      >
        <div class="cells">
          <i v-for="n in 16" :key="n"></i>
        </div>

        <div class="tiles">
          <div
            v-for="tile in tiles"
            :key="tile.id"
            class="tile"
            :class="tileClasses(tile)"
            :style="{ '--r': tile.r, '--c': tile.c }"
          >
            <span class="face">{{ tile.value }}</span>
          </div>
        </div>

        <div v-if="status !== 'playing'" class="overlay">
          <template v-if="status === 'won'">
            <p class="ov-title">🎉 拼出 2048 了</p>
            <p class="ov-sub">当前得分 {{ score }}，还能继续往上叠吗？</p>
            <div class="ov-actions">
              <button class="btn primary" type="button" @click="keepPlaying">继续挑战</button>
              <button class="btn" type="button" @click="newGame">再来一局</button>
            </div>
          </template>
          <template v-else>
            <p class="ov-title">没有可移动的方块了</p>
            <p class="ov-sub">本局得分 {{ score }} · 共 {{ steps }} 步</p>
            <div class="ov-actions">
              <button class="btn primary" type="button" @click="newGame">再来一局</button>
            </div>
          </template>
        </div>
      </div>

      <div class="dpad">
        <button class="key up" type="button" aria-label="向上" @click="move('up')">↑</button>
        <button class="key left" type="button" aria-label="向左" @click="move('left')">←</button>
        <button class="key down" type="button" aria-label="向下" @click="move('down')">↓</button>
        <button class="key right" type="button" aria-label="向右" @click="move('right')">→</button>
      </div>

      <p class="muted small hint">
        方向键 / WASD 移动，手机端直接在棋盘上滑动；Z 撤销，R 重开。相同数字相撞即合并，拼出 2048 即获胜。
      </p>

      <section class="notes">
        <h2>玩法与实现</h2>
        <ul>
          <li>每走一步会在空位随机生成一个 2 或 4，数字填满且相邻无可合并方块时本局结束。</li>
          <li>方块位置与合并都只在本地内存中计算，最高分会记在浏览器的 localStorage 里。</li>
          <li>位移用 CSS transform 过渡，合并方块带一次弹跳动画，动画过程中的中间态不参与下一次移动。</li>
        </ul>
      </section>
    </div>
  </ToolLayout>
</template>

<style scoped>
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.score-box {
  min-width: 78px;
  padding: 5px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-soft);
  text-align: center;
}

.score-box span {
  display: block;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.4;
}

.score-box b {
  font-size: 18px;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}

.spacer {
  flex: 1;
}

.board {
  --gap: 10px;
  position: relative;
  width: min(100%, 460px);
  margin: 4px auto;
  padding: 0;
  aspect-ratio: 1;
  border-radius: 16px;
  background: #bbada0;
  box-shadow: var(--shadow);
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  container-type: inline-size;
}

.cells,
.tiles {
  position: absolute;
  inset: var(--gap);
}

.cells {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  grid-template-rows: repeat(4, 1fr);
  gap: var(--gap);
}

.cells i {
  border-radius: 8px;
  background: rgba(238, 228, 218, 0.35);
}

.tile {
  position: absolute;
  top: 0;
  left: 0;
  display: grid;
  place-items: center;
  width: calc((100% - 3 * var(--gap)) / 4);
  height: calc((100% - 3 * var(--gap)) / 4);
  border-radius: 8px;
  background: #eee4da;
  color: #776e65;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  transform: translate(
    calc(var(--c) * (100% + var(--gap))),
    calc(var(--r) * (100% + var(--gap)))
  );
  transition: transform 130ms ease-in-out;
  will-change: transform;
  z-index: 1;
}

.tile.light {
  color: #f9f6f2;
}

/* cqw 相对棋盘宽度解析，一格约占棋盘 23%，字号按位数递减 */
.face {
  font-size: 10cqw;
  line-height: 1;
}

.tile.d1 .face {
  font-size: 11.3cqw;
}

.tile.d2 .face {
  font-size: 10cqw;
}

.tile.d3 .face {
  font-size: 8.3cqw;
}

.tile.d4 .face {
  font-size: 6.7cqw;
}

.tile.d5 .face {
  font-size: 5.6cqw;
}

.tile.is-new .face {
  animation: tile-in 180ms ease-out;
}

.tile.is-pop .face {
  animation: tile-pop 220ms ease-out;
}

@keyframes tile-in {
  from {
    opacity: 0;
    transform: scale(0.4);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes tile-pop {
  0% {
    transform: scale(1);
  }
  50% {
    transform: scale(1.16);
  }
  100% {
    transform: scale(1);
  }
}

.v-2 {
  background: #eee4da;
}

.v-4 {
  background: #ede0c8;
}

.v-8 {
  background: #f2b179;
}

.v-16 {
  background: #f59563;
}

.v-32 {
  background: #f67c5f;
}

.v-64 {
  background: #f65e3b;
}

.v-128 {
  background: #edcf72;
}

.v-256 {
  background: #edcc61;
}

.v-512 {
  background: #edc850;
}

.v-1024 {
  background: #edc53f;
}

.v-2048 {
  background: #edc22e;
}

.v-super {
  background: #3c3a32;
}

.overlay {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  border-radius: 16px;
  background: rgba(250, 249, 246, 0.9);
  color: #171a20;
  text-align: center;
}

html[data-theme='dark'] .overlay {
  background: rgba(23, 26, 33, 0.9);
  color: var(--text);
}

.ov-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
}

.ov-sub {
  margin: 0;
  font-size: 14px;
  color: var(--muted);
}

.ov-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 6px;
}

.dpad {
  display: grid;
  grid-template-areas:
    '. up .'
    'left down right';
  grid-template-columns: repeat(3, 48px);
  grid-auto-rows: 40px;
  gap: 8px;
  justify-content: center;
}

.key {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-soft);
  color: var(--text);
  font: inherit;
  font-size: 16px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}

.key:hover {
  border-color: var(--primary);
  color: var(--primary);
}

.key:active {
  background: var(--primary-weak);
}

.key.up {
  grid-area: up;
}

.key.left {
  grid-area: left;
}

.key.down {
  grid-area: down;
}

.key.right {
  grid-area: right;
}

.hint {
  margin: 0;
  font-size: 13px;
  text-align: center;
}

.notes {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}

.notes h2 {
  font-size: 15px;
}

.notes ul {
  margin: 0;
  padding-left: 20px;
  color: var(--muted);
  font-size: 13.5px;
}

.notes li + li {
  margin-top: 4px;
}

@media (max-width: 480px) {
  .board {
    --gap: 8px;
  }

  .score-box {
    min-width: 66px;
  }
}
</style>