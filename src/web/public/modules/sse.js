import { closeAllPopovers, renderContextTray, renderMembersPopover, restoreSessionDraft, saveSessionDraft, updatePrimaryButton } from './composer.js';
import { syncMail } from './room-mail.js';
import { closeLineageMap, updateLineageTopbarBadge } from './lineage-map.js';
import {
  clearTelemetry,
  renderDecisionLedger,
  renderNodesAndInspector,
  renderProjectMemory,
  renderSessionList,
  renderVerifiers,
  runDoctorCheck,
} from './inspector.js';
import { minimap } from './minimap.js';
import { resetFilePreview } from './file-preview.js';
import { fetchGitStatus, reportGitPresence, onSessionChangedForGit, renderGitPanel, renderGitTopbarButton } from './git-panel.js';
import { scrollController } from './scroll-controller.js';
import { refreshMemories } from './memory.js';
import { el, pushTelemetry, scopeKey, state, storagePrefix, toast, viewParams, wslId } from './state.js';
import { renderStudioNodeList } from './studio.js';
import { renderWorkspaceRecoveryBanner } from './workspaces.js';
import {
  syncTimelineTail,
  appendPhaseBanner,
  appendRelayDivider,
  appendVoteCard,
  applyTimelineSearch,
  ensureActiveTurn,
  hydrateActiveTurns,
  markInboxDeliveredOnCard,
  markVerifyCardsStale,
  refreshRenderedCardVisuals,
  refreshSearchAgentOptions,
  renderContextRibbon,
  renderHeaderAndConsole,
  renderConcurrencyStrip,
  renderLiveBay,
  renderTimelineFull,
  scheduleLiveBayRender,
} from './timeline.js';
import { invalidateVisualCache } from './visuals.js';
import { scheduleWorkflowPreview, syncWorkflowMonitor } from './workflow.js';
import { clearDismissedGoalBar, renderGoalSupervisorBar, syncGoalProposalCards } from './goal.js';

