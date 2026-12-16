# TODO

## Deferred: durable service-worker background jobs

**Status:** Deferred until after the conversation-archiving, side-by-side translation/interpretation alternatives, and per-question model-selection UI work is complete.

### Current limitation

The service worker currently runs only the raw streaming chat-completion request and relays chunks to the page over a page-owned `MessagePort`. The page still owns prompts, orchestration, parsing, rendering, and all OPFS persistence. The worker keeps no durable job identity, status, or result, and a returning page cannot adopt a completed or interrupted job. A frozen page, discarded page, killed worker, or replaced worker can therefore surface an error or lose completed work when the user returns to the installed mobile PWA.

### Investigation and implementation items

- Give service-worker jobs durable identity, status, and results that a returning page can discover. Let a new page reattach to an in-progress job or collect a completed/interrupted result instead of treating missed messages as failure.
- Investigate passing or registering a completion callback/finalization mechanism with the service worker so relevant data-structure and disk persistence can happen from the worker without moving all page persistence code into `src/sw/` source files. Account for the constraints: functions cannot be transferred through `postMessage`, and a callback tied to a discarded page cannot run. Evaluate serializable handler/job descriptions, shared handler modules, declarative job specs, or equivalent approaches.
- Expand communication from the worker about lifecycle and completion: whether a job was accepted, is running, finished, failed, was cancelled, or was interrupted, plus worker replacement/ownership changes so a returning page can determine what happened accurately.
- Make page-side watchdogs suspend-aware and liveness-based so time spent with the page frozen is not treated as worker failure.
- Cover all LLM-backed section work (including non-streaming word-definition calls where relevant), not only the raw stream, and decide how much orchestration and persistence the worker owns.
- Define retry/resume/partial-result behavior when the worker or OS terminates a job. A killed completion stream cannot generally be resumed mid-generation, so preserve inputs and partial output and support a clean retry.
- Verification scenarios: backgrounding and returning to the PWA, page discard/reload, worker termination, worker update/replacement, lost final message, and partial output recovery.
