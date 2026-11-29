# Phase 1-E: Bounded Live Document Acquisition

## Intent

Demonstrate one bounded acquisition of actual public OpenCode documentation,
conversion to Markdown, Bundle/ZIP generation, reserved storage in the existing
private Neon bucket, and authenticated download. Reuse the Phase 1-C/1-D
foundation rather than expanding the platform.

## Goals and non-goals

- Add fixed-scope acquisition and artifact routes for
  `https://opencode.ai/docs/`, at most five pages and depth two, for one Job.
- Preserve existing bearer authentication, consume-once Postgres authorization,
  durable Job state, guarded HTTPS/DNS/TLS/peer checks, budget reservation,
  Bundle contract, reserved storage, and authenticated no-store download.
- Check only the fixed same-origin robots URL for policy; never include it as a
  document.
- Record actual acquisition metadata and partial coverage accurately; do not
  promote this limited artifact to a normal/latest snapshot.
- Do not add arbitrary URL input, public publication, JavaScript, LLM use,
  scheduling, or automatic retries/reissue.

## Approaches

1. **Fixed dedicated routes over existing Phase 1 components (chosen).** Add
   only the OpenCode acquisition and artifact routes and connect them to the
   existing persistent authorization, Job, crawl, Bundle, and ReservedObjectStorage
   components. This keeps policy and identity at the Function boundary and
   minimizes new infrastructure.
2. Reuse/extend the synthetic fixture route. Rejected because it mixes live
   source acquisition with fixture behavior and weakens the separation of
   artifact identities.
3. Add a generic crawl API or external orchestration. Rejected because it
   broadens the URL/security surface or splits one-time authorization and Job
   guarantees across systems.

## Constraints and safety

- Fixed root and same-origin document scope only; HTTPS and existing guarded
  transport checks apply on every request and redirect.
- Each actual HTTP request, including robots and failed/redirected requests,
  consumes persistent HTTPS budget before network access. Exhaustion stops
  without making that request.
- Authorization is fixed to the root, page limit five, depth two, short expiry,
  and one consumption. Any uncertain outcome is terminal; no retry or
  reissuance.
- Use a new Phase 1-E key within `reserved-v1`; refuse existing-key collisions.
  Require reservation, conditional PUT, no SDK retry, readback/hash validation,
  committed receipt, and complete Job-to-artifact identity before download.
- Preserve the existing schema and object history. Do not alter the old fixture,
  primary environment, or master branch; spend at most one deployment and
  nothing beyond the already approved free-tier budgets.
- Check robots, terms, and licensing first. Stop live acquisition if policy is
  prohibitive or materially unclear.
- The artifact is private, limited evidence, not a complete-site snapshot.
  Native Storage atomicity remains unproven.

## Verification

Use Node.js 24 offline tests only for implementation verification. Cover
consume-once authorization, fixed scope/page limit, robots denial, redirect
scope denial, request-budget exhaustion, storage reservation/readiness,
job-artifact binding, and partial coverage; the default suite must not use the
network. Then follow the explicitly approved preflight, Draft PR, single
Deployment 5, one authorization issuance, one acquisition attempt, and
authenticated ZIP validation. Record only allowed metadata and hashes publicly.

## Builder decisions

The implementer may choose internal names and the smallest compatible wiring
with existing interfaces. Any need for schema changes, extra budget, broader
scope, policy ambiguity, or a failed/uncertain one-shot operation is a stop
condition, not an invitation to expand or retry.
