import { useEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { sharedSearchIndex } from '../../product/messageSearch';
import { classifySidebarConversations } from '../../product/conversationEligibility';

/** The unlocked session the shared index was built for; another session (or none) empties it first. */
let indexSession: unknown;
/** Per chat: the last-activity time its indexed history covers. Newer activity marks the chat to be read again. */
const indexedAsOf = new Map<string, number>();
/** History reads at a time, so a long chat list doesn't open every record at once. */
const READ_CONCURRENCY = 3;

/** Runs `task` over `items` with at most `limit` in flight. */
export const mapLimit = async <T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const at = next; next += 1; results[at] = await task(items[at]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

/**
 * Builds the in-memory search index lazily, the first time search opens after unlock, from the history this
 * tab already reads locally. The open chat uses its live messages. Nothing is fetched from the network.
 */
/**
 * Chats whose history must be read (again): not in the index yet, or with activity newer than what was indexed.
 * The open chat is skipped only when its live messages are already in the index (a new session empties it).
 */
export const staleRooms = (roomIds: readonly string[], state: { openRoom?: string; openHasMessages: boolean; indexed: (roomId: string) => boolean; activity: (roomId: string) => number; asOf: (roomId: string) => number | undefined }): string[] =>
  roomIds.filter((roomId) => !(roomId === state.openRoom && state.openHasMessages && state.indexed(roomId))
    && (!state.indexed(roomId) || state.activity(roomId) > (state.asOf(roomId) ?? -1)));

export const useChatSearch = (enabled: boolean): { version: number; loading: boolean } => {
  const { accountState, plaintextSession, conversations, savedConversations = conversations, unavailableConversations = [], readRoomHistory, channelHash, messages, chatList = {} } = useChat();
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const ready = accountState === 'ready';
  const roomIds = useMemo(() => classifySidebarConversations(savedConversations, unavailableConversations).chats.map((item) => item.roomId), [savedConversations, unavailableConversations]);
  const roomKey = roomIds.join(',');
  const activity = (roomId: string): number => chatList[roomId]?.at ?? 0;
  const activityKey = roomIds.map((roomId) => `${roomId}:${activity(roomId)}`).join(',');
  const liveRoom = useRef<string>();
  // Read through a ref so a new function identity never restarts loading.
  const reader = useRef(readRoomHistory); reader.current = readRoomHistory;
  // The open chat's live messages always win over a stored read that finishes later.
  const openRoom = useRef({ id: channelHash, live: messages.length > 0 }); openRoom.current = { id: channelHash, live: messages.length > 0 };

  if (!ready || indexSession !== plaintextSession) { sharedSearchIndex.clear(); indexedAsOf.clear(); indexSession = ready ? plaintextSession : undefined; }

  useEffect(() => {
    if (!enabled || !ready) return undefined;
    let alive = true;
    const scope = plaintextSession;
    for (const roomId of sharedSearchIndex.roomIds()) if (!roomIds.includes(roomId)) sharedSearchIndex.dropRoom(roomId);
    const stale = staleRooms(roomIds, { openRoom: channelHash, openHasMessages: messages.length > 0, indexed: (roomId) => sharedSearchIndex.hasRoom(roomId), activity, asOf: (roomId) => indexedAsOf.get(roomId) });
    const read = reader.current;
    if (!read || stale.length === 0) { setLoading(false); return undefined; }
    setLoading(true);
    const asOf = new Map(stale.map((roomId) => [roomId, activity(roomId)]));
    void mapLimit(stale, READ_CONCURRENCY, async (roomId) => [roomId, await read(roomId).catch(() => [])] as const).then((loaded) => {
      if (!alive || indexSession !== scope) return;
      for (const [roomId, history] of loaded) { if (roomId === openRoom.current.id && openRoom.current.live) continue; sharedSearchIndex.setRoom(roomId, history); indexedAsOf.set(roomId, asOf.get(roomId) ?? 0); }
      setVersion((value) => value + 1);
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  // activityKey stands for roomIds and their last activity; the open chat is handled below.
  }, [enabled, ready, activityKey, plaintextSession]);

  useEffect(() => {
    if (!enabled || !ready || !channelHash || !roomIds.includes(channelHash)) return;
    if (messages.length === 0 && liveRoom.current !== channelHash) return;
    liveRoom.current = channelHash;
    sharedSearchIndex.setRoom(channelHash, messages);
    indexedAsOf.set(channelHash, activity(channelHash));
    setVersion((value) => value + 1);
  }, [enabled, ready, channelHash, messages, roomKey, plaintextSession]);

  return { version, loading };
};