export function applyStateSync(snapshot, patch = false) {
  const prevWorkspaceId = state.workspaceId;
  const prevSessionId = state.sessionId;
  const prevScope = scopeKey(prevWorkspaceId, prevSessionId);
  const nextWorkspaceId = snapshot.workspaceId || prevWorkspaceId || 'ws-startup';
  const nextScope = scopeKey(nextWorkspaceId, snapshot.sessionId);
  const visualsChanged = patch && (
    JSON.stringify(snapshot.config.agents) !== JSON.stringify(state.config?.agents) ||
    JSON.stringify(snapshot.roomMemberIds) !== JSON.stringify(state.roomMemberIds)
  );
  const workspaceChanged = nextWorkspaceId !== prevWorkspaceId;
  const scopeChanged = nextScope !== prevScope;
  if (scopeChanged && prevScope) {
    closeLineageMap();
    document.querySelector('.goal-start-dialog[open]')?.close();
    scrollController.saveSessionPosition(prevScope);
    saveSessionDraft(prevScope);
  }

  state.workspaceId = nextWorkspaceId;
  state.workspaceName = snapshot.workspaceName || state.workspaceName || '';
  state.workspaceDisplayPath = snapshot.workspaceDisplayPath || state.workspaceDisplayPath || '';
  state.isStartupWorkspace = snapshot.isStartupWorkspace !== false;
  state.workspaceAvailability = snapshot.workspaceAvailability || 'ready';
  state.workspaceAvailabilityReason = snapshot.workspaceAvailabilityReason || '';
  state.removedWorkspace = null;
  if (typeof snapshot.epoch === 'number') state.epoch = snapshot.epoch;
  state.workspacesEnabled = Boolean(snapshot.capabilities?.workspaces);
  state.worktreesEnabled = Boolean(snapshot.capabilities?.worktrees);
  state.localCliToolsEnabled =
    snapshot.capabilities?.localCliTools !== undefined
      ? Boolean(snapshot.capabilities.localCliTools)
      : Boolean(snapshot.capabilities?.workspaces);
  if ('phoneLink' in snapshot) {
    state.phoneLink = snapshot.phoneLink || null;
  }
  if (typeof snapshot.registryRevision === 'number') state.registryRevision = snapshot.registryRevision;
  if (Array.isArray(snapshot.workspaces)) state.workspaces = snapshot.workspaces;
  state.executionRootId = snapshot.executionRootId || 'primary';
  state.executionAvailable = snapshot.executionAvailable !== false;
  state.executionUnavailableReason = snapshot.executionUnavailableReason || '';
  state.worktree = snapshot.worktree || null;
  state.worktrees = Array.isArray(snapshot.worktrees) ? snapshot.worktrees : [];

  state.sessionId = snapshot.sessionId;
  state.forkedFrom = snapshot.forkedFrom;
  if (scopeChanged) {
    try {
      sessionStorage.setItem(storagePrefix + 'brainstormic.workspace', state.workspaceId);
      sessionStorage.setItem(storagePrefix + 'brainstormic.session', state.sessionId);
    } catch {
      /* disabled */
    }
  }
  state.backgroundSessions = !!snapshot.backgroundSessions;
  state.git.supported = Boolean(snapshot.capabilities?.git);
  state.waitingForWorkspace = !!snapshot.waitingForWorkspace;
  state.waitingInfo = snapshot.waitingInfo || null;
  state.workspaceConcurrency = snapshot.workspaceConcurrency || snapshot.config?.workspaceConcurrency || 'shared';
  state.concurrency = snapshot.concurrency || null;
  state.sessionTitle = snapshot.sessionTitle || '新讨论室';
  state.cwd = snapshot.cwd;
  state.isBusy = snapshot.isBusy;
  state.strictBlind = Boolean(snapshot.strictBlind);
  state.activeProtocol = snapshot.activeProtocol || null;
  state.workflowProgress = snapshot.workflowProgress || null;
  state.goal = snapshot.goal || {};
  state.pinnedBrief = snapshot.pinnedBrief || '';
  state.verifiers = snapshot.verifiers || [];
  state.compaction = snapshot.compaction || null;
  state.projectMemory = snapshot.projectMemory || { content: '', enabled: true, truncated: false, path: '' };
  state.decisionLedger = snapshot.decisionLedger || null;
  state.presets = snapshot.presets || [];
  state.effortOptionsByAdapter = snapshot.effortOptionsByAdapter || {};
  state.codexModels = snapshot.codexModels || {};
  const permissionChanged = state.config?.permissionMode !== snapshot.config?.permissionMode;
  state.config = snapshot.config;
  state.permissionSavePending = Boolean(snapshot.permissionSavePending);
  state.roomMemberIds = Array.isArray(snapshot.roomMemberIds) ? [...snapshot.roomMemberIds] : null;
  state.hasExplicitMembers = Boolean(snapshot.hasExplicitMembers);
  state.nativeSessions = snapshot.nativeSessions || {};
  const previous = state.messages;
  state.messages = snapshot.messages || [];
  state.sessions = snapshot.sessions || [];
  syncMail();
  state.sessionsByWorkspace.set(state.workspaceId, {
    revision:
      typeof snapshot.sessionListRevision === 'number'
        ? snapshot.sessionListRevision
        : (state.sessionsByWorkspace.get(state.workspaceId)?.revision ?? 0),
    sessions: state.sessions,
  });
  state.readOnlyMemberIds = snapshot.readOnlyMemberIds || [];
  state.replyParents = snapshot.replyParents || {};
  state.pendingTargets = snapshot.pendingTargets || [];
  invalidateVisualCache();

  state.tokenBreakdown = snapshot.tokenBreakdown || [];
  state.totalTokens = snapshot.totalTokens || 0;

  hydrateActiveTurns(snapshot.activeTurns);
  syncWorkflowMonitor();

  if (!prevSessionId || workspaceChanged) {
    if (workspaceChanged) state.doctorById.clear();
    void runDoctorCheck(true);
  }
  if (scopeChanged) {
    clearTelemetry();
    state.pingPongHit = false;
    state.goalExpanded = false;
    state.goalTab = 'board';
    state.goalOpenDiffExpId = null;
    state.goalDiffText = '';
    state.dismissedGoalBarId = null;
    closeAllPopovers();
    el.rtSynth.selectedIndex = el.rtVerifier.selectedIndex = -1;
    renderTimelineFull();
    scrollController.restoreSessionPosition(nextScope);
    onSessionChangedForGit(workspaceChanged);
    if (state.git.supported && state.executionAvailable !== false) void fetchGitStatus(false);
  } else if (!patch) {
    if (previous.length && previous.at(-1).id !== state.messages[previous.length - 1]?.id) {
      renderTimelineFull();
      scrollController.jumpToBottom(false);
    } else {
      syncTimelineTail(previous.length);
    }
    refreshRenderedCardVisuals();
  } else if (visualsChanged) {
    refreshRenderedCardVisuals();
    if (!state.messages.length) renderTimelineFull();
  }
  // Permission changes need a fresh authorization view even when the repo revision stays identical.
  if (!scopeChanged && permissionChanged && state.git.supported) {
    state.git.status = null;
    void fetchGitStatus(false, { supersede: true });
  }
  renderWorkspaceRecoveryBanner();
  renderConcurrencyStrip();
  renderGoalSupervisorBar();
  syncGoalProposalCards();
  renderHeaderAndConsole();
  if (!state.renamingSessionId) renderSessionList();
  renderNodesAndInspector();
  renderDecisionLedger();
  renderProjectMemory();
  renderVerifiers();
  renderContextTray();
  if (scopeChanged) restoreSessionDraft(nextScope);
  renderLiveBay();
  renderContextRibbon();
  refreshSearchAgentOptions();
  if (state.searchOpen) applyTimelineSearch({ jump: false });
  minimap.scheduleRefresh();
  if (state.studioOpen) renderStudioNodeList();
  if (state.activePopover === 'members') renderMembersPopover();
  renderGitTopbarButton();
  if (state.rightPanelMode === 'git') renderGitPanel();
}

