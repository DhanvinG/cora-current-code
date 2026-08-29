console.log("[background] service worker loaded");

importScripts(
  "prompts.js",
  "urlProfiles.js",
  "personalizationMemory.js",
  "argumentResolver.js",
  "llmClient.js",
  "realtimeBridge.js"
);

const MSG_TYPES = {
  START_AGENT: "START_AGENT",
  OBSERVE_SHOW: "OBSERVE_SHOW",
  OBSERVE_HIDE: "OBSERVE_HIDE",
  EXEC_ACTION: "EXEC_ACTION",
  DEBUG_LOG: "DEBUG_LOG",
};

const MAX_STEPS = 30;
const MAX_CONSECUTIVE_SCROLLS = 6;
const POST_ACTION_DELAY_MS = 250;
const MAX_REPEATED_CLICK_REJECTIONS = 2;
const MAX_HISTORY_ENTRIES = 5;
const MAX_ACTION_HISTORY_ENTRIES = 100;
const MAX_SCRATCHPAD_LENGTH = 1800;
const MAX_CONTROLLER_FAILURES = 3;
const WORKER_FAILURE_POLICIES = Object.freeze({
  authentication: Object.freeze({ retryable: false, maxFailures: 1, delayMs: 0 }),
  permission: Object.freeze({ retryable: false, maxFailures: 1, delayMs: 0 }),
  model_contract: Object.freeze({ retryable: false, maxFailures: 2, delayMs: 0 }),
  invalid_input: Object.freeze({ retryable: false, maxFailures: 1, delayMs: 0 }),
  rate_limit: Object.freeze({ retryable: true, maxFailures: 3, delayMs: 500 }),
  network: Object.freeze({ retryable: true, maxFailures: 3, delayMs: 500 }),
  upstream: Object.freeze({ retryable: true, maxFailures: 3, delayMs: 500 }),
  browser_action: Object.freeze({ retryable: true, maxFailures: MAX_CONTROLLER_FAILURES, delayMs: 250 }),
  worker_validation: Object.freeze({ retryable: true, maxFailures: 2, delayMs: 250 }),
});
// Exact worker-request replay is reserved for the diagnosed intermittent authorization case.
// These delays affect only failed calls; successful calls take the normal zero-retry path.
const TRANSIENT_AUTH_EXACT_RETRY_DELAYS_MS = Object.freeze([25, 50]);
// Orchestrator initialization and mutation are side-effect free until their response is accepted,
// so one exact replay is safe. Keep this bounded: persistent authorization/configuration failures
// must surface instead of turning into a retry loop.
const ORCHESTRATOR_EXACT_RETRY_DELAYS_MS = Object.freeze([25]);
const DEBUG_CONTROLLER = true;
const DEBUG_STRING_LIMIT = 500;
const DEBUG_ARRAY_LIMIT = 12;
const DEBUG_DEPTH_LIMIT = 8;
const MAX_DELIVERY_SOURCES = 10;
const MAX_EVIDENCE_STALL_ATTEMPTS = 3;
const MAX_EVIDENCE_NO_PROGRESS_STEPS = 3;
const MAX_NO_PROGRESS_SCROLLS = 3;
const INTERRUPT_ACTION_GATE_POLL_MS = 25;
const INTERRUPT_ACTION_GATE_TIMEOUT_MS = 30000;
const MANUAL_OVERLAY_REFRESH_SCHEDULE_MS = [150, 400, 800, 1400];
let isAgentRunning = false;
let activeAgentTabId = null;
let activeAgentMode = null;
let activeAgentRunToken = 0;
let manualOverlayMode = false;
let manualOverlayTabId = null;
let manualOverlayRefreshToken = 0;
let manualOverlayFollowUntil = 0;
const voiceState = {
  sessionActive: false,
  processingActive: false,
  listeningActive: false,
  captureMode: null,
  sessionTabId: null,
  targetTabId: null,
};
let pendingUserReplyResolver = null;
const sessionState = new Map(); // per-tab state

const SUMMARIZE_ENDPOINT = "http://localhost:8000/summarize"; // placeholder; adjust as needed
const INTENT_ENDPOINT = "http://localhost:8000/intent"; // simple command intent classifier

// TODO: Stage 2 - wire wake-word/ASR via offscreen page when ready.

const SPOKEN_NUMBER_UNITS = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};
const SPOKEN_NUMBER_TENS = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

function normalizeQuestionKey(q = "") {
  return q.toLowerCase().trim();
}

