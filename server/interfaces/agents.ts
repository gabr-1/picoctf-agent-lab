import type { ChallengeCategory, SpecialistRoleId } from '../../shared/types.js';

export type AgentRole =
  | 'router'
  | 'planner'
  | 'analyst'
  | 'command_proposer'
  | 'verifier'
  | SpecialistRoleId;

export interface AgentProposal {
  id: string;
  challengeId: string;
  role: AgentRole;
  modelId: string;
  summary: string;
  proposedCommand?: string;
  requiresApproval: true;
  createdAt: string;
}

export interface VerificationReport {
  challengeId: string;
  verifierModelId: string;
  verified: boolean;
  checksRun: string[];
  notes: string;
  verifiedAt: string;
}

export interface AgentOrchestrator {
  startAnalysis(input: {
    challengeId: string;
    category: ChallengeCategory;
    allowPaidModels: boolean;
  }): Promise<AgentProposal[]>;
  verifyProposal(input: {
    challengeId: string;
    candidateFlag: string;
  }): Promise<VerificationReport>;
}

