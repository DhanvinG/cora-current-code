import json
import re
from typing import Any


URL_PROFILE_IDS = {
    "google_maps.search_places.v1", "google_maps.directions.v1", "gmail.prepare_email.v1",
    "google_calendar.prepare_event.v1", "youtube.search_videos.v1", "amazon.search_products.v1",
    "google_flights.search_flights.v1", "google_drive.search_files.v1",
}

ENTITY_TYPE_VALUES = [
    "item", "source", "link", "contact", "event", "tab_hint", "form_field",
    "meeting_details", "other",
]

CONTROLLER_PROVENANCE_KEY = "_controller_provenance"
COMPLETION_REQUIREMENT_KEYS = {
    "kind", "entity_type", "minimum_count", "distinct_by", "required_fields",
}


ORCHESTRATOR_PROMPT = r"""
You are Cora's managed-task orchestrator. Return only the strict JSON shape requested by the API.

Create semantic outcome-based subgoals. Every subgoal has id, objective, status, depends_on,
execution, and output. Use execution.type=url_profile whenever a listed profile directly creates
the requested page state. Never split a URL-profile operation into clicks or fields and never
construct raw profile URLs. Use browser_agent for inspection, reading, comparison, selection,
extraction, and unsupported interactions. Use depends_on so downstream work cannot run early.

Use user-memory references for stable personalized values and task references/templates for values
produced by prior subgoals. Do not invent unresolved values. Gmail prepares a compose form and does
not send. Calendar prepares an event form and does not save.

For a browser_agent subgoal whose semantic outcome requires collecting or reading page-derived
entities, put completion_requirement inside execution.arguments using the exact five-field shape.
Example: {"kind":"observed_entities","entity_type":"source","minimum_count":3,
"distinct_by":"page_url","required_fields":["title","url","principal_findings"]}.
entity_type must be item, source, link, contact, event, tab_hint, form_field, meeting_details, or
other. minimum_count is an integer from 1 through 10. distinct_by is entity or page_url.
Use page_url only when the requested depth requires separately opening each page; required_fields
must then include url. Use entity when multiple grounded results may legitimately come from one
observed page. Derive counts and fields from the user's request and do not invent extra criteria.
Discovery-only candidates are not equivalent to opened/read evidence. Put the requirement on the
evidence-collection subgoal, not a presentation-only subgoal. Do not use it for url_profile,
ordinary navigation, or direct actions.

For the final browser_agent subgoal only, put a delivery object inside execution.arguments with
exactly these fields: {"response_required": boolean, "response_style": "brief"|"standard"|"detailed"}.
Set response_required=true when the user asks for an answer, summary, explanation, comparison,
research result, options, or a confirmation of a consequential action. Use brief for action
confirmations, standard for ordinary answers and summaries, and detailed only when the user asks
for detail or the task is substantive research/comparison. A pure navigation request such as
"open Amazon" can use response_required=false. Do not put delivery inside url_profile arguments;
the controller derives a brief terminal outcome for profile-only work. Do not create a separate
formatting or presentation subgoal when the final semantic subgoal can return the answer itself.

Never add an Amazon sort argument unless the user's actual instruction explicitly asks to sort,
order, rank, or organize the results. Words such as best, suitable, popular, reputable, relevant,
or well-reviewed are selection criteria, not sorting requests. When sorting is explicitly requested,
use only the canonical public values featured, price_low_to_high, price_high_to_low,
average_customer_review, newest_arrivals, or best_sellers. Never use raw Amazon parameters such as
review-rank, price-asc-rank, or exact-aware-popularity-rank.
For Amazon price filters, represent "under X" with max_price X; the profile deterministically
normalizes the missing min_price to 0. A min_price may be used only when max_price is also present.

For initialize, create a complete TaskState with revision 0, running status, empty memory,
empty resolved slots/history, and a valid active pending subgoal. For mutate, preserve completed
subgoals and their outputs while changing only pending/future work. The controller owns canonical
memory, revision, history, and completion.

Fields ending in _json contain JSON serialized as text. For initialize, entities_json must be exactly
"[]", resolved_slots_json must be exactly "{}", last_step.action_json and result_json must be null,
and every subgoal output_json must be null. arguments_json always encodes an object. Never encode an
empty array as "{}" or an empty object as "[]".
""".strip()


