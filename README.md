# TaskRouter Agent

**TaskRouter Agent** is a Node.js + Express web application with a plain HTML/CSS/JS accessible frontend that breaks a user's goal into 3–5 structured steps, routes each step to the right tool and Gemini model tier, executes steps sequentially while passing prior results forward, and streams live status updates to the UI.

## Features

- **Structured JSON Planner**: Calls the Gemini API with a JSON response schema (`3–5` sequential steps) assigning each step to `search`, `writer`, or `summarizer` with rationale.
- **3 Specialized Tools**:
  - `search`: Uses Gemini with built-in **Google Search grounding** (`googleSearch`) and returns verified web citations and search queries.
  - `summarizer`: Synthesizes and distills accumulated context into key takeaways.
  - `writer`: Drafts structured, high-quality final deliverables.
- **Multi-Model Gemini Layer**:
  - `FAST_MODEL` (`gemini-3.5-flash-lite` default): Used for `search`, `summarizer`, and default `PLANNER_MODEL`.
  - `QUALITY_MODEL` (`gemini-4-hydrogen` default): Used for `writer`.
  - `PLANNER_MODEL`: Configurable independently; defaults to `FAST_MODEL`.
  - `FALLBACK_MODEL` (`gemini-3.8-flash` default): Secondary Gemini model used automatically when retries fail.
  - Strictly validates that all configured models belong to the `gemini-*` family.
- **Resilience Pipeline**: On any model call failure or rate limit (`429`), TaskRouter Agent:
  1. Retries once on the primary model.
  2. Falls back to `FALLBACK_MODEL`.
  3. Re-plans remaining work if the step is still failing (up to `MAX_REPLANS`), preserving outputs from already completed steps.
- **Live SSE Streaming UI**: Streams step statuses (`pending`, `running`, `done`, `failed`), the tool picked, the model used, and the routing/fallback rationale (`why`).
- **Accessible High-Contrast Interface**: Built with semantic HTML landmarks, ARIA labels and live regions, keyboard navigation (`Tab`, `Ctrl/Cmd+Enter` submit, `↑`/`↓`/`Home`/`End` across step toggles), and WCAG-friendly high-contrast colors.
- **Minimal Dependencies**: Only `express` and `@google/genai`, using Node's built-in `node --test` runner.

## Quick Start

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure environment variables**:
   Copy `.env.example` to `.env` and add your Gemini API key:
   ```bash
   cp .env.example .env
   ```
   > **Note:** Never commit `.env` to version control (`.env` is listed in `.gitignore`).

3. **Start the server**:
   ```bash
   npm start
   ```
   Open [http://localhost:3000](http://localhost:3000) in your browser.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Gemini Developer API key from Google AI Studio |
| `FAST_MODEL` | `gemini-3.5-flash-lite` | Fast Gemini model used for `search` and `summarizer` |
| `PLANNER_MODEL` | *(inherits `FAST_MODEL`)* | Gemini model used for structured JSON planning |
| `QUALITY_MODEL` | `gemini-4-hydrogen` | Higher-capability Gemini model used for `writer` |
| `FALLBACK_MODEL` | `gemini-3.8-flash` | Gemini fallback model tried after one retry fails |
| `PORT` | `3000` | HTTP port for Express server |
| `MAX_GOAL_LENGTH` | `500` | Maximum allowed goal length in characters |
| `MAX_REPLANS` | `2` | Maximum re-plan recovery attempts per run |
| `STEP_RETRY_DELAY_MS` | `400` | Delay in milliseconds before retrying a failed call |

## Running Unit Tests

All tests use Node's built-in test runner (`node --test`) with mocked Gemini calls (no network or API key required):

```bash
npm test
```

Test coverage includes:
- Configuration, env loading, Gemini-only validation, and goal input validation ([test/config.test.js](test/config.test.js))
- Structured JSON planner parsing, fence stripping, step count enforcement, and re-planning ([test/planner.test.js](test/planner.test.js))
- Tool routing and multi-model routing (`FAST_MODEL` vs `QUALITY_MODEL` vs `PLANNER_MODEL`) ([test/router.test.js](test/router.test.js))
- Sequential execution, Google Search grounding flag, retry-once, fallback, and re-plan recovery ([test/runner.test.js](test/runner.test.js))
- Express HTTP validation, secret safety, and SSE streaming ([test/server.test.js](test/server.test.js))

## API Endpoints

- `GET /api/health` — Returns `{ "ok": true }`.
- `GET /api/config` — Returns active model names, input limits, and whether `GEMINI_API_KEY` is configured (never exposes the key).
- `POST /api/run` — Accepts `{ "goal": "..." }`, validates input length (`400` on invalid input), and streams Server-Sent Events (`planning_started`, `plan_created`, `step_updated`, `replan_started`, `replan_created`, `run_completed`).
