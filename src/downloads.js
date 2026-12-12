import { listLockFiles, deleteLockFiles } from './listen-cache.js';

function sizeLabel(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function versionLabel(signature) {
  try {
    const [format, , rate, repeat, gap, recall, real] = JSON.parse(signature);
    if (format !== 'mp3-v1') return '舊版音檔';
    const pause = recall === 'auto' ? '智慧' : recall ? recall + ' 秒' : '關';
    return [
      real ? '原音優先' : '預錄語音', rate + '×', repeat + ' 次',
      '中文後留白 ' + pause, '跟讀 ' + (gap === 'auto' ? '自動' : gap + ' 秒'),
    ].join(' · ');
  } catch { return '設定不明'; }
}

function append(parent, tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  parent.append(el);
  return el;
}

export async function renderDownloads(container, { workspaceId, lessons, onDeleted }) {
  const titles = new Map([
    ['__ALL__', '全部混合'], ['__FAV__', '收藏'], ['__SEARCH__', '搜尋結果'], ['__TODAY__', '今日複習'],
    ...lessons.map(lesson => [lesson.id, lesson.title]),
  ]);
  const title = file => titles.get(file.lessonId) || '已移除課程 ' + file.lessonId;
  container.replaceChildren();
  const panel = append(container, 'details', 'lock-downloads', '');
  const summary = append(panel, 'summary', 'field-label', '離線下載管理');
  const status = append(panel, 'div', 'field-hint', '');
  status.setAttribute('role', 'status');
  const list = append(panel, 'div', 'lock-download-list', '');

  function deleteButton(parent, label, selection) {
    const btn = append(parent, 'button', 'lock-download-delete', label);
    btn.type = 'button';
    const subject = label === '全部移除' ? '全部 ' + selection.length + ' 個' : '「' + title(selection[0]) + '」的';
    btn.setAttribute('aria-label', '移除' + subject + '整課音檔');
    btn.onclick = async () => {
      if (!confirm('要移除這台裝置上' + subject + '整課音檔嗎？\n保留續播和學習進度。下次進入單課鎖屏模式會重新準備。')) return;
      for (const button of list.querySelectorAll('button')) button.disabled = true;
      let removed;
      try {
        removed = await deleteLockFiles(workspaceId, selection);
      } catch {
        status.textContent = '移除失敗，請稍後重試。';
        for (const button of list.querySelectorAll('button')) button.disabled = false;
        return;
      }
      onDeleted?.(removed);
      await refresh(removed.length === selection.length ? '已移除音檔，保留進度。' : '清單已更新，略過有變動的音檔。');
    };
  }

  async function refresh(message = '') {
    list.replaceChildren();
    status.textContent = '正在讀取本機音檔…';
    let files;
    try {
      files = await listLockFiles(workspaceId);
    } catch {
      status.textContent = '無法讀取本機音檔，請重新開啟設定再試。';
      return;
    }
    const total = files.reduce((sum, file) => sum + file.bytes, 0);
    summary.textContent = '離線下載管理 · ' + files.length + ' 個音檔 · ' + sizeLabel(total);
    status.textContent = message + (files.length
      ? '僅列出這台裝置的鎖屏整課音檔。移除後，下次進入單課鎖屏模式會重新準備。'
      : '目前沒有下載。進入單課鎖屏模式即可自動準備整課音檔。');
    if (!files.length) return;
    deleteButton(list, '全部移除', files);
    for (const file of files.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))) {
      const row = append(list, 'div', 'lock-download-row', '');
      const info = append(row, 'div', '', title(file) + ' · ' + sizeLabel(file.bytes));
      append(info, 'div', 'field-hint', versionLabel(file.signature));
      deleteButton(row, '移除', [file]);
    }
  }
  await refresh();
}
