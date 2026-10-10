# Next steps: authoritative implementation plan

## Decision and current status

**Target:** a small guest service built on **Pi Durable**, with a narrow custom
**iMessage adapter**, native compaction, and bounded transcript recall. Keep the
existing Go host broker and restricted SSH transport. **Push is a fallback, not
the next installation step.** This supersedes the earlier Push-first plan.

Implemented: the two read-only host tools, the interactive Pi extension, Tart
creation/start tasks, [repeatable guest setup](guest-setup.md), and the
[bounded Durable spike](durable-spike.md): private SQLite, scoped recall, one
background reminder, and executable fake-provider recovery tests. Not yet
implemented: the iMessage adapter or service supervision. Live model/tool and
manual Messages gates remain open; synthetic tests do not complete them.

**Next agent:** preserve the working VM and stopped backup. Complete the live
step 1/2 gates when their human prerequisites are available; the synthetic step
2 implementation is now present. Restricted tunnel setup remains pending. The
selected authentication design is guest-local ChatGPT subscription OAuth
(`openai-codex/gpt-6-astra`, `medium` thinking). Login support is implemented;
live authentication and manual Messages exchange remain unverified. Do not
access Messages or proceed to step 3 yet. Do not install Push, add a memory
framework, or enable GUI control as a substitute. A missing human prerequisite
blocks its live check, not fake-provider implementation/tests. Ask for the exact
missing action.

For each completed gate, record the tested versions, commands, public-safe
pass/fail result, and remaining blockers here. Keep identities, local machine
paths, raw output, and live test evidence in ignored `.local/` or `.pi-data/`.
Do not mark a live gate complete from mocked tests alone.

## Verification record

Tested on macOS 27.0.1 with Tart 2.38.0, Node 26.10.0, Bun 1.4.2, Pi Durable/Pi
AI/Chord 1.0.0, and TypeScript 6.0.2. Runtime/API review used upstream `v1.0.0`;
exact dependencies are recorded in `bun.lock`.

| Check                            | Command / evidence                                                                                        | Result                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Existing guest                   | `tart list --format json`; metadata-only `tart exec` probes                                               | Running, non-root helper and existing checkout present; no VM recreated. Stopped backup preserved.                                    |
| Host isolation                   | Inspected active Tart argument flags, without publishing raw process data                                 | No directory-share flag; clipboard currently enabled.                                                                                 |
| Live transport                   | Metadata-only account/config/token checks and unauthenticated guest loopback HTTP probe                   | OPEN: restricted transport setup and authenticated/negative-forwarding checks remain pending.                                         |
| Manual Messages                  | Operator response                                                                                         | OPEN: account setup and manual exchange prerequisites remain incomplete. No Messages data accessed.                                   |
| Synthetic runtime on host        | `task check`                                                                                              | PASS: Go vet/race/build, 5 provisioning tests, TypeScript, 15 runtime tests, formatting and secret/public-file checks.                |
| Synthetic runtime in guest       | Public-source-only isolated staging; `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test` | PASS as the unprivileged guest user; same pinned Node/Bun versions, 15 runtime tests. Existing guest checkout untouched.              |
| Independent acceptance check     | Read-only verifier plus executable tests                                                                  | Original 9 tests passed; added passing foreground close/stop recovery and ambient-credential isolation coverage after its gap report. |
| Real provider / named host tools | Guest service environment and restricted tunnel required                                                  | OPEN: guest Codex subscription OAuth login pending; no real model response or live Durable/interactive-Pi tool calls verified.        |

The runtime tests force SIGKILL during generation and safe/unsafe tools, reject
competing processes, reuse request IDs, retrieve a synthetic fact beyond the
first page after native compaction/reset/restart, reject cross-conversation
recall, exercise steering/follow-up queues, and recover one overdue reminder.
They also cover private paths/permissions, guest-local OAuth
refresh/persistence, model/thinking selection, and both broker tools against
fake HTTP responses. These are process-crash tests, not power-loss or real
delivery proof. State and guest staging evidence remain private and ignored.

**Gate status:** steps 1 and 2 are still open for the listed live prerequisites.
No Push installation, Messages consumer, host SSH changes, or external sends
were performed.

## Host VM supervision addition

