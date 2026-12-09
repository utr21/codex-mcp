import { conversationId } from '../../scripts/conversation-origin.mjs';

export function readScope(query) {
  const value = query.get('scope') || 'all';
  const raw = query.get('conversation');
  const origin = conversationId(raw);
  if (value === 'conversation') return origin ? { value, origin } : null;
  if (raw !== null || !['all', 'none'].includes(value)) return null;
  return { value, origin: null };
}

export function isInScope(origin, scope) {
  return scope.value === 'all' || scope.value === 'conversation' && conversationId(origin) === scope.origin;
}
