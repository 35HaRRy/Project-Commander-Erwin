/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo } from 'react';
import {
  ShieldCheck,
  FileText,
  GitPullRequest,
  CheckCircle2,
  XCircle,
  Clock,
  AlertTriangle,
  ArrowLeft,
  Filter,
  RefreshCw,
  Server,
  Layers,
  Check,
  X,
  ExternalLink,
  ChevronRight,
  Info,
  Smartphone,
  Monitor,
  AlertCircle,
  Sun,
  Moon,
  Palette,
  Terminal,
  Activity,
  Cpu,
  Zap,
  Sliders
} from 'lucide-react';

interface TimelineEvent {
  stepNumber: number;
  step: string;
  outcome: string;
  occurredAt: string;
  detail: string;
}

interface StaleDecision {
  actor: string;
  action: 'approve' | 'reject';
  reason: string;
  decidedAt: string;
}

interface TaskItem {
  id: string;
  kind: 'pr' | 'plan';
  jiraKey: string;
  run: number;
  projectKey: 'ALPHA' | 'BETA';
  gate: 'pr-approval' | 'plan-approval';
  decisionRound: number;
  reason: string;
  requestedAt: string;
  waitingMs: number;
  elapsed: string;
  title: string;
  status: string;
  generatedAt: string;
  planSha256: string;
  plannerAgent: string;
  plannerMode: string;
  specification: string;
  acceptanceCriteria: string[];
  intendedFiles: string[];
  timeline: TimelineEvent[];
  pullRequest?: {
    number: number;
    url: string;
    title: string;
    branch: string;
    headSha: string;
  };
  ci?: {
    status: string;
    detail: string;
    verifiedHeadSha: string;
  };
  independentReview?: {
    status: string;
    detail: string;
    reviewedHeadSha: string;
    reviewerProvider: string;
  };
  stale?: StaleDecision;
}

