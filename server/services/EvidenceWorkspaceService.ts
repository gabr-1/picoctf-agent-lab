import crypto from 'node:crypto';
import type {
  Challenge,
  EvidenceConfidenceLevel,
  EvidenceNotebookEntry,
  EvidenceRelationship,
  EvidenceRelationshipType,
  EvidenceSourceRef,
  EvidenceSourceType,
  EvidenceWorkspaceResponse,
  HypothesisRecord,
  HypothesisStatus,
  InvestigationTimelineEntry,
  NotebookEvidenceClassification,
  SharedEvidenceItem,
  SpecialistRoleId,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import {
  canAccessChallenge,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import {
  detectClaimConflict,
  jaccardSimilarity,
  tokenizeNormalized,
} from '../storage/SharedEvidenceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import type { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import type { AgentRunManager } from './AgentRunManager.js';

export class EvidenceWorkspaceError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'EvidenceWorkspaceError';
    this.statusCode = statusCode;
  }
}

export interface EvidenceSearchFilter {
  q?: string;
  classification?: NotebookEvidenceClassification;
  sourceType?: EvidenceSourceType;
  specialistRole?: SpecialistRoleId;
  confidence?: EvidenceConfidenceLevel;
  fromDate?: string;
  toDate?: string;
  stepId?: string;
  hypothesisId?: string;
}

function classifySharedItem(item: SharedEvidenceItem): NotebookEvidenceClassification {
  if (item.contradictsIds.length > 0) {
    return 'contradictory_evidence';
  }
  if (item.kind === 'unresolved_question') {
    return 'unresolved_question';
  }
  if (
    (item.kind === 'verification' || item.verifiedByTaskIds.length > 0) &&
    item.sources.length > 0
  ) {
    return 'verified_finding';
  }
  if (item.kind === 'observation' && item.sources.length > 0) {
    return 'supported_hypothesis';
  }
  return 'unverified_hypothesis';
}

export class EvidenceWorkspaceService {
  private readonly store: ChallengeStore;
  private readonly workspaceStore: Stage5WorkspaceStore;
  private readonly runManager?: AgentRunManager;
  private readonly openCodeStore?: OpenCodeWorkspaceStore;

  constructor(params: {
    store: ChallengeStore;
    workspaceStore: Stage5WorkspaceStore;
    runManager?: AgentRunManager;
    openCodeStore?: OpenCodeWorkspaceStore;
  }) {
    this.store = params.store;
    this.workspaceStore = params.workspaceStore;
    this.runManager = params.runManager;
    this.openCodeStore = params.openCodeStore;
  }

  private async authorizeChallenge(
    challengeId: string,
    auth: TerminalAuthContext
  ): Promise<Challenge> {
    const challenge = await this.store.getById(challengeId);
    if (!challenge) {
      throw new EvidenceWorkspaceError('Challenge not found.', 404);
    }
    if (!canAccessChallenge(challenge, auth)) {
      throw new EvidenceWorkspaceError('Cross-user challenge access denied.', 403);
    }
    return challenge;
  }

  public async getWorkspace(
    challengeId: string,
    auth: TerminalAuthContext,
    filter: EvidenceSearchFilter = {}
  ): Promise<EvidenceWorkspaceResponse> {
    const challenge = await this.authorizeChallenge(challengeId, auth);
    if (this.runManager) {
      await this.syncFromAgentRuns(challenge.id, auth);
    }
    if (this.openCodeStore) {
      await this.syncFromOpenCodeSessions(challenge.id, auth, this.openCodeStore);
    }
    const record = await this.workspaceStore.getRecord(auth.ownerId, challenge.id);
    const filtered = this.filterItems(record.evidenceItems, filter);
    const timeline = await this.buildChronologicalTimeline(challenge, auth.ownerId, record);

    return {
      items: filtered,
      totalCount: record.evidenceItems.length,
      filteredCount: filtered.length,
      relationships: record.evidenceRelationships,
      hypotheses: record.hypotheses,
      timeline,
    };
  }

