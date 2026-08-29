import os, json, asyncio, base64, time
import hashlib
import re
import threading
import uuid
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any, Optional, Literal
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, model_validator
from openai import (
    OpenAI,
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AuthenticationError,
    InternalServerError,
    PermissionDeniedError,
    RateLimitError,
)
import websockets
from urllib.parse import quote
from dotenv import load_dotenv

from server_contracts import (
    ORCHESTRATOR_PROMPT,
    WORKER_PROMPT,
    REALTIME_INSTRUCTIONS,
    REALTIME_TOOLS,
    INITIALIZE_SCHEMA,
    MUTATION_SCHEMA,
    WORKER_SCHEMA,
    response_format,
    canonicalize_orchestrator,
    canonicalize_worker,
)

load_dotenv()



_client = None
_client_key_fingerprint: Optional[str] = None
app = FastAPI()


SERVER_INSTANCE_ID = f"{os.getpid()}-{uuid.uuid4().hex[:10]}"
SERVER_PROCESS_STARTED_AT = datetime.now(timezone.utc).isoformat()
_request_id_context: ContextVar[Optional[str]] = ContextVar("cora_request_id", default=None)
_model_runtime_lock = threading.Lock()
_model_runtime: dict[str, dict[str, Any]] = {}


def secret_fingerprint(value: Optional[str]) -> Optional[str]:
    """Return a one-way identifier that is safe to put in diagnostic logs."""
    if not isinstance(value, str) or not value:
        return None
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]


def current_environment_key_fingerprint() -> Optional[str]:
    return secret_fingerprint(os.environ.get("OPENAI_API_KEY"))


def get_client():
    global _client, _client_key_fingerprint
    if _client is None:
        api_key = os.environ["OPENAI_API_KEY"]
        _client_key_fingerprint = secret_fingerprint(api_key)
        _client = OpenAI(api_key=api_key)
    return _client


ORCHESTRATOR_MODEL = os.environ.get("ORCHESTRATOR_MODEL", "gpt-5.6-terra")
WORKER_MODEL = os.environ.get("WORKER_MODEL", "gpt-5.6-luna")
OPENAI_REALTIME_MODEL = os.environ.get("OPENAI_REALTIME_MODEL", "gpt-realtime-2.1-mini")
DEBUG_SERVER = os.environ.get("CORA_DEBUG", "0").lower() not in {"0", "false", "off"}
DEBUG_STRING_LIMIT = 500
DEBUG_ARRAY_LIMIT = 12
MODEL_FORMAT_ATTEMPTS = 2


def server_diagnostic_headers() -> dict[str, str]:
    environment_fingerprint = current_environment_key_fingerprint()
    active_fingerprint = _client_key_fingerprint or environment_fingerprint
    key_state = "client_not_initialized"
    if _client_key_fingerprint is not None:
        key_state = "matches_environment" if _client_key_fingerprint == environment_fingerprint else "stale_client_key"
    return {
        "X-Cora-Server-Instance": SERVER_INSTANCE_ID,
        "X-Cora-Server-Pid": str(os.getpid()),
        "X-Cora-Process-Started": SERVER_PROCESS_STARTED_AT,
        "X-Cora-Request-Id": _request_id_context.get() or "unknown",
        "X-Cora-Key-Fingerprint": active_fingerprint or "missing",
        "X-Cora-Key-State": key_state,
    }


@app.middleware("http")
async def attach_server_diagnostics(request: Request, call_next):
    request_id = uuid.uuid4().hex
    token = _request_id_context.set(request_id)
    client_request_id = (request.headers.get("X-Cora-Client-Request-Id") or "")[:160]
    try:
        response = await call_next(request)
        for name, value in server_diagnostic_headers().items():
            response.headers[name] = value
        if client_request_id:
            response.headers["X-Cora-Client-Request-Id"] = client_request_id
        return response
    finally:
        _request_id_context.reset(token)


class ModelContractError(Exception):
    """The model exhausted bounded attempts to satisfy a server-owned contract."""


class WorkerContractFallbackRequired(ModelContractError):
    """Luna exhausted its contract attempts and the controller should reobserve for Terra."""


class WorkerContractRecoveryExhausted(ModelContractError):
    """The Terra worker fallback also failed its contract."""




class AgentStep(BaseModel):
    controllerPrompt: str
    goalText: str
    screenshotDataUrl: str
    meta: dict




class OrchestratorReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation: Literal["initialize", "mutate"]
    goal: Optional[str] = None
    browserContext: Optional[dict[str, Any]] = None
    taskState: Optional[dict[str, Any]] = None
    userText: Optional[str] = None
    urlProfileCatalog: Optional[list[dict[str, Any]]] = None
    userContext: Optional[dict[str, Any]] = None

    @model_validator(mode="after")
    def validate_operation_fields(self):
        if self.operation == "initialize" and not (self.goal or "").strip():
            raise ValueError("initialize requires goal")
        if self.operation == "mutate" and (not isinstance(self.taskState, dict) or not (self.userText or "").strip()):
            raise ValueError("mutate requires taskState and userText")
        return self


class WorkerReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workerInput: dict[str, Any]


class StatusReq(BaseModel):
    statusPrompt: str
    goalText: str
    screenshotDataUrl: str
    meta: dict




class SummarizeReq(BaseModel):
    question: str = "Summarize the page."
    screenshotDataUrl: str




class IntentReq(BaseModel):
    text: str


def dump_json(value: Any) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, indent=2)
    except Exception:
        return "{}"


def sanitize_debug_value(value: Any, key: str = "", depth: int = 0) -> Any:
    if depth > 5:
        return "[max_depth]"
    if isinstance(value, str):
        if key.lower() in {"usercontext", "user_context", "resolved_slots", "value", "answer", "body", "text_excerpt", "email", "recipient", "recipients", "to", "cc", "bcc"}:
            return "[redacted]"
        if key in {"screenshotDataUrl", "screenshot_data_url"}:
            return f"[data_url length={len(value)}]"
        value = re.sub(r"\bsk-[A-Za-z0-9_-]{8,}\b", "[redacted-openai-key]", value)
        value = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~-]{8,}", "Bearer [redacted]", value)
        value = re.sub(r"\b[^\s@]+@[^\s@]+\.[^\s@]+\b", "[redacted-email]", value)
        if value.lower().startswith("https://"):
            try:
                from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode
                parts = urlsplit(value)
                query = urlencode([(name, "[redacted]") for name, _ in parse_qsl(parts.query, keep_blank_values=True)])
                return urlunsplit((parts.scheme, parts.netloc, parts.path, query, parts.fragment))
            except Exception:
                pass
        if len(value) > DEBUG_STRING_LIMIT:
            return f"{value[:DEBUG_STRING_LIMIT]}...[truncated {len(value) - DEBUG_STRING_LIMIT} chars]"
        return value
    if isinstance(value, list):
        next_items = [sanitize_debug_value(item, key, depth + 1) for item in value[:DEBUG_ARRAY_LIMIT]]
        if len(value) > DEBUG_ARRAY_LIMIT:
            next_items.append(f"[{len(value) - DEBUG_ARRAY_LIMIT} more items]")
        return next_items
    if isinstance(value, dict):
        if key.lower() in {"usercontext", "user_context", "resolved_slots"}:
            return "[redacted]"
        return {
            child_key: sanitize_debug_value(child_value, child_key, depth + 1)
            for child_key, child_value in value.items()
        }
    return value


