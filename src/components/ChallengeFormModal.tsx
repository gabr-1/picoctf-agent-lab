import React, { useState } from 'react';
import { Globe, X } from 'lucide-react';
import {
  CHALLENGE_CATEGORIES,
  CHALLENGE_DIFFICULTIES,
  CHALLENGE_STATUSES,
  type Challenge,
  type ChallengeCategory,
  type ChallengeCreateInput,
  type ChallengeDifficulty,
  type ChallengeInstanceProtocol,
  type ChallengeStatus,
} from '@shared/types';

export type ChallengeModalSubmitPayload = ChallengeCreateInput & {
  clearInstance?: boolean;
};

interface ChallengeFormModalProps {
  editingChallenge: Challenge | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: ChallengeModalSubmitPayload) => Promise<void>;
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

  const [instanceEnabled, setInstanceEnabled] = useState(
    Boolean(editingChallenge?.instance)
  );
  const [instanceProtocol, setInstanceProtocol] = useState<ChallengeInstanceProtocol>(
    editingChallenge?.instance?.protocol ?? 'nc'
  );
  const [instanceHost, setInstanceHost] = useState(editingChallenge?.instance?.host ?? '');
  const [instancePort, setInstancePort] = useState(
    editingChallenge?.instance?.port ? String(editingChallenge.instance.port) : ''
  );
  const [instanceCommand, setInstanceCommand] = useState(
    editingChallenge?.instance?.connectionCommand ?? ''
  );
  const [instanceActive, setInstanceActive] = useState(
    editingChallenge?.instance?.active ?? true
  );
  const [instanceExpiresAt, setInstanceExpiresAt] = useState(
    editingChallenge?.instance?.expiresAt ?? ''
  );

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPoints = Number.parseInt(points, 10);
    const parsedPort = Number.parseInt(instancePort, 10);
    const hasValidInstance =
      instanceEnabled &&
      instanceHost.trim().length > 0 &&
      Number.isInteger(parsedPort) &&
      parsedPort >= 1 &&
      parsedPort <= 65535;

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
      ...(hasValidInstance
        ? {
            instance: {
              protocol: instanceProtocol,
              host: instanceHost.trim(),
              port: parsedPort,
              connectionCommand: instanceCommand.trim() || undefined,
              active: instanceActive,
              status: editingChallenge?.instance?.status ?? (instanceActive ? 'unknown' : 'stopped'),
              expiresAt: instanceExpiresAt.trim() || null,
            },
          }
        : editingChallenge?.instance
          ? { clearInstance: true }
          : {}),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="challenge-modal-title"
    >
      <div className="my-8 w-full max-w-2xl rounded-2xl border border-white/10 bg-[#0b1120] shadow-[0_0_50px_-15px_rgba(34,211,238,0.2)]">
        <div className="flex items-center justify-between border-b border-white/10 px-6 py-4">
          <h2 id="challenge-modal-title" className="font-display text-lg font-semibold text-white">
            {editingChallenge ? 'Edit Challenge' : 'Create CTF Challenge'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-cyan-400"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleFormSubmit} className="space-y-4 p-6">
          {error ? (
            <div className="rounded-lg border border-red-500/30 bg-red-950/40 px-3 py-2 text-sm text-red-200">
              {error}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Challenge Title
              </label>
              <input
                type="text"
                required
                maxLength={140}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. RSA Small Exponent"
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as ChallengeCategory)}
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              >
                {CHALLENGE_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat} className="bg-slate-900">
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Difficulty</label>
              <select
                value={difficulty}
                onChange={(e) => setDifficulty(e.target.value as ChallengeDifficulty)}
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm capitalize text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              >
                {CHALLENGE_DIFFICULTIES.map((diff) => (
                  <option key={diff} value={diff} className="bg-slate-900">
                    {diff}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Points</label>
              <input
                type="number"
                min={0}
                max={10000}
                required
                value={points}
                onChange={(e) => setPoints(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 font-mono text-sm tabular-nums text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as ChallengeStatus)}
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              >
                {CHALLENGE_STATUSES.map((st) => (
                  <option key={st} value={st} className="bg-slate-900">
                    {STATUS_LABELS[st]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Authorized Source
              </label>
              <input
                type="text"
                maxLength={120}
                value={source}
                onChange={(e) => setSource(e.target.value)}
                placeholder="picoCTF / University Lab"
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Expected Flag Format
              </label>
              <input
                type="text"
                maxLength={120}
                value={flagFormat}
                onChange={(e) => setFlagFormat(e.target.value)}
                placeholder="picoCTF{...}"
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 font-mono text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              Challenge Prompt & Objectives
            </label>
            <textarea
              required
              rows={3}
              maxLength={5000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe the authorized educational challenge problem statement..."
              className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              Research Notes
            </label>
            <textarea
              rows={2}
              maxLength={10000}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Observations, hypotheses, or educational hints..."
              className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
            />
          </div>

          {/* Optional Competition Challenge Instance */}
          <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                <Globe className="h-3.5 w-3.5 text-cyan-300" />
                <span>Competition Challenge Instance (Optional)</span>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={instanceEnabled}
                  onChange={(e) => setInstanceEnabled(e.target.checked)}
                  className="accent-cyan-400"
                />
                <span>Attach remote competition endpoint</span>
              </label>
            </div>

            {editingChallenge?.instanceDetection ? (
              <div className="mt-2 rounded-lg border border-white/10 bg-slate-900/70 px-3 py-2 text-[11px] text-slate-300">
                <span className="font-semibold text-cyan-200">
                  Detection: {editingChallenge.instanceDetection.status}
                </span>{' '}
                — {editingChallenge.instanceDetection.reason}
              </div>
            ) : null}

            {instanceEnabled ? (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Protocol
                  </label>
                  <select
                    value={instanceProtocol}
                    onChange={(e) => setInstanceProtocol(e.target.value as ChallengeInstanceProtocol)}
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
                  >
                    <option value="nc">nc</option>
                    <option value="tcp">tcp</option>
                    <option value="udp">udp</option>
                    <option value="http">http</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Host
                  </label>
                  <input
                    type="text"
                    required={instanceEnabled}
                    value={instanceHost}
                    onChange={(e) => setInstanceHost(e.target.value)}
                    placeholder="saturn.picoctf.net"
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Port
                  </label>
                  <input
                    type="number"
                    required={instanceEnabled}
                    min={1}
                    max={65535}
                    value={instancePort}
                    onChange={(e) => setInstancePort(e.target.value)}
                    placeholder="54321"
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Connection Command (Optional)
                  </label>
                  <input
                    type="text"
                    maxLength={240}
                    value={instanceCommand}
                    onChange={(e) => setInstanceCommand(e.target.value)}
                    placeholder="nc saturn.picoctf.net 54321"
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Expires At (ISO, Optional)
                  </label>
                  <input
                    type="text"
                    value={instanceExpiresAt}
                    onChange={(e) => setInstanceExpiresAt(e.target.value)}
                    placeholder="2026-12-31T23:59:00Z"
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
                  />
                </div>

                <div className="sm:col-span-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-slate-300">
                    <input
                      type="checkbox"
                      checked={instanceActive}
                      onChange={(e) => setInstanceActive(e.target.checked)}
                      className="accent-cyan-400"
                    />
                    <span>Instance currently active (still requires explicit opt-in in Challenge Detail to allow in terminal)</span>
                  </label>
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-white/10 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-4 py-2 text-sm font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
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