async function autoAnswerAskUser(question = "", askCache = null) {
  const key = normalizeQuestionKey(question);
  if (askCache && askCache[key]) return askCache[key];

  const context = await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(question || "");
  const values = Object.values(context || {});
  const auto = values.length === 1 ? values[0] : null;
  if (auto !== null && auto !== undefined) {
    const text = Array.isArray(auto) ? auto.join(", ") : String(auto);
    if (askCache) askCache[key] = text;
    return text;
  }

  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextNonTaskAgentRunToken() {
  activeAgentRunToken += 1;
  return activeAgentRunToken;
}

function invalidateNonTaskAgentRuns() {
  activeAgentRunToken += 1;
  return activeAgentRunToken;
}

function isCurrentNonTaskAgentRun(runToken) {
  return typeof runToken === "number" && activeAgentRunToken === runToken;
}

function shouldStopNonTaskAgentRun(runToken) {
  return typeof runToken === "number" && activeAgentRunToken !== runToken;
}

function hasComplexAgentMarker(text = "") {
  return /\band\b/i.test(text || "");
}

function isLatchedWakeExitPhrase(text = "") {
  const normalized = String(text || "").toLowerCase().trim().replace(/[.!?,]+$/g, "");
  if (!normalized) return false;
  return (
    normalized === "thanks" ||
    normalized === "thank you" ||
    normalized === "thanks cora" ||
    normalized === "thank you cora" ||
    normalized === "ok thanks" ||
    normalized === "okay thanks"
  );
}

function getVoiceStateTargetTabId(preferredTabId = null) {
  if (typeof preferredTabId === "number") return preferredTabId;
  if (typeof voiceState.targetTabId === "number") return voiceState.targetTabId;
  if (typeof voiceState.sessionTabId === "number") return voiceState.sessionTabId;
  if (typeof activeAgentTabId === "number") return activeAgentTabId;
  return null;
}

function getVoiceStateSnapshotForTab(tabId = null) {
  const targetTabId = getVoiceStateTargetTabId();
  if (typeof targetTabId !== "number" || typeof tabId !== "number" || tabId !== targetTabId) {
    return {
      sessionActive: false,
      processingActive: false,
      listeningActive: false,
      captureMode: null,
    };
  }

  return {
    sessionActive: !!voiceState.sessionActive,
    processingActive: !!voiceState.processingActive,
    listeningActive: !!voiceState.listeningActive,
    captureMode: voiceState.captureMode || null,
  };
}

function broadcastVoiceState(preferredTabId = null) {
  const targetTabId = getVoiceStateTargetTabId(preferredTabId);
  if (typeof targetTabId !== "number") return;
  fireAndForgetTabMessage(
    targetTabId,
    {
      type: "UI_VOICE_STATE",
      ...getVoiceStateSnapshotForTab(targetTabId),
    },
    0
  );
}

function updateVoiceState(patch = {}, preferredTabId = null) {
  Object.assign(voiceState, patch);
  if (typeof preferredTabId === "number") {
    voiceState.targetTabId = preferredTabId;
  }
  if (!voiceState.sessionActive) {
    voiceState.sessionTabId = null;
  }
  if (!voiceState.listeningActive) {
    voiceState.captureMode = null;
  }
  if (voiceState.sessionActive && typeof voiceState.sessionTabId === "number") {
    voiceState.targetTabId = voiceState.sessionTabId;
  }
  if (!voiceState.sessionActive && !voiceState.processingActive && !voiceState.listeningActive) {
    voiceState.targetTabId = null;
  }
  broadcastVoiceState(preferredTabId);
}

function beginSimpleListening(tabId) {
  updateVoiceState(
    {
      sessionActive: false,
      processingActive: false,
      listeningActive: true,
      captureMode: "simple",
      sessionTabId: null,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function pauseSimpleListening(tabId) {
  updateVoiceState(
    {
      sessionActive: false,
      processingActive: false,
      listeningActive: false,
      captureMode: null,
      sessionTabId: null,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function beginSessionListening(tabId) {
  updateVoiceState(
    {
      sessionActive: true,
      processingActive: false,
      listeningActive: true,
      captureMode: "session",
      sessionTabId: typeof tabId === "number" ? tabId : voiceState.sessionTabId,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function pauseSessionListening(tabId) {
  updateVoiceState(
    {
      sessionActive: true,
      processingActive: false,
      listeningActive: false,
      captureMode: null,
      sessionTabId: typeof tabId === "number" ? tabId : voiceState.sessionTabId,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function beginSessionProcessing(tabId) {
  updateVoiceState(
    {
      sessionActive: true,
      processingActive: true,
      listeningActive: false,
      captureMode: null,
      sessionTabId: typeof tabId === "number" ? tabId : voiceState.sessionTabId,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function beginOneOffProcessing(tabId) {
  updateVoiceState(
    {
      sessionActive: false,
      processingActive: true,
      listeningActive: false,
      captureMode: null,
      sessionTabId: null,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function beginAgentWork(tabId) {
  if (typeof tabId !== "number") return;
  const belongsToSession =
    voiceState.sessionActive &&
    (typeof voiceState.sessionTabId !== "number" || voiceState.sessionTabId === tabId);
  if (belongsToSession) {
    beginSessionProcessing(tabId);
  } else {
    beginOneOffProcessing(tabId);
  }
}

function beginInterruptListening(tabId) {
  if (typeof tabId === "number") {
    const session = getOrCreateSession(tabId);
    if (session.taskState && !isTerminalTaskStatus(session.taskState.task_status)) {
      session.interruptPending = true;
      session.interruptStartedAt = Date.now();
      debugLog("task.interrupt.gate", {
        tab_id: tabId,
        task_id: session.taskState.task_id,
        state_revision: session.taskState.state_revision,
        pending: true,
      });
    }
  }
  updateVoiceState(
    {
      sessionActive: true,
      processingActive: false,
      listeningActive: true,
      captureMode: "interrupt",
      sessionTabId: typeof tabId === "number" ? tabId : voiceState.sessionTabId,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function beginQuestionListening(tabId) {
  updateVoiceState(
    {
      sessionActive: true,
      processingActive: false,
      listeningActive: true,
      captureMode: "question",
      sessionTabId: typeof tabId === "number" ? tabId : voiceState.sessionTabId,
      targetTabId: typeof tabId === "number" ? tabId : voiceState.targetTabId,
    },
    tabId
  );
}

function endVoiceSession(tabId = null) {
  updateVoiceState(
    {
      sessionActive: false,
      processingActive: false,
      listeningActive: false,
      captureMode: null,
      sessionTabId: null,
      targetTabId: typeof tabId === "number" ? tabId : null,
    },
    tabId
  );
}

function hasLatchedWakeForTab(tabId) {
  return !!voiceState.sessionActive && typeof tabId === "number" && voiceState.sessionTabId === tabId;
}

function markLatchedWakeSession(tabId) {
  if (typeof tabId !== "number") return;
  updateVoiceState(
    {
      sessionActive: true,
      processingActive: false,
      listeningActive: false,
      captureMode: null,
      sessionTabId: tabId,
      targetTabId: tabId,
    },
    tabId
  );
}

async function settleLatchedWakeSession(tabId) {
  if (!hasLatchedWakeForTab(tabId)) return;
  beginSessionListening(tabId);
}

async function clearLatchedWakeSession(tabId = null) {
  const targetTabId = typeof tabId === "number" ? tabId : voiceState.sessionTabId;
  endVoiceSession(targetTabId);
}

function finalizeSummaryVoiceState(tabId, keepSession = false) {
  if (typeof tabId !== "number") return;
  if (keepSession) {
    beginSessionListening(tabId);
  } else {
    endVoiceSession(tabId);
  }
  fireAndForgetTabMessage(tabId, { type: "UI_RESPONSE_DONE" }, 0);
}

function sanitizeDebugValue(value, key = "", depth = 0) {
  if (depth > DEBUG_DEPTH_LIMIT) {
    return "[max_depth]";
  }
  if (typeof value === "string") {
    const normalizedKey = key.toLowerCase();
    if (["usercontext", "user_context", "resolved_slots", "value", "answer", "body", "text_excerpt", "email", "recipient", "recipients", "to", "cc", "bcc"].includes(normalizedKey)) {
      return "[redacted]";
    }
    if (key === "screenshotDataUrl" || key === "screenshot_data_url") {
      return `[data_url length=${value.length}]`;
    }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) return "[redacted-email]";
    value = value.replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g, "[redacted-email]");
    if (/^https:\/\//i.test(value)) {
      try {
        const redactedUrl = new URL(value);
        for (const parameter of [...redactedUrl.searchParams.keys()]) redactedUrl.searchParams.set(parameter, "[redacted]");
        return redactedUrl.toString();
      } catch (_) {}
    }
    if (value.length > DEBUG_STRING_LIMIT) {
      return `${value.slice(0, DEBUG_STRING_LIMIT)}...[truncated ${value.length - DEBUG_STRING_LIMIT} chars]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    // Subgoal queues are controller-bounded and are the most useful structure during debugging.
    // Print every subgoal; keep the generic bound for noisier page/entity arrays.
    const arrayLimit = key === "subgoal_queue" ? value.length : DEBUG_ARRAY_LIMIT;
    const next = value.slice(0, arrayLimit).map((item) => sanitizeDebugValue(item, key, depth + 1));
    if (value.length > arrayLimit) {
      next.push(`[${value.length - arrayLimit} more items]`);
    }
    return next;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (["usercontext", "user_context", "resolved_slots"].includes(key.toLowerCase())) return "[redacted]";
  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    out[childKey] = sanitizeDebugValue(childValue, childKey, depth + 1);
  }
  return out;
}

function formatExpandedDebugLine(prefix, label, payload) {
  try {
    const encoded = JSON.stringify(payload, null, 2);
    return encoded === undefined ? `${prefix} ${label}` : `${prefix} ${label}\n${encoded}`;
  } catch (error) {
    return `${prefix} ${label}\n[debug payload could not be serialized: ${error?.message || error}]`;
  }
}

function debugLog(label, payload) {
  if (!DEBUG_CONTROLLER) return;
  if (payload === undefined) {
    console.log(`[debug] ${label}`);
    return;
  }
  const sanitized = sanitizeDebugValue(payload);
  console.log(formatExpandedDebugLine("[debug]", label, sanitized));
  const tabId = typeof sanitized?.tab_id === "number" ? sanitized.tab_id : activeAgentTabId;
  if (typeof tabId === "number") {
    mirrorDebugLogToPage(tabId, label, sanitized);
    fireAndForgetTabMessage(tabId, {
      type: MSG_TYPES.DEBUG_LOG,
      label,
      payload: sanitized,
      ts: new Date().toISOString(),
    }, 0);
  }
}

function mirrorDebugLogToPage(tabId, label, payload) {
  try {
    chrome.scripting.executeScript(
      {
        target: { tabId },
        world: "MAIN",
        args: [label, payload, new Date().toISOString()],
        func: (eventLabel, eventPayload, eventTimestamp) => {
          try {
            const entry = {
              label: eventLabel || "event",
              payload: eventPayload ?? null,
              ts: eventTimestamp,
            };

            const logs = Array.isArray(window.__CORA_DEBUG_LOGS) ? window.__CORA_DEBUG_LOGS : [];
            logs.push(entry);
            if (logs.length > 200) logs.splice(0, logs.length - 200);

            window.__CORA_DEBUG_LOGS = logs;
            window.__CORA_LAST_DEBUG_EVENT = entry;
            window.__CORA_DEBUG_STATE = window.__CORA_DEBUG_STATE || {};

            if (entry.payload && typeof entry.payload === "object") {
              if (entry.payload.task_state) {
                window.__CORA_LAST_TASK_STATE = entry.payload.task_state;
                window.__CORA_DEBUG_STATE.taskState = entry.payload.task_state;
                window.__CORA_DEBUG_STATE.subgoals = entry.payload.task_state.subgoal_queue || [];
              }

              if (entry.label === "worker.call.input") {
                window.__CORA_LAST_WORKER_INPUT = entry.payload.worker_input || entry.payload;
                window.__CORA_DEBUG_STATE.workerInput = window.__CORA_LAST_WORKER_INPUT;
              }

              if (entry.label === "worker.call.output") {
                window.__CORA_LAST_WORKER_OUTPUT = entry.payload.worker_output || entry.payload;
                window.__CORA_DEBUG_STATE.workerOutput = window.__CORA_LAST_WORKER_OUTPUT;
              }

              if (entry.label === "orchestrator.init.output") {
                window.__CORA_INITIAL_TASK_STATE = entry.payload.task_state || null;
              }

              if (entry.label === "task.mutation.result") {
                window.__CORA_LAST_MUTATION = entry.payload;
              }
            }

            let expandedPayload;
            try {
              expandedPayload = JSON.stringify(entry.payload ?? null, null, 2);
            } catch (error) {
              expandedPayload = `[debug payload could not be serialized: ${error?.message || error}]`;
            }
            console.log(`[cora-debug] ${entry.label}\n${expandedPayload}`);
          } catch (_) {}
        },
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch (_) {}
}

function debugTaskStateSnapshot(taskState) {
  if (!taskState) return null;
  return {
    task_id: taskState.task_id,
    goal: taskState.goal,
    state_revision: taskState.state_revision,
    task_status: taskState.task_status,
    active_subgoal_id: taskState.active_subgoal_id,
    subgoal_queue: taskState.subgoal_queue,
    memory: taskState.memory,
    resolved_slots: taskState.resolved_slots,
    last_step: taskState.last_step,
    history: taskState.history,
    pending_question: taskState.pending_question,
    error: taskState.error,
    change_log: taskState.change_log,
  };
}

function getOrCreateSession(tabId) {
  if (sessionState.has(tabId)) {
    return sessionState.get(tabId);
  }
  const session = {
    lastSummary: "",
    lastPageContext: "",
    lastUserReply: "",
    lastAction: null,
    lastStepNote: "",
    taskState: null,
    controllerRunId: 0,
    consecutiveFailures: 0,
    failureCounts: {},
    lastFailureCategory: null,
    workerDispatchCounter: 0,
    workerFallbackPending: null,
    actionHistory: [],
    askCache: {},
    announcedSubgoals: new Set(),
    observedUrls: new Set(),
    navigationAliases: new Map(),
    evidenceProgress: new Map(),
    pendingClickVerification: null,
    blockedClickActions: new Map(),
    pendingScrollVerification: null,
    managedScrollProgress: null,
    lastDeliveredTaskResult: null,
    interruptPending: false,
    interruptStartedAt: null,
  };
  sessionState.set(tabId, session);
  return session;
}

function getCurrentTaskState(tabId) {
  return getOrCreateSession(tabId).taskState || null;
}

function setCurrentTaskState(tabId, taskState) {
  const session = getOrCreateSession(tabId);
  session.taskState = taskState || null;
  return session.taskState;
}

function moveSessionState(fromTabId, toTabId) {
  if (fromTabId === toTabId) {
    return getOrCreateSession(fromTabId);
  }
  const session = getOrCreateSession(fromTabId);
  sessionState.delete(fromTabId);
  sessionState.set(toTabId, session);
  if (activeAgentTabId === fromTabId) {
    activeAgentTabId = toTabId;
  }
  if (voiceState.sessionTabId === fromTabId) {
    voiceState.sessionTabId = toTabId;
  }
  if (voiceState.targetTabId === fromTabId) {
    voiceState.targetTabId = toTabId;
  }
  return session;
}

function isTaskStateMode(mode) {
  return mode !== "baseline";
}

function isTerminalTaskStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function getCurrentSubgoal(taskState) {
  if (!taskState || !Array.isArray(taskState.subgoal_queue)) return null;
  return taskState.subgoal_queue.find((subgoal) => subgoal.id === taskState.active_subgoal_id) || null;
}

function appendHistory(taskState, summary) {
  if (!taskState || typeof summary !== "string") return;
  const trimmed = summary.trim();
  if (!trimmed) return;
  const nextHistory = Array.isArray(taskState.history) ? taskState.history.slice() : [];
  nextHistory.push(trimmed);
  taskState.history = nextHistory.slice(-MAX_HISTORY_ENTRIES);
}

function trimScratchpad(text = "") {
  const scratchpad = typeof text === "string" ? text : "";
  if (scratchpad.length <= MAX_SCRATCHPAD_LENGTH) return scratchpad;
  return scratchpad.slice(-MAX_SCRATCHPAD_LENGTH);
}

function nextEntityId(memory) {
  const entities = Array.isArray(memory?.entities) ? memory.entities : [];
  let maxId = 0;
  for (const entity of entities) {
    const match = typeof entity?.entity_id === "string" ? entity.entity_id.match(/^e_(\d+)$/) : null;
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isInteger(value) && value > maxId) {
      maxId = value;
    }
  }
  return `e_${maxId + 1}`;
}

function applyMemoryPatch(taskState, memoryPatch) {
  if (!taskState) return taskState;
  const validatedPatch = self.validateMemoryPatch(memoryPatch || {
    scratchpad_set: null,
    scratchpad_append: null,
    entity_add: [],
    entity_update: [],
    entity_remove: [],
  });
  debugLog("memory_patch.apply", {
    task_id: taskState.task_id,
    state_revision: taskState.state_revision,
    patch: validatedPatch,
  });

  if (!taskState.memory || typeof taskState.memory !== "object") {
    taskState.memory = { scratchpad: "", entities: [] };
  }
  if (!Array.isArray(taskState.memory.entities)) {
    taskState.memory.entities = [];
  }
  if (typeof taskState.memory.scratchpad !== "string") {
    taskState.memory.scratchpad = "";
  }

  if (validatedPatch.scratchpad_set !== null) {
    taskState.memory.scratchpad = validatedPatch.scratchpad_set;
  }
  if (validatedPatch.scratchpad_append) {
    const prefix = taskState.memory.scratchpad ? `${taskState.memory.scratchpad}\n` : "";
    taskState.memory.scratchpad = `${prefix}${validatedPatch.scratchpad_append}`;
  }

  for (const entity of validatedPatch.entity_add) {
    taskState.memory.entities.push({
      entity_id: nextEntityId(taskState.memory),
      type: entity.type,
      data: entity.data,
    });
  }

  for (const update of validatedPatch.entity_update) {
    const target = taskState.memory.entities.find((entity) => entity.entity_id === update.entity_id);
    if (!target) continue;
    const currentData = target.data && typeof target.data === "object" ? target.data : {};
    target.data = { ...currentData, ...update.data_patch };
  }

  if (validatedPatch.entity_remove.length) {
    const removedIds = new Set(validatedPatch.entity_remove);
    taskState.memory.entities = taskState.memory.entities.filter((entity) => !removedIds.has(entity.entity_id));
  }

  taskState.memory.scratchpad = trimScratchpad(taskState.memory.scratchpad);
  debugLog("memory_patch.result", {
    task_id: taskState.task_id,
    memory: taskState.memory,
  });
  return taskState;
}

function discardStaleWorkerOutput(taskState, workerOutput) {
  return !taskState || !workerOutput || workerOutput.state_revision !== taskState.state_revision;
}

function validateWorkerOutput(workerOutput, expectedRevision = null) {
  return self.validateWorkerOutput(workerOutput, expectedRevision);
}

function validateOrchestratorOutput(payload, operation) {
  if (operation === "initialize") {
    return self.validateInitialTaskState(payload);
  }
  return self.validateOrchestratorMutation(payload);
}

function buildPageContext(observation) {
  return {
    url: observation?.url || "",
    title: observation?.title || "",
    context_text: observation?.pageContext || "",
    elements: Array.isArray(observation?.elements) ? observation.elements : [],
    focused_element: observation?.focusedElement || null,
    selection_text: observation?.selectionText || "",
  };
}

function buildBrowserContext(observation) {
  if (!observation) return {};
  return {
    url: observation.url || "",
    title: observation.title || "",
    page_context: buildPageContext(observation),
  };
}

async function buildWorkerInput(taskState, observation) {
  const currentSubgoal = getCurrentSubgoal(taskState);
  const evidenceRestricted = dependencyEvidenceRequirements(taskState, currentSubgoal).size > 0;
  const userContext = await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(
    `${taskState.goal}\n${currentSubgoal?.objective || ""}`,
    currentSubgoal?.execution?.arguments || null
  );
  return {
    task_id: taskState.task_id,
    goal: taskState.goal,
    state_revision: taskState.state_revision,
    current_subgoal: currentSubgoal
      ? {
          id: currentSubgoal.id,
          objective: currentSubgoal.objective,
          execution_arguments: currentSubgoal.execution?.arguments || {},
        }
      : { id: "", objective: "", execution_arguments: {} },
    memory: {
      scratchpad: evidenceRestricted ? "" : (taskState.memory?.scratchpad || ""),
      entities: evidenceFilteredEntitiesForSubgoal(taskState, currentSubgoal),
    },
    resolved_slots: { ...(taskState.resolved_slots || {}) },
    user_context: userContext,
    last_step: {
      summary: evidenceRestricted ? "Grounded dependency evidence is available in memory entities." : (taskState.last_step?.summary || ""),
      action: evidenceRestricted ? null : (taskState.last_step?.action || null),
      result: evidenceRestricted ? null : (taskState.last_step?.result || null),
    },
    history: evidenceRestricted
      ? []
      : (Array.isArray(taskState.history) ? taskState.history.slice(-MAX_HISTORY_ENTRIES) : []),
    page_context: buildPageContext(observation),
    error: taskState.error || null,
    screenshot_data_url: observation?.screenshotDataUrl || "",
  };
}

async function buildOrchestratorInitInput(goalText, observation = null) {
  return {
    operation: "initialize",
    goal: goalText || "",
    browserContext: buildBrowserContext(observation),
    urlProfileCatalog: self.CoraUrlProfiles.getUrlProfileCatalog(),
    userContext: await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(goalText || ""),
  };
}

async function buildOrchestratorInterruptInput(taskState, userText, observation = null) {
  return {
    operation: "mutate",
    taskState,
    userText: userText || "",
    browserContext: buildBrowserContext(observation),
    urlProfileCatalog: self.CoraUrlProfiles.getUrlProfileCatalog(),
    userContext: await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(
      `${taskState?.goal || ""}\n${userText || ""}`,
      taskState?.subgoal_queue || null
    ),
  };
}

function updateTaskLastStep(taskState, action, summary, result) {
  if (!taskState) return;
  taskState.last_step = {
    action: action || null,
    summary: typeof summary === "string" ? summary.trim() : "",
    timestamp: new Date().toISOString(),
    result: result || null,
  };
}

function nextPendingSubgoal(taskState) {
  if (!taskState || !Array.isArray(taskState.subgoal_queue)) return null;
  return taskState.subgoal_queue.find((subgoal) => subgoal.status === "pending") || null;
}

function areDependenciesCompleted(taskState, subgoal) {
  const dependencyIds = Array.isArray(subgoal?.depends_on) ? subgoal.depends_on : [];
  return dependencyIds.every((dependencyId) =>
    taskState.subgoal_queue.find((candidate) => candidate.id === dependencyId)?.status === "completed"
  );
}

function nextRunnableSubgoal(taskState) {
  if (!taskState || !Array.isArray(taskState.subgoal_queue)) return null;
  return taskState.subgoal_queue.find((subgoal) => subgoal.status === "pending" && areDependenciesCompleted(taskState, subgoal)) || null;
}

function selectRunnableSubgoal(taskState) {
  const current = getCurrentSubgoal(taskState);
  if (current?.status === "pending" && areDependenciesCompleted(taskState, current)) return current;
  const next = nextRunnableSubgoal(taskState);
  if (next && taskState.active_subgoal_id !== next.id) {
    taskState.active_subgoal_id = next.id;
    taskState.state_revision += 1;
  }
  return next;
}

function advanceSubgoal(taskState) {
  if (!taskState) return null;
  const current = getCurrentSubgoal(taskState);
  if (current && current.status === "pending") {
    current.status = "completed";
  }

  // active_subgoal_id is the only active-subgoal source of truth. Status stays lifecycle-only.
  const next = nextRunnableSubgoal(taskState);
  if (next) {
    taskState.active_subgoal_id = next.id;
    taskState.state_revision += 1;
    return next;
  }

  if (nextPendingSubgoal(taskState)) {
    taskState.task_status = "failed";
    taskState.error = "blocked_dependency";
    return null;
  }

  taskState.task_status = "completed";
  return null;
}

function pickActiveSubgoalId(subgoalQueue, fallbackId = "") {
  if (!Array.isArray(subgoalQueue)) return fallbackId;
  const pending = subgoalQueue.find((subgoal) => subgoal.status === "pending");
  if (pending) return pending.id;
  const exact = subgoalQueue.find((subgoal) => subgoal.id === fallbackId);
  return exact ? exact.id : fallbackId;
}

function applyInterruptMutation(taskState, mutationResult, userText) {
  if (!taskState) {
    throw new Error("No task state available for mutation");
  }
  const validated = validateOrchestratorOutput(mutationResult, "mutate");
  enforceExplicitAmazonSorting(validated.subgoal_queue, taskState.subgoal_queue || [], userText);
  debugLog("task.mutation.request", {
    user_text: userText,
    before: debugTaskStateSnapshot(taskState),
    mutation: validated,
  });
  const completedSubgoals = Array.isArray(taskState.subgoal_queue)
    ? taskState.subgoal_queue.filter((subgoal) => subgoal.status === "completed")
    : [];
  const completedById = new Map(completedSubgoals.map((subgoal) => [subgoal.id, subgoal]));

  for (const subgoal of validated.subgoal_queue) {
    if (completedById.has(subgoal.id) && subgoal.status !== "completed") {
      throw new Error("Interrupt mutation cannot downgrade completed subgoals");
    }
  }

  const mergedQueue = [];
  for (const subgoal of taskState.subgoal_queue || []) {
    if (subgoal.status === "completed") {
      mergedQueue.push(subgoal);
    }
  }
  for (const subgoal of validated.subgoal_queue) {
    if (completedById.has(subgoal.id)) continue;
    mergedQueue.push(subgoal);
  }

  taskState.goal = validated.goal;
  taskState.subgoal_queue = mergedQueue;
  taskState.active_subgoal_id = pickActiveSubgoalId(mergedQueue, validated.active_subgoal_id || taskState.active_subgoal_id);
  taskState.pending_question = validated.pending_question || null;
  taskState.error = validated.error || null;
  // User interrupts change the meaning of the task, so the controller bumps state_revision here.
  taskState.state_revision += 1;
  taskState.change_log.push({
    revision: taskState.state_revision,
    user_text: userText || "",
    target_subgoal_id: taskState.active_subgoal_id,
  });
  if (taskState.pending_question) {
    taskState.task_status = "waiting_user";
  } else if (nextPendingSubgoal(taskState)) {
    taskState.task_status = "running";
  } else {
    taskState.task_status = "completed";
  }
  debugLog("task.mutation.result", debugTaskStateSnapshot(taskState));
  return taskState;
}

function resetControllerFailureState(session) {
  if (!session) return;
  session.consecutiveFailures = 0;
  session.failureCounts = {};
  session.lastFailureCategory = null;
}

function incrementControllerFailure(session, category = "browser_action") {
  if (!session) return 0;
  if (session.lastFailureCategory !== category) {
    session.failureCounts = {};
    session.consecutiveFailures = 0;
  }
  session.failureCounts ??= {};
  session.failureCounts[category] = (session.failureCounts[category] || 0) + 1;
  session.lastFailureCategory = category;
  session.consecutiveFailures = session.failureCounts[category];
  return session.consecutiveFailures;
}

function currentControllerRunId(session) {
  if (!session) return 0;
  session.controllerRunId = (session.controllerRunId || 0) + 1;
  return session.controllerRunId;
}

function getPendingQuestionText(questionPayload) {
  return questionPayload?.question || "";
}

function notifyAgentUi(tabId, isActive, frameId = 0) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(
        tabId,
        { type: isActive ? "UI_AGENT_START" : "UI_AGENT_STOP" },
        { frameId },
        () => {
          // Read lastError to suppress unchecked runtime.lastError noise.
          const _ignored = chrome.runtime.lastError;
          resolve(true);
        }
      );
    } catch (_) {
      resolve(false);
    }
  });
}

function fireAndForgetTabMessage(tabId, payload, frameId = 0) {
  try {
    chrome.tabs.sendMessage(tabId, payload, { frameId }, () => {
      // Fire-and-forget UI messages do not require a reply. Reading lastError here prevents
      // "The message port closed before a response was received" noise in DevTools.
      const _ignored = chrome.runtime.lastError;
    });
  } catch (_) {}
}

function logTiming(label, startMs, thresholdMs = 0) {
  const elapsed = Date.now() - startMs;
  if (elapsed >= thresholdMs) {
    console.log(`[timing] ${label}: ${elapsed}ms`);
  }
}

async function triggerShowShortcut(tabId) {
  try {
    let targetTabId = null;
    const tabs = await chrome.tabs.query({});
    let highestId = null;
    for (const t of tabs) {
      if (t && typeof t.id === "number") {
        if (highestId === null || t.id > highestId) {
          highestId = t.id;
        }
      }
    }
    // Always target the highest tab id, regardless of the provided tabId.
    targetTabId = highestId;
    console.log("[agent] triggerShowShortcut: highest tab id:", highestId, "targeting tab id:", targetTabId);
    if (targetTabId === null) {
      console.warn("[agent] triggerShowShortcut: no tabs found");
      return null;
    }

    console.log("[agent] triggerShowShortcut: targeting tab id:", targetTabId);

    await chrome.tabs.update(targetTabId, { active: true });
    const frameId = await getBestFrameId(targetTabId);
    console.log("[agent] triggerShowShortcut: targeting frame", frameId);
    console.log("[agent] triggerShowShortcut chose frame id:", frameId);
    const showResult = await sendMessageToTab(targetTabId, { type: MSG_TYPES.OBSERVE_SHOW }, frameId);
    await sleep(50);
    const hideResult = await sendMessageToTab(targetTabId, { type: MSG_TYPES.OBSERVE_HIDE }, frameId);
    const screenshotDataUrl = await new Promise((resolve, reject) => {
      chrome.tabs.captureVisibleTab(null, { format: "png" }, (dataUrl) => {
        const err = chrome.runtime.lastError;
        if (err || !dataUrl) {
          reject(err || new Error("captureVisibleTab failed"));
          return;
        }
        resolve(dataUrl);
      });
    });
    console.log("[agent] triggerShowShortcut: tab", targetTabId, "frame", frameId, "captured screenshot length", screenshotDataUrl?.length || 0);
    return {
      frameId,
      screenshotDataUrl,
      showResult,
      hideResult,
    };
  } catch (err) {
    console.warn("[agent] triggerShowShortcut failed:", err?.message || err);
    return null;
  }
}

async function getCommandTargetTab(sourceTabId = null) {
  if (typeof sourceTabId === "number") {
    const sourceTab = await getTabById(sourceTabId);
    if (sourceTab) return sourceTab;
  }
  return getActiveTab();
}

function appendActionHistory(actionHistory, entry) {
  if (!Array.isArray(actionHistory) || typeof entry !== "string" || !entry.trim()) return;
  actionHistory.push(entry);
  if (actionHistory.length > MAX_ACTION_HISTORY_ENTRIES) {
    actionHistory.splice(0, actionHistory.length - MAX_ACTION_HISTORY_ENTRIES);
  }
}

function hasExplicitAmazonSortIntent(text = "") {
  const normalized = String(text || "").toLowerCase();
  return /\b(sort(?:ed|ing)?|order(?:ed|ing)?|organiz(?:e|ed|ing)|arrang(?:e|ed|ing)|rank(?:ed|ing)?)\b/.test(normalized) ||
    /\b(?:low(?:est)?|cheap(?:est)?)\s*(?:to|[-–—])\s*(?:high(?:est)?|expensive)\b/.test(normalized) ||
    /\b(?:high(?:est)?|expensive)\s*(?:to|[-–—])\s*(?:low(?:est)?|cheap(?:est)?)\b/.test(normalized);
}

function canonicalAmazonSortFromText(text = "") {
  const normalized = String(text || "").toLowerCase();
  if (/\b(?:low(?:est)?|cheap(?:est)?)\s*(?:to|[-–—])\s*(?:high(?:est)?|expensive)\b|\bprice\s+(?:ascending|asc)\b/.test(normalized)) return "price_low_to_high";
  if (/\b(?:high(?:est)?|expensive)\s*(?:to|[-–—])\s*(?:low(?:est)?|cheap(?:est)?)\b|\bprice\s+(?:descending|desc)\b/.test(normalized)) return "price_high_to_low";
  if (/\b(?:customer\s+reviews?|reviews?|ratings?|best[- ]rated)\b/.test(normalized)) return "average_customer_review";
  if (/\b(?:newest|latest|new arrivals?)\b/.test(normalized)) return "newest_arrivals";
  if (/\b(?:best[- ]?sellers?|popularity|most popular)\b/.test(normalized)) return "best_sellers";
  if (/\b(?:featured|relevance|most relevant)\b/.test(normalized)) return "featured";
  return null;
}

function enforceExplicitAmazonSorting(proposedQueue, previousQueue = [], userText = "") {
  if (!Array.isArray(proposedQueue)) return proposedQueue;
  const explicit = hasExplicitAmazonSortIntent(userText);
  const canonicalFromText = explicit ? canonicalAmazonSortFromText(userText) : null;
  const canonicalValues = new Set(["featured", "price_low_to_high", "price_high_to_low", "average_customer_review", "newest_arrivals", "best_sellers"]);
  for (const subgoal of proposedQueue) {
    if (subgoal?.execution?.profile_id !== "amazon.search_products.v1") continue;
    const args = subgoal.execution.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args) || !Object.prototype.hasOwnProperty.call(args, "sort")) continue;
    const previousSort = previousQueue.find((candidate) => candidate?.id === subgoal.id)?.execution?.arguments?.sort;
    if (!explicit) {
      if (previousSort === args.sort && canonicalValues.has(args.sort)) continue;
      delete args.sort;
      continue;
    }
    if (canonicalFromText) args.sort = canonicalFromText;
    else if (!canonicalValues.has(args.sort)) delete args.sort;
  }
  return proposedQueue;
}

// Pure helpers are exposed for the classic-service-worker VM test harness.
self.CoraManagedTaskInternals = Object.freeze({
  areDependenciesCompleted,
  nextRunnableSubgoal,
  selectRunnableSubgoal,
  advanceSubgoal,
  appendActionHistory,
  applyMemoryPatch,
  discardStaleWorkerOutput,
  classifyWorkerRequestFailure,
  resetControllerFailureState,
  incrementControllerFailure,
  recordControllerFailure,
  hasExplicitAmazonSortIntent,
  canonicalAmazonSortFromText,
  enforceExplicitAmazonSorting,
});

async function resolveSimpleCommand(commandText) {
  if (!commandText) return null;

  if (manualOverlayMode) {
    const manualOverlayIndex = parseManualOverlayIndex(commandText);
    if (manualOverlayIndex !== null) {
      return {
        command: { kind: "click_index", value: manualOverlayIndex, source: "overlay_numeric" },
        reason: "manual_overlay_numeric",
      };
    }
    await disableManualOverlayMode();
  }

  const localSimple = detectSimpleCommand(commandText);
  if (localSimple) {
    return {
      command: localSimple,
      reason: "local_detection",
    };
  }

  if (!shouldBypassSimpleIntent(commandText)) {
    const llmSimple = await classifyIntent(commandText);
    if (llmSimple) {
      return {
        command: llmSimple,
        reason: "intent_classifier",
      };
    }
  }

  return null;
}

async function rearmSimpleListening(targetTabId, { navigationSensitive = false } = {}) {
  if (typeof targetTabId !== "number") return;

  if (navigationSensitive) {
    await waitForTabComplete(targetTabId, 5000).catch(() => {});
    await ensureContentScriptInjected(targetTabId).catch(() => {});
  }

  beginSimpleListening(targetTabId);

  if (!navigationSensitive) return;

  for (const delayMs of [150, 400, 800]) {
    await sleep(delayMs);
    const tab = await getTabById(targetTabId).catch(() => null);
    if (!tab || isDisallowedUrl(tab.url || "")) {
      return;
    }
    if (tab.status && tab.status !== "complete") {
      continue;
    }
    await ensureContentScriptInjected(targetTabId).catch(() => {});
    beginSimpleListening(targetTabId);
  }
}

async function executeSimpleCommandWithRearm(simpleResolution, targetTabId, { endSessionWhenNoTab = false } = {}) {
  if (!simpleResolution?.command) return null;

  if (targetTabId !== null) {
    pauseSimpleListening(targetTabId);
  } else if (endSessionWhenNoTab) {
    endVoiceSession();
  }

  const simpleResult = await runSimpleCommand(simpleResolution.command, targetTabId);
  const nextTabId =
    typeof simpleResult?.tabId === "number"
      ? simpleResult.tabId
      : targetTabId;

  if (nextTabId !== null) {
    const navigationSensitive =
      simpleResolution.command?.kind === "click_index" ||
      nextTabId !== targetTabId;
    await rearmSimpleListening(nextTabId, { navigationSensitive });
  }

  return simpleResult;
}

async function runSimpleLoopCommand(commandText, targetTab, { fromSession = false } = {}) {
  const targetTabId = typeof targetTab?.id === "number" ? targetTab.id : null;
  const simpleResolution = await resolveSimpleCommand(commandText);
  if (!simpleResolution) {
    if (targetTabId !== null) {
      await rearmSimpleListening(targetTabId);
    }
    debugLog("router.decision", {
      route: "ignored",
      reason: fromSession ? "session_simple_fallback_ignored" : "simple_loop_non_simple_ignored",
      command_text: commandText,
    });
    return false;
  }

  debugLog("router.decision", {
    route: "simple_command",
    reason: simpleResolution.reason,
    command_text: commandText,
    simple_command: simpleResolution.command,
    source_mode: fromSession ? "session" : "simple",
  });

  await executeSimpleCommandWithRearm(simpleResolution, targetTabId);
  return true;
}

async function runSessionSimpleFallback(commandText, targetTab) {
  const targetTabId = typeof targetTab?.id === "number" ? targetTab.id : null;
  const simpleResolution = await resolveSimpleCommand(commandText);
  if (!simpleResolution) return false;

  debugLog("router.decision", {
    route: "simple_command",
    reason: simpleResolution.reason,
    command_text: commandText,
    simple_command: simpleResolution.command,
    source_mode: "session",
  });

  await executeSimpleCommandWithRearm(simpleResolution, targetTabId, { endSessionWhenNoTab: true });
  return true;
}

async function routeSessionCommand(commandText, targetTab, { source = "session", allowSimpleFallback = true } = {}) {
  const targetTabId = typeof targetTab?.id === "number" ? targetTab.id : null;
  if (targetTabId !== null && manualOverlayMode) {
    await disableManualOverlayMode();
  }

  if (isLatchedWakeExitPhrase(commandText)) {
    debugLog("router.decision", {
      route: "latched_session_stop",
      reason: "thanks_exit",
      command_text: commandText,
      source_mode: source,
    });
    await clearLatchedWakeSession(targetTabId);
    return;
  }

  if (allowSimpleFallback && await runSessionSimpleFallback(commandText, targetTab)) {
    return;
  }

  if (targetTabId !== null) {
    beginSessionProcessing(targetTabId);
  }

  const summarizeReason = summarizeTriggerMatch(commandText);
  if (summarizeReason) {
    debugLog("router.decision", {
      route: "summarize",
      reason: summarizeReason,
      command_text: commandText,
      source_mode: source,
    });
    await summarizeScreenshot(commandText, targetTabId, { keepSession: true });
    return;
  }

  const targetMode = hasComplexAgentMarker(commandText) ? "task_state" : "baseline";
  debugLog("router.decision", {
    route: targetMode === "task_state" ? "agent_complex" : "agent_simple",
    reason: targetMode === "task_state" ? "session_contains_and" : "session_default_baseline",
    command_text: commandText,
    active_agent_mode: activeAgentMode,
    source_mode: source,
  });

  if (isAgentRunning && activeAgentTabId !== null) {
    await interruptActiveTask(commandText, targetMode);
    return;
  }

  startAgent(
    commandText,
    targetTab && typeof targetTab.id === "number" && targetTab.windowId !== undefined
      ? { tabId: targetTab.id, windowId: targetTab.windowId }
      : undefined,
    targetMode
  ).catch((e) => console.error("[agent] crashed:", e));
}

async function handleTextCommand(rawText, { sourceTabId = null, captureMode = null } = {}) {
  const text = (rawText || "").trim();
  if (!text) return;

  const targetTab = await getCommandTargetTab(sourceTabId);
  const targetTabId = typeof targetTab?.id === "number" ? targetTab.id : null;
  const lowered = text.toLowerCase();
  const hotwords = ["hey cora", "hey quora", "hey clara"];
  const matchedHotword = hotwords.find((hw) => lowered.startsWith(hw));
  const stripped = matchedHotword ? stripLeadingCommandPunctuation(text.slice(matchedHotword.length)) : "";
  const commandText = matchedHotword ? (stripped || "") : text;

  if (captureMode === "interrupt") {
    const targetMode = hasComplexAgentMarker(text) ? "task_state" : "baseline";
    const interruptTabId = getVoiceStateTargetTabId(targetTabId);
    if (typeof interruptTabId === "number") {
      beginSessionProcessing(interruptTabId);
    }
    debugLog("router.decision", {
      route: "agent_interrupt",
      reason: "explicit_interrupt_capture",
      command_text: text,
      active_agent_mode: activeAgentMode,
    });
    await interruptActiveTask(text, targetMode);
    return;
  }

  if (captureMode === "simple") {
    if (matchedHotword) {
      if (targetTabId !== null) {
        markLatchedWakeSession(targetTabId);
      }
      if (!stripped) {
        if (targetTabId !== null) {
          beginSessionListening(targetTabId);
        }
        return;
      }
      await routeSessionCommand(stripped, targetTab, {
        source: "simple_hotword",
        allowSimpleFallback: false,
      });
      return;
    }

    await runSimpleLoopCommand(text, targetTab);
    return;
  }

  if (captureMode === "session") {
    const sessionCommand = matchedHotword ? (stripped || "") : text;
    if (!sessionCommand) {
      if (targetTabId !== null) {
        beginSessionListening(targetTabId);
      }
      return;
    }
    await routeSessionCommand(sessionCommand, targetTab, {
      source: "session",
      allowSimpleFallback: !matchedHotword,
    });
    return;
  }

  const activeSessionForSource =
    typeof targetTabId === "number" &&
    voiceState.sessionActive &&
    voiceState.sessionTabId === targetTabId;
  const shouldKeepSession =
    !!matchedHotword ||
    captureMode === "session" ||
    captureMode === "interrupt" ||
    activeSessionForSource ||
    (
      voiceState.sessionActive &&
      typeof voiceState.sessionTabId === "number" &&
      (
        (typeof sourceTabId === "number" && sourceTabId === voiceState.sessionTabId) ||
        (typeof targetTabId === "number" && targetTabId === voiceState.sessionTabId)
      )
    );

  if (matchedHotword) {
    if (targetTabId !== null) {
      markLatchedWakeSession(targetTabId);
    }
    if (!stripped) {
      if (targetTabId !== null) {
        beginSessionListening(targetTabId);
      }
      return;
    }
    await routeSessionCommand(stripped, targetTab, {
      source: "manual_hotword",
      allowSimpleFallback: false,
    });
    return;
  }

  if (activeSessionForSource) {
    await routeSessionCommand(text, targetTab, { source: "manual_session" });
    return;
  }

  const simpleResolution = await resolveSimpleCommand(text);
  if (simpleResolution) {
    debugLog("router.decision", {
      route: "simple_command",
      reason: simpleResolution.reason,
      command_text: text,
      simple_command: simpleResolution.command,
      source_mode: "manual",
    });
    await executeSimpleCommandWithRearm(simpleResolution, targetTabId);
    return;
  }

  const summarizeReason = summarizeTriggerMatch(text);
  if (summarizeReason) {
    if (targetTabId !== null) {
      if (shouldKeepSession) {
        beginSessionProcessing(targetTabId);
      } else {
        beginOneOffProcessing(targetTabId);
      }
    }
    await summarizeScreenshot(text, targetTabId, { keepSession: shouldKeepSession });
    return;
  }

  const targetMode = hasComplexAgentMarker(text) ? "task_state" : "baseline";
  if (targetTabId !== null) {
    beginOneOffProcessing(targetTabId);
  }
  debugLog("router.decision", {
    route: targetMode === "task_state" ? "agent_complex" : "agent_simple",
    reason: targetMode === "task_state" ? "manual_contains_and" : "manual_default_baseline",
    command_text: text,
    active_agent_mode: activeAgentMode,
    source_mode: "manual",
  });

  if (isAgentRunning && activeAgentTabId !== null) {
    await interruptActiveTask(text, targetMode);
    return;
  }

  startAgent(
    text,
    targetTab && typeof targetTab.id === "number" && targetTab.windowId !== undefined
      ? { tabId: targetTab.id, windowId: targetTab.windowId }
      : undefined,
    targetMode
  ).catch((e) => console.error("[agent] crashed:", e));
}

function summarizeTriggerMatch(text) {
  const t = (text || "").toLowerCase();
  if (!t) return null;
  if (/^summarize\b/.test(t)) return "summarize";
  if (/^explain\b/.test(t)) return "explain";
  if (/^how\b/.test(t)) return "how";
  if (/^what['’]s\b/.test(t)) return "what's";
  if (/^what\b/.test(t)) return "what";
  return null;
}

function stripLeadingCommandPunctuation(text = "") {
  return String(text || "").replace(/^[\s,.:;!?-]+/, "").trim();
}

function shouldBypassSimpleIntent(text) {
  const t = (text || "").toLowerCase().trim();
  if (!t) return false;

  const multiStepMarkers = [
    " and then ",
    " then ",
    " after that ",
    " after ",
    " before ",
    " latest ",
    " first ",
    " next ",
  ];
  const actionPatterns = [
    /\bgo to\b/,
    /\bopen\b/,
    /\bclick\b/,
    /\bselect\b/,
    /\btype\b/,
    /\bfill\b/,
    /\bsearch\b/,
    /\bfind\b/,
    /\bsubscribe\b/,
    /\bplay\b/,
    /\bpause\b/,
    /\bsend\b/,
    /\bcreate\b/,
    /\bdraft\b/,
    /\blog in\b/,
    /\bsign in\b/,
  ];

  let hits = 0;
  for (const pattern of actionPatterns) {
    if (pattern.test(t)) hits += 1;
    if (hits >= 2) return true;
  }

  return multiStepMarkers.some((marker) => t.includes(marker)) && hits >= 1;
}

function classifyWorkerFailureSummary(errorMessage = "") {
  const text = typeof errorMessage === "string" ? errorMessage : "";
  if (!text) return "Worker call failed.";
  if (text.includes("LLM HTTP error") || text.includes("LLM request failed")) {
    return "Worker call failed.";
  }
  if (text.includes("Failed to parse LLM JSON response")) {
    return "Worker returned invalid JSON.";
  }
  if (text.includes("worker output")) {
    return "Worker output was invalid.";
  }
  return "Worker call failed.";
}

function classifyWorkerRequestFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : String(error || "");
  let category = "worker_validation";
  if (code === "openai_authentication_failed") category = "authentication";
  else if (code === "openai_permission_denied") category = "permission";
  else if (["model_contract_failed", "worker_contract_fallback_required", "worker_contract_recovery_exhausted"].includes(code)) category = "model_contract";
  else if (code === "invalid_worker_input") category = "invalid_input";
  else if (code === "openai_rate_limited") category = "rate_limit";
  else if (code === "openai_connection_failed" || code === "openai_timeout") category = "network";
  else if (code === "openai_upstream_error" || code === "openai_api_error") category = "upstream";
  else if (/authentication|insufficient permissions|permission denied|401\b/i.test(message)) category = "authentication";
  else if (/structured output|invalid json|extra data|value_json|memory_patch|worker output/i.test(message)) category = "model_contract";
  const policy = WORKER_FAILURE_POLICIES[category] || WORKER_FAILURE_POLICIES.worker_validation;
  const declaredRetryable = typeof error?.retryable === "boolean" ? error.retryable : null;
  return {
    category,
    retryable: declaredRetryable === null ? policy.retryable : declaredRetryable,
    maxFailures: policy.maxFailures,
    delayMs: policy.delayMs,
    summary: category === "authentication" || category === "permission"
      ? "OpenAI configuration does not authorize the worker model."
      : category === "model_contract"
        ? "Worker could not produce a valid structured response."
        : classifyWorkerFailureSummary(message),
  };
}

function shouldReplayExactWorkerRequestAfterAuthFailure(error) {
  return (
    error?.httpStatus === 401
    && error?.code === "openai_authentication_failed"
    && error?.backendDiagnostics?.diagnosis === "authorization_failed_after_same_process_success"
  );
}

function shouldReplayExactOrchestratorRequest(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  const status = Number.isInteger(error?.httpStatus) ? error.httpStatus : null;
  const diagnosis = error?.backendDiagnostics?.diagnosis;

  if (code === "openai_insufficient_quota") return false;
  if (code === "openai_authentication_failed") {
    return status === 401 && [
      "key_or_project_not_authorized",
      "authorization_failed_after_same_process_success",
    ].includes(diagnosis);
  }
  if ([
    "openai_permission_denied",
    "model_contract_failed",
    "invalid_worker_input",
  ].includes(code)) {
    return false;
  }
  if (error?.retryable === true) {
    return [
      "openai_rate_limited",
      "openai_connection_failed",
      "openai_timeout",
      "openai_upstream_error",
      "openai_api_error",
    ].includes(code);
  }
  return status === null && /LLM request failed/i.test(String(error?.message || ""));
}

async function requestOrchestratorWithExactRetry(orchestratorInput, debugContext) {
  const retryDebugContext = debugContext && typeof debugContext === "object" ? debugContext : {};
  let requestAttempts = 0;
  while (true) {
    requestAttempts += 1;
    try {
      return await self.requestOrchestrator(orchestratorInput);
    } catch (requestError) {
      const retryIndex = requestAttempts - 1;
      if (
        !shouldReplayExactOrchestratorRequest(requestError)
        || retryIndex >= ORCHESTRATOR_EXACT_RETRY_DELAYS_MS.length
      ) {
        throw requestError;
      }

      const retryDelayMs = ORCHESTRATOR_EXACT_RETRY_DELAYS_MS[retryIndex];
      debugLog("orchestrator.call.retry", {
        ...retryDebugContext,
        retry_attempt: retryIndex + 1,
        maximum_retries: ORCHESTRATOR_EXACT_RETRY_DELAYS_MS.length,
        delay_ms: retryDelayMs,
        exact_replay: true,
        error_code: requestError?.code || null,
        diagnosis: requestError?.backendDiagnostics?.diagnosis || null,
        server_instance_id: requestError?.backendDiagnostics?.server_instance_id || null,
        key_fingerprint: requestError?.backendDiagnostics?.client_key_fingerprint || null,
        upstream_request_id: requestError?.backendDiagnostics?.upstream?.request_id || null,
      });
      await sleep(retryDelayMs);
    }
  }
}

function scheduleTerraWorkerFallback(session, error, dispatchId, alreadyUsingTerraFallback = false) {
  const isContractFallback = (
    error?.code === "worker_contract_fallback_required"
    && error?.recovery === "terra_worker_fallback"
  );
  const authorizationDiagnosis = error?.backendDiagnostics?.diagnosis;
  const isAuthorizationFallback = (
    error?.code === "openai_authentication_failed"
    && [
      "key_or_project_not_authorized",
      "authorization_failed_after_same_process_success",
    ].includes(authorizationDiagnosis)
  );
  if (
    !session
    || alreadyUsingTerraFallback
    || (!isContractFallback && !isAuthorizationFallback)
    || typeof dispatchId !== "string"
    || !dispatchId
  ) {
    return false;
  }
  session.workerFallbackPending = {
    source_dispatch_id: dispatchId,
    reason: isAuthorizationFallback
      ? authorizationDiagnosis
      : "worker_contract_fallback_required",
  };
  return true;
}

function applyPendingWorkerFallback(session, workerInput) {
  const pending = session?.workerFallbackPending;
  if (!pending || !workerInput || typeof workerInput !== "object") return false;
  workerInput.worker_recovery = {
    mode: "terra_fallback",
    source_dispatch_id: pending.source_dispatch_id,
  };
  return true;
}

function isSummarizeRequest(text) {
  return summarizeTriggerMatch(text) !== null;
}

function isManualOverlayActiveForTab(tabId) {
  return manualOverlayMode && typeof tabId === "number" && manualOverlayTabId === tabId;
}

function parseSpokenInteger(text) {
  const raw = (text || "").toLowerCase().replace(/-/g, " ").replace(/\band\b/g, " ").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);

  let total = 0;
  let current = 0;
  let seen = false;
  const tokens = raw.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (Object.prototype.hasOwnProperty.call(SPOKEN_NUMBER_UNITS, token)) {
      current += SPOKEN_NUMBER_UNITS[token];
      seen = true;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(SPOKEN_NUMBER_TENS, token)) {
      current += SPOKEN_NUMBER_TENS[token];
      seen = true;
      continue;
    }
    if (token === "hundred") {
      current = (current || 1) * 100;
      seen = true;
      continue;
    }
    if (token === "thousand") {
      total += (current || 1) * 1000;
      current = 0;
      seen = true;
      continue;
    }
    return null;
  }

  if (!seen) return null;
  return total + current;
}

function parseManualOverlayIndex(text) {
  if (!manualOverlayMode) return null;
  const normalized = normalizeSimpleCommandText(text).replace(/^number\s+/, "");
  const value = parseSpokenInteger(normalized);
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function normalizeSimpleCommandText(text) {
  return (text || "")
    .toLowerCase()
    .trim()
    .replace(/^[\s,.:;!?-]+/, "")
    .replace(/[\s,.:;!?-]+$/, "")
    .trim();
}

function detectSimpleCommand(text) {
  const t = normalizeSimpleCommandText(text);
  if (!t) return null;

  if (t === "show") return { kind: "show_overlays" };
  if (t === "hide") return { kind: "hide_overlays" };

  const manualOverlayIndex = parseManualOverlayIndex(t);
  if (manualOverlayIndex !== null) {
    return { kind: "click_index", value: manualOverlayIndex, source: "overlay_numeric" };
  }

  if (t.includes("scroll")) {
    if (t.includes("top")) return { kind: "scroll", value: "top" };
    if (t.includes("bottom") || t.includes("end")) return { kind: "scroll", value: "bottom" };
    if (t.includes("up")) return { kind: "scroll", value: "up" };
    if (t.includes("down")) return { kind: "scroll", value: "down" };
  }

  if (t === "next tab") return { kind: "tab", value: "next" };
  if (t === "previous tab" || t === "prev tab") return { kind: "tab", value: "prev" };

  const clickNum = t.match(/^(?:click|choose|select|press)\s+(\d+)$/);
  if (clickNum) return { kind: "click_index", value: Number(clickNum[1]) };

  const tabNum = t.match(/^tab\s+(\d+)$/);
  if (tabNum) return { kind: "switch_tab", value: Number(tabNum[1]) };

  const searchMatch = t.match(/^(?:search|google)\s+(.+)/);
  if (searchMatch) return { kind: "search", value: searchMatch[1].trim() };

  const openMatch = t.match(/^(?:open)\s+(.+)/);
  if (openMatch) return { kind: "open_url", value: openMatch[1].trim() };

  return null;
}

async function disableManualOverlayMode({ hide = true } = {}) {
  const previousTabId = manualOverlayTabId;
  manualOverlayMode = false;
  manualOverlayTabId = null;
  manualOverlayRefreshToken += 1;
  manualOverlayFollowUntil = 0;

  if (!hide || typeof previousTabId !== "number") return;
  try {
    fireAndForgetTabMessage(previousTabId, { type: MSG_TYPES.OBSERVE_HIDE }, 0);
  } catch (_) {}
}

async function refreshManualOverlayMode(tabId, { delayMs = 0 } = {}) {
  const refreshToken = manualOverlayRefreshToken;
  if (!isManualOverlayActiveForTab(tabId)) return false;
  if (delayMs > 0) await sleep(delayMs);
  if (refreshToken !== manualOverlayRefreshToken || !isManualOverlayActiveForTab(tabId)) return false;

  const tab = await getTabById(tabId);
  if (!tab || isDisallowedUrl(tab.url)) {
    await disableManualOverlayMode({ hide: false });
    return false;
  }

  if (tab.status && tab.status !== "complete") {
    return false;
  }

  await ensureContentScriptInjected(tabId).catch(() => {});
  if (refreshToken !== manualOverlayRefreshToken || !isManualOverlayActiveForTab(tabId)) return false;

  try {
    const result = await sendMessageToTab(tabId, { type: MSG_TYPES.OBSERVE_SHOW }, 0);
    return !!(result && result.success !== false);
  } catch (err) {
    console.warn("[overlay] Failed to refresh manual overlays:", err?.message || err);
    return false;
  }
}

function scheduleManualOverlayRefreshCycle(tabId, delays = MANUAL_OVERLAY_REFRESH_SCHEDULE_MS) {
  const refreshToken = manualOverlayRefreshToken;
  const attempts = Array.isArray(delays) && delays.length ? delays : [0];

  (async () => {
    for (const delayMs of attempts) {
      if (refreshToken !== manualOverlayRefreshToken || !isManualOverlayActiveForTab(tabId)) {
        return;
      }
      const refreshed = await refreshManualOverlayMode(tabId, { delayMs });
      if (refreshed) {
        return;
      }
    }
  })().catch((err) => {
    console.warn("[overlay] Refresh cycle failed:", err?.message || err);
  });
}

async function enableManualOverlayMode(tabId) {
  if (typeof tabId !== "number") return;
  const previousTabId = manualOverlayTabId;
  manualOverlayMode = true;
  manualOverlayTabId = tabId;
  manualOverlayRefreshToken += 1;
  if (typeof previousTabId === "number" && previousTabId !== tabId) {
    fireAndForgetTabMessage(previousTabId, { type: MSG_TYPES.OBSERVE_HIDE }, 0);
  }
  scheduleManualOverlayRefreshCycle(tabId, [0, ...MANUAL_OVERLAY_REFRESH_SCHEDULE_MS]);
}

async function runSimpleContentAction(tabId, action, value) {
  try {
    await ensureContentScriptInjected(tabId).catch(() => {});
    const result = await sendMessageToTab(tabId, { type: "EXEC_ACTION", action, value }, 0);
    if (!result || result.success === false) {
      console.warn("[router] Simple command failed:", result && result.error ? result.error : action);
      return { ok: false, error: (result && result.error) || "simple_command_failed" };
    }
    return { ok: true, result };
  } catch (err) {
    console.warn("[router] Simple command failed:", err?.message || err);
    return { ok: false, error: err?.message || "simple_command_failed" };
  }
}

async function getLastFocusedActiveTab() {
  const tabs = await queryTabs({ active: true, lastFocusedWindow: true });
  return Array.isArray(tabs) && tabs.length ? tabs[0] : null;
}

async function detectFollowedTab(sourceTabId, sourceWindowId, attempts = 6, intervalMs = 150) {
  for (let i = 0; i < attempts; i++) {
    if (intervalMs > 0) {
      await sleep(intervalMs);
    }

    const focusedActiveTab = await getLastFocusedActiveTab().catch(() => null);
    if (
      focusedActiveTab &&
      typeof focusedActiveTab.id === "number" &&
      focusedActiveTab.id !== sourceTabId &&
      !isDisallowedUrl(focusedActiveTab.url || "")
    ) {
      return { tabId: focusedActiveTab.id, windowId: focusedActiveTab.windowId };
    }

    if (typeof sourceWindowId === "number") {
      const windowActiveTab = await getActiveTabInWindow(sourceWindowId).catch(() => null);
      if (
        windowActiveTab &&
        typeof windowActiveTab.id === "number" &&
        windowActiveTab.id !== sourceTabId &&
        !isDisallowedUrl(windowActiveTab.url || "")
      ) {
        return { tabId: windowActiveTab.id, windowId: windowActiveTab.windowId };
      }
    }
  }

  return null;
}

async function adoptAgentTab(currentTabId, currentWindowId, action, executed) {
  let targetTabId = currentTabId;
  let targetWindowId = currentWindowId;
  let reason = "";

  if (executed && typeof executed.followedTabId === "number" && executed.followedTabId !== currentTabId) {
    targetTabId = executed.followedTabId;
    targetWindowId = executed.followedWindowId ?? currentWindowId;
    reason = "followed_click";
  } else if (action === "switch_tab") {
    const activeTab = await getActiveTabInWindow(currentWindowId).catch(() => null);
    if (activeTab && typeof activeTab.id === "number" && activeTab.id !== currentTabId) {
      targetTabId = activeTab.id;
      targetWindowId = activeTab.windowId;
      reason = "switch_tab";
    }
  }

  if (targetTabId === currentTabId) {
    return { tabId: currentTabId, windowId: currentWindowId, moved: false, reason: "" };
  }

  moveSessionState(currentTabId, targetTabId);
  try {
    await notifyAgentUi(currentTabId, false);
  } catch (_) {}
  try {
    await notifyAgentUi(targetTabId, true);
  } catch (_) {}

  debugLog("agent.tab_follow", {
    reason,
    from_tab_id: currentTabId,
    to_tab_id: targetTabId,
  });
  return { tabId: targetTabId, windowId: targetWindowId, moved: true, reason };
}

async function runSimpleCommand(cmd, targetTabId = null) {
  if (!cmd) return;
  const tab =
    typeof targetTabId === "number"
      ? await getTabById(targetTabId)
      : await getActiveTab();
  if (!tab) {
    console.warn("[router] No active tab for simple command");
    return null;
  }

  switch (cmd.kind) {
    case "show_overlays":
      await enableManualOverlayMode(tab.id);
      return { tabId: tab.id };
    case "hide_overlays":
      await disableManualOverlayMode();
      return { tabId: tab.id };
    case "scroll": {
      const executed = await runSimpleContentAction(tab.id, "scroll", cmd.value);
      if (executed.ok && isManualOverlayActiveForTab(tab.id)) {
        scheduleManualOverlayRefreshCycle(tab.id);
      }
      return { tabId: tab.id };
    }
    case "click_index": {
      if (cmd.source === "overlay_numeric" && !isManualOverlayActiveForTab(tab.id)) {
        console.warn("[overlay] Ignoring numeric overlay click outside the active overlay tab");
        return { tabId: tab.id };
      }
      const overlayModeWasActive = isManualOverlayActiveForTab(tab.id);
      if (overlayModeWasActive) {
        manualOverlayFollowUntil = Date.now() + 2000;
      }
      const executed = await runSimpleContentAction(tab.id, "click_index", cmd.value);
      if (executed.ok && overlayModeWasActive) {
        const followedTab = await detectFollowedTab(tab.id, tab.windowId);
        if (followedTab) {
          manualOverlayTabId = followedTab.tabId;
        }
        manualOverlayFollowUntil = 0;
        const refreshTabId = followedTab?.tabId ?? tab.id;
        scheduleManualOverlayRefreshCycle(refreshTabId);
        return { tabId: refreshTabId };
      }
      return { tabId: tab.id };
    }
    case "tab": {
      const switched = await new Promise((resolve) => {
        chrome.tabs.query({ active: true }, (tabs) => {
          const active = tabs[0];
          if (!active) {
            resolve(null);
            return;
          }
          chrome.tabs.query({}, (all) => {
            const idx = all.findIndex((t) => t.id === active.id);
            if (idx === -1) {
              resolve(null);
              return;
            }
            const nextIdx = cmd.value === "next" ? (idx + 1) % all.length : (idx - 1 + all.length) % all.length;
            const target = all[nextIdx];
            if (!target) {
              resolve(null);
              return;
            }
            chrome.tabs.update(target.id, { active: true }, () => resolve(target.id));
          });
        });
      });
      return { tabId: switched ?? tab.id };
    }
    case "switch_tab": {
      const switched = await new Promise((resolve) => {
        chrome.tabs.query({}, (tabs) => {
          const target = tabs[cmd.value - 1];
          if (!target) {
            resolve(null);
            return;
          }
          chrome.tabs.update(target.id, { active: true }, () => resolve(target.id));
        });
      });
      return { tabId: switched ?? tab.id };
    }
    case "search": {
      const q = cmd.value;
      const url = q.includes(".") ? (q.startsWith("http") ? q : `https://${q}`) : `https://www.google.com/search?q=${encodeURIComponent(q)}`;
      const created = await new Promise((resolve) => {
        chrome.tabs.create({ url }, (createdTab) => resolve(createdTab || null));
      });
      return { tabId: typeof created?.id === "number" ? created.id : tab.id };
    }
    case "open_url": {
      const url = cmd.value.startsWith("http") ? cmd.value : `https://${cmd.value}`;
      const created = await new Promise((resolve) => {
        chrome.tabs.create({ url }, (createdTab) => resolve(createdTab || null));
      });
      return { tabId: typeof created?.id === "number" ? created.id : tab.id };
    }
    default:
      return { tabId: tab.id };
  }
}

async function classifyIntent(text) {
  if (!text) return null;
  try {
    const res = await fetch(INTENT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const action = data && data.action;
    const value = data ? data.value : null;
    if (!action) return null;

    // Map intent action/value to runSimpleCommand payload
    switch (action) {
      case "show_overlays":
        if (/\boverlays?\b/.test((text || "").toLowerCase())) {
          return { kind: "show_overlays" };
        }
        return null;
      case "hide_overlays":
        if (/\boverlays?\b/.test((text || "").toLowerCase())) {
          return { kind: "hide_overlays" };
        }
        return null;
      case "scroll":
        if (typeof value === "string") return { kind: "scroll", value };
        return null;
      case "click_index":
        if (Number.isInteger(value)) return { kind: "click_index", value };
        return null;
      case "switch_tab":
        if (value === "next" || value === "prev") return { kind: "tab", value };
        if (Number.isInteger(value)) return { kind: "switch_tab", value };
        return null;
      case "search":
        if (typeof value === "string") return { kind: "search", value };
        return null;
      case "open_url":
        if (typeof value === "string") return { kind: "open_url", value };
        return null;
      default:
        return null;
    }
  } catch (err) {
    console.warn("[intent] classify failed:", err);
    return null;
  }
}

async function summarizeScreenshot(questionText, targetTabId = null, { keepSession = false } = {}) {
  const tab =
    typeof targetTabId === "number"
      ? await getTabById(targetTabId)
      : await getActiveTab();
  if (!tab) {
    console.warn("[summarize] No active tab to capture");
    return;
  }
  if (isDisallowedUrl(tab.url)) {
    console.warn("[summarize] Cannot capture chrome:// or extension pages");
    return;
  }

  let screenshotDataUrl = "";
  try {
    screenshotDataUrl = await captureVisibleTab(tab.windowId);
  } catch (err) {
    console.error("[summarize] Failed to capture screenshot:", err);
    return;
  }

  try {
    const answer = await callSummarizeLLM({
      question: questionText || "Summarize the visible page.",
      screenshotDataUrl,
    });
    debugLog("summarize.completed", { answer });
    // store last summary for this tab
    const state = getOrCreateSession(tab.id);
    state.lastSummary = (answer || "").slice(0, 500);
    fireAndForgetTabMessage(tab.id, { type: "UI_RESPONSE_SHOW", text: answer || "" }, 0);
    fireAndForgetTabMessage(tab.id, { type: "SHOW_SUMMARY", summary: answer }, 0);
    finalizeSummaryVoiceState(tab.id, keepSession);
  } catch (err) {
    console.error("[summarize] Summarization failed:", err);
    finalizeSummaryVoiceState(tab.id, keepSession);
  }
}

async function callSummarizeLLM(payload) {
  const body = {
    question: payload.question,
    screenshotDataUrl: payload.screenshotDataUrl,
  };

  const res = await fetch(SUMMARIZE_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`Summarize HTTP error: ${res.status}`);
  }

  let data;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }

  if (data && typeof data.answer === "string") return data.answer;
  const text = data && typeof data === "string" ? data : "";
  return text || "No summary available.";
}

async function observeControllerTab({ tabId, windowId, url, title }) {
  let observation = await observeTab({
    tabId,
    windowId,
    url,
    title,
  });
  if (observation && Array.isArray(observation.elements) && observation.elements.length <= 1) {
    const retried = await observeTab({
      tabId,
      windowId,
      url,
      title,
      waitMs: 350,
      frameId: observation.frameId || 0,
    });
    if (retried) {
      observation = retried;
    }
  }
  return observation;
}

async function showTaskQuestion(tabId, questionPayload) {
  const questionText = getPendingQuestionText(questionPayload);
  if (!questionText) return;
  beginQuestionListening(tabId);
  try {
    fireAndForgetTabMessage(tabId, { type: "SHOW_QUESTION", ...questionPayload }, 0);
  } catch (_) {}
}

function taskEventPayload(taskState, event, payload = {}) {
  return {
    type: "task_event",
    task_id: taskState.task_id,
    state_revision: taskState.state_revision,
    event,
    payload,
  };
}

function groundedCountsForTask(taskState) {
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  const subgoalsById = new Map(
    (taskState?.subgoal_queue || []).map((subgoal) => [subgoal.id, subgoal])
  );
  const identitiesByType = new Map();
  for (const entity of taskState?.memory?.entities || []) {
    const provenance = entity?.data?.[provenanceKey];
    if (provenance?.state !== "page_grounded" || typeof entity?.type !== "string") continue;
    const subgoal = subgoalsById.get(provenance.subgoal_id);
    const requirement = completionRequirementForSubgoal(subgoal);
    const identity = requirement && requirement.entity_type === entity.type
      ? groundedEntityIdentity(entity, requirement)
      : (typeof entity.entity_id === "string" ? `entity:${entity.entity_id}` : null);
    if (!identity) continue;
    if (!identitiesByType.has(entity.type)) identitiesByType.set(entity.type, new Set());
    identitiesByType.get(entity.type).add(identity);
  }
  const counts = {};
  for (const [type, identities] of identitiesByType.entries()) {
    if (identities.size > 0) {
      const countKey = type === "meeting_details" ? type : `${type}s`;
      counts[countKey] = identities.size;
    }
  }
  return counts;
}

function buildSubgoalCompletedEventPayload(taskState, nextSubgoal, summary = "") {
  return {
    summary: typeof summary === "string" ? summary : "",
    next_objective: nextSubgoal?.objective || null,
    completed_subgoals: (taskState?.subgoal_queue || []).filter((subgoal) => subgoal.status === "completed").length,
    total_subgoals: (taskState?.subgoal_queue || []).length,
    terminal: !nextSubgoal,
  };
}

function resolveInterruptActionGate(tabId, reason = "resolved") {
  if (typeof tabId !== "number") return false;
  const session = getOrCreateSession(tabId);
  if (!session.interruptPending) return false;
  session.interruptPending = false;
  session.interruptStartedAt = null;
  debugLog("task.interrupt.gate", {
    tab_id: tabId,
    task_id: session.taskState?.task_id || null,
    state_revision: session.taskState?.state_revision ?? null,
    pending: false,
    reason,
  });
  return true;
}

async function waitForInterruptActionGate(session, runId) {
  while (session?.interruptPending && session.controllerRunId === runId) {
    const startedAt = Number(session.interruptStartedAt);
    if (Number.isFinite(startedAt) && Date.now() - startedAt >= INTERRUPT_ACTION_GATE_TIMEOUT_MS) {
      session.interruptPending = false;
      session.interruptStartedAt = null;
      debugLog("task.interrupt.gate", {
        task_id: session.taskState?.task_id || null,
        state_revision: session.taskState?.state_revision ?? null,
        pending: false,
        reason: "routing_timeout",
      });
      break;
    }
    await sleep(INTERRUPT_ACTION_GATE_POLL_MS);
  }
  return session?.controllerRunId === runId;
}

async function emitTaskEvent(tabId, taskState, event, payload = {}) {
  if (!taskState) return;
  const eventPayload = taskEventPayload(taskState, event, payload);
  const session = getOrCreateSession(tabId);
  session.taskEvents ??= [];
  session.taskEvents.push({ event, task_id: taskState.task_id, payload: sanitizeDebugValue(payload), at: new Date().toISOString() });
  if (session.taskEvents.length > 100) session.taskEvents.splice(0, session.taskEvents.length - 100);
  try {
    self.CoraRealtimeBridge?.sendTaskEvent?.(eventPayload, tabId);
  } catch (_) {}
  fireAndForgetTabMessage(tabId, { type: "TASK_EVENT", ...eventPayload }, 0);
  debugLog("task.event", { tab_id: tabId, event, task_id: taskState.task_id, payload });
}

async function emitSubgoalStarted(tabId, taskState, session, subgoal) {
  if (!subgoal) return;
  const key = `${taskState.state_revision}:${subgoal.id}`;
  session.announcedSubgoals ??= new Set();
  if (session.announcedSubgoals.has(key)) return;
  session.announcedSubgoals.add(key);
  await emitTaskEvent(tabId, taskState, "subgoal_started", {
    subgoal_id: subgoal.id,
    objective: subgoal.objective,
  });
}

function normalizeObservedUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:") return null;
    parsed.hash = "";
    if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    return parsed.toString();
  } catch (_) {
    return null;
  }
}

function rememberObservedUrl(session, value) {
  const normalized = normalizeObservedUrl(value);
  if (!session || !normalized) return null;
  session.observedUrls ??= new Set();
  session.observedUrls.add(normalized);
  return normalized;
}

function recordNavigationAlias(session, requestedUrl, finalUrl) {
  const requested = normalizeObservedUrl(requestedUrl);
  const final = normalizeObservedUrl(finalUrl);
  if (!session || !requested || !final) return null;
  session.navigationAliases ??= new Map();
  if (requested !== final) session.navigationAliases.set(requested, final);
  rememberObservedUrl(session, final);
  return { requested_url: requested, final_url: final };
}

function resolveNavigationAlias(session, value) {
  let current = normalizeObservedUrl(value);
  if (!current) return null;
  const aliases = session?.navigationAliases instanceof Map ? session.navigationAliases : new Map();
  const seen = new Set();
  while (aliases.has(current) && !seen.has(current)) {
    seen.add(current);
    current = aliases.get(current);
  }
  return current;
}

function evidenceUrlsEquivalent(session, left, right) {
  const normalizedLeft = resolveNavigationAlias(session, left);
  const normalizedRight = resolveNavigationAlias(session, right);
  return !!normalizedLeft && normalizedLeft === normalizedRight;
}

function completionRequirementForSubgoal(subgoal) {
  const proposed = subgoal?.execution?.type === "browser_agent"
    ? subgoal.execution?.arguments?.completion_requirement
    : null;
  if (!proposed) return null;
  return self.validateCompletionRequirement(proposed, "completion_requirement");
}

function hasMeaningfulEvidenceValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return false;
}

function entityHasRequiredEvidence(entity, requirement) {
  return requirement.required_fields.every((field) => hasMeaningfulEvidenceValue(entity?.data?.[field]));
}

function validateWorkerMemoryPatchAuthority(taskState, memoryPatch) {
  const patch = self.validateMemoryPatch(memoryPatch);
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  const groundedIds = new Set(
    (taskState?.memory?.entities || [])
      .filter((entity) => entity?.data?.[provenanceKey]?.state === "page_grounded")
      .map((entity) => entity.entity_id)
  );
  const forbiddenRemoval = patch.entity_remove.find((entityId) => groundedIds.has(entityId));
  if (forbiddenRemoval) {
    throw new Error(`worker cannot remove controller-grounded entity: ${forbiddenRemoval}`);
  }
  return patch;
}

function getTouchedEntityEvidence(taskState, entityIdsBefore, memoryPatch) {
  const touched = new Map();
  for (const entity of taskState?.memory?.entities || []) {
    if (!entityIdsBefore.has(entity.entity_id)) touched.set(entity.entity_id, null);
  }
  for (const update of memoryPatch.entity_update || []) {
    touched.set(update.entity_id, new Set(Object.keys(update.data_patch || {})));
  }
  return touched;
}

function createEvidenceContext(observation, dispatchId, subgoal) {
  return {
    dispatch_id: dispatchId,
    subgoal_id: subgoal?.id || "",
    observed_url: normalizeObservedUrl(observation?.url || ""),
    observed_title: typeof observation?.title === "string" ? observation.title.trim() : "",
    observation_usable: !!observation
      && !!normalizeObservedUrl(observation?.url || "")
      && (
        (typeof observation?.pageContext === "string" && observation.pageContext.trim().length > 0)
        || (Array.isArray(observation?.elements) && observation.elements.length > 0)
      ),
  };
}

function stampGroundedEntityProvenance(options) {
  const { taskState, subgoal, evidenceContext, touchedEntities, session } = options || {};
  const requirement = completionRequirementForSubgoal(subgoal);
  const report = { grounded: [], rejected: [] };
  if (!requirement || !(touchedEntities instanceof Map)) return report;
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  const observedUrl = normalizeObservedUrl(evidenceContext?.observed_url || "");

  for (const entity of taskState?.memory?.entities || []) {
    if (!touchedEntities.has(entity.entity_id) || entity.type !== requirement.entity_type) continue;
    const changedFields = touchedEntities.get(entity.entity_id);
    if (changedFields instanceof Set
        && !requirement.required_fields.some((field) => changedFields.has(field))) {
      report.rejected.push({ entity_id: entity.entity_id, reason: "required_fields_not_updated" });
      continue;
    }
    if (!evidenceContext?.observation_usable || !observedUrl) {
      report.rejected.push({ entity_id: entity.entity_id, reason: "observation_unusable" });
      continue;
    }
    if (!entityHasRequiredEvidence(entity, requirement)) {
      report.rejected.push({ entity_id: entity.entity_id, reason: "required_fields_missing" });
      continue;
    }
    if (requirement.distinct_by === "page_url"
        && !evidenceUrlsEquivalent(session, entity.data?.url, observedUrl)) {
      report.rejected.push({ entity_id: entity.entity_id, reason: "entity_url_not_observed" });
      continue;
    }
    entity.data[provenanceKey] = {
      state: "page_grounded",
      observed_url: observedUrl,
      observed_at: new Date().toISOString(),
      dispatch_id: evidenceContext.dispatch_id,
      subgoal_id: subgoal.id,
    };
    report.grounded.push({ entity_id: entity.entity_id, observed_url: observedUrl });
  }
  return report;
}

function groundedEntityIdentity(entity, requirement) {
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  if (requirement.distinct_by === "page_url") {
    return normalizeObservedUrl(entity?.data?.[provenanceKey]?.observed_url || "");
  }
  const memoryKey = typeof entity?.data?.memory_key === "string" ? entity.data.memory_key.trim() : "";
  if (memoryKey) return `memory:${memoryKey}`;
  const url = normalizeObservedUrl(entity?.data?.url || "");
  if (url) return `url:${url}`;
  return typeof entity?.entity_id === "string" ? `entity:${entity.entity_id}` : null;
}

function evaluateCompletionRequirement(taskState, subgoal) {
  const requirement = completionRequirementForSubgoal(subgoal);
  if (!requirement) {
    return { required: false, satisfied: true, verified_count: 0, required_count: 0, remaining: 0, verified_entities: [], rejected_entities: [] };
  }
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  const seen = new Set();
  const verified = [];
  const rejected = [];
  for (const entity of taskState?.memory?.entities || []) {
    if (entity.type !== requirement.entity_type) continue;
    const provenance = entity?.data?.[provenanceKey];
    if (provenance?.state !== "page_grounded" || provenance?.subgoal_id !== subgoal.id) {
      rejected.push({ entity_id: entity.entity_id, reason: "no_matching_controller_provenance" });
      continue;
    }
    if (!entityHasRequiredEvidence(entity, requirement)) {
      rejected.push({ entity_id: entity.entity_id, reason: "required_fields_missing" });
      continue;
    }
    const identity = groundedEntityIdentity(entity, requirement);
    if (!identity || seen.has(identity)) {
      rejected.push({ entity_id: entity.entity_id, reason: "duplicate_or_missing_identity" });
      continue;
    }
    seen.add(identity);
    verified.push({ entity_id: entity.entity_id, observed_url: provenance.observed_url });
  }
  const verifiedCount = verified.length;
  return {
    required: true,
    satisfied: verifiedCount >= requirement.minimum_count,
    verified_count: verifiedCount,
    required_count: requirement.minimum_count,
    remaining: Math.max(0, requirement.minimum_count - verifiedCount),
    verified_entities: verified,
    rejected_entities: rejected,
  };
}

function recordEvidenceStep(session, subgoal, beforeEvaluation, afterEvaluation) {
  session.evidenceProgress ??= new Map();
  const previous = session.evidenceProgress.get(subgoal.id) || {
    verified_count: beforeEvaluation?.verified_count || 0,
    no_progress_steps: 0,
    no_progress_done_attempts: 0,
    satisfied_continuation_attempts: 0,
  };
  const beforeCount = beforeEvaluation?.verified_count || 0;
  const afterCount = afterEvaluation?.verified_count || 0;
  const madeProgress = afterCount > beforeCount || afterCount > (previous.verified_count || 0);
  const next = {
    ...previous,
    verified_count: afterCount,
    no_progress_steps: madeProgress ? 0 : (previous.no_progress_steps || 0) + 1,
    no_progress_done_attempts: madeProgress ? 0 : (previous.no_progress_done_attempts || 0),
    satisfied_continuation_attempts: afterEvaluation?.satisfied
      ? (previous.satisfied_continuation_attempts || 0)
      : 0,
  };
  session.evidenceProgress.set(subgoal.id, next);
  return {
    ...next,
    made_progress: madeProgress,
    feedback_due: !afterEvaluation?.satisfied
      && next.no_progress_steps >= MAX_EVIDENCE_NO_PROGRESS_STEPS,
  };
}

function recordEvidenceCompletionAttempt(session, subgoal, evaluation, madeProgressOverride = null) {
  session.evidenceProgress ??= new Map();
  const previous = session.evidenceProgress.get(subgoal.id);
  const madeProgress = madeProgressOverride === true
    || (!previous || evaluation.verified_count > previous.verified_count);
  const noProgressDoneAttempts = madeProgress ? 0 : (previous.no_progress_done_attempts || 0) + 1;
  const next = {
    ...(previous || {}),
    verified_count: evaluation.verified_count,
    no_progress_done_attempts: noProgressDoneAttempts,
  };
  session.evidenceProgress.set(subgoal.id, next);
  return {
    ...next,
    made_progress: madeProgress,
    stalled: noProgressDoneAttempts >= MAX_EVIDENCE_STALL_ATTEMPTS,
  };
}

function clearEvidenceProgress(session, subgoalId) {
  if (session?.evidenceProgress instanceof Map) session.evidenceProgress.delete(subgoalId);
}

function dependencyEvidenceRequirements(taskState, subgoal) {
  const byId = new Map((taskState?.subgoal_queue || []).map((item) => [item.id, item]));
  const governed = new Map();
  const visited = new Set();
  const visit = (subgoalId) => {
    if (visited.has(subgoalId)) return;
    visited.add(subgoalId);
    const dependency = byId.get(subgoalId);
    if (!dependency || dependency.status !== "completed") return;
    const requirement = completionRequirementForSubgoal(dependency);
    if (requirement) {
      if (!governed.has(requirement.entity_type)) governed.set(requirement.entity_type, new Set());
      governed.get(requirement.entity_type).add(dependency.id);
    }
    for (const nestedId of dependency.depends_on || []) visit(nestedId);
  };
  for (const dependencyId of subgoal?.depends_on || []) visit(dependencyId);
  return governed;
}

function evidenceFilteredEntitiesForSubgoal(taskState, subgoal) {
  const entities = Array.isArray(taskState?.memory?.entities) ? taskState.memory.entities : [];
  const governed = dependencyEvidenceRequirements(taskState, subgoal);
  if (!governed.size) return entities;
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  return entities.filter((entity) => {
    const allowedSubgoalIds = governed.get(entity.type);
    if (!allowedSubgoalIds) return true;
    const provenance = entity?.data?.[provenanceKey];
    return provenance?.state === "page_grounded" && allowedSubgoalIds.has(provenance.subgoal_id);
  });
}

function deriveManagedDeliveryIntent(taskState, subgoal) {
  const proposed = subgoal?.execution?.type === "browser_agent"
    ? subgoal.execution?.arguments?.delivery
    : null;
  if (proposed && typeof proposed === "object" && !Array.isArray(proposed)) {
    try {
      return self.validateDeliveryIntent(proposed);
    } catch (_) {}
  }

  const goal = String(taskState?.goal || "").trim();
  const normalizedGoal = goal.toLowerCase();
  const pureNavigation = /^(open|go to|navigate to|visit|take me to)\b/.test(normalizedGoal)
    && !/\b(and|then|search|find|read|summari[sz]e|explain|compare|research|show|tell|add|prepare|fill|choose|select)\b/.test(normalizedGoal);
  if (pureNavigation) {
    return { response_required: false, response_style: "brief" };
  }
  if (/\b(detailed|in[- ]depth|comprehensive|thorough|deep dive|research|compare|comparison|overview)\b/.test(normalizedGoal)) {
    return { response_required: true, response_style: "detailed" };
  }
  if (/\b(summari[sz]e|summary|explain|answer|present|report|tell me|show me|options|sources?|citations?|links?)\b/.test(normalizedGoal)) {
    return { response_required: true, response_style: "standard" };
  }
  return { response_required: true, response_style: "brief" };
}

function isGenericDeliveryStatus(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!text) return true;
  return /^(final\s+)?(summary|response|result|overview|answer)\s+(is\s+)?(prepared|stored|ready|complete|completed)(\s+and\s+(prepared|stored|ready|complete|completed))*[.!]*$/.test(text)
    || /^(task|work)\s+(is\s+)?(complete|completed|done)[.!]*$/.test(text)
    || /^(final\s+)?(summary|response|result|overview|answer)\s+prepared\s+and\s+stored[.!]*$/.test(text)
    || (text.length < 180 && /\b(summary|response|result|overview|answer)\b/.test(text) && /\b(prepared|stored|ready)\b/.test(text));
}

function verifiedDeliverySources(rawSources, session, taskState) {
  if (!Array.isArray(rawSources)) return [];
  const provenanceKey = self.CORA_CONTROLLER_PROVENANCE_KEY || "_controller_provenance";
  const groundedEntities = (taskState?.memory?.entities || []).filter(
    (entity) => entity?.data?.[provenanceKey]?.state === "page_grounded"
  );
  const verified = [];
  const seen = new Set();
  for (const candidate of rawSources) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    if (Object.keys(candidate).some((key) => key !== "title" && key !== "url")) continue;
    const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
    const url = normalizeObservedUrl(candidate.url);
    const matchedGroundedEntity = !!url && groundedEntities.find((entity) => {
      const provenance = entity.data[provenanceKey];
      return evidenceUrlsEquivalent(session, url, entity.data?.url)
        || evidenceUrlsEquivalent(session, url, provenance.observed_url);
    });
    const identity = resolveNavigationAlias(session, url);
    if (!title || !url || !matchedGroundedEntity || !identity || seen.has(identity)) continue;
    seen.add(identity);
    const groundedTitle = typeof matchedGroundedEntity.data?.title === "string"
      ? matchedGroundedEntity.data.title.trim()
      : "";
    verified.push({ title: groundedTitle || title, url });
    if (verified.length >= MAX_DELIVERY_SOURCES) break;
  }
  return verified;
}

function storedFinalAnswer(taskState) {
  const entities = Array.isArray(taskState?.memory?.entities) ? taskState.memory.entities : [];
  for (let index = entities.length - 1; index >= 0; index -= 1) {
    const value = entities[index]?.data?.final_summary;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function buildManagedTaskDelivery(taskState, subgoal, workerOutput, session, fallbackSummary = "Task completed.") {
  const intent = deriveManagedDeliveryIntent(taskState, subgoal);
  if (!intent.response_required) return null;

  const output = subgoal?.output && typeof subgoal.output === "object" && !Array.isArray(subgoal.output)
    ? subgoal.output
    : {};
  const rawResult = output.result && typeof output.result === "object" && !Array.isArray(output.result)
    ? output.result
    : null;
  const result = Object.keys(output).length === 1
    && Object.prototype.hasOwnProperty.call(output, "result")
    && rawResult
    && Object.keys(rawResult).length === 2
    && Object.prototype.hasOwnProperty.call(rawResult, "text")
    && Object.prototype.hasOwnProperty.call(rawResult, "sources")
    && typeof rawResult.text === "string"
    && Array.isArray(rawResult.sources)
      ? rawResult
      : null;
  const candidates = [
    result?.text,
    output.summary,
    storedFinalAnswer(taskState),
    workerOutput?.summary,
    fallbackSummary,
  ];
  let text = "";
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const normalized = candidate.trim();
    if (intent.response_style !== "brief" && isGenericDeliveryStatus(normalized)) continue;
    text = normalized;
    break;
  }
  if (!text) {
    text = "I completed the browser work, but the requested explanation was not returned.";
  }
  return {
    delivery_id: `${taskState.task_id}:${taskState.state_revision}:result`,
    response_style: intent.response_style,
    text,
    sources: verifiedDeliverySources(result?.sources, session, taskState),
  };
}

async function emitTaskCompletedWithDelivery(tabId, taskState, subgoal, workerOutput, session, fallbackSummary = "Task completed.") {
  const delivery = buildManagedTaskDelivery(taskState, subgoal, workerOutput, session, fallbackSummary);
  if (delivery) {
    session.lastDeliveredTaskResult = delivery;
    fireAndForgetTabMessage(tabId, {
      type: "UI_TASK_RESULT",
      task_id: taskState.task_id,
      delivery_id: delivery.delivery_id,
      response_style: delivery.response_style,
      text: delivery.text,
      sources: delivery.sources,
      speak: true,
    }, 0);
    await emitTaskEvent(tabId, taskState, "task_completed", {
      summary: delivery.text,
      text: delivery.text,
      sources: delivery.sources,
      delivery_id: delivery.delivery_id,
      response_style: delivery.response_style,
      response_required: true,
    });
    return delivery;
  }
  session.lastDeliveredTaskResult = null;
  await emitTaskEvent(tabId, taskState, "task_completed", {
    summary: fallbackSummary || "Task completed.",
    response_required: false,
  });
  return null;
}

async function emitTaskFailureWithDelivery(tabId, taskState, summary = "I couldn't complete that request.") {
  const session = getOrCreateSession(tabId);
  const text = typeof summary === "string" && summary.trim()
    ? summary.trim()
    : "I couldn't complete that request.";
  const deliveryId = `${taskState.task_id}:${taskState.state_revision}:error`;
  const delivery = {
    delivery_id: deliveryId,
    response_style: "brief",
    text,
    sources: [],
  };
  session.lastDeliveredTaskResult = delivery;
  fireAndForgetTabMessage(tabId, {
    type: "UI_TASK_RESULT",
    task_id: taskState.task_id,
    delivery_id: deliveryId,
    response_style: "brief",
    text,
    sources: [],
    speak: true,
  }, 0);
  await emitTaskEvent(tabId, taskState, "task_failed", {
    error: taskState.error,
    summary: text,
    text,
    delivery_id: deliveryId,
    response_required: true,
  });
  return delivery;
}

async function finalizeTaskSession(tabId) {
  resolveInterruptActionGate(tabId, "task_finalized");
  const shouldClearActiveState = activeAgentTabId === tabId;
  if (shouldClearActiveState) {
    activeAgentTabId = null;
    activeAgentMode = null;
    isAgentRunning = false;
    console.log("[agent] Stopped");
  }
  try {
    const tab = await getTabById(tabId);
    if (tab) {
      await notifyAgentUi(tab.id, false);
      endVoiceSession(tab.id);
    }
  } catch (_) {}
}

function recordControllerFailure(taskState, session, action, summary, detail, options = {}) {
  const failureDetail = detail || summary || "controller_failure";
  const category = options.category || "browser_action";
  const maxFailures = Number.isInteger(options.maxFailures) && options.maxFailures > 0
    ? options.maxFailures
    : MAX_CONTROLLER_FAILURES;
  const failures = incrementControllerFailure(session, category);
  taskState.error = failureDetail;
  updateTaskLastStep(taskState, action, summary || failureDetail, {
    status: "failed",
    detail: failureDetail,
  });
  appendHistory(taskState, summary || failureDetail);
  session.lastSummary = taskState.last_step.summary;
  if (action) {
    session.lastAction = {
      action: action.type,
      value: action.value,
      info: failureDetail,
    };
  }
  if (options.terminal === true || failures >= maxFailures) {
    taskState.task_status = "failed";
  }
  return failures;
}

function recordSuccessfulStep(taskState, session, action, summary, detail) {
  resetControllerFailureState(session);
  updateTaskLastStep(taskState, action, summary, {
    status: "executed",
    detail,
  });
  appendHistory(taskState, summary);
  session.lastSummary = taskState.last_step.summary;
}

function normalizeActionPageUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    parsed.hash = "";
    return parsed.toString();
  } catch (_) {
    return value.trim();
  }
}

function compactObservationSignature(observation) {
  const elements = Array.isArray(observation?.elements) ? observation.elements : [];
  const elementSignature = elements.slice(0, 80).map((element) => [
    element?.index ?? null,
    element?.role || "",
    element?.accessibleName || "",
    element?.innerText || "",
    element?.safe_href || null,
  ]);
  return JSON.stringify({
    title: observation?.title || "",
    page_context: observation?.pageContext || "",
    elements: elementSignature,
  });
}

function normalizeScrollState(value) {
  if (!value || typeof value !== "object") return null;
  const numberOrZero = (item) => Number.isFinite(Number(item)) ? Number(item) : 0;
  return {
    x: numberOrZero(value.x),
    y: numberOrZero(value.y),
    max_y: Math.max(0, numberOrZero(value.max_y)),
    viewport_height: Math.max(0, numberOrZero(value.viewport_height)),
    document_height: Math.max(0, numberOrZero(value.document_height)),
  };
}

function managedScrollObservationSignature(observation) {
  const scroll = normalizeScrollState(observation?.scrollState);
  return JSON.stringify({
    url: normalizeActionPageUrl(observation?.url || ""),
    scroll_y: scroll ? Math.round(scroll.y / 8) * 8 : null,
    max_y: scroll ? Math.round(scroll.max_y / 8) * 8 : null,
    content: compactObservationSignature(observation),
  });
}

function resetManagedScrollProgress(session) {
  if (!session) return;
  session.pendingScrollVerification = null;
  session.managedScrollProgress = null;
}

function recordPendingScrollVerification(options) {
  const {
    session,
    taskState,
    observation,
    action,
    summary,
    evidenceEvaluation,
    evidenceMadeProgress,
  } = options || {};
  if (!session || !taskState || action?.type !== "scroll") return null;
  if (
    evidenceMadeProgress
    || !session.managedScrollProgress
    || session.managedScrollProgress.subgoal_id !== taskState.active_subgoal_id
  ) {
    session.managedScrollProgress = {
      subgoal_id: taskState.active_subgoal_id,
      consecutive_scrolls: 0,
      no_progress_scrolls: 0,
      baseline_verified_count: evidenceEvaluation?.verified_count || 0,
      recent_signatures: [],
    };
  }
  const state = session.managedScrollProgress;
  const beforeSignature = managedScrollObservationSignature(observation);
  if (!state.recent_signatures.length) state.recent_signatures.push(beforeSignature);
  session.pendingScrollVerification = {
    action: { type: action.type, value: action.value },
    summary: typeof summary === "string" ? summary : "",
    subgoal_id: taskState.active_subgoal_id,
    before_scroll: normalizeScrollState(observation?.scrollState),
    before_signature: beforeSignature,
  };
  return session.pendingScrollVerification;
}

function resolvePendingScrollVerification(session, taskState, observation) {
  const pending = session?.pendingScrollVerification;
  if (!pending || !taskState || !observation) return null;
  session.pendingScrollVerification = null;

  if (pending.subgoal_id !== taskState.active_subgoal_id) {
    resetManagedScrollProgress(session);
    return null;
  }

  const state = session.managedScrollProgress || {
    subgoal_id: pending.subgoal_id,
    consecutive_scrolls: 0,
    no_progress_scrolls: 0,
    baseline_verified_count: 0,
    recent_signatures: [pending.before_signature],
  };
  session.managedScrollProgress = state;
  const afterScroll = normalizeScrollState(observation.scrollState);
  const afterSignature = managedScrollObservationSignature(observation);
  const positionChanged = !!pending.before_scroll && !!afterScroll
    && Math.abs(afterScroll.y - pending.before_scroll.y) >= 4;
  const contentChanged = compactObservationSignature(observation)
    !== JSON.parse(pending.before_signature || "{}").content;
  const effectDetected = positionChanged || contentChanged;
  const cycleDetected = effectDetected
    && state.recent_signatures.slice(-4).includes(afterSignature)
    && afterSignature !== pending.before_signature;

  state.consecutive_scrolls += 1;
  if (!effectDetected || cycleDetected) state.no_progress_scrolls += 1;
  else state.no_progress_scrolls = 0;
  state.recent_signatures.push(afterSignature);
  state.recent_signatures = state.recent_signatures.slice(-5);

  const evidenceEvaluation = evaluateCompletionRequirement(taskState, getCurrentSubgoal(taskState));
  const evidenceStalled = evidenceEvaluation.required
    && evidenceEvaluation.verified_count <= state.baseline_verified_count
    && state.consecutive_scrolls >= MAX_EVIDENCE_NO_PROGRESS_STEPS;
  const stalled = state.no_progress_scrolls >= MAX_NO_PROGRESS_SCROLLS
    || state.consecutive_scrolls > MAX_CONSECUTIVE_SCROLLS;

  let error = null;
  let detail = null;
  if (!effectDetected) {
    error = "scroll_no_progress";
    detail = "scroll_no_progress: the page position and visible content did not materially change; choose another action";
  } else if (cycleDetected) {
    error = "scroll_cycle_no_progress";
    detail = "scroll_cycle_no_progress: scrolling returned to a recently observed page state without evidence progress; do not repeat the cycle";
  } else if (evidenceStalled) {
    error = "evidence_not_recorded";
    detail = `evidence_not_recorded: ${state.consecutive_scrolls} consecutive scrolls produced no grounded evidence; store visible qualifying evidence or change strategy before scrolling again`;
  }

  if (detail) taskState.error = detail;
  updateTaskLastStep(taskState, pending.action, pending.summary, {
    status: error ? "no_progress" : "effect_detected",
    effect: error ? "none" : "scroll_changed_page_state",
    error,
    detail: detail || "scroll_changed_page_state",
    previous_scroll_y: pending.before_scroll?.y ?? null,
    current_scroll_y: afterScroll?.y ?? null,
    consecutive_scrolls: state.consecutive_scrolls,
    no_progress_scrolls: state.no_progress_scrolls,
    verified_count: evidenceEvaluation.verified_count,
    required_count: evidenceEvaluation.required_count,
  });
  debugLog("browser_action.scroll_effect", {
    task_id: taskState.task_id,
    subgoal_id: taskState.active_subgoal_id,
    action: pending.action,
    effect_detected: effectDetected,
    cycle_detected: cycleDetected,
    evidence_stalled: evidenceStalled,
    consecutive_scrolls: state.consecutive_scrolls,
    no_progress_scrolls: state.no_progress_scrolls,
    previous_scroll_y: pending.before_scroll?.y ?? null,
    current_scroll_y: afterScroll?.y ?? null,
    error,
    stalled,
  });
  return { effectDetected, cycleDetected, evidenceStalled, error, stalled };
}

function clickActionSignature(taskState, pageUrl, index) {
  return [
    taskState?.active_subgoal_id || "",
    normalizeActionPageUrl(pageUrl),
    "click_index",
    Number(index),
  ].join("|");
}

function clearClickNoProgressState(session) {
  if (!session) return;
  session.pendingClickVerification = null;
  session.blockedClickActions = new Map();
}

function recordPendingClickVerification({ session, taskState, observation, action, summary, executed, tabId }) {
  if (!session || !taskState || action?.type !== "click_index") return null;
  const pending = {
    action: { type: action.type, value: action.value },
    summary: typeof summary === "string" ? summary : "",
    subgoal_id: taskState.active_subgoal_id,
    source_tab_id: tabId,
    before_url: observation?.url || "",
    before_signature: compactObservationSignature(observation),
    expected_target: executed?.expectedTarget || null,
    actual_target: executed?.actualTarget || null,
    probe_id: executed?.probeId || null,
    followed_tab_id: executed?.followedTabId ?? null,
  };
  session.pendingClickVerification = pending;
  updateTaskLastStep(taskState, action, summary, {
    status: "verification_pending",
    detail: "click_attempted",
    target_verified: executed?.targetVerified === true,
    target: pending.actual_target || pending.expected_target,
  });
  appendHistory(taskState, summary);
  session.lastSummary = taskState.last_step.summary;
  session.lastAction = {
    action: action.type,
    value: action.value,
    info: "click_attempted",
  };
  return pending;
}

function resolvePendingClickVerification(session, taskState, observation, tabId) {
  const pending = session?.pendingClickVerification;
  if (!pending || !taskState || !observation) return null;
  session.pendingClickVerification = null;

  const beforeUrl = normalizeActionPageUrl(pending.before_url);
  const afterUrl = normalizeActionPageUrl(observation.url || "");
  const navigationChanged = !!beforeUrl && !!afterUrl && beforeUrl !== afterUrl;
  const newTabOpened = pending.followed_tab_id !== null || pending.source_tab_id !== tabId;
  const probe = observation.clickEffectProbe?.probe_id === pending.probe_id
    ? observation.clickEffectProbe
    : null;
  const controlChanged = probe?.control_state_changed === true;
  const surfaceChanged = probe?.surface_state_changed === true;
  const pageChanged = compactObservationSignature(observation) !== pending.before_signature;
  const targetWasLink = pending.expected_target?.role === "link" || !!pending.expected_target?.safe_href;
  const expectedHref = normalizeActionPageUrl(pending.expected_target?.safe_href || "");
  const linkExpectedNavigation = targetWasLink && !!expectedHref && expectedHref !== beforeUrl;
  const meaningfulPageChange = linkExpectedNavigation
    ? surfaceChanged
    : (probe ? probe.mutation_observed === true : pageChanged);

  const effects = [];
  if (newTabOpened) effects.push("new_tab");
  if (navigationChanged) effects.push("navigation");
  if (controlChanged) effects.push("control_state_changed");
  if (surfaceChanged) effects.push("dialog_or_menu_changed");
  if (meaningfulPageChange && !controlChanged && !surfaceChanged) effects.push("page_changed");
  const effectDetected = effects.length > 0;

  if (effectDetected) {
    taskState.error = null;
    updateTaskLastStep(taskState, pending.action, pending.summary, {
      status: "effect_detected",
      effect: effects[0],
      effects,
      target_verified: true,
      previous_url: pending.before_url,
      current_url: observation.url || "",
    });
    resetControllerFailureState(session);
    session.blockedClickActions = new Map();
  } else {
    const signature = clickActionSignature(taskState, pending.before_url, pending.action.value);
    session.blockedClickActions ??= new Map();
    session.blockedClickActions.set(signature, {
      rejected_attempts: 0,
      target: pending.actual_target || pending.expected_target,
    });
    taskState.error = "click_no_effect: the selected target was clicked but the page did not show a meaningful effect; do not repeat the same click unchanged";
    updateTaskLastStep(taskState, pending.action, pending.summary, {
      status: "no_effect",
      effect: "none",
      error: "click_no_effect",
      target_verified: true,
      previous_url: pending.before_url,
      current_url: observation.url || "",
      target: pending.actual_target || pending.expected_target,
    });
  }

  debugLog("browser_action.effect", {
    tab_id: tabId,
    task_id: taskState.task_id,
    subgoal_id: taskState.active_subgoal_id,
    action: pending.action,
    expected_target: pending.expected_target,
    actual_target: pending.actual_target,
    probe,
    status: effectDetected ? "effect_detected" : "no_effect",
    effects,
    previous_url: pending.before_url,
    current_url: observation.url || "",
  });
  return { effectDetected, effects };
}

async function runTaskStateControllerLoop({ agentTabId, agentWindowId, runId }) {
  let taskTabId = agentTabId;
  let taskWindowId = agentWindowId;
  const session = getOrCreateSession(taskTabId);
  debugLog("controller.loop.start", {
    tab_id: taskTabId,
    window_id: taskWindowId,
    run_id: runId,
    task_state: debugTaskStateSnapshot(getCurrentTaskState(taskTabId)),
  });

  // state_revision is the controller's revision lock. Any worker result produced for an older
  // revision is discarded before it can execute actions or mutate memory.
  while (session.controllerRunId === runId) {
    const taskState = getCurrentTaskState(taskTabId);
    if (!taskState || taskState.task_status !== "running") {
      break;
    }

    const activeSubgoal = selectRunnableSubgoal(taskState);
    if (!activeSubgoal) {
      if (nextPendingSubgoal(taskState)) {
        await failManagedTask(taskTabId, taskState, null, "blocked_dependency", "Task failed because remaining work is blocked by dependencies.");
      } else {
        taskState.task_status = "completed";
        await emitTaskCompletedWithDelivery(
          taskTabId,
          taskState,
          getCurrentSubgoal(taskState),
          null,
          session,
          taskState.last_step?.summary || "Task completed."
        );
      }
      break;
    }
    await emitSubgoalStarted(taskTabId, taskState, session, activeSubgoal);

    const currentTab = await getTabById(taskTabId);
    if (!currentTab) {
      await failManagedTask(taskTabId, taskState, activeSubgoal, "Agent tab no longer exists", "Task failed because the tab closed.");
      break;
    }

    if (activeSubgoal.execution.type === "url_profile") {
      const result = await executeUrlProfileSubgoal({ taskState, subgoal: activeSubgoal, session, tabId: taskTabId });
      if (result.status === "waiting_user" || result.status === "failed" || taskState.task_status !== "running") break;
      await sleep(100);
      continue;
    }

    if (isDisallowedUrl(currentTab.url)) {
      await failManagedTask(taskTabId, taskState, activeSubgoal, "Cannot run agent on chrome:// or extension pages", "Task failed because the current page is not injectable.");
      break;
    }

    const observation = await observeControllerTab({
      tabId: taskTabId,
      windowId: taskWindowId,
      url: currentTab.url,
      title: currentTab.title,
    });

    if (!observation) {
      recordControllerFailure(taskState, session, null, "Observation failed.", "Could not observe the page.");
      if (taskState.task_status === "failed") break;
      await sleep(250);
      continue;
    }

    resolvePendingClickVerification(session, taskState, observation, taskTabId);
    const scrollVerification = resolvePendingScrollVerification(session, taskState, observation);
    if (scrollVerification?.stalled) {
      await failManagedTask(
        taskTabId,
        taskState,
        activeSubgoal,
        "action_progress_stalled",
        "Task failed because repeated scrolling made no meaningful page or evidence progress."
      );
      break;
    }

    rememberObservedUrl(session, observation.url || currentTab.url || "");
    session.lastPageContext = observation.pageContext || session.lastPageContext || "";
    await notifyAgentUi(taskTabId, true);
    const workerInput = await buildWorkerInput(taskState, observation);
    session.workerDispatchCounter = (session.workerDispatchCounter || 0) + 1;
    const dispatchId = `${taskState.task_id}:${taskState.state_revision}:${session.workerDispatchCounter}`;
    workerInput.dispatch_id = dispatchId;
    const evidenceContext = createEvidenceContext(observation, dispatchId, activeSubgoal);
    const usingTerraFallback = applyPendingWorkerFallback(session, workerInput);
    debugLog("worker.call.input", {
      dispatch_id: dispatchId,
      tab_id: taskTabId,
      run_id: runId,
      worker_input: workerInput,
      task_state: debugTaskStateSnapshot(taskState),
    });

    let workerOutput;
    let workerRequestAttempts = 0;
    try {
      while (true) {
        workerRequestAttempts += 1;
        try {
          workerOutput = await self.requestWorkerStep({
            workerInput,
          });
          break;
        } catch (requestError) {
          const retryIndex = workerRequestAttempts - 1;
          if (
            !shouldReplayExactWorkerRequestAfterAuthFailure(requestError)
            || retryIndex >= TRANSIENT_AUTH_EXACT_RETRY_DELAYS_MS.length
          ) {
            throw requestError;
          }

          const retryDelayMs = TRANSIENT_AUTH_EXACT_RETRY_DELAYS_MS[retryIndex];
          debugLog("worker.call.retry", {
            dispatch_id: dispatchId,
            tab_id: taskTabId,
            run_id: runId,
            retry_attempt: retryIndex + 1,
            maximum_retries: TRANSIENT_AUTH_EXACT_RETRY_DELAYS_MS.length,
            delay_ms: retryDelayMs,
            exact_replay: true,
            state_revision: workerInput.state_revision,
            diagnosis: requestError?.backendDiagnostics?.diagnosis || null,
            server_instance_id: requestError?.backendDiagnostics?.server_instance_id || null,
            key_fingerprint: requestError?.backendDiagnostics?.client_key_fingerprint || null,
            upstream_request_id: requestError?.backendDiagnostics?.upstream?.request_id || null,
          });
          await sleep(retryDelayMs);
          if (session.controllerRunId !== runId) return;
        }
      }
      if (usingTerraFallback) session.workerFallbackPending = null;
      debugLog("worker.call.output", {
        dispatch_id: dispatchId,
        tab_id: taskTabId,
        run_id: runId,
        request_attempts: workerRequestAttempts,
        worker_output: workerOutput,
      });
    } catch (err) {
      if (session.controllerRunId !== runId) return;
      if (usingTerraFallback) session.workerFallbackPending = null;
      const terraFallbackScheduled = scheduleTerraWorkerFallback(
        session,
        err,
        dispatchId,
        usingTerraFallback,
      );
      const errorMessage = err?.message || "worker_output_invalid";
      const classification = classifyWorkerRequestFailure(err);
      if (terraFallbackScheduled) {
        classification.retryable = true;
        classification.maxFailures = Math.max(2, classification.maxFailures);
        classification.delayMs = 0;
        classification.summary = "Primary worker unavailable; retrying once with Terra.";
      }
      debugLog("worker.call.error", {
        dispatch_id: dispatchId,
        tab_id: taskTabId,
        run_id: runId,
        error: errorMessage,
        http_status: Number.isInteger(err?.httpStatus) ? err.httpStatus : null,
        error_code: err?.code || null,
        failure_category: classification.category,
        retryable: classification.retryable,
        terra_fallback_scheduled: terraFallbackScheduled,
        backend_diagnostics: err?.backendDiagnostics || null,
        http_diagnostics: err?.httpDiagnostics || null,
        worker_input: workerInput,
        task_state: debugTaskStateSnapshot(taskState),
      });
      const failureCount = recordControllerFailure(
        taskState,
        session,
        null,
        classification.summary,
        errorMessage,
        {
          category: classification.category,
          maxFailures: classification.maxFailures,
          terminal: !classification.retryable,
        }
      );
      if (taskState.task_status === "failed") break;
      const backoffMs = Math.min(2000, classification.delayMs * (2 ** Math.max(0, failureCount - 1)));
      await sleep(backoffMs);
      continue;
    }

    if (session.controllerRunId !== runId) {
      return;
    }

    const latestTaskState = getCurrentTaskState(taskTabId);
    if (discardStaleWorkerOutput(latestTaskState, workerOutput)) {
      debugLog("worker.call.stale", {
        tab_id: taskTabId,
        run_id: runId,
        current_revision: latestTaskState?.state_revision,
        worker_revision: workerOutput?.state_revision,
      });
      console.log("[controller] Discarded stale worker output for revision", workerOutput?.state_revision);
      continue;
    }

    const action = workerOutput.action;
    const summary = workerOutput.summary;
    const subgoalDone = workerOutput.subgoal_done;
    let validatedMemoryPatch;
    try {
      validatedMemoryPatch = validateWorkerMemoryPatchAuthority(latestTaskState, workerOutput.memory_patch);
    } catch (error) {
      recordControllerFailure(
        latestTaskState,
        session,
        action,
        "Worker attempted an invalid memory mutation.",
        error?.message || "worker_memory_authority_violation",
        { category: "worker_validation" }
      );
      if (latestTaskState.task_status === "failed") break;
      await sleep(250);
      continue;
    }

    if (action.type === "ask_user" && !workerOutput.needs_user) {
      recordControllerFailure(
        latestTaskState,
        session,
        action,
        "Worker asked for user input with no needs_user payload.",
        "ask_user requires needs_user"
      );
      if (latestTaskState.task_status === "failed") break;
      await sleep(250);
      continue;
    }

    if (workerOutput.needs_user) {
      const memoryResolution = await resolveWorkerQuestionFromMemory({
        taskState: latestTaskState,
        needsUser: workerOutput.needs_user,
      });
      if (memoryResolution.status === "resolved") {
        latestTaskState.error = null;
        await sleep(50);
        continue;
      }
      latestTaskState.task_status = "waiting_user";
      latestTaskState.pending_question = memoryResolution.question;
      latestTaskState.error = null;
      updateTaskLastStep(latestTaskState, action, summary, {
        status: "needs_user",
        detail: getPendingQuestionText(memoryResolution.question),
      });
      appendHistory(latestTaskState, summary);
      session.lastSummary = latestTaskState.last_step.summary;
      session.lastAction = {
        action: action.type,
        value: action.value,
        info: "waiting_user",
      };
      await emitTaskEvent(taskTabId, latestTaskState, "task_waiting_user", {
        question_id: memoryResolution.question.question_id,
        question: memoryResolution.question.question,
        value_type: memoryResolution.question.value_type,
      });
      await showTaskQuestion(taskTabId, memoryResolution.question);
      break;
    }

    if (action.type === "report_error") {
      recordControllerFailure(
        latestTaskState,
        session,
        action,
        summary,
        action.value || "worker_report_error"
      );
      if (latestTaskState.task_status === "failed") break;
      await sleep(250);
      continue;
    }

    const evidenceBeforeAction = evaluateCompletionRequirement(
      latestTaskState,
      getCurrentSubgoal(latestTaskState)
    );
    if (
      evidenceBeforeAction.required
      && evidenceBeforeAction.satisfied
      && !subgoalDone
      && action.type !== "done"
    ) {
      session.evidenceProgress ??= new Map();
      const activeEvidenceSubgoal = getCurrentSubgoal(latestTaskState);
      const previousProgress = session.evidenceProgress.get(activeEvidenceSubgoal.id) || {};
      const ignoredAttempts = (previousProgress.satisfied_continuation_attempts || 0) + 1;
      session.evidenceProgress.set(activeEvidenceSubgoal.id, {
        ...previousProgress,
        verified_count: evidenceBeforeAction.verified_count,
        satisfied_continuation_attempts: ignoredAttempts,
      });
      const detail = "completion_requirement_satisfied: required grounded evidence is complete; stop browsing and return done with the required subgoal_output";
      latestTaskState.error = detail;
      updateTaskLastStep(latestTaskState, action, summary, {
        status: "rejected",
        error: "completion_requirement_satisfied",
        detail,
        verified_count: evidenceBeforeAction.verified_count,
        required_count: evidenceBeforeAction.required_count,
      });
      debugLog("completion_requirement.action_rejected", {
        tab_id: taskTabId,
        task_id: latestTaskState.task_id,
        subgoal_id: activeEvidenceSubgoal.id,
        action,
        ignored_attempts: ignoredAttempts,
        verified_count: evidenceBeforeAction.verified_count,
        required_count: evidenceBeforeAction.required_count,
      });
      if (ignoredAttempts >= MAX_EVIDENCE_STALL_ATTEMPTS) {
        await failManagedTask(
          taskTabId,
          latestTaskState,
          activeEvidenceSubgoal,
          "completion_requirement_stalled",
          "Task failed because the worker continued browsing after the evidence requirement was satisfied."
        );
        break;
      }
      await sleep(50);
      continue;
    }

    if (action.type === "click_index") {
      const blockedSignature = clickActionSignature(latestTaskState, observation.url || currentTab.url || "", action.value);
      const blocked = session.blockedClickActions?.get(blockedSignature);
      if (blocked) {
        blocked.rejected_attempts = (blocked.rejected_attempts || 0) + 1;
        const detail = "repeated_action_no_progress: this click already produced no effect on the unchanged page; use the link's safe_href, choose another target, or change strategy";
        latestTaskState.error = detail;
        updateTaskLastStep(latestTaskState, action, summary, {
          status: "rejected",
          error: "repeated_action_no_progress",
          detail,
          target: blocked.target || null,
        });
        appendHistory(latestTaskState, summary || detail);
        session.lastSummary = latestTaskState.last_step.summary;
        session.lastAction = { action: action.type, value: action.value, info: detail };
        debugLog("browser_action.repeated_no_progress", {
          tab_id: taskTabId,
          task_id: latestTaskState.task_id,
          subgoal_id: latestTaskState.active_subgoal_id,
          action,
          target: blocked.target || null,
          rejected_attempts: blocked.rejected_attempts,
        });
        if (blocked.rejected_attempts >= MAX_REPEATED_CLICK_REJECTIONS) {
          await failManagedTask(
            taskTabId,
            latestTaskState,
            getCurrentSubgoal(latestTaskState),
            "action_progress_stalled",
            "Task failed because the worker repeatedly selected a click that had already produced no effect."
          );
          break;
        }
        await sleep(50);
        continue;
      }
    }

    let executed = { ok: true, info: "subgoal_done" };
    if (action.type !== "done") {
      if (session.interruptPending) {
        debugLog("task.interrupt.action_held", {
          tab_id: taskTabId,
          task_id: latestTaskState.task_id,
          state_revision: latestTaskState.state_revision,
          action,
        });
        const gateResolvedForRun = await waitForInterruptActionGate(session, runId);
        if (!gateResolvedForRun) return;
        const postInterruptTaskState = getCurrentTaskState(taskTabId);
        if (
          !postInterruptTaskState
          || postInterruptTaskState.task_status !== "running"
          || discardStaleWorkerOutput(postInterruptTaskState, workerOutput)
        ) {
          debugLog("task.interrupt.action_discarded", {
            tab_id: taskTabId,
            task_id: latestTaskState.task_id,
            worker_revision: workerOutput.state_revision,
            current_revision: postInterruptTaskState?.state_revision ?? null,
            current_status: postInterruptTaskState?.task_status || null,
          });
          continue;
        }
      }
      executed = await executeAction(
        taskTabId,
        action.type,
        action.value,
        session.actionHistory,
        observation.elements || [],
        currentTab.url || "",
        session,
        observation.frameId || 0
      );
    }

    if (!executed || executed.ok !== true) {
      recordControllerFailure(
        latestTaskState,
        session,
        action,
        summary,
        (executed && executed.error) || "action_failed"
      );
      if (latestTaskState.task_status === "failed") break;
      await sleep(250);
      continue;
    }

    if (executed.navigation) {
      recordNavigationAlias(
        session,
        executed.navigation.requested_url,
        executed.navigation.final_url
      );
    }

    // Worker proposes and the controller writes. Memory updates are patch-only and never replace
    // the full memory object.
    const evidenceSubgoalBeforePatch = getCurrentSubgoal(latestTaskState);
    const evidenceEvaluationBeforePatch = evaluateCompletionRequirement(
      latestTaskState,
      evidenceSubgoalBeforePatch
    );
    const entityIdsBefore = new Set(
      (latestTaskState.memory?.entities || []).map((entity) => entity.entity_id)
    );
    applyMemoryPatch(latestTaskState, validatedMemoryPatch);
    const evidenceSubgoal = getCurrentSubgoal(latestTaskState);
    const touchedEntities = getTouchedEntityEvidence(
      latestTaskState,
      entityIdsBefore,
      validatedMemoryPatch
    );
    const groundingReport = stampGroundedEntityProvenance({
      taskState: latestTaskState,
      subgoal: evidenceSubgoal,
      evidenceContext,
      touchedEntities,
      session,
    });
    if (groundingReport.grounded.length || groundingReport.rejected.length) {
      debugLog("evidence.grounding", {
        tab_id: taskTabId,
        task_id: latestTaskState.task_id,
        subgoal_id: evidenceSubgoal?.id || null,
        dispatch_id: evidenceContext.dispatch_id,
        observed_url: evidenceContext.observed_url,
        grounded_entities: groundingReport.grounded,
        rejected_entities: groundingReport.rejected,
      });
    }
    const evidenceEvaluation = evaluateCompletionRequirement(latestTaskState, evidenceSubgoal);
    const evidenceStepProgress = evidenceEvaluation.required
      ? recordEvidenceStep(
          session,
          evidenceSubgoal,
          evidenceEvaluationBeforePatch,
          evidenceEvaluation
        )
      : null;
    debugLog("completion_requirement.check", {
      tab_id: taskTabId,
      task_id: latestTaskState.task_id,
      subgoal_id: evidenceSubgoal?.id || null,
      requirement: completionRequirementForSubgoal(evidenceSubgoal),
      verified_count: evidenceEvaluation.verified_count,
      required_count: evidenceEvaluation.required_count,
      remaining: evidenceEvaluation.remaining,
      accepted: evidenceEvaluation.satisfied,
      made_progress: evidenceStepProgress?.made_progress ?? null,
      no_progress_steps: evidenceStepProgress?.no_progress_steps ?? 0,
      verified_entities: evidenceEvaluation.verified_entities,
      rejected_entities: evidenceEvaluation.rejected_entities,
    });
    if (action.type === "click_index") {
      recordPendingClickVerification({
        session,
        taskState: latestTaskState,
        observation,
        action,
        summary,
        executed,
        tabId: taskTabId,
      });
    } else {
      recordSuccessfulStep(
        latestTaskState,
        session,
        action,
        summary,
        executed.info || summary
      );
      clearClickNoProgressState(session);
      session.lastSummary = latestTaskState.last_step?.summary || session.lastSummary;
      session.lastAction = {
        action: action.type,
        value: action.value,
        info: executed.info || "",
      };
    }
    if (action.type === "scroll") {
      recordPendingScrollVerification({
        session,
        taskState: latestTaskState,
        observation,
        action,
        summary,
        evidenceEvaluation,
        evidenceMadeProgress: evidenceStepProgress?.made_progress === true,
      });
    } else {
      resetManagedScrollProgress(session);
    }
    const followedTarget = await adoptAgentTab(taskTabId, taskWindowId, action.type, executed);
    taskTabId = followedTarget.tabId;
    taskWindowId = followedTarget.windowId;

    latestTaskState.pending_question = null;
    latestTaskState.error = null;

    if (evidenceEvaluation.required && evidenceEvaluation.satisfied && !subgoalDone) {
      const feedback = "completion_requirement_satisfied: required grounded evidence is complete; stop browsing and return done with the required subgoal_output";
      latestTaskState.error = feedback;
      latestTaskState.last_step.result = {
        ...(latestTaskState.last_step.result || {}),
        status: "evidence_satisfied",
        detail: feedback,
        verified_count: evidenceEvaluation.verified_count,
        required_count: evidenceEvaluation.required_count,
      };
      debugLog("completion_requirement.ready", {
        tab_id: taskTabId,
        task_id: latestTaskState.task_id,
        subgoal_id: evidenceSubgoal.id,
        feedback,
        verified_count: evidenceEvaluation.verified_count,
        required_count: evidenceEvaluation.required_count,
      });
      await sleep(50);
      continue;
    }

    if (
      evidenceEvaluation.required
      && !evidenceEvaluation.satisfied
      && !subgoalDone
      && evidenceStepProgress?.feedback_due
    ) {
      const feedback = `evidence_not_recorded: verified ${evidenceEvaluation.verified_count} of ${evidenceEvaluation.required_count}; store visible qualifying evidence in memory_patch.entity_add or entity_update before continuing to browse`;
      latestTaskState.error = feedback;
      latestTaskState.last_step.result = {
        ...(latestTaskState.last_step.result || {}),
        status: "evidence_incomplete",
        error: "evidence_not_recorded",
        detail: feedback,
        verified_count: evidenceEvaluation.verified_count,
        required_count: evidenceEvaluation.required_count,
      };
      debugLog("completion_requirement.no_progress", {
        tab_id: taskTabId,
        task_id: latestTaskState.task_id,
        subgoal_id: evidenceSubgoal.id,
        feedback,
        no_progress_steps: evidenceStepProgress.no_progress_steps,
      });
    }

    if (subgoalDone && action.type !== "click_index") {
      const completedSubgoal = getCurrentSubgoal(latestTaskState);
      try {
        validateRequiredBrowserOutput(latestTaskState, completedSubgoal);
      } catch (error) {
        recordControllerFailure(latestTaskState, session, action, "Worker completed without required structured output.", error?.message || "required_output_missing");
        if (latestTaskState.task_status === "failed") break;
        await sleep(250);
        continue;
      }
      if (!evidenceEvaluation.satisfied) {
        const progress = recordEvidenceCompletionAttempt(
          session,
          completedSubgoal,
          evidenceEvaluation,
          evidenceStepProgress?.made_progress === true
        );
        const feedback = `completion_requirement_incomplete: verified ${evidenceEvaluation.verified_count} of ${evidenceEvaluation.required_count}; open and analyze ${evidenceEvaluation.remaining} more distinct ${completionRequirementForSubgoal(completedSubgoal).distinct_by === "page_url" ? "pages" : "entities"}`;
        latestTaskState.error = feedback;
        latestTaskState.last_step.result = {
          status: "evidence_incomplete",
          detail: feedback,
          verified_count: evidenceEvaluation.verified_count,
          required_count: evidenceEvaluation.required_count,
        };
        debugLog("completion_requirement.continue", {
          tab_id: taskTabId,
          task_id: latestTaskState.task_id,
          subgoal_id: completedSubgoal.id,
          feedback,
          made_progress: progress.made_progress,
          no_progress_done_attempts: progress.no_progress_done_attempts,
          stalled: progress.stalled,
        });
        if (progress.stalled) {
          await failManagedTask(
            taskTabId,
            latestTaskState,
            completedSubgoal,
            "completion_requirement_stalled",
            "Task failed after repeated completion attempts made no evidence progress."
          );
          break;
        }
        await sleep(100);
        continue;
      }
      clearEvidenceProgress(session, completedSubgoal.id);
      completedSubgoal.output = workerOutput.subgoal_output;
      const nextSubgoal = advanceSubgoal(latestTaskState);
      latestTaskState.last_step.result.status = nextSubgoal ? "executed" : "completed";
      await emitTaskEvent(
        taskTabId,
        latestTaskState,
        "subgoal_completed",
        buildSubgoalCompletedEventPayload(latestTaskState, nextSubgoal, summary)
      );
      if (latestTaskState.task_status === "failed") {
        await emitTaskFailureWithDelivery(
          taskTabId,
          latestTaskState,
          latestTaskState.last_step?.summary || "I couldn't complete that request."
        );
        break;
      }
      if (!nextSubgoal) {
        latestTaskState.task_status = "completed";
        latestTaskState.error = null;
        await emitTaskCompletedWithDelivery(
          taskTabId,
          latestTaskState,
          completedSubgoal,
          workerOutput,
          session,
          summary
        );
        break;
      }
    }

    await sleep(100);
  }

  const latestTaskState = getCurrentTaskState(taskTabId);
  debugLog("controller.loop.stop", {
    tab_id: taskTabId,
    window_id: taskWindowId,
    run_id: runId,
    task_state: debugTaskStateSnapshot(latestTaskState),
  });
  if (
    session.controllerRunId === runId
    && latestTaskState?.task_status === "failed"
    && !session.taskEvents?.some((item) => item?.task_id === latestTaskState.task_id && item?.event === "task_failed")
  ) {
    await emitTaskFailureWithDelivery(
      taskTabId,
      latestTaskState,
      latestTaskState.last_step?.summary || "I couldn't complete that request."
    );
  }
  if (session.controllerRunId === runId && latestTaskState && isTerminalTaskStatus(latestTaskState.task_status)) {
    await finalizeTaskSession(taskTabId);
  }
}

function startTaskStateLoop(agentTabId, agentWindowId) {
  const session = getOrCreateSession(agentTabId);
  const runId = currentControllerRunId(session);
  runTaskStateControllerLoop({ agentTabId, agentWindowId, runId }).catch(async (err) => {
    console.error("[controller] loop crashed:", err);
    const finalTabId = activeAgentTabId !== null ? activeAgentTabId : agentTabId;
    const taskState = getCurrentTaskState(finalTabId);
    if (taskState) {
      taskState.task_status = "failed";
      taskState.error = err?.message || "controller_loop_crash";
      updateTaskLastStep(taskState, null, "Task failed because the controller crashed.", {
        status: "failed",
        detail: taskState.error,
      });
      appendHistory(taskState, taskState.last_step.summary);
      await emitTaskFailureWithDelivery(finalTabId, taskState, taskState.last_step.summary);
    }
    await finalizeTaskSession(finalTabId);
  });
  return runId;
}

async function initializeTaskStateAgent({ goalText, agentTabId, agentWindowId, session }) {
  const currentTab = await getTabById(agentTabId);
  if (!currentTab) {
    throw new Error("Agent tab no longer exists");
  }

  session.actionHistory = [];
  session.askCache = {};
  session.taskEvents = [];
  session.announcedSubgoals = new Set();
  session.observedUrls = new Set();
  session.navigationAliases = new Map();
  session.evidenceProgress = new Map();
  session.pendingClickVerification = null;
  session.blockedClickActions = new Map();
  resetManagedScrollProgress(session);
  session.lastDeliveredTaskResult = null;
  session.interruptPending = false;
  session.interruptStartedAt = null;
  session.workerDispatchCounter = 0;
  session.workerFallbackPending = null;
  resetControllerFailureState(session);

  let observation = null;
  try {
    observation = await observeControllerTab({
      tabId: agentTabId,
      windowId: agentWindowId,
      url: currentTab.url,
      title: currentTab.title,
    });
  } catch (_) {
    observation = null;
  }
  rememberObservedUrl(session, observation?.url || currentTab.url || "");

  const orchestratorInitInput = await buildOrchestratorInitInput(goalText, observation);
  debugLog("orchestrator.init.input", {
    goal: goalText,
    tab_id: agentTabId,
    browser_context: orchestratorInitInput.browserContext,
  });
  const initialTaskState = validateOrchestratorOutput(await requestOrchestratorWithExactRetry(
    orchestratorInitInput,
    { operation: "initialize", tab_id: agentTabId }
  ), "initialize");
  enforceExplicitAmazonSorting(initialTaskState.subgoal_queue, [], goalText);
  debugLog("orchestrator.init.output", {
    goal: goalText,
    tab_id: agentTabId,
    task_state: debugTaskStateSnapshot(initialTaskState),
  });

  setCurrentTaskState(agentTabId, initialTaskState);
  session.lastSummary = "";
  session.lastUserReply = "";
  session.lastAction = null;
  session.lastStepNote = "";
  session.lastPageContext = observation?.pageContext || "";

  activeAgentTabId = agentTabId;
  isAgentRunning = true;
  await notifyAgentUi(agentTabId, true);
  await emitTaskEvent(agentTabId, initialTaskState, "task_started", { goal: initialTaskState.goal });
  if (initialTaskState.pending_question) {
    initialTaskState.task_status = "waiting_user";
    await emitTaskEvent(agentTabId, initialTaskState, "task_waiting_user", {
      question_id: initialTaskState.pending_question.question_id,
      question: initialTaskState.pending_question.question,
      value_type: initialTaskState.pending_question.value_type,
    });
    await showTaskQuestion(agentTabId, initialTaskState.pending_question);
    return;
  }
  startTaskStateLoop(agentTabId, agentWindowId);
}

async function mutateTaskFromUserText(tabId, userText) {
  const session = getOrCreateSession(tabId);
  const taskState = getCurrentTaskState(tabId);
  if (!taskState) {
    throw new Error("No active task to mutate");
  }

  beginAgentWork(tabId);
  resolveInterruptActionGate(tabId, "task_mutation");

  session.controllerRunId = (session.controllerRunId || 0) + 1;
  session.workerFallbackPending = null;
  taskState.task_status = "paused";

  const currentTab = await getTabById(tabId);
  const observation = currentTab && !isDisallowedUrl(currentTab.url)
    ? await observeControllerTab({
        tabId,
        windowId: currentTab.windowId,
        url: currentTab.url,
        title: currentTab.title,
      }).catch(() => null)
    : null;
  debugLog("orchestrator.mutate.input", {
    tab_id: tabId,
    user_text: userText,
    task_state: debugTaskStateSnapshot(taskState),
    browser_context: buildBrowserContext(observation),
  });

  const orchestratorMutateInput = await buildOrchestratorInterruptInput(taskState, userText, observation);
  const mutationResult = validateOrchestratorOutput(await requestOrchestratorWithExactRetry(
    orchestratorMutateInput,
    { operation: "mutate", tab_id: tabId }
  ), "mutate");
  debugLog("orchestrator.mutate.output", {
    tab_id: tabId,
    user_text: userText,
    mutation: mutationResult,
  });

  applyInterruptMutation(taskState, mutationResult, userText);
  session.evidenceProgress = new Map();
  clearClickNoProgressState(session);
  resetManagedScrollProgress(session);
  session.lastUserReply = userText;
  activeAgentTabId = tabId;
  activeAgentMode = "task_state";
  isAgentRunning = true;
  await notifyAgentUi(tabId, true);

  if (taskState.task_status === "waiting_user" && taskState.pending_question) {
    await emitTaskEvent(tabId, taskState, "task_waiting_user", {
      question_id: taskState.pending_question.question_id,
      question: taskState.pending_question.question,
      value_type: taskState.pending_question.value_type,
    });
    await showTaskQuestion(tabId, taskState.pending_question);
    return;
  }

  if (taskState.task_status === "running" && currentTab) {
    startTaskStateLoop(tabId, currentTab.windowId);
    return;
  }

  if (taskState.task_status === "running" && !currentTab) {
    await failManagedTask(tabId, taskState, getCurrentSubgoal(taskState), "Agent tab no longer exists", "Task failed because the tab closed.");
  }

  if (isTerminalTaskStatus(taskState.task_status)) {
    if (taskState.task_status === "completed") {
      await emitTaskCompletedWithDelivery(
        tabId,
        taskState,
        getCurrentSubgoal(taskState),
        null,
        session,
        taskState.last_step?.summary || "Task completed."
      );
    }
    await finalizeTaskSession(tabId);
  }
}

async function interruptActiveTask(userText, nextMode = "task_state") {
  if (!isAgentRunning || activeAgentTabId === null) {
    await startAgent(userText, undefined, nextMode);
    return;
  }

  if (activeAgentMode === "task_state") {
    await mutateTaskFromUserText(activeAgentTabId, userText);
    return;
  }

  if (activeAgentMode === "baseline") {
    const restartTab = await getTabById(activeAgentTabId);
    invalidateNonTaskAgentRuns();
    isAgentRunning = false;
    activeAgentMode = null;
    activeAgentTabId = null;
    await startAgent(
      userText,
      restartTab && typeof restartTab.id === "number" && restartTab.windowId !== undefined
        ? { tabId: restartTab.id, windowId: restartTab.windowId }
        : undefined,
      nextMode
    );
    return;
  }

  await startAgent(userText, undefined, nextMode);
}

function assertRealtimeToolArgs(args, required, optional = []) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be an object");
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(args)) if (!allowed.has(key)) throw new Error(`Unexpected tool argument: ${key}`);
  for (const key of required) if (!Object.prototype.hasOwnProperty.call(args, key)) throw new Error(`Missing tool argument: ${key}`);
}

function requireRealtimeString(args, key, { allowEmpty = false } = {}) {
  if (typeof args[key] !== "string" || (!allowEmpty && !args[key].trim())) throw new Error(`${key} must be a non-empty string`);
  return args[key].trim();
}

async function handleRealtimeToolCall(name, args, { tabId } = {}) {
  if (name === "execute_direct_command") {
    assertRealtimeToolArgs(args, ["instruction"]);
    if (typeof args.instruction !== "string" || !args.instruction.trim()) throw new Error("instruction must be non-empty");
    const activeManaged = findActiveManagedTask();
    if (activeManaged) return { ok: false, error: "active_task_exists", task_id: activeManaged.taskState.task_id };
    const targetTab = await getCommandTargetTab(tabId);
    const targetTabId = targetTab?.id ?? null;
    let finalTabId = targetTabId;
    if (typeof targetTabId === "number") beginAgentWork(targetTabId);
    try {
      const resolution = await resolveSimpleCommand(args.instruction.trim());
      if (!resolution) return { ok: false, error: "requires_managed_task" };
      const result = await runSimpleCommand(resolution.command, targetTabId);
      finalTabId = result?.tabId ?? targetTabId;
      return { ok: true, route: "direct", result: { kind: resolution.command.kind, info: result?.info || "executed", tab_id: result?.tabId ?? targetTabId } };
    } finally {
      endVoiceSession(finalTabId);
    }
  }
  if (name === "start_managed_task") {
    assertRealtimeToolArgs(args, ["instruction"]);
    if (typeof args.instruction !== "string" || !args.instruction.trim()) throw new Error("instruction must be non-empty");
    const activeManaged = findActiveManagedTask();
    if (activeManaged) {
      return { ok: false, error: "active_task_exists", task_id: activeManaged.taskState.task_id, status: activeManaged.taskState.task_status };
    }
    const target = await getCommandTargetTab(tabId);
    if (!target?.id || target.windowId === undefined) throw new Error("No target tab");
    await startAgent(args.instruction.trim(), { tabId: target.id, windowId: target.windowId }, "task_state");
    const taskState = getCurrentTaskState(activeAgentTabId ?? target.id);
    if (!taskState) throw new Error("Task failed to initialize");
    return { ok: true, task_id: taskState.task_id, status: taskState.task_status, state_revision: taskState.state_revision };
  }
  if (name === "mutate_managed_task") {
    assertRealtimeToolArgs(args, ["task_id", "user_text"]);
    const taskId = requireRealtimeString(args, "task_id");
    const userText = requireRealtimeString(args, "user_text");
    const found = findManagedTask(taskId);
    if (!found) throw new Error("Task not found");
    if (isTerminalTaskStatus(found.taskState.task_status)) {
      return { ok: false, error: "task_not_active", task_id: found.taskState.task_id, status: found.taskState.task_status };
    }
    await mutateTaskFromUserText(found.tabId, userText);
    return { ok: true, task_id: found.taskState.task_id, status: found.taskState.task_status, state_revision: found.taskState.state_revision };
  }
  if (name === "answer_task_question") {
    assertRealtimeToolArgs(args, ["task_id", "question_id", "answer"]);
    const taskId = requireRealtimeString(args, "task_id");
    const questionId = requireRealtimeString(args, "question_id");
    const answer = requireRealtimeString(args, "answer");
    const found = findManagedTask(taskId);
    if (!found) throw new Error("Task not found");
    resolveInterruptActionGate(found.tabId, "task_question_answered");
    const taskState = await handlePendingQuestionReply({ tabId: found.tabId, taskId, questionId, replyText: answer });
    return { ok: true, task_id: taskState.task_id, status: taskState.task_status, state_revision: taskState.state_revision };
  }
  if (name === "cancel_managed_task") {
    assertRealtimeToolArgs(args, ["task_id"]);
    const taskState = await cancelManagedTask(requireRealtimeString(args, "task_id"));
    return { ok: true, task_id: taskState.task_id, status: taskState.task_status, state_revision: taskState.state_revision };
  }
  if (name === "get_managed_task_status") {
    assertRealtimeToolArgs(args, ["task_id"]);
    const found = findManagedTask(requireRealtimeString(args, "task_id"));
    if (!found) throw new Error("Task not found");
    resolveInterruptActionGate(found.tabId, "status_read");
    return managedTaskStatusResult(found.taskState);
  }
  if (name === "upsert_user_memory") {
    assertRealtimeToolArgs(args, ["key", "memory_type", "value"], ["aliases"]);
    requireRealtimeString(args, "key");
    requireRealtimeString(args, "memory_type");
    if (args.aliases !== undefined && (!Array.isArray(args.aliases) || !args.aliases.every((alias) => typeof alias === "string" && alias.trim()))) {
      throw new Error("aliases must be an array of non-empty strings");
    }
    const record = await self.CoraPersonalizationMemory.upsertPersonalizationMemory({
      key: args.key,
      memoryType: args.memory_type,
      value: args.value,
      aliases: args.aliases,
      source: "explicit_realtime_tool",
    });
    return { ok: true, key: record.key, stored: true };
  }
  if (name === "delete_user_memory") {
    assertRealtimeToolArgs(args, ["key"]);
    requireRealtimeString(args, "key");
    const deleted = await self.CoraPersonalizationMemory.removePersonalizationMemory(args.key);
    return { ok: true, key: self.CoraPersonalizationMemory.normalizeKey(args.key), deleted };
  }
  throw new Error(`Unknown Realtime tool: ${name}`);
}

self.CoraRealtimeBridge?.setToolHandler?.(handleRealtimeToolCall);

function handleRealtimeLifecycle(message, { tabId } = {}) {
  const targetTabId = typeof tabId === "number"
    ? tabId
    : (voiceState.sessionTabId ?? activeAgentTabId);
  if (typeof targetTabId !== "number") return;
  if (message?.type === "response_done" && message.status !== "cancelled") {
    resolveInterruptActionGate(targetTabId, `realtime_response_${message.status || "done"}`);
  } else if (message?.type === "error" || message?.type === "connection_state" && message.state === "disconnected") {
    resolveInterruptActionGate(targetTabId, "realtime_unavailable");
  }
}

self.CoraRealtimeBridge?.setLifecycleHandler?.(handleRealtimeLifecycle);

async function triggerInterruptHotkey() {
  const activeManaged = findActiveManagedTask();
  const tabId = activeManaged?.tabId
    ?? voiceState.sessionTabId
    ?? activeAgentTabId;
  if (typeof tabId !== "number") return false;
  self.CoraRealtimeBridge?.interruptOutput?.(tabId);
  beginInterruptListening(tabId);
  return true;
}

chrome.commands?.onCommand?.addListener((command) => {
  if (command !== "interrupt-cora") return;
  triggerInterruptHotkey().catch((error) => {
    console.warn("[voice] Alt+C interrupt failed:", error?.message || error);
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "GET_USER_PROFILE") {
    self.CoraPersonalizationMemory.loadPersonalizationMemory()
      .then((memory) => {
        const profile = {};
        for (const [key, record] of Object.entries(memory.records || {})) {
          if (key.startsWith("profile.")) profile[key.slice(8)] = record.value;
        }
        sendResponse?.({ success: true, profile });
      })
      .catch((error) => sendResponse?.({ success: false, error: error?.message || "profile_load_failed" }));
    return true;
  }

  if (msg.type === "SET_USER_PROFILE") {
    Promise.resolve().then(async () => {
      const profile = msg.profile && typeof msg.profile === "object" ? msg.profile : {};
      const allowedFields = ["name", "email", "phone", "role", "company", "school", "skills", "bio", "timezone"];
      for (const field of allowedFields) {
        if (!Object.prototype.hasOwnProperty.call(profile, field)) continue;
        let value = profile[field];
        if (field === "skills" && typeof value === "string") value = value.split(",").map((item) => item.trim()).filter(Boolean);
        const empty = value === "" || value === null || value === undefined || Array.isArray(value) && value.length === 0;
        if (empty) await self.CoraPersonalizationMemory.removePersonalizationMemory(`profile.${field}`);
        else await self.CoraPersonalizationMemory.upsertPersonalizationMemory({ key: `profile.${field}`, memoryType: "profile", value, source: "explicit_onboarding" });
      }
      sendResponse?.({ success: true });
    }).catch((error) => sendResponse?.({ success: false, error: error?.message || "profile_save_failed" }));
    return true;
  }

  if (msg.type === MSG_TYPES.START_AGENT) {
    startAgent(msg.goalText || "", undefined, msg.mode).catch((e) => console.error("[agent] crashed:", e));
    return;
  }

  if (msg.type === "VOICE_CAPTURE_START") {
    const tabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
    if (tabId !== null) {
      if (msg.captureMode === "session") {
        beginSessionListening(tabId);
      } else if (msg.captureMode === "interrupt") {
        beginInterruptListening(voiceState.sessionTabId ?? activeAgentTabId ?? tabId);
      } else if (msg.captureMode === "question") {
        beginQuestionListening(voiceState.sessionTabId ?? activeAgentTabId ?? tabId);
      } else if (msg.captureMode === "simple") {
        beginSimpleListening(tabId);
      }
    }
    sendResponse?.({ success: true });
    return;
  }

  if (msg.type === "VOICE_CAPTURE_STOP") {
    const tabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
    if (tabId !== null) {
      const preserveSession = !!msg.preserveSession;
      const sessionStopRequested = msg.captureMode === "session" || preserveSession;
      if (msg.captureMode === "interrupt" && (voiceState.sessionActive || preserveSession)) {
        const interruptTabId = voiceState.sessionTabId ?? activeAgentTabId ?? tabId;
        if (!voiceState.sessionActive && preserveSession) {
          markLatchedWakeSession(interruptTabId);
        }
        pauseSessionListening(interruptTabId);
      } else if (sessionStopRequested) {
        const sessionTabId = voiceState.sessionTabId ?? tabId;
        if (!voiceState.sessionActive && preserveSession) {
          markLatchedWakeSession(sessionTabId);
        }
        if (voiceState.sessionActive) {
          pauseSessionListening(sessionTabId);
        } else if (msg.captureMode === "simple") {
          pauseSimpleListening(tabId);
        }
      } else if (msg.captureMode === "simple") {
        pauseSimpleListening(tabId);
      }
    }
    sendResponse?.({ success: true });
    return;
  }

  if (msg.type === "VOICE_STATE_REQUEST") {
    const tabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
    sendResponse?.({
      success: true,
      voiceState: getVoiceStateSnapshotForTab(tabId),
    });
    return true;
  }

  if (msg.type === "TEXT_COMMAND") {
    const sourceTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
    handleTextCommand(msg.text || "", {
      sourceTabId,
      captureMode: typeof msg.captureMode === "string" ? msg.captureMode : null,
    }).catch((e) => console.error("[router] crashed:", e));
    return;
  }

  if (msg.type === "START_AGENT_AT_URL") {
    startAgentAtUrl(msg.url, msg.goalText || "", msg.mode);
    return;
  }

  if (msg.type === "USER_REPLY") {
    const replyText = msg.reply || "";
    const replyTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : activeAgentTabId;
    const taskState = typeof replyTabId === "number" ? getCurrentTaskState(replyTabId) : null;

    if (taskState && taskState.task_status === "waiting_user") {
      handlePendingQuestionReply({
        tabId: replyTabId,
        taskId: msg.task_id || taskState.task_id,
        questionId: msg.question_id || taskState.pending_question?.question_id,
        replyText,
      })
        .then(() => sendResponse?.({ success: true }))
        .catch((err) => {
          console.error("[controller] failed to resume waiting task:", err);
          sendResponse?.({ success: false, error: err?.message || "resume_failed" });
        });
      return true;
    }

    if (pendingUserReplyResolver) {
      pendingUserReplyResolver(replyText);
      pendingUserReplyResolver = null;
      sendResponse?.({ success: true });
      return;
    }
  }

  if (msg.type === "broadcast-overlay-command") {
    broadcastOverlayCommand(msg);
    return;
  }

  handleLegacyMessage(msg);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === voiceState.sessionTabId || tabId === voiceState.targetTabId) {
    endVoiceSession();
  }

  if (tabId === manualOverlayTabId) {
    disableManualOverlayMode({ hide: false }).catch(() => {});
  }

  if (tabId === activeAgentTabId) {
    const taskState = getCurrentTaskState(tabId);
    if (taskState && !isTerminalTaskStatus(taskState.task_status)) {
      taskState.task_status = "failed";
      taskState.error = "Agent tab was closed";
      updateTaskLastStep(taskState, null, "Task failed because the tab was closed.", {
        status: "failed",
        detail: taskState.error,
      });
      appendHistory(taskState, taskState.last_step.summary);
    }
    finalizeTaskSession(tabId).catch(() => {});
  }
  sessionState.delete(tabId);
});

async function broadcastOverlayCommand(msg) {
  const tab = await getActiveTab();
  if (!tab) return;

  chrome.tabs.sendMessage(
    tab.id,
    { type: "overlay-command", action: msg.action, index: msg.index },
    { frameId: 0 }
  );
}


function handleLegacyMessage(msg) {
  chrome.tabs.query({ currentWindow: true }, (tabs) => {
    if (msg.type === "switch-tab") {
      const targetTab = tabs[msg.index - 1];
      if (targetTab) chrome.tabs.update(targetTab.id, { active: true });
      return;
    }

    if (msg.type === "last-tab") {
      const lastTab = tabs[tabs.length - 1];
      if (lastTab) chrome.tabs.update(lastTab.id, { active: true });
      return;
    }

    if (msg.type === "next-tab" || msg.type === "previous-tab") {
      chrome.tabs.query({ currentWindow: true, active: true }, (activeTabs) => {
        const activeTab = activeTabs[0];
        const currentIndex = tabs.findIndex((tab) => tab.id === activeTab.id);

        if (msg.type === "next-tab") {
          const next = tabs[(currentIndex + 1) % tabs.length];
          chrome.tabs.update(next.id, { active: true });
        } else {
          const prev = tabs[(currentIndex - 1 + tabs.length) % tabs.length];
          chrome.tabs.update(prev.id, { active: true });
        }
      });
      return;
    }

    if (msg.type === "reopen-tab") {
      chrome.sessions.restore();
      return;
    }

    if (msg.type === "search-query") {
      const query = msg.query.toLowerCase();
      let url;

      if (query.includes(".")) {
        url = query.startsWith("http") ? query : `https://${query}`;
      } else {
        url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      }

      chrome.tabs.create({ url });
      return;
    }

    if (msg.type === "close-tab") {
      chrome.tabs.query({ currentWindow: true, active: true }, (activeTabs) => {
        const currentTab = activeTabs[0];
        if (currentTab) chrome.tabs.remove(currentTab.id);
      });
    }
  });
}

async function startAgent(goalText, lockedTarget, mode) {
  if (isAgentRunning) {
    console.warn("[agent] Already running; ignoring START_AGENT");
    return;
  }

  let initialTab;
  if (lockedTarget && lockedTarget.tabId && lockedTarget.windowId !== undefined) {
    initialTab = await getTabById(lockedTarget.tabId);
    if (!initialTab) {
      console.warn("[agent] Locked tab not found; cannot start");
      return;
    }
  } else {
    initialTab = await getActiveTab();
  }

  if (!initialTab || !initialTab.id || initialTab.windowId === undefined) {
    console.warn("[agent] No active tab found; cannot start");
    return;
  }

  if (isDisallowedUrl(initialTab.url)) {
    console.error("[agent] Cannot run agent on chrome:// pages; switch to a normal website tab and restart");
    return;
  }

  const agentTabId = lockedTarget?.tabId ?? initialTab.id;
  const agentWindowId = lockedTarget?.windowId ?? initialTab.windowId;
  beginAgentWork(agentTabId);

  if (manualOverlayMode) {
    await disableManualOverlayMode();
  }

  const agentMode = mode === "baseline" ? "baseline" : "task_state";
  const nonTaskRunToken = isTaskStateMode(agentMode) ? null : nextNonTaskAgentRunToken();

  isAgentRunning = true;
  activeAgentTabId = agentTabId;
  activeAgentMode = agentMode;
  console.log(
    "[agent] Starting agent with goal:",
    goalText,
    "tab:",
    agentTabId,
    "window:",
    agentWindowId,
    "mode:",
    agentMode
  );

  const state = getOrCreateSession(agentTabId);

  if (isTaskStateMode(agentMode)) {
    try {
      await initializeTaskStateAgent({
        goalText,
        agentTabId,
        agentWindowId,
        session: state,
      });
    } catch (err) {
      console.error("[agent] task_state init failed:", err);
      const taskState = getCurrentTaskState(agentTabId);
      if (taskState) {
        taskState.task_status = "failed";
        taskState.error = err?.message || "task_state_init_failed";
        updateTaskLastStep(taskState, null, "Task failed during initialization.", {
          status: "failed",
          detail: taskState.error,
        });
        appendHistory(taskState, taskState.last_step.summary);
        await emitTaskFailureWithDelivery(agentTabId, taskState, taskState.last_step.summary);
      }
      await finalizeTaskSession(agentTabId);
      throw err;
    }
    return;
  }

  await notifyAgentUi(agentTabId, true);

  try {
    await runAgentBaseline({
      goalText,
      agentTabId,
      agentWindowId,
      state,
      runToken: nonTaskRunToken,
    });
  } finally {
    if (nonTaskRunToken === null || isCurrentNonTaskAgentRun(nonTaskRunToken)) {
      const finalTabId = activeAgentTabId !== null ? activeAgentTabId : agentTabId;
      isAgentRunning = false;
      activeAgentTabId = null;
      activeAgentMode = null;
      console.log("[agent] Stopped");
      try {
        const tab = await getTabById(finalTabId);
        if (tab) {
          await notifyAgentUi(tab.id, false);
          endVoiceSession(tab.id);
        }
      } catch (_) {}
    }
  }
}

async function handlePendingQuestionReply({ tabId, taskId, questionId, replyText }) {
  const taskState = getCurrentTaskState(tabId);
  if (!taskState || taskState.task_id !== taskId) throw new Error("Task not found");
  const pending = taskState.pending_question;
  if (!pending || pending.question_id !== questionId) throw new Error("Pending question does not match");
  beginAgentWork(tabId);
  const value = self.CoraPersonalizationMemory.validateQuestionAnswer({
    valueType: pending.value_type,
    rawValue: replyText,
    choices: pending.choices,
  });
  taskState.resolved_slots ??= {};
  taskState.resolved_slots[pending.slot] = value;
  if (pending.memory_scope === "user") {
    await self.CoraPersonalizationMemory.upsertPersonalizationMemory({
      key: pending.slot,
      memoryType: self.CoraPersonalizationMemory.inferMemoryType(pending.slot),
      value,
      source: "explicit_user_answer",
    });
  }
  taskState.pending_question = null;
  taskState.task_status = "running";
  taskState.error = null;
  taskState.state_revision += 1;
  appendHistory(taskState, `Received the required value for ${pending.slot}.`);
  const tab = await getTabById(tabId);
  if (!tab) {
    await failManagedTask(tabId, taskState, getCurrentSubgoal(taskState), "Agent tab no longer exists", "Task failed because the tab closed.");
    return taskState;
  }
  activeAgentTabId = tabId;
  activeAgentMode = "task_state";
  isAgentRunning = true;
  startTaskStateLoop(tabId, tab.windowId);
  return taskState;
}

async function cancelManagedTask(taskId) {
  for (const [tabId, session] of sessionState.entries()) {
    const taskState = session.taskState;
    if (!taskState || taskState.task_id !== taskId) continue;
    if (isTerminalTaskStatus(taskState.task_status)) return taskState;
    session.controllerRunId = (session.controllerRunId || 0) + 1;
    resolveInterruptActionGate(tabId, "task_cancelled");
    clearClickNoProgressState(session);
    taskState.state_revision += 1;
    taskState.task_status = "cancelled";
    taskState.pending_question = null;
    taskState.error = null;
    appendHistory(taskState, "Task cancelled by the user.");
    await emitTaskEvent(tabId, taskState, "task_cancelled", {});
    await finalizeTaskSession(tabId);
    return taskState;
  }
  throw new Error("Task not found");
}

function findManagedTask(taskId) {
  for (const [tabId, session] of sessionState.entries()) {
    if (session.taskState?.task_id === taskId) return { tabId, session, taskState: session.taskState };
  }
  return null;
}

function findActiveManagedTask() {
  for (const [tabId, session] of sessionState.entries()) {
    const taskState = session.taskState;
    if (taskState && !isTerminalTaskStatus(taskState.task_status)) return { tabId, session, taskState };
  }
  return null;
}

function managedTaskStatusResult(taskState) {
  const active = getCurrentSubgoal(taskState);
  return {
    ok: true,
    task_id: taskState.task_id,
    status: taskState.task_status,
    state_revision: taskState.state_revision,
    active_subgoal: active ? { id: active.id, objective: active.objective } : null,
    completed_subgoals: taskState.subgoal_queue.filter((subgoal) => subgoal.status === "completed").length,
    total_subgoals: taskState.subgoal_queue.length,
    grounded_counts: groundedCountsForTask(taskState),
    pending_question: taskState.pending_question
      ? { question_id: taskState.pending_question.question_id, question: taskState.pending_question.question }
      : null,
    last_summary: taskState.last_step?.summary || "",
    error: taskState.error,
  };
}

async function resolveWorkerQuestionFromMemory({ taskState, needsUser }) {
  const localValue = taskState.resolved_slots?.[needsUser.slot];
  if (localValue !== undefined) return { status: "resolved", value: localValue };
  const remembered = await self.CoraPersonalizationMemory.getPersonalizationValue(needsUser.slot);
  if (remembered !== undefined) {
    taskState.resolved_slots ??= {};
    taskState.resolved_slots[needsUser.slot] = remembered;
    appendHistory(taskState, `Resolved ${needsUser.slot} from user memory.`);
    return { status: "resolved", value: remembered };
  }
  return {
    status: "needs_user",
    question: {
      question_id: self.CoraArgumentResolver.createQuestionId(),
      question: needsUser.question,
      slot: needsUser.slot,
      choices: needsUser.choices || [],
      value_type: needsUser.value_type || "string",
      memory_scope: needsUser.memory_scope || "task",
      requested_by_subgoal_id: taskState.active_subgoal_id,
    },
  };
}

function validateRequiredBrowserOutput(taskState, subgoal) {
  const args = subgoal.execution?.arguments || {};
  const memoryKey = args.result_memory_key;
  const requiredFields = Array.isArray(args.required_fields) ? args.required_fields : [];
  if (!memoryKey && requiredFields.length === 0) return;
  if (typeof memoryKey !== "string" || !memoryKey.trim()) throw new Error("browser_agent result_memory_key is required");
  const entity = self.CoraArgumentResolver.findTaskEntityByMemoryKey(taskState, memoryKey);
  if (!entity) throw new Error(`Browser subgoal did not store required entity: ${memoryKey}`);
  for (const field of requiredFields) {
    if (typeof field !== "string" || !field.trim()) throw new Error("required_fields must contain non-empty strings");
    if (entity.data?.[field] === undefined || entity.data?.[field] === null || entity.data?.[field] === "") {
      throw new Error(`Browser subgoal entity ${memoryKey} is missing ${field}`);
    }
  }
}

async function failManagedTask(tabId, taskState, subgoal, error, summary = "Task failed.") {
  if (subgoal?.status === "pending") subgoal.status = "failed";
  taskState.task_status = "failed";
  taskState.error = error || "managed_task_failed";
  updateTaskLastStep(taskState, null, summary, { status: "failed", detail: taskState.error });
  appendHistory(taskState, summary);
  await emitTaskFailureWithDelivery(tabId, taskState, summary);
}

async function executeUrlProfileSubgoal({ taskState, subgoal, session, tabId }) {
  const resolution = await self.CoraArgumentResolver.resolveExecutionArguments({
    taskState,
    argumentsObject: subgoal.execution.arguments,
  });
  if (resolution.status === "needs_user") {
    taskState.pending_question = resolution.question;
    taskState.task_status = "waiting_user";
    await emitTaskEvent(tabId, taskState, "task_waiting_user", {
      question_id: resolution.question.question_id,
      question: resolution.question.question,
      value_type: resolution.question.value_type,
    });
    await showTaskQuestion(tabId, resolution.question);
    return { status: "waiting_user" };
  }
  if (resolution.status === "failed") {
    await failManagedTask(tabId, taskState, subgoal, resolution.error, "Task failed while resolving required information.");
    return { status: "failed" };
  }
  let built;
  try {
    built = self.CoraUrlProfiles.buildUrlProfile(subgoal.execution.profile_id, resolution.arguments);
    await openUrlInTab(tabId, built.url);
    await waitForTabComplete(tabId);
    rememberObservedUrl(session, built.url);
  } catch (error) {
    await failManagedTask(tabId, taskState, subgoal, error?.message || "profile_execution_failed", "Task failed while opening the prepared page.");
    return { status: "failed" };
  }
  subgoal.output = {
    profile_id: built.profile_id,
    url: built.url,
    resolved_arguments: built.resolved_arguments,
  };
  updateTaskLastStep(taskState, { type: "url_profile", value: built.profile_id }, built.summary, {
    status: "executed",
    url: built.url,
  });
  appendHistory(taskState, built.summary);
  session.lastSummary = built.summary;
  const nextSubgoal = advanceSubgoal(taskState);
  await emitTaskEvent(
    tabId,
    taskState,
    "subgoal_completed",
    buildSubgoalCompletedEventPayload(taskState, nextSubgoal, built.summary)
  );
  if (taskState.task_status === "failed") {
    await emitTaskFailureWithDelivery(
      tabId,
      taskState,
      taskState.last_step?.summary || "I couldn't complete that request."
    );
  } else if (!nextSubgoal) {
    await emitTaskCompletedWithDelivery(tabId, taskState, subgoal, null, session, built.summary);
  }
  return { status: "completed", output: subgoal.output, next_subgoal: nextSubgoal };
}

async function runAgentBaseline({ goalText, agentTabId, agentWindowId, state, runToken }) {
  const actionHistory = [];
  let consecutiveScrolls = 0;
  let pendingUserReply = "";
  let controlledTabId = agentTabId;
  let controlledWindowId = agentWindowId;
  const isCanceled = () => shouldStopNonTaskAgentRun(runToken);

  for (let step = 0; step < MAX_STEPS; step++) {
    if (isCanceled()) {
      console.log("[agent] Baseline run canceled; stopping");
      break;
    }

    const currentTab = await getTabById(controlledTabId);
    if (!currentTab) {
      console.warn("[agent] Agent tab no longer exists; stopping");
      break;
    }

    if (isDisallowedUrl(currentTab.url)) {
      console.error("[agent] Cannot run agent on chrome:// pages; switch to a normal website tab and restart");
      break;
    }

    const observeStart = Date.now();
    let observation = await observeTab({
      tabId: controlledTabId,
      windowId: controlledWindowId,
      url: currentTab.url,
      title: currentTab.title,
    });
    logTiming("observeTab", observeStart, 250);
    if (observation && typeof observation.pageContext === "string") {
      console.log("[agent] pageContext:", observation.pageContext);
    }
    if (!observation) {
      console.warn("[agent] Observation failed; stopping");
      break;
    }
    if (isCanceled()) {
      console.log("[agent] Baseline run canceled after observation; stopping");
      break;
    }
    await notifyAgentUi(controlledTabId, true);
    if (!observation.elements || observation.elements.length <= 1) {
      console.warn("[agent] Low candidate count (<=1); re-observing once");
      const fallbackInfo = await triggerShowShortcut(controlledTabId);
      const targetFrameId = fallbackInfo?.frameId ?? 0;
      const retryStart = Date.now();
      const retryObs = await observeTab({
        tabId: controlledTabId,
        windowId: controlledWindowId,
        url: currentTab.url,
        title: currentTab.title,
        waitMs: 6000,
        frameId: targetFrameId,
      });
      logTiming("observeTab_retry", retryStart, 250);
      if (retryObs && typeof retryObs.pageContext === "string") {
        console.log("[agent] pageContext (retry):", retryObs.pageContext);
      }
      if (!retryObs || !retryObs.elements || retryObs.elements.length <= 3) {
        console.warn("[agent] No sufficient overlays after re-observe; stopping");
        break;
      }
      const shot = fallbackInfo?.screenshotDataUrl || retryObs.screenshotDataUrl;
      observation = {
        ...retryObs,
        screenshotDataUrl: shot,
        frameId: targetFrameId,
      };
      await notifyAgentUi(controlledTabId, true);
      console.log(
        "[agent] Fallback observation succeeded; frame:",
        targetFrameId,
        "candidates:",
        retryObs.elements.length,
        "screenshot len:",
        shot ? shot.length : 0
      );
    }
    if (isCanceled()) {
      console.log("[agent] Baseline run canceled after fallback observation; stopping");
      break;
    }

    let decision;
    try {
      const decisionStart = Date.now();
      decision = await getNextAction({
        goalText,
        screenshotDataUrl: observation.screenshotDataUrl,
        url: currentTab.url || "",
        title: currentTab.title || "",
        actionHistory: actionHistory.slice(-5),
        elements: observation.elements || [],
        userReply: pendingUserReply,
        pageContext: observation.pageContext || state.lastPageContext || "",
        lastSummary: state.lastSummary || "",
        lastAction: state.lastAction || null,
        lastStepNote: state.lastStepNote || "",
        userProfile: await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(goalText),
      });
      logTiming("getNextAction", decisionStart, 300);
      pendingUserReply = "";
    } catch (err) {
      console.error("[agent] Decision error:", err);
      break;
    }
    if (isCanceled()) {
      console.log("[agent] Baseline run canceled after decision; stopping");
      break;
    }

    if (!decision || typeof decision.action !== "string") {
      console.warn("[agent] Invalid decision payload; stopping");
      break;
    }

    let { action, value } = decision;
    console.log("[agent] Step", step + 1, "- decided:", decision);

    if (action === "done") {
      console.log("[agent] Goal complete; stopping");
      break;
    }
    if (action === "report_error") {
      console.warn("[agent] report_error from LLM:", value);
      break;
    }

    if (action === "ask_user") {
      const auto = await autoAnswerAskUser(value || "");
      if (auto) {
        appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, `user_reply:${auto.slice(0, 80)}`, true));
        updateLastAction(state, action, value, "user_reply_captured");
        updateLastStepNote(state, decision);
        pendingUserReply = auto;
        if (isCanceled()) {
          console.log("[agent] Baseline run canceled after auto-answer; stopping");
          break;
        }
        continue;
      }
      const reply = await promptUser(value, controlledTabId);
      if (!reply) {
        console.warn("[agent] No user reply; stopping");
        break;
      }
      if (isCanceled()) {
        console.log("[agent] Baseline run canceled after user reply; stopping");
        break;
      }
      appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, `user_reply:${reply.slice(0, 80)}`, true));
      updateLastAction(state, action, value, "user_reply_captured");
      updateLastStepNote(state, decision);
      pendingUserReply = reply;
      continue;
    }

    const execStart = Date.now();
    const executed = await executeAction(
      controlledTabId,
      action,
      value,
      actionHistory,
      observation.elements || [],
      currentTab.url || "",
      state,
      observation.frameId || 0
    );
    logTiming("executeAction", execStart, 200);
    if (!executed || executed.ok !== true) {
      const errMsg = (executed && executed.error) || "action_failed";
      if (errMsg.toLowerCase().includes("no candidate found")) {
        const recovery = await runBaselineRecovery({
          goalText,
          agentTabId: controlledTabId,
          agentWindowId: controlledWindowId,
          actionHistory,
          pendingUserReply,
          state,
          lastError: errMsg,
          frameId: observation.frameId || 0,
          runToken,
        });
        if (recovery && recovery.recovered) {
          controlledTabId = recovery.agentTabId;
          controlledWindowId = recovery.agentWindowId;
          continue;
        }
      }
      console.warn("[agent] Action failed; stopping");
      break;
    }
    const followedTarget = await adoptAgentTab(controlledTabId, controlledWindowId, action, executed);
    controlledTabId = followedTarget.tabId;
    controlledWindowId = followedTarget.windowId;
    if (isCanceled()) {
      console.log("[agent] Baseline run canceled after action execution; stopping");
      break;
    }
    updateLastStepNote(state, decision);

    consecutiveScrolls = action === "scroll" ? consecutiveScrolls + 1 : 0;

    if (consecutiveScrolls > MAX_CONSECUTIVE_SCROLLS) {
      console.warn("[agent] Too many consecutive scroll actions; stopping");
      break;
    }
  }
}

async function runBaselineRecovery({ goalText, agentTabId, agentWindowId, actionHistory, pendingUserReply, state, lastError, frameId = 0, runToken }) {
  const isCanceled = () => shouldStopNonTaskAgentRun(runToken);
  let controlledTabId = agentTabId;
  let controlledWindowId = agentWindowId;
  try {
    if (isCanceled()) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    const tab = await getTabById(controlledTabId);
    if (!tab) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    const observation = await observeTab({
      tabId: controlledTabId,
      windowId: controlledWindowId,
      url: tab.url,
      title: tab.title,
      frameId,
    });
    if (!observation) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    if (isCanceled()) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };

    let statusResp;
    try {
      statusResp = await self.requestStatus({
        statusPrompt: self.STATUS_PROMPT || "",
        goalText: goalText || "",
        screenshotDataUrl: observation.screenshotDataUrl || "",
        meta: {
          url: observation.url || tab.url || "",
          title: observation.title || tab.title || "",
          pageContext: observation.pageContext || "",
          elements: observation.elements || [],
          actionHistory: actionHistory.slice(-5),
          userReply: pendingUserReply || "",
          lastSummary: state.lastSummary || "",
          lastAction: state.lastAction || null,
          lastStepNote: state.lastStepNote || "",
          userProfile: await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(goalText),
        },
      });
    } catch (err) {
      console.warn("[agent][status] Status check failed:", err);
      statusResp = null;
    }
    if (isCanceled()) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };

    if (statusResp && statusResp.status === "done") {
      console.log("[agent][status] Goal already satisfied per status check; stopping");
      return { recovered: true, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    }

    const missingNote = (statusResp && typeof statusResp.missing === "string" && statusResp.missing) || lastError || "";
    console.warn("[agent][status] Retry after status check; missing:", missingNote);

    let retryDecision;
    try {
      retryDecision = await self.requestAgentStep({
        goalText,
        screenshotDataUrl: observation.screenshotDataUrl || "",
        url: observation.url || tab.url || "",
        title: observation.title || tab.title || "",
        actionHistory: actionHistory.slice(-5),
        elements: observation.elements || [],
        userReply: pendingUserReply,
        pageContext: observation.pageContext || state.lastPageContext || "",
        lastSummary: state.lastSummary || "",
        lastAction: state.lastAction || null,
        lastStepNote: state.lastStepNote || "",
        lastError: missingNote,
        userProfile: await self.CoraPersonalizationMemory.getRelevantPersonalizationContext(goalText),
      });
    } catch (err) {
      console.error("[agent][status] Retry decision failed:", err);
      return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    }
    if (isCanceled()) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };

    if (!retryDecision || typeof retryDecision.action !== "string") {
      console.warn("[agent][status] Invalid retry decision");
      return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    }

    const executed = await executeAction(
      controlledTabId,
      retryDecision.action,
      retryDecision.value,
      actionHistory,
      observation.elements || [],
      observation.url || tab.url || "",
      state,
      observation.frameId || frameId || 0
    );
    if (isCanceled()) return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    if (!executed || executed.ok !== true) {
      console.warn("[agent][status] Retry execute failed");
      return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
    }
    const followedTarget = await adoptAgentTab(controlledTabId, controlledWindowId, retryDecision.action, executed);
    controlledTabId = followedTarget.tabId;
    controlledWindowId = followedTarget.windowId;
    updateLastStepNote(state, retryDecision);

    console.log("[agent][status] Retry succeeded");
    return { recovered: true, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
  } catch (err) {
    console.warn("[agent][status] Recovery error:", err);
    return { recovered: false, agentTabId: controlledTabId, agentWindowId: controlledWindowId };
  }
}


async function observeTab({ tabId, windowId, url, title, waitMs = 10, frameId = 0 }) {
  let attempts = 0;
  while (attempts < 2) {
    try {
      const showResult = await sendMessageToTab(tabId, { type: MSG_TYPES.OBSERVE_SHOW }, frameId);
      if (!showResult || showResult.success === false) {
        console.warn("[agent] OBSERVE_SHOW failed:", showResult && showResult.error);
        attempts++;
        if (attempts >= 2) return null;
        await tryInjectContentScript(tabId);
        continue;
      }

      await sleep(waitMs);
      const screenshotDataUrl = await captureVisibleTab(windowId);

      const hideResult = await sendMessageToTab(tabId, { type: MSG_TYPES.OBSERVE_HIDE }, frameId);
      if (!hideResult || hideResult.success === false) {
        console.warn("[agent] OBSERVE_HIDE failed:", hideResult && hideResult.error);
        attempts++;
        if (attempts >= 2) return null;
        await tryInjectContentScript(tabId);
        continue;
      }

      console.log(
        "[agent] Observed tab with overlays; candidates:",
        showResult.count !== undefined ? showResult.count : "unknown"
      );

      return {
        screenshotDataUrl,
        url: url || "",
        title: title || "",
        elements: showResult.elements || [],
        pageContext: showResult.pageContext || "",
        selectionText: showResult.selectionText || "",
        focusedElement: showResult.focusedElement || null,
        scrollState: showResult.scrollState || null,
        clickEffectProbe: showResult.clickEffectProbe || null,
        frameId,
      };
    } catch (err) {
      attempts++;
      if (attempts >= 2) {
        console.error("[agent] Observation error:", err);
        return null;
      }
      await tryInjectContentScript(tabId);
    }
  }
  return null;
}

function updateLastAction(state, action, value, info) {
  if (!state || typeof action !== "string") return;
  state.lastAction = {
    action,
    value,
    info: info || "",
  };
}

function updateLastStepNote(state, decision) {
  if (!state || !decision) return;
  const stepNote = typeof decision.step_note === "string" ? decision.step_note.trim() : "";
  if (!stepNote) return;
  state.lastStepNote = stepNote;
}

async function executeAction(tabId, action, value, actionHistory, elements, currentUrl, state, frameId = 0) {
  try {
    if (action === "switch_tab") {
      await switchTabDirection(value);
      const activeTab = await getActiveTab();
      await waitForTabComplete(activeTab?.id || tabId).catch(() => {});
      appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, "switched tab", true));
      console.log("[agent] Switched tab:", value);
      updateLastAction(state, action, value, "switched tab");
      return { ok: true, info: "switched tab" };
    }

    if (action === "open_url") {
      await openUrlInTab(tabId, value);
      await waitForTabComplete(tabId);
      const finalTab = await getTabById(tabId);
      appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, "navigated", true));
      console.log("[agent] Navigated to URL:", value);
      updateLastAction(state, action, value, "navigated");
      return {
        ok: true,
        info: "navigated",
        navigation: { requested_url: value, final_url: finalTab?.url || value },
      };
    }

    if (action === "search") {
      const query = typeof value === "string" ? value : "";
      const searchUrl = query.includes(".")
        ? (query.startsWith("http") ? query : `https://${query}`)
        : `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      await openUrlInTab(tabId, searchUrl);
      await waitForTabComplete(tabId);
      const finalTab = await getTabById(tabId);
      appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, "searched", true));
      console.log("[agent] Searched:", query);
      updateLastAction(state, action, value, "searched");
      return {
        ok: true,
        info: "searched",
        navigation: { requested_url: searchUrl, final_url: finalTab?.url || searchUrl },
      };
    }

    if (["click_index", "type_text", "select_type", "scroll"].includes(action)) {
      const sourceTab = action === "click_index" ? await getTabById(tabId) : null;
      const sourceWindowId = sourceTab && sourceTab.windowId !== undefined ? sourceTab.windowId : null;
      const expectedTarget = action === "click_index" ? findElementDescriptor(elements, value) : null;
      let result;
      let attemptedRetry = false;
      while (true) {
        try {
          logSelectedElement(action, value, elements);
          result = await sendMessageToTab(tabId, {
            type: MSG_TYPES.EXEC_ACTION,
            action,
            value,
            expectedTarget: expectedTarget
              ? {
                  index: expectedTarget.index,
                  role: expectedTarget.role || "",
                  accessibleName: expectedTarget.accessibleName || "",
                  innerText: expectedTarget.innerText || "",
                  safe_href: expectedTarget.safe_href || null,
                }
              : null,
          }, frameId);
        } catch (err) {
          const msg = err && err.message ? err.message.toLowerCase() : "";
          const needRetry =
            !attemptedRetry &&
            (msg.includes("receiving end does not exist") || msg.includes("could not establish connection"));
          if (needRetry) {
            attemptedRetry = true;
            console.warn("[agent] Content script missing; reinjecting and retrying action");
            await ensureContentScriptInjected(tabId).catch(() => {});
            continue;
          }
          console.warn("[agent] Content action failed:", err);
          return { ok: false, error: err && err.message ? err.message : "content_action_failed" };
        }

        if (!result || result.success === false) {
          const errStr = (result && result.error) || "";
          const lowerErr = errStr.toLowerCase();
          const needRetry =
            !attemptedRetry &&
            (lowerErr.includes("receiving end does not exist") || lowerErr.includes("could not establish connection"));
          if (needRetry) {
            attemptedRetry = true;
            console.warn("[agent] Content script missing (result); reinjecting and retrying action");
            await ensureContentScriptInjected(tabId).catch(() => {});
            continue;
          }
          console.warn("[agent] Content action failed:", result && result.error);
          return { ok: false, error: errStr || "content_action_failed" };
        }
        break;
      }
      appendActionHistory(
        actionHistory,
        formatActionHistoryEntry(action, value, result.info, action === "click_index" ? "attempted" : true)
      );
      if (action === "click_index") {
        console.log("[agent] Content click attempted; awaiting effect verification:", result.info || action);
      } else {
        console.log("[agent] Content action success:", result.info || action);
      }

      if (action === "click_index") {
        const desc = expectedTarget;
        const needsPause = isDriveUrl(currentUrl) ? isMenuLikeDescriptor(desc) : isLikelyModalTrigger(desc);
        if (needsPause) await sleep(50);
      }
      if (action === "click_index" || action === "select_type" || action === "type_text") {
        await sleep(POST_ACTION_DELAY_MS);
      }
      let followedTab = null;
      if (action === "click_index" && typeof sourceWindowId === "number") {
        followedTab = await detectFollowedTab(tabId, sourceWindowId);
        if (followedTab) {
          console.log("[agent] Following click into tab:", followedTab.tabId, "window:", followedTab.windowId);
        }
      }
      updateLastAction(state, action, value, result.info || "");
      return {
        ok: true,
        info: result.info || "",
        attempted: result.attempted === true,
        targetVerified: result.target_verified === true,
        expectedTarget: expectedTarget
          ? {
              index: expectedTarget.index,
              role: expectedTarget.role || "",
              accessibleName: expectedTarget.accessibleName || "",
              innerText: expectedTarget.innerText || "",
              safe_href: expectedTarget.safe_href || null,
            }
          : null,
        actualTarget: result.actual_target || null,
        probeId: result.probe_id || null,
        followedTabId: followedTab?.tabId ?? null,
        followedWindowId: followedTab?.windowId ?? null,
      };
    }

    if (action === "ask_user") {
      const auto = await autoAnswerAskUser(value || "");
      if (auto) {
        appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, `user_reply:${auto.slice(0, 80)}`, true));
        state.lastUserReply = auto;
        updateLastAction(state, action, value, "user_reply_captured");
        return { ok: true, info: "user_reply_captured" };
      }
      const reply = await promptUser(value, tabId);
      if (!reply) {
        console.warn("[agent] ask_user had no reply; stopping");
        return { ok: false, error: "user_no_reply" };
      }
      appendActionHistory(actionHistory, formatActionHistoryEntry(action, value, `user_reply:${reply.slice(0, 80)}`, true));
      state.lastUserReply = reply;
      updateLastAction(state, action, value, "user_reply_captured");
      return { ok: true, info: "user_reply_captured" };
    }

    console.warn("[agent] Unsupported action:", action);
    return { ok: false, error: "unsupported_action" };
  } catch (err) {
    console.error("[agent] executeAction error:", err);
    return { ok: false, error: err && err.message ? err.message : "executeAction_error" };
  }
}

function formatActionHistoryEntry(action, value, info, success) {
  const status = success === "attempted" ? "attempted" : success ? "success" : "fail";
  let valStr = "";
  if (action === "click_index") {
    valStr = `(${value})`;
  } else if (action === "select_type" && value && typeof value === "object") {
    const preview = typeof value.text === "string" ? value.text.slice(0, 40) : "";
    valStr = `(${value.index}, "${preview}")`;
  } else if (action === "type_text") {
    const preview = typeof value === "string" ? value.slice(0, 40) : "";
    valStr = `("${preview}")`;
  } else if (value !== undefined && value !== null) {
    valStr = `(${JSON.stringify(value)})`;
  }
  const infoPart = info ? `: ${info}` : "";
  return `${action}${valStr} -> ${status}${infoPart}`;
}


function getActiveTab() {
  return new Promise((resolve, reject) => {
    chrome.tabs.query({ active: true }, (tabs) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(err);
        return;
      }
      const filtered = (tabs || []).filter(
        (t) => t && t.id && !isDisallowedUrl(t.url)
      );
      if (!filtered.length) {
        resolve(null);
        return;
      }
      filtered.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
      resolve(filtered[0]);
    });
  });
}

async function getActiveTabInWindow(windowId) {
  const tabs = await queryTabs({ windowId, active: true });
  return Array.isArray(tabs) && tabs.length ? tabs[0] : null;
}


function isInjectableUrl(url = "") {
  return url.startsWith("http://") || url.startsWith("https://");
}

function getTabById(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.get(tabId, (tab) => {
        const err = chrome.runtime.lastError;
        if (err || !tab) {
          resolve(null);
        } else {
          resolve(tab);
        }
      });
    } catch (err) {
      resolve(null);
    }
  });
}

function queryTabs(queryInfo) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.query(queryInfo, (tabs) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(err);
          return;
        }
        resolve(tabs || []);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function sendMessageToTab(tabId, payload, frameId = 0) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.sendMessage(tabId, payload, { frameId }, (response) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(err);
          return;
        }
        resolve(response);
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function getBestFrameId(tabId) {
  const fallback = 0;

  // Small delay to let the tab paint/focus settle, mirroring the reference flow.
  await sleep(150);

  const frames = await new Promise((resolve) => {
    try {
      chrome.webNavigation.getAllFrames({ tabId }, (fs) => {
        const err = chrome.runtime.lastError;
        if (err || !fs?.length) {
          resolve([{ frameId: 0, parentFrameId: -1, url: "" }]);
          return;
        }
        resolve(fs);
      });
    } catch (_) {
      resolve([{ frameId: 0, parentFrameId: -1, url: "" }]);
    }
  });

  const settled = await Promise.allSettled(
    frames.map((f) =>
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [f.frameId] },
        args: [f.frameId],
        func: (frameId) => {
          const vw = Math.max(1, window.innerWidth || 0);
          const vh = Math.max(1, window.innerHeight || 0);

          const safeNum = (x, d = 0) => {
            const n = Number(x);
            return Number.isFinite(n) ? n : d;
          };
          const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
          const isVisible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden" || safeNum(cs.opacity, 1) === 0) return false;
            const r = el.getBoundingClientRect();
            if (!Number.isFinite(r.width) || !Number.isFinite(r.height)) return false;
            if (r.width < 3 || r.height < 3) return false;
            if (r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) return false;
            return true;
          };

          const modalSelectors =
            '[role="dialog"],[aria-modal="true"],dialog[open],.goog-modalpopup,.docs-dialog-container,.docs-material-dialog,.jfk-dialog,.jfk-modal-dialog,.docs-overlay-container,.docs-dialog,.modal-dialog';
          const modals = Array.from(document.querySelectorAll(modalSelectors)).filter(isVisible);

          const modalInfos = modals.map((el) => {
            const r = el.getBoundingClientRect();
            const areaRatio = (() => {
              const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
              const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
              return (w * h) / (vw * vh);
            })();
            const z = (() => {
              const zi = getComputedStyle(el).zIndex;
              const n = Number(zi);
              return Number.isFinite(n) ? n : 0;
            })();
            const pts = [
              { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 },
              { x: r.left + r.width * 0.25, y: r.top + r.height * 0.25 },
              { x: r.left + r.width * 0.75, y: r.top + r.height * 0.25 },
            ].map((p) => ({
              x: clamp(Math.floor(p.x), 0, vw - 1),
              y: clamp(Math.floor(p.y), 0, vh - 1),
            }));
            let hits = 0;
            for (const p of pts) {
              const topEl = document.elementFromPoint(p.x, p.y);
              if (topEl && (topEl === el || el.contains(topEl))) hits++;
            }
            const ae = document.activeElement || null;
            const aeInside = !!(ae && (ae === el || el.contains(ae)));
            return { areaRatio, z, hitCount: hits, strongTopmost: hits >= 2, aeInside };
          });

          modalInfos.sort(
            (a, b) =>
              (b.strongTopmost - a.strongTopmost) ||
              (b.hitCount - a.hitCount) ||
              (b.aeInside - a.aeInside) ||
              (b.z - a.z) ||
              (b.areaRatio - a.areaRatio)
          );
          const bestModal = modalInfos[0] || null;

          let parentFrameTopHits = 0;
          let parentProbeOk = false;
          try {
            if (window.top !== window && window.frameElement && window.parent?.document) {
              const fe = window.frameElement;
              const pr = fe.getBoundingClientRect();
              const pts = [
                { x: (pr.left + pr.right) / 2, y: (pr.top + pr.bottom) / 2 },
                { x: pr.left + pr.width * 0.25, y: pr.top + pr.height * 0.25 },
                { x: pr.left + pr.width * 0.75, y: pr.top + pr.height * 0.25 },
              ].map((p) => ({
                x: clamp(Math.floor(p.x), 0, Math.max(0, window.parent.innerWidth - 1)),
                y: clamp(Math.floor(p.y), 0, Math.max(0, window.parent.innerHeight - 1)),
              }));
              for (const p of pts) {
                const topElInParent = window.parent.document.elementFromPoint(p.x, p.y);
                if (topElInParent && (topElInParent === fe || fe.contains(topElInParent))) {
                  parentFrameTopHits++;
                }
              }
              parentProbeOk = true;
            }
          } catch (_) {
            parentProbeOk = false;
          }

          const hasFocus = document.hasFocus();

          let score = 0;
          if (hasFocus) score += 8000;
          score += parentFrameTopHits * 6000;
          if (bestModal) {
            score += 4000;
            score += (bestModal.hitCount || 0) * 2200;
            if (bestModal.strongTopmost) score += 1600;
            if (bestModal.aeInside) score += 2200;
            score += Math.round((bestModal.areaRatio || 0) * 1800);
            score += Math.min(1200, Math.max(0, bestModal.z || 0));
          }
          if (parentProbeOk && window.top !== window && parentFrameTopHits === 0) {
            score -= 9000;
          }
          if (frameId === 0) score += 50;

          return {
            frameId,
            score,
            hasFocus,
            modalCount: modals.length,
            hitCount: bestModal?.hitCount ?? 0,
            strongTopmost: !!bestModal?.strongTopmost,
            aeInside: !!bestModal?.aeInside,
            parentFrameTopHits,
            parentProbeOk,
          };
        },
      })
    )
  );

  const results = settled.map((s, idx) => {
    const f = frames[idx];
    if (s.status !== "fulfilled") {
      return { frameId: f?.frameId ?? fallback, score: -1, parentFrameId: f?.parentFrameId ?? -1, parentProbeOk: false, parentFrameTopHits: 0, modalCount: 0, hitCount: 0, strongTopmost: false, aeInside: false, hasFocus: false };
    }
    const r = s.value?.[0]?.result;
    if (!r) return { frameId: f?.frameId ?? fallback, score: -1, parentFrameId: f?.parentFrameId ?? -1, parentProbeOk: false, parentFrameTopHits: 0, modalCount: 0, hitCount: 0, strongTopmost: false, aeInside: false, hasFocus: false };
    return { ...r, parentFrameId: f?.parentFrameId ?? -1 };
  });

  results.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  const strong = results.filter((r) => {
    if ((r.score ?? -1) < 0) return false;
    const frontmostIframe = r.parentProbeOk === true && (r.parentFrameTopHits ?? 0) >= 2;
    const strongModal = r.strongTopmost === true || (r.hitCount ?? 0) >= 2 || r.aeInside === true;
    if ((r.parentFrameId ?? -1) !== -1 && r.frameId !== 0) {
      return frontmostIframe || (strongModal && r.hasFocus);
    }
    return strongModal;
  });

  const weak = results.filter((r) => (r.score ?? -1) >= 0 && ((r.modalCount ?? 0) > 0 || (r.hitCount ?? 0) > 0));

  const bestCandidate =
    (strong.length ? strong[0] : null) ||
    (weak.length ? weak[0] : null) ||
    results.find((r) => (r.score ?? -1) >= 0);

  return bestCandidate?.frameId ?? fallback;
}

function captureVisibleTab(windowId) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(err);
          return;
        }
        if (!dataUrl) {
          reject(new Error("No screenshot data returned"));
          return;
        }
        resolve(dataUrl);
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function switchTabDirection(direction) {
  if (direction !== "next" && direction !== "prev") {
    throw new Error(`Invalid switch_tab direction: ${direction}`);
  }

  const tabs = await queryTabs({ currentWindow: true });
  if (!tabs.length) {
    throw new Error("No tabs available to switch");
  }

  const activeIndex = tabs.findIndex((tab) => tab.active);
  const delta = direction === "prev" ? -1 : 1;
  const target = tabs[(activeIndex + delta + tabs.length) % tabs.length];

  return new Promise((resolve, reject) => {
    chrome.tabs.update(target.id, { active: true }, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(err);
      } else {
        resolve(true);
      }
    });
  });
}

function openUrlInTab(tabId, url) {
  if (!url) {
    return Promise.reject(new Error("open_url requires a URL"));
  }

  return new Promise((resolve, reject) => {
    chrome.tabs.update(tabId, { url }, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(err);
      } else {
        resolve(true);
      }
    });
  });
}

function waitForTabComplete(tabId, timeoutMs = 12000, pollIntervalMs = 250) {
  const start = Date.now();

  return new Promise((resolve, reject) => {
    const check = () => {
      chrome.tabs.get(tabId, (tab) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(err);
          return;
        }

        if (tab && tab.status === "complete") {
          resolve(true);
          return;
        }

        if (Date.now() - start >= timeoutMs) {
          reject(new Error("Tab did not complete loading in time"));
          return;
        }

        setTimeout(check, pollIntervalMs);
      });
    };

    check();
  });
}

function isDisallowedUrl(url) {
  return typeof url === "string" && (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("chrome-error://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:")
  );
}

function tryInjectContentScript(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.scripting.executeScript(
        { target: { tabId, allFrames: true }, files: ["content.js"] },
        () => resolve(true)
      );
    } catch (e) {
      resolve(false);
    }
  });
}

function findElementDescriptor(elements, idx) {
  if (!Array.isArray(elements)) return null;
  const n = Number(idx);
  return elements.find((el) => el && Number(el.index) === n) || null;
}

function logSelectedElement(action, value, elements) {
  if (action !== "click_index" && action !== "select_type") return;
  const index = action === "select_type" && value && typeof value === "object" ? value.index : value;
  const desc = findElementDescriptor(elements, index);
  if (!desc) return;
  console.log("[agent] Selected element", {
    action,
    index,
    accessibleName: typeof desc.accessibleName === "string" ? desc.accessibleName : "",
    innerText: typeof desc.innerText === "string" ? desc.innerText : "",
  });
}

function isMenuLikeDescriptor(desc) {
  if (!desc) return false;
  const role = (desc.role || "").toLowerCase();
  const name = ((desc.accessibleName || "") + " " + (desc.innerText || "")).toLowerCase();
  if (role.includes("menu")) return true;
  if (name.includes("new")) return true;
  if (name.includes("more")) return true;
  if (name.includes("⋮") || name.includes("…") || name.includes("⋯")) return true;
  return false;
}

function isDriveUrl(url) {
  return typeof url === "string" && url.includes("://drive.google.com/");
}

function isLikelyModalTrigger(desc) {
  if (!desc) return false;
  const role = (desc.role || "").toLowerCase();
  const text = (
    (desc.accessibleName || "") +
    " " +
    (desc.innerText || "") +
    " " +
    (desc.placeholder || "")
  ).toLowerCase();

  const roleMatch = ["button", "menu", "menuitem", "tab", "dialog"].some((r) => role.includes(r));
  const keywords = [
    "create",
    "new",
    "add",
    "start",
    "compose",
    "event",
    "meeting",
    "calendar",
    "appointment",
    "schedule",
    "task",
    "reminder",
    "edit",
    "options",
    "settings",
    "more",
    "menu",
    "dropdown",
    "open",
    "view",
    "details",
    "attach",
    "upload",
    "insert",
    "picker",
    "select",
    "choose",
    "save",
    "buy",
    "next",
    "continue",
    "confirm",
    "done",
    "finish",
    "login",
    "log in",
    "sign in",
    "sign up",
    "signup",
    "register",
    "continue with",
    "submit",
  ];
  const textMatch = keywords.some((k) => text.includes(k));
  return roleMatch || textMatch;
}

function promptUser(question, tabId) {
  return new Promise((resolve) => {
    try {
      pendingUserReplyResolver = resolve;
      chrome.tabs.sendMessage(
        tabId,
        { type: "SHOW_QUESTION", question },
        { frameId: 0 },
        () => {}
      );
      setTimeout(() => {
      if (pendingUserReplyResolver) {
        pendingUserReplyResolver("");
        pendingUserReplyResolver = null;
      }
    }, 45000);
  } catch (err) {
    resolve("");
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (!manualOverlayMode) return;
  if (activeInfo.tabId !== manualOverlayTabId) {
    if (Date.now() <= manualOverlayFollowUntil) {
      return;
    }
    disableManualOverlayMode().catch(() => {});
    return;
  }
  scheduleManualOverlayRefreshCycle(activeInfo.tabId, [0, ...MANUAL_OVERLAY_REFRESH_SCHEDULE_MS]);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!isManualOverlayActiveForTab(tabId)) return;
  if (changeInfo.url || changeInfo.status === "complete" || tab?.status === "complete") {
    scheduleManualOverlayRefreshCycle(tabId);
  }
});
}

async function startAgentAtUrl(url, goalText, mode) {
  if (!url || typeof url !== "string") {
    console.error("[agent] START_AGENT_AT_URL requires a url");
    return;
  }

  if (isDisallowedUrl(url)) {
    console.error("[agent] Cannot run agent on chrome:// pages; switch to a normal website tab and restart");
    return;
  }

  if (isAgentRunning) {
    console.warn("[agent] Already running; ignoring START_AGENT_AT_URL");
    return;
  }

  let tab;
  try {
    tab = await createTab(url);
  } catch (err) {
    console.error("[agent] Failed to create tab:", err);
    return;
  }

  const tabId = tab.id;
  const windowId = tab.windowId;

  try {
    await waitForTabCompleteEvent(tabId);
  } catch (err) {
    console.error("[agent] Tab did not finish loading:", err);
    return;
  }

  const ready = await ensureContentScriptInjected(tabId);
  if (!ready) {
    console.error("[agent] Could not reach content script on tab", tabId);
    return;
  }

  startAgent(goalText, { tabId, windowId }, mode);
}

function createTab(url) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.create({ url }, (tab) => {
        const err = chrome.runtime.lastError;
        if (err || !tab) {
          reject(err || new Error("Failed to create tab"));
          return;
        }
        resolve(tab);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function waitForTabCompleteEvent(tabId, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let timer;

    const listener = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === "complete" || tab?.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        if (timer) clearInterval(timer);
        resolve(true);
      }
    };

    chrome.tabs.get(tabId, (tab) => {
      const err = chrome.runtime.lastError;
      if (err || !tab) {
        reject(err || new Error("Tab not found"));
        return;
      }
      if (tab.status === "complete") {
        resolve(true);
        return;
      }
      chrome.tabs.onUpdated.addListener(listener);
      timer = setInterval(() => {
        if (Date.now() - start >= timeoutMs) {
          chrome.tabs.onUpdated.removeListener(listener);
          if (timer) clearInterval(timer);
          reject(new Error("Timed out waiting for tab load"));
        }
      }, 300);
    });
  });
}

async function ensureContentScriptInjected(tabId) {
  const tab = await getTabById(tabId);
  if (!tab || isDisallowedUrl(tab.url || "")) return false;
  const pingOk = await pingContent(tabId);
  if (pingOk) return true;

  try {
    await injectContentScript(tabId);
  } catch (err) {
    console.error("[agent] Failed to inject content script:", err);
    return false;
  }

  return pingContent(tabId);
}

function pingContent(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "PING" }, { frameId: 0 }, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) {
        resolve(false);
        return;
      }
      resolve(resp && resp.success === true);
    });
  });
}

function injectContentScript(tabId) {
  return chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["content.js"],
  });
}