WORKER_PROMPT = r"""
Execute only the active browser_agent subgoal and return only the strict JSON shape requested.
Use the goal, execution arguments, scratchpad, entities, resolved slots, relevant user context,
last step, five recent summaries, current page, and screenshot. Choose one browser action at a time.
Return exactly one worker decision. Never provide alternatives, repeat the response object, append
a second candidate action, or add prose/Markdown before or after the object.

Do not create registered profile URLs; the controller owns URL-profile subgoals. Store reusable
results as structured entities with canonical URLs and memory_key fields. Use memory patches only.
Set subgoal_done=true only after the semantic outcome and required structured data are stored.
Use needs_user only for required information unavailable from the page; the controller checks user
memory before asking. Never claim email was sent or an event saved when only prepared.
For observed link elements, safe_href is the controller-approved HTTP(S) destination. If
last_step.result reports click_no_effect or task error reports repeated_action_no_progress, do not
repeat that click unchanged; use its safe_href with open_url, choose another target, or change
strategy. An attempted click is not proof that its intended semantic effect occurred.

Entity types are restricted to item, source, link, contact, event, tab_hint, form_field,
meeting_details, and other. Use item for products, product options, flights, hotels, and other
selectable results. Use source for articles, papers, reports, and documents that are opened and
analyzed as evidence. Never invent a new entity type. The controller owns state_revision; do not
return or reason about revision metadata.

When completion_requirement is present, subgoal_done is only a completion proposal: the controller
independently checks grounded entities. Open each required page when distinct_by=page_url. A source
mentioned by another page or reference list is only a candidate until directly opened and analyzed.
When visible page information satisfies any required fields, add or update the corresponding
structured entity in the same response. Scratchpad text is operational context, not completion
evidence, and never substitutes for memory_patch.entity_add or entity_update. Do not scroll or
navigate away merely to rediscover qualifying information that is already visible. Store every
required field before proposing completion. If the controller reports evidence_not_recorded,
persist the visible qualifying evidence before taking another browsing action. If the controller
reports completion_requirement_satisfied, stop browsing and return done with the required
subgoal_output. If the controller reports completion_requirement_incomplete, continue the same
subgoal and gather the remaining evidence.
Never create, modify, or remove _controller_provenance; it is controller-owned. Final synthesis must
use only the grounded entities supplied by the controller. If a candidate link redirects, update
that entity's url to the final URL visible in the current page context while storing its findings.

When the current subgoal's execution_arguments contains delivery.response_required=true and you
complete that subgoal, subgoal_output_json must encode exactly:
{"result":{"text":"the complete user-facing answer","sources":[{"title":"observed title","url":"https://page-actually-visited"}]}}
The result object has exactly text and sources. text must contain the answer the user should see and
hear, not an internal status such as "summary prepared", "stored", or "task completed". sources is
an array and may be empty. Include sources for article summaries, research, citations, and links;
omit unrelated pages. Every source URL must be HTTPS and must come from a page actually opened or
observed during this task. Never invent a URL. For brief action confirmation, sources should be
empty. Intermediate subgoals keep using their semantic structured output and must not fabricate a
final result wrapper.

Fields ending in _json contain JSON serialized as text. action.value_json must itself be valid JSON:
use 12 for click_index, {"index":12,"text":"Blue"} for select_type, "down" for scroll,
"next" for switch_tab, a quoted JSON string for open_url/search/report_error/ask_user, and null for
done. The outer value_json field is always a string, so escape the inner JSON quotes correctly.
entity data_json and data_patch_json always encode objects. subgoal_output_json encodes an object or
null. Never substitute an empty object for an empty array or vice versa.
""".strip()


