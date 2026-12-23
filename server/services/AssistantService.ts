import crypto from 'node:crypto';
import type {
  AssistantConversation,
  AssistantConversationSummary,
  AssistantMessage,
  AssistantModelCandidate,
  AssistantStatusSummary,
  AssistantStreamEvent,
} from '../../shared/types.js';
import type { ModelCompletionMessage } from '../interfaces/models.js';
import {
  OpenRouterProvider,
  ProviderExecutionError,
  redactProviderSecrets,
} from '../providers/OpenRouterProvider.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import type { AssistantConversationStore } from '../storage/AssistantConversationStore.js';
import type { AssistantContextService } from './AssistantContextService.js';
import type { AssistantModelSelector } from './AssistantModelSelector.js';
import type { ModelUsageLedger } from './ModelUsageLedger.js';
import type { TerminalAuthContext } from '../security/terminalAccessControl.js';

const MAX_CONTEXT_MESSAGES = 20;

function sanitizeAssistantOutput(text: string): string {
  return redactProviderSecrets(text)
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{16,}/g, 'Basic [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{16,}/g, 'Bearer [REDACTED]');
}

export class AssistantService {
  constructor(
    private readonly deps: {
      store: AssistantConversationStore;
      selector: AssistantModelSelector;
      contextService: AssistantContextService;
      registry: ProviderRegistry;
      usageLedger?: ModelUsageLedger;
    }
  ) {}

  public async ensureHydrated(): Promise<void> {
    await this.deps.store.ensureHydrated();
  }

  public listConversations(): AssistantConversationSummary[] {
    return this.deps.store.list();
  }

  public getConversation(id: string): AssistantConversation | null {
    return this.deps.store.get(id);
  }

  public createConversation(title?: string): Promise<AssistantConversation> {
    return this.deps.store.create(title);
  }

  public deleteConversation(id: string): Promise<boolean> {
    return this.deps.store.delete(id);
  }

  public async listAvailableModels(forceRefresh = false): Promise<{
    models: AssistantModelCandidate[];
    selected: AssistantModelCandidate | null;
    reason: string;
  }> {
    const res = await this.deps.selector.selectModels(forceRefresh);
    return {
      models: res.candidates,
      selected: res.selected,
      reason: res.reason,
    };
  }

  public async getStatus(
    forceRefresh = false,
    auth?: TerminalAuthContext
  ): Promise<AssistantStatusSummary> {
    const openRouter = this.deps.registry.getProvider('openrouter');
    const openRouterConfigured = Boolean(openRouter?.isConfigured());
    const selection = await this.deps.selector.selectModels(forceRefresh);
    const snapshot = await this.deps.contextService.buildSnapshot(selection.selected, auth);

    const available = openRouterConfigured && selection.selected !== null;
    const reason = !openRouterConfigured
      ? 'OpenRouter API key is not configured yet. Save your key in Settings to start chatting.'
      : selection.selected
        ? selection.reason
        : selection.reason;

    return {
      available,
      openRouterConfigured,
      catalogueLoaded: selection.catalogueCount > 0,
      catalogueCount: selection.catalogueCount,
      verifiedFreeConversationalCount: selection.verifiedFreeCount,
      config: selection.config,
      activeModel: selection.selected,
      fallbackCount: selection.fallbacks.length,
      builderModelLabel: snapshot.builderModelLabel,
      openCodeStatusLabel: snapshot.openCodeStatusLabel,
      pricingPolicyLabel: snapshot.pricingPolicyLabel,
      reason,
      checkedAt: new Date().toISOString(),
    };
  }

