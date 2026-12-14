import {
  bindComposerEvents,
  closeAllPopovers,
  initComposer,
  insertIntoComposer,
  openEffortPopover,
  setComposerMode,
  setComposerQuote,
  updatePrimaryButton,
} from './modules/composer.js';
import {
  bindInspectorEvents,
  initInspector,
  renderNodesAndInspector,
  restoreLayout,
  runDoctorCheck,
} from './modules/inspector.js';
import { connectSse } from './modules/sse.js';
import { bindStudioEvents, closeNodeStudio, initStudio, openNodeStudio } from './modules/studio.js';
import {
  bindTimelineEvents,
  initTimeline,
  renderContextRibbon,
  setTokenPopoverOpen,
  toggleTimelineSearch,
} from './modules/timeline.js';

initTimeline({
  setComposerMode,
  updatePrimaryButton,
  renderNodesAndInspector,
  insertIntoComposer,
  setComposerQuote,
});

initInspector({
  openNodeStudio,
  openEffortPopover,
});

initComposer({
  openNodeStudio,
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

restoreLayout();
connectSse();
void runDoctorCheck(true);
