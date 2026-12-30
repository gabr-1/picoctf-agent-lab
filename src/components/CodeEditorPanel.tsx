import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Code2,
  Compass,
  Download,
  FileCode2,
  Save,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type { BuilderDiagnosticItem } from '@shared/types';

export interface OpenEditorTab {
  path: string;
  content: string;
  savedContent: string;
  saving?: boolean;
  readOnly?: boolean;
}

interface CodeEditorPanelProps {
  tabs: OpenEditorTab[];
  activePath: string | null;
  diagnostics: BuilderDiagnosticItem[];
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
  onDownloadFile?: (path: string) => void;
}

export function detectLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'TSX';
  if (lower.endsWith('.ts')) return 'TypeScript';
  if (lower.endsWith('.jsx')) return 'JSX';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'JavaScript';
  if (lower.endsWith('.json')) return 'JSON';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML';
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return 'CSS';
  if (lower.endsWith('.py')) return 'Python';
  if (lower.endsWith('.md')) return 'Markdown';
  if (lower.endsWith('.sh')) return 'Shell';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'YAML';
  if (lower.endsWith('.sql')) return 'SQL';
  return 'Plain Text';
}

const JS_KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function', 'return',
  'async', 'await', 'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'interface', 'type',
  'true', 'false', 'null', 'undefined', 'void', 'typeof', 'in', 'of',
]);

const PY_KEYWORDS = new Set([
  'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for',
  'while', 'try', 'except', 'finally', 'with', 'lambda', 'True', 'False', 'None',
  'and', 'or', 'not', 'in', 'pass', 'raise', 'async', 'await',
]);

type TokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'tag';

const TOKEN_CLASS: Record<TokenKind, string> = {
  plain: 'text-slate-200',
  comment: 'text-slate-500 italic',
  string: 'text-emerald-300',
  keyword: 'text-cyan-300',
  number: 'text-amber-300',
  tag: 'text-sky-300',
};

function tokenizeLine(line: string, lang: string): Array<{ kind: TokenKind; text: string }> {
  const out: Array<{ kind: TokenKind; text: string }> = [];
  if (!line) return out;

  if (lang === 'Python' || lang === 'Shell' || lang === 'YAML') {
    const hashIdx = line.indexOf('#');
    if (hashIdx >= 0) {
      if (hashIdx > 0) out.push(...tokenizeLine(line.slice(0, hashIdx), 'Plain Text'));
      out.push({ kind: 'comment', text: line.slice(hashIdx) });
      return out;
    }
  } else if (lang === 'JavaScript' || lang === 'TypeScript' || lang === 'JSX' || lang === 'TSX' || lang === 'CSS') {
    const slashIdx = line.indexOf('//');
    if (slashIdx >= 0 && !line.slice(0, slashIdx).includes('://')) {
      const before = line.slice(0, slashIdx);
      out.push(...tokenizeCodeSegment(before, lang));
      out.push({ kind: 'comment', text: line.slice(slashIdx) });
      return out;
    }
  }

  return tokenizeCodeSegment(line, lang);
}

function tokenizeCodeSegment(text: string, lang: string): Array<{ kind: TokenKind; text: string }> {
  const out: Array<{ kind: TokenKind; text: string }> = [];
  const regex =
    lang === 'HTML'
      ? /(<\/?[a-zA-Z0-9-]+|\/?>|"[^"]*"|'[^']*'|<!--.*?-->)/g
      : /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[a-zA-Z_][a-zA-Z0-9_]*\b)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const kw = lang === 'Python' ? PY_KEYWORDS : JS_KEYWORDS;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push({ kind: 'plain', text: text.slice(lastIndex, match.index) });
    }
    const tok = match[0];
    if (lang === 'HTML') {
      if (tok.startsWith('<!--')) out.push({ kind: 'comment', text: tok });
      else if (tok.startsWith('"') || tok.startsWith("'")) out.push({ kind: 'string', text: tok });
      else out.push({ kind: 'tag', text: tok });
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      out.push({ kind: 'string', text: tok });
    } else if (/^\d/.test(tok)) {
      out.push({ kind: 'number', text: tok });
    } else if (lang !== 'JSON' && kw.has(tok)) {
      out.push({ kind: 'keyword', text: tok });
    } else {
      out.push({ kind: 'plain', text: tok });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    out.push({ kind: 'plain', text: text.slice(lastIndex) });
  }
  return out;
}

function formatCodeContent(content: string, lang: string): string {
  if (lang === 'JSON') {
    try {
      return `${JSON.stringify(JSON.parse(content), null, 2)}\n`;
    } catch {
      return content;
    }
  }
  return content
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n');
}

