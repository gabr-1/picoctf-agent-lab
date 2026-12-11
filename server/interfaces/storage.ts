import type {
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeUpdateInput,
} from '../../shared/types.js';

export interface StoredFileInput {
  originalName: string;
  mimeType: string;
  buffer: Buffer;
}

export interface ChallengeStore {
  readonly driverName: string;
  init(): Promise<void>;
  list(): Promise<Challenge[]>;
  getById(id: string): Promise<Challenge | null>;
  create(input: ChallengeCreateInput): Promise<Challenge>;
  update(id: string, patch: ChallengeUpdateInput): Promise<Challenge | null>;
  delete(id: string): Promise<boolean>;
  attachFile(challengeId: string, file: StoredFileInput): Promise<ChallengeFile>;
  removeFile(challengeId: string, fileId: string): Promise<boolean>;
  resolveFileDownload(
    challengeId: string,
    fileId: string
  ): Promise<{ file: ChallengeFile; absolutePath: string } | null>;
  resolveWorkspacePath(challengeId: string): Promise<string | null>;
  adoptLegacyChallenge?(challengeId: string, localOwnerId: string): Promise<Challenge | null>;
  adoptLegacyChallengesForLocalOwner?(localOwnerId: string): Promise<number>;
}

