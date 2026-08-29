(function initCoraRealtimeBridge(global) {
  "use strict";

  const REALTIME_WS_URL = "ws://localhost:8000/ws/realtime";
  const PORT_NAME = "cora-realtime";
  const MAX_QUEUED_MESSAGES = 50;
  const MAX_BUFFERED_AUDIO_MS = 8000;
  const MAX_BUFFERED_TRANSCRIPT_EVENTS = 256;
  const RECONNECT_DELAYS = [250, 750, 1500, 3000, 5000];

  let socket = null;
  let connecting = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let keepaliveTimer = null;
  let toolHandler = null;
  let lifecycleHandler = null;
  let toolHandlerActive = false;
  let activeTabId = null;
  const portsByTab = new Map();
  const audioStateByTab = new Map();
  const queue = [];
  const deferredTaskEvents = [];
  let assistantSpeechBuffer = "";

  function normalizeSpeechText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function redactSpeechForDebug(value) {
    let text = normalizeSpeechText(value);
    text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]");
    text = text.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]");
    text = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*\b/gi, "Bearer [redacted-secret]");
    text = text.replace(/https?:\/\/[^\s<>"']+/gi, (rawUrl) => {
      const trailing = rawUrl.match(/[.,!?;:]+$/)?.[0] || "";
      const candidate = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
      try {
        const url = new URL(candidate);
        if (url.search) {
          for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, "[redacted]");
        }
        return `${url.toString()}${trailing}`;
      } catch (_) {
        return rawUrl;
      }
    });
    return text;
  }

  function appendAssistantSpeech(value) {
    const delta = String(value || "");
    if (!delta) return;
    assistantSpeechBuffer += delta;
  }

  function setFinalAssistantSpeech(value) {
    const finalText = String(value || "");
    if (!finalText) return;
    const current = normalizeSpeechText(assistantSpeechBuffer);
    const normalizedFinal = normalizeSpeechText(finalText);
    if (!current || normalizedFinal.length >= current.length) {
      assistantSpeechBuffer = finalText;
    } else if (!current.includes(normalizedFinal)) {
      assistantSpeechBuffer += finalText;
    }
  }

  function logAssistantSpeech(status = "completed") {
    const text = redactSpeechForDebug(assistantSpeechBuffer);
    assistantSpeechBuffer = "";
    if (!text) return;
    console.log(`[realtime][assistant.speech] ${JSON.stringify({ status, text })}`);
  }

  function socketOpen() {
    return socket?.readyState === WebSocket.OPEN;
  }

  function postToTab(tabId, message) {
    const ports = portsByTab.get(tabId);
    if (!ports) return;
    for (const port of ports) {
      try { port.postMessage(message); } catch (_) {}
    }
  }

  function postToActive(message) {
    if (typeof activeTabId === "number") postToTab(activeTabId, message);
  }

  function notifyLifecycle(message, tabId = activeTabId) {
    if (!lifecycleHandler) return;
    try {
      lifecycleHandler(message, { tabId });
    } catch (_) {}
  }

  function audioStateForTab(tabId) {
    if (!audioStateByTab.has(tabId)) {
      audioStateByTab.set(tabId, {
        currentResponseId: null,
        responses: new Map(),
        lastPlayback: null,
      });
    }
    return audioStateByTab.get(tabId);
  }

  function approximatePcmDurationMs(base64Data) {
    const value = String(base64Data || "");
    if (!value) return 0;
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    const bytes = Math.max(0, Math.floor(value.length * 3 / 4) - padding);
    return Math.max(0, Math.round(bytes / 2 / 24000 * 1000));
  }

  function clearBufferedAudio(tabId, responseId = null, { notifyContent = false } = {}) {
    if (typeof tabId !== "number") return;
    const state = audioStateByTab.get(tabId);
    if (!state) return;
    if (responseId) state.responses.delete(responseId);
    else state.responses.clear();
    if (!responseId || state.currentResponseId === responseId) state.currentResponseId = null;
    if (!responseId || state.lastPlayback?.response_id === responseId) state.lastPlayback = null;
    if (notifyContent) {
      postToTab(tabId, { type: "realtime_output_clear", response_id: responseId });
    }
  }

  function ensureAudioResponse(state, parsed) {
    const responseId = String(parsed.response_id || state.currentResponseId || "unscoped-response");
    state.currentResponseId = responseId;
    if (!state.responses.has(responseId)) {
      state.responses.set(responseId, {
        responseId,
        itemId: parsed.item_id || null,
        contentIndex: Number.isInteger(parsed.content_index) ? parsed.content_index : 0,
        nextSequence: 1,
        audioEndMs: 0,
        bufferedMs: 0,
        chunks: [],
        transcriptEvents: [],
        done: false,
      });
    }
    const response = state.responses.get(responseId);
    if (parsed.item_id) response.itemId = parsed.item_id;
    if (Number.isInteger(parsed.content_index)) response.contentIndex = parsed.content_index;
    return response;
  }

  function handleOutputAudioDelta(parsed) {
    if (typeof activeTabId !== "number") return;
    const state = audioStateForTab(activeTabId);
    const response = ensureAudioResponse(state, parsed);
    const durationMs = approximatePcmDurationMs(parsed.data);
    response.audioEndMs += durationMs;
    const chunk = {
      ...parsed,
      response_id: response.responseId,
      item_id: response.itemId,
      content_index: response.contentIndex,
      sequence: response.nextSequence,
      duration_ms: durationMs,
      audio_end_ms: response.audioEndMs,
    };
    response.nextSequence += 1;
    response.chunks.push(chunk);
    response.bufferedMs += durationMs;
    while (response.bufferedMs > MAX_BUFFERED_AUDIO_MS && response.chunks.length > 1) {
      const removed = response.chunks.shift();
      response.bufferedMs = Math.max(0, response.bufferedMs - (removed.duration_ms || 0));
    }
    postToTab(activeTabId, chunk);
  }

  function handleOutputTextEvent(parsed) {
    if (typeof activeTabId !== "number") return;
    const state = audioStateForTab(activeTabId);
    const response = ensureAudioResponse(state, parsed);
    response.transcriptEvents.push({ ...parsed, response_id: response.responseId });
    if (response.transcriptEvents.length > MAX_BUFFERED_TRANSCRIPT_EVENTS) {
      response.transcriptEvents.splice(0, response.transcriptEvents.length - MAX_BUFFERED_TRANSCRIPT_EVENTS);
    }
  }

  function acknowledgeAudio(tabId, message) {
    if (typeof tabId !== "number") return false;
    const state = audioStateByTab.get(tabId);
    const responseId = String(message.response_id || "");
    const throughSequence = Number(message.through_sequence);
    if (!state || !responseId || !Number.isInteger(throughSequence)) return false;
    const response = state.responses.get(responseId);
    if (!response) return false;
    let removedMs = 0;
    response.chunks = response.chunks.filter((chunk) => {
      if (chunk.sequence <= throughSequence) {
        removedMs += chunk.duration_ms || 0;
        return false;
      }
      return true;
    });
    response.bufferedMs = Math.max(0, response.bufferedMs - removedMs);
    state.lastPlayback = {
      response_id: responseId,
      item_id: message.item_id || response.itemId,
      content_index: Number.isInteger(message.content_index) ? message.content_index : response.contentIndex,
      through_sequence: throughSequence,
      audio_end_ms: Number.isFinite(Number(message.audio_end_ms))
        ? Math.max(0, Math.round(Number(message.audio_end_ms)))
        : 0,
    };
    if (response.done && response.chunks.length === 0) state.responses.delete(responseId);
    return true;
  }

  function replayBufferedAudio(tabId, port) {
    const state = audioStateByTab.get(tabId);
    if (!state || !port) return;
    for (const response of state.responses.values()) {
      for (const event of response.transcriptEvents) {
        try { port.postMessage({ ...event, replayed: true }); } catch (_) { return; }
      }
      for (const chunk of response.chunks) {
        try { port.postMessage({ ...chunk, replayed: true }); } catch (_) { return; }
      }
    }
  }

  function interruptOutput(tabId = activeTabId, playbackOverride = null) {
    if (typeof tabId !== "number") return false;
    const state = audioStateByTab.get(tabId);
    const playback = playbackOverride || state?.lastPlayback || null;
    const responseId = playback?.response_id || state?.currentResponseId || null;
    postToTab(tabId, { type: "realtime_output_clear", response_id: responseId });
    clearBufferedAudio(tabId);
    const payload = { type: "response_cancel" };
    if (responseId) payload.response_id = responseId;
    if (playback?.item_id) {
      payload.item_id = playback.item_id;
      payload.content_index = playback.content_index || 0;
      payload.audio_end_ms = playback.audio_end_ms || 0;
    }
    rawSend(payload, { queueIfClosed: false });
    return true;
  }

  function enqueue(message) {
    if (message.type === "audio") return;
    queue.push(message);
    if (queue.length > MAX_QUEUED_MESSAGES) queue.splice(0, queue.length - MAX_QUEUED_MESSAGES);
  }

  function rawSend(message, { queueIfClosed = true } = {}) {
    if (!socketOpen()) {
      if (queueIfClosed) enqueue(message);
      return false;
    }
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch (_) {
      if (queueIfClosed) enqueue(message);
      return false;
    }
  }

  function flushQueue() {
    while (socketOpen() && queue.length) {
      const message = queue.shift();
      if (!rawSend(message, { queueIfClosed: false })) {
        queue.unshift(message);
        break;
      }
    }
  }

  function stopKeepalive() {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }

  function startKeepalive() {
    stopKeepalive();
    keepaliveTimer = setInterval(() => rawSend({ type: "ping", at: Date.now() }, { queueIfClosed: false }), 15000);
  }

  function scheduleReconnect() {
    if (reconnectTimer || portsByTab.size === 0 && queue.length === 0) return;
    const delay = RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureConnected(activeTabId).catch(() => scheduleReconnect());
    }, delay);
  }

  async function handleServerMessage(message) {
    let parsed;
    try { parsed = JSON.parse(message.data); } catch (_) { return; }
    if (parsed.type === "tool_call") {
      let result;
      toolHandlerActive = true;
      try {
        if (!toolHandler) throw new Error("Realtime tool handler is unavailable");
        const args = typeof parsed.arguments === "string" ? JSON.parse(parsed.arguments) : parsed.arguments;
        result = await toolHandler(parsed.name, args || {}, { tabId: activeTabId, callId: parsed.call_id });
      } catch (error) {
        result = { ok: false, error: error?.message || "tool_execution_failed" };
      }
      while (deferredTaskEvents.length) {
        rawSend({ ...deferredTaskEvents.shift(), suppress_response: true });
      }
      rawSend({ type: "tool_result", call_id: parsed.call_id, output: result });
      toolHandlerActive = false;
      return;
    }
    if (parsed.type === "response_created") {
      const tabId = activeTabId;
      if (typeof tabId === "number") {
        const state = audioStateForTab(tabId);
        if (parsed.response_id && parsed.response_id !== state.currentResponseId) state.lastPlayback = null;
        state.currentResponseId = parsed.response_id || state.currentResponseId;
        if (parsed.metadata?.cora_response_kind === "terminal") {
          clearBufferedAudio(tabId, null, { notifyContent: true });
          state.currentResponseId = parsed.response_id || null;
        }
      }
      notifyLifecycle(parsed, tabId);
    } else if (parsed.type === "output_audio_delta") {
      handleOutputAudioDelta(parsed);
      return;
    } else if (parsed.type === "output_audio_done") {
      const state = typeof activeTabId === "number" ? audioStateByTab.get(activeTabId) : null;
      const response = state?.responses.get(String(parsed.response_id || state.currentResponseId || ""));
      if (response) response.done = true;
    }
    if (parsed.type === "output_text_delta") {
      handleOutputTextEvent(parsed);
      appendAssistantSpeech(parsed.text);
    } else if (parsed.type === "output_text_done") {
      handleOutputTextEvent(parsed);
      setFinalAssistantSpeech(parsed.text);
    } else if (parsed.type === "response_done") {
      logAssistantSpeech(parsed.status || "completed");
      const state = typeof activeTabId === "number" ? audioStateByTab.get(activeTabId) : null;
      const response = state?.responses.get(String(parsed.response_id || ""));
      if (response) {
        response.done = true;
        if (!response.chunks.length) state.responses.delete(response.responseId);
      }
      notifyLifecycle(parsed);
    } else if (parsed.type === "speech_started" && assistantSpeechBuffer) {
      logAssistantSpeech("interrupted");
      notifyLifecycle(parsed);
    } else if (parsed.type === "speech_started" || parsed.type === "speech_stopped") {
      notifyLifecycle(parsed);
    } else if (parsed.type === "error" && assistantSpeechBuffer) {
      logAssistantSpeech("partial_error");
      notifyLifecycle(parsed);
    } else if (parsed.type === "error") {
      notifyLifecycle(parsed);
    }
    if (parsed.type === "session_ready") flushQueue();
    postToActive(parsed);
  }

  function ensureConnected(tabId = activeTabId) {
    if (typeof tabId === "number") activeTabId = tabId;
    if (socketOpen()) return Promise.resolve(socket);
    if (connecting) return connecting;
    connecting = new Promise((resolve, reject) => {
      let nextSocket;
      try { nextSocket = new WebSocket(REALTIME_WS_URL); } catch (error) { reject(error); return; }
      socket = nextSocket;
      nextSocket.onopen = () => {
        reconnectAttempt = 0;
        startKeepalive();
        rawSend({ type: "client_ready" }, { queueIfClosed: false });
        flushQueue();
        connecting = null;
        resolve(nextSocket);
      };
      nextSocket.onmessage = (event) => { handleServerMessage(event).catch(() => {}); };
      nextSocket.onerror = () => postToActive({ type: "error", message: "Realtime connection error" });
      nextSocket.onclose = () => {
        if (assistantSpeechBuffer) logAssistantSpeech("partial_disconnect");
        stopKeepalive();
        if (socket === nextSocket) socket = null;
        connecting = null;
        postToActive({ type: "connection_state", state: "disconnected" });
        notifyLifecycle({ type: "connection_state", state: "disconnected" });
        scheduleReconnect();
      };
    });
    return connecting;
  }

  function sendFromContent(message, tabId) {
    if (typeof tabId === "number") activeTabId = tabId;
    if (message.type === "audio_playback_ack") return acknowledgeAudio(tabId, message);
    if (message.type === "playback_interrupted") {
      acknowledgeAudio(tabId, message);
      return interruptOutput(tabId, message);
    }
    ensureConnected(tabId).catch(() => {});
    if (message.type === "text_input") return rawSend({ type: "text", text: String(message.text || "") });
    if (message.type === "audio_start") return rawSend({ type: "audio_start" });
    if (message.type === "audio") return rawSend({ type: "audio", data: String(message.data || "") }, { queueIfClosed: false });
    if (message.type === "audio_stop") return rawSend({ type: "audio_stop" });
    if (message.type === "response_cancel") return rawSend({ type: "response_cancel" });
    return false;
  }

  function registerPort(port) {
    if (!port || port.name !== PORT_NAME) return;
    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== "number") return;
    activeTabId = tabId;
    const ports = portsByTab.get(tabId) || new Set();
    ports.add(port);
    portsByTab.set(tabId, ports);
    port.onMessage.addListener((message) => sendFromContent(message || {}, tabId));
    port.onDisconnect.addListener(() => {
      ports.delete(port);
      if (!ports.size) portsByTab.delete(tabId);
    });
    ensureConnected(tabId).then(() => {
      postToTab(tabId, { type: "connection_state", state: "connected" });
      replayBufferedAudio(tabId, port);
    }).catch(() => {});
  }

  function sendTaskEvent(event, tabId) {
    if (typeof tabId === "number") activeTabId = tabId;
    ensureConnected(tabId).catch(() => {});
    if (toolHandlerActive) {
      deferredTaskEvents.push(event);
      if (deferredTaskEvents.length > MAX_QUEUED_MESSAGES) deferredTaskEvents.shift();
      return true;
    }
    rawSend(event);
  }

  function setToolHandler(handler) {
    toolHandler = typeof handler === "function" ? handler : null;
  }

  function setLifecycleHandler(handler) {
    lifecycleHandler = typeof handler === "function" ? handler : null;
  }

  function close() {
    if (assistantSpeechBuffer) logAssistantSpeech("partial_close");
    stopKeepalive();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    try { socket?.close(); } catch (_) {}
    socket = null;
    audioStateByTab.clear();
  }

  global.chrome?.runtime?.onConnect?.addListener(registerPort);

  const api = Object.freeze({
    ensureConnected,
    sendTaskEvent,
    setToolHandler,
    setLifecycleHandler,
    interruptOutput,
    close,
    _registerPort: registerPort,
  });
  global.CoraRealtimeBridge = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);
