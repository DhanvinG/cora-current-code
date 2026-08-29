// llmClient.js (classic script loaded via importScripts)
const API_BASE = "http://localhost:8000";
const AGENT_STEP_ENDPOINT = `${API_BASE}/agent-step`;
const STATUS_ENDPOINT = `${API_BASE}/status`;
const ORCHESTRATOR_ENDPOINT = `${API_BASE}/orchestrator`;
const WORKER_ENDPOINT = `${API_BASE}/worker`;

const ALLOWED_ACTIONS = new Set([
  "click_index",
  "type_text",
  "select_type",
  "scroll",
  "switch_tab",
  "open_url",
  "search",
  "done",
  "report_error",
  "ask_user"
]);
const ALLOWED_SCROLL_VALUES = new Set([
  "down_small",
  "down",
  "up_small",
  "up",
  "top",
  "bottom"
]);
const TASK_STATUS_VALUES = new Set([
  "idle",
  "running",
  "paused",
  "waiting_user",
  "completed",
  "failed",
  "cancelled"
]);
const SUBGOAL_STATUS_VALUES = new Set(["pending", "completed", "failed"]);
const EXECUTION_TYPE_VALUES = new Set(["url_profile", "browser_agent"]);
const URL_PROFILE_IDS = new Set([
  "google_maps.search_places.v1",
  "google_maps.directions.v1",
  "gmail.prepare_email.v1",
  "google_calendar.prepare_event.v1",
  "youtube.search_videos.v1",
  "amazon.search_products.v1",
  "google_flights.search_flights.v1",
  "google_drive.search_files.v1"
]);
const ENTITY_TYPE_VALUES = new Set([
  "item",
  "source",
  "link",
  "contact",
  "event",
  "tab_hint",
  "form_field",
  "meeting_details",
  "other"
]);
const VALUE_TYPE_VALUES = new Set(["string", "email", "phone", "number", "date", "datetime", "timezone", "location"]);
const MEMORY_SCOPE_VALUES = new Set(["user", "task", "none"]);
const DELIVERY_STYLE_VALUES = new Set(["brief", "standard", "detailed"]);
const DELIVERY_INTENT_KEYS = ["response_required", "response_style"];
const COMPLETION_REQUIREMENT_KEYS = [
  "kind",
  "entity_type",
  "minimum_count",
  "distinct_by",
  "required_fields",
];
const COMPLETION_DISTINCT_VALUES = new Set(["entity", "page_url"]);
const CONTROLLER_PROVENANCE_KEY = "_controller_provenance";
const WORKER_NEEDS_USER_KEYS = ["question", "slot", "choices", "value_type", "memory_scope"];
const PENDING_QUESTION_KEYS = ["question_id", "question", "slot", "choices", "value_type", "memory_scope", "requested_by_subgoal_id"];
const MEMORY_PATCH_KEYS = [
  "scratchpad_set",
  "scratchpad_append",
  "entity_add",
  "entity_update",
  "entity_remove"
];
const TASK_STATE_KEYS = [
  "task_id",
  "goal",
  "state_revision",
  "active_subgoal_id",
  "change_log",
  "task_status",
  "subgoal_queue",
  "memory",
  "resolved_slots",
  "last_step",
  "history",
  "pending_question",
  "error"
];
const ORCHESTRATOR_MUTATION_KEYS = [
  "goal",
  "active_subgoal_id",
  "subgoal_queue",
  "pending_question",
  "error"
];
const WORKER_OUTPUT_KEYS = [
  "state_revision",
  "action",
  "summary",
  "memory_patch",
  "subgoal_output",
  "subgoal_done",
  "needs_user"
];
const SUBGOAL_KEYS = ["id", "objective", "status", "depends_on", "execution", "output"];
const EXECUTION_KEYS = ["type", "profile_id", "arguments"];
const TASK_STATE_DISALLOWED_ACTIONS = new Set(["type_text"]);

