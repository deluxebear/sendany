import type { PeerInfo } from '../net/signaling';
import type { ChatMessageItem } from './session';

const STORAGE_CHAT_HISTORY_KEY = 'sendany_chat_history_v1';
const STORAGE_CHAT_DRAFTS_KEY = 'sendany_chat_drafts_v1';
const MAX_MESSAGES_PER_PEER = 120;
const MAX_STORED_PEERS = 20;
const MAX_STORED_DRAFTS = 30;

interface StoredMessageRecord {
  id: string;
  fromSelf: boolean;
  text: string;
  sentAt: number;
}

interface StoredPeerChatEntry {
  updatedAt: number;
  messages: StoredMessageRecord[];
}

interface StoredDraftEntry {
  updatedAt: number;
  text: string;
}

function readJsonMap<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

function writeJsonMap<T>(key: string, data: Record<string, T>): void {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function pruneOldest<T extends { updatedAt: number }>(
  map: Record<string, T>,
  maxEntries: number,
): Record<string, T> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export function getPeerStorageKey(peer: Pick<PeerInfo, 'clientId' | 'name'>): string {
  const cid = peer.clientId?.trim();
  return cid ? `cid:${cid}` : `name:${peer.name}`;
}

export function loadChatHistory(peerKey: string, currentPeerId: string): ChatMessageItem[] {
  const map = readJsonMap<StoredPeerChatEntry>(STORAGE_CHAT_HISTORY_KEY);
  const entry = map[peerKey];
  if (!entry || !Array.isArray(entry.messages)) return [];
  return entry.messages
    .filter(
      (m): m is StoredMessageRecord =>
        Boolean(m) &&
        typeof m.id === 'string' &&
        typeof m.text === 'string' &&
        typeof m.sentAt === 'number',
    )
    .map((m) => ({
      id: m.id,
      peerId: currentPeerId,
      fromSelf: Boolean(m.fromSelf),
      text: m.text,
      sentAt: m.sentAt,
      isNew: false,
    }));
}

export function saveChatHistory(peerKey: string, messages: ChatMessageItem[]): void {
  const map = readJsonMap<StoredPeerChatEntry>(STORAGE_CHAT_HISTORY_KEY);
  if (messages.length === 0) {
    delete map[peerKey];
  } else {
    const trimmed = messages.slice(-MAX_MESSAGES_PER_PEER).map((m) => ({
      id: m.id,
      fromSelf: m.fromSelf,
      text: m.text,
      sentAt: m.sentAt,
    }));
    map[peerKey] = {
      updatedAt: Date.now(),
      messages: trimmed,
    };
  }
  writeJsonMap(STORAGE_CHAT_HISTORY_KEY, pruneOldest(map, MAX_STORED_PEERS));
}

export function clearChatHistory(peerKey: string): void {
  const map = readJsonMap<StoredPeerChatEntry>(STORAGE_CHAT_HISTORY_KEY);
  if (peerKey in map) {
    delete map[peerKey];
    writeJsonMap(STORAGE_CHAT_HISTORY_KEY, map);
  }
}

export function loadChatDraft(peerKey: string): string {
  const map = readJsonMap<StoredDraftEntry>(STORAGE_CHAT_DRAFTS_KEY);
  const entry = map[peerKey];
  return typeof entry?.text === 'string' ? entry.text : '';
}

export function saveChatDraft(peerKey: string, draft: string): void {
  const map = readJsonMap<StoredDraftEntry>(STORAGE_CHAT_DRAFTS_KEY);
  if (!draft.trim()) {
    if (peerKey in map) {
      delete map[peerKey];
      writeJsonMap(STORAGE_CHAT_DRAFTS_KEY, map);
    }
    return;
  }
  map[peerKey] = {
    updatedAt: Date.now(),
    text: draft,
  };
  writeJsonMap(STORAGE_CHAT_DRAFTS_KEY, pruneOldest(map, MAX_STORED_DRAFTS));
}
