import { useEffect, useState } from 'react';
import { INBOX_UPDATED_EVENT, inboxApi } from '../api/inbox';

const POLL_INTERVAL_MS = 60_000;

type Listener = (count: number) => void;

let unreadCount = 0;
let subscriberCount = 0;
let pollTimer: number | null = null;
const listeners = new Set<Listener>();

function notify(): void {
  listeners.forEach((listener) => listener(unreadCount));
}

function setSharedUnreadCount(value: number | ((current: number) => number)): void {
  unreadCount = typeof value === 'function' ? value(unreadCount) : value;
  notify();
}

async function refreshUnreadCount(): Promise<void> {
  try {
    const result = await inboxApi.list({ pageSize: 1 });
    if (typeof result.unreadCount === 'number') {
      setSharedUnreadCount(result.unreadCount);
    }
  } catch {
    // Keep the previous badge; the next poll or inbox event retries.
  }
}

function startPolling(): void {
  if (pollTimer !== null) {
    return;
  }
  void refreshUnreadCount();
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'hidden') {
      return;
    }
    void refreshUnreadCount();
  }, POLL_INTERVAL_MS);
  window.addEventListener(INBOX_UPDATED_EVENT, refreshUnreadCount);
}

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  window.removeEventListener(INBOX_UPDATED_EVENT, refreshUnreadCount);
}

/**
 * One shared inbox unread badge for the top bar and the sidebar.
 *
 * Both components used to poll `/inbox?pageSize=1` independently every 60s.
 * The first subscriber starts a single timer; updates made by mark-read /
 * mark-unread flows are written back here and fan out to every subscriber.
 */
export function useInboxUnreadCount(): readonly [number, typeof setSharedUnreadCount] {
  const [count, setCount] = useState(unreadCount);

  useEffect(() => {
    listeners.add(setCount);
    subscriberCount += 1;
    if (subscriberCount === 1) {
      startPolling();
    }

    return () => {
      listeners.delete(setCount);
      subscriberCount = Math.max(0, subscriberCount - 1);
      if (subscriberCount === 0) {
        stopPolling();
      }
    };
  }, []);

  return [count, setSharedUnreadCount] as const;
}

export const refreshInboxUnreadCount = refreshUnreadCount;
export const setInboxUnreadCount = setSharedUnreadCount;
