# Durable runtime spike

This is a guest-side TypeScript application, not a new host server or a Messages
consumer. No Messages access, shell, GUI, arbitrary file tools, personal Pi
extensions, or external-send tools are installed. Do not adopt it as the default
assistant until the live gates in [next steps](next-steps.md) pass.

## Reproducible setup

Use Bun **1.4.2** for dependency management and Node **26.10.0** for execution.
`mise.toml`, `package.json`, and `bun.lock` pin these and Pi Durable/Pi AI/Chord
**1.0.0**. The reviewed upstream API is tag `v1.0.0`. Node's built-in SQLite
adapter is used; Bun is not the execution runtime. Dependencies' install scripts
are not needed and remain blocked by Bun.

```sh
mise install --yes
mise exec bun -- bun install --frozen-lockfile
task guest:check
task guest:start
```

The default provider is synthetic. The process accepts newline-delimited JSON on
stdin, reports metadata only on stdout, and never prints model/tool bodies or
arbitrary exceptions. This is a trusted local operator interface, not a remote
channel or an authorization boundary. Example lines:

```json
{"op":"input","id":"example-1","text":"A synthetic question"}
{"op":"input","id":"example-2","text":"A follow-up"}
{"op":"input","id":"example-3","text":"A steering correction","mode":"steer"}
{"op":"wait"}
{"op":"stop"}
{"op":"stop","background":true}
```

An `accepted` event means Durable persisted admission, not that generation
succeeded. `idle` means there is no foreground work, not that its last answer
succeeded. Answers, failure state, and tool results live in the private Durable
store. The spike deliberately has no delivery UI or reply sender. Retrying a
stable input ID returns its original submission; a retry must carry the same
logical input. IDs beginning `reminder:` are reserved.

An operator may schedule **one reminder per store**:
`{"op":"remind","due":<Unix milliseconds>,"text":"Synthetic reminder"}`. Its
destination is always the root conversation; there is no recipient argument.
Repeated identical scheduling reuses the task. A different reminder is rejected
rather than becoming an accidental general scheduling system. Durable stores the
due time and wakes a background task. After downtime it enqueues one due input,
using the task ID as a stable request ID. This is not an iMessage notification.

EOF, SIGINT, and SIGTERM close the store while preserving unfinished work.
Starting again resumes it. `stop` instead aborts current work and withdraws
queued inputs; background reminders survive. `stop` with `background:true`
cancels those too. Neither cancellation nor shutdown rolls back an external
effect. The current line-oriented interface processes commands serially: do not
issue `wait` if you need to send an immediate subsequent stop/steer command on
that stream.

## Private state and execution limits

The default state directory is ignored `.local/durable`. `COMPUTER_STATE_DIR`
can select another **canonical owner-only directory**. Symlink directory paths,
non-private files, nonregular files, and multiply linked files fail closed. New
directories use mode `0700`; files use `0600` via the process umask. State is
private, not encrypted; use guest FileVault and encrypted backups independently.
Do not place it on a network filesystem or modify it while open.

`owner.sqlite` holds an exclusive SQLite transaction for the lifetime of the
service. A second process fails before opening `session.sqlite`. OS process exit
releases the lock, including SIGKILL; never delete the lock file to steal it.
This assumes a trusted guest OS/user and unchanged directory/files. It is not a
sandbox against another process with the same user's unrestricted privileges.

The runtime uses SQLite WAL with the upstream `synchronous=NORMAL` policy and
checks that setting when opening. Tests prove process-crash recovery, **not**
power-loss durability: recent commits can be lost after power/host failure. No
stronger flush guarantee is claimed. Durable does not restart this process or
run timers while the VM is off. Service supervision remains a later step.

Only `computer_host_time`, `computer_read_text`, and `computer_history_recall`
are selected. The first two reuse `pi/broker-client.ts` and the existing broker
contract. The host still enforces authentication and shared-path policy.
Replayed reads can return newer data, but cannot perform a host write.
Interrupted unsafe actions in the synthetic tests become error results instead
of running again.

Recall is read-only, scoped to the calling conversation's fork-aware history,
and scans ten entries per page, including history hidden by compaction/reset. It
returns at most ten 512-character excerpts and stable conversation/entry
references. An empty result with `next` is not end-of-history. A cursor only
changes position, never the conversation. System prompts and thinking blocks are
not recalled. Native automatic/background compaction remains enabled; actionable
reminder state lives in a Durable document/task, not only a summary.

