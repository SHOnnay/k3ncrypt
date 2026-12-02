/**
 * Messages area component
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { MessageBubble } from './MessageBubble';
import { copy } from '../../content/copy';
import { decideScroll, isNearBottom, messageKeys } from '../../product/messageList';
import { clearMessageFocus, onMessageFocusRequest, pendingMessageFocus } from '../../product/messageFocus';
import './MessagesArea.css';

const sameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();
/** "today", "yesterday", then a short date. Presentation only. */
export const dayLabel = (date: Date, now: Date): string => {
  if (sameDay(date, now)) return 'today';
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return 'yesterday';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}) }).format(date);
};

export const MessagesArea: React.FC = () => {
  const { messages: joinedMessages, displayedMessages, channelHash: joinedRoomId, openingRoomId, sessionNote } = useChat();
  const messages = displayedMessages ?? joinedMessages;
  // Web gap 5: the same room key before and after a chat shown while opening has joined.
  const channelHash = openingRoomId || joinedRoomId || '';
  const areaRef = useRef<HTMLElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const lastRoom = useRef<string | undefined>(undefined);
  const lastId = useRef<string | undefined>(undefined);
  const keys = useMemo(() => messageKeys(messages, channelHash), [messages, channelHash]);

  const trackScroll = () => {
    const area = areaRef.current;
    if (area) nearBottom.current = isNearBottom(area.scrollHeight, area.scrollTop, area.clientHeight);
  };

  // Follow new messages without fighting the reader: instant on open, smooth only when appropriate.
  useEffect(() => {
    const latest = messages[messages.length - 1];
    const action = decideScroll({
      roomChanged: lastRoom.current !== channelHash,
      previousLastId: lastId.current,
      lastId: latest?.id,
      lastIsOwn: latest?.type === 'sent',
      nearBottom: nearBottom.current,
    });
    lastRoom.current = channelHash;
    lastId.current = latest?.id;
    if (action === 'none') return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    areaRef.current?.scrollTo({ top: areaRef.current.scrollHeight, behavior: action === 'instant' || reduced ? 'auto' : 'smooth' });
    nearBottom.current = true;
  }, [messages, channelHash]);

  const [focusRequest, setFocusRequest] = useState(0);
  useEffect(() => onMessageFocusRequest(() => setFocusRequest((value) => value + 1)), []);
  // Opened from a search result: bring that message into view and mark it briefly. Runs after the scroll above.
  useEffect(() => {
    const target = channelHash ? pendingMessageFocus(channelHash) : undefined;
    const area = areaRef.current;
    if (!target || !area) return undefined;
    const index = messages.findIndex((message) => message.id === target);
    const bubbles = area.querySelectorAll<HTMLElement>(':scope > .message');
    if (index < 0 || bubbles.length !== messages.length) return undefined;
    clearMessageFocus();
    const bubble = bubbles[index];
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    bubble.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
    nearBottom.current = false;
    bubble.classList.add('message--found');
    const timer = window.setTimeout(() => bubble.classList.remove('message--found'), 2400);
    return () => { window.clearTimeout(timer); bubble.classList.remove('message--found'); };
  }, [messages, channelHash, focusRequest]);

  return (
    <main id="messages-area" className="messages-area" ref={areaRef} onScroll={trackScroll}>
      {messages.length === 0 ? (
        <div className="empty-state">
          <div className="empty-lock" aria-hidden="true"><img src="/branding/k3ncrypt-cluster.svg" alt="" /></div>
          <strong>{copy.conversationEmpty.title}</strong>
          <p>{copy.conversationEmpty.description}</p>
        </div>
      ) : (
        <>
          {messages.map((message, index) => (
            <React.Fragment key={keys[index]}>
              {(index === 0 || !sameDay(messages[index - 1].timestamp, message.timestamp)) && <div className="day-separator" role="separator" aria-label={dayLabel(message.timestamp, new Date())}><span>{dayLabel(message.timestamp, new Date())}</span></div>}
              <MessageBubble message={message} />
            </React.Fragment>
          ))}
          {sessionNote ? <p className="session-note" role="status" data-testid="session-note">{sessionNote}</p> : null}
          <div ref={messagesEndRef} />
        </>
      )}
    </main>
  );
};
