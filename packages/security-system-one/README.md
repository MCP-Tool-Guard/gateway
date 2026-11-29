# Built-in System One evaluator

Requests use the version 2 security-check envelope. `intension` is an optional string of at most 32,768 characters. It is required and nonblank for `tool.beforeCall`. Keeping the field optional allows existing metadata and after-call clients to keep using their current envelopes. Legacy before-call clients must add the user's intension. Missing or blank intension deliberately denies with `missing_intension`; the evaluator never falls back to instruction detection or assumes a goal from tool descriptions.

Each provider request contains one question. Metadata and output use their respective configured instruction-detection questions. Before-call uses a separate contribution question with the intension and proposed call, without an instruction-detection question. Contribution at or above the configured threshold approves with `contributes_to_intension`. Otherwise it denies with `no_contribution_to_intension`.

## Decision payloads

All decisions contain `kind: 'security.decision'`, `requestId`, `subjectHash`, `decision`, and `reason`.

- Metadata without detected instructions approves with `no_instructions_detected`.
- Metadata containing instructions denies with `instructions_detected`. If a description exists, the response includes `review`. This is a proposed draft, not approval of the original or automatic authorization to replace it. A client must explicitly apply the draft and submit the changed metadata for a new check. Instructions in fields other than the description still deny.
- After-call first validates supported structure and screens the complete result. A safe aggregate approves unchanged with `no_instructions_detected`, without key, field, or sentence scans. An unsafe aggregate approves only after successful sanitization, with `reason: 'sanitized'`, `sanitizedResult`, and `reviews`. `sanitizedResult` replaces the original result, rather than merging into it. It may be an empty string, null, a number, an array, or an object. Empty sanitized text is intentional.
- Provider errors, malformed responses, unsafe keys, unsupported result content, and exhausted payload bounds deny with `verifier_error`, without a sanitized result or partial reviews.

`review` and each member of `reviews` have this shape.

```ts
type TextReview = {
  original: string
  sanitized: string
  sentences: { text: string; removed: boolean }[]
}
```

Review originals are untrusted evidence for display, not safe tool output. The metadata draft and after-call review evidence must not be fed back to an assistant as approved content. Consumers must accept replacement results only from the built-in evaluator they invoked, not copy similarly named fields from arbitrary external extension decisions.

## External server behavior

`createSystemOneEvaluator` is the trusted built-in API. `createSystemOneSecurityServer` exposes a standard external security extension over HTTP and NLIP. Both external transports strip `review`, `reviews`, and `sanitizedResult`. If an after-call result requires any text changes, the external adapter denies with `instructions_detected` instead of approving a replacement that an external extension cannot authorize. A safe unchanged result may approve with the standard correlation, decision, and reason fields only. Metadata drafts are never sent through the external decision envelope.

## Structured provider logs

Set `SYSTEM_ONE_DEBUG=1` before starting the gateway or standalone server to emit JSON Lines on stderr. Library callers can set `SystemOneOptions.debug`; explicit `false` disables logging even when the environment flag is set. Request and result records share an HTTP request ID. Each provider request contains one state and logs `batchSize: 1`. Results contain validated scores and threshold outcomes, not raw provider response bodies. Input text is omitted by default. To include it, also set `SYSTEM_ONE_DEBUG_STATE=1`, or set the library option `SystemOneOptions.debugState` to `true`. Request records then include `states.t0`, matching `scores.t0` in the corresponding result record. Multiple texts have separate request IDs; the diagnostic `states` map does not mean a named-state API batch was sent. The state flag alone never enables logging, and explicit `debugState: false` overrides the environment. The configured API key is redacted, but other sensitive data in state text may remain. Use synthetic data and protect these logs. Prompts and provider error prose are omitted. Logging is off by default and does not alter security decisions. See [structured provider logs](../../README.md#structured-provider-logs).

## Conservative result handling

After structural validation, safe aggregate results pass unchanged. Unsafe aggregates receive additional instruction checks on keys and JSON string values, including nested structured content. Flagged text receives sentencewise scoring through independent single-state requests. Sentence segmentation joins soft line wraps in a temporary view and preserves original offsets, email addresses, and whitespace in the retained evidence. Untouched spans reconstruct the original text exactly. If whole-text detection and sentence scores disagree, all spans of that text are removed. Numbers, booleans, null, arrays, and object structure are preserved. Object keys are checked but never rewritten. MCP `type: 'text'` discriminants remain intact and are not included as text review evidence. An unsafe aggregate result must change during sanitization and pass a final aggregate check.

This evaluator deliberately rejects all non-text MCP content, any object with an unsupported `type`, and fields named `data`, `blob`, `base64`, or `_meta`, even if an instruction detector might score their serialized representation as safe. It cannot inspect binary payloads or prove that opaque fields are safe. This restriction also affects otherwise harmless uses of these field names. No binary value, embedded resource, or hidden metadata is silently forwarded as reviewed content. Supporting those values requires a separate review policy, not an instruction score on encoded bytes.

Provider requests use the `{ model, state, questions }` single-state format. Named-state batches are not used. A bounded worker queue preserves score order and stops queued work on error or cancellation. HTTP failures do not trigger format-fallback retries.

Requests are capped at 100,000 UTF-8 bytes before contacting the provider. Scoring is capped at 1,024 texts and 100,000 UTF-8 bytes per operation, including sentence review. Result traversal is capped at 4,096 nodes and depth 32. Existing context limits, HTTPS provider requirements, authentication, and provider timeout remain enforced. These bounds limit individual evaluations, not concurrency across callers.