export function handleWireEvent(ev) {
  switch (ev.type) {
    case 'git_changed': {
      if (!state.git.supported) break;
      if (state.executionRootId !== 'primary' && state.executionAvailable === false) break;
      if (ev.workspaceId && ev.workspaceId !== state.workspaceId) break;
      if (ev.executionRootId && ev.executionRootId !== state.executionRootId) break;
      if (ev.reason === 'push') state.git.remote = null;
      if (state.git.status && ev.revision && ev.revision !== state.git.status.revision) {
        if (state.git.activePlan || el.gitDialog?.open) {
          state.git.staleNotice = '仓库状态已发生变化，请刷新并核对后再操作。';
        }
      }
      // The event may arrive while an older forced request is still in flight.
      // A status read has already populated the server cache for all views.
      void fetchGitStatus(ev.reason !== 'status', { supersede: true });
      break;
    }

    case 'workspace_list': {
      if (typeof ev.registryRevision === 'number') state.registryRevision = ev.registryRevision;
      if (Array.isArray(ev.workspaces)) state.workspaces = ev.workspaces;
      const curWs = (state.workspaces || []).find((w) => w.id === state.workspaceId);
      if (curWs) {
        state.workspaceAvailability = curWs.availability || 'ready';
        state.workspaceAvailabilityReason = curWs.availabilityReason || '';
        renderWorkspaceRecoveryBanner();
        updatePrimaryButton();
      }
      if (!state.renamingSessionId) renderSessionList();
      break;
    }

    case 'workspace_removed': {
      if (ev.workspaces?.workspaces) {
        state.workspaces = ev.workspaces.workspaces;
        state.registryRevision = ev.workspaces.registryRevision || state.registryRevision;
      }
      if (!state.workspaceId || ev.workspaceId === state.workspaceId) {
        state.removedWorkspace = {
          id: ev.workspaceId,
          name: ev.name || ev.workspaceId,
          rootPath: ev.rootPath || '',
        };
        if (typeof ev.epoch === 'number') state.epoch = ev.epoch;
        saveSessionDraft(scopeKey());
        closeAllPopovers();
        state.sessionId = '';
        renderProjectMemory();
        syncMail();
        resetFilePreview();
        state.isBusy = false;
        state.activeTurns.clear();
        onSessionChangedForGit(true);
        renderWorkspaceRecoveryBanner();
        renderHeaderAndConsole();
        updatePrimaryButton();
        if (state.rightPanelMode === 'git') renderGitPanel();
      }
      if (!state.renamingSessionId) renderSessionList();
      break;
    }

    case 'concurrency_changed': {
      if (ev.workspaceId && ev.workspaceId !== state.workspaceId) break;
      if (ev.executionRootId && ev.executionRootId !== state.executionRootId) break;
      const curRev = state.concurrency?.revision ?? 0;
      if (typeof ev.revision === 'number' && ev.revision < curRev) break;
      state.concurrency = ev.concurrency || null;
      if (ev.concurrency?.mode) state.workspaceConcurrency = ev.concurrency.mode;
      const myWaiter = (ev.concurrency?.waitingWriters || []).find((w) => w.sessionId === state.sessionId) || null;
      state.waitingInfo = myWaiter
        ? {
            blockReason: myWaiter.blockReason,
            queuedAt: myWaiter.queuedAt,
            blockerSessionId: myWaiter.blockerSessionId,
            blockerSessionTitle: myWaiter.blockerSessionTitle,
            blockerAgentName: myWaiter.blockerAgentName,
          }
        : null;
      state.waitingForWorkspace = Boolean(state.waitingInfo) && state.activeTurns.size === 0;
      renderHeaderAndConsole();
      renderConcurrencyStrip();
      renderNodesAndInspector();
      if (state.rightPanelMode === 'git') renderGitPanel();
      break;
    }

    case 'turn_concurrency': {
      const turn = state.activeTurns.get(ev.agentId);
      if (turn && (!ev.turnId || turn.turnId === ev.turnId)) {
        turn.overlapped = Boolean(ev.overlapped);
        if (ev.writeScope) turn.writeScope = ev.writeScope;
        renderLiveBay();
      }
      if (ev.reason) {
        pushTelemetry(`并行写入提示：${ev.reason}（本轮将禁用单独回滚）`, 'warn');
      }
      break;
    }

    case 'session_list': {
      const wsId = ev.workspaceId || state.workspaceId || 'ws-startup';
      const prevCached = state.sessionsByWorkspace.get(wsId);
      const rev = typeof ev.revision === 'number' ? ev.revision : 0;
      if (prevCached && rev > 0 && rev < prevCached.revision) break;
      state.sessionsByWorkspace.set(wsId, {
        revision: Math.max(rev, prevCached?.revision ?? 0),
        sessions: ev.sessions || [],
      });
      if (wsId === state.workspaceId) {
        state.sessions = ev.sessions || [];
        updateLineageTopbarBadge();
        syncMail();
        const current = state.sessions.find((s) => s.id === state.sessionId);
        const waiting = current?.activity === 'waiting';
        if (waiting || state.waitingForWorkspace || (current?.activity === 'running' && !state.isBusy)) {
          state.waitingForWorkspace = waiting;
          state.waitingInfo = waiting ? (current?.waitingInfo || state.waitingInfo) : null;
          state.isBusy = waiting || current?.activity === 'running' || state.activeTurns.size > 0;
          renderHeaderAndConsole();
          renderConcurrencyStrip();
        }
      }
      if (!state.renamingSessionId) renderSessionList();
      break;
    }

    case 'state_patch':
      applyStateSync({ ...ev.state, messages: state.messages }, true);
      break;

    case 'state_sync':
      applyStateSync(ev.state);
      if (state.rightPanelMode === 'git') void reportGitPresence(true);
      break;

    case 'message':
      if (ev.message.seq <= (state.messages.at(-1)?.seq ?? 0)) break;
      state.messages.push(ev.message);
      if (ev.message.role === 'user') {
        state.pingPongHit = false;
      } else if (ev.message.role === 'agent') {
        if (ev.tokens) {
          state.tokenBreakdown = ev.tokens.byModel;
          state.totalTokens = ev.tokens.totalTokens;
        }
        renderHeaderAndConsole();
      }
      syncTimelineTail(state.messages.length - 1);
      refreshMemories();
      if (ev.message.meta?.runId) syncWorkflowMonitor();
      renderContextRibbon();
      refreshSearchAgentOptions();
      if (state.searchOpen) applyTimelineSearch({ jump: false });
      minimap.scheduleRefresh();
      break;

    case 'turn_start':
      state.waitingForWorkspace = false;
      state.isBusy = true;
      state.activeTurns.set(ev.agentId, {
        turnId: ev.turnId || '',
        startedAt: ev.startedAt || Date.now(),
        agentId: ev.agentId,
        agentName: ev.agentName,
        phase: ev.phase || '',
        isAside: Boolean(ev.isAside),
        fromName: ev.fromName || '',
        configuredPermissionMode: ev.configuredPermissionMode || '',
        effectivePermissionMode: ev.effectivePermissionMode || '',
        hasWriteLease: Boolean(ev.hasWriteLease),
        writeScope: ev.writeScope || (ev.hasWriteLease ? 'workspace' : 'none'),
        overlapped: Boolean(ev.overlapped),
        hookSupported: ev.hookSupported !== undefined ? Boolean(ev.hookSupported) : undefined,
        hookStatus: ev.hookStatus || '',
        thinking: '',
        thinkingChannel: 'reasoning',
        steps: [],
        text: '',
        tool: '',
        pendingInboxCount: 0,
        deliveredInboxCount: 0,
      });
      renderHeaderAndConsole();
      renderNodesAndInspector();
      renderVerifiers();
      renderContextTray();
      renderLiveBay();
      renderContextRibbon();
      break;

    case 'thinking_delta': {
      const turn = ensureActiveTurn(ev.agentId, ev.agentName);
      turn.lastActivityAt = Date.now();
      turn.thinking += ev.text;
      if (ev.channel) turn.thinkingChannel = ev.channel;
      scheduleLiveBayRender();
      break;
    }

    case 'text_delta': {
      const turn = ensureActiveTurn(ev.agentId, ev.agentName);
      turn.lastActivityAt = Date.now();
      turn.text += ev.text;
      scheduleWorkflowPreview(ev.agentId);
      turn.tool = '';
      scheduleLiveBayRender();
      break;
    }

    case 'tool_use': {
      const turn = ensureActiveTurn(ev.agentId, ev.agentName);
      turn.lastActivityAt = Date.now();
      turn.tool = ev.toolName;
      turn.steps.push({ name: ev.toolName, summary: ev.summary || '' });
      scheduleLiveBayRender();
      pushTelemetry(`${ev.agentName} 调用工具 ${ev.toolName}${ev.summary ? ` (${ev.summary})` : ''}`);
      break;
    }

    case 'turn_end':
      state.activeTurns.delete(ev.agentId);
      if (state.activeTurns.size === 0) {
        state.isBusy = false;
      }
      if (ev.status === 'failed') {
        const err = ev.error || '未知错误';
        toast(`${ev.agentName} 执行失败：${err}`, 'error');
        pushTelemetry(`✖ ${ev.agentName} 失败: ${err}`, 'warn');
      } else if (ev.status === 'canceled') {
        const reason = ev.error ? `：${ev.error}` : '';
        pushTelemetry(`⏹ ${ev.agentName} 已中止${reason}`, 'warn');
      }
      renderHeaderAndConsole();
      renderNodesAndInspector();
      renderVerifiers();
      renderContextTray();
      renderLiveBay();
      renderContextRibbon();
      break;

    case 'pass_ball':
      appendRelayDivider(ev.fromName, ev.toIds, ev.hop);
      pushTelemetry(`HOP #${ev.hop}: ${ev.fromName} → ${ev.toIds.map((i) => `@${i}`).join(', ')}`, 'pass');
      break;

    case 'ping_pong_warning':
      state.pingPongHit = true;
      pushTelemetry(`乒乓护栏触发：与 ${ev.warning.pairedWithName} 连续交锋 ${ev.warning.streak} 轮`, 'warn');
      toast(`乒乓护栏：已注入收敛提醒（第 ${ev.warning.streak} 轮）`);
      renderContextRibbon();
      break;

    case 'phase_change':
      if (state.strictBlind !== Boolean(ev.strictBlind)) {
        state.strictBlind = Boolean(ev.strictBlind);
        if (!state.renamingSessionId) renderSessionList();
        renderContextRibbon();
      }
      appendPhaseBanner(ev.detail, ev.phase);
      pushTelemetry(ev.detail, 'phase');
      break;

    case 'workflow_progress':
      state.workflowProgress = ev.progress;
      state.isBusy = true;
      renderHeaderAndConsole();
      syncWorkflowMonitor();
      break;

    case 'goal_update':
      state.goal = ev.goal || {};
      if (state.goal?.activeGoal?.status === 'running' || state.goal?.activeGoal?.status === 'paused') {
        clearDismissedGoalBar(state.sessionId, state.goal.activeGoal.id);
      }
      renderGoalSupervisorBar();
      syncGoalProposalCards();
      renderContextRibbon();
      renderHeaderAndConsole();
      break;

    case 'protocol_state':
      if (!ev.protocol && (state.activeProtocol === 'workflow' || state.activeProtocol === 'goal')) {
        state.isBusy = state.activeTurns.size > 0;
      }
      if (!ev.protocol) state.workflowProgress = null;
      if (!ev.protocol && state.strictBlind) {
        state.strictBlind = false;
        if (!state.renamingSessionId) renderSessionList();
      }
      state.activeProtocol = ev.protocol || null;
      renderContextRibbon();
      renderHeaderAndConsole();
      renderNodesAndInspector();
      renderVerifiers();
      renderContextTray();
      renderLiveBay();
      updatePrimaryButton();
      break;

    case 'vote_result': {
      const hasPersistedVoteCard = [...state.messages]
        .reverse()
        .slice(0, 3)
        .some((m) => m.phase === 'vote:result' && m.meta?.voteResult);
      if (!hasPersistedVoteCard) {
        appendVoteCard(ev.result);
      }
      pushTelemetry(`投票完成：${ev.result.question}`, 'phase');
      break;
    }

    case 'verify_result': {
      const r = ev.report;
      pushTelemetry(
        `${r.ok ? '验证通过' : '验证失败'}：${r.name} (${r.summary})`,
        r.ok ? 'phase' : 'warn',
      );
      break;
    }

    case 'verify_stale': {
      const idSet = new Set(ev.messageIds || []);
      state.messages = (state.messages || []).map((m) => {
        if (!idSet.has(m.id) || m.phase !== 'verify:report' || !m.meta?.verification) return m;
        return {
          ...m,
          meta: {
            ...m.meta,
            verification: {
              ...m.meta.verification,
              stale: true,
              ...(ev.reason ? { staleReason: ev.reason } : {}),
            },
          },
        };
      });
      markVerifyCardsStale(ev.messageIds || [], ev.reason);
      if (ev.reason) {
        pushTelemetry(`先前验证证据已标记过时：${ev.reason}`, 'warn');
      }
      break;
    }

    case 'ledger_update':
      refreshMemories();
      state.decisionLedger = ev.ledger || null;
      renderDecisionLedger();
      if (ev.ledger) {
        pushTelemetry(`决策账本已更新（共识 ${ev.ledger.consensus?.length || 0} / 分歧 ${ev.ledger.disagreements?.length || 0}）`);
      }
      break;

    case 'session_compacted':
      state.compaction = ev.compaction || null;
      pushTelemetry(`里程碑压缩完成（覆盖至 #${String(ev.compaction?.upToSeq || 0).padStart(3, '0')}）`, 'phase');
      renderContextRibbon();
      break;

    case 'inbox_queued': {
      const turn = state.activeTurns.get(ev.agentId);
      if (turn) {
        turn.pendingInboxCount = (turn.pendingInboxCount || 0) + 1;
        turn.hookSupported = Boolean(ev.hookSupported);
        if (ev.hookStatus) turn.hookStatus = ev.hookStatus;
        scheduleLiveBayRender();
      }
      const deliveryState = ev.deliveryState || (ev.hookSupported ? 'queued' : 'fallback_pending');
      if (typeof ev.seq === 'number') {
        markInboxDeliveredOnCard([ev.seq], ev.agentName, deliveryState);
      }
      const modeHint = ev.hookSupported ? '等待步间投递' : '当前使用收尾接力，等待本轮结束后接力';
      toast(`已向 ${ev.agentName} 投递纸条（${modeHint}）`);
      pushTelemetry(`步间信箱 → ${ev.agentName} (${ev.fromName}): ${ev.preview} [${modeHint}]`, 'pass');
      break;
    }

    case 'inbox_delivered': {
      const turn = state.activeTurns.get(ev.agentId);
      const count = Array.isArray(ev.itemIds) ? ev.itemIds.length : 1;
      if (turn) {
        turn.pendingInboxCount = Math.max(0, (turn.pendingInboxCount || 0) - count);
        turn.deliveredInboxCount = (turn.deliveredInboxCount || 0) + count;
        scheduleLiveBayRender();
      }
      markInboxDeliveredOnCard(ev.seqs || [], ev.agentName, ev.deliveryState || 'hook_emitted');
      toast(`${ev.agentName} Hook 已转交新消息`);
      pushTelemetry(`${ev.agentName} Hook 已转交 ${count} 条消息（待回合确认完成）`, 'phase');
      break;
    }

    case 'inbox_status': {
      const stateLabel = ev.deliveryState === 'delivery_unknown' ? '投递结果不明，请核对后决定是否补发' :
        ev.deliveryState === 'followup_started'
          ? '正在接力处理未读消息'
          : ev.deliveryState === 'turn_completed'
            ? '对应回合已完成'
            : ev.deliveryState;
      markInboxDeliveredOnCard(ev.seqs || [], ev.agentName, ev.deliveryState);
      pushTelemetry(`${ev.agentName}: ${stateLabel}`, 'phase');
      break;
    }

    case 'notice':
      toast(ev.text, ev.level === 'error' ? 'error' : 'info');
      pushTelemetry(ev.text, ev.level === 'error' || ev.level === 'warn' ? 'warn' : '');
      break;
  }
}

