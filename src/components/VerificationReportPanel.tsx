import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FileText,
  Loader2,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type {
  Challenge,
  VerificationAndReportsResponse,
  VerificationFindingStatus,
} from '@shared/types';
import {
  downloadReportMarkdown,
  fetchVerificationAndReports,
  generateSolutionReport,
  runIndependentVerification,
  verifyCandidateFlag,
} from '@/api/client';

interface VerificationReportPanelProps {
  challenge: Challenge;
  selectedModelId?: string;
  initialData?: VerificationAndReportsResponse | null;
  initialLoading?: boolean;
  initialError?: string | null;
}

const VERDICT_COLORS: Record<VerificationFindingStatus, string> = {
  verified: 'text-emerald-400',
  supported: 'text-cyan-300',
  inconclusive: 'text-amber-300',
  contradicted: 'text-red-400',
  rejected: 'text-red-300',
};

export function VerificationReportPanel({
  challenge,
  selectedModelId = 'auto',
  initialData = null,
  initialLoading,
  initialError = null,
}: VerificationReportPanelProps) {
  const [data, setData] = useState<VerificationAndReportsResponse | null>(initialData);
  const [loading, setLoading] = useState<boolean>(
    initialLoading !== undefined ? initialLoading : initialData === null
  );
  const [error, setError] = useState<string | null>(initialError);
  const [verifying, setVerifying] = useState<boolean>(false);
  const [generatingReport, setGeneratingReport] = useState<boolean>(false);
  const [copiedReportId, setCopiedReportId] = useState<string | null>(null);
  const [candidateFlagInput, setCandidateFlagInput] = useState<string>('');
  const [checkingFlag, setCheckingFlag] = useState<boolean>(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchVerificationAndReports(challenge.id);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load verification & reports.');
    } finally {
      setLoading(false);
    }
  }, [challenge.id]);

  useEffect(() => {
    if (initialData !== null || initialLoading !== undefined) {
      return;
    }
    let active = true;
    fetchVerificationAndReports(challenge.id)
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load verification & reports.');
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [challenge.id, initialData, initialLoading]);

  const handleRunVerification = async () => {
    setVerifying(true);
    setError(null);
    try {
      const assessment = await runIndependentVerification(
        challenge.id,
        selectedModelId !== 'auto' ? selectedModelId : undefined
      );
      setData((prev) => ({
        assessments: [assessment, ...(prev?.assessments ?? [])],
        reports: prev?.reports ?? [],
        aiAvailable: prev?.aiAvailable ?? assessment.generationMode === 'ai_assisted',
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to execute independent verification.');
    } finally {
      setVerifying(false);
    }
  };

  const handleGenerateReport = async () => {
    setGeneratingReport(true);
    setError(null);
    try {
      const report = await generateSolutionReport(challenge.id);
      setData((prev) => ({
        assessments: prev?.assessments ?? [],
        reports: [report, ...(prev?.reports ?? [])],
        aiAvailable: prev?.aiAvailable ?? false,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate solution explanation report.');
    } finally {
      setGeneratingReport(false);
    }
  };

  const handleCopyMarkdown = async (reportId: string, markdown: string) => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopiedReportId(reportId);
      setTimeout(() => setCopiedReportId(null), 1800);
    } catch {
      // Clipboard API unavailable in non-secure / headless contexts
    }
  };

  const handleVerifyFlag = async (e: React.FormEvent) => {
    e.preventDefault();
    const flag = candidateFlagInput.trim();
    if (!flag || checkingFlag) return;
    setCheckingFlag(true);
    setError(null);
    try {
      const res = await verifyCandidateFlag(challenge.id, {
        candidateFlag: flag,
        candidateSource: 'manual_operator_input',
      });
      setCandidateFlagInput('');
      setData((prev) => ({
        assessments: prev?.assessments ?? [],
        reports: prev?.reports ?? [],
        flagVerifications: [res.verification, ...(prev?.flagVerifications ?? [])],
        trustedVerifierConfigured: res.trustedVerifierConfigured,
        aiAvailable: prev?.aiAvailable ?? false,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to verify candidate flag.');
    } finally {
      setCheckingFlag(false);
    }
  };

  const latestAssessment = data?.assessments[0] ?? null;
  const latestReport = data?.reports[0] ?? null;
  const flagVerifications = data?.flagVerifications ?? [];
  const trustedVerifierConfigured = Boolean(data?.trustedVerifierConfigured);

  return (
    <section className="space-y-6 rounded-2xl border border-white/10 bg-[#0b1120]/85 p-5 backdrop-blur-md sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              Investigation Quality, Verification & Explanation Reports
            </h2>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Audits provenance before confirming findings; multi-agent agreement alone never marks a claim verified.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={verifying || loading}
            onClick={() => void handleRunVerification()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            {verifying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            {verifying ? 'Verifying...' : 'Run Independent Verification'}
          </button>

          <button
            type="button"
            disabled={generatingReport || loading}
            onClick={() => void handleGenerateReport()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            {generatingReport ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FileText className="h-3.5 w-3.5 text-teal-300" />
            )}
            {generatingReport ? 'Building...' : 'Generate Explanation Report'}
          </button>
        </div>
      </div>

      {error ? (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-950/35 px-4 py-3 text-xs text-red-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 text-red-300 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            className="rounded-md border border-red-400/30 px-2.5 py-1 text-xs font-medium text-red-100 hover:bg-red-500/20 whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      ) : null}

      {/* Trusted Candidate Flag Verification */}
      <div className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-white">
              Candidate Flag Verification
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Checks against a server-side SHA-256 verifier only. Agent output and notes never auto-verify flags.
            </p>
          </div>
          <span
            className={`font-mono text-[11px] ${
              trustedVerifierConfigured ? 'text-emerald-300' : 'text-amber-300'
            }`}
          >
            {trustedVerifierConfigured
              ? 'Trusted verifier: Configured'
              : 'Trusted verifier: Unavailable'}
          </span>
        </div>

        <form onSubmit={(e) => void handleVerifyFlag(e)} className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={candidateFlagInput}
            onChange={(e) => setCandidateFlagInput(e.target.value)}
            placeholder={challenge.flagFormat || 'FLAG{...}'}
            aria-label="Candidate flag"
            className="min-w-[200px] flex-1 rounded-lg border border-white/15 bg-[#060911] px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
          />
          <button
            type="submit"
            disabled={checkingFlag || !candidateFlagInput.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-100 hover:bg-cyan-500/25 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {checkingFlag ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
            {checkingFlag ? 'Checking...' : 'Check Flag'}
          </button>
        </form>

        {flagVerifications.length > 0 ? (
          <div className="divide-y divide-white/10 rounded-lg border border-white/10 bg-slate-900/50">
            {flagVerifications.map((fv) => (
              <div key={fv.id} className="flex flex-col gap-1 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-slate-100 break-all">{fv.candidateFlag}</span>
                  <span
                    className={`font-mono text-[11px] font-medium ${
                      fv.status === 'verified'
                        ? 'text-emerald-300'
                        : fv.status === 'rejected'
                          ? 'text-rose-300'
                          : 'text-amber-300'
                    }`}
                  >
                    {fv.status === 'verified'
                      ? 'verified'
                      : fv.status === 'rejected'
                        ? 'rejected'
                        : 'verification_unavailable'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400">{fv.explanation}</p>
                <div className="font-mono text-[10px] text-slate-500 tabular-nums">
                  Source: {fv.verifierSource} · {new Date(fv.checkedAt).toLocaleString()}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {loading ? (
        <div className="space-y-3">
          <div className="h-24 animate-pulse rounded-xl bg-white/[0.04]" />
          <div className="h-36 animate-pulse rounded-xl bg-white/[0.04]" />
        </div>
      ) : !latestAssessment && !latestReport ? (
        <div className="rounded-xl border border-dashed border-white/10 bg-slate-950/40 px-5 py-8 text-center">
          <p className="text-sm font-medium text-slate-200">
            No independent verification or explanation report generated yet
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Run independent verification to evaluate evidence provenance and detect contradictions, then generate a reproducible 10-section report.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {latestAssessment ? (
            <div className="space-y-4 rounded-xl border border-white/10 bg-slate-950/60 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
                <div>
                  <h3 className="text-xs font-semibold text-white">
                    Latest Verification Assessment
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-300">
                    {latestAssessment.overallSummary}
                  </p>
                </div>
                <span className="font-mono text-[11px] tabular-nums text-slate-500">
                  {new Date(latestAssessment.generatedAt).toLocaleString()}
                </span>
              </div>

              {latestAssessment.warnings.length > 0 ? (
                <div className="rounded-lg border border-amber-400/25 bg-amber-950/25 px-3 py-2 text-xs text-amber-200">
                  {latestAssessment.warnings.join(' · ')}
                </div>
              ) : null}

              {latestAssessment.contradictionsDetected.length > 0 ? (
                <div className="rounded-lg border border-red-500/30 bg-red-950/25 p-3 text-xs text-red-200">
                  <p className="font-semibold">Contradictions Requiring Resolution:</p>
                  <ul className="mt-1 list-disc space-y-1 pl-4">
                    {latestAssessment.contradictionsDetected.map((c, i) => (
                      <li key={i}>{c.summary}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="divide-y divide-white/10 rounded-lg border border-white/10 bg-slate-900/60">
                {latestAssessment.evaluations.map((ev) => (
                  <div key={ev.evidenceId} className="space-y-2 p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`font-semibold uppercase ${VERDICT_COLORS[ev.verdict]}`}>
                          {ev.verdict}
                        </span>
                        <span aria-hidden="true" className="text-slate-600">·</span>
                        <span className="capitalize text-slate-400">
                          {ev.confidence} confidence
                        </span>
                        {ev.aiAgreementOnlyWarning ? (
                          <>
                            <span aria-hidden="true" className="text-slate-600">·</span>
                            <span className="text-amber-300">
                              AI agreement only — workspace proof required
                            </span>
                          </>
                        ) : null}
                      </div>
                      <span className="font-mono text-[11px] text-slate-500">{ev.evidenceId}</span>
                    </div>

                    <p className="font-medium text-slate-100">{ev.claim}</p>
                    <p className="text-slate-300">{ev.explanation}</p>

                    <div className="grid grid-cols-1 gap-2 text-[11px] text-slate-400 md:grid-cols-2">
                      <div>
                        <span className="font-medium text-slate-300">Evidence used: </span>
                        {ev.evidenceUsed.length > 0 ? ev.evidenceUsed.join('; ') : 'None'}
                      </div>
                      <div>
                        <span className="font-medium text-slate-300">Missing evidence: </span>
                        {ev.missingEvidence.length > 0 ? ev.missingEvidence.join('; ') : 'None'}
                      </div>
                      {ev.unsupportedAssumptions.length > 0 ? (
                        <div>
                          <span className="font-medium text-slate-300">
                            Unsupported assumptions:{' '}
                          </span>
                          {ev.unsupportedAssumptions.join('; ')}
                        </div>
                      ) : null}
                      {ev.alternativeInterpretations.length > 0 ? (
                        <div>
                          <span className="font-medium text-slate-300">Alternatives: </span>
                          {ev.alternativeInterpretations.join('; ')}
                        </div>
                      ) : null}
                    </div>

                    <p className="text-[11px] text-slate-500">{ev.reproducibilityNote}</p>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {latestReport ? (
            <div className="space-y-4 rounded-xl border border-white/10 bg-slate-950/60 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-3">
                <div>
                  <h3 className="font-display text-sm font-semibold text-white">
                    Structured Solution & Explanation Report
                  </h3>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span
                      className={
                        latestReport.solutionVerified ? 'text-emerald-400' : 'text-amber-300'
                      }
                    >
                      {latestReport.solutionVerified
                        ? 'Grounded Verification Passed'
                        : 'Verification Pending / Incomplete'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {new Date(latestReport.generatedAt).toLocaleString()}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyMarkdown(latestReport.id, latestReport.markdownExport)
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 whitespace-nowrap shrink-0"
                  >
                    <ClipboardCheck className="h-3.5 w-3.5 text-cyan-300" />
                    {copiedReportId === latestReport.id ? 'Copied Markdown' : 'Copy Markdown'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      void downloadReportMarkdown(
                        challenge.id,
                        latestReport.id,
                        `${challenge.id}-${latestReport.id}.md`
                      ).catch((err) => {
                        setError(
                          err instanceof Error ? err.message : 'Unable to export Markdown report.'
                        );
                      });
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3.5 w-3.5 text-teal-300" />
                    Export .md
                  </button>
                </div>
              </div>

              {latestReport.unverifiedNotice ? (
                <div className="flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-300 shrink-0" />
                  <span>{latestReport.unverifiedNotice}</span>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-4 text-xs md:grid-cols-2">
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">1. Challenge Summary</h4>
                  <p className="leading-relaxed text-slate-300">{latestReport.challengeSummary}</p>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">2. Problem Interpretation</h4>
                  <p className="leading-relaxed text-slate-300">
                    {latestReport.problemInterpretation}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">3. Relevant Concepts</h4>
                  <ul className="list-disc space-y-1 pl-4 text-slate-300">
                    {latestReport.relevantConcepts.map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">4. Investigation Approach</h4>
                  <ol className="list-decimal space-y-1 pl-4 text-slate-300">
                    {latestReport.investigationApproach.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ol>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">5. Important Observations</h4>
                  <ul className="list-disc space-y-1 pl-4 text-slate-300">
                    {latestReport.importantObservations.map((o, idx) => (
                      <li key={idx}>{o}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">6. Evidence References</h4>
                  <ul className="list-disc space-y-1 pl-4 text-slate-300">
                    {latestReport.evidenceReferences.map((r, idx) => (
                      <li key={idx}>{r}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">
                    7. Why Reasoning & Techniques Applied
                  </h4>
                  <ul className="list-disc space-y-1 pl-4 text-slate-300">
                    {latestReport.reasoning.map((r, idx) => (
                      <li key={idx}>{r}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-cyan-300">
                    8. Verification Results Summary
                  </h4>
                  <p className="leading-relaxed text-slate-300">
                    {latestReport.verificationResultsSummary}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-amber-300">9. Remaining Uncertainties</h4>
                  <ul className="list-disc space-y-1 pl-4 text-slate-300">
                    {latestReport.remainingUncertainties.map((u, idx) => (
                      <li key={idx}>{u}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <h4 className="font-semibold text-teal-300">10. Educational Lessons</h4>
                  <ul className="list-disc space-y-1 pl-4 text-slate-300">
                    {latestReport.educationalLessons.map((l, idx) => (
                      <li key={idx}>{l}</li>
                    ))}
                  </ul>
                </div>
              </div>

              <div className="rounded-lg border border-white/10 bg-slate-900/70 p-3.5 text-xs">
                <h4 className="font-semibold text-slate-200">Reproducibility Record</h4>
                <p className="mt-1 text-slate-400">
                  Verification Status: {latestReport.reproducibility.verificationStatus} ·
                  Auto-Command Execution Disabled:{' '}
                  {String(latestReport.reproducibility.autoCommandExecutionDisabled)}
                </p>
                {latestReport.reproducibility.actualObservations.length > 0 ? (
                  <p className="mt-1 text-slate-400">
                    Observed: {latestReport.reproducibility.actualObservations.join(' · ')}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
