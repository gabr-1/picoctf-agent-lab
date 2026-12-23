import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AssistantConversation,
  AssistantConversationSummary,
  AssistantMessage,
} from '../../shared/types.js';
import type { AssistantConversationRepository } from '../interfaces/repositories.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from './jsonFilePersistence.js';

const MAX_CONVERSATIONS = 100;
const MAX_MESSAGES_PER_CONVERSATION = 80;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_TITLE_CHARS = 80;

function deriveTitle(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) {
    return 'New conversation';
  }
  return singleLine.length > MAX_TITLE_CHARS
    ? `${singleLine.slice(0, MAX_TITLE_CHARS - 3).trim()}...`
    : singleLine;
}

function summarizeConversation(conv: AssistantConversation): AssistantConversationSummary {
  const last = conv.messages[conv.messages.length - 1];
  const preview = last
    ? last.content.replace(/\s+/g, ' ').trim().slice(0, 110)
    : 'No messages yet';
  return {
    id: conv.id,
    title: conv.title,
    messageCount: conv.messages.length,
    lastMessagePreview: preview,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
  };
}

/**
 * Separate persistent conversation history store for B345T 44 Assistant.
 * Stored independently from project workspaces and execution history.
 */
export class AssistantConversationStore {
  private readonly filePath: string;
  private readonly repo?: AssistantConversationRepository;
  private conversations: AssistantConversation[] = [];
  private repoHydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    options?: { repo?: AssistantConversationRepository }
  ) {
    this.filePath = path.join(dataDir, 'assistant-conversations.json');
    this.repo = options?.repo;
  }

  public async init(): Promise<void> {
    if (this.repo) {
      // Lazy pool rule: do NOT probe PostgreSQL during server startup.
      return;
    }
    await fs.mkdir(this.dataDir, { recursive: true });
    await cleanupOrphanedTempFiles(this.dataDir);
    const loaded = await readJsonArraySafe<AssistantConversation>(this.filePath);
    this.conversations = loaded.items
      .filter((item) => item && typeof item.id === 'string' && Array.isArray(item.messages))
      .slice(0, MAX_CONVERSATIONS);
  }

  public async ensureHydrated(): Promise<void> {
    if (!this.repo || this.repoHydrated) return;
    if (!this.hydratePromise) {
      this.hydratePromise = this.repo
        .listConversations()
        .then((rows) => {
          this.conversations = rows.slice(0, MAX_CONVERSATIONS);
          this.repoHydrated = true;
        })
        .catch((err) => {
          this.hydratePromise = null;
          throw err;
        });
    }
    await this.hydratePromise;
  }

  private async persist(): Promise<void> {
    if (this.repo) return;
    const snapshot = this.conversations.slice(0, MAX_CONVERSATIONS);
    this.writeQueue = this.writeQueue.then(() => writeJsonFileSafe(this.filePath, snapshot));
    await this.writeQueue;
  }

  public list(): AssistantConversationSummary[] {
    return [...this.conversations]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(summarizeConversation);
  }

  public get(id: string): AssistantConversation | null {
    const found = this.conversations.find((c) => c.id === id);
    return found ? structuredClone(found) : null;
  }

  public summarize(id: string): AssistantConversationSummary | null {
    const found = this.conversations.find((c) => c.id === id);
    return found ? summarizeConversation(found) : null;
  }

  public async create(title?: string): Promise<AssistantConversation> {
    await this.ensureHydrated();
    const now = new Date().toISOString();
    const conv: AssistantConversation = {
      id: `chat_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      title: title?.trim() ? deriveTitle(title) : 'New conversation',
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    this.conversations.unshift(conv);
    if (this.conversations.length > MAX_CONVERSATIONS) {
      this.conversations = this.conversations.slice(0, MAX_CONVERSATIONS);
    }
    if (this.repo) {
      await this.repo.upsertConversation(conv);
    } else {
      await this.persist();
    }
    return structuredClone(conv);
  }

  public async appendMessage(
    conversationId: string,
    input: Omit<AssistantMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string }
  ): Promise<AssistantMessage> {
    await this.ensureHydrated();
    const conv = this.conversations.find((c) => c.id === conversationId);
    if (!conv) {
      throw new Error('Conversation not found.');
    }
    const content = input.content.slice(0, MAX_MESSAGE_CHARS);
    const now = input.createdAt ?? new Date().toISOString();
    const msg: AssistantMessage = {
      id: input.id ?? `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      role: input.role,
      content,
      createdAt: now,
      ...(input.modelLabel ? { modelLabel: input.modelLabel } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.fallbackUsed !== undefined ? { fallbackUsed: input.fallbackUsed } : {}),
      ...(input.streamed !== undefined ? { streamed: input.streamed } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.status ? { status: input.status } : {}),
    };

    conv.messages.push(msg);
    if (conv.messages.length > MAX_MESSAGES_PER_CONVERSATION) {
      conv.messages = conv.messages.slice(-MAX_MESSAGES_PER_CONVERSATION);
    }

    if (
      msg.role === 'user' &&
      (conv.title === 'New conversation' || conv.messages.filter((m) => m.role === 'user').length === 1)
    ) {
      conv.title = deriveTitle(msg.content);
    }
    conv.updatedAt = now;
    if (this.repo) {
      await this.repo.upsertConversation(conv);
    } else {
      await this.persist();
    }
    return structuredClone(msg);
  }

  public async updateMessage(
    conversationId: string,
    messageId: string,
    patch: Partial<Omit<AssistantMessage, 'id' | 'role' | 'createdAt'>>
  ): Promise<AssistantMessage | null> {
    await this.ensureHydrated();
    const conv = this.conversations.find((c) => c.id === conversationId);
    if (!conv) return null;
    const msg = conv.messages.find((m) => m.id === messageId);
    if (!msg) return null;
    if (typeof patch.content === 'string') {
      msg.content = patch.content.slice(0, MAX_MESSAGE_CHARS);
    }
    if (patch.modelLabel !== undefined) msg.modelLabel = patch.modelLabel;
    if (patch.modelId !== undefined) msg.modelId = patch.modelId;
    if (patch.providerId !== undefined) msg.providerId = patch.providerId;
    if (patch.fallbackUsed !== undefined) msg.fallbackUsed = patch.fallbackUsed;
    if (patch.streamed !== undefined) msg.streamed = patch.streamed;
    if (patch.error !== undefined) msg.error = patch.error;
    if (patch.status !== undefined) msg.status = patch.status;
    conv.updatedAt = new Date().toISOString();
    if (this.repo) {
      await this.repo.upsertConversation(conv);
    } else {
      await this.persist();
    }
    return structuredClone(msg);
  }

  public async delete(id: string): Promise<boolean> {
    await this.ensureHydrated();
    const prevLen = this.conversations.length;
    this.conversations = this.conversations.filter((c) => c.id !== id);
    if (this.repo) {
      const removed = await this.repo.deleteConversation(id);
      return removed || this.conversations.length < prevLen;
    }
    if (this.conversations.length === prevLen) {
      return false;
    }
    await this.persist();
    return true;
  }
}