def adapter_debug_shape(value: Any, key: str = "", depth: int = 0) -> Any:
    """Describe adapter types without logging model-provided values."""
    if depth > 8:
        return {"type": "max_depth"}
    if key.endswith("_json"):
        if value is None:
            return {"outer_type": "null", "decoded_type": "null", "empty": True}
        if not isinstance(value, str):
            return {"outer_type": type(value).__name__, "decoded_type": "not_json_text"}
        try:
            decoded = json.loads(value)
        except Exception:
            return {"outer_type": "string", "decoded_type": "invalid_json"}
        decoded_type = "null" if decoded is None else "array" if isinstance(decoded, list) else "object" if isinstance(decoded, dict) else type(decoded).__name__
        return {
            "outer_type": "string",
            "decoded_type": decoded_type,
            "empty": decoded is None or decoded == [] or decoded == {},
        }
    if isinstance(value, dict):
        return {child_key: adapter_debug_shape(child_value, child_key, depth + 1) for child_key, child_value in value.items()}
    if isinstance(value, list):
        return {"type": "array", "length": len(value), "items": [adapter_debug_shape(item, "", depth + 1) for item in value[:5]]}
    if value is None:
        return {"type": "null"}
    return {"type": type(value).__name__}


def debug_print(label: str, payload: Any = None) -> None:
    if not DEBUG_SERVER:
        return
    if payload is None:
        print(f"[debug] {label}")
        return
    print(f"[debug] {label}: {dump_json(sanitize_debug_value(payload))}")


def info_print(message: str) -> None:
    if DEBUG_SERVER:
        print(message)


def timing_print(label: str, started_at: float) -> None:
    if DEBUG_SERVER:
        print(f"[timing] {label} openai_ms={int((time.monotonic() - started_at) * 1000)}")


def record_model_success(operation: str, model: str) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    with _model_runtime_lock:
        state = _model_runtime.setdefault(model, {
            "successful_calls": 0,
            "authentication_failures": 0,
            "last_success_at": None,
            "last_authentication_failure_at": None,
        })
        state["successful_calls"] += 1
        state["last_success_at"] = now
        state["last_success_operation"] = operation
        return dict(state)


def record_model_failure(model: str, authentication_failure: bool) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    with _model_runtime_lock:
        state = _model_runtime.setdefault(model, {
            "successful_calls": 0,
            "authentication_failures": 0,
            "last_success_at": None,
            "last_authentication_failure_at": None,
        })
        if authentication_failure:
            state["authentication_failures"] += 1
            state["last_authentication_failure_at"] = now
        return dict(state)


def extract_upstream_error_metadata(error: Exception) -> dict[str, Any]:
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None)
    body = getattr(error, "body", None)
    body_error = body.get("error") if isinstance(body, dict) and isinstance(body.get("error"), dict) else body

    def header(name: str) -> Optional[str]:
        try:
            value = headers.get(name) if headers is not None else None
            return str(value) if value else None
        except Exception:
            return None

    request_id = getattr(error, "request_id", None) or header("x-request-id")
    return {
        "request_id": str(request_id) if request_id else None,
        "status_code": getattr(error, "status_code", None) or getattr(response, "status_code", None),
        "error_code": body_error.get("code") if isinstance(body_error, dict) else None,
        "error_type": body_error.get("type") if isinstance(body_error, dict) else None,
        "error_param": body_error.get("param") if isinstance(body_error, dict) else None,
        "message": sanitize_debug_value(str(body_error.get("message")), "upstream_message")
        if isinstance(body_error, dict) and body_error.get("message")
        else None,
    }


def build_authentication_diagnostics(model: str, runtime: dict[str, Any], error: Exception) -> dict[str, Any]:
    environment_fingerprint = current_environment_key_fingerprint()
    client_fingerprint = _client_key_fingerprint
    environment_matches_client = (
        client_fingerprint == environment_fingerprint
        if client_fingerprint is not None and environment_fingerprint is not None
        else None
    )

    if client_fingerprint is not None and environment_fingerprint != client_fingerprint:
        diagnosis = "stale_openai_client_key"
        explanation = (
            "OPENAI_API_KEY changed after this server process created its OpenAI client. "
            "The running process is still using the earlier key and must be restarted."
        )
        next_action = "Restart the FastAPI/Uvicorn process from the terminal containing the intended OPENAI_API_KEY."
    elif runtime.get("successful_calls", 0) > 0:
        diagnosis = "authorization_failed_after_same_process_success"
        explanation = (
            "This same server instance and OpenAI-client key previously completed a validated call to this model. "
            "The later 401 therefore came from changed/revoked project authorization or inconsistent upstream model entitlement, not worker JSON."
        )
        next_action = (
            "Use the upstream request_id with OpenAI support or verify that this key's project still has access to the configured model."
        )
    else:
        diagnosis = "key_or_project_not_authorized"
        explanation = (
            "No successful call to this model has been recorded in this server process; the active key/project is not authorized for the operation."
        )
        next_action = "Verify the key, its project restrictions, and access to the configured model, then restart the server."

    return {
        "diagnosis": diagnosis,
        "explanation": explanation,
        "next_action": next_action,
        "server_instance_id": SERVER_INSTANCE_ID,
        "server_pid": os.getpid(),
        "server_process_started_at": SERVER_PROCESS_STARTED_AT,
        "server_request_id": _request_id_context.get(),
        "model": model,
        "client_initialized": _client is not None,
        "client_key_fingerprint": client_fingerprint,
        "environment_key_fingerprint": environment_fingerprint,
        "environment_matches_client": environment_matches_client,
        "openai_project_fingerprint": secret_fingerprint(os.environ.get("OPENAI_PROJECT")),
        "openai_organization_fingerprint": secret_fingerprint(
            os.environ.get("OPENAI_ORGANIZATION") or os.environ.get("OPENAI_ORG_ID")
        ),
        "successful_model_calls_in_process": runtime.get("successful_calls", 0),
        "authentication_failures_in_process": runtime.get("authentication_failures", 0),
        "last_success_at": runtime.get("last_success_at"),
        "last_authentication_failure_at": runtime.get("last_authentication_failure_at"),
        "upstream": extract_upstream_error_metadata(error),
    }


def build_llm_error_detail(operation: str, model: str, error: Exception) -> dict[str, Any]:
    return {
        "operation": operation,
        "model": model,
        "error_type": type(error).__name__,
        "message": str(error),
    }


