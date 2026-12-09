const STATUS_ICONS = {
  pending: '○',
  running: '◉',
  done: '✓',
  failed: '✕',
};

const TOOL_LABELS = {
  search: 'search (Google Search grounding)',
  writer: 'writer',
  summarizer: 'summarizer',
};

const state = {
  maxGoalLength: 500,
  minGoalLength: 3,
  isRunning: false,
  abortController: null,
  steps: [],
  expandedStepIds: new Set(),
  collapsedStepIds: new Set(),
  finalOutput: '',
};

const elements = {
  cfgPlanner: document.getElementById('cfg-planner'),
  cfgFast: document.getElementById('cfg-fast'),
  cfgQuality: document.getElementById('cfg-quality'),
  cfgFallback: document.getElementById('cfg-fallback'),
  apiStatus: document.getElementById('api-key-status'),
  goalForm: document.getElementById('goal-form'),
  goalInput: document.getElementById('goal-input'),
  maxGoalChars: document.getElementById('max-goal-chars'),
  charCount: document.getElementById('goal-char-count'),
  goalError: document.getElementById('goal-error'),
  runBtn: document.getElementById('run-btn'),
  cancelBtn: document.getElementById('cancel-btn'),
  clearBtn: document.getElementById('clear-btn'),
  pipelineSection: document.getElementById('pipeline-section'),
  stepSummaryCount: document.getElementById('step-summary-count'),
  liveStatus: document.getElementById('live-status'),
  runError: document.getElementById('run-error'),
  plannerMeta: document.getElementById('planner-meta'),
  stepsList: document.getElementById('steps-list'),
  finalSection: document.getElementById('final-section'),
  finalOutput: document.getElementById('final-output'),
  finalSources: document.getElementById('final-sources'),
  copyBtn: document.getElementById('copy-btn'),
  copyStatus: document.getElementById('copy-status'),
  exampleButtons: Array.from(document.querySelectorAll('.btn-example')),
};

function setError(targetEl, message) {
  if (!message) {
    targetEl.textContent = '';
    targetEl.hidden = true;
    return;
  }
  targetEl.textContent = message;
  targetEl.hidden = false;
}

function updateCharCounter() {
  const length = elements.goalInput.value.trim().length;
  const max = state.maxGoalLength;
  elements.charCount.textContent = `${length} / ${max} characters`;
  elements.charCount.classList.remove('limit-warning', 'limit-exceeded');

  if (length > max) {
    elements.charCount.classList.add('limit-exceeded');
    elements.goalInput.setAttribute('aria-invalid', 'true');
  } else {
    elements.goalInput.removeAttribute('aria-invalid');
    if (length >= Math.floor(max * 0.85)) {
      elements.charCount.classList.add('limit-warning');
    }
  }
}

function validateGoalInput() {
  const trimmed = elements.goalInput.value.trim();
  if (!trimmed) {
    setError(elements.goalError, 'Please enter a goal before running the agent.');
    elements.goalInput.setAttribute('aria-invalid', 'true');
    elements.goalInput.focus();
    return null;
  }
  if (trimmed.length < state.minGoalLength) {
    setError(
      elements.goalError,
      `Goal must be at least ${state.minGoalLength} characters long.`
    );
    elements.goalInput.setAttribute('aria-invalid', 'true');
    elements.goalInput.focus();
    return null;
  }
  if (trimmed.length > state.maxGoalLength) {
    setError(
      elements.goalError,
      `Goal must be ${state.maxGoalLength} characters or fewer (currently ${trimmed.length}).`
    );
    elements.goalInput.setAttribute('aria-invalid', 'true');
    elements.goalInput.focus();
    return null;
  }

  setError(elements.goalError, '');
  elements.goalInput.removeAttribute('aria-invalid');
  return trimmed;
}

function setRunningState(running) {
  state.isRunning = running;
  elements.runBtn.disabled = running;
  elements.goalInput.readOnly = running;
  elements.cancelBtn.hidden = !running;
  elements.clearBtn.disabled = running;
  elements.exampleButtons.forEach((btn) => {
    btn.disabled = running;
  });
  elements.pipelineSection.setAttribute('aria-busy', running ? 'true' : 'false');
}