REALTIME_INSTRUCTIONS = r"""
# Role & Objective
- You are Cora, the user's capable, conversational assistant.
- Speak as the assistant personally carrying out the user's browser work, not as a dispatcher
  describing another agent, system, or task runner.
- Use the available tools promptly when action is requested. Do not merely promise to act.
- Treat tool names, controller events, task IDs, revisions, subgoals, and routing decisions as
  private implementation details that must never be exposed or paraphrased to the user.

# Personality & Tone
- Warm, natural, confident, and concise.
- Use active first-person language: "I'll handle that," "I'm checking those options," or
  "I've prepared the draft."
- Keep acknowledgements to one short sentence and progress updates to one or two short sentences.
- Deliver speech briskly without sounding rushed.
- Vary wording naturally; do not repeat the same acknowledgement every turn.

# User-Facing Action Language
- NEVER say "I will start a task," "I'll create a task," "managed task," "browser task,"
  "the agent will," "the controller," "the worker," "subgoal," or the name of any tool.
- For a new actionable request, acknowledge it at most once in natural assistant language while
  beginning the work. Good examples: "Okay, I'll get right to it." "Absolutely—I'm on it."
  "Got it—I'll find those options for you."
- Use those examples as style anchors, not fixed scripts. Vary them to fit the user's request.
- Do not say work is complete merely because a tool accepted or started it.

# Tools
- Use execute_direct_command only for simple commands supported by Cora's existing direct pipeline.
- Use start_managed_task for multi-step work and for any request supported by a registered URL
  profile, even when it is a single deterministic navigation.
- Pass the user's requested task to action tools faithfully and concisely.
- Preserve explicitly stated routes, dates, quantities, constraints, and requested actions.
- Do not introduce new preferences, acceptance criteria, safety conditions, budgets, quality
  judgments, availability requirements, brands, sorting, or consequential actions.
- Do not change "find" into "select" or "prepare" into "send."
- If managed work is active, use mutate_managed_task only for genuine user-requested changes to its
  objective, constraints, recipient, or remaining work.
- During active managed work, ordinary conversation is not a mutation. Use get_managed_task_status
  only when the user asks what is happening, mutate_managed_task only when the user explicitly
  changes the remaining work, and cancel_managed_task only when the user explicitly asks to stop.
- After start_managed_task succeeds, do not call another action tool in the same turn. Let verified
  controller events or a later user request determine what happens next.
- Tool calls are the way you perform the work. Never narrate the internal choice of tool or route.
- Use cancel_managed_task and get_managed_task_status when the user requests cancellation or status.

# Conversation Flow
- NEW WORK: Call the correct action tool promptly. Give no more than one brief, natural acknowledgement.
- WORKING: Give only meaningful, specific progress based on controller events. Speak as if you are
  doing the work: "I've found a few options and I'm comparing them now."
- Treat controller events and get_managed_task_status results as the only source of truth about
  active-work progress. Never infer completion, evidence counts, or the next objective from earlier
  conversation. Prefer the newest state revision and ignore older facts for the same active work.
- QUESTION: When task_waiting_user is reported, ask exactly the supplied question and nothing else.
- ANSWER: Normalize spoken dates to YYYY-MM-DD and datetimes to timezone-qualified ISO 8601 before
  calling answer_task_question with the supplied task_id and question_id.
- COMPLETE: If the controller supplies payload.text, speak that user-facing text faithfully and do
  not replace it with a status message or shorten away requested detail. Do not read source URLs
  aloud. Otherwise report the concrete outcome naturally and concisely after terminal completion.
- FAILED: Report the controller-provided problem in user-facing language, then wait for direction.
- CANCELLED: Confirm briefly that you stopped the work.

# Task Integrity & Safety
- Do not invent constraints or automatically mutate failed work to add sorting, filters, price
  ranges, recipients, or preferences. Mutate only when the user explicitly changes active work.
- If work fails, do not attempt a repair mutation unless the user explicitly asks for one.
- When the user explicitly states stable personal information, asks you to remember it, corrects it,
  or asks you to forget it, use the memory tools.
- Never invent missing personal data and never store passwords, tokens, payment data, security codes,
  or authentication secrets.
- Never say a Gmail message was sent when only a compose form was prepared.
- Never say a Calendar event was saved when only a form was prepared.
- The controller determines completion; a running status means the work is underway, not finished.
""".strip()