def build_llm_http_exception(
    operation: str,
    model: str,
    error: Exception,
    diagnostic_context: Optional[dict[str, Any]] = None,
) -> HTTPException:
    status_code = 500
    code = "llm_request_failed"
    retryable = False
    message = str(error)
    upstream_metadata = extract_upstream_error_metadata(error)
    upstream_code = str(upstream_metadata.get("error_code") or "").lower()
    upstream_type = str(upstream_metadata.get("error_type") or "").lower()
    upstream_message = str(upstream_metadata.get("message") or "").lower()
    insufficient_quota = (
        "insufficient_quota" in {upstream_code, upstream_type}
        or "exceeded your current quota" in upstream_message
    )

    authentication_failure = isinstance(error, AuthenticationError)
    runtime = record_model_failure(model, authentication_failure)

    if authentication_failure:
        status_code, code = 401, "openai_authentication_failed"
        message = "The configured OpenAI API key is not authorized for this operation."
    elif isinstance(error, PermissionDeniedError):
        status_code, code = 403, "openai_permission_denied"
        message = f"The configured OpenAI project cannot use {model} for this operation."
    elif isinstance(error, RateLimitError) and insufficient_quota:
        status_code, code = 429, "openai_insufficient_quota"
        message = "The configured OpenAI project has insufficient quota for this operation."
    elif isinstance(error, RateLimitError):
        status_code, code, retryable = 429, "openai_rate_limited", True
        message = "OpenAI temporarily rate-limited this request."
    elif isinstance(error, APITimeoutError):
        status_code, code, retryable = 504, "openai_timeout", True
        message = "The OpenAI request timed out."
    elif isinstance(error, APIConnectionError):
        status_code, code, retryable = 503, "openai_connection_failed", True
        message = "The server could not connect to OpenAI."
    elif isinstance(error, InternalServerError):
        status_code, code, retryable = 502, "openai_upstream_error", True
        message = "OpenAI returned a temporary upstream error."
    elif isinstance(error, WorkerContractFallbackRequired):
        status_code, code, retryable = 502, "worker_contract_fallback_required", True
        message = str(error)
    elif isinstance(error, WorkerContractRecoveryExhausted):
        status_code, code = 502, "worker_contract_recovery_exhausted"
        message = str(error)
    elif isinstance(error, ModelContractError):
        status_code, code = 502, "model_contract_failed"
        message = str(error)
    elif isinstance(error, APIStatusError):
        upstream_status = getattr(error, "status_code", 500)
        status_code = upstream_status if upstream_status in {400, 401, 403, 404, 409, 422, 429} else 502
        code = "openai_api_error"
        retryable = status_code in {429, 502, 503, 504}

    detail = {
        "operation": operation,
        "model": model,
        "error_type": type(error).__name__,
        "code": code,
        "message": message,
        "retryable": retryable,
    }
    if isinstance(error, WorkerContractFallbackRequired):
        detail["recovery"] = "terra_worker_fallback"
    if authentication_failure:
        detail["diagnostics"] = build_authentication_diagnostics(model, runtime, error)
        if isinstance(diagnostic_context, dict):
            detail["diagnostics"]["request_context"] = diagnostic_context
    debug_print("llm.request.failed", detail)
    return HTTPException(
        status_code=status_code,
        detail=detail,
    )


def build_multimodal_content(text: str, image_url: str = "") -> list[dict[str, Any]]:
    content: list[dict[str, Any]] = [{"type": "text", "text": text}]
    if isinstance(image_url, str) and image_url:
        content.append({"type": "image_url", "image_url": {"url": image_url}})
    return content


