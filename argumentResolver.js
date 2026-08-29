(function initCoraArgumentResolver(global) {
  "use strict";

  const VALUE_TYPES = new Set(["string", "email", "phone", "number", "date", "datetime", "timezone", "location"]);
  const MEMORY_SCOPES = new Set(["user", "task", "none"]);

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function createQuestionId() {
    if (global.crypto?.randomUUID) return `q_${global.crypto.randomUUID().replaceAll("-", "")}`;
    return `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function findTaskEntityByMemoryKey(taskState, memoryKey) {
    return taskState?.memory?.entities?.find((entity) => entity?.data?.memory_key === memoryKey) || null;
  }

  function resolvePath(value, parts) {
    return parts.reduce((current, field) => current?.[field], value);
  }

  function resolveTaskReference(taskState, reference) {
    const parts = reference.split(".");
    if (parts[0] !== "task" || parts.length < 2) return undefined;
    const slotKey = parts.slice(1).join(".");
    if (Object.prototype.hasOwnProperty.call(taskState?.resolved_slots || {}, slotKey)) {
      return taskState.resolved_slots[slotKey];
    }
    const entity = findTaskEntityByMemoryKey(taskState, parts[1]);
    if (!entity) return undefined;
    return parts.length === 2 ? entity.data : resolvePath(entity.data, parts.slice(2));
  }

  function validateOnMissing(onMissing) {
    if (!isPlainObject(onMissing)) throw new Error("on_missing must be an object");
    const keys = Object.keys(onMissing).sort();
    const expected = ["memory_scope", "question", "value_type"].sort();
    if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
      throw new Error("on_missing has unexpected keys");
    }
    if (typeof onMissing.question !== "string" || !onMissing.question.trim()) throw new Error("on_missing.question must be non-empty");
    if (!VALUE_TYPES.has(onMissing.value_type)) throw new Error("on_missing.value_type is invalid");
    if (!MEMORY_SCOPES.has(onMissing.memory_scope)) throw new Error("on_missing.memory_scope is invalid");
    return {
      question: onMissing.question.trim(),
      value_type: onMissing.value_type,
      memory_scope: onMissing.memory_scope,
    };
  }

  async function resolveReference({ taskState, marker }) {
    const reference = marker.$ref;
    if (typeof reference !== "string" || !reference.trim()) return { status: "failed", error: "$ref must be a non-empty string" };
    if (reference.startsWith("task.")) {
      const value = resolveTaskReference(taskState, reference);
      return value === undefined
        ? { status: "failed", error: `Unresolved task reference: ${reference}` }
        : { status: "resolved", value };
    }
    if (!reference.startsWith("user.")) return { status: "failed", error: `Unsupported reference namespace: ${reference}` };
    const key = reference.slice(5);
    if (Object.prototype.hasOwnProperty.call(taskState?.resolved_slots || {}, key)) {
      return { status: "resolved", value: taskState.resolved_slots[key] };
    }
    const memoryApi = global.CoraPersonalizationMemory;
    if (!memoryApi) return { status: "failed", error: "Personalization memory is unavailable" };
    const remembered = await memoryApi.getPersonalizationValue(key);
    if (remembered !== undefined) return { status: "resolved", value: remembered };
    if (!marker.on_missing) return { status: "failed", error: `Unresolved user reference: ${reference}` };
    let missing;
    try {
      missing = validateOnMissing(marker.on_missing);
    } catch (error) {
      return { status: "failed", error: error?.message || "Invalid on_missing" };
    }
    return {
      status: "needs_user",
      question: {
        question_id: createQuestionId(),
        question: missing.question,
        slot: key,
        choices: [],
        value_type: missing.value_type,
        memory_scope: missing.memory_scope,
        requested_by_subgoal_id: taskState?.active_subgoal_id || "",
      },
    };
  }

  async function resolveTemplate({ taskState, template }) {
    if (typeof template !== "string") return { status: "failed", error: "$template must be a string" };
    const pattern = /\{\{\s*([^{}]+?)\s*\}\}/g;
    let cursor = 0;
    let output = "";
    let match;
    while ((match = pattern.exec(template)) !== null) {
      output += template.slice(cursor, match.index);
      const reference = match[1].trim();
      const resolution = await resolveReference({ taskState, marker: { $ref: reference } });
      if (resolution.status !== "resolved") return resolution;
      if (resolution.value !== null && typeof resolution.value === "object") {
        return { status: "failed", error: `Template reference must resolve to a primitive: ${reference}` };
      }
      output += String(resolution.value ?? "");
      cursor = pattern.lastIndex;
    }
    output += template.slice(cursor);
    if (/\{\{|\}\}/.test(output)) return { status: "failed", error: "Malformed or unresolved template placeholder" };
    return { status: "resolved", value: output };
  }

  async function resolveValue({ taskState, value, depth = 0 }) {
    if (depth > 20) return { status: "failed", error: "Arguments are too deeply nested" };
    if (value === null || typeof value !== "object") return { status: "resolved", value };
    if (Array.isArray(value)) {
      const result = [];
      for (const item of value) {
        const resolution = await resolveValue({ taskState, value: item, depth: depth + 1 });
        if (resolution.status !== "resolved") return resolution;
        result.push(resolution.value);
      }
      return { status: "resolved", value: result };
    }
    if (!isPlainObject(value)) return { status: "failed", error: "Argument value must be JSON-compatible" };
    const hasRef = Object.prototype.hasOwnProperty.call(value, "$ref");
    const hasTemplate = Object.prototype.hasOwnProperty.call(value, "$template");
    if (hasRef || hasTemplate) {
      if (hasRef && hasTemplate) return { status: "failed", error: "Argument marker cannot contain both $ref and $template" };
      const allowedKeys = hasRef ? new Set(["$ref", "on_missing"]) : new Set(["$template"]);
      if (Object.keys(value).some((key) => !allowedKeys.has(key))) return { status: "failed", error: "Argument marker has unexpected keys" };
      return hasRef
        ? resolveReference({ taskState, marker: value })
        : resolveTemplate({ taskState, template: value.$template });
    }
    const result = {};
    for (const [key, nested] of Object.entries(value)) {
      const resolution = await resolveValue({ taskState, value: nested, depth: depth + 1 });
      if (resolution.status !== "resolved") return resolution;
      result[key] = resolution.value;
    }
    return { status: "resolved", value: result };
  }

  async function resolveExecutionArguments({ taskState, argumentsObject }) {
    if (!isPlainObject(argumentsObject)) return { status: "failed", error: "Execution arguments must be an object" };
    const resolution = await resolveValue({ taskState, value: argumentsObject });
    if (resolution.status !== "resolved") return resolution;
    return { status: "resolved", arguments: resolution.value };
  }

  const api = Object.freeze({
    VALUE_TYPES,
    MEMORY_SCOPES,
    createQuestionId,
    findTaskEntityByMemoryKey,
    resolveTaskReference,
    resolveExecutionArguments,
  });

  global.CoraArgumentResolver = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);