  public async sendMessage(options: {
    conversationId: string;
    content: string;
    auth?: TerminalAuthContext;
    signal?: AbortSignal;
    onEvent?: (event: AssistantStreamEvent) => void;
  }): Promise<{
    userMessage: AssistantMessage;
    assistantMessage: AssistantMessage;
    conversation: AssistantConversationSummary;
  }> {
    const cleanContent = options.content.trim();
    if (!cleanContent) {
      throw new ProviderExecutionError('Please enter a message before sending.', 400, 'validation', false);
    }
    if (cleanContent.length > 4_000) {
      throw new ProviderExecutionError('Messages must be 4,000 characters or fewer.', 400, 'validation', false);
    }

    await this.deps.store.ensureHydrated();
    const existingConv = this.deps.store.get(options.conversationId);
    if (!existingConv) {
      throw new ProviderExecutionError('Conversation not found.', 404, 'validation', false);
    }

    const openRouter = this.deps.registry.getProvider('openrouter');
    if (!openRouter || !openRouter.isConfigured()) {
      throw new ProviderExecutionError(
        'OpenRouter is not configured yet. Save your OpenRouter API key in Settings to chat with B345T 44 Assistant.',
        503,
        'auth',
        false
      );
    }

    const selection = await this.deps.selector.selectModels(false);
    if (!selection.selected) {
      throw new ProviderExecutionError(selection.reason, 503, 'policy', false);
    }

    const userMessage = await this.deps.store.appendMessage(options.conversationId, {
      role: 'user',
      content: cleanContent,
      status: 'completed',
    });

    const candidates = [selection.selected, ...selection.fallbacks];
    const assistantMessageId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const recentHistory = existingConv.messages
      .filter((m) => m.status !== 'error' && m.content.trim().length > 0)
      .slice(-MAX_CONTEXT_MESSAGES)
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      }));

    const errors: string[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const fallbackUsed = i > 0;
      const snapshot = await this.deps.contextService.buildSnapshot(candidate, options.auth);
      const messages: ModelCompletionMessage[] = [
        { role: 'system', content: snapshot.systemPrompt },
        ...recentHistory,
        { role: 'user', content: cleanContent },
      ];

      options.onEvent?.({
        type: 'meta',
        conversationId: options.conversationId,
        userMessage,
        assistantMessageId,
        modelLabel: candidate.friendlyLabel,
        modelId: candidate.id,
        providerId: candidate.providerId,
        fallbackUsed,
      });

      let streamedText = '';
      let usedStreaming = false;
      const provider = this.deps.registry.getProvider(candidate.providerId) ?? openRouter;

      try {
        let completionText: string;
        let finishReason = 'stop';
        let promptTokens: number | undefined;
        let completionTokens: number | undefined;
        let totalTokens: number | undefined;
        let costUsd: number | undefined;

        if (provider instanceof OpenRouterProvider) {
          usedStreaming = true;
          const res = await provider.generateStreamingCompletion(
            {
              modelId: candidate.id,
              messages,
              temperature: 0.35,
              maxOutputTokens: 1200,
              signal: options.signal,
            },
            (chunk) => {
              const safeChunk = sanitizeAssistantOutput(chunk);
              streamedText += safeChunk;
              options.onEvent?.({ type: 'delta', text: safeChunk });
            }
          );
          completionText = sanitizeAssistantOutput(res.text);
          finishReason = res.finishReason;
          promptTokens = res.usage?.promptTokens;
          completionTokens = res.usage?.completionTokens;
          totalTokens = res.usage?.totalTokens;
          costUsd = res.usage?.costUsd;
        } else {
          const res = await provider.generateCompletion({
            modelId: candidate.id,
            messages,
            temperature: 0.35,
            maxOutputTokens: 1200,
            signal: options.signal,
          });
          completionText = sanitizeAssistantOutput(res.text);
          options.onEvent?.({ type: 'delta', text: completionText });
          finishReason = res.finishReason;
          promptTokens = res.usage?.promptTokens;
          completionTokens = res.usage?.completionTokens;
          totalTokens = res.usage?.totalTokens;
          costUsd = res.usage?.costUsd;
        }

        if (this.deps.usageLedger) {
          void this.deps.usageLedger
            .recordUsage({
              eventId: `usage_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              runId: options.conversationId,
              taskId: assistantMessageId,
              ownerId: options.auth?.ownerId ?? 'local-dev',
              challengeId: 'assistant',
              providerId: candidate.providerId,
              modelId: candidate.id,
              pricingClass: candidate.isVerifiedFree ? 'free' : 'paid',
              promptTokens: promptTokens ?? null,
              completionTokens: completionTokens ?? null,
              totalTokens: totalTokens ?? null,
              estimatedPromptTokens: Math.ceil(
                messages.reduce((sum, m) => sum + m.content.length, 0) / 4
              ),
              providerReportedCostUsd: costUsd ?? null,
              estimatedCostUsd: candidate.isVerifiedFree ? 0 : null,
              pricingDocumented: candidate.isVerifiedFree,
              recordedAt: new Date().toISOString(),
            })
            .catch(() => {});
        }

        const assistantMessage = await this.deps.store.appendMessage(options.conversationId, {
          id: assistantMessageId,
          role: 'assistant',
          content: completionText,
          modelLabel: candidate.friendlyLabel,
          modelId: candidate.id,
          providerId: candidate.providerId,
          fallbackUsed,
          streamed: usedStreaming && streamedText.length > 0 && finishReason !== 'error',
          status: 'completed',
        });

        const conversation = this.deps.store.summarize(options.conversationId)!;
        options.onEvent?.({ type: 'done', message: assistantMessage, conversation });
        return { userMessage, assistantMessage, conversation };
      } catch (err) {
        if (options.signal?.aborted) {
          const cancelledMsg = await this.deps.store.appendMessage(options.conversationId, {
            id: assistantMessageId,
            role: 'assistant',
            content: streamedText || 'Response cancelled.',
            modelLabel: candidate.friendlyLabel,
            modelId: candidate.id,
            providerId: candidate.providerId,
            fallbackUsed,
            streamed: usedStreaming,
            status: 'completed',
          });
          const conversation = this.deps.store.summarize(options.conversationId)!;
          options.onEvent?.({ type: 'done', message: cancelledMsg, conversation });
          return { userMessage, assistantMessage: cancelledMsg, conversation };
        }

        // If partial text already streamed to client, do NOT splice a second model response onto it
        if (streamedText.trim().length > 0) {
          const partialErr = redactProviderSecrets(
            err instanceof Error ? err.message : 'Streaming interrupted.'
          );
          const errMsg = await this.deps.store.appendMessage(options.conversationId, {
            id: assistantMessageId,
            role: 'assistant',
            content: streamedText,
            modelLabel: candidate.friendlyLabel,
            modelId: candidate.id,
            providerId: candidate.providerId,
            fallbackUsed,
            streamed: true,
            error: partialErr,
            status: 'error',
          });
          options.onEvent?.({ type: 'error', error: partialErr, message: errMsg });
          throw new ProviderExecutionError(partialErr, 502, 'transient', true);
        }

        const safeErr = redactProviderSecrets(
          err instanceof Error ? err.message : 'Model request failed.'
        );
        errors.push(`${candidate.friendlyLabel}: ${safeErr}`);

        // Do not retry other models on auth failure (invalid API key)
        if (err instanceof ProviderExecutionError && err.category === 'auth') {
          break;
        }
      }
    }

    const finalError =
      errors.length > 0
        ? `Unable to get a response from OpenRouter conversational models. ${errors[0]}`
        : 'No conversational OpenRouter model responded.';

    const errorMessage = await this.deps.store.appendMessage(options.conversationId, {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      error: finalError,
      status: 'error',
    });
    options.onEvent?.({ type: 'error', error: finalError, message: errorMessage });
    throw new ProviderExecutionError(finalError, 502, 'transient', true);
  }
}
