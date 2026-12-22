# PinterestSaver

[![CI](https://github.com/AdaSeraph/PinterestSaver/actions/workflows/ci.yml/badge.svg)](https://github.com/AdaSeraph/PinterestSaver/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/AdaSeraph/PinterestSaver)](https://github.com/AdaSeraph/PinterestSaver/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13.0-339933.svg)](package.json)

原生画质 Pinterest 图片与全媒体保存油猴脚本（Tampermonkey / Userscript），默认简体中文并支持中英文实时切换。

> Save native-quality Pinterest images, GIFs, carousels, Story/Idea Pins, and videos in a single self-contained `dist/pinterest-saver.user.js` bundle with strict `originals/` verification (no thumbnail fallback).

---

## 核心特性（简体中文）

- **单图与轻量批量保存**：卡片悬停快捷按钮、详情页固定保存按钮、右下角可折叠悬浮工具球，支持多选、全选、反选、清空与一键保存当前页/画板已加载 Pin（自动排除画板「更多灵感 / More Ideas」推荐项，同步重复卡片状态）。
- **固定三档输出格式**：菜单严格提供 **原格式 / PNG / JPG (100%)** 三个选项；GIF 动图、动态 WebP、AVIF 与视频保留原格式不转码，JPG 对透明像素填充可配置背景色（默认 `#FFFFFF`）并固定 `quality = 1.0`。
- **严格模式（绝不回退缩略图）**：通过被动拦截 API 响应、SSR 水合 JSON、同源 `PinResource` 接口与魔数校验确认真实 `originals/` 原图；探测失败直接报错并保留完整尝试记录（`AttemptRecord[]`），绝不回退到 `1200x` / `736x` 缩略图。
- **全媒体支持**：
  - 静态图（JPG / PNG / WebP / AVIF）
  - GIF 动图（包括 Pinterest 转为静音 MP4 的 GIF）
  - 轮播图与灵感 Pin（Story Pin）多图/混合视频，支持部分保存进度（`已存 k/n`）与失败槽位重试
  - 视频 Pin 直链最高画质 MP4 下载；仅提供 HLS（`.m3u8`）流时弹出复制链接按钮与 `ffmpeg` / `yt-dlp` 下载提示
- **批量保存方式**：默认逐张保存（避免内存暴涨，支持间隔节流）；可切换为打包 ZIP（基于 `fflate` 无压缩 `STORE` 模式，支持超阈值内存提醒，无成功项时不生成空 ZIP）。
- **文件命名与去重记录**：默认模板 `{board}_{title}_{pinId}`，提供 4 套快捷预设（含按画板建子文件夹 `{board}/{title}_{pinId}`）、变量芯片、单图/轮播实时预览、混淆 ID（`e1_...`）保留与 UTF-8 字节截断安全；记录已保存 Pin ID，卡片显示已保存/部分已保存标记，支持导出/导入 JSON（合并或覆盖）与页内确认弹窗清空。
- **快捷键与 Tampermonkey 菜单**：默认按 `S` 键保存悬停卡片或详情页 Pin（自动在 Light DOM 与 Shadow DOM 输入框及 IME 组合输入期间禁用）；Tampermonkey 菜单提供 6 项实时同步命令。
- **域名匹配与安全隔离**：显式匹配 45 个 `*.pinterest.*` 区域域名并排除 `accounts` / `business` / `developers` / `policy` / `help` 子域；全界面采用开放 Shadow DOM + `CSSStyleSheet` / `adoptedStyleSheets`（兼容严格 CSP `default-src 'none'`，不含外部字体/CDN），零 `innerHTML`、零 `window.confirm`、严格最小 9 项 `@grant`（不含 `GM_deleteValue` / `GM_webRequest`）。

---

## English Summary

- **Formats (strictly 3)**: `Original` / `PNG` / `JPG (100%)`. Animated GIFs, animated WebP, AVIF, and videos pass through untouched.
- **Strict mode**: Never falls back to `1200x` or `736x` thumbnails if a genuine `originals/` asset cannot be verified via URL validation + magic bytes.
- **Media types**: Static images, GIFs (including GIF-as-silent-MP4), carousels, Story/Idea Pins (partial `k/n` tracking & failed-slot retry), direct MP4 videos, and HLS-only (`.m3u8`) alerts with separate URL copy and `ffmpeg` command copy actions.
- **Batch delivery**: `Sequential` (default, paced) or `ZIP Archive` (`fflate` STORE mode, memory warning threshold, zero-entry suppression).
- **Naming & dedup**: `{board}_{title}_{pinId}` default, 4 presets, custom tokens, live single/carousel previews, safe `e1_...` ID handling, subfolder mode warnings (`browser` vs `native`/`disabled`/`anchor_blob`), JSON export/import (`merge` / `replace`), and in-Shadow-DOM clear confirmation dialog.
- **Shortcuts & CSP-safe UI**: Configurable hover/detail shortcut (`S` default, suppressed inside inputs across Shadow DOM via `composedPath()`), 6 synced Tampermonkey menu commands, `zh-CN` ↔ `en` live switching, constructable `adoptedStyleSheets` for strict CSP `default-src 'none'`.

---

## 安装 / Installation

### 方式一：从 GitHub Releases 一键安装（推荐）

1. 安装 [Tampermonkey](https://www.tampermonkey.net/)（或兼容脚本管理器）。
2. 打开 [最新 Release](https://github.com/AdaSeraph/PinterestSaver/releases/latest) 或直接点击安装链接：[`pinterest-saver.user.js`](https://github.com/AdaSeraph/PinterestSaver/releases/latest/download/pinterest-saver.user.js)（Tampermonkey 会自动弹出安装界面）。
3. 访问任意受支持的 Pinterest 站点（如 `https://www.pinterest.com/`），右下角出现 **PS** 悬浮工具球即安装成功。

### 方式二：从源码构建

1. 执行构建生成单个脚本文件：`dist/pinterest-saver.user.js`。
2. 将 `dist/pinterest-saver.user.js` 的内容导入 Tampermonkey 新建脚本并保存。

> **子文件夹提示**：命名模板包含 `/`（如 `{board}/{title}_{pinId}`）时，需在 Tampermonkey 设置中将「下载模式」设为 **Browser API**；`native`、`disabled` 或浏览器 `<a>` Blob 回退会自动将 `/` 扁平化为 `_`。ZIP 打包模式在压缩包内始终保留 `/` 目录结构。

---

## 开发、构建与测试 / Development & Testing

要求 Node.js `>= 22.13.0`（E2E 测试使用 Python 3 + Playwright Chromium）。

```bash
# 安装依赖
npm install

# 类型检查（tsconfig.json + tsconfig.node.json + tsconfig.dom-tests.json）
npm run typecheck

# 代码规范与格式检查
npm run lint
npm run format:check

# 单元测试与 happy-dom 组件测试
npm test

# 构建单文件油猴脚本（输出 dist/pinterest-saver.user.js）
npm run build

# AST 级权限、元数据与单文件产物校验
npm run verify:bundle

# 离线 Playwright E2E 测试（需先构建 dist/pinterest-saver.user.js）
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/run_e2e.py --self-test -v
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/run_e2e.py --tier all -v
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/run_e2e.py --tier 5 -v
# 或使用 npm script：
npm run test:e2e
```

---

## 开源协议 / License

本项目采用 [MIT License](LICENSE) 开源。