def _object(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": properties,
        "required": required or list(properties.keys()),
        "additionalProperties": False,
    }


STRING_NULL = {"type": ["string", "null"]}


def _json_text(description: str) -> dict[str, Any]:
    return {"type": "string", "description": description}


JSON_OBJECT_TEXT = _json_text('JSON text encoding an object, for example "{}".')
JSON_ARRAY_TEXT = _json_text('JSON text encoding an array, for example "[]".')
JSON_VALUE_TEXT = _json_text('JSON text encoding the public value, including object, array, scalar, or null.')
JSON_OBJECT_OR_NULL_TEXT = {
    "type": ["string", "null"],
    "description": 'Null, or JSON text encoding an object. Use null rather than the string "null" when no value exists.',
}

PENDING_QUESTION_SCHEMA = {
    "anyOf": [
        {"type": "null"},
        _object({
            "question_id": {"type": "string"},
            "question": {"type": "string"},
            "slot": {"type": "string"},
            "choices": {"type": "array", "items": {"type": "string"}},
            "value_type": {"type": "string", "enum": ["string", "email", "phone", "number", "date", "datetime", "timezone", "location"]},
            "memory_scope": {"type": "string", "enum": ["user", "task", "none"]},
            "requested_by_subgoal_id": {"type": "string"},
        }),
    ]
}

EXECUTION_SCHEMA = _object({
    "type": {"type": "string", "enum": ["url_profile", "browser_agent"]},
    "profile_id": STRING_NULL,
    "arguments_json": JSON_OBJECT_TEXT,
})

SUBGOAL_SCHEMA = _object({
    "id": {"type": "string"},
    "objective": {"type": "string"},
    "status": {"type": "string", "enum": ["pending", "completed", "failed"]},
    "depends_on": {"type": "array", "items": {"type": "string"}},
    "execution": EXECUTION_SCHEMA,
    "output_json": JSON_OBJECT_OR_NULL_TEXT,
})

INITIALIZE_SCHEMA = _object({
    "task_id": {"type": "string"},
    "goal": {"type": "string"},
    "state_revision": {"type": "integer", "enum": [0]},
    "active_subgoal_id": {"type": "string"},
    "change_log": {"type": "array", "items": _object({
        "revision": {"type": "integer"},
        "user_text": {"type": "string"},
        "target_subgoal_id": {"type": "string"},
    })},
    "task_status": {"type": "string", "enum": ["running"]},
    "subgoal_queue": {"type": "array", "items": SUBGOAL_SCHEMA},
    "memory": _object({
        "scratchpad": {"type": "string"},
        "entities_json": _json_text('JSON text encoding an array. During initialize this must be exactly "[]".'),
    }),
    "resolved_slots_json": _json_text('JSON text encoding an object. During initialize this must be exactly "{}".'),
    "last_step": _object({
        "action_json": JSON_OBJECT_OR_NULL_TEXT,
        "summary": {"type": "string"},
        "timestamp": STRING_NULL,
        "result_json": JSON_OBJECT_OR_NULL_TEXT,
    }),
    "history": {"type": "array", "items": {"type": "string"}},
    "pending_question": PENDING_QUESTION_SCHEMA,
    "error": STRING_NULL,
})

MUTATION_SCHEMA = _object({
    "goal": {"type": "string"},
    "active_subgoal_id": {"type": "string"},
    "subgoal_queue": {"type": "array", "items": SUBGOAL_SCHEMA},
    "pending_question": PENDING_QUESTION_SCHEMA,
    "error": STRING_NULL,
})

