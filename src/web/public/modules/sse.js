import { restoreSessionDraft, saveSessionDraft, updatePrimaryButton } from './composer.js';
import { renderDecisionLedger, renderNodesAndInspector, renderSessionList } from './inspector.js';
import { minimap } from './minimap.js';
import { scrollController } from './scroll-controller.js';
import { el, pushTelemetry, state, toast } from './state.js';
import { renderStudioNodeList } from './studio.js';
import {
  appendMessageCard,
  appendPhaseBanner,
  appendRelayDivider,
  appendVoteCard,
  applyTimelineSearch,
  ensureActiveTurn,
  hydrateActiveTurns,
  markInboxDeliveredOnCard,
  refreshRenderedCardVisuals,
  refreshSearchAgentOptions,
  renderContextRibbon,
  renderHeaderAndConsole,
  renderLiveBay,
  renderTimelineFull,
  scheduleLiveBayRender,
} from './timeline.js';
import { invalidateVisualCache } from './visuals.js';

export function applyStateSync(snapshot, patch = false) {
  const prevSessionId = state.sessionId;
  const visualsChanged = patch && JSON.stringify(snapshot.config.agents) !== JSON.stringify(state.config?.agents);
  const sessionChanged = snapshot.sessionId !== prevSessionId;
  if (sessionChanged && prevSessionId) {
    scrollController.saveSessionPosition(prevSessionId);
    saveSessionDraft(prevSessionId);
  }

  state.sessionId = snapshot.sessionId;
  state.sessionTitle = snapshot.sessionTitle || '新讨论室';
  state.cwd = snapshot.cwd;
  state.isBusy = snapshot.isBusy;
  state.strictBlind = Boolean(snapshot.strictBlind);
  state.activeProtocol = snapshot.activeProtocol || null;
  state.pinnedBrief = snapshot.pinnedBrief || '';
  state.decisionLedger = snapshot.decisionLedger || null;
  state.presets = snapshot.presets || [];
  state.effortOptionsByAdapter = snapshot.effortOptionsByAdapter || {};
  state.config = snapshot.config;
  state.messages = snapshot.messages || [];
  state.sessions = snapshot.sessions || [];
  state.pendingTargets = snapshot.pendingTargets || [];
  invalidateVisualCache();

  state.tokenBreakdown = snapshot.tokenBreakdown || [];
  state.totalTokens = snapshot.totalTokens || 0;

  hydrateActiveTurns(snapshot.activeTurns);

  if (sessionChanged) {
    state.lastWaveAgents.clear();
    state.lastFailureHint = null;
    state.pingPongHit = false;
    restoreSessionDraft(snapshot.sessionId);
    renderTimelineFull();
    scrollController.restoreSessionPosition(snapshot.sessionId);
  } else if (!patch) {
    for (const m of state.messages) {
      appendMessageCard(m, true);
    }
    refreshRenderedCardVisuals();
  } else if (visualsChanged) {
    refreshRenderedCardVisuals();
  }
  renderHeaderAndConsole();
  renderSessionList();
  renderNodesAndInspector();
  renderDecisionLedger();
  renderLiveBay();
  renderContextRibbon();
  refreshSearchAgentOptions();
  if (state.searchOpen) applyTimelineSearch({ jump: false });
  minimap.scheduleRefresh();
  if (state.studioOpen) renderStudioNodeList();
}

export function handleWireEvent(ev) {
  switch (ev.type) {
    case 'state_patch':
      applyStateSync({ ...ev.state, messages: state.messages }, true);
      break;

    case 'state_sync':
      applyStateSync(ev.state);
      break;

    case 'message':
      if (ev.message.seq <= (state.messages.at(-1)?.seq ?? 0)) break;
      state.messages.push(ev.message);
      if (ev.message.role === 'user') {
        state.lastWaveAgents.clear();
        state.lastFailureHint = null;
        state.pingPongHit = false;
      } else if (ev.message.role === 'agent') {
        state.lastWaveAgents.add(ev.message.senderId);
        if (ev.tokens) {
          state.tokenBreakdown = ev.tokens.byModel;
          state.totalTokens = ev.tokens.totalTokens;
        }
        renderHeaderAndConsole();
      }
      appendMessageCard(ev.message, true);
      renderContextRibbon();
      refreshSearchAgentOptions();
      if (state.searchOpen) applyTimelineSearch({ jump: false });
      minimap.scheduleRefresh();
      break;

    case 'turn_start':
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
        state.lastFailureHint = { text: err };
        toast(`${ev.agentName} 执行失败：${err}`, 'error');
        pushTelemetry(`✖ ${ev.agentName} 失败: ${err}`, 'warn');
      } else if (ev.status === 'canceled') {
        const reason = ev.error ? `：${ev.error}` : '';
        pushTelemetry(`⏹ ${ev.agentName} 已中止${reason}`, 'warn');
      }
      renderHeaderAndConsole();
      renderNodesAndInspector();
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
      state.strictBlind = Boolean(ev.strictBlind);
      appendPhaseBanner(ev.detail, ev.phase);
      pushTelemetry(ev.detail, 'phase');
      break;

    case 'protocol_state':
      if (!ev.protocol) state.strictBlind = false;
      state.activeProtocol = ev.protocol || null;
      renderHeaderAndConsole();
      renderNodesAndInspector();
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

    case 'ledger_update':
      state.decisionLedger = ev.ledger || null;
      renderDecisionLedger();
      if (ev.ledger) {
        pushTelemetry(`决策账本已更新（共识 ${ev.ledger.consensus?.length || 0} / 分歧 ${ev.ledger.disagreements?.length || 0}）`);
      }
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
      toast(`📤 已向 ${ev.agentName} 投递纸条（${modeHint}）`);
      pushTelemetry(`📤 步间信箱 → ${ev.agentName} (${ev.fromName}): ${ev.preview} [${modeHint}]`, 'pass');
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
      toast(`📬 ${ev.agentName} Hook 已转交新消息`);
      pushTelemetry(`📬 ${ev.agentName} Hook 已转交 ${count} 条消息（待回合确认完成）`, 'phase');
      break;
    }

    case 'inbox_status': {
      const stateLabel = ev.deliveryState === 'delivery_unknown' ? '投递结果不明，请核对后决定是否补发' :
        ev.deliveryState === 'followup_started'
          ? '🔄 正在接力处理未读消息'
          : ev.deliveryState === 'turn_completed'
            ? '✅ 对应回合已完成'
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
  const es = new EventSource('/api/events?compact=1');
  es.onopen = () => {
    el.sseLed.className = 'led led-green';
  };
  es.onerror = () => {
    el.sseLed.className = 'led led-red led-pulse';
  };
  es.onmessage = (msg) => {
    try {
      const ev = JSON.parse(msg.data);
      if (ev.type === 'state_patch' && (ev.state.sessionId !== state.sessionId ||
          ev.count !== state.messages.length || ev.lastId !== state.messages.at(-1)?.id)) {
        es.close();
        connectSse();
        return;
      }
      handleWireEvent(ev);
    } catch {
      // ignore keepalive
    }
  };
}