## Live guest authentication and host tools

The application deliberately reads the checked-in `SOUL.md` and
`guest/instructions.md`. It does not discover interactive Pi credentials,
extensions, skills, or private personal instructions.

### ChatGPT subscription (selected setup)

A subscription uses **OAuth**, not an OpenAI API key. In an interactive **guest
Terminal**, run `task guest:login`. It selects the pinned provider's device-code
flow: open the displayed OpenAI URL and approve the one-time code privately.
This does not start an OAuth callback listener or copy host credentials. The
account must have subscription/Codex and device-login access. The command
refuses noninteractive use so device codes do not enter agent logs.

Then explicitly select the real provider for the smoke test or service:

```sh
COMPUTER_PROVIDER=openai-codex COMPUTER_MODEL=gpt-6-astra COMPUTER_THINKING=medium task guest:smoke
COMPUTER_PROVIDER=openai-codex COMPUTER_MODEL=gpt-6-astra COMPUTER_THINKING=medium task guest:start
```

The pinned catalog supports this model and thinking level. Selecting Codex also
defaults to these choices; omitting `COMPUTER_PROVIDER` still selects the fake
provider. `COMPUTER_THINKING` is validated against the selected model and stored
in Durable's agent configuration, including on restart. Catalog support is not
proof that a particular subscription can access a model; the live test checks
it.

Login and service must use the same working directory and `COMPUTER_STATE_DIR`.
OAuth credentials live only in that private store's `auth.json` (mode `0600`).
The service ownership lock also excludes simultaneous login/refresh processes;
within the process, credential reads/modifications serialize token refresh.
Updates use owner-only temporary files and atomic replacement, not shared Pi
credential files. Failed refresh preserves the last saved credential. A crash
between provider-side rotation and local persistence can still require login
again; never claim exactly-once remote refresh. Stop the service before logging
in again. No tokens, callback codes, or raw provider errors are logged.

`task guest:smoke` submits one stable synthetic greeting request and reports
only pass/fail plus provider/model/thinking metadata. Retrying reuses the same
smoke submission. The private stored response must be a successful text answer
from the selected provider/model; an accepted input or idle runtime alone is not
a pass. This does not test the broker tools.

### API-key alternative

For separate API billing, supply `OPENAI_API_KEY` privately in the guest service
environment and select `COMPUTER_PROVIDER=openai` plus an available
`COMPUTER_MODEL`. Never paste a key into chat, commit it, or put it in command
arguments. A ChatGPT subscription does not issue an equivalent API key.

Before asking for host tools, complete the restricted SSH setup in
[README](../README.md#vm-connection), establish the tunnel, and set
`COMPUTER_TOKEN_FILE` to the owner-only guest token file. Test the two tools
with non-personal `welcome.txt`. Record pass/fail metadata publicly; keep raw
response and tool evidence private. The automated tests mock the HTTP boundary;
they do not establish a live tunnel, model credential, or tool success from the
VM.

## Verification

`task guest:check` runs TypeScript checks and Node tests covering:

- Actual SIGKILL during generation and safe/unsafe fake tool execution,
  reopening the same SQLite store and retrying a stable request ID without a
  second input.
- A competing process being refused while the first owns the store.
- Retrieval of an older synthetic fact after native compaction, reset, and
  restart, across multiple pages, without access to another conversation.
- Foreground close/reopen versus stop during generation, queued-input
  cancellation, and fake-provider isolation from ambient API credentials.
- Guest-local OAuth persistence, serialized refresh, unsafe credential-file
  rejection, and Codex model/medium-thinking selection without network access.
- Follow-up versus steering at a busy tool boundary; background reminder
  persistence, overdue deduplication, and explicit background cancellation.
- Explicit tools/instructions, rejection of an uninstalled shell tool, private
  state/path checks, both host tools against a fake authenticated broker, HTTP
  denial propagation, token safety, and response bounds.

Synthetic test stores are retained under ignored `.local/durable-test-*` for
inspection. They contain generated test tokens and synthetic data only; never
stage them. No live credential or network access is required by these tests.