The opt-in [host VM LaunchAgent](vm-service.md) preserves foreground startup and
adds independent start/stop and login-startup controls. It supervises Tart only,
not the broker, tunnel, or Durable service. On macOS 27.0.1 with Tart 2.38.0,
`VM_SERVICE_LAUNCHD_TEST=1 python3 -m unittest discover -s scripts -p 'test_vm_service.py'`
passed 14 checks, including a real launchd lifecycle with a synthetic process:
start, repeat start, enable/disable without stopping, crash restart, successful
exit, and unload. The synthetic job was unloaded; the existing VM and backup
were not changed. Actual VM service startup/shutdown, login/reboot, guest
FileVault, and locked-session checks remain OPEN. No host VM service or
automatic login startup was installed/enabled by this verification. `task check`
passed, including Go, Python, guest TypeScript/runtime, formatting, and secret
checks. Independent review identified loaded-job identity and dormant-job
foreground-conflict gaps; both were fixed with regression coverage.

## Runtime and memory ownership

```text
Assistant macOS VM
  narrow iMessage adapter ↔ Computer service using Pi Durable
                              ├─ conversations, tasks, private SQLite state
                              ├─ native compaction + bounded transcript recall
                              ├─ explicitly selected guest tools
                              └─ restricted SSH tunnel → existing host broker
```

- **Pi coding agent** remains useful for interactive development and current
  `pi/host-tools.ts` smoke checks. Installing or upgrading it does not install
  the planned Durable application or make Push's CLI runs durable.
- **Pi Durable** owns agent execution, queued inputs, task recovery,
  transcripts, and application documents. Start with one service process and one
  private SQLite store; enforce single ownership with a process lock. Its
  storage API does not supply cross-process locking.
- **The iMessage adapter** owns sender authorization, polling/cursors, message
  deduplication, reply-loop prevention, and outgoing delivery/reconciliation.
  Use Durable documents/tasks for application state where appropriate instead of
  building a second agent loop or competing transcript store.
- **pi-vcc** is optional for interactive Pi, not a Durable dependency. It
  provides algorithmic compaction and recall from the coding agent's session
  JSONL; it is not crash recovery or cross-session personal memory. Do not
  assume its extension API or storage reader works with Durable.
- **Initial memory policy:** use Durable's native background compaction and add
  one read-only, bounded history-recall tool over its persisted entries. Scope
  recall to the authorized conversation/lineage, paginate across older entries,
  and return stable references with bounded excerpts. Never implicitly search
  other chats. Compaction/reset retain stored history but do not automatically
  expose a recall tool or guarantee factual memory.
- Keep actionable state (reminders, pending questions, plans) in explicit
  documents rather than only summaries. Private user-approved preferences may be
  curated separately when required; do not automatically promote untrusted
  chat/tool text into instructions. No vector database, observational-memory
  framework, or VCC port in the initial spike. Revisit custom compaction only
  after tests demonstrate a native-compaction/recall quality or cost problem.

## 1. Finish guest and transport verification

- Inspect the existing Tart VM before creating anything. Use `task vm:create`
  only if absent; it creates a fresh persistent VM, not a disposable test image.
  Follow [guest setup](guest-setup.md) for repeatable provisioning and helper
  startup. Apple sign-in, privacy consent, FileVault unlock, and graphical login
  remain explicit human steps.
- Sign a **separate** assistant Apple Account into guest Messages. Keep the
  personal account on the host. Verify a one-to-one phone-to-assistant exchange
  and a manual guest reply. This is an allowed direct sender, not necessarily
  Push-style self-chat.
- Do not mount the host home or copy personal browser profiles/credentials. Keep
  tokens, SSH keys, messages, screenshots, and runtime databases out of Git.
  Clipboard sharing is bidirectional: disable it when unnecessary and never
  treat it as a private credential-transfer channel.
