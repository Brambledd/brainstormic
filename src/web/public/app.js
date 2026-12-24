import {
  bindComposerEvents,
  closeAllPopovers,
  initComposer,
  insertIntoComposer,
  openBriefPopover,
  openEffortPopover,
  openHealthPopover,
  openMembersPopover,
  setComposerMode,
  setComposerQuote,
  updatePrimaryButton,
  updateRoomMembers,
} from './modules/composer.js';
import {
  bindGitEvents,
  initGitPanel,
  openGitPanel,
  openTurnSnapshot,
  reportGitPresence,
} from './modules/git-panel.js';
import {
  bindInspectorEvents,
  initInspector,
  openInspectorTab,
  renderNodesAndInspector,
  restoreLayout,
  runDoctorCheck,
  setRightPanelMode,
} from './modules/inspector.js';
import { connectSse } from './modules/sse.js';
import { bindLineageMapEvents } from './modules/lineage-map.js';
import { openWorkflow, openWorkflowRun } from './modules/workflow.js';
import { getRoomAgents, state, toast } from './modules/state.js';
import { bindStudioEvents, closeNodeStudio, initStudio, openNodeStudio, openRolePresets } from './modules/studio.js';
import {
  bindTimelineEvents,
  initTimeline,
  renderContextRibbon,
  setTokenPopoverOpen,
  toggleTimelineSearch,
  triggerCheckpointRollback,
} from './modules/timeline.js';

async function ensureAgentInRoom(agentId) {
  const allAgents = state.config?.agents || [];
  const target = allAgents.find((a) => a.id === agentId);
  if (!target) {
    toast('该智能体已从全局配置中删除', 'error');
    return false;
  }
  const current = new Set(getRoomAgents().map((a) => a.id));
  if (current.has(agentId)) return true;
  current.add(agentId);
  const ordered = allAgents.map((a) => a.id).filter((id) => current.has(id));
  try {
    await updateRoomMembers(ordered);
    toast(`已将「${target.name}」重新加入当前讨论室`);
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

initGitPanel({
  setRightPanelMode,
  setComposerQuote,
  insertIntoComposer,
  triggerCheckpointRollback,
});

initTimeline({
  openWorkflowRun,
  setComposerMode,
  updatePrimaryButton,
  renderNodesAndInspector,
  insertIntoComposer,
  setComposerQuote,
  openMembersPopover,
  openBriefPopover,
  openNodeStudio,
  ensureAgentInRoom,
  openTurnSnapshot,
  openGitPanel: () => openGitPanel('repo'),
});

initInspector({
  openNodeStudio,
  openEffortPopover,
  openHealthPopover,
  insertIntoComposer,
  onRightModeChange: (next, prev) => {
    if (prev === 'git' && next !== 'git') void reportGitPresence(false);
  },
});

initComposer({
  openWorkflow,
  openNodeStudio,
  openRolePresets,
  openGitPanel: () => openGitPanel('repo'),
  openInspectorTab,
  renderContextRibbon,
  setTokenPopoverOpen,
  closeNodeStudio,
  toggleTimelineSearch,
});

initStudio({
  closeAllPopovers,
  runDoctorCheck,
});

bindTimelineEvents();
bindInspectorEvents();
bindComposerEvents();
bindStudioEvents();
bindLineageMapEvents();
document.getElementById('btn-workflows').addEventListener('click', () => {
  closeAllPopovers();
  openWorkflow();
});
bindGitEvents();

restoreLayout();
connectSse();