function createTextElement(tag, className, text) {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
  }
  el.textContent = text;
  return el;
}

function renderSourcesList(sources) {
  const ul = document.createElement('ul');
  ul.className = 'sources-list';
  for (const src of sources) {
    if (!src?.url || !/^https?:\/\//i.test(src.url)) {
      continue;
    }
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = src.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = src.title || src.url;
    li.appendChild(link);
    ul.appendChild(li);
  }
  return ul;
}

function updateStepSummaryBadge() {
  if (!state.steps.length) {
    elements.stepSummaryCount.textContent = '';
    return;
  }
  const doneCount = state.steps.filter((s) => s.status === 'done').length;
  const failedCount = state.steps.filter((s) => s.status === 'failed').length;
  const total = state.steps.length;
  const parts = [`${doneCount} / ${total} done`];
  if (failedCount > 0) {
    parts.push(`${failedCount} failed`);
  }
  elements.stepSummaryCount.textContent = parts.join(' • ');
}

function renderSteps() {
  const list = elements.stepsList;
  list.replaceChildren();
  updateStepSummaryBadge();

  for (const step of state.steps) {
    const li = document.createElement('li');
    const article = document.createElement('article');
    article.className = 'step-card';
    article.dataset.status = step.status;
    article.setAttribute('aria-labelledby', `title-${step.id}`);

    // Header
    const header = document.createElement('div');
    header.className = 'step-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'step-title-wrap';
    titleWrap.appendChild(createTextElement('span', 'step-number', `#${step.stepNumber}`));
    const titleEl = createTextElement('h3', 'step-title', step.title);
    titleEl.id = `title-${step.id}`;
    titleWrap.appendChild(titleEl);
    if (step.isReplanned) {
      titleWrap.appendChild(createTextElement('span', 'replanned-tag', 'Re-planned'));
    }

    const statusPill = createTextElement(
      'span',
      'status-pill',
      `${STATUS_ICONS[step.status] || '○'} ${step.status}`
    );
    statusPill.dataset.status = step.status;
    statusPill.setAttribute('aria-label', `Step ${step.stepNumber} status: ${step.status}`);

    header.append(titleWrap, statusPill);
    article.appendChild(header);

    // Routing metadata: Tool picked, Model used, Why
    const dl = document.createElement('dl');
    dl.className = 'routing-dl';

    const toolGroup = document.createElement('div');
    toolGroup.appendChild(createTextElement('dt', '', 'Tool Picked'));
    const toolDd = document.createElement('dd');
    toolDd.appendChild(
      createTextElement('span', 'mono-tag', TOOL_LABELS[step.tool] || step.tool)
    );
    toolGroup.appendChild(toolDd);

    const modelGroup = document.createElement('div');
    modelGroup.appendChild(createTextElement('dt', '', 'Model Used'));
    const modelDd = document.createElement('dd');
    modelDd.appendChild(createTextElement('span', 'mono-tag', step.model));
    if (step.fallbackUsed) {
      modelDd.appendChild(createTextElement('span', 'fallback-tag', 'Fallback'));
    } else if (step.attempts > 1) {
      modelDd.appendChild(createTextElement('span', 'fallback-tag', 'Retried'));
    }
    modelGroup.appendChild(modelDd);

    const whyGroup = document.createElement('div');
    whyGroup.className = 'routing-item-full';
    whyGroup.appendChild(createTextElement('dt', '', 'Why'));
    whyGroup.appendChild(createTextElement('dd', '', step.why || step.toolReason));

    dl.append(toolGroup, modelGroup, whyGroup);
    article.appendChild(dl);

    if (step.statusDetail) {
      const detailLine = step.durationMs
        ? `${step.statusDetail} (${(step.durationMs / 1000).toFixed(2)}s)`
        : step.statusDetail;
      article.appendChild(createTextElement('p', 'step-status-detail', detailLine));
    }

    if (step.error) {
      article.appendChild(createTextElement('p', 'error-banner', `Error: ${step.error}`));
    }

    // Expandable details drawer (keyboard accessible + arrow key navigation across toggles)
    const autoExpand = (step.status === 'done' || step.status === 'failed') && !state.collapsedStepIds.has(step.id);
    const isExpanded = state.expandedStepIds.has(step.id) || autoExpand;
    const detailsId = `details-${step.id}`;

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'step-toggle';
    toggleBtn.setAttribute('aria-expanded', String(isExpanded));
    toggleBtn.setAttribute('aria-controls', detailsId);
    toggleBtn.dataset.stepId = step.id;
    toggleBtn.appendChild(
      createTextElement('span', '', isExpanded ? 'Hide step details & output' : 'Show step details & output')
    );
    toggleBtn.appendChild(createTextElement('span', '', isExpanded ? '▲' : '▼'));

    const detailsBox = document.createElement('div');
    detailsBox.id = detailsId;
    detailsBox.className = 'step-details';
    detailsBox.hidden = !isExpanded;

    toggleBtn.addEventListener('click', () => {
      const currentlyExpanded = toggleBtn.getAttribute('aria-expanded') === 'true';
      const nextExpanded = !currentlyExpanded;
      if (nextExpanded) {
        state.expandedStepIds.add(step.id);
        state.collapsedStepIds.delete(step.id);
      } else {
        state.expandedStepIds.delete(step.id);
        state.collapsedStepIds.add(step.id);
      }
      toggleBtn.setAttribute('aria-expanded', String(nextExpanded));
      toggleBtn.firstElementChild.textContent = nextExpanded
        ? 'Hide step details & output'
        : 'Show step details & output';
      toggleBtn.lastElementChild.textContent = nextExpanded ? '▲' : '▼';
      detailsBox.hidden = !nextExpanded;
    });

    const instructionBlock = document.createElement('div');
    instructionBlock.className = 'detail-block';
    instructionBlock.appendChild(createTextElement('h4', '', 'Step Instruction'));
    instructionBlock.appendChild(createTextElement('p', 'detail-text', step.instruction));
    detailsBox.appendChild(instructionBlock);

    if (Array.isArray(step.searchQueries) && step.searchQueries.length > 0) {
      const qBlock = document.createElement('div');
      qBlock.className = 'detail-block';
      qBlock.appendChild(createTextElement('h4', '', 'Google Search Queries'));
      qBlock.appendChild(createTextElement('p', 'detail-text', step.searchQueries.join(' • ')));
      detailsBox.appendChild(qBlock);
    }

    if (step.output) {
      const outBlock = document.createElement('div');
      outBlock.className = 'detail-block';
      outBlock.appendChild(createTextElement('h4', '', 'Step Output'));
      outBlock.appendChild(createTextElement('div', 'detail-text', step.output));
      detailsBox.appendChild(outBlock);
    }

    if (Array.isArray(step.sources) && step.sources.length > 0) {
      const srcBlock = document.createElement('div');
      srcBlock.className = 'detail-block';
      srcBlock.appendChild(createTextElement('h4', '', 'Grounded Sources'));
      srcBlock.appendChild(renderSourcesList(step.sources));
      detailsBox.appendChild(srcBlock);
    }

    article.append(toggleBtn, detailsBox);
    li.appendChild(article);
    list.appendChild(li);
  }
}

