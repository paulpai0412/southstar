"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentMessage, ExtensionUiRequest, GoalDesignContent, GoalRequirementSelection, GoalRequirementsContent, GoalSliceSelection, LibraryImportCandidatesContent, SessionInfo, SessionTreeNode, ToolCallContent, ToolResultMessage, WorkspaceSurface } from "@/lib/types";
import type { GoalRequirementsConfirmation, GoalRequirementsConfirmationResult } from "./GoalRequirementListBlock";
import { goalRequirementDraftIdFromToolCall, MessageView } from "./MessageView";
import { WorkflowDagBlock } from "./WorkflowDagBlock";
import { GoalSlicePlanBlock } from "./GoalSlicePlanBlock";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ChatMinimap, useMessageRefs } from "./ChatMinimap";
import { useAgentSession, type AgentPhase, type NoticeItem, type WorkflowProgress } from "@/hooks/useAgentSession";
import { useAudio } from "@/hooks/useAudio";
import { useDragDrop } from "@/hooks/useDragDrop";
import { latestGoalDesignContent } from "@/lib/agent-session-engine";
import type { SessionStatsInfo } from "@/lib/pi-types";
import type { PlannerDraftOrchestrationView, WorkflowDag, WorkflowDagNode, WorkflowTemplateSummary } from "@/lib/workflow/types";
import { buildWorkflowDagFromPlannerDraft } from "@/lib/workflow/composition-plan-dag";
import { unwrapV2Envelope } from "@/lib/workflow/v2-library-adapter";
import type { LibraryGraphChartNode } from "./library/LibraryGraphChart";
import type { SessionKind } from "@/lib/session-kind";

interface Props {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  sessionKind?: SessionKind;
  libraryScope?: string;
  workflowMode?: boolean;
  workflowTemplate?: WorkflowTemplateSummary | null;
  workflowCwd?: string | null;
  onWorkflowDagNodeSelect?: (node: WorkflowDagNode) => void;
  onGoalRequirements?: (content: GoalRequirementsContent) => void;
  onGoalDesignComposed?: (selection: GoalSliceSelection) => void;
  onGoalSliceSelect?: (selection: GoalSliceSelection) => void;
  onCreateGoalSliceRevision?: (selection: GoalSliceSelection) => void | Promise<void>;
  onConfirmGoalDesign?: (selection: GoalSliceSelection) => void;
  onGoalRequirementSelect?: (selection: GoalRequirementSelection) => void;
  onConfirmRequirements?: (confirmation: GoalRequirementsConfirmation) => void | Promise<GoalRequirementsConfirmationResult | void>;
  goalDesignRevisionAnchor?: GoalSliceSelection | null;
  goalRequirementRevisionAnchor?: GoalRequirementSelection | null;
  goalRequirementContentOverride?: GoalRequirementsContent | null;
  goalDesignContentOverride?: GoalDesignContent | null;
  goalLibraryImportCandidatesOverride?: LibraryImportCandidatesContent | null;
  onGoalValidationResume?: (value: unknown) => void;
  onGoalContractSelect?: (dag: WorkflowDag) => void;
  onWorkflowGoalRevise?: (dag: WorkflowDag, choice?: string) => void;
  onLibraryGraphNodeSelect?: (node: LibraryGraphChartNode) => void;
  onWorkspaceSurfaceChange?: (surface: WorkspaceSurface) => void;
}

export function phaseLabel(phase: AgentPhase): string {
  if (phase?.kind === "running_tools") {
    const latestProgress = phase.tools.findLast((tool) => tool.progress);
    if (latestProgress?.progress) return `Running ${latestProgress.name}: ${latestProgress.progress}`;
    const names = phase.tools.map((t) => t.name);
    if (names.length === 0) return "Running tool...";
    if (names.length === 1) return `Running ${names[0]}...`;
    if (names.length <= 3) return `Running ${names.join(", ")}...`;
    return `Running ${names.slice(0, 2).join(", ")} (+${names.length - 2})...`;
  }
  if (phase?.kind === "waiting_model") return "Waiting for model...";
  if (phase?.kind === "running_command") return "Running command...";
  return "Thinking...";
}

