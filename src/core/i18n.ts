import type { ImportErrorCode } from './dedup';
import type { DeliveryMode, Locale, OutputFormat, QueueItemStatus, SaverErrorCode } from './types';

const zhCN = {
  // App & Panel Chrome
  'app.name': 'PinterestSaver',
  'panel.toggleOpen': '展开 PinterestSaver 面板',
  'panel.toggleClose': '收起 PinterestSaver 面板',
  'panel.close': '关闭',
  'panel.collapse': '收起',
  'panel.badgeAria': '进行中 {active}，已完成 {done}/{total}',
  'panel.tabsAria': '控制面板标签页',
  'toast.regionAria': '通知消息',
  'tab.actions': '操作',
  'tab.queue': '队列与日志',
  'tab.settings': '设置',

  // Common
  'common.confirm': '确定',
  'common.cancel': '取消',
  'common.dismiss': '知道了',

  // Strictly 3 Output Format Options (R2)
  'format.label': '输出格式',
  'format.original': '原格式',
  'format.png': 'PNG',
  'format.jpg': 'JPG (100%)',
  'format.hint': '原生分辨率保存；GIF 动图与视频保留原格式不转码',

  // Delivery Modes (R5)
  'delivery.label': '批量保存方式',
  'delivery.sequential': '逐张保存',
  'delivery.zip': '打包 ZIP',
  'delivery.zipHint': '仅打包成功项（无压缩 STORE），避免内存暴涨',

  // Batch Controls & Selection (R1)
  'batch.selectMode': '多选模式',
  'batch.selectModeOff': '退出多选',
  'batch.selectAll': '全选已加载',
  'batch.invertSelect': '反选',
  'batch.clearSelect': '清空选择',
  'batch.downloadSelected': '下载已选 ({count})',
  'batch.downloadLoaded': '一键保存已加载 ({count})',
  'batch.skipSaved': '跳过已保存',
  'batch.counts': '已选 {selected} / 已加载 {loaded}',
  'batch.noSelection': '请先选择至少一个 Pin',
  'batch.noLoaded': '当前页面未发现可保存的 Pin',
  'batch.allSkipped': '所选 Pin 均已保存（已跳过 {count} 项）',
  'batch.moreIdeasExcluded': '已自动排除画板「更多灵感」推荐项',

  // Card Overlays & Detail Button (R1, R6)
  'card.save': '保存原图',
  'card.saving': '保存中…',
  'card.select': '选择此 Pin',
  'card.selected': '已选中',
  'card.badgeSaved': '已保存',
  'card.badgePartial': '已存 {saved}/{total}',
  'card.failed': '保存失败',
  'detail.save': '保存原生画质',
  'detail.saveWithType': '保存 {type}',
  'detail.saved': '已保存原画',
  'detail.partial': '部分已保存 ({saved}/{total})',

  // Media Type Labels (R4)
  'media.image': '图片',
  'media.gif': 'GIF 动图',
  'media.gifMp4': 'GIF (MP4)',
  'media.video': 'MP4 视频',
  'media.hls': 'HLS 视频',
  'media.carousel': '轮播图',
  'media.story': '灵感 Pin',
  'media.unknown': '媒体',

  // Queue, Logs & HLS (R4, R5, R7)
  'queue.empty': '暂无下载任务',
  'queue.summary': '完成 {saved} · 跳过 {skipped} · 失败 {failed} · HLS {hls} / 共 {total}',
  'queue.progress': '进度 {done}/{total} ({percent}%)',
  'queue.progressAria': '下载队列总进度',
  'queue.pause': '暂停',
  'queue.resume': '继续',
  'queue.cancel': '取消',
  'queue.retry': '重试',
  'queue.retryFailed': '重试失败 ({count})',
  'queue.clearLog': '清空日志',
  'queue.copyUrl': '复制链接',
  'queue.copied': '已复制到剪贴板',
  'queue.copyFailed': '复制失败，请手动复制',
  'queue.attempts': '尝试记录 ({count})',
  'queue.status.pending': '等待中',
  'queue.status.resolving': '解析原图中',
  'queue.status.downloading': '下载中',
  'queue.status.transcoding': '转换格式中',
  'queue.status.saving': '保存中',
  'queue.status.saved': '已保存',
  'queue.status.skipped': '已跳过',
  'queue.status.hls_only': '仅 HLS 流',
  'queue.status.failed': '失败',
  'queue.status.cancelled': '已取消',
  'queue.hlsTitle': '检测到仅 HLS (.m3u8) 视频流',
  'queue.hlsTip': "请使用 ffmpeg 或 yt-dlp 下载：ffmpeg -i '{url}' -c copy output.mp4",
  'queue.hlsCopyCmd': '复制 ffmpeg 命令',
  'queue.zipPacking': '正在打包 ZIP ({count} 项)…',
  'queue.zipEmpty': '无成功文件可打包，已取消生成空 ZIP',
  'queue.zipSaved': 'ZIP 已保存：{filename}（{count} 项）',
  'queue.zipFailed': 'ZIP 打包失败：{message}',
  'queue.zipCancelled': 'ZIP 打包已取消',
  'queue.zipMemoryWarn':
    '当前待打包体积约 {sizeMb} MB，超过 {limitMb} MB 阈值，建议切换为「逐张保存」以降低内存占用',

  // Settings, Template Presets, Preview, Hotkey, History (R6, R7, R9)
  'settings.language': '界面语言',
  'settings.langZh': '简体中文',
  'settings.langEn': 'English',
  'settings.template': '文件命名模板',
  'settings.templatePlaceholder': '{board}_{title}_{pinId}',
  'settings.templatePresets': '快捷预设',
  'settings.preset.0': '默认（画板_标题_ID）',
  'settings.preset.1': '按画板建子文件夹',
  'settings.preset.2': 'ID 优先',
  'settings.preset.3': '画板文件夹/ID',
  'settings.tokens': '可用变量',
  'settings.token.board': '画板或来源',
  'settings.token.title': '标题',
  'settings.token.pinId': 'Pin ID',
  'settings.token.author': '作者',
  'settings.token.index': '序号 (01, 02...)',
  'settings.token.ext': '扩展名',
  'settings.previewSingle': '单图预览',
  'settings.previewCarousel': '轮播预览',
  'settings.subfolderNotice':
    '提示：模板含 / 子文件夹时，需 Tampermonkey 下载模式为 Browser API；Native 或 <a> 回退会自动将 / 扁平化为 _',
  'settings.subfolderNativeWarn': '当前下载模式为 {mode}，无法直接创建子文件夹，保存时将扁平化为 _',
  'settings.downloadModeDisabled':
    '当前 Tampermonkey 下载模式为 disabled，已自动使用浏览器 Blob 下载',
  'settings.deliveryZipSubfolderHint': 'ZIP 打包模式会在压缩包内保留 / 子文件夹结构',
  'settings.hotkey': '悬停快捷键',
  'settings.hotkeyEnabled': '启用悬停快捷键保存',
  'settings.hotkeyKey': '快捷键按键',
  'settings.hotkeyHint': '悬停在卡片上或详情页按 {key} 键保存（输入框内自动禁用）',
  'settings.hotkeyInvalid': '请输入单个字母、数字或可见符号',
  'settings.history': '已保存记录',
  'settings.historyCount': '已记录 {count} 个 Pin',
  'settings.historyClear': '清空记录',
  'settings.historyClearTitle': '确认清空记录',
  'settings.historyClearConfirm': '确定清空全部 {count} 条已保存记录吗？此操作不可撤销。',
  'settings.historyCleared': '已清空保存记录',
  'settings.historyExport': '导出 JSON',
  'settings.historyExportCopy': '复制 JSON',
  'settings.historyExported': '已导出 {count} 条记录',
  'settings.historyImport': '导入 JSON',
  'settings.historyImportMode': '导入模式',
  'settings.historyImportFile': '选择 JSON 文件',
  'settings.historyImportPaste': '或粘贴 JSON 内容',
  'settings.historyImportPlaceholder': '在此粘贴导出的 JSON 记录…',
  'settings.historyImportApply': '执行导入',
  'settings.historyImportFileError': '读取文件失败',
  'settings.historyImportMerge': '合并导入',
  'settings.historyImportReplace': '覆盖导入',
  'settings.historyImported': '成功导入 {count} 条记录（共 {total} 条）',
  'settings.historyImportInvalid': '导入失败：JSON 格式无效或不符合记录结构',
  'settings.historyImportError.INVALID_JSON': 'JSON 语法无效',
  'settings.historyImportError.INVALID_ROOT': '根节点必须是对象',
  'settings.historyImportError.UNSUPPORTED_SCHEMA_VERSION': '不支持的历史记录版本',
  'settings.historyImportError.INVALID_RECORDS': 'records 字段必须是对象',
  'settings.historyImportError.FORBIDDEN_KEY': '检测到不安全的属性名',
  'settings.historyImportError.INVALID_RECORD': '存在不符合格式的 Pin 记录',
  'settings.historyImportError.INVALID_MODE': '无效的导入模式',
  'settings.concurrency': '并发解析数',
  'settings.saveDelay': '逐张保存间隔 (ms)',
  'settings.zipWarnMb': 'ZIP 内存提醒阈值 (MB)',
  'settings.jpegBg': 'JPG 透明填充背景色',

  // All 9 SaverErrorCode Messages
  'error.ORIGINAL_NOT_FOUND': '严格模式：未找到真实的 originals/ 原图，已跳过（绝不回退缩略图）',
  'error.HLS_ONLY_VIDEO': '该视频仅提供 HLS (.m3u8) 流，未找到直链 MP4',
  'error.API_ERROR': 'Pinterest 接口返回异常',
  'error.NETWORK_ERROR': '网络请求失败或超时',
  'error.INVALID_MEDIA_BYTES': '响应内容不是有效的图片/视频文件（可能为错误页）',
  'error.TRANSCODE_FAILED': '图片格式转换失败',
  'error.DOWNLOAD_FAILED': '文件保存失败',
  'error.DOWNLOAD_NOT_WHITELISTED':
    '扩展名不在 Tampermonkey 下载白名单中，请检查设置或使用浏览器回退下载',
  'error.ABORTED': '操作已取消',

  // Notices & Toasts
  'notice.gif_preserved': '已保留 GIF 动图原格式（未转码）',
  'notice.anim_webp_preserved': '已保留动态 WebP 原格式（未转码）',
  'notice.video_preserved': '视频已保留 MP4 原格式（未转码）',
  'notice.avif_preserved': 'AVIF 图片暂不转码，已保留原格式',
  'notice.subfolder_flattened': '当前下载方式不支持子文件夹，已将路径分隔符 / 替换为 _',
  'notice.format_passthrough': '原文件已是目标格式，已无损直通保存',
  'notice.saved_one': '已保存：{filename}',
  'notice.video_is_mp4': '该动图在 Pinterest 上为静音 MP4，已保存为 MP4',
  'notice.download_fallback': 'GM_download 不可用，已自动切换为浏览器 Blob 下载',
  'notice.obfuscated_id': '检测到混淆 Pin ID（e1_...），已跳过数字接口查询',
  'notice.soft_404': '该 Pin 页面似乎已失效或被删除',
  'notice.zip_warn_title': 'ZIP 体积较大提醒',
  'notice.save_started': '开始保存…',

  // Tampermonkey Menu Commands (R7)
  'menu.openPanel': '打开 / 收起控制面板',
  'menu.format': '输出格式：{value}',
  'menu.delivery': '批量方式：{value}',
  'menu.skipSaved': '跳过已保存：{state}',
  'menu.on': '开启',
  'menu.off': '关闭',
  'menu.downloadLoaded': '保存当前页已加载 Pin',
  'menu.language': '语言：简体中文 → English',
} as const;