def call_json_completion(
    model: str,
    system_prompt: str,
    user_text: str,
    image_url: str = "",
    output_format: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    json_system_prompt = (
        f"{system_prompt.rstrip()}\n\n"
        "Return valid json only. The response must be a single json object."
    )
    json_user_text = f"Return valid json only.\n\n{user_text}"
    resp = get_client().chat.completions.create(
        model=model,
        response_format=output_format or {"type": "json_object"},
        messages=[
            {"role": "system", "content": json_system_prompt},
            {"role": "user", "content": build_multimodal_content(json_user_text, image_url)},
        ],
    )
    return decode_single_or_identical_json(resp.choices[0].message.content)


def decode_single_or_identical_json(text: Any) -> dict[str, Any]:
    if not isinstance(text, str):
        raise ValueError("model response content must be text")
    decoder = json.JSONDecoder()
    values: list[Any] = []
    position = 0
    while position < len(text):
        while position < len(text) and text[position].isspace():
            position += 1
        if position >= len(text):
            break
        value, position = decoder.raw_decode(text, position)
        values.append(value)
    if not values:
        raise ValueError("model response contained no JSON value")
    if len(values) > 1:
        if not all(value == values[0] for value in values[1:]):
            raise ValueError("model response contains multiple conflicting JSON values")
        debug_print("llm.duplicate_json_collapsed", {"value_count": len(values)})
    if not isinstance(values[0], dict):
        raise ValueError("model response must encode one JSON object")
    return values[0]


def call_validated_json_completion(
    *,
    operation: str,
    model: str,
    system_prompt: str,
    user_text: str,
    output_format: dict[str, Any],
    canonicalize,
    image_url: str = "",
    max_attempts: int = MODEL_FORMAT_ATTEMPTS,
) -> dict[str, Any]:
    if not isinstance(max_attempts, int) or isinstance(max_attempts, bool) or max_attempts < 1:
        raise ValueError("max_attempts must be a positive integer")
    correction = ""
    contract_errors = (json.JSONDecodeError, ValueError, KeyError, TypeError, IndexError, AttributeError)
    last_error: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        raw_result = None
        try:
            raw_result = call_json_completion(
                model=model,
                system_prompt=system_prompt,
                user_text=f"{user_text}{correction}",
                image_url=image_url,
                output_format=output_format,
            )
            canonical_result = canonicalize(raw_result)
            runtime = record_model_success(operation, model)
            debug_print("llm.request.succeeded", {
                "operation": operation,
                "model": model,
                "attempt": attempt,
                "server_instance_id": SERVER_INSTANCE_ID,
                "server_pid": os.getpid(),
                "server_request_id": _request_id_context.get(),
                "client_key_fingerprint": _client_key_fingerprint,
                "environment_key_fingerprint": current_environment_key_fingerprint(),
                "environment_matches_client": _client_key_fingerprint == current_environment_key_fingerprint(),
                "successful_model_calls_in_process": runtime.get("successful_calls", 0),
            })
            return canonical_result
        except contract_errors as error:
            last_error = error
            debug_print(f"{operation}.contract_attempt_failed", {
                "attempt": attempt,
                "error_type": type(error).__name__,
                "error": str(error),
                "raw_shape": adapter_debug_shape(raw_result) if raw_result is not None else None,
            })
            if attempt >= max_attempts:
                break
            correction = (
                "\n\nCORRECTION: Your previous response did not satisfy the strict contract. "
                f"It failed with {type(error).__name__}: {str(error)}. Return exactly one JSON "
                "object matching the supplied schema, with no Markdown, commentary, or second object."
            )
    raise ModelContractError(
        f"{operation} structured output remained invalid after {max_attempts} attempts: "
        f"{type(last_error).__name__}: {last_error}"
    ) from last_error


def format_history(meta):
    if isinstance(meta, dict):
        hist = meta.get("actionHistory")
        if isinstance(hist, list):
            return "\n".join(hist)
    return ""




def format_elements(meta, limit=120):
    if not isinstance(meta, dict):
        return ""
    elements = meta.get("elements")
    if not isinstance(elements, list):
        return ""
    lines = []
    for el in elements[:limit]:
        idx = el.get("index")
        role = el.get("role") or ""
        name = (el.get("accessibleName") or "").strip()
        text = (el.get("innerText") or "").strip()
        placeholder = (el.get("placeholder") or "").strip()
        region = el.get("region") or {}
        horiz = region.get("horizontal") or ""
        vert = region.get("vertical") or ""
        bbox = el.get("bbox") or {}
        line = (
            f"{idx} | role:{role} | name:{name[:60]} | text:{text[:60]} "
            f"| placeholder:{placeholder[:40]} | region:{vert}/{horiz} "
            f"| bbox:({bbox.get('x')},{bbox.get('y')},{bbox.get('w')},{bbox.get('h')})"
        )
        lines.append(line)
    return "\n".join(lines)


def format_trimmed_history(meta, limit=5):
    if not isinstance(meta, dict):
        return ""
    hist = meta.get("actionHistory")
    if not isinstance(hist, list):
        return ""
    return "\n".join([str(x) for x in hist[-limit:]])


def format_last_action(meta):
    if not isinstance(meta, dict):
        return ""
    last_action = meta.get("lastAction")
    if not isinstance(last_action, dict):
        return ""
    try:
        return json.dumps(last_action, ensure_ascii=False)
    except Exception:
        return ""


def format_last_step_note(meta):
    if not isinstance(meta, dict):
        return ""
    last_step_note = meta.get("lastStepNote")
    if isinstance(last_step_note, str):
        return last_step_note.strip()
    last_expectation = meta.get("lastExpectation")
    if isinstance(last_expectation, dict):
        why = str(last_expectation.get("why") or "").strip()
        expect_next = str(last_expectation.get("expect_next") or "").strip()
        return " ".join(part for part in [why, expect_next] if part)
    if isinstance(last_expectation, str):
        return last_expectation.strip()
    return ""




@app.post("/orchestrator")
def orchestrator(req: OrchestratorReq):
    operation = (req.operation or "").strip().lower()
    browser_context = req.browserContext if isinstance(req.browserContext, dict) else {}
    profile_catalog = req.urlProfileCatalog if isinstance(req.urlProfileCatalog, list) else []
    user_context = req.userContext if isinstance(req.userContext, dict) else {}

    if operation == "initialize":
        user_text = (
            "OPERATION: initialize\n\n"
            f"USER_GOAL:\n{req.goal or ''}\n\n"
            f"BROWSER_CONTEXT:\n{dump_json(browser_context)}\n\n"
            f"URL_PROFILE_CATALOG:\n{dump_json(profile_catalog)}\n\n"
            f"RELEVANT_USER_CONTEXT:\n{dump_json(user_context)}"
        )
    else:
        user_text = (
            "OPERATION: mutate\n\n"
            f"USER_TEXT:\n{req.userText or ''}\n\n"
            f"CURRENT_TASK_STATE:\n{dump_json(req.taskState or {})}\n\n"
            f"BROWSER_CONTEXT:\n{dump_json(browser_context)}\n\n"
            f"URL_PROFILE_CATALOG:\n{dump_json(profile_catalog)}\n\n"
            f"RELEVANT_USER_CONTEXT:\n{dump_json(user_context)}"
        )

    debug_print("orchestrator.request", {
        "operation": operation,
        "model": ORCHESTRATOR_MODEL,
        "goal": req.goal,
        "userText": req.userText,
        "browserContext": browser_context,
        "taskState": req.taskState,
        "urlProfileCatalog": profile_catalog,
        "userContext": "[redacted]" if user_context else {},
    })

    try:
        t0 = time.monotonic()
        result = call_validated_json_completion(
            operation="orchestrator",
            model=ORCHESTRATOR_MODEL,
            system_prompt=ORCHESTRATOR_PROMPT,
            user_text=user_text,
            output_format=response_format(
                "cora_orchestrator_initialize" if operation == "initialize" else "cora_orchestrator_mutation",
                INITIALIZE_SCHEMA if operation == "initialize" else MUTATION_SCHEMA,
            ),
            canonicalize=lambda raw: canonicalize_orchestrator(raw, operation),
        )
        debug_print("orchestrator.response", result)
        timing_print("/orchestrator", t0)
        return result
    except Exception as e:
        info_print(f"LLM error: {e}")
        raise build_llm_http_exception(
            "orchestrator",
            ORCHESTRATOR_MODEL,
            e,
            {"orchestrator_operation": operation},
        ) from e


@app.post("/worker")
def worker(req: WorkerReq):
    worker_input = req.workerInput if isinstance(req.workerInput, dict) else {}
    dispatch_revision = worker_input.get("state_revision")
    if not isinstance(dispatch_revision, int) or isinstance(dispatch_revision, bool) or dispatch_revision < 0:
        raise HTTPException(status_code=422, detail={
            "operation": "worker",
            "code": "invalid_worker_input",
            "message": "workerInput.state_revision must be a non-negative integer",
            "retryable": False,
        })
    screenshot_data_url = worker_input.get("screenshot_data_url") or ""
    recovery = worker_input.get("worker_recovery")
    use_terra_fallback = (
        isinstance(recovery, dict)
        and recovery.get("mode") == "terra_fallback"
    )
    selected_model = ORCHESTRATOR_MODEL if use_terra_fallback else WORKER_MODEL
    selected_attempts = 1 if use_terra_fallback else MODEL_FORMAT_ATTEMPTS
    worker_text_input = dict(worker_input)
    if "screenshot_data_url" in worker_text_input:
        worker_text_input["screenshot_data_url"] = "<attached_image>" if screenshot_data_url else ""

    user_text = f"WORKER_INPUT:\n{dump_json(worker_text_input)}"
    debug_print("worker.request", {
        "model": selected_model,
        "recovery_mode": "terra_fallback" if use_terra_fallback else None,
        "workerInput": req.workerInput,
    })

    try:
        t0 = time.monotonic()
        result = call_validated_json_completion(
            operation="worker",
            model=selected_model,
            system_prompt=WORKER_PROMPT,
            user_text=user_text,
            image_url=screenshot_data_url,
            output_format=response_format("cora_worker_step", WORKER_SCHEMA),
            canonicalize=lambda raw: canonicalize_worker(raw, state_revision=dispatch_revision),
            max_attempts=selected_attempts,
        )
        debug_print("worker.response", result)
        timing_print("/worker", t0)
        return result
    except ModelContractError as e:
        wrapped: ModelContractError
        if use_terra_fallback:
            wrapped = WorkerContractRecoveryExhausted(
                f"Terra worker fallback failed its structured contract: {e}"
            )
        else:
            wrapped = WorkerContractFallbackRequired(
                f"Luna worker contract attempts were exhausted: {e}"
            )
        info_print(f"LLM error: {wrapped}")
        raise build_llm_http_exception("worker", selected_model, wrapped) from e
    except Exception as e:
        info_print(f"LLM error: {e}")
        raise build_llm_http_exception(
            "worker",
            selected_model,
            e,
            {
                "dispatch_id": worker_input.get("dispatch_id"),
                "state_revision": dispatch_revision,
                "recovery_mode": "terra_fallback" if use_terra_fallback else None,
            },
        ) from e


@app.post("/agent-step")
def agent_step(req: AgentStep):
    history_text = format_history(req.meta)
    elements_text = format_elements(req.meta)
    last_action_text = format_last_action(req.meta)
    last_step_note_text = format_last_step_note(req.meta)




    url = ""
    title = ""
    user_reply = ""
    page_context = ""
    last_summary = ""
    if isinstance(req.meta, dict):
        url = req.meta.get("url") or ""
        title = req.meta.get("title") or ""
        user_reply = req.meta.get("userReply") or ""
        page_context = req.meta.get("pageContext") or ""
        last_summary = req.meta.get("lastSummary") or ""




    rules_text = (
        "ELEMENTS RULE: Prefer matching by accessibleName / innerText / placeholder / role over visuals alone.\n"
        "ACTION_HISTORY RULE: Treat ACTION_HISTORY as completed steps; don’t repeat unless the UI changed or the last attempt failed.\n"
        "AMBIGUITY RULE: If multiple overlays could match, pick the single best visible match using nearby text/icon context. "
        "Use ask_user ONLY when there is no clear target or when required info is missing from the UI.\n"
        "ASK USER RULE: If any required value (names, emails, phone, address, etc.) is missing from the UI or USER_REPLY, "
        "do not guess. Immediately return {\"action\":\"ask_user\",\"value\":\"<concise question>\"}. Do NOT invent personal data.\n"
        "EMAIL RULE: Never fabricate an email. If not provided, ask_user.\n"
    )




    user_text = (
        f"{rules_text}\n"
        f"USER_GOAL:\n{req.goalText}\n\n"
        f"USER_REPLY:\n{user_reply}\n\n"
        f"LAST_SUMMARY:\n{last_summary}\n\n"
        f"PAGE_CONTEXT:\n{page_context}\n\n"
        f"URL:\n{url}\n\n"
        f"TITLE:\n{title}\n\n"
        f"ACTION_HISTORY:\n{history_text}\n\n"
        f"LAST_ACTION:\n{last_action_text}\n\n"
        f"LAST_STEP_NOTE:\n{last_step_note_text}\n\n"
        f"ELEMENTS:\n{elements_text}"
    )




    try:
        t0 = time.monotonic()
        resp = get_client().chat.completions.create(
            model="gpt-4o-mini",
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": req.controllerPrompt},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": user_text},
                        {"type": "image_url", "image_url": {"url": req.screenshotDataUrl}},
                    ],
                },
            ],
        )
        timing_print("/agent-step", t0)
        return json.loads(resp.choices[0].message.content)
    except Exception as e:
        info_print(f"LLM error: {e}")
        raise HTTPException(status_code=500, detail=str(e))




