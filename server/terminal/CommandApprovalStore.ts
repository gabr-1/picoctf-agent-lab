import crypto from 'node:crypto';
import type { CommandApprovalRecord } from '../interfaces/terminal.js';

const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MIN_APPROVAL_TTL_MS = 100;
const MAX_APPROVAL_TTL_MS = 60 * 60 * 1000;

export function hashCommand(command: string): string {
  return crypto.createHash('sha256').update(command, 'utf-8').digest('hex');
}

export interface CreateApprovalProposalInput {
  challengeId: string;
  sessionId: string;
  ownerId: string;
  command: string;
  rationale: string;
  proposedByRole: 'command_proposer' | 'analyst';
  ttlMs?: number;
  nowMs?: number;
}

export interface VerifyApprovalInput {
  approvalId: string;
  challengeId: string;
  sessionId: string;
  ownerId: string;
  command: string;
  nowMs?: number;
}

export class CommandApprovalStore {
  private readonly records = new Map<string, CommandApprovalRecord>();

  public createProposal(input: CreateApprovalProposalInput): CommandApprovalRecord {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(
      MIN_APPROVAL_TTL_MS,
      Math.min(MAX_APPROVAL_TTL_MS, input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS)
    );

    const record: CommandApprovalRecord = {
      approvalId: `appr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      challengeId: input.challengeId,
      sessionId: input.sessionId,
      ownerId: input.ownerId,
      proposedByRole: input.proposedByRole,
      commandHash: hashCommand(input.command),
      rationale: input.rationale.trim(),
      approved: false,
      used: false,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };

    this.records.set(record.approvalId, record);
    return { ...record };
  }

  public approveProposal(
    approvalId: string,
    actorOwnerId: string,
    nowMs = Date.now()
  ): CommandApprovalRecord {
    const record = this.records.get(approvalId);
    if (!record) {
      throw new Error('Approval record not found.');
    }
    if (record.ownerId !== actorOwnerId) {
      throw new Error('Cross-user approval is denied.');
    }
    if (record.used) {
      throw new Error('Approval record has already been used.');
    }
    if (nowMs > Date.parse(record.expiresAt)) {
      throw new Error('Approval record has expired.');
    }

    record.approved = true;
    record.approvedAt = new Date(nowMs).toISOString();
    return { ...record };
  }

  public getRecord(approvalId: string): CommandApprovalRecord | null {
    const found = this.records.get(approvalId);
    return found ? { ...found } : null;
  }

  public listForChallenge(challengeId: string, ownerId?: string): CommandApprovalRecord[] {
    const out: CommandApprovalRecord[] = [];
    for (const record of this.records.values()) {
      if (record.challengeId !== challengeId) continue;
      if (ownerId && record.ownerId !== ownerId) continue;
      out.push({ ...record });
    }
    return out;
  }

  public deleteForChallenge(challengeId: string, ownerId?: string): number {
    let removed = 0;
    for (const [id, record] of this.records.entries()) {
      if (record.challengeId === challengeId && (!ownerId || record.ownerId === ownerId)) {
        this.records.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  public verifyAndConsumeApproval(input: VerifyApprovalInput): CommandApprovalRecord {
    const record = this.records.get(input.approvalId);
    if (!record) {
      throw new Error('Unknown command approval ID.');
    }
    if (!record.approved) {
      throw new Error('Command proposal has not been explicitly approved.');
    }
    if (record.used) {
      throw new Error('Command approval ID has already been consumed (single-use enforced).');
    }

    const nowMs = input.nowMs ?? Date.now();
    if (nowMs > Date.parse(record.expiresAt)) {
      throw new Error('Command approval ID has expired.');
    }

    if (record.challengeId !== input.challengeId) {
      throw new Error('Approval challenge ID does not match active workspace.');
    }
    if (record.sessionId !== input.sessionId) {
      throw new Error('Approval session ID does not match active terminal session.');
    }
    if (record.ownerId !== input.ownerId) {
      throw new Error('Approval owner does not match active session owner.');
    }

    const expectedBuf = Buffer.from(record.commandHash, 'hex');
    const actualBuf = Buffer.from(hashCommand(input.command), 'hex');
    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      throw new Error('Command hash mismatch: command differs from approved proposal.');
    }

    // Consume atomically before returning to prevent replay races
    record.used = true;
    record.usedAt = new Date(nowMs).toISOString();
    return { ...record };
  }
}