const TYPEWRITER_PHRASES = [
  "ready when you are.",
  "ask me anything.",
  "let's build something cool.",
  "explore your codebase.",
  "draft an email.",
  "summarize that paper.",
  "plan your weekend.",
  "explain it like I'm five.",
  "pair-program with me.",
  "fix that pesky bug.",
  "translate to 中文.",
  "write a haiku.",
  "brainstorm ideas.",
  "review my pull request.",
  "what should we cook tonight?",
  "ship it.",
  "make it pretty.",
  "rubber-duck with me.",
];

const CHAT_MINIMAP_WIDTH = 36;
const CHAT_COLUMN_PADDING = 16;
const CHAT_INPUT_RIGHT_PADDING = CHAT_COLUMN_PADDING + CHAT_MINIMAP_WIDTH;

function containsGoalDesignBlock(content: unknown, draftId: string, packageHash?: string): boolean {
  return Array.isArray(content) && content.some((block) => {
    if (!block || typeof block !== "object") return false;
    const record = block as { type?: unknown; draftId?: unknown; goalDesignPackageHash?: unknown };
    return record.type === "goalDesign"
      && record.draftId === draftId
      && (!packageHash || record.goalDesignPackageHash === packageHash);
  });
}

function keepCurrentGoalDesign(message: AgentMessage, current: GoalDesignContent | null): AgentMessage {
  if (!current || !current.goalDesignPackageHash || message.role !== "assistant") return message;
  let changed = false;
  const content = message.content.flatMap((block) => {
    if (block.type !== "goalDesign" || block.draftId !== current.draftId) return [block];
    if (block.goalDesignPackageHash !== current.goalDesignPackageHash) {
      changed = true;
      return [];
    }
    changed = true;
    return [current];
  });
  return changed ? { ...message, content } : message;
}

function latestGoalRequirementsContent(messages: unknown[], streamingContent?: unknown): GoalRequirementsContent | null {
  const contents = [...messages, streamingContent];
  for (let index = contents.length - 1; index >= 0; index -= 1) {
    const message = contents[index];
    const blocks = message && typeof message === "object" && "content" in message
      ? (message as { content?: unknown }).content
      : message;
    if (!Array.isArray(blocks)) continue;
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = blocks[blockIndex];
      if (!block || typeof block !== "object") continue;
      const record = block as { type?: unknown };
      if (record.type === "goalRequirements") return block as GoalRequirementsContent;
    }
  }
  return null;
}

function hasGoalRequirementsBlock(message: AgentMessage, draftId: string): boolean {
  return message.role === "assistant" && message.content.some((block) => (
    block.type === "goalRequirements" && block.draftId === draftId
  ));
}

