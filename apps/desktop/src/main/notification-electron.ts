/*
 * Electron's notifications (T71), for a launch a person made only: a background launch records them
 * instead (notifier.ts, globalThis.__navetteNotifications) and never gets here.
 */
import { Notification } from 'electron';
import type { NotificationPort } from './notifier.js';

/** The newest notifications stay referenced: a collected Notification loses its click (Notification Center). */
const KEEP = 20;

export function electronNotificationPort(log?: (line: string) => void): NotificationPort {
  const live: Notification[] = [];
  return {
    show: (n, onClick) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({ title: n.title, body: n.body });
      note.on('click', () => {
        const i = live.indexOf(note);
        if (i >= 0) live.splice(i, 1);
        onClick();
      });
      note.on('failed', (_e, error) => log?.(`notification not shown: ${error}`));
      live.push(note);
      if (live.length > KEEP) live.shift();
      note.show();
    },
  };
}