function extractSymbols(content: string, lang: string): Array<{ label: string; line: number }> {
  const symbols: Array<{ label: string; line: number }> = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length && symbols.length < 40; i += 1) {
    const l = lines[i];
    if (lang === 'Markdown') {
      const m = l.match(/^(#{1,3})\s+(.+)/);
      if (m) symbols.push({ label: m[2].trim().slice(0, 48), line: i + 1 });
    } else if (lang === 'Python') {
      const m = l.match(/^(?:async\s+)?(?:def|class)\s+([a-zA-Z0-9_]+)/);
      if (m) symbols.push({ label: m[1], line: i + 1 });
    } else {
      const m =
        l.match(/(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z0-9_]+)/) ||
        l.match(/(?:export\s+)?class\s+([a-zA-Z0-9_]+)/) ||
        l.match(/export\s+const\s+([a-zA-Z0-9_]+)\s*=/);
      if (m) symbols.push({ label: m[1], line: i + 1 });
    }
  }
  return symbols;
}

export const CodeEditorPanel: React.FC<CodeEditorPanelProps> = ({
  tabs,
  activePath,
  diagnostics,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveFile,
  onDownloadFile,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightRef = useRef<HTMLPreElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [replaceQuery, setReplaceQuery] = useState('');
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [goLine, setGoLine] = useState('');
  const [cursorLine, setCursorLine] = useState(1);
  const [cursorCol, setCursorCol] = useState(1);

  const activeTab = useMemo(
    () => tabs.find((t) => t.path === activePath) ?? null,
    [tabs, activePath]
  );

  const lang = activeTab ? detectLanguage(activeTab.path) : 'Plain Text';
  const lines = useMemo(
    () => (activeTab ? activeTab.content.split(/\r?\n/) : []),
    [activeTab]
  );

  const fileDiagnostics = useMemo(
    () => diagnostics.filter((d) => d.path === activePath),
    [diagnostics, activePath]
  );

  const diagnosticByLine = useMemo(() => {
    const map = new Map<number, BuilderDiagnosticItem>();
    for (const d of fileDiagnostics) {
      map.set(d.line, d);
    }
    return map;
  }, [fileDiagnostics]);

  const symbols = useMemo(
    () => (activeTab ? extractSymbols(activeTab.content, lang) : []),
    [activeTab, lang]
  );

  const syncScroll = () => {
    const el = textareaRef.current;
    if (!el) return;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = el.scrollTop;
      highlightRef.current.scrollLeft = el.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = el.scrollTop;
    }
  };

  const updateCursor = () => {
    const el = textareaRef.current;
    if (!el) return;
    const before = el.value.slice(0, el.selectionStart);
    const split = before.split('\n');
    setCursorLine(split.length);
    setCursorCol((split[split.length - 1]?.length ?? 0) + 1);
  };

  const jumpToLine = (lineNum: number) => {
    const el = textareaRef.current;
    if (!el || !activeTab) return;
    const targetLine = Math.max(1, Math.min(lineNum, lines.length));
    let offset = 0;
    for (let i = 0; i < targetLine - 1; i += 1) {
      offset += (lines[i]?.length ?? 0) + 1;
    }
    el.focus();
    el.setSelectionRange(offset, offset + (lines[targetLine - 1]?.length ?? 0));
    el.scrollTop = Math.max(0, (targetLine - 4) * 20);
    syncScroll();
    setCursorLine(targetLine);
    setCursorCol(1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!activeTab) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      onSaveFile(activeTab.path);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      setFindOpen(true);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${activeTab.content.slice(0, start)}  ${activeTab.content.slice(end)}`;
      onChangeContent(activeTab.path, next);
      requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  const handleReplaceAll = () => {
    if (!activeTab || !findQuery) return;
    const next = activeTab.content.split(findQuery).join(replaceQuery);
    if (next !== activeTab.content) {
      onChangeContent(activeTab.path, next);
    }
  };

  const handleFindNext = () => {
    if (!activeTab || !findQuery || !textareaRef.current) return;
    const el = textareaRef.current;
    const from = el.selectionEnd;
    let idx = activeTab.content.toLowerCase().indexOf(findQuery.toLowerCase(), from);
    if (idx < 0) idx = activeTab.content.toLowerCase().indexOf(findQuery.toLowerCase(), 0);
    if (idx >= 0) {
      el.focus();
      el.setSelectionRange(idx, idx + findQuery.length);
      const lineNum = activeTab.content.slice(0, idx).split('\n').length;
      el.scrollTop = Math.max(0, (lineNum - 4) * 20);
      syncScroll();
      updateCursor();
    }
  };

  const handleFormat = () => {
    if (!activeTab) return;
    const formatted = formatCodeContent(activeTab.content, lang);
    if (formatted !== activeTab.content) {
      onChangeContent(activeTab.path, formatted);
    }
  };

  if (tabs.length === 0 || !activeTab) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[#060b16] p-8 text-center">
        <Code2 className="mb-3 h-8 w-8 text-slate-600" />
        <p className="text-sm font-medium text-slate-300">No file open</p>
        <p className="mt-1 max-w-xs text-xs text-slate-500">
          Select a file in the project explorer or create a new file to start editing with syntax highlighting and live diagnostics.
        </p>
      </div>
    );
  }

  const isDirty = !activeTab.readOnly && activeTab.content !== activeTab.savedContent;
  const errCount = fileDiagnostics.filter((d) => d.severity === 'error').length;
  const warnCount = fileDiagnostics.filter((d) => d.severity === 'warning').length;

  return (
    <div className="flex h-full flex-col bg-[#060b16] text-slate-200">
      {/* Multi-file tab bar */}
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#080e1c]">
        <div className="flex min-w-0 flex-1 items-center overflow-x-auto">
          {tabs.map((tab) => {
            const dirty = tab.content !== tab.savedContent;
            const active = tab.path === activeTab.path;
            const name = tab.path.split('/').pop() ?? tab.path;
            return (
              <div
                key={tab.path}
                className={`group flex shrink-0 items-center gap-1.5 border-r border-slate-800/80 px-3 py-2 text-xs transition ${
                  active
                    ? 'bg-[#060b16] text-cyan-200 shadow-[inset_0_2px_0_#22d3ee]'
                    : 'text-slate-400 hover:bg-slate-900/60 hover:text-slate-200'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectTab(tab.path)}
                  className="flex items-center gap-1.5 whitespace-nowrap"
                  title={tab.path}
                >
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 opacity-75" />
                  <span>{name}</span>
                  {dirty && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" title="Unsaved changes" />}
                </button>
                <button
                  type="button"
                  onClick={() => onCloseTab(tab.path)}
                  aria-label={`Close ${name}`}
                  className="rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Editor action controls */}
        <div className="flex shrink-0 items-center gap-1 px-2">
          <button
            type="button"
            onClick={() => setFindOpen((v) => !v)}
            title="Search & Replace (Ctrl+F)"
            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setOutlineOpen((v) => !v)}
            title="Code navigation outline"
            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
          >
            <Compass className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleFormat}
            title="Format document"
            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
          >
            <Sparkles className="h-3.5 w-3.5" />
          </button>
          {onDownloadFile && (
            <button
              type="button"
              onClick={() => onDownloadFile(activeTab.path)}
              title="Download file"
              className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          )}
          {activeTab.readOnly ? (
            <span className="px-2 py-1 text-[11px] text-slate-500">Read-only</span>
          ) : (
            <button
              type="button"
              onClick={() => onSaveFile(activeTab.path)}
              disabled={!isDirty || activeTab.saving}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                isDirty
                  ? 'bg-cyan-500 text-slate-950 hover:bg-cyan-400'
                  : 'border border-slate-800 bg-slate-900/60 text-slate-500'
              }`}
            >
              <Save className="h-3 w-3" />
              {activeTab.saving ? 'Saving' : isDirty ? 'Save' : 'Saved'}
            </button>
          )}
        </div>
      </div>

      {/* Find & Replace Bar */}
      {findOpen && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800/80 bg-[#0b1224] px-3 py-1.5 text-xs">
          <input
            type="text"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleFindNext();
            }}
            placeholder="Find..."
            className="w-40 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100 outline-none focus:border-cyan-500"
          />
          <input
            type="text"
            value={replaceQuery}
            onChange={(e) => setReplaceQuery(e.target.value)}
            placeholder="Replace..."
            className="w-40 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100 outline-none focus:border-cyan-500"
          />
          <button
            type="button"
            onClick={handleFindNext}
            className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200 hover:border-cyan-500/60"
          >
            Find Next
          </button>
          <button
            type="button"
            onClick={handleReplaceAll}
            className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200 hover:border-cyan-500/60"
          >
            Replace All
          </button>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
            className="ml-auto rounded p-1 text-slate-500 hover:text-slate-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Symbol Outline + Go to line */}
      {outlineOpen && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800/80 bg-[#0b1224] px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-slate-500">Line:</span>
            <input
              type="number"
              min={1}
              max={lines.length}
              value={goLine}
              onChange={(e) => setGoLine(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && Number(goLine) > 0) {
                  jumpToLine(Number(goLine));
                }
              }}
              className="w-16 rounded border border-slate-700 bg-slate-950 px-2 py-0.5 tabular-nums text-slate-100 outline-none focus:border-cyan-500"
            />
          </div>
          {symbols.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {symbols.slice(0, 8).map((s) => (
                <button
                  key={`${s.label}-${s.line}`}
                  type="button"
                  onClick={() => jumpToLine(s.line)}
                  className="rounded border border-slate-800 bg-slate-950 px-2 py-0.5 font-mono text-[11px] text-cyan-300 hover:border-cyan-500/60"
                >
                  {s.label}
                  <span className="ml-1 text-slate-500">:{s.line}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Editor Canvas: Gutter + Synchronized Syntax Overlay + Textarea */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden font-mono text-[12.5px] leading-[20px]">
        {/* Line number gutter */}
        <div
          ref={gutterRef}
          className="w-12 shrink-0 select-none overflow-hidden border-r border-slate-800/70 bg-[#080e1c] py-3 pr-2 text-right tabular-nums text-slate-600"
        >
          {lines.map((_, idx) => {
            const lineNum = idx + 1;
            const diag = diagnosticByLine.get(lineNum);
            return (
              <div
                key={lineNum}
                title={diag ? `${diag.severity.toUpperCase()}: ${diag.message}` : undefined}
                className={`flex h-[20px] items-center justify-end gap-1 ${
                  diag?.severity === 'error'
                    ? 'text-rose-400 font-semibold'
                    : diag?.severity === 'warning'
                      ? 'text-amber-400'
                      : ''
                }`}
              >
                {diag?.severity === 'error' && <AlertCircle className="h-2.5 w-2.5 shrink-0" />}
                {diag?.severity === 'warning' && <AlertTriangle className="h-2.5 w-2.5 shrink-0" />}
                <span>{lineNum}</span>
              </div>
            );
          })}
        </div>

        {/* Highlighted code layer + transparent native editing layer */}
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <pre
            ref={highlightRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre p-3 font-mono text-[12.5px] leading-[20px]"
          >
            {lines.map((line, idx) => (
              <div key={idx} className="min-h-[20px]">
                {line.length === 0
                  ? '\u200b'
                  : tokenizeLine(line, lang).map((tok, tIdx) => (
                      <span key={tIdx} className={TOKEN_CLASS[tok.kind]}>
                        {tok.text}
                      </span>
                    ))}
              </div>
            ))}
          </pre>

          <textarea
            ref={textareaRef}
            value={activeTab.content}
            readOnly={activeTab.readOnly}
            onChange={(e) => {
              if (!activeTab.readOnly) onChangeContent(activeTab.path, e.target.value);
            }}
            onKeyDown={(e) => {
              if (activeTab.readOnly && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                return;
              }
              handleKeyDown(e);
            }}
            onScroll={syncScroll}
            onClick={updateCursor}
            onKeyUp={updateCursor}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            className="absolute inset-0 h-full w-full resize-none overflow-auto whitespace-pre bg-transparent p-3 font-mono text-[12.5px] leading-[20px] text-transparent caret-cyan-300 outline-none selection:bg-cyan-500/25"
          />
        </div>
      </div>

      {/* Inline diagnostics bar for current file */}
      {fileDiagnostics.length > 0 && (
        <div className="border-t border-rose-500/25 bg-rose-950/20 px-3 py-1.5 text-[11px] text-rose-200">
          {fileDiagnostics.slice(0, 2).map((d, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => jumpToLine(d.line)}
              className="mr-4 inline-flex items-center gap-1 hover:underline"
            >
              <AlertCircle className="h-3 w-3 shrink-0" />
              <span>
                L{d.line}: {d.message}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Status Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 bg-[#080e1c] px-3 py-1 text-[11px] text-slate-400">
        <div className="flex items-center gap-2 font-mono">
          <span className="text-slate-300">{activeTab.path}</span>
          <span>·</span>
          <span>{lang}</span>
          <span>·</span>
          <span className="tabular-nums">
            Ln {cursorLine}, Col {cursorCol}
          </span>
        </div>
        <div className="flex items-center gap-3 tabular-nums">
          <span className={errCount > 0 ? 'text-rose-400' : 'text-slate-500'}>
            {errCount} error{errCount === 1 ? '' : 's'}
          </span>
          <span className={warnCount > 0 ? 'text-amber-400' : 'text-slate-500'}>
            {warnCount} warn
          </span>
          <span className={activeTab.readOnly ? 'text-slate-400' : isDirty ? 'text-amber-300' : 'text-emerald-400'}>
            {activeTab.readOnly ? 'Read-only' : isDirty ? 'Unsaved' : 'Saved'}
          </span>
        </div>
      </div>
    </div>
  );
};
