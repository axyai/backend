/**
 * Every chat of the demonstration world (chats/tester.ts), with the arXiv papers each one reads (papers.ts) attached by key. Pure, so a check can import it without a database.
 */
import { CHATS as ALL } from './chats/tester';
import type { DemoChat } from './model';
import { PAPERS } from './papers';

export const CHATS: DemoChat[] = ALL.map((chat) => {
  const papers = PAPERS.filter((p) => p.chat === chat.key).map((p) => p.key);
  return papers.length ? { ...chat, papers } : chat;
});

export const chatByKey = new Map(CHATS.map((c) => [c.key, c]));
