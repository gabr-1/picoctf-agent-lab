import React, { useState } from 'react';
import { X } from 'lucide-react';
import {
  CHALLENGE_CATEGORIES,
  CHALLENGE_DIFFICULTIES,
  CHALLENGE_STATUSES,
  type Challenge,
  type ChallengeCategory,
  type ChallengeCreateInput,
  type ChallengeDifficulty,
  type ChallengeStatus,
} from '@shared/types';

interface ChallengeFormModalProps {
  editingChallenge: Challenge | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: ChallengeCreateInput) => Promise<void>;
}

const STATUS_LABELS: Record<ChallengeStatus, string> = {
  unsolved: 'Unsolved',
  in_progress: 'In Progress',
  solved: 'Solved',
};

export function ChallengeFormModal({
  editingChallenge,
  submitting,
  error,
  onClose,
  onSubmit,
}: ChallengeFormModalProps) {
  const [title, setTitle] = useState(editingChallenge?.title ?? '');
  const [category, setCategory] = useState<ChallengeCategory>(
    editingChallenge?.category ?? 'Cryptography'
  );
  const [difficulty, setDifficulty] = useState<ChallengeDifficulty>(
    editingChallenge?.difficulty ?? 'easy'
  );
  const [points, setPoints] = useState(String(editingChallenge?.points ?? 100));
  const [status, setStatus] = useState<ChallengeStatus>(
    editingChallenge?.status ?? 'unsolved'
  );
  const [source, setSource] = useState(editingChallenge?.source ?? 'picoCTF Practice');
  const [flagFormat, setFlagFormat] = useState(
    editingChallenge?.flagFormat ?? 'picoCTF{...}'
  );
  const [description, setDescription] = useState(editingChallenge?.description ?? '');
  const [notes, setNotes] = useState(editingChallenge?.notes ?? '');

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPoints = Number.parseInt(points, 10);
    await onSubmit({
      title,
      category,
      difficulty,
      points: Number.isNaN(parsedPoints) ? 0 : parsedPoints,
      status,
      source,
      flagFormat,
      description,
      notes,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="challenge-modal-title"
    >
      <div className="w-full max-w-2xl rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-800">
          <h2 id="challenge-modal-title" className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            {editingChallenge ? 'Edit Challenge' : 'New CTF Challenge'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleFormSubmit} className="space-y-4 p-6">
          {error ? (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Challenge Title
              </label>
              <input
                type="text"
                required
                maxLength={140}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. RSA Small Exponent"
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Category
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as ChallengeCategory)}
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {CHALLENGE_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Difficulty
              </label>
              <select
                value={difficulty}
                onChange={(e) => setDifficulty(e.target.value as ChallengeDifficulty)}
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm capitalize text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {CHALLENGE_DIFFICULTIES.map((diff) => (
                  <option key={diff} value={diff}>
                    {diff}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Points
              </label>
              <input
                type="number"
                min={0}
                max={10000}
                required
                value={points}
                onChange={(e) => setPoints(e.target.value)}
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as ChallengeStatus)}
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {CHALLENGE_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {STATUS_LABELS[st]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Authorized Source
              </label>
              <input
                type="text"
                maxLength={120}
                value={source}
                onChange={(e) => setSource(e.target.value)}
                placeholder="picoCTF / University Lab"
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Expected Flag Format
              </label>
              <input
                type="text"
                maxLength={120}
                value={flagFormat}
                onChange={(e) => setFlagFormat(e.target.value)}
                placeholder="picoCTF{...}"
                className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Challenge Prompt & Objectives
            </label>
            <textarea
              required
              rows={3}
              maxLength={5000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe the authorized educational challenge problem statement..."
              className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Research Notes
            </label>
            <textarea
              rows={2}
              maxLength={10000}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Observations, hypotheses, or educational hints..."
              className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-slate-300 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {submitting
                ? 'Saving...'
                : editingChallenge
                  ? 'Save Changes'
                  : 'Create Challenge'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