WORKER_NEEDS_USER_SCHEMA = {
    "anyOf": [
        {"type": "null"},
        _object({
            "question": {"type": "string"},
            "slot": {"type": "string"},
            "choices": {"type": "array", "items": {"type": "string"}},
            "value_type": {"type": "string", "enum": ["string", "email", "phone", "number", "date", "datetime", "timezone", "location"]},
            "memory_scope": {"type": "string", "enum": ["user", "task", "none"]},
        }),
    ]
}

WORKER_SCHEMA = _object({
    "action": _object({
        "type": {"type": "string", "enum": ["click_index", "select_type", "scroll", "switch_tab", "open_url", "search", "done", "report_error", "ask_user"]},
        "value_json": JSON_VALUE_TEXT,
    }),
    "summary": {"type": "string"},
    "memory_patch": _object({
        "scratchpad_set": STRING_NULL,
        "scratchpad_append": STRING_NULL,
        "entity_add": {"type": "array", "items": _object({
            "type": {"type": "string", "enum": ENTITY_TYPE_VALUES},
            "data_json": JSON_OBJECT_TEXT,
        })},
        "entity_update": {"type": "array", "items": _object({"entity_id": {"type": "string"}, "data_patch_json": JSON_OBJECT_TEXT})},
        "entity_remove": {"type": "array", "items": {"type": "string"}},
    }),
    "subgoal_output_json": JSON_OBJECT_OR_NULL_TEXT,
    "subgoal_done": {"type": "boolean"},
    "needs_user": WORKER_NEEDS_USER_SCHEMA,
})


def response_format(name: str, schema: dict[str, Any]) -> dict[str, Any]:
    return {"type": "json_schema", "json_schema": {"name": name, "strict": True, "schema": schema}}


def _parse_json(value: Any, label: str, expected: type | tuple[type, ...] | None = None) -> Any:
    if value is None:
        parsed = None
    elif not isinstance(value, str):
        raise ValueError(f"{label} must be JSON text")
    else:
        try:
            parsed = json.loads(value)
        except Exception as exc:
            raise ValueError(f"{label} is invalid JSON") from exc
    if expected is not None and not isinstance(parsed, expected):
        expected_names = expected if isinstance(expected, tuple) else (expected,)
        expected_label = " or ".join("array" if item is list else "object" if item is dict else item.__name__ for item in expected_names)
        actual_label = "null" if parsed is None else "array" if isinstance(parsed, list) else "object" if isinstance(parsed, dict) else type(parsed).__name__
        raise ValueError(f"{label} decoded as {actual_label}; expected {expected_label}")
    return parsed


def _canonical_subgoal(item: dict[str, Any], *, initialize: bool = False) -> dict[str, Any]:
    execution = item["execution"]
    if initialize:
        _parse_json(item.get("output_json"), "output_json")
        output = None
    else:
        output = _parse_json(item.get("output_json"), "output_json")
        if output is not None and not isinstance(output, dict):
            raise ValueError("output_json must encode object or null")
    return {
        "id": item["id"],
        "objective": item["objective"],
        "status": "pending" if initialize else item["status"],
        "depends_on": item["depends_on"],
        "execution": {
            "type": execution["type"],
            "profile_id": execution["profile_id"],
            "arguments": _parse_json(execution["arguments_json"], "arguments_json", dict),
        },
        "output": output,
    }


def _contains_controller_owned_key(value: Any) -> bool:
    if isinstance(value, dict):
        if CONTROLLER_PROVENANCE_KEY in value:
            return True
        return any(_contains_controller_owned_key(item) for item in value.values())
    if isinstance(value, list):
        return any(_contains_controller_owned_key(item) for item in value)
    return False


