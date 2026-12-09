import { redact } from './task-store.mjs';

const label = /^(?:任务标题|标题|任务目标|本轮目标|目标|任务)[：:]\s*(.*)$/;

export function executionTitle(text) {
  const lines = redact(text).slice(0, 8192).split(/\r?\n/)
    .map((line) => line.trim().replace(/^#+\s+|^[-*>]\s+/, '').replace(/^\*\*(.+?)\*\*/, '$1'))
    .filter(Boolean);
  const named = lines.map((line) => label.exec(line)?.[1].trim()).find(Boolean);
  const first = named || lines.find((line) => !/^(?:工作目录|项目目录|目录|工作路径|路径|背景|约束|范围|限制|验收(?:条件|要求)?)[：:]|^(?:```|---|\|)|^[a-z]:[\\/]/i.test(line));
  if (!first) return '';
  const title = first.split(/[。！？](?=\s*[^。！？])/u)[0].replace(/\s+/g, ' ').trim();
  return title.length > 72 ? title.slice(0, 71) + '…' : title;
}