function upsertStep(updatedStep) {
  const index = state.steps.findIndex((s) => s.id === updatedStep.id);
  if (index >= 0) {
    state.steps[index] = updatedStep;
  } else {
    state.steps.push(updatedStep);
  }
  renderSteps();
}

function renderFinalResult(payload) {
  if (!payload.finalOutput) {
    return;
  }
  state.finalOutput = payload.finalOutput;
  elements.finalOutput.textContent = payload.finalOutput;
  elements.finalSection.hidden = false;

  // Gather unique sources across all completed steps
  const allSources = [];
  const seenUrls = new Set();
  for (const step of payload.steps || state.steps) {
    for (const src of step.sources || []) {
      if (src?.url && !seenUrls.has(src.url)) {
        seenUrls.add(src.url);
        allSources.push(src);
      }
    }
  }

  elements.finalSources.replaceChildren();
  if (allSources.length > 0) {
    elements.finalSources.appendChild(
      createTextElement('h3', '', 'Sources Grounded via Google Search')
    );
    elements.finalSources.appendChild(renderSourcesList(allSources));
    elements.finalSources.hidden = false;
  } else {
    elements.finalSources.hidden = true;
  }
}

function handleSseEvent(eventName, data) {
  switch (eventName) {
    case 'planning_started': {
      elements.liveStatus.textContent = `Planning goal into 3–5 structured steps using ${data.model}…`;
      break;
    }
    case 'planning_status': {
      elements.liveStatus.textContent = data.message || 'Retrying or falling back during planning…';
      break;
    }
    case 'plan_created': {
      state.steps = data.steps || [];
      elements.plannerMeta.hidden = false;
      elements.plannerMeta.replaceChildren();
      const summary = document.createElement('p');
      summary.style.margin = '0';
      const strong = createTextElement('strong', '', 'Planner: ');
      const note = `${data.model} produced ${state.steps.length} sequential steps. ${data.modelReason || ''}`;
      summary.append(strong, document.createTextNode(note));
      elements.plannerMeta.appendChild(summary);
      elements.liveStatus.textContent = `Plan ready (${state.steps.length} steps). Executing step 1…`;
      renderSteps();
      break;
    }
    case 'step_updated': {
      upsertStep(data);
      const total = state.steps.length;
      if (data.status === 'running') {
        elements.liveStatus.textContent = `Running step ${data.stepNumber} of ${total} (${data.tool} via ${data.model}): ${data.title}`;
      } else if (data.status === 'done') {
        elements.liveStatus.textContent = `Completed step ${data.stepNumber} of ${total}: ${data.title}`;
      } else if (data.status === 'failed') {
        elements.liveStatus.textContent = `Step ${data.stepNumber} failed: ${data.error || data.title}`;
      }
      break;
    }
    case 'replan_started': {
      elements.liveStatus.textContent = `Step "${data.failedStepTitle}" failed after retry & fallback. Re-planning remaining steps with ${data.model}…`;
      break;
    }
    case 'replan_created': {
      state.steps = data.steps || state.steps;
      elements.liveStatus.textContent = `Re-plan #${data.replanNumber} created by ${data.plannerModel}. Continuing execution…`;
      renderSteps();
      break;
    }
    case 'run_completed': {
      if (data.steps && data.steps.length > 0) {
        state.steps = data.steps;
        renderSteps();
      }
      if (data.status === 'done') {
        const seconds = data.totalDurationMs ? ` in ${(data.totalDurationMs / 1000).toFixed(1)}s` : '';
        elements.liveStatus.textContent = `Completed all steps successfully${seconds}.`;
        renderFinalResult(data);
      } else {
        setError(elements.runError, data.error || 'Run failed.');
        elements.liveStatus.textContent = 'Run stopped due to failure.';
        if (data.finalOutput) {
          renderFinalResult(data);
        }
      }
      break;
    }
    default:
      break;
  }
}