export type I18nKey = keyof typeof zhCN;
export type I18nDictionary = Record<I18nKey, string>;

const en: I18nDictionary = {
  // App & Panel Chrome
  'app.name': 'PinterestSaver',
  'panel.toggleOpen': 'Open PinterestSaver panel',
  'panel.toggleClose': 'Close PinterestSaver panel',
  'panel.close': 'Close',
  'panel.collapse': 'Collapse',
  'panel.badgeAria': '{active} active, {done}/{total} done',
  'panel.tabsAria': 'Panel tabs',
  'toast.regionAria': 'Notifications',
  'tab.actions': 'Actions',
  'tab.queue': 'Queue & Log',
  'tab.settings': 'Settings',

  // Common
  'common.confirm': 'Confirm',
  'common.cancel': 'Cancel',
  'common.dismiss': 'Dismiss',

  // Strictly 3 Output Format Options (R2)
  'format.label': 'Output Format',
  'format.original': 'Original',
  'format.png': 'PNG',
  'format.jpg': 'JPG (100%)',
  'format.hint': 'Native resolution; animated GIFs and videos are never transcoded',

  // Delivery Modes (R5)
  'delivery.label': 'Batch Delivery',
  'delivery.sequential': 'Sequential',
  'delivery.zip': 'ZIP Archive',
  'delivery.zipHint': 'Packs succeeded items only (STORE mode, no recompression)',

  // Batch Controls & Selection (R1)
  'batch.selectMode': 'Multi-select',
  'batch.selectModeOff': 'Exit Select',
  'batch.selectAll': 'Select All',
  'batch.invertSelect': 'Invert',
  'batch.clearSelect': 'Clear',
  'batch.downloadSelected': 'Download Selected ({count})',
  'batch.downloadLoaded': 'Save All Loaded ({count})',
  'batch.skipSaved': 'Skip already saved',
  'batch.counts': 'Selected {selected} / Loaded {loaded}',
  'batch.noSelection': 'Select at least one Pin first',
  'batch.noLoaded': 'No Pins found on this page',
  'batch.allSkipped': 'All selected Pins were already saved ({count} skipped)',
  'batch.moreIdeasExcluded': 'Board "More Ideas" recommendations excluded',

  // Card Overlays & Detail Button (R1, R6)
  'card.save': 'Save Original',
  'card.saving': 'Saving…',
  'card.select': 'Select this Pin',
  'card.selected': 'Selected',
  'card.badgeSaved': 'Saved',
  'card.badgePartial': '{saved}/{total}',
  'card.failed': 'Failed',
  'detail.save': 'Save Native Quality',
  'detail.saveWithType': 'Save {type}',
  'detail.saved': 'Saved',
  'detail.partial': 'Partially Saved ({saved}/{total})',

  // Media Type Labels (R4)
  'media.image': 'Image',
  'media.gif': 'GIF',
  'media.gifMp4': 'GIF (MP4)',
  'media.video': 'MP4 Video',
  'media.hls': 'HLS Video',
  'media.carousel': 'Carousel',
  'media.story': 'Story Pin',
  'media.unknown': 'Media',

  // Queue, Logs & HLS (R4, R5, R7)
  'queue.empty': 'No download tasks yet',
  'queue.summary':
    'Saved {saved} · Skipped {skipped} · Failed {failed} · HLS {hls} / Total {total}',
  'queue.progress': 'Progress {done}/{total} ({percent}%)',
  'queue.progressAria': 'Download queue progress',
  'queue.pause': 'Pause',
  'queue.resume': 'Resume',
  'queue.cancel': 'Cancel',
  'queue.retry': 'Retry',
  'queue.retryFailed': 'Retry Failed ({count})',
  'queue.clearLog': 'Clear Log',
  'queue.copyUrl': 'Copy URL',
  'queue.copied': 'Copied to clipboard',
  'queue.copyFailed': 'Copy failed, please copy manually',
  'queue.attempts': 'Attempts ({count})',
  'queue.status.pending': 'Pending',
  'queue.status.resolving': 'Resolving',
  'queue.status.downloading': 'Downloading',
  'queue.status.transcoding': 'Converting',
  'queue.status.saving': 'Saving',
  'queue.status.saved': 'Saved',
  'queue.status.skipped': 'Skipped',
  'queue.status.hls_only': 'HLS Only',
  'queue.status.failed': 'Failed',
  'queue.status.cancelled': 'Cancelled',
  'queue.hlsTitle': 'HLS-only (.m3u8) video stream detected',
  'queue.hlsTip': "Use ffmpeg or yt-dlp: ffmpeg -i '{url}' -c copy output.mp4",
  'queue.hlsCopyCmd': 'Copy ffmpeg Command',
  'queue.zipPacking': 'Packing ZIP ({count} items)…',
  'queue.zipEmpty': 'No succeeded files to pack; empty ZIP skipped',
  'queue.zipSaved': 'ZIP saved: {filename} ({count} items)',
  'queue.zipFailed': 'ZIP packing failed: {message}',
  'queue.zipCancelled': 'ZIP packing cancelled',
  'queue.zipMemoryWarn':
    'Estimated ZIP size is ~{sizeMb} MB (above {limitMb} MB limit). Consider switching to Sequential mode to reduce memory usage.',

  // Settings, Template Presets, Preview, Hotkey, History (R6, R7, R9)
  'settings.language': 'Language',
  'settings.langZh': '简体中文',
  'settings.langEn': 'English',
  'settings.template': 'Filename Template',
  'settings.templatePlaceholder': '{board}_{title}_{pinId}',
  'settings.templatePresets': 'Presets',
  'settings.preset.0': 'Default (Board_Title_ID)',
  'settings.preset.1': 'Folder by Board',
  'settings.preset.2': 'ID First',
  'settings.preset.3': 'Board Folder / ID',
  'settings.tokens': 'Tokens',
  'settings.token.board': 'Board / Source',
  'settings.token.title': 'Title',
  'settings.token.pinId': 'Pin ID',
  'settings.token.author': 'Author',
  'settings.token.index': 'Index (01, 02...)',
  'settings.token.ext': 'Extension',
  'settings.previewSingle': 'Single Preview',
  'settings.previewCarousel': 'Carousel Preview',
  'settings.subfolderNotice':
    'Note: "/" subfolders require Tampermonkey Browser API download mode; Native or <a> fallback flattens "/" to "_".',
  'settings.subfolderNativeWarn':
    'Current download mode is {mode}; subfolders cannot be created and "/" will be flattened to "_".',
  'settings.downloadModeDisabled':
    'Tampermonkey download mode is disabled; using browser Blob download fallback.',
  'settings.deliveryZipSubfolderHint':
    'ZIP mode preserves "/" subfolders inside the archive regardless of download mode.',
  'settings.hotkey': 'Hover Hotkey',
  'settings.hotkeyEnabled': 'Enable hover hotkey save',
  'settings.hotkeyKey': 'Shortcut Key',
  'settings.hotkeyHint':
    'Press {key} while hovering a card or on a Pin detail page (disabled in inputs)',
  'settings.hotkeyInvalid': 'Enter a single letter, digit, or printable symbol',
  'settings.history': 'Saved History',
  'settings.historyCount': '{count} Pins recorded',
  'settings.historyClear': 'Clear History',
  'settings.historyClearTitle': 'Confirm Clear History',
  'settings.historyClearConfirm': 'Clear all {count} saved Pin records? This cannot be undone.',
  'settings.historyCleared': 'Saved history cleared',
  'settings.historyExport': 'Export JSON',
  'settings.historyExportCopy': 'Copy JSON',
  'settings.historyExported': 'Exported {count} records',
  'settings.historyImport': 'Import JSON',
  'settings.historyImportMode': 'Import Mode',
  'settings.historyImportFile': 'Choose JSON File',
  'settings.historyImportPaste': 'Or paste JSON',
  'settings.historyImportPlaceholder': 'Paste exported JSON history here…',
  'settings.historyImportApply': 'Import',
  'settings.historyImportFileError': 'Failed to read file',
  'settings.historyImportMerge': 'Merge',
  'settings.historyImportReplace': 'Replace',
  'settings.historyImported': 'Imported {count} records ({total} total)',
  'settings.historyImportInvalid': 'Import failed: invalid JSON or history schema',
  'settings.historyImportError.INVALID_JSON': 'Invalid JSON syntax',
  'settings.historyImportError.INVALID_ROOT': 'Root value must be an object',
  'settings.historyImportError.UNSUPPORTED_SCHEMA_VERSION': 'Unsupported history schema version',
  'settings.historyImportError.INVALID_RECORDS': 'Records field must be an object',
  'settings.historyImportError.FORBIDDEN_KEY': 'Unsafe property key detected',
  'settings.historyImportError.INVALID_RECORD': 'One or more Pin records are invalid',
  'settings.historyImportError.INVALID_MODE': 'Invalid import mode',
  'settings.concurrency': 'Fetch Concurrency',
  'settings.saveDelay': 'Sequential Save Delay (ms)',
  'settings.zipWarnMb': 'ZIP Memory Warning (MB)',
  'settings.jpegBg': 'JPG Alpha Background',

  // All 9 SaverErrorCode Messages
  'error.ORIGINAL_NOT_FOUND':
    'Strict mode: genuine originals/ image not found; skipped (never falls back to thumbnails)',
  'error.HLS_ONLY_VIDEO': 'This video only provides an HLS (.m3u8) stream; no direct MP4 found',
  'error.API_ERROR': 'Pinterest API returned an error',
  'error.NETWORK_ERROR': 'Network request failed or timed out',
  'error.INVALID_MEDIA_BYTES': 'Response body is not valid media bytes (possible error page)',
  'error.TRANSCODE_FAILED': 'Image format transcoding failed',
  'error.DOWNLOAD_FAILED': 'File download failed',
  'error.DOWNLOAD_NOT_WHITELISTED':
    'File extension is not in the Tampermonkey download whitelist; check settings or fallback download',
  'error.ABORTED': 'Operation aborted',

  // Notices & Toasts
  'notice.gif_preserved': 'Animated GIF preserved in original format (not transcoded)',
  'notice.anim_webp_preserved': 'Animated WebP preserved in original format (not transcoded)',
  'notice.video_preserved': 'Video preserved as original MP4 (not transcoded)',
  'notice.avif_preserved': 'AVIF preserved in original format (not transcoded)',
  'notice.subfolder_flattened':
    'Subfolders unsupported in current download mode; "/" replaced with "_"',
  'notice.format_passthrough': 'Source already matches target format; saved without re-encoding',
  'notice.saved_one': 'Saved: {filename}',
  'notice.video_is_mp4': 'This animated Pin is stored as a silent MP4 on Pinterest; saved as MP4',
  'notice.download_fallback': 'GM_download unavailable; fell back to browser Blob download',
  'notice.obfuscated_id': 'Obfuscated Pin ID (e1_...) detected; skipped numeric API lookup',
  'notice.soft_404': 'This Pin page appears deleted or unavailable',
  'notice.zip_warn_title': 'Large ZIP Warning',
  'notice.save_started': 'Starting save…',

  // Tampermonkey Menu Commands (R7)
  'menu.openPanel': 'Toggle Panel',
  'menu.format': 'Format: {value}',
  'menu.delivery': 'Delivery: {value}',
  'menu.skipSaved': 'Skip Saved: {state}',
  'menu.on': 'ON',
  'menu.off': 'OFF',
  'menu.downloadLoaded': 'Save Loaded Pins',
  'menu.language': 'Language: English → 简体中文',
};