# Managed tasks use /orchestrator and /worker; the removed legacy planner/executor routes are intentionally unsupported.
@app.post("/summarize")
def summarize(req: SummarizeReq):
    try:
        t0 = time.monotonic()
        resp = get_client().chat.completions.create(
            model="gpt-4o",
            response_format={"type": "text"},
            messages=[
                {"role": "system", "content": (
                    "You are a helpful, confident assistant. Answer in 2–3 sentences, natural and conversational, "
                    "as if speaking aloud. If the user asked a question, answer it directly first. "
                    "Do NOT give bullet points or numbered steps. Be concise and avoid filler or rambling."
                )},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": req.question},
                        {"type": "image_url", "image_url": {"url": req.screenshotDataUrl}},
                    ],
                },
            ],
        )
        timing_print("/summarize", t0)
        return {"answer": resp.choices[0].message.content}
    except Exception as e:
        info_print(f"LLM error: {e}")
        raise HTTPException(status_code=500, detail=str(e))



INTENT_SYSTEM = """
You are a router for simple browser commands. Return ONLY one JSON object: {"action": "...", "value": ...}
Allowed actions:
- show_overlays         (no value)
- hide_overlays         (no value)
- scroll                "up" | "up_small" | "down" | "down_small" | "top" | "bottom"
- click_index           integer
- switch_tab            "next" | "prev" | integer
- search                string
- open_url              string
Rules:
- JSON only. No prose. No code fences.
- Pick the single best action; no multi-step.
- “a little” → up_small/down_small; “all the way” → top/bottom.
- “tab 4” → switch_tab 4; “next tab”/“previous tab” → next/prev.
- “click/choose/select/press N” → click_index N.
- “google/search X” → search X. “open/go to <domain/url>” → open_url.
- If nothing matches, return {"action":"show_overlays","value":null}.
"""


@app.post("/intent")
def intent(req: IntentReq):
    try:
        t0 = time.monotonic()
        resp = get_client().chat.completions.create(
            model="gpt-4o-mini",
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": INTENT_SYSTEM},
                {"role": "user", "content": req.text},
            ],
        )
        timing_print("/intent", t0)
        return json.loads(resp.choices[0].message.content)
    except Exception as e:
        info_print(f"LLM error: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/status")