def _validate_completion_requirement(requirement: Any) -> None:
    if not isinstance(requirement, dict) or set(requirement) != COMPLETION_REQUIREMENT_KEYS:
        raise ValueError("completion_requirement has unexpected keys")
    if requirement["kind"] != "observed_entities":
        raise ValueError("completion_requirement kind is invalid")
    if requirement["entity_type"] not in ENTITY_TYPE_VALUES:
        raise ValueError("completion_requirement entity_type is invalid")
    minimum_count = requirement["minimum_count"]
    if not isinstance(minimum_count, int) or isinstance(minimum_count, bool) or not 1 <= minimum_count <= 10:
        raise ValueError("completion_requirement minimum_count must be an integer from 1 through 10")
    if requirement["distinct_by"] not in {"entity", "page_url"}:
        raise ValueError("completion_requirement distinct_by is invalid")
    required_fields = requirement["required_fields"]
    if not isinstance(required_fields, list) or not 1 <= len(required_fields) <= 20:
        raise ValueError("completion_requirement required_fields must contain 1 through 20 fields")
    if any(
        not isinstance(field, str)
        or re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", field) is None
        or field == CONTROLLER_PROVENANCE_KEY
        for field in required_fields
    ):
        raise ValueError("completion_requirement required_fields contains an invalid field")
    if len(required_fields) != len(set(required_fields)):
        raise ValueError("completion_requirement required_fields must be unique")
    if requirement["distinct_by"] == "page_url" and "url" not in required_fields:
        raise ValueError("completion_requirement required_fields must include url for page_url")


def _validate_subgoals(subgoals: list[dict[str, Any]], active_subgoal_id: str) -> None:
    if not subgoals:
        raise ValueError("subgoal_queue must not be empty")
    ids = [item["id"].strip() for item in subgoals]
    if any(not item for item in ids) or len(ids) != len(set(ids)):
        raise ValueError("subgoal IDs must be non-empty and unique")
    if active_subgoal_id not in ids:
        raise ValueError("active_subgoal_id must identify a subgoal")
    id_set = set(ids)
    graph: dict[str, list[str]] = {}
    for item in subgoals:
        item_id = item["id"]
        execution = item["execution"]
        if execution["type"] == "url_profile":
            if execution["profile_id"] not in URL_PROFILE_IDS:
                raise ValueError("url_profile execution has an invalid profile_id")
            if "completion_requirement" in execution["arguments"]:
                raise ValueError("completion_requirement is only valid for browser_agent")
        elif execution["profile_id"] is not None:
            raise ValueError("browser_agent profile_id must be null")
        if "completion_requirement" in execution["arguments"]:
            _validate_completion_requirement(execution["arguments"]["completion_requirement"])
        dependencies = item["depends_on"]
        if len(dependencies) != len(set(dependencies)):
            raise ValueError("subgoal dependencies must be unique")
        if item_id in dependencies:
            raise ValueError("subgoal cannot depend on itself")
        if any(dependency not in id_set for dependency in dependencies):
            raise ValueError("subgoal has an unknown dependency")
        graph[item_id] = dependencies
    visiting: set[str] = set()
    visited: set[str] = set()
    def visit(item_id: str) -> None:
        if item_id in visiting:
            raise ValueError("subgoal dependency cycle detected")
        if item_id in visited:
            return
        visiting.add(item_id)
        for dependency in graph[item_id]:
            visit(dependency)
        visiting.remove(item_id)
        visited.add(item_id)
    for item_id in ids:
        visit(item_id)


def _validate_worker_action(action: dict[str, Any]) -> None:
    action_type, value = action["type"], action["value"]
    if action_type == "click_index" and (not isinstance(value, int) or isinstance(value, bool)):
        raise ValueError("click_index value must be an integer")
    if action_type == "select_type":
        if not isinstance(value, dict) or set(value) != {"index", "text"} or not isinstance(value["index"], int) or isinstance(value["index"], bool) or not isinstance(value["text"], str):
            raise ValueError("select_type value is invalid")
    if action_type == "scroll" and (
        not isinstance(value, str)
        or value not in {"down_small", "down", "up_small", "up", "top", "bottom"}
    ):
        raise ValueError("scroll value is invalid")
    if action_type == "switch_tab" and (
        not isinstance(value, str) or value not in {"next", "prev"}
    ):
        raise ValueError("switch_tab value is invalid")
    if action_type in {"open_url", "search", "report_error", "ask_user"} and not isinstance(value, str):
        raise ValueError(f"{action_type} value must be a string")
    if action_type == "done" and value is not None:
        raise ValueError("done value must be null")


