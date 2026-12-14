import crypto from 'node:crypto';
import type {
  Challenge,
  ConsolidatedConfidenceAssessment,
  ContradictionRecord,
  EvidenceConfidenceLevel,
  EvidenceSourceRef,
  SharedEvidenceItem,
  SpecialistRoleId,
} from '../../shared/types.js';
import type {
  SpecialistFindingDraft,
  WorkspaceEvidencePacket,
} from '../interfaces/orchestration.js';

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'to',
  'of',
  'and',
  'in',
  'on',
  'for',
  'with',
  'that',
  'this',
  'it',
  'from',
  'by',
  'as',
  'at',
]);

const OPPOSING_CATEGORY_PAIRS: Array<[RegExp, RegExp, string]> = [
  [/\bbase64\b/i, /\bnot base64\b|\bhex(?:adecimal)?\b/i, 'encoding mismatch'],
  [/\brsa\b/i, /\baes\b|\bcaesar\b|\bxor\b/i, 'cipher mechanism mismatch'],
  [/\bsqli\b|\bsql injection\b/i, /\bxss\b|\bcross-site scripting\b/i, 'vulnerability class mismatch'],
  [/\bvalid flag\b|\bconfirmed flag\b/i, /\bfalse positive\b|\binvalid flag\b/i, 'flag validity conflict'],
  [/\blittle[- ]endian\b/i, /\bbig[- ]endian\b/i, 'endianness conflict'],
  [/\bencrypted\b/i, /\bplaintext\b|\bunencrypted\b/i, 'encryption state conflict'],
];

