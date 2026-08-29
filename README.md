# Cora Realtime 2.1 Browser Agent

Cora is an MV3 browser extension with a FastAPI relay. GPT Realtime handles live audio, typed conversation, and tool routing; the extension controller remains the owner of managed `TaskState`.

## Local setup

1. Create a virtual environment and install `requirements.txt`.
2. Copy `.env.example` to `.env` and provide `OPENAI_API_KEY`. The defaults use GPT-5.6 Terra for orchestration, GPT-5.6 Luna for browser work, and GPT-Realtime-2.1 mini for live conversation.
3. Start the relay with `uvicorn server:app --host 127.0.0.1 --port 8000`.
4. Load this directory as an unpacked extension in Chromium.

The extension retains `<all_urls>` and `storage` because the generic browser worker observes arbitrary sites and personalization is stored locally. Gmail and Calendar profiles only open prepared review forms; Cora never submits them.

## Runtime reliability

FastAPI retries malformed orchestrator/worker structured output once, then returns a stable
`model_contract_failed` error. OpenAI authentication, permission, rate-limit, timeout, connection,
and upstream failures retain distinct HTTP statuses and error codes. The extension retries only
transient categories; authentication, permission, and exhausted contract errors stop immediately
with an actionable task failure. Stale worker results created before a user interruption are
discarded without consuming a failure attempt.

The OpenAI client reads and caches `OPENAI_API_KEY` when the first API request is made. After changing
the key or model environment variables, stop and restart Uvicorn. Use either the shell environment
or `.env` consistently so an older shell value does not unexpectedly take precedence.

## Tests

Run deterministic tests with:

```powershell
npm test
python -m unittest discover -s tests -p "test_*.py" -v
```

The serial Playwright project is opt-in because it uses live OpenAI and a dedicated persistent Chromium profile:

```powershell
$env:CORA_E2E_LIVE="1"
$env:CORA_E2E_USER_DATA_DIR="C:\path\to\dedicated-cora-profile"
$env:OPENAI_API_KEY="..."
$env:ORCHESTRATOR_MODEL="gpt-5.6-terra"
$env:WORKER_MODEL="gpt-5.6-luna"
$env:OPENAI_REALTIME_MODEL="gpt-realtime-2.1-mini"
npm run test:live
```

Do not use a normal browsing profile, and never commit the dedicated profile or credentials. The live preflight fails if the profile is not already signed into Google. Failure artifacts include Playwright traces and screenshots.