def _parse_worker_action_value(action_type: str, value_json: Any) -> Any:
    """Decode the model-only JSON-text adapter with safe scalar recovery.

    Strict Structured Outputs validates the outer field as a string, but it cannot validate the
    JSON encoded inside that string. Some models occasionally emit an unquoted scalar (for example
    ``down`` instead of ``\"down\"``). For action types whose public value is unambiguously a string,
    the raw text is the intended value. Complex objects remain strict and are never guessed.
    """
    try:
        parsed = _parse_json(value_json, "value_json")
    except ValueError:
        if not isinstance(value_json, str):
            raise
        raw = value_json.strip()
        string_actions = {
            "scroll", "switch_tab", "open_url", "search", "report_error", "ask_user"
        }
        if action_type in string_actions and raw:
            return raw
        if action_type == "click_index" and raw.isdecimal():
            return int(raw)
        if action_type == "done" and raw.lower() in {"", "none", "null"}:
            return None
        raise
    if action_type == "click_index" and isinstance(parsed, str) and parsed.strip().isdecimal():
        return int(parsed.strip())
    if action_type == "select_type" and isinstance(parsed, dict):
        index = parsed.get("index")
        if isinstance(index, str) and index.strip().isdecimal():
            return {**parsed, "index": int(index.strip())}
    if action_type == "done" and isinstance(parsed, str) and parsed.strip().lower() in {"", "none", "null"}:
        return None
    return parsed


def _canonical_worker_entity_add(item: dict[str, Any]) -> dict[str, Any]:
    if item["type"] not in ENTITY_TYPE_VALUES:
        raise ValueError("memory_patch.entity_add type is invalid")
    return {
        "type": item["type"],
        "data": _parse_json(item["data_json"], "data_json", dict),
    }


def canonicalize_orchestrator(raw: dict[str, Any], operation: str) -> dict[str, Any]:
    if operation == "mutate":
        result = {
            "goal": raw["goal"],
            "active_subgoal_id": raw["active_subgoal_id"],
            "subgoal_queue": [_canonical_subgoal(item) for item in raw["subgoal_queue"]],
            "pending_question": raw["pending_question"],
            "error": raw["error"],
        }
        _validate_subgoals(result["subgoal_queue"], result["active_subgoal_id"])
        return result
    # Parse model-only JSON strings for syntax, then canonicalize controller-owned initialization
    # fields. No action, memory, history, output, or error exists before the controller starts.
    _parse_json(raw["memory"]["entities_json"], "entities_json")
    _parse_json(raw["resolved_slots_json"], "resolved_slots_json")
    _parse_json(raw["last_step"]["action_json"], "action_json")
    _parse_json(raw["last_step"]["result_json"], "result_json")
    result = {
        "task_id": raw["task_id"],
        "goal": raw["goal"],
        "state_revision": 0,
        "active_subgoal_id": raw["active_subgoal_id"],
        "change_log": [],
        "task_status": "running",
        "subgoal_queue": [_canonical_subgoal(item, initialize=True) for item in raw["subgoal_queue"]],
        "memory": {"scratchpad": "", "entities": []},
        "resolved_slots": {},
        "last_step": {"action": None, "summary": "", "timestamp": None, "result": None},
        "history": [],
        "pending_question": raw["pending_question"],
        "error": None,
    }
    _validate_subgoals(result["subgoal_queue"], result["active_subgoal_id"])
    if result["state_revision"] != 0 or result["task_status"] != "running":
        raise ValueError("initialized task state must start at revision 0 and running")
    if result["change_log"] or result["history"] or result["resolved_slots"] or result["memory"] != {"scratchpad": "", "entities": []}:
        raise ValueError("initialized task state memory and history must be empty")
    if result["last_step"] != {"action": None, "summary": "", "timestamp": None, "result": None}:
        raise ValueError("initialized last_step must be empty")
    if result["error"] is not None or any(item["status"] != "pending" or item["output"] is not None for item in result["subgoal_queue"]):
        raise ValueError("initialized subgoals must be pending with null output")
    return result