  public async syncFromAgentRuns(
    challengeId: string,
    auth: TerminalAuthContext
  ): Promise<{ importedCount: number; totalCount: number }> {
    const challenge = await this.authorizeChallenge(challengeId, auth);
    if (!this.runManager) {
      const rec = await this.workspaceStore.getRecord(auth.ownerId, challenge.id);
      return { importedCount: 0, totalCount: rec.evidenceItems.length };
    }

    const { runs } = await this.runManager.listRuns({
      ownerId: auth.ownerId,
      challengeId: challenge.id,
      limit: 20,
    });

    let importedCount = 0;
    let totalCount = 0;
    const now = new Date().toISOString();

    await this.workspaceStore.mutateRecord(auth.ownerId, challenge.id, (rec) => {
      const existingIds = new Set(rec.evidenceItems.map((i) => i.id));
      for (const run of runs) {
        for (const item of run.evidence) {
          if (existingIds.has(item.id)) {
            // Update contradiction/verification links if run progressed
            const existing = rec.evidenceItems.find((e) => e.id === item.id);
            if (existing) {
              existing.verifiedByTaskIds = [...item.verifiedByTaskIds];
              existing.contradictsIds = [...item.contradictsIds];
              existing.classification = classifySharedItem(item);
              existing.updatedAt = now;
            }
            continue;
          }
          const entry: EvidenceNotebookEntry = {
            id: item.id,
            challengeId: challenge.id,
            sourceRunId: run.runId,
            sourceTaskId: item.taskId,
            origin: 'specialist_agent',
            specialistRole: item.specialistRole,
            classification: classifySharedItem(item),
            claim: item.claim,
            confidence: item.confidence,
            confidenceBasis: item.confidenceBasis,
            sources: item.sources,
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [...item.verifiedByTaskIds],
            ...(item.duplicateOfId ? { duplicateOfId: item.duplicateOfId } : {}),
            contradictsIds: [...item.contradictsIds],
            createdAt: item.createdAt,
            updatedAt: now,
          };
          rec.evidenceItems.push(entry);
          existingIds.add(entry.id);
          importedCount += 1;
        }

        // Import explicit contradiction relationships from run contradictions
        for (const ctr of run.contradictions) {
          const alreadyLinked = rec.evidenceRelationships.some(
            (r) =>
              r.relationshipType === 'contradicts' &&
              ((r.fromItemId === ctr.itemAId && r.toItemId === ctr.itemBId) ||
                (r.fromItemId === ctr.itemBId && r.toItemId === ctr.itemAId))
          );
          if (!alreadyLinked && existingIds.has(ctr.itemAId) && existingIds.has(ctr.itemBId)) {
            rec.evidenceRelationships.push({
              id: `rel_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
              challengeId: challenge.id,
              fromItemId: ctr.itemAId,
              toItemId: ctr.itemBId,
              relationshipType: 'contradicts',
              rationale: ctr.summary,
              createdBy: 'system',
              createdAt: ctr.detectedAt,
            });
          }
        }
      }

      if (importedCount > 0) {
        rec.timelineEvents.push({
          id: `tl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          challengeId: challenge.id,
          timestamp: now,
          source: 'evidence_notebook',
          eventType: 'evidence_synced',
          title: `Synced ${importedCount} specialist evidence item(s)`,
          detail: 'Imported persisted specialist findings into the interactive Evidence Notebook.',
          actor: auth.ownerId,
        });
      }
      totalCount = rec.evidenceItems.length;
    });

    return { importedCount, totalCount };
  }

  /**
   * Extracts real findings, tool execution summaries, and candidate flags from persisted
   * OpenCode sessions for this exact (ownerId, challengeId). Every imported item is
   * classified as `unverified_hypothesis` — agent output is NEVER auto-verified.
   */
  public async syncFromOpenCodeSessions(
    challengeId: string,
    auth: TerminalAuthContext,
    storeOverride?: OpenCodeWorkspaceStore
  ): Promise<{ importedCount: number; totalCount: number }> {
    const challenge = await this.authorizeChallenge(challengeId, auth);
    const ocStore = storeOverride ?? this.openCodeStore;
    if (!ocStore) {
      const rec = await this.workspaceStore.getRecord(auth.ownerId, challenge.id);
      return { importedCount: 0, totalCount: rec.evidenceItems.length };
    }

    const ocRecord = await ocStore.getRecord(auth.ownerId, challenge.id);
    if (ocRecord.sessions.length === 0) {
      const rec = await this.workspaceStore.getRecord(auth.ownerId, challenge.id);
      return { importedCount: 0, totalCount: rec.evidenceItems.length };
    }

    // Build candidate flag matcher from challenge.flagFormat prefix (when provided) + common CTF wrappers
    const flagPatterns: RegExp[] = [
      /\b(?:FLAG|CTF|B345T|PICOCTF|HTB|THM)\{[^}\r\n]{3,160}\}/gi,
    ];
    const fmt = (challenge.flagFormat ?? '').trim();
    if (fmt) {
      const prefixMatch = fmt.match(/^([A-Za-z0-9_-]{2,24})\{/);
      if (prefixMatch?.[1]) {
        const escaped = prefixMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        flagPatterns.unshift(new RegExp(`\\b${escaped}\\{[^}\\r\\n]{3,160}\\}`, 'gi'));
      }
    }

    const extractFlags = (text: string): string[] => {
      const found = new Set<string>();
      for (const re of flagPatterns) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          if (m[0]) found.add(m[0].trim());
          if (found.size >= 10) break;
        }
      }
      return [...found];
    };

    let importedCount = 0;
    let totalCount = 0;
    const now = new Date().toISOString();

    await this.workspaceStore.mutateRecord(auth.ownerId, challenge.id, (rec) => {
      const existingKeys = new Set<string>();
      for (const item of rec.evidenceItems) {
        existingKeys.add(item.id);
        existingKeys.add(`claim:${item.claim.trim().toLowerCase()}`);
      }

      for (const session of ocRecord.sessions) {
        for (const msg of session.messages) {
          if (msg.role !== 'assistant') continue;
          const content = (msg.content ?? '').trim();
          const toolText = (msg.toolCalls ?? [])
            .map((t) => `${t.tool}: ${t.title ?? ''} ${t.outputSummary ?? ''}`)
            .join('\n');
          const combinedText = `${content}\n${toolText}`;

          // 1. Candidate flags (ALWAYS unverified until checked by a trusted server verifier)
          for (const candidate of extractFlags(combinedText)) {
            const stableId = `ocflag_${crypto
              .createHash('sha256')
              .update(`${challenge.id}:${candidate}`)
              .digest('hex')
              .slice(0, 12)}`;
            const claim = `Candidate flag detected in OpenCode session: ${candidate}`;
            const normKey = `claim:${claim.toLowerCase()}`;
            if (existingKeys.has(stableId) || existingKeys.has(normKey)) {
              continue;
            }
            const entry: EvidenceNotebookEntry = {
              id: stableId,
              challengeId: challenge.id,
              sourceRunId: session.sessionId,
              sourceTaskId: msg.id,
              origin: 'specialist_agent',
              classification: 'unverified_hypothesis',
              claim,
              notes:
                'Automatically extracted from OpenCode output as an unverified candidate. Submit in Verification -> Candidate Flag Verification to check against a trusted verifier.',
              confidence: 'low',
              confidenceBasis: `Extracted from OpenCode session "${session.title}" (${session.sessionId}); not independently verified.`,
              sources: [
                {
                  sourceType: 'specialist_finding',
                  refId: session.sessionId,
                  label: `OpenCode session ${session.sessionId} (${msg.createdAt})`,
                  excerpt: candidate.slice(0, 180),
                },
              ],
              linkedStepIds: [],
              linkedHypothesisIds: [],
              verifiedByTaskIds: [],
              contradictsIds: [],
              createdAt: msg.createdAt || now,
              updatedAt: now,
            };
            rec.evidenceItems.push(entry);
            existingKeys.add(stableId);
            existingKeys.add(normKey);
            importedCount += 1;
          }

          // 2. Real tool execution provenance observations (skip fallback/error boilerplate)
          const isRealOutput =
            Boolean(content) &&
            !/^OpenCode (?:internal workspace runtime is currently|runtime.*no native provider is configured)/i.test(
              content
            );
          if (msg.toolCalls && msg.toolCalls.length > 0 && isRealOutput) {
            const toolNames = [...new Set(msg.toolCalls.map((t) => t.tool))].slice(0, 6).join(', ');
            const claim = `OpenCode session "${session.title}" executed native tool(s): ${toolNames}`;
            const stableId = `octool_${crypto
              .createHash('sha256')
              .update(`${challenge.id}:${session.sessionId}:${msg.id}`)
              .digest('hex')
              .slice(0, 12)}`;
            const normKey = `claim:${claim.toLowerCase()}`;
            if (!existingKeys.has(stableId) && !existingKeys.has(normKey)) {
              const entry: EvidenceNotebookEntry = {
                id: stableId,
                challengeId: challenge.id,
                sourceRunId: session.sessionId,
                sourceTaskId: msg.id,
                origin: 'specialist_agent',
                classification: 'unverified_hypothesis',
                claim,
                notes: content.slice(0, 500),
                confidence: 'medium',
                confidenceBasis: `Recorded from OpenCode native tool execution in session ${session.sessionId}; requires operator review before marking verified.`,
                sources: [
                  {
                    sourceType: 'specialist_finding',
                    refId: session.sessionId,
                    label: `OpenCode session ${session.sessionId} (${msg.createdAt})`,
                    excerpt: toolNames,
                  },
                ],
                linkedStepIds: [],
                linkedHypothesisIds: [],
                verifiedByTaskIds: [],
                contradictsIds: [],
                createdAt: msg.createdAt || now,
                updatedAt: now,
              };
              rec.evidenceItems.push(entry);
              existingKeys.add(stableId);
              existingKeys.add(normKey);
              importedCount += 1;
            }
          }
        }
      }

      if (importedCount > 0) {
        rec.timelineEvents.push({
          id: `tl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          challengeId: challenge.id,
          timestamp: now,
          source: 'evidence_notebook',
          eventType: 'evidence_synced',
          title: `Synced ${importedCount} unverified OpenCode evidence item(s)`,
          detail:
            'Imported real findings and candidate flags from OpenCode sessions with source provenance. Items remain unverified until checked.',
          actor: auth.ownerId,
        });
      }
      totalCount = rec.evidenceItems.length;
    });

    return { importedCount, totalCount };
  }

  public async addPersonalNote(params: {
    challengeId: string;
    auth: TerminalAuthContext;
    claim: string;
    notes?: string;
    classification?: NotebookEvidenceClassification;
    confidence?: EvidenceConfidenceLevel;
    sources?: EvidenceSourceRef[];
    linkedStepIds?: string[];
    linkedHypothesisIds?: string[];
  }): Promise<EvidenceNotebookEntry> {
    const challenge = await this.authorizeChallenge(params.challengeId, params.auth);
    const cleanClaim = params.claim.trim();
    if (!cleanClaim) {
      throw new EvidenceWorkspaceError('Observation claim text is required.', 400);
    }

    // Personal notes NEVER automatically become verified findings
    let requestedClass = params.classification ?? 'personal_observation';
    if (requestedClass === 'verified_finding') {
      requestedClass = 'personal_observation';
    }

    const now = new Date().toISOString();
    let createdEntry!: EvidenceNotebookEntry;

    await this.workspaceStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      const candidateTokens = tokenizeNormalized(cleanClaim);
      let duplicateOfId: string | undefined;
      const contradictsIds: string[] = [];

      for (const existing of rec.evidenceItems) {
        const conflict = detectClaimConflict(existing.claim, cleanClaim);
        if (conflict) {
          contradictsIds.push(existing.id);
          existing.contradictsIds.push('__PENDING__'); // replaced below after entry id assigned
          continue;
        }
        if (
          !duplicateOfId &&
          (existing.claim.trim().toLowerCase() === cleanClaim.toLowerCase() ||
            jaccardSimilarity(tokenizeNormalized(existing.claim), candidateTokens) >= 0.78)
        ) {
          duplicateOfId = existing.id;
        }
      }

      const entryId = `note_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      for (const existing of rec.evidenceItems) {
        const idx = existing.contradictsIds.indexOf('__PENDING__');
        if (idx !== -1) {
          existing.contradictsIds[idx] = entryId;
          if (existing.classification === 'verified_finding') {
            existing.classification = 'contradictory_evidence';
          }
          rec.evidenceRelationships.push({
            id: `rel_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
            challengeId: challenge.id,
            fromItemId: entryId,
            toItemId: existing.id,
            relationshipType: 'contradicts',
            rationale:
              detectClaimConflict(existing.claim, cleanClaim) ??
              'Conflict detected with existing notebook entry.',
            createdBy: 'system',
            createdAt: now,
          });
        }
      }

      const entry: EvidenceNotebookEntry = {
        id: entryId,
        challengeId: challenge.id,
        origin: 'user',
        classification:
          contradictsIds.length > 0 && requestedClass !== 'unresolved_question'
            ? 'contradictory_evidence'
            : requestedClass,
        claim: cleanClaim.slice(0, 1000),
        ...(params.notes?.trim() ? { notes: params.notes.trim().slice(0, 2000) } : {}),
        confidence: params.confidence ?? 'medium',
        confidenceBasis:
          'User-recorded workspace observation/note (requires independent verification before final proof).',
        sources: (params.sources ?? []).slice(0, 6),
        linkedStepIds: (params.linkedStepIds ?? []).slice(0, 12),
        linkedHypothesisIds: (params.linkedHypothesisIds ?? []).slice(0, 12),
        verifiedByTaskIds: [],
        ...(duplicateOfId ? { duplicateOfId } : {}),
        contradictsIds,
        createdAt: now,
        updatedAt: now,
      };

      rec.evidenceItems.unshift(entry);
      createdEntry = entry;

      // Also attach link to any referenced hypotheses or steps
      for (const hyp of rec.hypotheses) {
        if (entry.linkedHypothesisIds.includes(hyp.hypothesisId)) {
          if (!hyp.supportingEvidenceIds.includes(entry.id)) {
            hyp.supportingEvidenceIds.push(entry.id);
            hyp.updatedAt = now;
          }
        }
      }
      if (rec.plan) {
        for (const step of rec.plan.steps) {
          if (entry.linkedStepIds.includes(step.stepId) && !step.linkedEvidenceIds.includes(entry.id)) {
            step.linkedEvidenceIds.push(entry.id);
          }
        }
      }

      rec.timelineEvents.push({
        id: `tl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        challengeId: challenge.id,
        timestamp: now,
        source: 'evidence_notebook',
        eventType: 'observation_added',
        title: `Personal note recorded (${entry.classification.replace(/_/g, ' ')})`,
        detail: entry.claim.slice(0, 160),
        actor: params.auth.ownerId,
        relatedId: entry.id,
      });
    });

    return createdEntry;
  }

  public async updateEvidenceItem(params: {
    challengeId: string;
    itemId: string;
    auth: TerminalAuthContext;
    notes?: string;
    classification?: NotebookEvidenceClassification;
    linkedStepIds?: string[];
    linkedHypothesisIds?: string[];
  }): Promise<EvidenceNotebookEntry> {
    await this.authorizeChallenge(params.challengeId, params.auth);
    const now = new Date().toISOString();
    let updatedItem: EvidenceNotebookEntry | null = null;

    await this.workspaceStore.mutateRecord(params.auth.ownerId, params.challengeId, (rec) => {
      const item = rec.evidenceItems.find((e) => e.id === params.itemId);
      if (!item) {
        throw new EvidenceWorkspaceError('Evidence item not found.', 404);
      }

      if (params.notes !== undefined) {
        item.notes = params.notes.trim().slice(0, 2000);
      }
      if (params.classification !== undefined) {
        // User edits cannot elevate user-originated notes directly to verified_finding
        if (item.origin === 'user' && params.classification === 'verified_finding') {
          item.classification = 'personal_observation';
        } else {
          item.classification = params.classification;
        }
      }
      if (params.linkedStepIds !== undefined) {
        item.linkedStepIds = [...new Set(params.linkedStepIds)].slice(0, 12);
      }
      if (params.linkedHypothesisIds !== undefined) {
        item.linkedHypothesisIds = [...new Set(params.linkedHypothesisIds)].slice(0, 12);
      }
      item.updatedAt = now;
      updatedItem = item;
    });

    if (!updatedItem) {
      throw new EvidenceWorkspaceError('Failed to update evidence item.', 500);
    }
    return updatedItem;
  }

  public async createRelationship(params: {
    challengeId: string;
    auth: TerminalAuthContext;
    fromItemId: string;
    toItemId: string;
    relationshipType: EvidenceRelationshipType;
    rationale?: string;
  }): Promise<EvidenceRelationship> {
    const challenge = await this.authorizeChallenge(params.challengeId, params.auth);
    if (params.fromItemId === params.toItemId) {
      throw new EvidenceWorkspaceError('Cannot relate an evidence item to itself.', 400);
    }
    const now = new Date().toISOString();
    let created!: EvidenceRelationship;

    await this.workspaceStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      const fromItem = rec.evidenceItems.find((e) => e.id === params.fromItemId);
      const toItem = rec.evidenceItems.find((e) => e.id === params.toItemId);
      if (!fromItem || !toItem) {
        throw new EvidenceWorkspaceError('Referenced evidence item(s) not found.', 404);
      }

      const rel: EvidenceRelationship = {
        id: `rel_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
        challengeId: challenge.id,
        fromItemId: params.fromItemId,
        toItemId: params.toItemId,
        relationshipType: params.relationshipType,
        rationale:
          params.rationale?.trim().slice(0, 500) ||
          `${params.relationshipType.replace(/_/g, ' ')} link added by analyst.`,
        createdBy: 'user',
        createdAt: now,
      };
      rec.evidenceRelationships.push(rel);

      if (params.relationshipType === 'contradicts') {
        if (!fromItem.contradictsIds.includes(toItem.id)) {
          fromItem.contradictsIds.push(toItem.id);
        }
        if (!toItem.contradictsIds.includes(fromItem.id)) {
          toItem.contradictsIds.push(fromItem.id);
        }
      }

      rec.timelineEvents.push({
        id: `tl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        challengeId: challenge.id,
        timestamp: now,
        source: 'evidence_notebook',
        eventType: 'relationship_linked',
        title: `Linked evidence (${params.relationshipType.replace(/_/g, ' ')})`,
        detail: `${fromItem.claim.slice(0, 70)} -> ${toItem.claim.slice(0, 70)}`,
        actor: params.auth.ownerId,
        relatedId: rel.id,
      });

      created = rel;
    });

    return created;
  }

  public async createHypothesis(params: {
    challengeId: string;
    auth: TerminalAuthContext;
    description: string;
    confidence?: EvidenceConfidenceLevel;
    status?: HypothesisStatus;
    supportingEvidenceIds?: string[];
    contradictingEvidenceIds?: string[];
    rationale?: string;
    createdBy?: 'user' | SpecialistRoleId;
  }): Promise<HypothesisRecord> {
    const challenge = await this.authorizeChallenge(params.challengeId, params.auth);
    const cleanDesc = params.description.trim();
    if (!cleanDesc) {
      throw new EvidenceWorkspaceError('Hypothesis description is required.', 400);
    }

    const now = new Date().toISOString();
    let created!: HypothesisRecord;

    await this.workspaceStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      const validIds = new Set(rec.evidenceItems.map((e) => e.id));
      const supportIds = (params.supportingEvidenceIds ?? []).filter((id) => validIds.has(id));
      const contradictIds = (params.contradictingEvidenceIds ?? []).filter((id) =>
        validIds.has(id)
      );

      const hyp: HypothesisRecord = {
        hypothesisId: `hyp_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
        challengeId: challenge.id,
        description: cleanDesc.slice(0, 1000),
        supportingEvidenceIds: [...new Set(supportIds)],
        contradictingEvidenceIds: [...new Set(contradictIds)],
        confidence: params.confidence ?? 'low',
        status: params.status ?? 'proposed',
        createdBy: params.createdBy ?? 'user',
        ...(params.rationale?.trim() ? { rationale: params.rationale.trim().slice(0, 1000) } : {}),
        createdAt: now,
        updatedAt: now,
      };
      rec.hypotheses.unshift(hyp);
      created = hyp;

      rec.timelineEvents.push({
        id: `tl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        challengeId: challenge.id,
        timestamp: now,
        source: 'hypothesis',
        eventType: 'hypothesis_created',
        title: `Hypothesis proposed (${hyp.status})`,
        detail: hyp.description.slice(0, 160),
        actor: hyp.createdBy,
        relatedId: hyp.hypothesisId,
      });
    });