async function consumeSseStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });

    let separatorIndex = buffer.indexOf('\n\n');
    while (separatorIndex !== -1) {
      const rawBlock = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);

      let eventName = 'message';
      const dataLines = [];

      for (const line of rawBlock.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) {
          continue;
        }
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length > 0) {
        try {
          const parsed = JSON.parse(dataLines.join('\n'));
          handleSseEvent(eventName, parsed);
        } catch {
          // Ignore malformed event chunks
        }
      }

      separatorIndex = buffer.indexOf('\n\n');
    }
  }
}

async function runAgent(goal) {
  state.steps = [];
  state.expandedStepIds.clear();
  state.collapsedStepIds.clear();
  state.finalOutput = '';
  renderSteps();
  elements.plannerMeta.hidden = true;
  elements.finalSection.hidden = true;
  elements.copyStatus.textContent = '';
  setError(elements.runError, '');

  const controller = new AbortController();
  state.abortController = controller;
  setRunningState(true);
  elements.liveStatus.textContent = 'Submitting goal to TaskRouter Agent…';

  try {
    const response = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let errMsg = `Request failed (${response.status}).`;
      try {
        const body = await response.json();
        if (body?.error) {
          errMsg = body.error;
        }
      } catch {
        // fallback message
      }
      setError(elements.runError, errMsg);
      elements.liveStatus.textContent = 'Unable to start run.';
      return;
    }

    await consumeSseStream(response);
  } catch (error) {
    if (error.name === 'AbortError') {
      elements.liveStatus.textContent = 'Run canceled by user.';
    } else {
      setError(elements.runError, error.message || 'Network connection error.');
      elements.liveStatus.textContent = 'Run failed due to network error.';
    }
  } finally {
    state.abortController = null;
    setRunningState(false);
  }
}