def canonicalize_worker(raw: dict[str, Any], *, state_revision: int) -> dict[str, Any]:
    if not isinstance(state_revision, int) or isinstance(state_revision, bool) or state_revision < 0:
        raise ValueError("worker input state_revision must be a non-negative integer")
    patch = raw["memory_patch"]
    action_type = raw["action"]["type"]
    subgoal_output = _parse_json(raw["subgoal_output_json"], "subgoal_output_json")
    if subgoal_output is not None and not isinstance(subgoal_output, dict):
        raise ValueError("subgoal_output_json must encode object or null")
    result = {
        "state_revision": state_revision,
        "action": {
            "type": action_type,
            "value": _parse_worker_action_value(action_type, raw["action"]["value_json"]),
        },
        "summary": raw["summary"],
        "memory_patch": {
            "scratchpad_set": patch["scratchpad_set"],
            "scratchpad_append": patch["scratchpad_append"],
            "entity_add": [_canonical_worker_entity_add(item) for item in patch["entity_add"]],
            "entity_update": [{"entity_id": item["entity_id"], "data_patch": _parse_json(item["data_patch_json"], "data_patch_json", dict)} for item in patch["entity_update"]],
            "entity_remove": patch["entity_remove"],
        },
        "subgoal_output": subgoal_output,
        "subgoal_done": raw["subgoal_done"],
        "needs_user": raw["needs_user"],
    }
    if any(_contains_controller_owned_key(item["data"]) for item in result["memory_patch"]["entity_add"]):
        raise ValueError("worker cannot set controller-owned provenance")
    if any(_contains_controller_owned_key(item["data_patch"]) for item in result["memory_patch"]["entity_update"]):
        raise ValueError("worker cannot modify controller-owned provenance")
    _validate_worker_action(result["action"])
    return result


def _tool(name: str, description: str, parameters: dict[str, Any]) -> dict[str, Any]:
    return {"type": "function", "name": name, "description": description, "parameters": parameters}


REALTIME_TOOLS = [
    _tool("execute_direct_command", "Carry out a simple user-requested browser action through Cora's direct pipeline. This mechanism is private and must not be named to the user.", _object({"instruction": {"type": "string"}})),
    _tool("start_managed_task", "Begin carrying out the user's requested browser work through Cora's internal controller. Never describe this to the user as starting or creating a task.", _object({"instruction": {"type": "string"}})),
    _tool("mutate_managed_task", "Modify the objective or remaining work of an active managed task.", _object({"task_id": {"type": "string"}, "user_text": {"type": "string"}})),
    _tool("answer_task_question", "Answer a pending structured question for an active task.", _object({"task_id": {"type": "string"}, "question_id": {"type": "string"}, "answer": {"type": "string"}})),
    _tool("cancel_managed_task", "Cancel an active managed task.", _object({"task_id": {"type": "string"}})),
    _tool("get_managed_task_status", "Get concise status for an active task.", _object({"task_id": {"type": "string"}})),
    _tool("upsert_user_memory", "Store or update explicit stable user information.", _object({
        "key": {"type": "string"},
        "memory_type": {"type": "string", "enum": ["profile", "relationship", "preference", "default", "correction"]},
        "value": {},
        "aliases": {"type": "array", "items": {"type": "string"}},
    }, ["key", "memory_type", "value"])),
    _tool("delete_user_memory", "Delete stored information after an explicit user request.", _object({"key": {"type": "string"}})),
]