export const DICTIONARIES: Readonly<Record<Locale, I18nDictionary>> = {
  'zh-CN': zhCN,
  en,
};

export const ERROR_I18N_KEYS: Readonly<Record<SaverErrorCode, I18nKey>> = {
  ORIGINAL_NOT_FOUND: 'error.ORIGINAL_NOT_FOUND',
  HLS_ONLY_VIDEO: 'error.HLS_ONLY_VIDEO',
  API_ERROR: 'error.API_ERROR',
  NETWORK_ERROR: 'error.NETWORK_ERROR',
  INVALID_MEDIA_BYTES: 'error.INVALID_MEDIA_BYTES',
  TRANSCODE_FAILED: 'error.TRANSCODE_FAILED',
  DOWNLOAD_FAILED: 'error.DOWNLOAD_FAILED',
  DOWNLOAD_NOT_WHITELISTED: 'error.DOWNLOAD_NOT_WHITELISTED',
  ABORTED: 'error.ABORTED',
};

export const QUEUE_STATUS_I18N_KEYS: Readonly<Record<QueueItemStatus, I18nKey>> = {
  pending: 'queue.status.pending',
  resolving: 'queue.status.resolving',
  downloading: 'queue.status.downloading',
  transcoding: 'queue.status.transcoding',
  saving: 'queue.status.saving',
  saved: 'queue.status.saved',
  skipped: 'queue.status.skipped',
  hls_only: 'queue.status.hls_only',
  failed: 'queue.status.failed',
  cancelled: 'queue.status.cancelled',
};