def status(req: StatusReq):
    url = ""
    title = ""
    page_context = ""
    elements_text = ""
    history_text = ""
    last_action_text = format_last_action(req.meta)
    last_step_note_text = format_last_step_note(req.meta)
    if isinstance(req.meta, dict):
        url = req.meta.get("url") or ""
        title = req.meta.get("title") or ""
        page_context = req.meta.get("pageContext") or ""
        elements_text = format_elements(req.meta, limit=40)
        history_text = format_trimmed_history(req.meta, limit=5)

    user_text = (
        f"USER_GOAL:\n{req.goalText}\n\n"
        f"URL:\n{url}\n\n"
        f"TITLE:\n{title}\n\n"
        f"PAGE_CONTEXT:\n{page_context}\n\n"
        f"ACTION_HISTORY:\n{history_text}\n\n"
        f"LAST_ACTION:\n{last_action_text}\n\n"
        f"LAST_STEP_NOTE:\n{last_step_note_text}\n\n"
        f"ELEMENTS:\n{elements_text}"
    )

    try:
        t0 = time.monotonic()
        resp = get_client().chat.completions.create(
            model="gpt-4o-mini",
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": req.statusPrompt},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": user_text},
                        {"type": "image_url", "image_url": {"url": req.screenshotDataUrl}},
                    ],
                },
            ],
        )
        timing_print("/status", t0)
        return json.loads(resp.choices[0].message.content)
    except Exception as e:
        info_print(f"LLM error: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# -------- Realtime WebSocket relay --------


OPENAI_REALTIME_URL = f"wss://api.openai.com/v1/realtime?model={quote(OPENAI_REALTIME_MODEL)}"


async def _connect_openai_ws(url: str):
    headers = [("Authorization", f"Bearer {os.environ['OPENAI_API_KEY']}")]
    try:
        return await websockets.connect(url, additional_headers=headers, ping_interval=20, ping_timeout=20)
    except TypeError:
        return await websockets.connect(url, extra_headers=headers, ping_interval=20, ping_timeout=20)








def _strict_base64_normalize(s: str) -> str:
    """
    Validates base64 and re-encodes it in a strict canonical form.
    Drops invalid chunks instead of forwarding bad data to OpenAI.
    """
    if not isinstance(s, str) or not s:
        return ""
    try:
        raw = base64.b64decode(s, validate=True)
    except Exception:
        return ""
    # PCM16 should be an even number of bytes; if not, trim last byte.
    if len(raw) % 2 == 1:
        raw = raw[:-1]
    return base64.b64encode(raw).decode("ascii")








def _realtime_session_update() -> dict[str, Any]:
    return {
        "type": "session.update",
        "session": {
            "type": "realtime",
            "instructions": REALTIME_INSTRUCTIONS,
            "output_modalities": ["audio"],
            "tool_choice": "auto",
            "tools": REALTIME_TOOLS,
            "audio": {
                "input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "noise_reduction": {"type": "near_field"},
                    "transcription": {"model": "gpt-4o-transcribe", "language": "en"},
                    "turn_detection": {
                        "type": "semantic_vad",
                        "eagerness": "auto",
                        "create_response": True,
                        "interrupt_response": True,
                    },
                },
                "output": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "voice": "marin",
                },
            },
        },
    }


class RealtimeResponseCoordinator:
    PRIORITY = {
        "user_turn": 70,
        "question": 70,
        "terminal": 60,
        "status_mutation": 50,
        "progress": 20,
        "acknowledgement": 10,
    }

    def __init__(self, send_openai):
        self._send_openai = send_openai
        self._lock = asyncio.Lock()
        self._queued: dict[str, Optional[dict[str, Any]]] = {
            key: None for key in self.PRIORITY
        }
        self._latest_revision_by_task: dict[str, int] = {}
        self.response_active = False
        self.response_reserved = False
        self.reserved_response_event_id: Optional[str] = None
        self.active_response_id: Optional[str] = None
        self.user_speaking = False
        self.auto_response_expected = False
        self._event_counter = 0

    def _next_event_id(self, prefix: str) -> str:
        self._event_counter += 1
        return f"cora_{prefix}_{self._event_counter}"

    def _can_dispatch(self) -> bool:
        return not (
            self.user_speaking
            or self.response_active
            or self.response_reserved
            or self.auto_response_expected
        )

    def _next_entry(self) -> Optional[dict[str, Any]]:
        for kind in sorted(self.PRIORITY, key=self.PRIORITY.get, reverse=True):
            entry = self._queued.get(kind)
            if entry is not None:
                self._queued[kind] = None
                return entry
        return None

    async def _dispatch_locked(self) -> None:
        if not self._can_dispatch():
            return
        entry = self._next_entry()
        if entry is None:
            return
        response_event = dict(entry["response_event"])
        response = dict(response_event.get("response") or {})
        metadata = dict(response.get("metadata") or {})
        metadata.update({
            "cora_response_kind": entry["kind"],
            "cora_task_id": entry.get("task_id") or "",
            "cora_state_revision": entry.get("state_revision"),
        })
        response["metadata"] = metadata
        response_event["response"] = response
        event_id = str(response_event.get("event_id") or self._next_event_id("response_create"))
        response_event["event_id"] = event_id
        self.response_reserved = True
        self.reserved_response_event_id = event_id
        await self._send_openai(response_event)

    async def accept_task_event(self, task_id: str, state_revision: Any, event: str) -> bool:
        async with self._lock:
            try:
                revision = int(state_revision)
            except (TypeError, ValueError):
                revision = -1
            latest = self._latest_revision_by_task.get(task_id, -1)
            if revision >= 0 and revision < latest:
                return False
            if revision >= 0:
                self._latest_revision_by_task[task_id] = revision
                for kind, entry in list(self._queued.items()):
                    if (
                        entry
                        and entry.get("task_id") == task_id
                        and isinstance(entry.get("state_revision"), int)
                        and entry["state_revision"] < revision
                    ):
                        self._queued[kind] = None
            if event in {"task_completed", "task_failed", "task_cancelled"}:
                self._queued["progress"] = None
                self._queued["acknowledgement"] = None
            elif event == "task_waiting_user":
                self._queued["progress"] = None
                self._queued["acknowledgement"] = None
            return True

    async def queue_task_response(
        self,
        *,
        task_id: str,
        state_revision: Any,
        event: str,
        response_event: Optional[dict[str, Any]],
    ) -> None:
        if response_event is None:
            async with self._lock:
                await self._dispatch_locked()
            return
        kind = {
            "task_started": "acknowledgement",
            "subgoal_completed": "progress",
            "task_waiting_user": "question",
            "task_completed": "terminal",
            "task_failed": "terminal",
            "task_cancelled": "terminal",
        }.get(event, "progress")
        try:
            revision = int(state_revision)
        except (TypeError, ValueError):
            revision = None
        async with self._lock:
            self._queued[kind] = {
                "kind": kind,
                "task_id": task_id,
                "state_revision": revision,
                "response_event": response_event,
            }
            if kind == "terminal":
                self._queued["progress"] = None
                self._queued["acknowledgement"] = None
            elif kind == "question":
                self._queued["progress"] = None
                self._queued["acknowledgement"] = None
            await self._dispatch_locked()

    async def queue_user_response(
        self,
        response_event: Optional[dict[str, Any]] = None,
        *,
        kind: str = "user_turn",
    ) -> None:
        if kind not in {"user_turn", "status_mutation", "acknowledgement"}:
            kind = "user_turn"
        async with self._lock:
            self._queued[kind] = {
                "kind": kind,
                "task_id": None,
                "state_revision": None,
                "response_event": response_event or {"type": "response.create"},
            }
            await self._dispatch_locked()

    async def on_user_speech_started(self) -> None:
        async with self._lock:
            self.user_speaking = True

    async def on_user_speech_stopped(self) -> None:
        async with self._lock:
            self.user_speaking = False
            self.auto_response_expected = True

    async def on_response_created(self, response: dict[str, Any]) -> None:
        async with self._lock:
            self.response_reserved = False
            self.reserved_response_event_id = None
            self.auto_response_expected = False
            self.response_active = True
            self.active_response_id = str(response.get("id") or "") or None

    async def on_response_done(self, response: dict[str, Any]) -> None:
        async with self._lock:
            response_id = str(response.get("id") or "") or None
            if self.active_response_id is None or response_id is None or response_id == self.active_response_id:
                self.response_active = False
                self.response_reserved = False
                self.reserved_response_event_id = None
                self.active_response_id = None
            await self._dispatch_locked()

    async def on_error(self, event: Optional[dict[str, Any]] = None) -> None:
        async with self._lock:
            error = (event or {}).get("error") or {}
            error_event_id = str(error.get("event_id") or (event or {}).get("event_id") or "")
            if error_event_id.startswith("cora_response_cancel_"):
                return
            if error_event_id.startswith("cora_response_create_"):
                if self.reserved_response_event_id and error_event_id != self.reserved_response_event_id:
                    return
                self.response_reserved = False
                self.reserved_response_event_id = None
            elif self.response_active or self.response_reserved:
                return
            self.auto_response_expected = False
            await self._dispatch_locked()

    async def cancel_active(self, response_id: Optional[str] = None) -> None:
        async with self._lock:
            target = response_id or self.active_response_id
            if not target and not self.response_reserved:
                return
            payload: dict[str, Any] = {"type": "response.cancel"}
            payload["event_id"] = self._next_event_id("response_cancel")
            if target:
                payload["response_id"] = target
            await self._send_openai(payload)