const INITIAL_TASKS: TaskItem[] = [
  {
    id: 'BETA-42-2',
    kind: 'pr',
    jiraKey: 'BETA-42',
    run: 2,
    projectKey: 'BETA',
    gate: 'pr-approval',
    decisionRound: 1,
    reason: 'Reviewed PR #73 (Reviewed implementation) at 0123456 passed CI and independent review. Approve merge readiness or reject it with a reason.',
    requestedAt: '2026-12-16T09:00:00.000Z',
    waitingMs: 10800000,
    elapsed: '3h',
    title: 'Reviewed implementation',
    status: 'Awaiting Human',
    generatedAt: '2026-12-16T12:00:00.000Z',
    planSha256: 'a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5',
    plannerAgent: 'claude-code',
    plannerMode: 'simulated',
    specification: '# Specification\n\nImplement the reviewed slice with a small, testable diff for BETA-42 payment gateway retry fix.',
    acceptanceCriteria: [
      'CI passes',
      'Independent review approves',
      'The supervisor can inspect evidence'
    ],
    intendedFiles: ['src/feature.ts', 'test/feature.test.mjs'],
    timeline: [
      { stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-16T08:00:00.000Z', detail: 'Task intake completed' },
      { stepNumber: 2, step: 'triage', outcome: 'succeeded', occurredAt: '2026-12-16T08:01:00.000Z', detail: 'Stage 1 triage completed' },
      { stepNumber: 8, step: 'human-approval', outcome: 'started', occurredAt: '2026-12-16T09:00:00.000Z', detail: 'Real execution started' }
    ],
    pullRequest: {
      number: 73,
      url: 'https://github.example.test/acme/project/pull/73',
      title: 'Reviewed implementation',
      branch: 'pc-erwin/beta-42/run-2',
      headSha: '0123456789abcdef0123456789abcdef01234567'
    },
    ci: {
      status: 'verified',
      detail: 'All required checks passed at the reviewed head.',
      verifiedHeadSha: '0123456789abcdef0123456789abcdef01234567'
    },
    independentReview: {
      status: 'approved',
      detail: 'Approved without blocking findings.',
      reviewedHeadSha: '0123456789abcdef0123456789abcdef01234567',
      reviewerProvider: 'codex'
    }
  },
  {
    id: 'ALPHA-101-1',
    kind: 'plan',
    jiraKey: 'ALPHA-101',
    run: 1,
    projectKey: 'ALPHA',
    gate: 'plan-approval',
    decisionRound: 1,
    reason: 'Risk-labelled Task plan a5a5a5a5a5a5 is ready. Approval is required before implementation.',
    requestedAt: '2026-12-16T10:30:00.000Z',
    waitingMs: 5400000,
    elapsed: '1h 30m',
    title: 'Task plan a5a5a5a5a5a5',
    status: 'Awaiting Human',
    generatedAt: '2026-12-16T12:00:00.000Z',
    planSha256: 'a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5',
    plannerAgent: 'claude-code',
    plannerMode: 'simulated',
    specification: '# Specification\n\nImplement ALPHA-101 database indexing and migration safety guards.',
    acceptanceCriteria: [
      'Risk assessment completed',
      'Plan approved by supervisor'
    ],
    intendedFiles: ['migrations/001_index.sql', 'src/db.ts'],
    timeline: [
      { stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-16T09:30:00.000Z', detail: 'Task intake completed' },
      { stepNumber: 2, step: 'planning', outcome: 'succeeded', occurredAt: '2026-12-16T10:20:00.000Z', detail: 'Risk-labelled plan generated' },
      { stepNumber: 3, step: 'human-approval', outcome: 'started', occurredAt: '2026-12-16T10:30:00.000Z', detail: 'Plan approval gate awaiting human' }
    ]
  }
];

const STALE_BETA_TASK: TaskItem = {
  ...INITIAL_TASKS[0],
  stale: {
    actor: 'U123456',
    action: 'reject',
    reason: 'Already rejected in Slack',
    decidedAt: '2026-12-16T11:00:00.000Z'
  }
};

type ColorPalette = 'sky' | 'emerald' | 'violet' | 'amber';
type ThemeMode = 'dark' | 'light';
type DesignVersion = 'classic' | 'modern';

export default function App() {
  const [tasks, setTasks] = useState<TaskItem[]>(INITIAL_TASKS);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<'ALL' | 'ALPHA' | 'BETA'>('ALL');
  
  const [simulatedState, setSimulatedState] = useState<'normal' | 'loading' | 'empty' | 'failure' | 'stale'>('normal');

  const [actor, setActor] = useState('supervisor@example.test');
  const [actionType, setActionType] = useState<'approve' | 'reject'>('approve');
  const [rejectReason, setRejectReason] = useState('');
  const [validationError, setValidationError] = useState('');
  const [outcomeMessage, setOutcomeMessage] = useState<string | null>(null);

  const [viewportMode, setViewportMode] = useState<'responsive' | 'desktop' | 'mobile'>('responsive');

  // Theme, Palette & Design Version State
  const [themeMode, setThemeMode] = useState<ThemeMode>('dark');
  const [colorPalette, setColorPalette] = useState<ColorPalette>('sky');
  const [designVersion, setDesignVersion] = useState<DesignVersion>('classic');

  // Palette color definitions
  const paletteConfig = {
    sky: {
      primary: 'sky',
      bgActive: 'bg-sky-600 hover:bg-sky-500 text-white',
      borderActive: 'border-sky-500',
      badgeBg: 'bg-sky-950 text-sky-300 border-sky-800',
      lightBadgeBg: 'bg-sky-50 text-sky-700 border-sky-200',
      textActive: 'text-sky-400',
      ringFocus: 'focus:border-sky-500',
      gradient: 'from-sky-500 to-indigo-600'
    },
    emerald: {
      primary: 'emerald',
      bgActive: 'bg-emerald-600 hover:bg-emerald-500 text-white',
      borderActive: 'border-emerald-500',
      badgeBg: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      lightBadgeBg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      textActive: 'text-emerald-400',
      ringFocus: 'focus:border-emerald-500',
      gradient: 'from-emerald-500 to-teal-600'
    },
    violet: {
      primary: 'violet',
      bgActive: 'bg-violet-600 hover:bg-violet-500 text-white',
      borderActive: 'border-violet-500',
      badgeBg: 'bg-violet-950 text-violet-300 border-violet-800',
      lightBadgeBg: 'bg-violet-50 text-violet-700 border-violet-200',
      textActive: 'text-violet-400',
      ringFocus: 'focus:border-violet-500',
      gradient: 'from-violet-500 to-purple-600'
    },
    amber: {
      primary: 'amber',
      bgActive: 'bg-amber-600 hover:bg-amber-500 text-white',
      borderActive: 'border-amber-500',
      badgeBg: 'bg-amber-950 text-amber-300 border-amber-800',
      lightBadgeBg: 'bg-amber-50 text-amber-700 border-amber-200',
      textActive: 'text-amber-500',
      ringFocus: 'focus:border-amber-500',
      gradient: 'from-amber-500 to-orange-600'
    }
  }[colorPalette];

  const filteredTasks = useMemo(() => {
    let list = tasks;
    if (projectFilter !== 'ALL') {
      list = list.filter(t => t.projectKey === projectFilter);
    }
    return [...list].sort((a, b) => b.waitingMs - a.waitingMs);
  }, [tasks, projectFilter]);

  const selectedTask = tasks.find(t => t.id === selectedTaskId);
  const activeModernTask = selectedTask || filteredTasks[0] || tasks[0];

  const handleSelectTask = (task: TaskItem) => {
    setSelectedTaskId(task.id);
    setActionType('approve');
    setRejectReason('');
    setValidationError('');
    setOutcomeMessage(null);
  };

  const handleBackToQueue = () => {
    setSelectedTaskId(null);
    setOutcomeMessage(null);
    setValidationError('');
  };

  const handleDecisionSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const target = designVersion === 'classic' ? selectedTask : (designVersion === 'modern' ? activeModernTask : selectedTask);
    if (!target) return;

    if (target.stale) {
      setValidationError('This decision is stale. The current answer was already recorded.');
      return;
    }

    if (actionType === 'reject' && !rejectReason.trim()) {
      setValidationError('A rejection reason is required.');
      return;
    }

    setValidationError('');
    setOutcomeMessage(`Decision recorded by ${actor || 'supervisor@example.test'}.`);

    setTimeout(() => {
      setTasks(prev => prev.filter(t => t.id !== target.id));
    }, 1200);
  };

  const handleResetScenario = () => {
    setTasks(INITIAL_TASKS);
    setSelectedTaskId(null);
    setSimulatedState('normal');
    setOutcomeMessage(null);
    setValidationError('');
  };

  const handleLoadStaleScenario = () => {
    setTasks([STALE_BETA_TASK, INITIAL_TASKS[1]]);
    setSelectedTaskId('BETA-42-2');
    setSimulatedState('stale');
    setOutcomeMessage(null);
    setValidationError('');
  };

  // Theme styles derived
  const isDark = themeMode === 'dark';
  const outerBg = isDark ? 'bg-slate-950 text-slate-100' : 'bg-slate-100 text-slate-900';
  const toolbarBg = isDark ? 'bg-slate-900 border-slate-800 text-slate-300' : 'bg-white border-slate-200 text-slate-700';
  const shellBg = isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-xl';
  const cardBg = isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm';
  const innerCardBg = isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200';
  const subText = isDark ? 'text-slate-400' : 'text-slate-500';
  const inputBg = isDark ? 'bg-slate-950 border-slate-800 text-slate-200' : 'bg-white border-slate-300 text-slate-800';

  return (
    <div className={`min-h-screen ${outerBg} flex flex-col font-sans antialiased selection:bg-sky-500 selection:text-white overflow-x-hidden transition-colors duration-200`}>
      {/* Top Demo Toolbar for Evaluators */}
      <header className={`${toolbarBg} border-b px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 shadow-sm z-50`}>
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`font-semibold px-2 py-0.5 rounded border flex items-center gap-1 shrink-0 ${isDark ? 'bg-slate-800 text-slate-200 border-slate-700' : 'bg-slate-100 text-slate-800 border-slate-300'}`}>
            <Server className="w-3 h-3" /> PC Erwin
          </span>
          <span className={`${subText} text-[11px] hidden sm:inline truncate`}>| 2026-12-16T12:00:00Z</span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Design Version Switcher */}
          <div className="flex items-center bg-slate-800 rounded p-0.5 border border-slate-700 overflow-x-auto">
            <button
              onClick={() => setDesignVersion('classic')}
              className={`px-2.5 py-1 rounded text-[11px] font-medium transition whitespace-nowrap ${designVersion === 'classic' ? 'bg-sky-600 text-white' : 'text-slate-300'}`}
            >
              1. Classic Dashboard
            </button>
            <button
              onClick={() => setDesignVersion('modern')}
              className={`px-2.5 py-1 rounded text-[11px] font-medium transition flex items-center gap-1 whitespace-nowrap ${designVersion === 'modern' ? 'bg-indigo-600 text-white' : 'text-slate-300'}`}
            >
              <Zap className="w-3 h-3" /> 2. Command Center
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              onClick={() => setThemeMode(isDark ? 'light' : 'dark')}
              title="Toggle Dark / Light Mode"
              className={`p-1.5 rounded border text-xs flex items-center gap-1 transition ${
                isDark ? 'bg-slate-800 border-slate-700 text-amber-300 hover:bg-slate-700' : 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>

            {/* Palette Picker */}
            <div className="flex items-center bg-slate-800 rounded p-0.5 border border-slate-700">
              {(['sky', 'emerald', 'violet', 'amber'] as const).map(p => (
                <button
                  key={p}
                  onClick={() => setColorPalette(p)}
                  title={`Color Palette: ${p}`}
                  className={`w-4 h-4 rounded-full m-0.5 transition transform hover:scale-110 ${
                    p === 'sky' ? 'bg-sky-500' : p === 'emerald' ? 'bg-emerald-500' : p === 'violet' ? 'bg-violet-500' : 'bg-amber-500'
                  } ${colorPalette === p ? 'ring-2 ring-white scale-110' : 'opacity-70'}`}
                />
              ))}
            </div>
          </div>

          <div className="flex items-center bg-slate-800 rounded p-0.5 border border-slate-700">
            <button
              onClick={() => { setSimulatedState('normal'); setTasks(INITIAL_TASKS); }}
              className={`px-2 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${simulatedState === 'normal' ? 'bg-sky-600 text-white' : 'text-slate-300'}`}
            >
              Normal
            </button>
            <button
              onClick={() => { setSimulatedState('loading'); }}
              className={`px-2 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${simulatedState === 'loading' ? 'bg-sky-600 text-white' : 'text-slate-300'}`}
            >
              Loading
            </button>
            <button
              onClick={() => { setSimulatedState('empty'); }}
              className={`px-2 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${simulatedState === 'empty' ? 'bg-sky-600 text-white' : 'text-slate-300'}`}
            >
              Empty
            </button>
            <button
              onClick={() => { setSimulatedState('failure'); }}
              className={`px-2 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${simulatedState === 'failure' ? 'bg-sky-600 text-white' : 'text-slate-300'}`}
            >
              Error
            </button>
            <button
              onClick={handleLoadStaleScenario}
              className={`px-2 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${simulatedState === 'stale' ? 'bg-amber-600 text-white' : 'text-slate-300'}`}
            >
              Stale
            </button>
          </div>

          <button
            onClick={handleResetScenario}
            title="Reset"
            className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700 text-xs transition"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
      </header>

      {/* Viewport Wrapper */}
      <div className={`flex-1 flex flex-col items-center justify-start transition-all duration-300 w-full ${
        viewportMode === 'desktop' ? 'p-6 bg-slate-950 items-center' :
        viewportMode === 'mobile' ? 'py-4 px-2 sm:px-0 bg-slate-950 items-center' :
        'p-0'
      }`}>
        <div className={`w-full flex-1 flex flex-col ${shellBg} shadow-2xl transition-all overflow-x-hidden ${
          viewportMode === 'desktop' ? 'max-w-[1440px] min-h-[1000px] rounded-xl border' :
          viewportMode === 'mobile' ? 'max-w-[390px] min-h-[844px] rounded-2xl border-4 border-slate-800' :
          'max-w-none rounded-none border-0'
        }`}>

          {/* ========================================================= */}
          {/* DESIGN 2: COMMAND CENTER (MODERN)                         */}
          {/* ========================================================= */}
          {designVersion === 'modern' ? (
            <div className="flex-1 flex flex-col min-h-0">
              <div className={`${toolbarBg} border-b px-4 py-3 flex items-center justify-between`}>
                <div className="flex items-center gap-3">
                  <div className={`w-9 h-9 rounded-xl bg-gradient-to-br ${paletteConfig.gradient} flex items-center justify-center text-white font-bold text-sm shadow-lg`}>
                    <Cpu className="w-5 h-5 animate-pulse" />
                  </div>
                  <div>
                    <h2 className="font-extrabold text-sm sm:text-base tracking-wide flex items-center gap-2">
                      PC ERWIN // COMMAND CENTER
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800">
                        NEURAL GRID v2.4
                      </span>
                    </h2>
                    <p className={`text-[11px] ${subText}`}>Autonomous Agent Supervision & Gate Dispatch</p>
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <div className="hidden md:flex items-center gap-2 text-xs bg-slate-950/50 px-3 py-1 rounded-lg border border-slate-800">
                    <Activity className="w-3.5 h-3.5 text-emerald-400 animate-pulse" />
                    <span>Pipeline Status: <strong className="text-emerald-400">ONLINE</strong></span>
                  </div>
                  <div className={`text-xs font-semibold px-3 py-1 rounded-lg border ${isDark ? 'bg-slate-800 border-slate-700' : 'bg-slate-100 border-slate-300'}`}>
                    {filteredTasks.length} Queued Gates
                  </div>
                </div>
              </div>

              <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
                <div className={`w-full lg:w-96 border-r ${isDark ? 'border-slate-800 bg-slate-950/70' : 'border-slate-200 bg-white'} p-4 flex flex-col gap-3 overflow-y-auto shrink-0`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                      <Terminal className="w-3.5 h-3.5" /> Decision Queue
                    </span>
                    <div className="flex items-center gap-1 text-[11px]">
                      {(['ALL', 'ALPHA', 'BETA'] as const).map(proj => (
                        <button
                          key={proj}
                          onClick={() => setProjectFilter(proj)}
                          className={`px-2 py-0.5 rounded text-[10px] font-semibold transition ${
                            projectFilter === proj ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {proj}
                        </button>
                      ))}
                    </div>
                  </div>

                  {simulatedState === 'loading' ? (
                    <div className="py-20 text-center text-xs text-slate-400">Loading neural telemetry...</div>
                  ) : simulatedState === 'failure' ? (
                    <div className="py-20 text-center text-xs text-rose-400">API Connection Unavailable.</div>
                  ) : filteredTasks.length === 0 ? (
                    <div className="py-20 text-center text-xs text-slate-400">No pending decision gates.</div>
                  ) : (
                    <div className="space-y-2.5">
                      {filteredTasks.map((task, idx) => {
                        const isSelected = activeModernTask?.id === task.id;
                        const isPr = task.kind === 'pr';
                        return (
                          <div
                            key={task.id}
                            onClick={() => handleSelectTask(task)}
                            className={`p-3.5 rounded-xl border cursor-pointer transition-all relative overflow-hidden text-left ${
                              isSelected
                                ? 'bg-indigo-950/60 border-indigo-500 shadow-md ring-1 ring-indigo-500/50'
                                : `${cardBg} hover:border-slate-600`
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 mb-1.5">
                              <div className="flex items-center gap-1.5">
                                <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded font-bold ${isPr ? 'bg-indigo-900 text-indigo-200' : 'bg-amber-900 text-amber-200'}`}>
                                  {task.jiraKey}
                                </span>
                                <span className="text-[10px] text-slate-400">{task.projectKey}</span>
                              </div>
                              <span className="text-[10px] font-mono text-amber-400 flex items-center gap-1">
                                <Clock className="w-3 h-3" /> {task.elapsed}
                              </span>
                            </div>
                            <h4 className="text-xs font-semibold truncate text-slate-100">{task.title}</h4>
                            <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">{task.reason}</p>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className={`flex-1 flex flex-col p-4 lg:p-6 overflow-y-auto ${isDark ? 'bg-slate-950' : 'bg-slate-100'}`}>
                  {activeModernTask ? (
                    <div className="space-y-5 max-w-4xl mx-auto w-full">
                      <div className={`${cardBg} rounded-2xl p-5 border shadow-sm flex flex-col md:flex-row items-start md:items-center justify-between gap-4`}>
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-mono text-xs font-bold px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800">
                              {activeModernTask.jiraKey}
                            </span>
                            <span className="text-xs font-mono text-slate-400">Run #{activeModernTask.run}</span>
                            <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 text-xs font-semibold">
                              {activeModernTask.status}
                            </span>
                          </div>
                          <h3 className="text-lg font-bold text-slate-100">{activeModernTask.title}</h3>
                        </div>

                        <div className="flex items-center gap-3 bg-slate-950 px-4 py-2.5 rounded-xl border border-slate-800">
                          <div>
                            <div className="text-[10px] uppercase text-slate-400 font-mono">Waiting Duration</div>
                            <div className="text-sm font-bold text-amber-400">{activeModernTask.elapsed}</div>
                          </div>
                          <div className="h-6 w-px bg-slate-800"></div>
                          <div>
                            <div className="text-[10px] uppercase text-slate-400 font-mono">Requested At</div>
                            <div className="text-xs font-semibold text-slate-200">
                              {new Date(activeModernTask.requestedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </div>
                          </div>
                        </div>
                      </div>

                      {activeModernTask.stale && (
                        <div className="bg-amber-950/80 border border-amber-700/80 rounded-xl p-4 flex items-center gap-3">
                          <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
                          <div className="text-xs text-amber-200">
                            <strong>Stale Decision:</strong> Already recorded by {activeModernTask.stale.actor} ({activeModernTask.stale.action}).
                          </div>
                        </div>
                      )}

                      <div className={`${cardBg} rounded-2xl p-5 border shadow-sm space-y-4`}>
                        <h4 className="text-sm font-semibold flex items-center gap-2">
                          <ShieldCheck className="w-4 h-4 text-indigo-400" /> Neural Gate Decision Console ({activeModernTask.gate})
                        </h4>

                        {outcomeMessage ? (
                          <div className="bg-emerald-950/90 border border-emerald-800 rounded-xl p-4 text-emerald-300 text-xs font-medium flex items-center gap-2">
                            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                            <div>
                              <p>{outcomeMessage}</p>
                              <p className="text-[10px] text-emerald-400/80 mt-0.5">Queue synchronized successfully.</p>
                            </div>
                          </div>
                        ) : (
                          <form onSubmit={handleDecisionSubmit} className="space-y-4">
                            {validationError && (
                              <div className="bg-rose-950/90 border border-rose-800 text-rose-300 p-3 rounded-xl text-xs flex items-center gap-2">
                                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                                <span>{validationError}</span>
                              </div>
                            )}

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                              <div>
                                <label className="block text-[11px] font-mono text-slate-400 mb-1">SUPERVISOR ACTOR ID</label>
                                <input
                                  type="text"
                                  value={actor}
                                  onChange={(e) => setActor(e.target.value)}
                                  disabled={Boolean(activeModernTask.stale)}
                                  className={`w-full border rounded-xl px-3 py-2 text-xs font-mono focus:outline-none ${inputBg}`}
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] font-mono text-slate-400 mb-1">ACTION DISPATCH</label>
                                <div className="grid grid-cols-2 gap-2">
                                  <button
                                    type="button"
                                    onClick={() => { setActionType('approve'); setValidationError(''); }}
                                    disabled={Boolean(activeModernTask.stale)}
                                    className={`py-2 rounded-xl text-xs font-semibold border flex items-center justify-center gap-1.5 transition ${
                                      actionType === 'approve' ? 'bg-emerald-950 text-emerald-300 border-emerald-600' : 'bg-slate-950 text-slate-400 border-slate-800'
                                    }`}
                                  >
                                    <Check className="w-3.5 h-3.5 text-emerald-400" /> Approve
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => { setActionType('reject'); setValidationError(''); }}
                                    disabled={Boolean(activeModernTask.stale)}
                                    className={`py-2 rounded-xl text-xs font-semibold border flex items-center justify-center gap-1.5 transition ${
                                      actionType === 'reject' ? 'bg-rose-950 text-rose-300 border-rose-600' : 'bg-slate-950 text-slate-400 border-slate-800'
                                    }`}
                                  >
                                    <X className="w-3.5 h-3.5 text-rose-400" /> Reject
                                  </button>
                                </div>
                              </div>
                            </div>

                            {actionType === 'reject' && (
                              <div>
                                <label className="block text-[11px] font-mono text-slate-400 mb-1">REJECTION REASON REQUIRED * (max 500)</label>
                                <textarea
                                  value={rejectReason}
                                  onChange={(e) => setRejectReason(e.target.value)}
                                  maxLength={500}
                                  rows={3}
                                  disabled={Boolean(activeModernTask.stale)}
                                  placeholder="Specify migration scope adjustments or test failures..."
                                  className={`w-full border rounded-xl p-3 text-xs focus:outline-none ${inputBg}`}
                                />
                              </div>
                            )}

                            <div className="flex justify-end pt-2">
                              <button
                                type="submit"
                                disabled={Boolean(activeModernTask.stale)}
                                className={`px-6 py-2.5 rounded-xl text-xs font-bold text-white shadow-lg transition ${
                                  actionType === 'approve' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'
                                }`}
                              >
                                Dispatch {actionType.toUpperCase()} Decision
                              </button>
                            </div>
                          </form>
                        )}
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className={`${cardBg} rounded-2xl p-4 border space-y-3`}>
                          <div className="flex items-center justify-between">
                            <h5 className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                              <FileText className="w-3.5 h-3.5 text-indigo-400" /> Plan Evidence
                            </h5>
                            <span className="font-mono text-[10px] text-slate-400 bg-slate-950 px-2 py-0.5 rounded border border-slate-800">
                              SHA: {activeModernTask.planSha256.substring(0, 10)}...
                            </span>
                          </div>
                          <div className="bg-slate-950 p-3 rounded-xl font-mono text-[11px] text-slate-300 space-y-2">
                            <div>Agent: <span className="text-indigo-300">{activeModernTask.plannerAgent}</span></div>
                            <div>Mode: <span className="text-slate-300">{activeModernTask.plannerMode}</span></div>
                            <div className="bg-slate-900 p-2.5 rounded border border-slate-800 text-slate-300 text-[10px] whitespace-pre-wrap">
                              {activeModernTask.specification}
                            </div>
                            <div>
                              <span className="text-slate-400 block mb-1">Acceptance Criteria:</span>
                              <ul className="list-disc list-inside space-y-0.5 text-[10px] text-slate-300">
                                {activeModernTask.acceptanceCriteria.map((ac, idx) => (
                                  <li key={idx}>{ac}</li>
                                ))}
                              </ul>
                            </div>
                            <div>
                              <span className="text-slate-400 block mb-1">Intended Files:</span>
                              <div className="flex flex-wrap gap-1">
                                {activeModernTask.intendedFiles.map((file, idx) => (
                                  <span key={idx} className="bg-slate-900 px-1.5 py-0.5 rounded text-[10px] text-sky-300 border border-slate-800 font-mono">
                                    {file}
                                  </span>
                                ))}
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className={`${cardBg} rounded-2xl p-4 border space-y-3`}>
                          <h5 className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                            <GitPullRequest className="w-3.5 h-3.5 text-emerald-400" /> PR, CI & Review Evidence
                          </h5>
                          {activeModernTask.pullRequest ? (
                            <div className="bg-slate-950 p-3 rounded-xl text-xs text-slate-300 space-y-2">
                              <div className="flex items-center justify-between">
                                <span className="font-semibold text-slate-200">PR #{activeModernTask.pullRequest.number}: {activeModernTask.pullRequest.title}</span>
                                <a href={activeModernTask.pullRequest.url} target="_blank" rel="noreferrer" className="text-sky-400 hover:underline flex items-center gap-1">
                                  GitHub <ExternalLink className="w-3 h-3" />
                                </a>
                              </div>
                              <div className="text-slate-400 font-mono text-[10px]">Branch: {activeModernTask.pullRequest.branch}</div>
                              <div className="bg-slate-900 p-2.5 rounded border border-slate-800 space-y-1 font-mono text-[10px]">
                                <div className="text-emerald-400 font-bold">✓ CI Status: {activeModernTask.ci?.detail}</div>
                                <div className="text-indigo-300 font-bold">✓ Independent Review ({activeModernTask.independentReview?.reviewerProvider}): {activeModernTask.independentReview?.detail}</div>
                              </div>
                            </div>
                          ) : (
                            <div className="bg-slate-950 p-3 rounded-xl text-xs text-slate-400">
                              Plan approval stage. PR and CI evidence appears when a reviewed PR is waiting for merge.
                            </div>
                          )}
                        </div>
                      </div>

                      <div className={`${cardBg} rounded-2xl p-4 border space-y-3`}>
                        <h5 className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5 text-indigo-400" /> Pipeline Timeline
                        </h5>
                        <div className="space-y-2">
                          {activeModernTask.timeline.map((item, idx) => (
                            <div key={idx} className="flex items-start gap-2.5 bg-slate-950 p-2.5 rounded-xl border border-slate-800 text-xs">
                              <div className="w-5 h-5 rounded-full bg-indigo-950 text-indigo-300 border border-indigo-800 flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">
                                {item.stepNumber}
                              </div>
                              <div className="flex-1 flex items-center justify-between gap-2">
                                <div>
                                  <span className="font-semibold text-slate-200 uppercase tracking-wide text-[11px]">{item.step}</span>
                                  <p className="text-slate-400 text-[10px]">{item.detail}</p>
                                </div>
                                <div className="text-right text-[10px] text-slate-400">
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800 font-medium inline-block">
                                    {item.outcome}
                                  </span>
                                  <div>{new Date(item.occurredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex-1 flex items-center justify-center text-slate-400 text-xs">
                      Select a gate from the queue to inspect neural telemetry.
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            /* ========================================================= */
            /* DESIGN 1: CLASSIC PC ERWIN DASHBOARD                      */
            /* ========================================================= */
            <>
              <nav className={`${toolbarBg} border-b px-3 sm:px-6 py-3 flex items-center justify-between sticky top-0 z-40`}>
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className={`w-8 h-8 rounded-lg bg-gradient-to-br ${paletteConfig.gradient} flex items-center justify-center text-white font-bold text-xs shadow-md shrink-0`}>
                    PE
                  </div>
                  <div className="min-w-0">
                    <h1 className="font-bold text-base leading-tight truncate">PC Erwin</h1>
                    <p className={`text-[11px] ${subText} truncate`}>Supervision dashboard</p>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-xs">
                  <div className={`w-7 h-7 rounded-full border flex items-center justify-center font-semibold text-[11px] ${isDark ? 'bg-slate-800 border-slate-700 text-slate-300' : 'bg-slate-200 border-slate-300 text-slate-700'}`}>
                    SV
                  </div>
                </div>
              </nav>

              <main className={`flex-1 flex flex-col p-3 sm:p-6 lg:p-8 ${isDark ? 'bg-slate-950' : 'bg-slate-50'} overflow-y-auto overflow-x-hidden`}>

                {simulatedState === 'loading' && (
                  <div className="flex-1 flex flex-col items-center justify-center py-20 text-center px-4">
                    <div className={`w-10 h-10 border-4 border-t-transparent rounded-full animate-spin mb-4 ${colorPalette === 'sky' ? 'border-sky-500' : colorPalette === 'emerald' ? 'border-emerald-500' : colorPalette === 'violet' ? 'border-violet-500' : 'border-amber-500'}`}></div>
                    <h2 className="text-base font-semibold">Loading dashboard data</h2>
                    <p className={`text-xs ${subText} mt-1`}>Waiting for the Fastify API response.</p>
                    <button
                      onClick={() => setSimulatedState('normal')}
                      className={`mt-6 px-4 py-2 rounded text-xs font-medium text-white transition ${colorPalette === 'sky' ? 'bg-sky-600 hover:bg-sky-500' : colorPalette === 'emerald' ? 'bg-emerald-600 hover:bg-emerald-500' : colorPalette === 'violet' ? 'bg-violet-600 hover:bg-violet-500' : 'bg-amber-600 hover:bg-amber-500'}`}
                    >
                      Dismiss & Load Normal View
                    </button>
                  </div>
                )}

                {simulatedState === 'failure' && (
                  <div className="flex-1 flex flex-col items-center justify-center py-20 text-center px-4">
                    <div className="w-10 h-10 rounded-full bg-rose-950 border border-rose-800 text-rose-400 flex items-center justify-center mb-4 shrink-0">
                      <AlertTriangle className="w-5 h-5" />
                    </div>
                    <h2 className="text-base font-semibold">Dashboard data unavailable</h2>
                    <p className={`text-xs ${subText} mt-1 max-w-md`}>The Fastify API could not be reached. Retry after the local stack is healthy.</p>
                    <button
                      onClick={() => setSimulatedState('normal')}
                      className={`mt-6 px-4 py-2 rounded text-xs font-medium text-white transition flex items-center gap-2 ${colorPalette === 'sky' ? 'bg-sky-600 hover:bg-sky-500' : colorPalette === 'emerald' ? 'bg-emerald-600 hover:bg-emerald-500' : colorPalette === 'violet' ? 'bg-violet-600 hover:bg-violet-500' : 'bg-amber-600 hover:bg-amber-500'}`}
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Retry Connection
                    </button>
                  </div>
                )}

                {(simulatedState === 'empty' || (filteredTasks.length === 0 && simulatedState === 'normal')) && !selectedTask && (
                  <div className="flex-1 flex flex-col items-center justify-center py-20 text-center px-4">
                    <div className={`w-10 h-10 rounded-full border flex items-center justify-center mb-4 shrink-0 ${isDark ? 'bg-slate-900 border-slate-800 text-slate-400' : 'bg-white border-slate-200 text-slate-500'}`}>
                      <CheckCircle2 className="w-5 h-5" />
                    </div>
                    <h2 className="text-base font-semibold">No decisions waiting</h2>
                    <p className={`text-xs ${subText} mt-1 max-w-md`}>The human queue is empty for the selected project.</p>
                    <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
                      {projectFilter !== 'ALL' && (
                        <button
                          onClick={() => setProjectFilter('ALL')}
                          className={`px-3 py-1.5 rounded text-xs font-medium transition border ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700' : 'bg-white hover:bg-slate-100 text-slate-800 border-slate-300'}`}
                        >
                          Show All Projects
                        </button>
                      )}
                      <button
                        onClick={handleResetScenario}
                        className={`px-3 py-1.5 rounded text-xs font-medium text-white transition ${colorPalette === 'sky' ? 'bg-sky-600 hover:bg-sky-500' : colorPalette === 'emerald' ? 'bg-emerald-600 hover:bg-emerald-500' : colorPalette === 'violet' ? 'bg-violet-600 hover:bg-violet-500' : 'bg-amber-600 hover:bg-amber-500'}`}
                      >
                        Reset Scenario
                      </button>
                    </div>
                  </div>
                )}

                {!selectedTask && simulatedState !== 'loading' && simulatedState !== 'failure' && (simulatedState !== 'empty' || filteredTasks.length > 0) && (
                  <div className="space-y-4 max-w-full">
                    <div className="flex flex-col gap-3">
                      <div>
                        <h2 className="text-lg sm:text-xl font-bold tracking-tight flex flex-wrap items-center gap-2">
                          <span>Decisions waiting</span>
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${isDark ? 'bg-sky-950 text-sky-400 border-sky-800/60' : 'bg-sky-50 text-sky-700 border-sky-200'}`}>
                            {filteredTasks.length} pending
                          </span>
                        </h2>
                        <p className={`text-xs ${subText} mt-0.5`}>
                          Review risk-labelled plans and pull request gate approvals.
                        </p>
                      </div>

                      <div className={`flex items-center gap-1 p-1 rounded-lg border self-stretch sm:self-start overflow-x-auto ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                        <Filter className="w-3.5 h-3.5 text-slate-400 ml-1.5 shrink-0" />
                        <span className={`text-[11px] ${subText} font-medium mr-1 shrink-0`}>Project:</span>
                        {(['ALL', 'ALPHA', 'BETA'] as const).map(proj => (
                          <button
                            key={proj}
                            onClick={() => setProjectFilter(proj)}
                            className={`px-2.5 py-1 rounded text-[11px] font-medium transition shrink-0 ${
                              projectFilter === proj
                                ? `${colorPalette === 'sky' ? 'bg-sky-600' : colorPalette === 'emerald' ? 'bg-emerald-600' : colorPalette === 'violet' ? 'bg-violet-600' : 'bg-amber-600'} text-white shadow`
                                : `${subText} hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800`
                            }`}
                          >
                            {proj === 'ALL' ? 'All' : proj}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 max-w-full">
                      {filteredTasks.map((task, index) => {
                        const isOldest = index === 0;
                        const isPr = task.kind === 'pr';

                        return (
                          <div
                            key={task.id}
                            className={`group rounded-xl border transition-all p-4 sm:p-5 flex flex-col gap-4 relative overflow-hidden max-w-full ${cardBg} ${
                              isOldest ? (colorPalette === 'sky' ? 'border-sky-500/70 shadow-md shadow-sky-950/20' : colorPalette === 'emerald' ? 'border-emerald-500/70 shadow-md shadow-emerald-950/20' : colorPalette === 'violet' ? 'border-violet-500/70' : 'border-amber-500/70') : ''
                            }`}
                          >
                            {isOldest && (
                              <div className={`absolute top-0 right-0 text-white text-[9px] font-bold px-2.5 py-0.5 rounded-bl-lg tracking-wider uppercase flex items-center gap-1 shadow-sm ${colorPalette === 'sky' ? 'bg-sky-600' : colorPalette === 'emerald' ? 'bg-emerald-600' : colorPalette === 'violet' ? 'bg-violet-600' : 'bg-amber-600'}`}>
                                <Clock className="w-2.5 h-2.5" /> Oldest
                              </div>
                            )}

                            <div className="space-y-2.5 min-w-0 max-w-full">
                              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className={`px-2 py-0.5 rounded text-[11px] font-semibold flex items-center gap-1 border ${
                                  isPr
                                    ? (isDark ? 'bg-indigo-950 text-indigo-300 border-indigo-800/80' : 'bg-indigo-50 text-indigo-700 border-indigo-200')
                                    : (isDark ? 'bg-amber-950 text-amber-300 border-amber-800/80' : 'bg-amber-50 text-amber-700 border-amber-200')
                                }`}>
                                  {isPr ? <GitPullRequest className="w-3 h-3" /> : <FileText className="w-3 h-3" />}
                                  {isPr ? 'PR approval' : 'Plan approval'}
                                </span>

                                <span className={`font-mono text-[11px] px-1.5 py-0.5 rounded border font-semibold ${isDark ? 'bg-slate-800 text-slate-300 border-slate-700' : 'bg-slate-100 text-slate-700 border-slate-300'}`}>
                                  {task.projectKey}
                                </span>
                                <span className="font-mono text-[11px] font-bold">
                                  {task.jiraKey}
                                </span>
                                <span className={`text-[11px] ${subText}`}>
                                  #{task.run}
                                </span>

                                <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 text-[11px]">
                                  {task.status}
                                </span>

                                {task.stale && (
                                  <span className="px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-800 text-[10px] flex items-center gap-1">
                                    <AlertTriangle className="w-2.5 h-2.5" /> Stale
                                  </span>
                                )}
                              </div>

                              <div className="min-w-0 max-w-full">
                                <h3 className={`text-sm font-semibold transition truncate ${colorPalette === 'sky' ? 'group-hover:text-sky-500' : colorPalette === 'emerald' ? 'group-hover:text-emerald-500' : colorPalette === 'violet' ? 'group-hover:text-violet-500' : 'group-hover:text-amber-500'}`}>
                                  {task.title}
                                </h3>
                                <p className={`text-xs ${subText} mt-1 leading-relaxed break-words line-clamp-3`}>
                                  {task.reason}
                                </p>
                              </div>

                              <div className={`flex flex-wrap items-center gap-3 text-[11px] ${subText} pt-1`}>
                                <span className="flex items-center gap-1">
                                  <Clock className="w-3 h-3 shrink-0" />
                                  Req: <strong className={isDark ? 'text-slate-300' : 'text-slate-700'}>{new Date(task.requestedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong>
                                </span>
                                <span className="flex items-center gap-1">
                                  Wait: <strong className="text-amber-600 dark:text-amber-400 font-semibold">{task.elapsed}</strong>
                                </span>
                              </div>
                            </div>

                            <div className={`flex items-center justify-end pt-1 border-t ${isDark ? 'border-slate-800/80' : 'border-slate-200'}`}>
                              <button
                                onClick={() => handleSelectTask(task)}
                                className={`w-full sm:w-auto px-4 py-2 rounded-lg text-xs font-medium text-white transition flex items-center justify-center gap-1.5 shadow-sm ${colorPalette === 'sky' ? 'bg-sky-600 hover:bg-sky-500' : colorPalette === 'emerald' ? 'bg-emerald-600 hover:bg-emerald-500' : colorPalette === 'violet' ? 'bg-violet-600 hover:bg-violet-500' : 'bg-amber-600 hover:bg-amber-500'}`}
                              >
                                Inspect evidence <ChevronRight className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selectedTask && simulatedState !== 'loading' && simulatedState !== 'failure' && (
                  <div className="space-y-4 max-w-full overflow-x-hidden">
                    <div>
                      <button
                        onClick={handleBackToQueue}
                        className={`inline-flex items-center gap-1.5 text-xs font-medium border px-3 py-1.5 rounded-lg transition ${isDark ? 'bg-slate-900 border-slate-800 text-sky-400 hover:text-sky-300' : 'bg-white border-slate-200 text-sky-600 hover:text-sky-700'}`}
                      >
                        <ArrowLeft className="w-3.5 h-3.5" /> Return to queue
                      </button>
                    </div>

                    <div className={`${cardBg} rounded-xl p-4 sm:p-5 shadow-sm space-y-3 max-w-full border`}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`font-mono text-[11px] px-2 py-0.5 rounded border font-semibold ${isDark ? 'bg-sky-950 text-sky-300 border-sky-800' : 'bg-sky-50 text-sky-700 border-sky-200'}`}>
                          {selectedTask.projectKey}
                        </span>
                        <span className="font-mono text-sm font-bold">
                          {selectedTask.jiraKey}
                        </span>
                        <span className={`text-[11px] ${subText}`}>Run #{selectedTask.run}</span>
                        <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 text-[11px] font-semibold">
                          {selectedTask.status}
                        </span>
                      </div>
                      <div>
                        <h2 className="text-base sm:text-lg font-bold break-words">{selectedTask.title}</h2>
                        <p className={`text-xs ${subText} mt-0.5`}>
                          Current Step: <strong className={isDark ? 'text-slate-200' : 'text-slate-800'}>Human Approval Gate</strong> (Round {selectedTask.decisionRound})
                        </p>
                      </div>

                      <div className={`grid grid-cols-2 gap-2 p-3 rounded-lg border ${innerCardBg}`}>
                        <div>
                          <div className={`text-[10px] uppercase tracking-wider ${subText} font-medium`}>Elapsed Wait</div>
                          <div className="text-sm font-bold text-amber-600 dark:text-amber-400 flex items-center gap-1 mt-0.5">
                            <Clock className="w-3.5 h-3.5 shrink-0" /> {selectedTask.elapsed}
                          </div>
                        </div>
                        <div>
                          <div className={`text-[10px] uppercase tracking-wider ${subText} font-medium`}>Requested At</div>
                          <div className={`text-xs font-semibold ${isDark ? 'text-slate-200' : 'text-slate-800'} mt-0.5 truncate`}>
                            {new Date(selectedTask.requestedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </div>
                        </div>
                      </div>
                    </div>

                    {selectedTask.stale && (
                      <div className="bg-amber-950/80 border border-amber-700/80 rounded-xl p-3 sm:p-4 flex items-start gap-2.5 max-w-full" role="alert">
                        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <h4 className="text-xs font-semibold text-amber-200 leading-snug">Stale decision recorded by {selectedTask.stale.actor}.</h4>
                          <p className="text-[11px] text-amber-300/90 mt-0.5 break-words">
                            Action: <strong className="uppercase">{selectedTask.stale.action}</strong> — "{selectedTask.stale.reason}"
                          </p>
                        </div>
                      </div>
                    )}

                    <div className={`${cardBg} rounded-xl p-4 sm:p-5 shadow-sm max-w-full border`}>
                      <h3 className="text-sm font-semibold flex items-center gap-1.5 mb-3">
                        <ShieldCheck className={`w-4 h-4 ${colorPalette === 'sky' ? 'text-sky-500' : colorPalette === 'emerald' ? 'text-emerald-500' : colorPalette === 'violet' ? 'text-violet-500' : 'text-amber-500'} shrink-0`} />
                        <span>Decision: <span className={`capitalize ${colorPalette === 'sky' ? 'text-sky-500' : colorPalette === 'emerald' ? 'text-emerald-500' : colorPalette === 'violet' ? 'text-violet-500' : 'text-amber-500'}`}>{selectedTask.gate.replace('-', ' ')}</span></span>
                      </h3>

                      {outcomeMessage ? (
                        <div className="bg-emerald-950/90 border border-emerald-800 rounded-lg p-3 text-emerald-300 text-xs font-medium flex items-center gap-2" role="status">
                          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                          <div className="min-w-0">
                            <p className="break-words">{outcomeMessage}</p>
                            <p className="text-[10px] text-emerald-400/80 mt-0.5">Returning to queue...</p>
                          </div>
                        </div>
                      ) : (
                        <form onSubmit={handleDecisionSubmit} className="space-y-4">
                          {validationError && (
                            <div className="bg-rose-950/90 border border-rose-800 text-rose-300 p-3 rounded-lg text-xs flex items-center gap-2" role="alert">
                              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                              <span className="break-words">{validationError}</span>
                            </div>
                          )}

                          <div className="space-y-3">
                            <div>
                              <label className={`block text-[11px] font-medium ${subText} mb-1`}>
                                Supervisor Actor
                              </label>
                              <input
                                type="text"
                                value={actor}
                                onChange={(e) => setActor(e.target.value)}
                                disabled={Boolean(selectedTask.stale)}
                                className={`w-full border rounded-lg px-3 py-2 text-xs focus:outline-none disabled:opacity-50 ${inputBg}`}
                                placeholder="supervisor@example.test"
                              />
                            </div>

                            <div>
                              <label className={`block text-[11px] font-medium ${subText} mb-1`}>
                                Decision Action
                              </label>
                              <div className="grid grid-cols-2 gap-2">
                                <button
                                  type="button"
                                  onClick={() => { setActionType('approve'); setValidationError(''); }}
                                  disabled={Boolean(selectedTask.stale)}
                                  className={`py-2 px-2 rounded-lg text-xs font-semibold border flex items-center justify-center gap-1.5 transition ${
                                    actionType === 'approve'
                                      ? 'bg-emerald-950 text-emerald-300 border-emerald-600 shadow'
                                      : `${isDark ? 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700' : 'bg-white text-slate-600 border-slate-300 hover:border-slate-400'}`
                                  } disabled:opacity-50`}
                                >
                                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" /> Approve
                                </button>
                                <button
                                  type="button"
                                  onClick={() => { setActionType('reject'); setValidationError(''); }}
                                  disabled={Boolean(selectedTask.stale)}
                                  className={`py-2 px-2 rounded-lg text-xs font-semibold border flex items-center justify-center gap-1.5 transition ${
                                    actionType === 'reject'
                                      ? 'bg-rose-950 text-rose-300 border-rose-600 shadow'
                                      : `${isDark ? 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700' : 'bg-white text-slate-600 border-slate-300 hover:border-slate-400'}`
                                  } disabled:opacity-50`}
                                >
                                  <X className="w-3.5 h-3.5 text-rose-400 shrink-0" /> Reject
                                </button>
                              </div>
                            </div>
                          </div>

                          {actionType === 'reject' && (
                            <div>
                              <label className={`block text-[11px] font-medium ${subText} mb-1`}>
                                Rejection Reason <span className="text-rose-400">*</span> (max 500)
                              </label>
                              <textarea
                                value={rejectReason}
                                onChange={(e) => setRejectReason(e.target.value)}
                                maxLength={500}
                                rows={3}
                                disabled={Boolean(selectedTask.stale)}
                                placeholder="Provide constructive feedback..."
                                className={`w-full border rounded-lg p-2.5 text-xs focus:outline-none disabled:opacity-50 break-words ${inputBg}`}
                              />
                              <div className={`flex justify-between text-[10px] ${subText} mt-1`}>
                                <span>Required for rejections</span>
                                <span>{rejectReason.length}/500</span>
                              </div>
                            </div>
                          )}

                          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-1">
                            <button
                              type="button"
                              onClick={handleBackToQueue}
                              className={`w-full sm:w-auto px-4 py-2 rounded-lg text-xs font-medium transition border ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700' : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'}`}
                            >
                              Return to queue
                            </button>
                            <button
                              type="submit"
                              disabled={Boolean(selectedTask.stale)}
                              className={`w-full sm:w-auto px-4 py-2 rounded-lg text-xs font-semibold text-white transition shadow-sm ${
                                actionType === 'approve'
                                  ? 'bg-emerald-600 hover:bg-emerald-500'
                                  : 'bg-rose-600 hover:bg-rose-500'
                              } disabled:opacity-50`}
                            >
                              {actionType === 'approve' ? 'Submit Approval' : 'Submit Rejection'}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-4 max-w-full">
                      <div className={`${cardBg} rounded-xl p-4 sm:p-5 shadow-sm space-y-3 max-w-full border`}>
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <h4 className="text-xs font-semibold flex items-center gap-1.5">
                            <FileText className={`w-3.5 h-3.5 ${colorPalette === 'sky' ? 'text-sky-500' : colorPalette === 'emerald' ? 'text-emerald-500' : colorPalette === 'violet' ? 'text-violet-500' : 'text-amber-500'} shrink-0`} /> Plan Evidence
                          </h4>
                          <span className={`font-mono text-[10px] ${subText} px-2 py-0.5 rounded border truncate max-w-[150px] ${innerCardBg}`}>
                            SHA: {selectedTask.planSha256.substring(0, 10)}...
                          </span>
                        </div>

                        <div className={`rounded-lg p-3 border space-y-2.5 text-xs max-w-full overflow-hidden ${innerCardBg}`}>
                          <div className={`flex flex-wrap justify-between gap-1 text-[11px] ${subText}`}>
                            <span>Agent: <strong className={isDark ? 'text-slate-200' : 'text-slate-800'}>{selectedTask.plannerAgent}</strong></span>
                            <span>Mode: <strong className={isDark ? 'text-slate-200' : 'text-slate-800'}>{selectedTask.plannerMode}</strong></span>
                          </div>
                          <div>
                            <span className={`${subText} block mb-1 text-[11px]`}>Specification:</span>
                            <div className={`p-2.5 rounded border font-mono text-[11px] whitespace-pre-wrap break-words overflow-x-auto max-h-36 ${isDark ? 'bg-slate-900 border-slate-800 text-slate-300' : 'bg-white border-slate-200 text-slate-800'}`}>
                              {selectedTask.specification}
                            </div>
                          </div>
                          <div>
                            <span className={`${subText} block mb-1 text-[11px]`}>Acceptance Criteria:</span>
                            <ul className={`list-disc list-inside space-y-1 text-[11px] ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                              {selectedTask.acceptanceCriteria.map((ac, idx) => (
                                <li key={idx} className="break-words">{ac}</li>
                              ))}
                            </ul>
                          </div>
                          <div>
                            <span className={`${subText} block mb-1 text-[11px]`}>Intended Files:</span>
                            <div className="flex flex-wrap gap-1">
                              {selectedTask.intendedFiles.map((file, idx) => (
                                <span key={idx} className={`font-mono px-1.5 py-0.5 rounded text-[11px] border break-all ${colorPalette === 'sky' ? 'text-sky-600 dark:text-sky-300' : colorPalette === 'emerald' ? 'text-emerald-600 dark:text-emerald-300' : colorPalette === 'violet' ? 'text-violet-600 dark:text-violet-300' : 'text-amber-600 dark:text-amber-300'} ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                                  {file}
                                </span>
                              ))}
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className={`${cardBg} rounded-xl p-4 sm:p-5 shadow-sm space-y-3 max-w-full border`}>
                        <h4 className="text-xs font-semibold flex items-center gap-1.5">
                          <GitPullRequest className="w-3.5 h-3.5 text-indigo-500 shrink-0" /> PR, CI & Review Evidence
                        </h4>

                        {selectedTask.pullRequest ? (
                          <div className="space-y-3 text-xs max-w-full">
                            <div className={`rounded-lg p-3 border space-y-2 max-w-full overflow-hidden ${innerCardBg}`}>
                              <div className="flex items-start justify-between gap-2">
                                <span className="font-semibold break-words">PR #{selectedTask.pullRequest.number}: {selectedTask.pullRequest.title}</span>
                                <a
                                  href={selectedTask.pullRequest.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-sky-500 hover:underline flex items-center gap-1 shrink-0 text-[11px]"
                                >
                                  GitHub <ExternalLink className="w-3 h-3" />
                                </a>
                              </div>
                              <div className={`${subText} text-[11px] break-all`}>Branch: <code className={isDark ? 'text-slate-300' : 'text-slate-800'}>{selectedTask.pullRequest.branch}</code></div>
                              <div className={`${subText} text-[11px] break-all`}>Head: <code className="font-mono text-[10px]">{selectedTask.pullRequest.headSha.substring(0, 14)}...</code></div>
                            </div>

                            <div className="grid grid-cols-1 gap-2.5">
                              <div className={`rounded-lg p-3 border ${innerCardBg}`}>
                                <div className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-semibold mb-1 text-[11px]">
                                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> CI Verification
                                </div>
                                <p className={`text-[11px] break-words ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>{selectedTask.ci?.detail}</p>
                                <div className={`text-[10px] ${subText} mt-1 font-mono`}>Passed at reviewed head</div>
                              </div>

                              <div className={`rounded-lg p-3 border ${innerCardBg}`}>
                                <div className="flex items-center gap-1 text-indigo-500 font-semibold mb-1 text-[11px]">
                                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" /> Independent Review ({selectedTask.independentReview?.reviewerProvider})
                                </div>
                                <p className={`text-[11px] break-words ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>{selectedTask.independentReview?.detail}</p>
                                <div className={`text-[10px] ${subText} mt-1 font-mono`}>Status: Approved</div>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className={`rounded-lg p-4 border text-center text-xs space-y-1.5 ${innerCardBg}`}>
                            <Info className="w-4 h-4 mx-auto text-sky-500 mb-0.5" />
                            <p className={`font-medium text-[11px] ${isDark ? 'text-slate-300' : 'text-slate-800'}`}>Plan approval stage</p>
                            <p className={`text-[11px] ${subText}`}>PR and CI evidence appears when a reviewed PR is waiting.</p>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className={`${cardBg} rounded-xl p-4 sm:p-5 shadow-sm space-y-3 max-w-full border`}>
                      <h4 className="text-xs font-semibold flex items-center gap-1.5">
                        <Clock className={`w-3.5 h-3.5 ${colorPalette === 'sky' ? 'text-sky-500' : colorPalette === 'emerald' ? 'text-emerald-500' : colorPalette === 'violet' ? 'text-violet-500' : 'text-amber-500'} shrink-0`} /> Pipeline Timeline
                      </h4>

                      <div className="space-y-2.5 max-w-full">
                        {selectedTask.timeline.map((item, idx) => (
                          <div key={idx} className={`flex items-start gap-2.5 p-2.5 rounded-lg border text-xs max-w-full overflow-hidden ${innerCardBg}`}>
                            <div className={`w-5 h-5 rounded-full border flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5 ${isDark ? 'bg-sky-950 text-sky-400 border-sky-800/80' : 'bg-sky-50 text-sky-700 border-sky-200'}`}>
                              {item.stepNumber}
                            </div>
                            <div className="flex-1 min-w-0 max-w-full flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                              <div className="min-w-0 max-w-full">
                                <span className={`font-semibold uppercase tracking-wide text-[11px] ${isDark ? 'text-slate-200' : 'text-slate-800'}`}>{item.step}</span>
                                <p className={`${subText} mt-0.5 text-[11px] break-words`}>{item.detail}</p>
                              </div>
                              <div className={`text-left sm:text-right text-[10px] ${subText} shrink-0`}>
                                <span className="px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800 font-medium inline-block mb-0.5">
                                  {item.outcome}
                                </span>
                                <div>{new Date(item.occurredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                  </div>
                )}

              </main>

              <footer className={`${toolbarBg} border-t px-4 py-2.5 text-[11px] ${subText} flex flex-col sm:flex-row items-center justify-between gap-1 text-center sm:text-left`}>
                <div>PC Erwin Agent Supervision Dashboard • Local Prototype v1.0</div>
                <div>Fixed Simulation Timestamp: 2026-12-16T12:00:00Z</div>
              </footer>
            </>
          )}

        </div>
      </div>
    </div>
  );
}
