import { THREAD_ID } from './session-activity.mjs';

export function conversationId(value) {
  return typeof value === 'string' && THREAD_ID.test(value) ? value.toLowerCase() : null;
}

export const originParameter = {
  type: 'string',
  description: '发起此次执行的 Antigravity 对话 UUID。仅在宿主或用户提供确切 ID 时填写。此字段不授予唤醒权限。',
};

export function executionOrigin(value) {
  if (value === undefined) return null;
  const id = conversationId(value);
  if (!id) throw new Error('origin_conversation_id 必须是有效的 Antigravity 对话 UUID。');
  return id;
}
