# Incident: targeted Telegram replies rejected as malformed

Date: 2026-08-07 AEST  
Status: fixed in isolated worktree; not deployed

## Impact

Three consecutive replies to the owner DM were not delivered. The relay returned
`malformed Telegram decision output`, so the owner saw silence until a fourth
attempt used an empty root `text` field.

## What happened

The model selected `decision: "targeted"` and correctly populated a Telegram
target, but also duplicated the reply into the top-level `text` field. The
model-facing JSON schema currently exposes that field as an unconstrained
string, while the parser and relay require it to be exactly empty for every
targeted result.

The prompt states the empty-text rule, but the schema still permits the invalid
state. After the first rejection, the transport receipt reported only the
generic malformed-output error; the next attempts repeated the same shape.

## Root cause

The model contract and validation contract disagree:

- `telegramDecisionSchema()` requires `text` and allows any string.
- `mapTelegramDecision()` accepts a targeted result only when `text === ""`.
- `outboundActions()` independently enforces the same empty-root rule.

This leaves a known-invalid field available to the model and relies on prose to
keep it empty.

## Proposed fix

Remove root `text` from the model-facing Telegram schema and structured output.
Keep the internal relay envelope's empty `text` value generated mechanically by
the connector if the relay protocol still needs it. Update the parser and tests
so a model can produce only:

- `decision: "targeted"` plus one or more explicit targets; or
- `decision: "skip"` plus an empty target list.

The model-facing schema and parser now use only `decision` and `targets`.
The connector continues to generate the relay's internal empty `text` value.
The live connector has not been restarted or deployed.

## Acceptance checks

1. A targeted owner-DM reply cannot contain root text under the output schema.
2. Targeted send/reply, skip, commentary forwarding, and mixed terminal/TG turns
   retain their current routing behavior in tests.
3. A fixture matching the rejected 2026-08-07 output is rejected before relay
   delivery rather than becoming a silent Telegram failure.

All 412 repository tests pass after the change.