function isInteger(value) {
  return Number.isInteger(value);
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function assertExactKeys(obj, allowedKeys, label) {
  if (!isPlainObject(obj)) {
    throw new Error(`${label} must be an object`);
  }
  const actualKeys = Object.keys(obj).sort();
  const expectedKeys = [...allowedKeys].sort();
  if (actualKeys.length !== expectedKeys.length) {
    throw new Error(`${label} has unexpected keys`);
  }
  for (let i = 0; i < expectedKeys.length; i++) {
    if (actualKeys[i] !== expectedKeys[i]) {
      throw new Error(`${label} has unexpected keys`);
    }
  }
}

function validateActionPayload(action, value) {
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new Error(`Invalid action "${action}" from LLM`);
  }

  switch (action) {
    case "click_index":
      if (!isInteger(value)) {
        throw new Error("click_index value must be an integer");
      }
      break;
    case "type_text":
      if (typeof value !== "string") {
        throw new Error("type_text value must be a string");
      }
      break;
    case "select_type":
      if (
        !value ||
        typeof value !== "object" ||
        !isInteger(value.index) ||
        typeof value.text !== "string"
      ) {
        throw new Error("select_type value must be { index: integer, text: string }");
      }
      break;
    case "scroll":
      if (!ALLOWED_SCROLL_VALUES.has(value)) {
        throw new Error("scroll value must be one of the allowed enums");
      }
      break;
    case "switch_tab":
      if (value !== "next" && value !== "prev") {
        throw new Error('switch_tab value must be "next" or "prev"');
      }
      break;
    case "open_url":
      if (typeof value !== "string") {
        throw new Error("open_url value must be a string URL");
      }
      break;
    case "search":
      if (typeof value !== "string") {
        throw new Error("search value must be a string query");
      }
      break;
    case "done":
      if (value !== null) {
        throw new Error("done value must be null");
      }
      break;
    case "report_error":
      if (typeof value !== "string") {
        throw new Error("report_error value must be a string");
      }
      break;
    case "ask_user":
      if (typeof value !== "string") {
        throw new Error("ask_user value must be a string question");
      }
      break;
    default:
      throw new Error(`Unhandled action "${action}"`);
  }
}

function validateTaskStateWorkerActionPayload(action, value, label) {
  if (TASK_STATE_DISALLOWED_ACTIONS.has(action)) {
    throw new Error(`${label} type_text is disabled for the task-state worker; use select_type instead`);
  }
  validateActionPayload(action, value);
}

function validateWorkerNeedsUser(payload, label = "needs_user") {
  if (payload === null) return null;
  assertExactKeys(payload, WORKER_NEEDS_USER_KEYS, label);
  if (typeof payload.question !== "string" || !payload.question.trim()) {
    throw new Error(`${label}.question must be a non-empty string`);
  }
  if (typeof payload.slot !== "string" || !payload.slot.trim()) {
    throw new Error(`${label}.slot must be a non-empty string`);
  }
  if (!Array.isArray(payload.choices) || !payload.choices.every((item) => typeof item === "string")) {
    throw new Error(`${label}.choices must be an array of strings`);
  }
  if (!VALUE_TYPE_VALUES.has(payload.value_type)) throw new Error(`${label}.value_type is invalid`);
  if (!MEMORY_SCOPE_VALUES.has(payload.memory_scope)) throw new Error(`${label}.memory_scope is invalid`);
  return {
    question: payload.question.trim(),
    slot: payload.slot.trim(),
    choices: payload.choices.map((item) => item.trim()).filter(Boolean),
    value_type: payload.value_type,
    memory_scope: payload.memory_scope,
  };
}

function containsControllerOwnedKey(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => containsControllerOwnedKey(item));
  if (Object.prototype.hasOwnProperty.call(value, CONTROLLER_PROVENANCE_KEY)) return true;
  return Object.values(value).some((item) => containsControllerOwnedKey(item));
}

function validateCompletionRequirement(requirement, label = "completion_requirement") {
  assertExactKeys(requirement, COMPLETION_REQUIREMENT_KEYS, label);
  if (requirement.kind !== "observed_entities") {
    throw new Error(`${label}.kind is invalid`);
  }
  if (!ENTITY_TYPE_VALUES.has(requirement.entity_type)) {
    throw new Error(`${label}.entity_type is invalid`);
  }
  if (!isInteger(requirement.minimum_count) || requirement.minimum_count < 1 || requirement.minimum_count > 10) {
    throw new Error(`${label}.minimum_count must be an integer from 1 through 10`);
  }
  if (!COMPLETION_DISTINCT_VALUES.has(requirement.distinct_by)) {
    throw new Error(`${label}.distinct_by is invalid`);
  }
  if (!Array.isArray(requirement.required_fields)
      || requirement.required_fields.length < 1
      || requirement.required_fields.length > 20) {
    throw new Error(`${label}.required_fields must contain 1 through 20 fields`);
  }
  const requiredFields = requirement.required_fields.map((field, index) => {
    if (typeof field !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field)) {
      throw new Error(`${label}.required_fields[${index}] is invalid`);
    }
    if (field === CONTROLLER_PROVENANCE_KEY) {
      throw new Error(`${label}.required_fields cannot name controller-owned fields`);
    }
    return field;
  });
  if (new Set(requiredFields).size !== requiredFields.length) {
    throw new Error(`${label}.required_fields must be unique`);
  }
  if (requirement.distinct_by === "page_url" && !requiredFields.includes("url")) {
    throw new Error(`${label}.required_fields must include url when distinct_by is page_url`);
  }
  return {
    kind: "observed_entities",
    entity_type: requirement.entity_type,
    minimum_count: requirement.minimum_count,
    distinct_by: requirement.distinct_by,
    required_fields: requiredFields,
  };
}