async function loadServerConfig() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) {
      throw new Error('Could not load config');
    }
    const cfg = await res.json();
    state.maxGoalLength = cfg.maxGoalLength || 500;
    state.minGoalLength = cfg.minGoalLength || 3;

    elements.goalInput.maxLength = state.maxGoalLength;
    elements.maxGoalChars.textContent = String(state.maxGoalLength);
    elements.cfgPlanner.textContent = cfg.models?.planner || '-';
    elements.cfgFast.textContent = cfg.models?.fast || '-';
    elements.cfgQuality.textContent = cfg.models?.quality || '-';
    elements.cfgFallback.textContent = cfg.models?.fallback || '-';

    if (cfg.apiKeyConfigured) {
      elements.apiStatus.textContent = 'API key detected on server — ready to run.';
      elements.apiStatus.classList.add('ready');
    } else {
      elements.apiStatus.textContent =
        'GEMINI_API_KEY not set on server. Configure .env before running live requests.';
      elements.apiStatus.classList.add('missing');
    }
    updateCharCounter();
  } catch {
    elements.apiStatus.textContent = 'Unable to fetch server configuration.';
    elements.apiStatus.classList.add('missing');
  }
}

function setupEventListeners() {
  elements.goalInput.addEventListener('input', () => {
    updateCharCounter();
    if (!elements.goalError.hidden) {
      setError(elements.goalError, '');
    }
  });

  elements.goalInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!state.isRunning) {
        elements.goalForm.requestSubmit();
      }
    }
  });

  elements.goalForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.isRunning) {
      return;
    }
    const validGoal = validateGoalInput();
    if (validGoal) {
      runAgent(validGoal);
    }
  });

  elements.cancelBtn.addEventListener('click', () => {
    state.abortController?.abort();
  });

  elements.clearBtn.addEventListener('click', () => {
    if (state.isRunning) {
      return;
    }
    elements.goalInput.value = '';
    setError(elements.goalError, '');
    setError(elements.runError, '');
    state.steps = [];
    state.expandedStepIds.clear();
    state.collapsedStepIds.clear();
    state.finalOutput = '';
    elements.plannerMeta.hidden = true;
    elements.finalSection.hidden = true;
    elements.liveStatus.textContent = 'Ready. Submit a goal to generate a plan and stream step execution.';
    updateCharCounter();
    renderSteps();
    elements.goalInput.focus();
  });

  elements.exampleButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.isRunning) {
        return;
      }
      elements.goalInput.value = btn.dataset.goal || '';
      setError(elements.goalError, '');
      updateCharCounter();
      elements.goalInput.focus();
    });
  });

  elements.copyBtn.addEventListener('click', async () => {
    if (!state.finalOutput) {
      return;
    }
    try {
      await navigator.clipboard.writeText(state.finalOutput);
      elements.copyStatus.textContent = 'Copied to clipboard.';
    } catch {
      elements.copyStatus.textContent = 'Copy unavailable; select text manually.';
    }
  });

  // Keyboard arrow navigation between step toggles inside the step list
  elements.stepsList.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      return;
    }
    const target = event.target;
    if (!target || !target.classList.contains('step-toggle')) {
      return;
    }
    const toggles = Array.from(elements.stepsList.querySelectorAll('.step-toggle'));
    const currentIndex = toggles.indexOf(target);
    if (currentIndex === -1 || toggles.length === 0) {
      return;
    }
    event.preventDefault();
    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % toggles.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + toggles.length) % toggles.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = toggles.length - 1;
    }
    toggles[nextIndex].focus();
  });
}

setupEventListeners();
loadServerConfig();
