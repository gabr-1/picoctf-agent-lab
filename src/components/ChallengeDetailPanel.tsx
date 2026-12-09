import React, { useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  FileUp,
  Pencil,
  Trash2,
} from 'lucide-react';
import {
  CHALLENGE_STATUSES,
  type Challenge,
  type ChallengeStatus,
  type ChallengeUpdateInput,
} from '@shared/types';
import { getChallengeFileDownloadUrl } from '@/api/client';
import { WorkspaceTerminalPanel } from '@/components/WorkspaceTerminalPanel';

interface ChallengeDetailPanelProps {
  challenge: Challenge;
  onBack: () => void;
  onEdit: (challenge: Challenge) => void;
  onUpdate: (id: string, patch: ChallengeUpdateInput) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onUploadFile: (challengeId: string, file: File) => Promise<void>;
  onDeleteFile: (challengeId: string, fileId: string) => Promise<void>;
}

const STATUS_LABELS: Record<ChallengeStatus, string> = {
  unsolved: 'Unsolved',
  in_progress: 'In Progress',
  solved: 'Solved',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ChallengeDetailPanel({
  challenge,
  onBack,
  onEdit,
  onUpdate,
  onDelete,
  onUploadFile,
  onDeleteFile,
}: ChallengeDetailPanelProps) {
  const [notesDraft, setNotesDraft] = useState(challenge.notes);
  const [flagDraft, setFlagDraft] = useState(challenge.submittedFlag);
  const [savingNotes, setSavingNotes] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleStatusChange = async (status: ChallengeStatus) => {
    setLocalError(null);
    try {
      await onUpdate(challenge.id, { status });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to update status.');
    }
  };

  const handleSaveNotesAndFlag = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingNotes(true);
    setLocalError(null);
    try {
      await onUpdate(challenge.id, {
        notes: notesDraft,
        submittedFlag: flagDraft,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to save workspace notes.');
    } finally {
      setSavingNotes(false);
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (!selected) return;
    setUploading(true);
    setLocalError(null);
    try {
      await onUploadFile(challenge.id, selected);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    setLocalError(null);
    try {
      await onDeleteFile(challenge.id, fileId);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to delete file.');
    }
  };

  const handleDeleteChallenge = async () => {
    setLocalError(null);
    try {
      await onDelete(challenge.id);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to delete challenge.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Challenges
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onEdit(challenge)}
            className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Pencil className="h-4 w-4" />
            Edit Details
          </button>

          {!confirmDelete ? (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-2 rounded-md border border-red-200 bg-white px-3 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-50 whitespace-nowrap shrink-0 dark:border-red-900/60 dark:bg-slate-900 dark:text-red-400 dark:hover:bg-red-950/40"
            >
              <Trash2 className="h-4 w-4" />
              Delete
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleDeleteChallenge}
                className="rounded-md bg-red-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 whitespace-nowrap shrink-0"
              >
                Confirm Delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {localError ? (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {localError}
        </div>
      ) : null}

      <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <div className="space-y-2">
            <h1 className="text-2xl font-semibold text-slate-900 dark:text-slate-100">
              {challenge.title}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
              <span>{challenge.category}</span>
              <span aria-hidden="true">·</span>
              <span className="capitalize">{challenge.difficulty}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{challenge.points} pts</span>
              <span aria-hidden="true">·</span>
              <span>{challenge.source}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-xs">{challenge.id}</span>
            </div>
          </div>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            {CHALLENGE_STATUSES.map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => handleStatusChange(st)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  challenge.status === st
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-950 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {STATUS_LABELS[st]}
              </button>
            ))}
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-slate-700 dark:text-slate-300">
          {challenge.description}
        </p>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-800">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Challenge Files
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Isolated per-challenge workspace artifacts (max 25 MB per file)
              </p>
            </div>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileSelected}
                className="hidden"
                id="challenge-file-upload"
              />
              <label
                htmlFor="challenge-file-upload"
                className={`inline-flex cursor-pointer items-center gap-2 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-700 whitespace-nowrap shrink-0 ${
                  uploading ? 'pointer-events-none opacity-60' : ''
                }`}
              >
                <FileUp className="h-4 w-4" />
                {uploading ? 'Uploading...' : 'Upload File'}
              </label>
            </div>
          </div>

          {challenge.files.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm text-slate-600 dark:text-slate-400">
                No challenge files uploaded yet.
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-500">
                Upload binaries, packet captures, ciphertext, or source bundles to store them in this challenge workspace.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {challenge.files.map((file) => (
                <div
                  key={file.id}
                  className="flex items-center justify-between gap-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="truncate font-mono text-sm font-medium text-slate-900 dark:text-slate-100">
                      {file.originalName}
                    </p>
                    <p className="mt-0.5 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                      {formatBytes(file.sizeBytes)} · sha256:{file.sha256.slice(0, 12)}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <a
                      href={getChallengeFileDownloadUrl(challenge.id, file.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </a>
                    <button
                      type="button"
                      onClick={() => handleDeleteFile(file.id)}
                      className="rounded-md border border-slate-300 bg-white p-1.5 text-slate-500 transition-colors hover:border-red-300 hover:text-red-600 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-400 dark:hover:border-red-800 dark:hover:text-red-400"
                      aria-label={`Delete ${file.originalName}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="border-b border-slate-200 pb-4 text-base font-semibold text-slate-900 dark:border-slate-800 dark:text-slate-100">
            Workspace Notes & Flag Tracking
          </h2>

          <form onSubmit={handleSaveNotesAndFlag} className="mt-4 space-y-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Recorded Flag ({challenge.flagFormat})
              </label>
              <input
                type="text"
                maxLength={500}
                value={flagDraft}
                onChange={(e) => setFlagDraft(e.target.value)}
                placeholder={challenge.flagFormat}
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Investigation Notes
              </label>
              <textarea
                rows={6}
                maxLength={10000}
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                placeholder="Document observations, decoding steps, or questions for future agent analysis..."
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div className="flex items-center justify-between gap-4 pt-1">
              <span className="text-xs text-slate-500 dark:text-slate-400">
                AI-assisted agent orchestration unlocks in Stages 3–4.
              </span>
              <button
                type="submit"
                disabled={savingNotes}
                className="rounded-md bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap shrink-0 dark:bg-blue-600 dark:hover:bg-blue-700"
              >
                {savingNotes ? 'Saving...' : 'Save Workspace'}
              </button>
            </div>
          </form>
        </section>
      </div>

      <WorkspaceTerminalPanel key={challenge.id} challengeId={challenge.id} />
    </div>
  );
}