function validatePendingQuestion(payload, label = "pending_question") {
  if (payload === null) return null;
  assertExactKeys(payload, PENDING_QUESTION_KEYS, label);
  const common = validateWorkerNeedsUser({
    question: payload.question,
    slot: payload.slot,
    choices: payload.choices,
    value_type: payload.value_type,
    memory_scope: payload.memory_scope,
  }, label);
  if (typeof payload.question_id !== "string" || !payload.question_id.trim()) throw new Error(`${label}.question_id must be non-empty`);
  if (typeof payload.requested_by_subgoal_id !== "string" || !payload.requested_by_subgoal_id.trim()) {
    throw new Error(`${label}.requested_by_subgoal_id must be non-empty`);
  }
  return {
    question_id: payload.question_id.trim(),
    ...common,
    requested_by_subgoal_id: payload.requested_by_subgoal_id.trim(),
  };
}

function validateEntity(entity, label = "entity") {
  if (!isPlainObject(entity)) {
    throw new Error(`${label} must be an object`);
  }
  const keys = Object.keys(entity).sort();
  const expected = ["data", "entity_id", "type"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} has unexpected keys`);
  }
  if (typeof entity.entity_id !== "string" || !entity.entity_id.trim()) {
    throw new Error(`${label}.entity_id must be a non-empty string`);
  }
  if (!ENTITY_TYPE_VALUES.has(entity.type)) {
    throw new Error(`${label}.type is invalid`);
  }
  if (!isPlainObject(entity.data)) {
    throw new Error(`${label}.data must be an object`);
  }
  return {
    entity_id: entity.entity_id.trim(),
    type: entity.type,
    data: entity.data,
  };
}

function validateMemory(memory) {
  assertExactKeys(memory, ["scratchpad", "entities"], "memory");
  if (typeof memory.scratchpad !== "string") {
    throw new Error("memory.scratchpad must be a string");
  }
  if (!Array.isArray(memory.entities)) {
    throw new Error("memory.entities must be an array");
  }
  return {
    scratchpad: memory.scratchpad,
    entities: memory.entities.map((entity, index) => validateEntity(entity, `memory.entities[${index}]`)),
  };
}

function validateMemoryPatch(memoryPatch) {
  assertExactKeys(memoryPatch, MEMORY_PATCH_KEYS, "memory_patch");
  if (memoryPatch.scratchpad_set !== null && typeof memoryPatch.scratchpad_set !== "string") {
    throw new Error("memory_patch.scratchpad_set must be a string or null");
  }
  if (memoryPatch.scratchpad_append !== null && typeof memoryPatch.scratchpad_append !== "string") {
    throw new Error("memory_patch.scratchpad_append must be a string or null");
  }
  if (!Array.isArray(memoryPatch.entity_add)) {
    throw new Error("memory_patch.entity_add must be an array");
  }
  if (!Array.isArray(memoryPatch.entity_update)) {
    throw new Error("memory_patch.entity_update must be an array");
  }
  if (!Array.isArray(memoryPatch.entity_remove)) {
    throw new Error("memory_patch.entity_remove must be an array");
  }

  const entityAdd = memoryPatch.entity_add.map((item, index) => {
    if (!isPlainObject(item)) {
      throw new Error(`memory_patch.entity_add[${index}] must be an object`);
    }
    assertExactKeys(item, ["type", "data"], `memory_patch.entity_add[${index}]`);
    if (!ENTITY_TYPE_VALUES.has(item.type)) {
      throw new Error(`memory_patch.entity_add[${index}].type is invalid`);
    }
    if (!isPlainObject(item.data)) {
      throw new Error(`memory_patch.entity_add[${index}].data must be an object`);
    }
    if (containsControllerOwnedKey(item.data)) {
      throw new Error(`memory_patch.entity_add[${index}] cannot set controller-owned provenance`);
    }
    return { type: item.type, data: item.data };
  });

  const entityUpdate = memoryPatch.entity_update.map((item, index) => {
    if (!isPlainObject(item)) {
      throw new Error(`memory_patch.entity_update[${index}] must be an object`);
    }
    assertExactKeys(item, ["entity_id", "data_patch"], `memory_patch.entity_update[${index}]`);
    if (typeof item.entity_id !== "string" || !item.entity_id.trim()) {
      throw new Error(`memory_patch.entity_update[${index}].entity_id must be a non-empty string`);
    }
    if (!isPlainObject(item.data_patch)) {
      throw new Error(`memory_patch.entity_update[${index}].data_patch must be an object`);
    }
    if (containsControllerOwnedKey(item.data_patch)) {
      throw new Error(`memory_patch.entity_update[${index}] cannot modify controller-owned provenance`);
    }
    return {
      entity_id: item.entity_id.trim(),
      data_patch: item.data_patch,
    };
  });

  const entityRemove = memoryPatch.entity_remove.map((item, index) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`memory_patch.entity_remove[${index}] must be a non-empty string`);
    }
    return item.trim();
  });

  return {
    scratchpad_set: memoryPatch.scratchpad_set,
    scratchpad_append: memoryPatch.scratchpad_append,
    entity_add: entityAdd,
    entity_update: entityUpdate,
    entity_remove: entityRemove,
  };
}

function validateExecution(execution, label) {
  assertExactKeys(execution, EXECUTION_KEYS, label);
  if (!EXECUTION_TYPE_VALUES.has(execution.type)) throw new Error(`${label}.type is invalid`);
  if (!isPlainObject(execution.arguments)) throw new Error(`${label}.arguments must be an object`);
  if (execution.type === "url_profile") {
    if (typeof execution.profile_id !== "string" || !URL_PROFILE_IDS.has(execution.profile_id)) {
      throw new Error(`${label}.profile_id is invalid`);
    }
  } else if (execution.profile_id !== null) {
    throw new Error(`${label}.profile_id must be null for browser_agent`);
  }
  const argumentsObject = { ...execution.arguments };
  if (Object.prototype.hasOwnProperty.call(argumentsObject, "delivery")) {
    if (execution.type !== "browser_agent") {
      throw new Error(`${label}.arguments.delivery is only valid for browser_agent`);
    }
    argumentsObject.delivery = validateDeliveryIntent(argumentsObject.delivery, `${label}.arguments.delivery`);
  }
  if (Object.prototype.hasOwnProperty.call(argumentsObject, "completion_requirement")) {
    if (execution.type !== "browser_agent") {
      throw new Error(`${label}.arguments.completion_requirement is only valid for browser_agent`);
    }
    argumentsObject.completion_requirement = validateCompletionRequirement(
      argumentsObject.completion_requirement,
      `${label}.arguments.completion_requirement`
    );
  }
  return { type: execution.type, profile_id: execution.profile_id, arguments: argumentsObject };
}

function validateDeliveryIntent(delivery, label = "delivery") {
  assertExactKeys(delivery, DELIVERY_INTENT_KEYS, label);
  if (typeof delivery.response_required !== "boolean") {
    throw new Error(`${label}.response_required must be a boolean`);
  }
  if (!DELIVERY_STYLE_VALUES.has(delivery.response_style)) {
    throw new Error(`${label}.response_style is invalid`);
  }
  return {
    response_required: delivery.response_required,
    response_style: delivery.response_style,
  };
}

function validateSubgoal(subgoal, label = "subgoal") {
  assertExactKeys(subgoal, SUBGOAL_KEYS, label);
  if (typeof subgoal.id !== "string" || !subgoal.id.trim()) {
    throw new Error(`${label}.id must be a non-empty string`);
  }
  if (typeof subgoal.objective !== "string" || !subgoal.objective.trim()) {
    throw new Error(`${label}.objective must be a non-empty string`);
  }
  if (!SUBGOAL_STATUS_VALUES.has(subgoal.status)) {
    throw new Error(`${label}.status is invalid`);
  }
  if (!Array.isArray(subgoal.depends_on) || !subgoal.depends_on.every((item) => typeof item === "string" && item.trim())) {
    throw new Error(`${label}.depends_on must be an array of IDs`);
  }
  if (subgoal.output !== null && !isPlainObject(subgoal.output)) throw new Error(`${label}.output must be object or null`);
  return {
    id: subgoal.id.trim(),
    objective: subgoal.objective.trim(),
    status: subgoal.status,
    depends_on: subgoal.depends_on.map((item) => item.trim()),
    execution: validateExecution(subgoal.execution, `${label}.execution`),
    output: subgoal.output,
  };
}

function validateDependencyGraph(subgoals, label = "subgoal_queue") {
  const byId = new Map();
  for (const subgoal of subgoals) {
    if (byId.has(subgoal.id)) throw new Error(`${label} contains duplicate subgoal ID: ${subgoal.id}`);
    byId.set(subgoal.id, subgoal);
  }
  for (const subgoal of subgoals) {
    for (const dependencyId of subgoal.depends_on) {
      if (!byId.has(dependencyId)) throw new Error(`${label} contains unknown dependency: ${dependencyId}`);
      if (dependencyId === subgoal.id) throw new Error(`${label} contains a self-dependency: ${subgoal.id}`);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error(`${label} contains a dependency cycle`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependencyId of byId.get(id).depends_on) visit(dependencyId);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of byId.keys()) visit(id);
  return subgoals;
}

function validateChangeLogEntry(entry, label = "change_log") {
  assertExactKeys(entry, ["revision", "user_text", "target_subgoal_id"], label);
  if (!isInteger(entry.revision) || entry.revision < 0) {
    throw new Error(`${label}.revision must be a non-negative integer`);
  }
  if (typeof entry.user_text !== "string") {
    throw new Error(`${label}.user_text must be a string`);
  }
  if (typeof entry.target_subgoal_id !== "string" || !entry.target_subgoal_id.trim()) {
    throw new Error(`${label}.target_subgoal_id must be a non-empty string`);
  }
  return {
    revision: entry.revision,
    user_text: entry.user_text,
    target_subgoal_id: entry.target_subgoal_id.trim(),
  };
}

function validateLastStep(lastStep) {
  assertExactKeys(lastStep, ["action", "summary", "timestamp", "result"], "last_step");
  if (lastStep.action !== null) {
    if (!isPlainObject(lastStep.action)) {
      throw new Error("last_step.action must be null or an object");
    }
    assertExactKeys(lastStep.action, ["type", "value"], "last_step.action");
    if (lastStep.action.type === "url_profile") {
      if (typeof lastStep.action.value !== "string" || !URL_PROFILE_IDS.has(lastStep.action.value)) {
        throw new Error("last_step.action.value must be an approved URL profile ID");
      }
    } else {
      validateActionPayload(lastStep.action.type, lastStep.action.value);
    }
  }
  if (typeof lastStep.summary !== "string") {
    throw new Error("last_step.summary must be a string");
  }
  if (lastStep.timestamp !== null && typeof lastStep.timestamp !== "string") {
    throw new Error("last_step.timestamp must be a string or null");
  }
  if (lastStep.result !== null && !isPlainObject(lastStep.result)) {
    throw new Error("last_step.result must be an object or null");
  }
  return {
    action: lastStep.action
      ? { type: lastStep.action.type, value: lastStep.action.value }
      : null,
    summary: lastStep.summary,
    timestamp: lastStep.timestamp,
    result: lastStep.result,
  };
}

function validateTaskState(taskState) {
  assertExactKeys(taskState, TASK_STATE_KEYS, "taskState");
  if (typeof taskState.task_id !== "string" || !taskState.task_id.trim()) {
    throw new Error("taskState.task_id must be a non-empty string");
  }
  if (typeof taskState.goal !== "string" || !taskState.goal.trim()) {
    throw new Error("taskState.goal must be a non-empty string");
  }
  if (!isInteger(taskState.state_revision) || taskState.state_revision < 0) {
    throw new Error("taskState.state_revision must be a non-negative integer");
  }
  if (typeof taskState.active_subgoal_id !== "string" || !taskState.active_subgoal_id.trim()) {
    throw new Error("taskState.active_subgoal_id must be a non-empty string");
  }
  if (!Array.isArray(taskState.change_log)) {
    throw new Error("taskState.change_log must be an array");
  }
  if (!TASK_STATUS_VALUES.has(taskState.task_status)) {
    throw new Error("taskState.task_status is invalid");
  }
  if (!Array.isArray(taskState.subgoal_queue) || !taskState.subgoal_queue.length) {
    throw new Error("taskState.subgoal_queue must be a non-empty array");
  }
  if (!Array.isArray(taskState.history) || !taskState.history.every((item) => typeof item === "string")) {
    throw new Error("taskState.history must be an array of strings");
  }
  if (taskState.error !== null && typeof taskState.error !== "string") {
    throw new Error("taskState.error must be a string or null");
  }

  const subgoalQueue = validateDependencyGraph(
    taskState.subgoal_queue.map((item, index) => validateSubgoal(item, `taskState.subgoal_queue[${index}]`)),
    "taskState.subgoal_queue"
  );
  if (!subgoalQueue.some((item) => item.id === taskState.active_subgoal_id)) {
    throw new Error("taskState.active_subgoal_id must exist in subgoal_queue");
  }

  const validated = {
    task_id: taskState.task_id.trim(),
    goal: taskState.goal,
    state_revision: taskState.state_revision,
    active_subgoal_id: taskState.active_subgoal_id.trim(),
    change_log: taskState.change_log.map((item, index) => validateChangeLogEntry(item, `taskState.change_log[${index}]`)),
    task_status: taskState.task_status,
    subgoal_queue: subgoalQueue,
    memory: validateMemory(taskState.memory),
    resolved_slots: (() => {
      if (!isPlainObject(taskState.resolved_slots)) throw new Error("taskState.resolved_slots must be an object");
      return { ...taskState.resolved_slots };
    })(),
    last_step: validateLastStep(taskState.last_step),
    history: taskState.history.slice(),
    pending_question: validatePendingQuestion(taskState.pending_question, "taskState.pending_question"),
    error: taskState.error,
  };

  return validated;
}

function validateInitialTaskState(taskState) {
  const validated = validateTaskState(taskState);
  if (validated.state_revision !== 0) {
    throw new Error("Initialized taskState.state_revision must be 0");
  }
  if (validated.task_status !== "running") {
    throw new Error('Initialized taskState.task_status must be "running"');
  }
  if (validated.memory.scratchpad !== "" || validated.memory.entities.length !== 0) {
    throw new Error("Initialized taskState.memory must be empty");
  }
  if (Object.keys(validated.resolved_slots).length !== 0 || validated.history.length !== 0 || validated.change_log.length !== 0) {
    throw new Error("Initialized taskState slots, history, and change_log must be empty");
  }
  if (validated.last_step.action !== null || validated.last_step.summary !== "" || validated.last_step.timestamp !== null || validated.last_step.result !== null) {
    throw new Error("Initialized taskState.last_step must be empty");
  }
  if (validated.error !== null || validated.subgoal_queue.some((subgoal) => subgoal.status !== "pending" || subgoal.output !== null)) {
    throw new Error("Initialized taskState subgoals must be pending with null outputs and no error");
  }

  return validated;
}

function validateOrchestratorMutation(data) {
  assertExactKeys(data, ORCHESTRATOR_MUTATION_KEYS, "orchestrator mutation");
  if (typeof data.goal !== "string" || !data.goal.trim()) {
    throw new Error("orchestrator mutation.goal must be a non-empty string");
  }
  if (typeof data.active_subgoal_id !== "string" || !data.active_subgoal_id.trim()) {
    throw new Error("orchestrator mutation.active_subgoal_id must be a non-empty string");
  }
  if (!Array.isArray(data.subgoal_queue) || !data.subgoal_queue.length) {
    throw new Error("orchestrator mutation.subgoal_queue must be a non-empty array");
  }
  const subgoalQueue = validateDependencyGraph(
    data.subgoal_queue.map((item, index) => validateSubgoal(item, `orchestrator mutation.subgoal_queue[${index}]`)),
    "orchestrator mutation.subgoal_queue"
  );
  if (!subgoalQueue.some((item) => item.id === data.active_subgoal_id)) {
    throw new Error("orchestrator mutation.active_subgoal_id must exist in subgoal_queue");
  }
  if (data.error !== null && typeof data.error !== "string") {
    throw new Error("orchestrator mutation.error must be a string or null");
  }
  return {
    goal: data.goal,
    active_subgoal_id: data.active_subgoal_id.trim(),
    subgoal_queue: subgoalQueue,
    pending_question: validatePendingQuestion(data.pending_question, "orchestrator mutation.pending_question"),
    error: data.error,
  };
}

function validateWorkerOutput(data, expectedRevision = null) {
  assertExactKeys(data, WORKER_OUTPUT_KEYS, "worker output");
  if (!isInteger(data.state_revision) || data.state_revision < 0) {
    throw new Error("worker output.state_revision must be a non-negative integer");
  }
  if (expectedRevision !== null && data.state_revision !== expectedRevision) {
    throw new Error("worker output.state_revision does not match input revision");
  }
  if (!isPlainObject(data.action)) {
    throw new Error("worker output.action must be an object");
  }
  assertExactKeys(data.action, ["type", "value"], "worker output.action");
  validateTaskStateWorkerActionPayload(data.action.type, data.action.value, "worker output.action");
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    throw new Error("worker output.summary must be a non-empty string");
  }
  if (typeof data.subgoal_done !== "boolean") {
    throw new Error("worker output.subgoal_done must be a boolean");
  }
  if (data.subgoal_output !== null && !isPlainObject(data.subgoal_output)) {
    throw new Error("worker output.subgoal_output must be an object or null");
  }
  if (data.action.type === "done" && data.subgoal_done !== true) {
    throw new Error("worker output done action requires subgoal_done=true");
  }

  const memoryPatch = validateMemoryPatch(data.memory_patch);
  const needsUser = validateWorkerNeedsUser(data.needs_user, "worker output.needs_user");
  if (needsUser) {
    if (data.action.type !== "ask_user") {
      throw new Error('worker output.needs_user requires action.type "ask_user"');
    }
    if (data.action.value !== needsUser.question) {
      throw new Error("worker output.action.value must match needs_user.question");
    }
  }

  return {
    state_revision: data.state_revision,
    action: { type: data.action.type, value: data.action.value },
    summary: data.summary.trim(),
    memory_patch: memoryPatch,
    subgoal_output: data.subgoal_output,
    subgoal_done: data.subgoal_done,
    needs_user: needsUser,
  };
}

function readDiagnosticHeader(response, name) {
  try {
    const value = response?.headers?.get?.(name);
    return typeof value === "string" && value ? value : null;
  } catch (_) {
    return null;
  }
}

function collectBackendHttpDiagnostics(response, url, clientRequestId) {
  return {
    endpoint: String(url || "").replace(API_BASE, ""),
    http_status: Number.isInteger(response?.status) ? response.status : null,
    client_request_id: clientRequestId || null,
    echoed_client_request_id: readDiagnosticHeader(response, "X-Cora-Client-Request-Id"),
    server_request_id: readDiagnosticHeader(response, "X-Cora-Request-Id"),
    server_instance_id: readDiagnosticHeader(response, "X-Cora-Server-Instance"),
    server_pid: readDiagnosticHeader(response, "X-Cora-Server-Pid"),
    server_process_started_at: readDiagnosticHeader(response, "X-Cora-Process-Started"),
    key_fingerprint: readDiagnosticHeader(response, "X-Cora-Key-Fingerprint"),
    key_state: readDiagnosticHeader(response, "X-Cora-Key-State"),
  };
}

function rememberBackendHttpDiagnostics(diagnostics) {
  const entries = Array.isArray(self.__CORA_HTTP_DIAGNOSTICS) ? self.__CORA_HTTP_DIAGNOSTICS : [];
  entries.push({ ...diagnostics, timestamp: new Date().toISOString() });
  if (entries.length > 100) entries.splice(0, entries.length - 100);
  self.__CORA_HTTP_DIAGNOSTICS = entries;
  self.__CORA_LAST_HTTP_DIAGNOSTIC = entries[entries.length - 1];
  console.debug(`[debug] backend.http.response\n${JSON.stringify(self.__CORA_LAST_HTTP_DIAGNOSTIC, null, 2)}`);
}

async function postJson(url, body) {
  let response;
  const clientRequestId = typeof body?.workerInput?.dispatch_id === "string"
    ? body.workerInput.dispatch_id
    : typeof body?.operation === "string"
      ? `orchestrator:${body.operation}:${Date.now()}`
      : `request:${Date.now()}`;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cora-Client-Request-Id": clientRequestId,
      },
      body: JSON.stringify(body)
    });
  } catch (err) {
    const error = new Error(`LLM request failed: ${err && err.message ? err.message : err}`);
    error.httpDiagnostics = {
      endpoint: String(url || "").replace(API_BASE, ""),
      client_request_id: clientRequestId,
      transport_error: true,
    };
    console.error(`[debug] backend.http.transport_error\n${JSON.stringify(error.httpDiagnostics, null, 2)}`);
    throw error;
  }

  const httpDiagnostics = collectBackendHttpDiagnostics(response, url, clientRequestId);
  rememberBackendHttpDiagnostics(httpDiagnostics);

  if (!response.ok) {
    let detail = "";
    let errorMetadata = null;
    try {
      const data = await response.json();
      if (typeof data?.detail === "string") {
        detail = data.detail;
      } else if (data?.detail && typeof data.detail === "object") {
        errorMetadata = data.detail;
        const message = typeof data.detail.message === "string" ? data.detail.message : "";
        const operation = typeof data.detail.operation === "string" ? data.detail.operation : "";
        const model = typeof data.detail.model === "string" ? data.detail.model : "";
        const errorType = typeof data.detail.error_type === "string" ? data.detail.error_type : "";
        const parts = [operation, model, errorType, message].filter(Boolean);
        detail = parts.join(" | ");
      } else if (data && typeof data === "object") {
        detail = JSON.stringify(data);
      }
    } catch (_) {
      try {
        detail = (await response.text()).trim();
      } catch (_) {
        detail = "";
      }
    }
    const error = new Error(detail ? `LLM HTTP error: ${response.status} - ${detail}` : `LLM HTTP error: ${response.status}`);
    error.httpStatus = response.status;
    error.code = typeof errorMetadata?.code === "string" ? errorMetadata.code : "llm_http_error";
    error.operation = typeof errorMetadata?.operation === "string" ? errorMetadata.operation : "";
    error.model = typeof errorMetadata?.model === "string" ? errorMetadata.model : "";
    error.retryable = errorMetadata?.retryable === true;
    error.recovery = typeof errorMetadata?.recovery === "string" ? errorMetadata.recovery : "";
    error.backendDiagnostics = errorMetadata?.diagnostics && typeof errorMetadata.diagnostics === "object"
      ? errorMetadata.diagnostics
      : null;
    error.httpDiagnostics = httpDiagnostics;
    throw error;
  }

  try {
    return await response.json();
  } catch (err) {
    throw new Error("Failed to parse LLM JSON response");
  }
}

self.validateTaskState = validateTaskState;
self.validateInitialTaskState = validateInitialTaskState;
self.validateOrchestratorMutation = validateOrchestratorMutation;
self.validateWorkerOutput = validateWorkerOutput;
self.validateMemoryPatch = validateMemoryPatch;
self.validateWorkerNeedsUser = validateWorkerNeedsUser;
self.validatePendingQuestion = validatePendingQuestion;
self.validateDependencyGraph = validateDependencyGraph;
self.validateDeliveryIntent = validateDeliveryIntent;
self.validateCompletionRequirement = validateCompletionRequirement;
self.CORA_CONTROLLER_PROVENANCE_KEY = CONTROLLER_PROVENANCE_KEY;
self.CORA_ENTITY_TYPE_VALUES = Object.freeze([...ENTITY_TYPE_VALUES]);

self.requestAgentStep = async function requestAgentStep({
  goalText,
  screenshotDataUrl,
  url,
  title,
  actionHistory,
  elements,
  userReply,
  pageContext,
  lastSummary,
  lastAction,
  lastStepNote,
  lastError,
  userProfile
}) {
  const payload = {
    controllerPrompt: self.CONTROLLER_PROMPT,
    goalText: goalText || "",
    screenshotDataUrl: screenshotDataUrl || "",
    meta: {
      url: url || "",
      title: title || "",
      actionHistory: Array.isArray(actionHistory) ? actionHistory : [],
      elements: Array.isArray(elements) ? elements : [],
      userReply: userReply || "",
      pageContext: pageContext || "",
      lastSummary: lastSummary || "",
      lastAction: lastAction || null,
      lastStepNote: lastStepNote || "",
      lastError: lastError || "",
      userProfile: userProfile || null
    }
  };

  const data = await postJson(AGENT_STEP_ENDPOINT, payload);
  if (!data || typeof data.action !== "string") {
    throw new Error("LLM response missing required action");
  }
  validateActionPayload(data.action, data.value);
  return {
    action: data.action,
    value: data.value,
    step_note: typeof data.step_note === "string" ? data.step_note : ""
  };
};

self.requestStatus = async function requestStatus(payload) {
  const data = await postJson(STATUS_ENDPOINT, payload);
  if (!data || typeof data.status !== "string") {
    throw new Error("Status response missing status");
  }
  const status = data.status;
  if (status !== "done" && status !== "not_done") {
    throw new Error("Status response has invalid status");
  }
  return {
    status,
    missing: typeof data.missing === "string" ? data.missing : ""
  };
};

self.requestOrchestrator = async function requestOrchestrator(payload) {
  const data = await postJson(ORCHESTRATOR_ENDPOINT, payload);
  if (payload?.operation === "initialize") {
    return validateInitialTaskState(data);
  }
  if (payload?.operation === "mutate") {
    return validateOrchestratorMutation(data);
  }
  throw new Error("Invalid orchestrator operation");
};

self.requestWorkerStep = async function requestWorkerStep(payload) {
  const data = await postJson(WORKER_ENDPOINT, payload);
  // The server tags the result with the revision that was dispatched. Comparing that tag with
  // current controller state happens after the request returns so interruptions are harmlessly
  // discarded rather than misclassified as malformed model output.
  return validateWorkerOutput(data, null);
};

// Legacy export name preserved for existing callers.
self.getNextAction = self.requestAgentStep;
