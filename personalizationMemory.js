(function initCoraPersonalizationMemory(global) {
  "use strict";

  const PERSONALIZATION_STORAGE_KEY = "cora_personalization_v1";
  const MEMORY_TYPES = new Set(["profile", "relationship", "preference", "default", "correction"]);
  const SECRET_KEY_PATTERN = /(?:password|passcode|token|secret|api[_-]?key|auth|cookie|session|payment|credit|debit|card|cvv|cvc|pin|security[_-]?code|ssn)/i;
  const MAX_RELEVANT_RECORDS = 20;
  let storageOverride = null;

  function storageArea() {
    const area = storageOverride || global.chrome?.storage?.local;
    if (!area) throw new Error("chrome.storage.local is unavailable");
    return area;
  }

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function emptyMemory() {
    return { version: 1, records: {} };
  }

  function normalizeKey(key) {
    if (typeof key !== "string" || !key.trim()) throw new Error("Memory key must be a non-empty string");
    const normalized = key.trim().toLowerCase();
    if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/.test(normalized)) throw new Error("Memory key format is invalid");
    if (SECRET_KEY_PATTERN.test(normalized)) throw new Error("Sensitive or secret information cannot be stored");
    return normalized;
  }

  function normalizeAliases(aliases) {
    if (aliases === undefined || aliases === null) return [];
    if (!Array.isArray(aliases)) throw new Error("aliases must be an array");
    return [...new Set(aliases.map((alias) => {
      if (typeof alias !== "string" || !alias.trim()) throw new Error("aliases must contain non-empty strings");
      return alias.trim().toLowerCase();
    }))].slice(0, 20);
  }

  function validateEmail(value) {
    if (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) throw new Error("Invalid email address");
    return value.trim();
  }

  function validatePhone(value) {
    if (typeof value !== "string" || !/^\+?[0-9().\-\s]{7,25}$/.test(value.trim())) throw new Error("Invalid phone number");
    return value.trim();
  }

  function isRealIsoDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }

  function validateTimezone(value) {
    if (typeof value !== "string" || !value.trim()) throw new Error("Invalid timezone");
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).format(new Date());
    } catch (_) {
      throw new Error("Invalid timezone");
    }
    return value.trim();
  }

  function validateJsonValue(value, depth = 0) {
    if (depth > 8) throw new Error("Memory value is too deeply nested");
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("Memory number must be finite");
      return;
    }
    if (Array.isArray(value)) {
      if (value.length > 100) throw new Error("Memory array is too large");
      value.forEach((item) => validateJsonValue(item, depth + 1));
      return;
    }
    if (isPlainObject(value)) {
      if (Object.keys(value).length > 100) throw new Error("Memory object is too large");
      Object.values(value).forEach((item) => validateJsonValue(item, depth + 1));
      return;
    }
    throw new Error("Memory value must be JSON-compatible");
  }

  function validatePersonalizationValue(key, value) {
    const normalizedKey = normalizeKey(key);
    validateJsonValue(value);
    if (/\.email$/.test(normalizedKey)) return validateEmail(value);
    if (/\.phone$/.test(normalizedKey)) return validatePhone(value);
    if (/\.timezone$/.test(normalizedKey)) return validateTimezone(value);
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) throw new Error("Memory string cannot be empty");
      if (trimmed.length > 8000) throw new Error("Memory string is too long");
      return trimmed;
    }
    return value;
  }

  function sanitizeRecord(record, key) {
    if (!isPlainObject(record)) return null;
    try {
      const normalizedKey = normalizeKey(record.key || key);
      const memoryType = MEMORY_TYPES.has(record.memory_type) ? record.memory_type : null;
      if (!memoryType) return null;
      const value = validatePersonalizationValue(normalizedKey, record.value);
      return {
        key: normalizedKey,
        memory_type: memoryType,
        value,
        aliases: normalizeAliases(record.aliases),
        source: typeof record.source === "string" ? record.source : "unknown",
        confidence: 1,
        created_at: typeof record.created_at === "string" ? record.created_at : new Date().toISOString(),
        updated_at: typeof record.updated_at === "string" ? record.updated_at : new Date().toISOString(),
        last_used_at: typeof record.last_used_at === "string" ? record.last_used_at : null,
      };
    } catch (_) {
      return null;
    }
  }

  async function loadPersonalizationMemory() {
    const stored = await storageArea().get(PERSONALIZATION_STORAGE_KEY);
    const raw = stored?.[PERSONALIZATION_STORAGE_KEY];
    if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.records)) return emptyMemory();
    const memory = emptyMemory();
    for (const [key, record] of Object.entries(raw.records)) {
      const sanitized = sanitizeRecord(record, key);
      if (sanitized) memory.records[sanitized.key] = sanitized;
    }
    return memory;
  }

  async function savePersonalizationMemory(memory) {
    if (!isPlainObject(memory) || memory.version !== 1 || !isPlainObject(memory.records)) throw new Error("Invalid personalization memory");
    await storageArea().set({ [PERSONALIZATION_STORAGE_KEY]: memory });
  }

  function aliasCandidate(record, requestedKey) {
    if (record.aliases.includes(requestedKey)) return true;
    const requestedParts = requestedKey.split(".");
    const recordParts = record.key.split(".");
    if (requestedParts.length < 3 || recordParts.length !== requestedParts.length) return false;
    if (requestedParts[0] !== recordParts[0] || requestedParts.at(-1) !== recordParts.at(-1)) return false;
    const relationship = requestedParts.slice(1, -1).join(" ");
    return record.aliases.includes(relationship) || record.aliases.includes(requestedParts.at(-2));
  }

  async function findPersonalizationRecord(key, { touch = true } = {}) {
    if (typeof key !== "string" || !key.trim()) throw new Error("Memory key or alias must be non-empty");
    const lookup = key.trim().toLowerCase();
    let normalizedKey = null;
    try { normalizedKey = normalizeKey(lookup); } catch (_) {}
    const memory = await loadPersonalizationMemory();
    let record = normalizedKey ? memory.records[normalizedKey] : undefined;
    if (!record) record = Object.values(memory.records).find((candidate) => aliasCandidate(candidate, lookup));
    if (!record) return undefined;
    if (touch) {
      record.last_used_at = new Date().toISOString();
      await savePersonalizationMemory(memory);
    }
    return { ...record, aliases: [...record.aliases] };
  }

  async function getPersonalizationValue(key) {
    return (await findPersonalizationRecord(key))?.value;
  }

  async function upsertPersonalizationMemory({ key, memoryType, value, aliases, source = "explicit_user" }) {
    const normalizedKey = normalizeKey(key);
    if (!MEMORY_TYPES.has(memoryType)) throw new Error("Invalid memory type");
    const normalizedValue = validatePersonalizationValue(normalizedKey, value);
    const memory = await loadPersonalizationMemory();
    const existing = memory.records[normalizedKey];
    const now = new Date().toISOString();
    memory.records[normalizedKey] = {
      key: normalizedKey,
      memory_type: memoryType,
      value: normalizedValue,
      aliases: aliases === undefined ? [...(existing?.aliases || [])] : normalizeAliases(aliases),
      source: typeof source === "string" && source ? source : "explicit_user",
      confidence: 1,
      created_at: existing?.created_at || now,
      updated_at: now,
      last_used_at: existing?.last_used_at || null,
    };
    await savePersonalizationMemory(memory);
    return { ...memory.records[normalizedKey], aliases: [...memory.records[normalizedKey].aliases] };
  }

  async function removePersonalizationMemory(key) {
    const normalizedKey = normalizeKey(key);
    const memory = await loadPersonalizationMemory();
    const deleted = Object.prototype.hasOwnProperty.call(memory.records, normalizedKey);
    if (deleted) {
      delete memory.records[normalizedKey];
      await savePersonalizationMemory(memory);
    }
    return deleted;
  }

  function inferMemoryType(key) {
    const normalized = normalizeKey(key);
    if (normalized.startsWith("contacts.")) return "relationship";
    if (normalized.startsWith("preferences.")) return "preference";
    if (normalized.includes(".default_") || normalized.startsWith("defaults.")) return "default";
    return "profile";
  }

  function collectReferenceKeys(value, out = new Set(), depth = 0) {
    if (depth > 10 || value === null || value === undefined) return out;
    if (Array.isArray(value)) {
      value.forEach((item) => collectReferenceKeys(item, out, depth + 1));
      return out;
    }
    if (!isPlainObject(value)) return out;
    if (typeof value.$ref === "string" && value.$ref.startsWith("user.")) out.add(value.$ref.slice(5));
    Object.values(value).forEach((item) => collectReferenceKeys(item, out, depth + 1));
    return out;
  }

  async function getRelevantPersonalizationContext(text = "", referencedObject = null) {
    const memory = await loadPersonalizationMemory();
    const normalizedText = String(text || "").toLowerCase();
    const explicitKeys = collectReferenceKeys(referencedObject);
    const domainKeys = new Set();
    if (/\b(email|mail|message|recipient)\b/.test(normalizedText)) {
      domainKeys.add("preferences.email.length");
      domainKeys.add("preferences.email.tone");
      domainKeys.add("profile.email");
    }
    if (/\b(flight|travel|airport)\b/.test(normalizedText)) {
      domainKeys.add("preferences.travel.default_departure_airport");
      domainKeys.add("profile.timezone");
    }
    if (/\b(map|direction|drive|walking|transit)\b/.test(normalizedText)) domainKeys.add("preferences.maps.default_travel_mode");
    if (/\b(calendar|event|meeting|date|time|schedule)\b/.test(normalizedText)) domainKeys.add("profile.timezone");

    const selected = [];
    for (const record of Object.values(memory.records)) {
      const keyTokens = record.key.split(/[._-]/).filter((token) => token.length > 2);
      const lexical = keyTokens.some((token) => normalizedText.includes(token)) || record.aliases.some((alias) => normalizedText.includes(alias));
      if (lexical || explicitKeys.has(record.key) || domainKeys.has(record.key)) selected.push(record);
    }
    selected.sort((a, b) => Number(explicitKeys.has(b.key)) - Number(explicitKeys.has(a.key)) || a.key.localeCompare(b.key));
    const context = {};
    for (const record of selected.slice(0, MAX_RELEVANT_RECORDS)) context[record.key] = record.value;
    return context;
  }

  function validateQuestionAnswer({ valueType, rawValue, choices = [] }) {
    const type = valueType || "string";
    const raw = typeof rawValue === "string" ? rawValue.trim() : rawValue;
    if (Array.isArray(choices) && choices.length) {
      const match = choices.find((choice) => String(choice).toLowerCase() === String(raw).toLowerCase());
      if (match === undefined) throw new Error("Answer must match one of the available choices");
      return match;
    }
    if (type === "number") {
      const number = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(number)) throw new Error("Invalid number");
      return number;
    }
    if (typeof raw !== "string" || !raw) throw new Error("Answer must be non-empty");
    if (type === "email") return validateEmail(raw);
    if (type === "phone") return validatePhone(raw);
    if (type === "date") {
      if (!isRealIsoDate(raw)) throw new Error("Date must use YYYY-MM-DD");
      return raw;
    }
    if (type === "datetime") {
      const match = raw.match(/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i);
      if (!match || !isRealIsoDate(match[1]) || Number.isNaN(new Date(raw).getTime())) {
        throw new Error("Datetime must be ISO 8601 with a timezone offset");
      }
      return raw;
    }
    if (type === "timezone") return validateTimezone(raw);
    if (!new Set(["string", "location"]).has(type)) throw new Error("Unsupported answer value type");
    return raw;
  }

  function configureStorage(area) {
    storageOverride = area || null;
  }

  const api = Object.freeze({
    PERSONALIZATION_STORAGE_KEY,
    MEMORY_TYPES,
    loadPersonalizationMemory,
    savePersonalizationMemory,
    findPersonalizationRecord,
    getPersonalizationValue,
    upsertPersonalizationMemory,
    removePersonalizationMemory,
    getRelevantPersonalizationContext,
    validatePersonalizationValue,
    validateQuestionAnswer,
    inferMemoryType,
    normalizeKey,
    configureStorage,
  });

  global.CoraPersonalizationMemory = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);