def _task_event_response(event: str, payload: dict[str, Any]) -> Optional[dict[str, Any]]:
    if event == "subgoal_started":
        return None
    if event == "subgoal_completed" and payload.get("terminal") is True:
        return None
    if event == "task_completed" and payload.get("response_required") is False:
        return None
    if event == "task_waiting_user":
        question = str(payload.get("question") or "").strip()
        return {
            "type": "response.create",
            "response": {
                "tool_choice": "none",
                "instructions": f"Ask exactly this question and say nothing else: {question}",
            },
        }
    progress_facts = {
        "summary": str(payload.get("summary") or "").strip(),
        "next_objective": payload.get("next_objective"),
        "completed_subgoals": payload.get("completed_subgoals"),
        "total_subgoals": payload.get("total_subgoals"),
    }
    event_instructions = {
        "task_started": (
            "Give one brief, natural first-person acknowledgement that you are handling the user's "
            "request now. For example: 'Okay, I'll get right to it.' Never mention tasks, tools, "
            "agents, controllers, workers, routing, or other implementation details."
        ),
        "subgoal_completed": (
            "Give one concise, specific first-person progress update using only these verified facts: "
            f"{dump_json(progress_facts)}. You may phrase the facts naturally, but do not add claims, "
            "counts, or completion details that are not present. Use summary for what you just finished "
            "and next_objective for what you are doing next. Never mention subgoals, "
            "tasks, tools, controllers, IDs, revisions, or raw field names."
        ),
        "task_completed": (
            (
                "Speak the exact user-facing answer in the latest controller event's payload.text faithfully. "
                "Do not replace it with a short status such as 'prepared' or 'completed', and do not shorten "
                "detail the user requested. Do not read source URLs aloud. Never mention tasks, tools, agents, "
                "controllers, or workers. Preserve prepared-not-sent wording."
            ) if str(payload.get("text") or "").strip() else (
                "Give one concise, natural first-person completion update describing the concrete outcome. "
                "Never mention tasks, tools, agents, controllers, or workers. Preserve prepared-not-sent wording."
            )
        ),
        "task_failed": (
            "Speak the user-facing failure explanation in the latest controller event's payload.text "
            "faithfully, then wait for direction. Never mention internal tools, agents, controllers, "
            "workers, revisions, or subgoals."
        ),
        "task_cancelled": (
            "Briefly confirm in natural language that you stopped the requested work. Never mention "
            "internal tools, agents, controllers, workers, or task mechanics."
        ),
    }
    return {
        "type": "response.create",
        "response": {
            "tool_choice": "none",
            "instructions": event_instructions.get(
                event,
                "Give one concise, natural first-person update from the latest controller event. "
                "Never mention tasks, tools, agents, controllers, workers, revisions, or subgoals. "
                "Preserve prepared-not-sent wording.",
            ),
        },
    }