export function connectSse() {
  let workspace = state.workspaceId;
  let session = state.sessionId;
  if (!workspace) {
    try { workspace = sessionStorage.getItem(storagePrefix + 'brainstormic.workspace') || ''; } catch { /* disabled */ }
  }
  if (!session) {
    try { session = sessionStorage.getItem(storagePrefix + 'brainstormic.session') || ''; } catch { /* disabled */ }
  }
  const es = new EventSource('/api/events?compact=1&folderPicker=1&' + viewParams(session, workspace));
  es.onopen = () => {
    el.sseLed.className = 'led led-green';
    // Reconnects may have missed the last room's completion notification.
    if (state.sessionId && state.git.supported) void fetchGitStatus(false, { supersede: true });
  };
  es.onerror = () => {
    if (wslId !== null) window.frameElement?.dispatchEvent(new Event('wsl-interrupted'));
    el.sseLed.className = 'led led-red led-pulse';
    // The original EventSource URL may refer to a previous selection.
    es.close();
    setTimeout(connectSse, 1500);
  };
  es.onmessage = (msg) => {
    try {
      const ev = JSON.parse(msg.data);
      if (
        ev.type === 'state_patch' &&
        ((ev.state.workspaceId && ev.state.workspaceId !== state.workspaceId) ||
          ev.state.sessionId !== state.sessionId ||
          ev.count !== state.messages.length ||
          ev.lastId !== state.messages.at(-1)?.id)
      ) {
        es.close();
        connectSse();
        return;
      }
      handleWireEvent(ev);
    } catch (error) {
      console.error('Failed to process room event', error);
      toast('讨论室更新失败，请刷新页面重试', 'error');
    }
  };
}