- Configure the dedicated SSH forwarding account and tunnel in
  [README.md](../README.md#vm-connection). Verify the intended `-L` works while
  shell access, `-R`, and forwarding to another destination fail. Transfer only
  the broker token through a trusted channel.
- From the guest, exercise `computer call time` and
  `computer call read-text welcome.txt`. Verify unauthenticated and out-of-share
  requests fail. Authenticate interactive Pi and execute both tools through
  `pi/host-tools.ts`; loading the extension alone is not this check.

**Gate:** verified manual iMessage exchange and both named host tools from the
VM, without host filesystem sharing or unrestricted host SSH access.

## 2. Prove the Durable runtime before connecting Messages

Build a minimal guest-side TypeScript application, not another host server. Read
the pinned Durable documentation/examples before implementation; its API is
experimental. Pin tested package/runtime versions and commit a lockfile.
Existing `latest` entries in `mise.toml` are not reproducibility guarantees. Use
Bun for dependency management; select a tested execution runtime and storage
adapter rather than assuming the Node SQLite adapter works on Bun.

- Start with fake model/channel inputs, SQLite, explicit extension/tool
  selection, and private state permissions. Install no generic shell or GUI
  tools in the messaging spike. Reuse the existing broker contract and adapt the
  two `pi/host-tools.ts` tool definitions to Durable; do not duplicate host
  authorization or expand its endpoints. Mark only verified replay-safe reads as
  safe to rerun.
- Prove real provider authentication as the intended guest service user.
  Interactive Pi credentials/extensions/skills are not automatically loaded by
  an arbitrary Durable application. Load `SOUL.md` and required instructions
  deliberately; do not import all personal Pi extensions by default.
- Add bounded transcript recall as specified above. Test retrieval of a known
  synthetic fact after compaction, reset, and process restart, including a fact
  beyond the first page. Test that another conversation is inaccessible.
- Prove a queued follow-up and steering while busy. Define stop/cancel behavior
  for current work versus background tasks; cancellation is not rollback of
  external effects. Add one explicit background reminder with a durable timer,
  not a general cron/runbook system. Define overdue behavior: after restart,
  enqueue one due notification, never a burst of missed occurrences.
- Force process termination during generation and a safe tool call, then resume
  from the same store. Reuse stable request IDs and verify one accepted input is
  not submitted twice. Test an interrupted unsafe fake action is reported, not
  replayed automatically, and a second service cannot open the live store.
- Document durability limits: default SQLite WAL `synchronous=NORMAL` protects
  against process crashes, but recent commits can be lost on power/host failure.
  Choose/test the required flush policy before claiming stronger guarantees.
  Durable neither restarts the OS process nor runs timers while the VM is off.

**Gate:** executable fake-provider recovery/recall/timer tests, real guest model
response, and both existing host tools through Durable. Record exact versions
and results. A documentation change is not completion of this spike.

## 3. Add text-only iMessage and pass delivery gates

Use Push's implementation/docs as a requirements reference, not an assumed
standalone channel library. A minimal macOS helper may read Messages and send
fixed-purpose replies; no generic AppleScript or shell execution API. Keep its
permissions inside the assistant VM, never on the personal host.

- Support one explicitly allowlisted direct conversation initially. Validate
  sender and destination before model invocation; ignore groups, tapbacks,
  unsupported content, and the assistant's own replies. Apply input/output
  bounds and reject unsupported attachments without opening their files.
- On first start, establish a cursor without replaying old conversations. On
  restart, recover accepted work without skipping unfinished inputs. Map stable
  incoming event IDs to Durable request IDs; preserve per-conversation ordering.
- Persist completed replies before sending. Use an outbox with separate
  generation and delivery state, including chunk progress if chunking is used.
  Delivery retries must reuse the stored reply, not rerun the agent.
- **Exactly-once submission is not exactly-once iMessage delivery.** A send can
  succeed before its local checkpoint is stored. Record/recover that ambiguity;
  reconcile against trustworthy evidence or require operator resolution. Never
  blindly resend an ambiguous message or claim exactly-once external effects.
- Give Full Disk Access only to the minimal process that reads Messages;
  document Automation consent for sending. Test under the actual logged-in
  service user, not only Terminal. Add metadata-only diagnostics for
  permissions, model auth, tunnel health, queue/delivery state, and failures; no
  message/tool bodies.
- Reply only to the accepted originating conversation. The reminder test may
  notify only its explicitly authorized destination. Arbitrary recipients, host
  writes, and model-selected proactive sends remain out of scope. Before adding
  approval-requiring actions, implement identity-bound, expiring, single-use
  questions bound to the exact action; stale answers fail closed.

**Gate:** a live allowed iMessage receives a model reply using a named host
tool; unauthorized senders never invoke the model; restarts during input
acceptance, generation, and delivery neither lose accepted work nor blindly
repeat sends. A reminder survives restart and reaches only its authorized
destination. Fake crash-injection tests cover ambiguous sends without spamming a
real chat.

**Adoption decision:** use Durable as the assistant default only after steps 2
and 3 pass. If blocked by a material upstream incompatibility, record the exact
failure and ask the operator before using Push + ordinary Pi as a temporary
fallback. Do not run both consumers against the same chat. Do not silently
expand this spike into a Push clone.

## 4. Add computer use inside the VM, after a security decision

Evaluate **one** native helper:
[pi-computer-use](https://github.com/injaneity/pi-computer-use) or
[pi-peekaboo](https://pi.dev/packages/pi-peekaboo) with
[Peekaboo](https://github.com/openclaw/peekaboo). Review source, maintenance,
permissions, and pinned-version compatibility. Ordinary Pi extensions are not
automatically Durable extensions. At this plan's source review, Durable's
built-in read tool did not support images and its demo excluded extensions and
images. Recheck current support; prove screenshot/model round trips or a viable
semantic-UI path before selecting a helper. Do not install both or write a new
GUI framework by default.

**Decision before enabling unrestricted guest shell or GUI tools:** either the
operator explicitly trusts the agent with everything that guest user/account can
do, including sending iMessages, or isolate the messaging service/account from
the worker using an independently enforced user/session or VM boundary. A
prompt, Durable hook, adapter allowlist, or second process under the same
unrestricted user cannot prevent shell/GUI bypass.

Grant Screen & System Audio Recording, Accessibility, and any necessary
Automation consent only inside the guest. Test Finder inspection, a harmless
click, and typing into a disposable document in a visible logged-in desktop;
then repeat under the service environment. Treat UI content as untrusted input
and screenshots as private data potentially sent to the model provider. Actions
needing approval must fail closed or use independent confirmation.

**Gate:** explicit trust/isolation decision recorded and repeatable harmless
guest-app operation, with no host desktop control or personal accounts added.

## 5. Operate reliably, then extend capabilities

- After the manual path works, supervise the host broker, guest SSH tunnel, and
  Durable service. The existing Tart helper LaunchAgent is not supervision of
  these services. Verify single ownership, restart, locked-session behavior,
  credential rotation, encrypted backups/restore, and redacted health checks.
  FileVault unlock/login and offline timer behavior must be documented.
- Then choose one narrowly bounded **read-only** host capability, such as Notes
  search. Use the existing broker/minimal host helper, scoped permissions,
  fake-data tests, and manual permission verification. No arbitrary host reads,
  shell, AppleScript, desktop control, or automatic external writes. Future
  send/edit/delete tools require host-side confirmation and reconciliation.
- Defer attachments, other chat channels, general recurring-job frameworks,
  evaluator pipelines, subagents, multiplayer UI, hot-reloading, and semantic
  memory until a concrete requirement justifies them. Durable supplies useful
  primitives, not a requirement to ship all of these.
- Before publishing, run `task check`, review Git history/ignore rules, and add
  macOS CI plus guest/transport smoke instructions when a public remote exists.
  Never publish live VM images, private state, screenshots, or transcripts.

## Sources and upgrade checks

These describe the reviewed design, not compatibility promises for future
releases. Recheck relevant APIs at the pinned version before implementing.

- [Pi Durable announcement](https://earendil.com/posts/pi-durable/)
- [Durable README, API, storage limits, and examples](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)
- [Durable coding-agent demo and exclusions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/experimental/durable/README.md)
- [pi-vcc compaction and current-session recall](https://github.com/sting8k/pi-vcc)
- [Push architecture and delivery semantics](https://github.com/owainlewis/push/blob/main/ARCHITECTURE.md)
- [Push iMessage and permissions](https://owainlewis.github.io/push/channels/imessage/)
  · [security](https://owainlewis.github.io/push/security/)
- [Pi extension security](https://pi.dev/docs/latest/extensions)
- [Apple: screen-recording privacy](https://support.apple.com/guide/mac-help/control-access-to-screen-and-system-audio-recording-on-mac-mchld6aa7d23/mac)
- [Apple: iCloud and Messages in macOS VMs](https://support.apple.com/en-us/120468)