export const FORMAT_I18N_KEYS: Readonly<Record<OutputFormat, I18nKey>> = {
  original: 'format.original',
  png: 'format.png',
  jpg: 'format.jpg',
};

export const DELIVERY_I18N_KEYS: Readonly<Record<DeliveryMode, I18nKey>> = {
  sequential: 'delivery.sequential',
  zip: 'delivery.zip',
};

export const IMPORT_ERROR_I18N_KEYS: Readonly<Record<ImportErrorCode, I18nKey>> = {
  INVALID_JSON: 'settings.historyImportError.INVALID_JSON',
  INVALID_ROOT: 'settings.historyImportError.INVALID_ROOT',
  UNSUPPORTED_SCHEMA_VERSION: 'settings.historyImportError.UNSUPPORTED_SCHEMA_VERSION',
  INVALID_RECORDS: 'settings.historyImportError.INVALID_RECORDS',
  FORBIDDEN_KEY: 'settings.historyImportError.FORBIDDEN_KEY',
  INVALID_RECORD: 'settings.historyImportError.INVALID_RECORD',
  INVALID_MODE: 'settings.historyImportError.INVALID_MODE',
};

export type I18nParams = Readonly<Record<string, string | number>>;

const INTERPOLATION_RE = /\{([a-zA-Z0-9_]+)\}/g;

