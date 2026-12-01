# 工具箱 Toolbox

基于 Vue 3 + Vite 的纯前端工具集合。首页是各工具的入口，除天气对比需请求 Open-Meteo 公开接口外，其余计算与文件处理全部在浏览器本地完成，不上传任何数据。

## 功能

首页把工具按四个分组展示，下方按分组列出全部现有工具。

### 编码与转换（`codec`）

- **JSON 格式化**：格式化、压缩、校验，支持递归排序键名
- **Base64 编解码**：UTF-8 文本与 Base64 互转，支持 URL 安全字符
- **URL 编解码**：`encodeURIComponent` / `encodeURI` 的编码与解码

### 文本处理（`text`）

- **文本统计**：字符数、单词数、行数、汉字数与 UTF-8 字节数

### 开发辅助（`dev`）

- **时间戳转换**：时间戳 ↔ 日期时间互转，自动识别秒 / 毫秒，支持本地与 UTC
- **颜色转换**：HEX、RGB、HSL 三种格式互转
- **色值识别**：上传 / 拖拽 / 粘贴图片，用 k-means 聚类提取主色调，在原图上标注色值并一键复制
- **3D 展示**：上传照片后在纯 CSS 3D 空间里拖拽旋转、翻面、缩放与自动旋转
- **UUID 生成**：批量生成 UUID v4，可自定义数量与大小写
- **哈希摘要**：计算 SHA-1 / SHA-256 / SHA-384 / SHA-512 摘要
- **密码生成器**：自定义字符集与长度，按信息熵评估强度
- **前端像素测试学习**：全像素程序化生成素材的马里奥式顶蘑菇小游戏，附带像素缩放测试面板

### 个人工具（`personal`）

- **天气对比**：基于 Open-Meteo 公开接口展示城市近 7 天天气，并与历史年份同期温度做折线图对比
- **数2048**：方向键 / WASD / 滑动操作的 2048 小游戏，支持单步撤销与最高分记录
- **图片压缩**：多选 / 拖拽 / 粘贴本地图片，可调质量、输出格式与最长边，逐张显示压缩进度，完成后一键打包下载 ZIP

此外，首页支持按名称、描述与标签搜索工具，站点提供深色与浅色两套主题。图片、文本等处理不会离开浏览器；仅天气对比会向 Open-Meteo 公开接口发起请求。

## 分组结构

分组由 `src/data/tools.js` 顶部的 `toolGroups` 数组定义，顺序即首页的展示顺序；每个工具通过 `group` 字段归属到对应分组：

```js
export const toolGroups = [
  { key: 'codec', name: '编码与转换' },
  { key: 'text', name: '文本处理' },
  { key: 'dev', name: '开发辅助' },
  { key: 'personal', name: '个人工具' }
]
```

- `key` 是与工具 `group` 字段关联的稳定标识，`name` 是首页分组标题
- 首页 `HomeView` 按 `toolGroups` 顺序渲染分组，搜索时过滤掉空分组
- 新增分组只需在 `toolGroups` 追加一项，再让相关工具的 `group` 指向新的 `key`，无需改动视图组件

## 本地开发

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # 构建到 dist
npm run preview  # 预览构建产物
```

## 目录结构

```
src/
├── data/tools.js        # 工具清单与分组（首页入口的唯一数据源）
├── router/index.js      # 路由，自动为每个工具生成页面
├── views/               # 首页（分组渲染 + 搜索）、404
├── components/          # 卡片、工具页外壳
├── composables/         # useClipboard（复制）、useZip（零依赖 ZIP 打包）
├── tools/               # 每个工具一个 .vue 组件
└── styles/main.css      # 全局变量与基础样式
```

## 新增一个工具

1. 在 `src/tools/` 下新建组件，例如 `MyTool.vue`，用 `ToolLayout` 包裹内容：

```vue
<script setup>
import ToolLayout from '../components/ToolLayout.vue'
</script>

<template>
  <ToolLayout>
    <!-- 工具内容 -->
  </ToolLayout>
</template>
```

2. 在 `src/data/tools.js` 的 `tools` 数组里追加一项：

```js
{
  id: 'my-tool',          // 路由为 #/tools/my-tool
  name: '我的工具',
  file: 'MyTool',         // 对应 src/tools/MyTool.vue
  icon: '🧪',
  group: 'dev',           // codec | text | dev | personal
  description: '一句话说明',
  tags: ['示例']
}
```

首页卡片与路由会自动生成，无需改动其他文件。若该工具需要新的分组，先在 `toolGroups` 中追加分组定义。

## 部署到 GitHub Pages

1. 在 GitHub 新建仓库，把代码推送到 `main` 分支：

```bash
git init
git add .
git commit -m "feat: init toolbox"
git branch -M main
git remote add origin git@github.com:<你的用户名>/<仓库名>.git
git push -u origin main
```

2. 打开仓库 **Settings → Pages**，把 **Source** 设为 **GitHub Actions**。
3. 推送后 Actions 会自动构建并发布，地址为 `https://<用户名>.github.io/<仓库名>/`。

`vite.config.js` 使用 `base: './'` 且路由为 hash 模式，因此仓库名无需与配置一致，子路径部署、直接刷新任意工具页都不会 404。