export function tokenizeNormalized(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
  return new Set(tokens);
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hasDirectNegationConflict(claimA: string, claimB: string): boolean {
  const normA = claimA.toLowerCase();
  const normB = claimB.toLowerCase();
  const negRegex = /\b(not|no|never|cannot|false|incorrect|refuted|contradicts)\b/;
  const aNeg = negRegex.test(normA);
  const bNeg = negRegex.test(normB);
  if (aNeg === bNeg) {
    return false;
  }
  const tokensA = tokenizeNormalized(normA.replace(negRegex, ' '));
  const tokensB = tokenizeNormalized(normB.replace(negRegex, ' '));
  return jaccardSimilarity(tokensA, tokensB) >= 0.45;
}

export function detectClaimConflict(claimA: string, claimB: string): string | null {
  if (hasDirectNegationConflict(claimA, claimB)) {
    return 'Direct negation conflict between claims on overlapping subject terms.';
  }
  for (const [pat1, pat2, label] of OPPOSING_CATEGORY_PAIRS) {
    if ((pat1.test(claimA) && pat2.test(claimB)) || (pat2.test(claimA) && pat1.test(claimB))) {
      const tokensA = tokenizeNormalized(claimA);
      const tokensB = tokenizeNormalized(claimB);
      if (jaccardSimilarity(tokensA, tokensB) >= 0.15) {
        return `Detected ${label} between specialist claims.`;
      }
    }
  }
  return null;
}

export class SharedEvidenceStore {
  private readonly runId: string;
  private readonly challenge: Challenge;
  private readonly packet: WorkspaceEvidencePacket;
  private readonly items: SharedEvidenceItem[] = [];
  private readonly contradictions: ContradictionRecord[] = [];
  private readonly warnings: string[] = [];

  constructor(runId: string, challenge: Challenge, packet: WorkspaceEvidencePacket) {
    this.runId = runId;
    this.challenge = challenge;
    this.packet = packet;
  }

  public getItems(): SharedEvidenceItem[] {
    return [...this.items];
  }

  public getContradictions(): ContradictionRecord[] {
    return [...this.contradictions];
  }

  public getWarnings(): string[] {
    return [...this.warnings];
  }

  public ingestFinding(params: {
    specialistRole: SpecialistRoleId;
    taskId: string;
    draft: SpecialistFindingDraft;
  }): {
    item: SharedEvidenceItem;
    isDuplicate: boolean;
    newContradictions: ContradictionRecord[];
  } {
    const validatedSources = this.validateSources(params.draft.sources);
    let adjustedKind = params.draft.kind;
    let adjustedConfidence = params.draft.confidence;
    let confidenceBasis = params.draft.confidenceBasis;

    // Observations without verified sources cannot remain unchecked high-confidence facts
    if (adjustedKind === 'observation' && validatedSources.length === 0) {
      adjustedKind = 'hypothesis';
      adjustedConfidence = 'low';
      confidenceBasis = `${confidenceBasis} (Downgraded to unverified hypothesis: no valid workspace source verified.)`;
    }

    // Only Verification Analyst may create 'verification' items directly, or link verifiedByTaskIds
    if (adjustedKind === 'verification' && params.specialistRole !== 'verification_analyst') {
      adjustedKind = 'hypothesis';
    }

    const candidateTokens = tokenizeNormalized(params.draft.claim);
    let duplicateOfId: string | undefined;

    for (const existing of this.items) {
      const normExisting = existing.claim.trim().toLowerCase();
      const normCandidate = params.draft.claim.trim().toLowerCase();
      const hasConflict = Boolean(detectClaimConflict(existing.claim, params.draft.claim));
      if (
        !hasConflict &&
        (normExisting === normCandidate ||
          jaccardSimilarity(tokenizeNormalized(existing.claim), candidateTokens) >= 0.78)
      ) {
        duplicateOfId = existing.id;
        // If verification analyst corroborates an existing item, attach verification link
        if (
          params.specialistRole === 'verification_analyst' &&
          !existing.verifiedByTaskIds.includes(params.taskId)
        ) {
          existing.verifiedByTaskIds.push(params.taskId);
        }
        break;
      }
    }

    const item: SharedEvidenceItem = {
      id: `ev_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      runId: this.runId,
      challengeId: this.challenge.id,
      specialistRole: params.specialistRole,
      taskId: params.taskId,
      kind: adjustedKind,
      claim: params.draft.claim,
      confidence: adjustedConfidence,
      confidenceBasis,
      sources: validatedSources,
      verifiedByTaskIds:
        params.specialistRole === 'verification_analyst' && adjustedKind === 'verification'
          ? [params.taskId]
          : [],
      ...(duplicateOfId ? { duplicateOfId } : {}),
      contradictsIds: [],
      createdAt: new Date().toISOString(),
    };

    const newContradictions: ContradictionRecord[] = [];
    for (const existing of this.items) {
      if (existing.id === duplicateOfId) continue;
      const conflictSummary = detectClaimConflict(existing.claim, item.claim);
      if (conflictSummary) {
        existing.contradictsIds.push(item.id);
        item.contradictsIds.push(existing.id);
        const contradiction: ContradictionRecord = {
          id: `ctr_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
          itemAId: existing.id,
          itemBId: item.id,
          summary: `${conflictSummary} (${existing.specialistRole} vs ${item.specialistRole})`,
          detectedAt: new Date().toISOString(),
          resolved: false,
        };
        this.contradictions.push(contradiction);
        newContradictions.push(contradiction);
      }
    }

    this.items.push(item);
    return {
      item,
      isDuplicate: Boolean(duplicateOfId),
      newContradictions,
    };
  }

  public computeConfidenceAssessment(unresolvedQuestionsCount: number): ConsolidatedConfidenceAssessment {
    const primaryItems = this.items.filter((i) => !i.duplicateOfId);
    const verifiedFindings = primaryItems.filter(
      (i) =>
        (i.kind === 'verification' || i.verifiedByTaskIds.length > 0) &&
        i.contradictsIds.length === 0 &&
        i.sources.length > 0
    );
    const supportedHypotheses = primaryItems.filter(
      (i) =>
        !verifiedFindings.includes(i) &&
        i.kind !== 'unresolved_question' &&
        i.sources.length > 0 &&
        i.contradictsIds.length === 0
    );
    const unverifiedHypotheses = primaryItems.filter(
      (i) =>
        !verifiedFindings.includes(i) &&
        !supportedHypotheses.includes(i) &&
        i.kind !== 'unresolved_question'
    );

    const contradictionCount = this.contradictions.length;
    let overallLevel: EvidenceConfidenceLevel;
    const basisParts: string[] = [];

    if (contradictionCount > 0) {
      overallLevel = verifiedFindings.length > contradictionCount ? 'medium' : 'low';
      basisParts.push(
        `${contradictionCount} unresolved contradiction(s) detected across specialists prevent high certainty.`
      );
    } else if (verifiedFindings.length >= 2) {
      overallLevel = 'high';
      basisParts.push(
        `${verifiedFindings.length} independently verified findings with provenance and zero detected contradictions.`
      );
    } else if (verifiedFindings.length >= 1 || supportedHypotheses.length >= 2) {
      overallLevel = 'medium';
      basisParts.push(
        `${verifiedFindings.length} verified finding(s) and ${supportedHypotheses.length} evidence-backed hypothesis/observation(s); further manual confirmation recommended.`
      );
    } else {
      overallLevel = 'low';
      basisParts.push(
        'Insufficient verified evidence; conclusions remain exploratory hypotheses requiring manual workspace verification.'
      );
    }

    return {
      overallLevel,
      basis: basisParts.join(' '),
      verifiedCount: verifiedFindings.length,
      supportedCount: supportedHypotheses.length,
      unverifiedCount: unverifiedHypotheses.length,
      contradictionCount,
      unresolvedCount: unresolvedQuestionsCount,
    };
  }

  private validateSources(rawSources: EvidenceSourceRef[]): EvidenceSourceRef[] {
    const valid: EvidenceSourceRef[] = [];

    for (const src of rawSources) {
      if (src.sourceType === 'workspace_file') {
        const verified =
          this.packet.verifiedFileNames.get(src.refId) ??
          this.packet.verifiedFileNames.get(src.label);
        if (!verified) {
          this.warnings.push(
            `Ignored unverified workspace_file reference "${src.refId}" not present in challenge files.`
          );
          continue;
        }
        valid.push({
          ...src,
          refId: verified.id,
          sha256Prefix: verified.sha256Prefix,
        });
        continue;
      }

      if (src.sourceType === 'terminal_history') {
        const match = this.packet.terminalHistory.find((h) => h.id === src.refId);
        if (!match) {
          this.warnings.push(
            `Ignored unverified terminal_history reference "${src.refId}".`
          );
          continue;
        }
        valid.push({
          ...src,
          label: `${match.command} (exit=${match.exitCode})`,
        });
        continue;
      }

      if (src.sourceType === 'specialist_finding') {
        const match = this.items.find((i) => i.id === src.refId);
        if (!match) {
          continue;
        }
        valid.push(src);
        continue;
      }

      // challenge_field
      const allowedFields = new Set([
        'title',
        'category',
        'difficulty',
        'description',
        'notes',
        'flagFormat',
        'source',
        'instanceDetection',
        this.challenge.id,
      ]);
      const normalizedRef = allowedFields.has(src.refId) ? src.refId : 'description';
      valid.push({
        ...src,
        sourceType: 'challenge_field',
        refId: normalizedRef,
      });
    }

    return valid;
  }
}
