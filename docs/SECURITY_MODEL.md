# OpenCompute AI --- Security Model and Threat Assessment

**Status:** Draft v0.1\
**Security posture:** Public network of mutually untrusted participants

## 1. Security objectives

Protect: - Contributor devices from malicious tasks and resource
exhaustion. - AI users from unauthorized access to prompts, outputs, and
credentials. - Control plane from fake identities, abuse, and denial of
service. - Model artifacts from tampering. - Credit ledger from fraud
and double spending. - Network participants from impersonation and
unauthorized peer connections.

## 2. Threat actors

-   Malicious contributor modifying the worker.
-   Compromised contributor device.
-   Malicious user submitting oversized or abusive requests.
-   Sybil attacker creating many worker identities.
-   Malicious peer sending malformed tensors or protocol messages.
-   Compromised update or model distribution infrastructure.
-   Insider with excessive control-plane access.
-   Network observer attempting traffic analysis.

## 3. Trust assumptions

Assume: - Workers can lie about hardware and benchmark results. -
Workers can disconnect at any time. - Workers can return incorrect or
adversarial outputs. - Peers can send malformed or oversized messages. -
Public IP addresses and regions are not proof of identity. - TLS
protects transport but does not make a worker trustworthy. - Replicated
agreement does not defeat colluding workers.

## 4. Contributor-side protections

-   Signed installer and updates.
-   Least-privilege process permissions.
-   Dedicated inference process.
-   Strict CPU, memory, GPU, disk, and network limits.
-   No arbitrary command execution.
-   No remote shell.
-   No unrestricted file-system access.
-   No inbound listener exposed to the internet.
-   Model artifacts treated as data, never executable code.
-   Local pause/stop control enforced independently of server.
-   Credentials stored using OS-protected facilities.
-   Automatic cleanup of temporary files and task state.

A sandbox or container alone is not a complete security boundary. Native
GPU drivers and kernel interfaces remain part of the host attack
surface. Perform platform-specific security review.

## 5. User-side protections

-   API key hashing and revocation.
-   Per-user quotas and rate limits.
-   Request size and context limits.
-   Abuse detection.
-   Secure session handling.
-   Prompt/output logging disabled by default.
-   Explicit disclosure that independent volunteer workers may process
    intermediate inference data.
-   Clear data retention and deletion policy.

## 6. Model and update supply chain

-   Signed model manifests.
-   SHA-256 verification for every artifact.
-   Pinned upstream model revision.
-   License and redistribution review.
-   Signed application releases.
-   Protected build and signing credentials.
-   Dependency scanning and SBOM.
-   Staged updates and rollback controls.
-   Incident response process for compromised releases.

## 7. Protocol defenses

-   Mutual authentication.
-   Short-lived task-scoped authorization.
-   Strict schema validation.
-   Maximum message and tensor sizes.
-   Maximum tensor rank and dimensions.
-   Sequence number and stage ownership checks.
-   Deadline and replay protection.
-   Bounded queues and backpressure.
-   No unsafe object deserialization.
-   No arbitrary code or executable payloads.

## 8. Inference integrity

MVP: - Validate tensor metadata. - Compare outputs with trusted
reference tests in controlled environments. - Monitor worker-specific
anomalies. - Use small random redundant tasks for selected checks. -
Penalize and quarantine suspicious nodes pending review.

Later: - Redundant execution with diverse workers. - Challenge tasks. -
Statistical output consistency. - Trusted execution environments where
applicable. - Research verifiable inference.

No simple majority-vote scheme guarantees correctness against collusion.

## 9. Privacy limitations

Pipeline workers may receive intermediate activations and maintain KV
cache derived from user prompts. These values may reveal sensitive
information. Encryption in transit does not prevent an authorized worker
from inspecting data it must process.

Therefore: - Do not market the MVP as private or confidential
inference. - Minimize prompt metadata. - Do not persist prompts by
default. - Isolate request caches. - Delete cache on
completion/cancellation. - Disclose independent-worker processing. -
Offer trusted-only execution as a separate future mode. - Obtain legal
and privacy review before public launch.

## 10. Abuse and economic attacks

-   Rate-limit registration and API usage.
-   Use device enrollment and account controls against Sybil abuse.
-   Do not pay for self-reported uptime.
-   Settle credits only for eligible, validated work.
-   Use idempotent ledger transactions.
-   Cap per-worker and per-user exposure.
-   Detect repeated failed jobs, fake benchmarks, and traffic
    manipulation.
-   Keep an administrative revocation and incident response mechanism.

## 11. Incident response

Prepare procedures for: - Malicious worker. - Compromised worker
update. - Model artifact compromise. - Credential leakage. - Prompt data
exposure. - Credit fraud. - Relay abuse and DDoS.

Include worker revocation, key rotation, artifact quarantine, release
rollback, user notification, and audit preservation.

## 12. Launch gates

Do not open public contribution until: - Threat model reviewed. - Worker
sandbox and permissions reviewed. - Protocol fuzzing completed. - Signed
updates and model manifests operational. - Resource exhaustion tests
passed. - Prompt privacy disclosure published. - Incident response and
revocation tested.
