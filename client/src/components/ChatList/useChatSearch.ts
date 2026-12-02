import { useEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { sharedSearchIndex } from '../../product/messageSearch';
import { classifySidebarConversations } from '../../product/conversationEligibility';

/** The unlocked session the shared index was built for; another session (or none) empties it first. */
let indexSession: unknown;

/**
 * Builds the in-memory search index lazily, the first time search opens after unlock, from the history this
 * tab already reads locally. The open chat uses its live messages. Nothing is fetched from the network.
 */
export const useChatSearch = (enabled: boolean): { version: number; loading: boolean } => {
  const { accountState, plaintextSession, conversations, savedConversations = conversations, unavailableConversations = [], readRoomHistory, channelHash, messages } = useChat();
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const ready = accountState === 'ready';
  const roomIds = useMemo(() => classifySidebarConversations(savedConversations, unavailableConversations).chats.map((item) => item.roomId), [savedConversations, unavailableConversations]);
  const roomKey = roomIds.join(',');
  const liveRoom = useRef<string>();
  // Read through a ref so a new function identity never restarts loading.
  const reader = useRef(readRoomHistory); reader.current = readRoomHistory;

  if (!ready || indexSession !== plaintextSession) { sharedSearchIndex.clear(); indexSession = ready ? plaintextSession : undefined; }

  useEffect(() => {
    if (!enabled || !ready) return undefined;
    let alive = true;
    const scope = plaintextSession;
    for (const roomId of sharedSearchIndex.roomIds()) if (!roomIds.includes(roomId)) sharedSearchIndex.dropRoom(roomId);
    const missing = roomIds.filter((roomId) => !sharedSearchIndex.hasRoom(roomId) && !(roomId === channelHash && messages.length > 0));
    const read = reader.current;
    if (!read || missing.length === 0) { setLoading(false); return undefined; }
    setLoading(true);
    void Promise.all(missing.map(async (roomId) => [roomId, await read(roomId).catch(() => [])] as const)).then((loaded) => {
      if (!alive || indexSession !== scope) return;
      for (const [roomId, history] of loaded) if (!sharedSearchIndex.hasRoom(roomId)) sharedSearchIndex.setRoom(roomId, history);
      setVersion((value) => value + 1);
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  // roomKey stands for roomIds; the open chat is handled below.
  }, [enabled, ready, roomKey, plaintextSession]);

  useEffect(() => {
    if (!enabled || !ready || !channelHash || !roomIds.includes(channelHash)) return;
    if (messages.length === 0 && liveRoom.current !== channelHash) return;
    liveRoom.current = channelHash;
    sharedSearchIndex.setRoom(channelHash, messages);
    setVersion((value) => value + 1);
  }, [enabled, ready, channelHash, messages, roomKey]);

  return { version, loading };
};