    return created;
  }

  public async updateHypothesis(params: {
    challengeId: string;
    hypothesisId: string;
    auth: TerminalAuthContext;
    description?: string;
    status?: HypothesisStatus;
    confidence?: EvidenceConfidenceLevel;
    supportingEvidenceIds?: string[];
    contradictingEvidenceIds?: string[];
    rationale?: string;
  }): Promise<HypothesisRecord> {
    await this.authorizeChallenge(params.challengeId, params.auth);
    const now = new Date().toISOString();
    let updated: HypothesisRecord | null = null;

    await this.workspaceStore.mutateRecord(params.auth.ownerId, params.challengeId, (rec) => {
      const hyp = rec.hypotheses.find((h) => h.hypothesisId === params.hypothesisId);
      if (!hyp) {
        throw new EvidenceWorkspaceError('Hypothesis not found.', 404);
      }

      const validIds = new Set(rec.evidenceItems.map((e) => e.id));
      if (params.description !== undefined && params.description.trim()) {
        hyp.description = params.description.trim().slice(0, 1000);
      }
      if (params.status !== undefined) {
        hyp.status = params.status;
      }
      if (params.confidence !== undefined) {
        hyp.confidence = params.confidence;
      }
      if (params.supportingEvidenceIds !== undefined) {
        hyp.supportingEvidenceIds = [
          ...new Set(params.supportingEvidenceIds.filter((id) => validIds.has(id))),
        ];
      }
      if (params.contradictingEvidenceIds !== undefined) {
        hyp.contradictingEvidenceIds = [
          ...new Set(params.contradictingEvidenceIds.filter((id) => validIds.has(id))),
        ];
      }
      if (params.rationale !== undefined) {
        hyp.rationale = params.rationale.trim().slice(0, 1000);
      }
      hyp.updatedAt = now;
      updated = hyp;

      rec.timelineEvents.push({
        id: `tl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        challengeId: params.challengeId,
        timestamp: now,
        source: 'hypothesis',
        eventType: 'hypothesis_updated',
        title: `Hypothesis updated (${hyp.status.replace(/_/g, ' ')})`,
        detail: hyp.description.slice(0, 160),
        actor: params.auth.ownerId,
        relatedId: hyp.hypothesisId,
      });
    });

    if (!updated) {
      throw new EvidenceWorkspaceError('Failed to update hypothesis.', 500);
    }
    return updated;
  }

  public filterItems(
    items: EvidenceNotebookEntry[],
    filter: EvidenceSearchFilter
  ): EvidenceNotebookEntry[] {
    const q = filter.q?.trim().toLowerCase();
    const fromMs = filter.fromDate ? Date.parse(filter.fromDate) : NaN;
    const toMs = filter.toDate ? Date.parse(filter.toDate) : NaN;

    return items.filter((item) => {
      if (filter.classification && item.classification !== filter.classification) {
        return false;
      }
      if (filter.confidence && item.confidence !== filter.confidence) {
        return false;
      }
      if (filter.specialistRole && item.specialistRole !== filter.specialistRole) {
        return false;
      }
      if (
        filter.sourceType &&
        !item.sources.some((s) => s.sourceType === filter.sourceType)
      ) {
        return false;
      }
      if (filter.stepId && !item.linkedStepIds.includes(filter.stepId)) {
        return false;
      }
      if (filter.hypothesisId && !item.linkedHypothesisIds.includes(filter.hypothesisId)) {
        return false;
      }
      const createdMs = Date.parse(item.createdAt);
      if (Number.isFinite(fromMs) && createdMs < fromMs) {
        return false;
      }
      if (Number.isFinite(toMs) && createdMs > toMs) {
        return false;
      }
      if (q) {
        const hay = [
          item.claim,
          item.notes ?? '',
          item.confidenceBasis,
          item.specialistRole ?? '',
          ...item.sources.map((s) => `${s.label} ${s.refId} ${s.excerpt ?? ''}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }

  public async buildChronologicalTimeline(
    challenge: Challenge,
    ownerId: string,
    record: Awaited<ReturnType<Stage5WorkspaceStore['getRecord']>>
  ): Promise<InvestigationTimelineEntry[]> {
    const entries: InvestigationTimelineEntry[] = [
      {
        id: `tl_chal_${challenge.id}`,
        challengeId: challenge.id,
        timestamp: challenge.createdAt,
        source: 'challenge',
        eventType: 'challenge_created',
        title: 'Challenge workspace created',
        detail: `${challenge.title} (${challenge.category})`,
        actor: challenge.ownerId ?? ownerId,
        relatedId: challenge.id,
      },
    ];

    if (this.runManager) {
      const { runs } = await this.runManager.listRuns({
        ownerId,
        challengeId: challenge.id,
        limit: 20,
      });
      for (const run of runs) {
        entries.push({
          id: `tl_run_start_${run.runId}`,
          challengeId: challenge.id,
          timestamp: run.createdAt,
          source: 'agent_run',
          eventType: 'agent_run_queued',
          title: `Orchestration run queued (${run.selectedSpecialists.length} specialists)`,
          detail: `Model choice: ${run.requestedModel}; category: ${run.taskCategory}`,
          actor: 'orchestrator',
          relatedId: run.runId,
        });
        for (const ev of run.events) {
          if (
            ev.type === 'specialist_completed' ||
            ev.type === 'verification_completed' ||
            ev.type === 'run_completed' ||
            ev.type === 'run_failed' ||
            ev.type === 'run_cancelled'
          ) {
            entries.push({
              id: `tl_${run.runId}_${ev.id}`,
              challengeId: challenge.id,
              timestamp: ev.timestamp,
              source: 'agent_run',
              eventType: ev.type,
              title: ev.type.replace(/_/g, ' '),
              detail: ev.message,
              actor: ev.specialistRole ?? 'orchestrator',
              relatedId: run.runId,
            });
          }
        }
      }
    }

    for (const ev of record.timelineEvents) {
      entries.push(ev);
    }

    return entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
}