function Typewriter({ phrases }: { phrases: string[] }) {
  const [phraseIdx, setPhraseIdx] = useState(() => Math.floor(Math.random() * phrases.length));
  const [text, setText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [caretOn, setCaretOn] = useState(true);

  useEffect(() => {
    const blink = setInterval(() => setCaretOn((v) => !v), 530);
    return () => clearInterval(blink);
  }, []);

  useEffect(() => {
    const current = phrases[phraseIdx];
    let timeout: ReturnType<typeof setTimeout>;
    if (!deleting && text === current) {
      timeout = setTimeout(() => setDeleting(true), 1800);
    } else if (deleting && text === "") {
      setDeleting(false);
      setPhraseIdx((i) => (i + 1) % phrases.length);
    } else {
      const next = deleting ? current.slice(0, text.length - 1) : current.slice(0, text.length + 1);
      timeout = setTimeout(() => setText(next), deleting ? 28 : 55);
    }
    return () => clearTimeout(timeout);
  }, [text, deleting, phraseIdx, phrases]);

  return (
    <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
      {text}
      <span style={{ opacity: caretOn ? 1 : 0, color: "var(--accent)", marginLeft: 1 }}>▍</span>
    </span>
  );
}

export function ChatWindow({ session, newSessionCwd, onAgentEnd, onSessionCreated, onSessionForked, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsChange, onSessionStatsPanelOpen, onContextUsageChange, sessionKind, libraryScope, workflowMode, workflowTemplate, workflowCwd, onWorkflowDagNodeSelect, onGoalRequirements, onGoalDesignComposed, onGoalSliceSelect, onCreateGoalSliceRevision, onConfirmGoalDesign, onGoalRequirementSelect, onConfirmRequirements, goalDesignRevisionAnchor, goalRequirementRevisionAnchor, goalRequirementContentOverride, goalDesignContentOverride, goalLibraryImportCandidatesOverride, onGoalValidationResume, onGoalContractSelect, onWorkflowGoalRevise, onLibraryGraphNodeSelect, onWorkspaceSurfaceChange }: Props) {
  const {
    loading, error, messages, entryIds, streamState,
    agentRunning, modelList, modelThinkingLevels, modelThinkingLevelMaps, toolPreset, thinkingLevel,
    retryInfo, contextUsage, forkingEntryId,
    isCompacting, compactError, compactResult, displayModel: displayModelValue, sessionStats,
    slashCommands, slashCommandsLoading,
    notices, extensionDialog, extensionStatuses, extensionWidgets, respondToExtensionUi,
    isAutoModelSelection,
    agentPhase,
    workflowProgress,
    isNew,
    messagesEndRef, scrollContainerRef,
    lastUserMsgRef,
    handleSend, handleConfirmGoalDesign, handleAbort, handleFork, handleNavigate, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadSlashCommands, handleAgentEventRef,
  } = useAgentSession({
    session, newSessionCwd, onAgentEnd, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
    sessionKind, libraryScope, workflowMode, workflowTemplate, workflowCwd, onWorkflowDagNodeSelect, goalDesignRevisionAnchor,
    goalRequirementRevisionAnchor, goalRequirementContentOverride, onGoalRequirements, onGoalDesignComposed,
  });
  const [recoveredWorkflowDag, setRecoveredWorkflowDag] = useState<WorkflowDag | null>(null);

  useEffect(() => {
    setRecoveredWorkflowDag(null);
    if (!workflowMode || !session?.id) return;
    const controller = new AbortController();
    const loadPersistedDag = async () => {
      try {
        const response = await fetch(`/api/workflow/planner-drafts?sessionId=${encodeURIComponent(session.id)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(await response.text() || `Planner draft lookup failed with ${response.status}`);
        const orchestration = unwrapV2Envelope<PlannerDraftOrchestrationView | null>(await response.json());
        if (!orchestration) return;
        const dag = buildWorkflowDagFromPlannerDraft({
          draftId: orchestration.compositionDraftId ?? "",
          draftStatus: orchestration.compositionStatus ?? "",
          goalPrompt: orchestration.goalPrompt,
          taskSummaries: orchestration.compositionTaskSummaries ?? [],
        });
        if (!controller.signal.aborted) setRecoveredWorkflowDag(dag);
      } catch (error) {
        if (!controller.signal.aborted) console.error("Unable to restore persisted workflow DAG", error);
      }
    };
    void loadPersistedDag();
    return () => controller.abort();
  }, [session?.id, workflowMode]);

  const handleHostConfirmRequirements = useCallback(async (confirmation: GoalRequirementsConfirmation) => {
    await handleAbort();
    return onConfirmRequirements?.(confirmation);
  }, [handleAbort, onConfirmRequirements]);

  const { soundEnabled, onSoundToggle, playDoneSound } = useAudio();
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  // Wrap agent event handler to play sound on agent_end
  const origHandler = handleAgentEventRef.current;
  useEffect(() => {
    handleAgentEventRef.current = (event) => {
      if (event.type === "agent_end" && soundEnabledRef.current) {
        playDoneSoundRef.current();
      }
      origHandler?.(event);
    };
  }, [origHandler, handleAgentEventRef]);

  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);

  const onDrop = useCallback((files: File[]) => {
    chatInputRef?.current?.addImages(files);
  }, [chatInputRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const visibleMessages = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const messageRefs = useMessageRefs(visibleMessages.length);
  const toolResultsMap = useMemo(() => {
    const results = new Map<string, ToolResultMessage>();
    for (const message of messages) {
      if (message.role === "toolResult") results.set((message as ToolResultMessage).toolCallId, message as ToolResultMessage);
    }
    return results;
  }, [messages]);

  const goalDesignContentForViewer = goalDesignContentOverride ?? latestGoalDesignContent(messages);
  const goalDesignAlreadyRendered = Boolean(goalDesignContentForViewer && (
    messages.some((message) => message.role === "assistant" && containsGoalDesignBlock(message.content, goalDesignContentForViewer.draftId, goalDesignContentForViewer.goalDesignPackageHash))
    || containsGoalDesignBlock(streamState.streamingMessage?.content, goalDesignContentForViewer.draftId, goalDesignContentForViewer.goalDesignPackageHash)
  ));
  const goalRequirementContentForViewer = goalRequirementContentOverride
    ?? latestGoalRequirementsContent(messages, streamState.streamingMessage);
  const goalLibraryCandidateOwnerIndex = goalLibraryImportCandidatesOverride && goalRequirementContentForViewer
    ? messages.findLastIndex((message) => (
      hasGoalRequirementsBlock(message, goalRequirementContentForViewer.draftId)
      || (message.role === "assistant" && message.content.some((block) => (
        block.type === "toolCall"
        && goalRequirementDraftIdFromToolCall(block as ToolCallContent, toolResultsMap) === goalRequirementContentForViewer.draftId
      )))
    ))
    : -1;

  const latestWorkflowDagKey = workflowMode
    ? (() => {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const message = messages[index];
          if (message.role !== "assistant" || !message.content.some((block) => block.type === "workflowDag")) continue;
          return entryIds[index] ?? `${index}:${message.timestamp ?? ""}`;
        }
        return null;
      })()
    : null;
  const workflowDagFocusKey = latestWorkflowDagKey
    ?? (recoveredWorkflowDag ? `recovered:${recoveredWorkflowDag.id}:${recoveredWorkflowDag.draftStatus ?? ""}` : null);
  const latestWorkflowDagFocusedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!workflowDagFocusKey || latestWorkflowDagFocusedRef.current === workflowDagFocusKey) return;
    const targets = scrollContainerRef.current?.querySelectorAll<HTMLElement>('[data-testid="workflow-dag-block"]');
    const target = targets?.[targets.length - 1];
    if (!target) return;
    latestWorkflowDagFocusedRef.current = workflowDagFocusKey;
    requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: "instant", block: "start" });
    });
  }, [workflowDagFocusKey]);

  // A staged Slice revision is persisted in the workflow transcript as an
  // assistant state message. On reload the normal chat behavior intentionally
  // restores the transcript bottom, which can leave the actionable revision
  // above the fold behind later workflow-state messages. Bring the current
  // staged revision into view once after it has rendered; the user can still
  // scroll normally afterwards.
  const stagedRevisionDraftId = workflowMode
    && goalDesignContentForViewer?.draftId.includes(":slice-revision:")
    && goalDesignContentForViewer.goalDesignPhase === "slice_review"
    ? goalDesignContentForViewer.draftId
    : null;
  const stagedRevisionFocusedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!stagedRevisionDraftId || stagedRevisionFocusedRef.current === stagedRevisionDraftId) return;
    const target = [...(scrollContainerRef.current?.querySelectorAll<HTMLElement>('[data-testid="goal-slice-plan-block"]') ?? [])]
      .find((element) => element.dataset.draftId === stagedRevisionDraftId);
    if (!target) return;
    stagedRevisionFocusedRef.current = stagedRevisionDraftId;
    requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: "instant", block: "start" });
    });
  }, [stagedRevisionDraftId]);

  const isEmptyNew = isNew && visibleMessages.length === 0 && !streamState.isStreaming && !agentRunning;
  const shouldAnchorBottom = visibleMessages.length > 0 || streamState.isStreaming || agentRunning;

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const chatInputElement = (
    <ChatInput
      ref={chatInputRef}
      onSend={handleSend}
      onAbort={handleAbort}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
      isStreaming={agentRunning}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelList={modelList}
      onModelChange={handleModelChange}
      onCompact={session || isNew ? handleCompact : undefined}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactError={compactError}
      compactResult={compactResult}
      toolPreset={toolPreset}
      onToolPresetChange={session || isNew ? handleToolPresetChange : undefined}
      thinkingLevel={thinkingLevel}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      retryInfo={retryInfo}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={handleBuiltinSlashCommand}
      soundEnabled={soundEnabled}
      onSoundToggle={onSoundToggle}
    />
  );

  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");

  if (loading) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)" }}>
        Loading session...
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "#f87171" }}>
        {error}
      </div>
    );
  }

  return (
    <div
      style={{ position: "relative", display: "flex", height: "100%", flexDirection: "column", overflow: "hidden" }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center bg-[rgba(37,99,235,0.06)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[rgba(37,99,235,0.5)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-shadow-[0_6px_18px_rgba(37,99,235,0.18)]"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(37,99,235,0.08)" stroke="rgba(37,99,235,0.50)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(37,99,235,0.16)" stroke="rgba(37,99,235,0.40)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="rgba(37,99,235,0.22)" stroke="rgba(37,99,235,0.55)" strokeWidth="1.6"/>
            <g stroke="rgba(37,99,235,0.45)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {extensionDialog && (
        <ExtensionDialog
          request={extensionDialog}
          onRespond={respondToExtensionUi}
        />
      )}

      {isEmptyNew ? (
        <div style={{ display: "flex", flex: "1 1 auto", flexDirection: "column", alignItems: "center", justifyContent: "center", overflowY: "auto", padding: "32px 16px" }}>
          <div className="w-full max-w-[820px]">
            <div
              className="mb-3"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginLeft: 16,
                marginRight: 52,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, minWidth: 0, flex: 1, lineHeight: 1.4, overflow: "hidden" }}>
                <span style={{ fontSize: 28, fontWeight: 700, letterSpacing: 0, color: "var(--text)", flexShrink: 0, whiteSpace: "nowrap" }}>π</span>
                <span style={{ fontSize: 22, color: "var(--text)", fontWeight: 700, letterSpacing: 0, flexShrink: 0, whiteSpace: "nowrap" }}>Southstar Mission Engine</span>
                <span style={{ fontSize: 14, flex: "1 1 0", minWidth: 0, overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", display: "block" }}>
                  <Typewriter phrases={TYPEWRITER_PHRASES} />
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, flexShrink: 0 }}>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  web <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0"}</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  pi <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_PI_VERSION ?? "0.0.0"}</span>
                </span>
              </div>
            </div>
            <NoticeShelf notices={notices} align="right" />
            {chatInputElement}
          </div>
        </div>
      ) : (
      <>
      <div style={{ position: "relative", display: "flex", flex: "1 1 auto", overflow: "hidden" }}>
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 0,
            right: CHAT_MINIMAP_WIDTH,
            zIndex: 40,
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            pointerEvents: "none",
          }}
        >
          <div style={{ maxWidth: 820, margin: "0 auto" }}>
            <NoticeShelf notices={notices} floating align="right" />
          </div>
        </div>
        <div
          ref={scrollContainerRef}
          style={{
            flex: "1 1 auto",
            overflowY: "auto",
            paddingTop: 4,
            scrollbarWidth: "none",
          }}
        >
          <div style={{ padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div
              style={{
                maxWidth: 820,
                margin: "0 auto",
                minHeight: "100%",
                display: "flex",
                flexDirection: "column",
                justifyContent: shouldAnchorBottom ? "flex-end" : "center",
              }}
            >
              <ExtensionStatusBar statuses={extensionStatuses} />
              {workflowProgress ? <WorkflowProgressBar progress={workflowProgress} /> : null}
              <ExtensionWidgets widgets={aboveEditorWidgets} />

            {(() => {
              let lastUserIdx = -1;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === "user") { lastUserIdx = i; break; }
              }
              let refIdx = 0;
              return messages.map((msg, idx) => {
                const prevAssistantEntryId =
                  msg.role === "user" && idx > 0 && messages[idx - 1].role === "assistant"
                    ? entryIds[idx - 1]
                    : undefined;
                const isVisible = msg.role === "user" || msg.role === "assistant";
                const currentRefIdx = isVisible ? refIdx++ : -1;
                let showTimestamp = false;
                if (msg.role === "assistant") {
                  showTimestamp = true;
                  for (let j = idx + 1; j < messages.length; j++) {
                    const r = messages[j].role;
                    if (r === "user") break;
                    if (r === "assistant") { showTimestamp = false; break; }
                  }
                  // Hide on the currently-streaming tail (the streaming bubble owns the live timestamp)
                  if (showTimestamp && streamState.isStreaming && idx === messages.length - 1) {
                    showTimestamp = false;
                  }
                }
                const view = (
                  <MessageView
                    key={idx}
                    message={keepCurrentGoalDesign(msg, goalDesignContentForViewer)}
                    toolResults={toolResultsMap}
                    modelList={modelList}
                    entryId={entryIds[idx]}
                    onFork={agentRunning || isNew || (idx === 0 && msg.role === "user") ? undefined : handleFork}
                    forking={forkingEntryId === entryIds[idx]}
                    onNavigate={agentRunning ? undefined : handleNavigate}
                    prevAssistantEntryId={agentRunning ? undefined : prevAssistantEntryId}
                    onEditContent={(content) => chatInputRef?.current?.insertIfEmpty(content)}
                    showTimestamp={showTimestamp}
                    prevTimestamp={idx > 0 ? (messages[idx - 1] as import("@/lib/types").AgentMessage & { timestamp?: number }).timestamp : undefined}
                    workflowCwd={workflowCwd}
                    onWorkflowDagNodeSelect={onWorkflowDagNodeSelect}
                    onGoalRequirements={onGoalRequirements}
                    onGoalSliceSelect={onGoalSliceSelect}
                    onCreateGoalSliceRevision={onCreateGoalSliceRevision}
                    onConfirmGoalDesign={onConfirmGoalDesign ?? handleConfirmGoalDesign}
                    onGoalRequirementSelect={onGoalRequirementSelect}
                    onConfirmRequirements={handleHostConfirmRequirements}
                    goalRequirementContentOverride={goalRequirementContentForViewer}
                    goalLibraryImportCandidatesOverride={idx === goalLibraryCandidateOwnerIndex ? goalLibraryImportCandidatesOverride : null}
                    onGoalValidationResume={goalDesignAlreadyRendered ? undefined : onGoalValidationResume}
                    onGoalContractSelect={onGoalContractSelect}
                    onWorkflowGoalRevise={onWorkflowGoalRevise}
                    onLibraryGraphNodeSelect={onLibraryGraphNodeSelect}
                    onWorkspaceSurfaceChange={onWorkspaceSurfaceChange}
                  />
                );
                if (!isVisible) return view;
                return (
                  <div key={idx} ref={(el) => {
                    messageRefs.current[currentRefIdx] = el;
                    if (idx === lastUserIdx) { (lastUserMsgRef as { current: HTMLDivElement | null }).current = el; }
                  }}>
                    {view}
                  </div>
                );
              });
            })()}

            {goalDesignContentForViewer && !goalDesignAlreadyRendered ? (
              <div data-testid="goal-slice-plan-tail" style={{ marginBottom: 16 }}>
                <GoalSlicePlanBlock
                  block={goalDesignContentForViewer}
                  requirementContent={goalRequirementContentForViewer}
                  onSliceSelect={onGoalSliceSelect}
                  onCreateGoalSliceRevision={onCreateGoalSliceRevision}
                  onConfirmGoalDesign={onConfirmGoalDesign ?? handleConfirmGoalDesign}
                  onLibraryGraphNodeSelect={onLibraryGraphNodeSelect}
                />
              </div>
            ) : null}

            {workflowMode && !latestWorkflowDagKey && recoveredWorkflowDag ? (
              <div data-testid="workflow-dag-recovered" style={{ marginBottom: 16 }}>
                <WorkflowDagBlock
                  dag={recoveredWorkflowDag}
                  cwd={workflowCwd}
                  onNodeSelect={onWorkflowDagNodeSelect}
                  onGoalContractSelect={onGoalContractSelect}
                  onReviseGoal={onWorkflowGoalRevise}
                  onLibraryGraphNodeSelect={onLibraryGraphNodeSelect}
                />
              </div>
            ) : null}

            {streamState.isStreaming && streamState.streamingMessage && (
              <MessageView message={streamState.streamingMessage as AgentMessage} isStreaming modelList={modelList} workflowCwd={workflowCwd} onWorkflowDagNodeSelect={onWorkflowDagNodeSelect} onGoalRequirements={onGoalRequirements} onGoalSliceSelect={onGoalSliceSelect} onCreateGoalSliceRevision={onCreateGoalSliceRevision} onConfirmGoalDesign={onConfirmGoalDesign ?? handleConfirmGoalDesign} onGoalRequirementSelect={onGoalRequirementSelect} onConfirmRequirements={handleHostConfirmRequirements} goalRequirementContentOverride={goalRequirementContentForViewer} goalLibraryImportCandidatesOverride={goalLibraryImportCandidatesOverride} onGoalValidationResume={onGoalValidationResume} onGoalContractSelect={onGoalContractSelect} onWorkflowGoalRevise={onWorkflowGoalRevise} onLibraryGraphNodeSelect={onLibraryGraphNodeSelect} onWorkspaceSurfaceChange={onWorkspaceSurfaceChange} />
            )}

            {agentRunning && !streamState.streamingMessage && (
              <div className="py-2 text-[13px] text-text-muted">
                <span
                  className="animate-[pulse_1.5s_infinite]"
                  data-testid="agent-progress"
                  data-live-progress={agentPhase?.kind === "running_tools" && agentPhase.tools.some((tool) => tool.progress) ? "true" : "false"}
                >
                  {phaseLabel(agentPhase)}
                </span>
              </div>
            )}

            {agentRunning && (
              <div style={{ height: scrollContainerRef.current ? scrollContainerRef.current.clientHeight : "80vh" }} />
            )}

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
        <ChatMinimap
          messages={messages}
          streamingMessage={streamState.streamingMessage}
          scrollContainer={scrollContainerRef}
          messageRefs={messageRefs}
        />
      </div>

      <div className="relative">
        <div
          style={{
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            paddingRight: CHAT_INPUT_RIGHT_PADDING,
          }}
        >
          <div style={{ maxWidth: 820, margin: "0 auto" }}>
            <ExtensionWidgets widgets={belowEditorWidgets} />
          </div>
        </div>
        {chatInputElement}
      </div>
      </>
      )}
    </div>
  );
}

function ExtensionStatusBar({ statuses }: { statuses: Array<{ key: string; text: string }> }) {
  if (statuses.length === 0) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
      {statuses.map((status) => (
        <div
          key={status.key}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            maxWidth: "100%",
            padding: "4px 8px",
            border: "1px solid color-mix(in srgb, var(--accent) 24%, var(--border))",
            borderRadius: 6,
            background: "color-mix(in srgb, var(--accent) 7%, var(--bg))",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          <span style={{ color: "var(--accent)", fontFamily: "var(--font-mono)", fontSize: 11 }}>{status.key}</span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{status.text}</span>
        </div>
      ))}
    </div>
  );
}

function WorkflowProgressBar({ progress }: { progress: WorkflowProgress }) {
  const stage = progress.stage?.replace(/^planner\./, "").replaceAll("_", " ") || "planner";
  const elapsed = typeof progress.elapsedMs === "number" ? ` · ${Math.max(0, Math.round(progress.elapsedMs / 1000))}s` : "";
  return (
    <section
      data-testid="workflow-live-progress"
      aria-live="polite"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        marginBottom: 10,
        padding: "8px 10px",
        border: "1px solid color-mix(in srgb, var(--accent) 35%, var(--border))",
        borderRadius: 7,
        background: "color-mix(in srgb, var(--accent) 8%, var(--bg-panel))",
      }}
    >
      <span aria-hidden="true" className="animate-[pulse_1.5s_infinite]" style={{ color: "var(--accent)", fontSize: 13 }}>●</span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ color: "var(--text)", fontSize: 11, fontWeight: 700, textTransform: "capitalize" }}>{stage}{elapsed}</div>
        <div style={{ marginTop: 2, color: "var(--text-muted)", fontSize: 12, lineHeight: 1.4, overflowWrap: "anywhere" }}>{progress.message}</div>
      </div>
      <span style={{ color: "var(--text-dim)", fontSize: 10, flexShrink: 0 }}>live</span>
    </section>
  );
}

function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
      {widgets.map((widget) => (
        <div
          key={widget.key}
          style={{
            border: "1px solid var(--border)",
            borderRadius: 7,
            background: "var(--bg-panel)",
            overflow: "hidden",
          }}
        >
          <div style={{ padding: "5px 9px", borderBottom: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>
            {widget.key}
          </div>
          <pre style={{ margin: 0, padding: "8px 9px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)" }}>
            {widget.lines.join("\n")}
          </pre>
        </div>
      ))}
    </div>
  );
}

function NoticeShelf({ notices, floating = false, align = "left" }: { notices: NoticeItem[]; floating?: boolean; align?: "left" | "right" }) {
  if (notices.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "stretch",
        marginBottom: floating ? 0 : 10,
      }}
    >
      {notices.map((notice, index) => {
        const color = notice.type === "error"
          ? "#ef4444"
          : notice.type === "warning"
            ? "#d97706"
            : notice.type === "success"
              ? "#10b981"
              : "var(--accent)";
        return (
          <div
            key={notice.id}
            className="notice-shelf-item"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              minHeight: 60,
              height: 60,
              maxHeight: 60,
              marginBottom: index === notices.length - 1 ? 0 : 6,
              overflow: "hidden",
              borderRadius: 14,
              border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              width: "fit-content",
              maxWidth: "min(100%, 620px)",
              boxShadow: floating
                ? "0 1px 2px rgba(15,23,42,0.05), 0 10px 28px -14px rgba(15,23,42,0.24)"
                : "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
              fontSize: 18,
              lineHeight: 1.45,
              transformOrigin: "top center",
              animation: notice.exiting
                ? "notice-shelf-out 0.18s ease-in forwards"
                : "notice-shelf-in 0.18s ease-out both",
              padding: "0 12px",
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: color,
                flexShrink: 0,
              }}
            />
            <span style={{ padding: "14px 0", minWidth: 0, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {notice.message}
            </span>
          </div>
        );
      })}
    </div>
  );
}

type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function ExtensionDialog({
  request,
  onRespond,
}: {
  request: ExtensionDialogRequest;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
}) {
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");

  useEffect(() => {
    setValue(request.method === "editor" ? request.prefill ?? "" : "");
  }, [request]);

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 90,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(0,0,0,0.18)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        style={{
          width: "min(560px, 100%)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
        }}
      >
        <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ color: "var(--text)", fontSize: 14, fontWeight: 650 }}>{request.title}</div>
          <div style={{ marginTop: 3, color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>extension request</div>
        </div>

        <div style={{ padding: 14 }}>
          {request.method === "confirm" && (
            <div style={{ color: "var(--text-muted)", fontSize: 13, lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{request.message}</div>
          )}
          {request.method === "select" && (
            <div style={{ display: "grid", gap: 8 }}>
              {request.options.map((option) => (
                <button
                  key={option}
                  onClick={() => onRespond(request, { value: option })}
                  style={{
                    width: "100%",
                    padding: "9px 10px",
                    borderRadius: 7,
                    border: "1px solid var(--border)",
                    background: "var(--bg-panel)",
                    color: "var(--text)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: 13,
                  }}
                >
                  {option}
                </button>
              ))}
            </div>
          )}
          {request.method === "input" && (
            <input
              autoFocus
              value={value}
              placeholder={request.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitValue();
                if (e.key === "Escape") onRespond(request, { cancelled: true });
              }}
              style={{
                width: "100%",
                padding: "9px 10px",
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                fontSize: 13,
              }}
            />
          )}
          {request.method === "editor" && (
            <textarea
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") onRespond(request, { cancelled: true });
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submitValue();
              }}
              style={{
                width: "100%",
                minHeight: 220,
                padding: 10,
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                resize: "vertical",
                fontSize: 13,
                lineHeight: 1.55,
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          <button
            onClick={() => onRespond(request, { cancelled: true })}
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          {request.method === "confirm" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "#fff",
                cursor: "pointer",
              }}
            >
              Confirm
            </button>
          ) : request.method !== "select" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "#fff",
                cursor: "pointer",
              }}
            >
              Submit
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