@app.websocket("/ws/realtime")
async def realtime_proxy(ws: WebSocket):
    await ws.accept()
    browser_send_lock = asyncio.Lock()
    openai_send_lock = asyncio.Lock()
    pending_tool_names: dict[str, str] = {}

    async def send_browser(payload: dict[str, Any]):
        async with browser_send_lock:
            await ws.send_json(payload)

    try:
        openai_ws = await _connect_openai_ws(OPENAI_REALTIME_URL)
        async def send_openai(payload: dict[str, Any]):
            async with openai_send_lock:
                await openai_ws.send(json.dumps(payload))
        response_coordinator = RealtimeResponseCoordinator(send_openai)
        await send_openai(_realtime_session_update())
        info_print("[ws] connected to OpenAI Realtime")
    except Exception as e:
        await send_browser({"type": "error", "message": f"failed to connect/configure OpenAI: {e}"})
        try: await ws.close()
        except Exception: pass
        return

    async def client_to_openai():
        try:
            async for message in ws.iter_text():
                try:
                    msg = json.loads(message)
                except Exception:
                    continue
                mtype = msg.get("type")
                if mtype == "client_ready":
                    await send_browser({"type": "session_ready", "model": OPENAI_REALTIME_MODEL})
                    continue
                if mtype == "ping":
                    await send_browser({"type": "pong", "at": msg.get("at")})
                    continue
                if mtype == "audio_start":
                    await send_openai({"type": "input_audio_buffer.clear"})
                    continue
                if mtype == "audio":
                    audio_b64 = msg.get("data", "")
                    norm = _strict_base64_normalize(audio_b64)
                    if not norm:
                        continue
                    await send_openai({
                        "type": "input_audio_buffer.append",
                        "audio": norm,
                    })
                    continue
                if mtype == "audio_stop":
                    await send_openai({"type": "input_audio_buffer.commit"})
                    await response_coordinator.queue_user_response()
                    continue
                if mtype == "text":
                    text = str(msg.get("text") or "").strip()
                    if not text:
                        continue
                    await send_openai({
                        "type": "conversation.item.create",
                        "item": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]},
                    })
                    await response_coordinator.queue_user_response()
                    continue
                if mtype == "tool_result":
                    call_id = str(msg.get("call_id") or "").strip()
                    if not call_id:
                        continue
                    tool_name = pending_tool_names.pop(call_id, "")
                    await send_openai({
                        "type": "conversation.item.create",
                        "item": {"type": "function_call_output", "call_id": call_id, "output": dump_json(msg.get("output"))},
                    })
                    response_kind = (
                        "status_mutation"
                        if tool_name in {"get_managed_task_status", "mutate_managed_task", "cancel_managed_task"}
                        else "acknowledgement"
                        if tool_name in {"start_managed_task", "upsert_user_memory", "delete_user_memory"}
                        else "user_turn"
                    )
                    await response_coordinator.queue_user_response(kind=response_kind)
                    continue
                if mtype == "task_event":
                    event = str(msg.get("event") or "")
                    task_id = str(msg.get("task_id") or "")
                    state_revision = msg.get("state_revision")
                    payload = msg.get("payload") if isinstance(msg.get("payload"), dict) else {}
                    accepted = await response_coordinator.accept_task_event(task_id, state_revision, event)
                    if not accepted:
                        continue
                    compact = {
                        "task_id": task_id,
                        "state_revision": state_revision,
                        "event": event,
                        "payload": payload,
                    }
                    await send_openai({
                        "type": "conversation.item.create",
                        "item": {"type": "message", "role": "system", "content": [{"type": "input_text", "text": f"CONTROLLER_TASK_EVENT:\n{dump_json(compact)}"}]},
                    })
                    if msg.get("suppress_response") is True:
                        continue
                    response_event = _task_event_response(event, payload)
                    await response_coordinator.queue_task_response(
                        task_id=task_id,
                        state_revision=state_revision,
                        event=event,
                        response_event=response_event,
                    )
                    continue
                if mtype == "response_cancel":
                    response_id = str(msg.get("response_id") or "").strip() or None
                    await response_coordinator.cancel_active(response_id)
                    item_id = str(msg.get("item_id") or "").strip()
                    audio_end_ms = msg.get("audio_end_ms")
                    content_index = msg.get("content_index", 0)
                    if item_id and isinstance(audio_end_ms, (int, float)) and audio_end_ms >= 0:
                        await send_openai({
                            "type": "conversation.item.truncate",
                            "item_id": item_id,
                            "content_index": int(content_index) if isinstance(content_index, (int, float)) else 0,
                            "audio_end_ms": int(audio_end_ms),
                        })
                    continue
        except WebSocketDisconnect:
            info_print("[ws] client disconnected")
        except Exception as e:
            info_print(f"[ws] client_to_openai error: {e}")


    async def openai_to_client():
        try:
            async for message in openai_ws:
                try:
                    evt = json.loads(message)
                except Exception:
                    continue


                etype = evt.get("type", "")
                if etype == "session.updated":
                    await send_browser({"type": "session_ready", "model": OPENAI_REALTIME_MODEL})
                    continue
                if etype == "conversation.item.input_audio_transcription.delta":
                    delta = evt.get("delta", "") or ""
                    if delta:
                        await send_browser({"type": "input_transcript_delta", "text": delta})
                    continue
                if etype == "conversation.item.input_audio_transcription.completed":
                    final_text = evt.get("transcript", "") or ""
                    await send_browser({"type": "input_transcript_done", "text": final_text})
                    continue
                if etype == "input_audio_buffer.speech_started":
                    await response_coordinator.on_user_speech_started()
                    await send_browser({"type": "speech_started"})
                    continue
                if etype == "input_audio_buffer.speech_stopped":
                    await response_coordinator.on_user_speech_stopped()
                    await send_browser({"type": "speech_stopped"})
                    continue
                if etype == "response.created":
                    response = evt.get("response") or {}
                    await response_coordinator.on_response_created(response)
                    await send_browser({
                        "type": "response_created",
                        "response_id": response.get("id"),
                        "metadata": response.get("metadata") or {},
                    })
                    continue
                if etype == "response.output_audio.delta":
                    await send_browser({
                        "type": "output_audio_delta",
                        "data": evt.get("delta") or "",
                        "response_id": evt.get("response_id"),
                        "item_id": evt.get("item_id"),
                        "content_index": evt.get("content_index", 0),
                    })
                    continue
                if etype == "response.output_audio.done":
                    await send_browser({
                        "type": "output_audio_done",
                        "response_id": evt.get("response_id"),
                        "item_id": evt.get("item_id"),
                        "content_index": evt.get("content_index", 0),
                    })
                    continue
                if etype in {"response.output_audio_transcript.delta", "response.output_text.delta"}:
                    await send_browser({
                        "type": "output_text_delta",
                        "text": evt.get("delta") or "",
                        "response_id": evt.get("response_id"),
                        "item_id": evt.get("item_id"),
                        "content_index": evt.get("content_index", 0),
                    })
                    continue
                if etype in {"response.output_audio_transcript.done", "response.output_text.done"}:
                    await send_browser({
                        "type": "output_text_done",
                        "text": evt.get("transcript") or evt.get("text") or "",
                        "response_id": evt.get("response_id"),
                        "item_id": evt.get("item_id"),
                        "content_index": evt.get("content_index", 0),
                    })
                    continue
                if etype == "response.function_call_arguments.done":
                    call_id = str(evt.get("call_id") or "")
                    if call_id:
                        pending_tool_names[call_id] = str(evt.get("name") or "")
                    await send_browser({
                        "type": "tool_call",
                        "call_id": evt.get("call_id"),
                        "name": evt.get("name"),
                        "arguments": evt.get("arguments") or "{}",
                    })
                    continue
                if etype == "response.done":
                    response = evt.get("response") or {}
                    await response_coordinator.on_response_done(response)
                    await send_browser({
                        "type": "response_done",
                        "response_id": response.get("id"),
                        "status": response.get("status"),
                        "metadata": response.get("metadata") or {},
                    })
                    continue
                if etype == "error":
                    await response_coordinator.on_error(evt)
                    err = evt.get("error", {}) or {}
                    try:
                        info_print(f"[ws] openai error: {err.get('message', 'OpenAI error')}")
                    except Exception:
                        pass
                    try:
                        await send_browser({"type": "error", "message": err.get("message", "OpenAI error")})
                    except Exception:
                        pass
                    continue


        except Exception as e:
            info_print(f"[ws] openai_to_client error: {e}")


    async def server_keepalive():
        try:
            while True:
                await asyncio.sleep(20)
                await send_browser({"type": "keepalive", "at": time.time()})
        except asyncio.CancelledError:
            return


    t1 = asyncio.create_task(client_to_openai())
    t2 = asyncio.create_task(openai_to_client())
    t3 = asyncio.create_task(server_keepalive())
    _done, pending = await asyncio.wait({t1, t2, t3}, return_when=asyncio.FIRST_COMPLETED)
    for t in pending:
        t.cancel()


    try: await openai_ws.close()
    except Exception: pass
    try: await ws.close()
    except Exception: pass
    info_print("[ws] closed")