export function t(locale: Locale, key: I18nKey, params?: I18nParams): string {
  const dict = Object.prototype.hasOwnProperty.call(DICTIONARIES, locale)
    ? DICTIONARIES[locale]
    : DICTIONARIES['zh-CN'];
  const fallbackDict = DICTIONARIES['zh-CN'];
  const template = Object.prototype.hasOwnProperty.call(dict, key)
    ? dict[key]
    : Object.prototype.hasOwnProperty.call(fallbackDict, key)
      ? fallbackDict[key]
      : String(key);
  if (!params) {
    return template;
  }
  return template.replace(INTERPOLATION_RE, (match, token: string) => {
    if (Object.prototype.hasOwnProperty.call(params, token)) {
      return String(params[token]);
    }
    return match;
  });
}

export function formatSaverError(locale: Locale, code: SaverErrorCode): string {
  const key = Object.prototype.hasOwnProperty.call(ERROR_I18N_KEYS, code)
    ? ERROR_I18N_KEYS[code]
    : undefined;
  return key ? t(locale, key) : String(code);
}

export interface I18nController {
  getLocale(): Locale;
  setLocale(next: Locale): void;
  t(key: I18nKey, params?: I18nParams): string;
  subscribe(listener: (locale: Locale) => void): () => void;
}

export function createI18n(initialLocale: Locale = 'zh-CN'): I18nController {
  let current: Locale = initialLocale === 'en' ? 'en' : 'zh-CN';
  const listeners = new Set<(locale: Locale) => void>();

  return {
    getLocale(): Locale {
      return current;
    },
    setLocale(next: Locale): void {
      const normalized: Locale = next === 'en' ? 'en' : 'zh-CN';
      if (normalized === current) {
        return;
      }
      current = normalized;
      for (const listener of [...listeners]) {
        listener(current);
      }
    },
    t(key: I18nKey, params?: I18nParams): string {
      return t(current, key, params);
    },
    subscribe(listener: (locale: Locale) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
