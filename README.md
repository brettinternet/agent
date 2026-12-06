# Computer

A small, local host-tools broker for a Pi assistant running in a macOS VM. The
host keeps its personal Apple Account; the VM can use a separate assistant
account. This proof of concept exposes **host time** and **read-only text from
an explicitly shared directory**. It does not read Messages, Mail, or Notes, and
it never sends messages or changes host data.

**Planned assistant:** a guest service using **Pi Durable** with a narrow custom
iMessage adapter. The [Durable runtime spike](docs/durable-spike.md) is
implemented and tested with synthetic inputs; the iMessage adapter and live
adoption gates are not complete. Push is a fallback, not the default setup path.
The [authoritative plan](docs/next-steps.md) defines the next work and adoption
gates: verify the guest/transport, prove Durable recovery and recall, then
connect text-only iMessage. Keep pi-vcc optional for interactive Pi; the planned
service starts with Durable's native compaction and bounded recall. Run
`task guest:check` for the fake-provider runtime tests and `task guest:start`
for the local stdin spike (fake provider by default).

## Host setup

Requires an Apple Silicon Mac running macOS 15+ for the optional Tart VM,
[mise](https://mise.jdx.dev/), and Git. Go, Task, Tart, Pi, and the check tools
are declared in `mise.toml`; some currently use `latest`, not exact pins. From a
checkout on the host:

```sh
task init   # installs pinned tools, creates ignored .local/ state and token, installs hooks
task start  # starts the host broker on 127.0.0.1:8765
```

If `task` is not yet installed, run `mise install --yes` once from the repo
before `task init` (mise installs all pinned tools). `task init` is repeatable
and never replaces the existing token or shared files. It creates
`.local/share/welcome.txt` as a non-personal example; only files under
`.local/share/` are readable through the broker. `task check` runs the full
project checks; the installed Lefthook pre-commit hook runs targeted checks.
There is no remote origin or automatic upload.

The broker listens **only on loopback** and requires a random bearer token from
`.local/token` on every endpoint. It rejects path traversal and symlinks leaving
the shared directory, limits responses to 64 KiB, and never writes host content.
The token and shared content are ignored by Git. Keep the token private; anyone
holding it and able to reach the broker can invoke the exposed tools. Changing a
Git ignore rule is not an access control mechanism.

## Optional Tart VM

`task vm:create` downloads the latest macOS restore image and creates a fresh
persistent VM named `computer` with a 200 GB disk (allow substantial host disk
space); `task vm:start` boots it with clipboard sharing enabled and audio/USB
accessory passthrough disabled. Inside the VM, finish macOS setup and sign into
a **separate** Apple Account for the assistant. Creating an Apple Account
requires an Apple device or iCloud.com; it is not automated here. Verify a
two-way iMessage conversation before connecting an automated assistant.
`SOUL.md` supplies Computer's public-safe identity; put private assistant
context and runtime state in ignored `.local/` or `.pi-data/`, not Git. Neither
`task init` nor `task start` creates a VM, changes your host's Apple Account, or
enables Remote Login. Tart may require an unlocked host login keychain to start
a VM.

For repeatable guest dotfiles/tool installation, a private repository clone
list, and an automatically restarted, unprivileged Tart guest helper, follow
[guest setup](docs/guest-setup.md). The helper starts at desktop login;
FileVault unlock remains manual. Clipboard sharing requires the helper in the
guest.

For an opt-in managed background VM, see [VM service](docs/vm-service.md).
`task vm:start` remains the foreground method; `task vm:service -- configure`
prepares a headless service without starting it or enabling login startup.

## VM connection

Tart's normal NAT allows the guest to reach a host network listener, but this
project intentionally does **not** expose a plaintext listener on the host's
network. Use an SSH local-forward from the VM to the host instead:

```text
VM's 127.0.0.1:8765 → SSH → host's 127.0.0.1:8765 → computer broker
```

1. On the host, enable **Remote Login** for a dedicated SSH account, create a
   dedicated SSH key for the VM, and authorize **only local forwarding to
   `127.0.0.1:8765`**. A key granted an unrestricted host shell defeats the VM
   isolation. Do not copy the host's login credentials or private SSH keys into
   the VM. Set up a restricted key in that account's `~/.ssh/authorized_keys`
   with an entry shaped like:

   ```text
   restrict,port-forwarding,permitopen="127.0.0.1:8765",command="/usr/bin/false" ssh-mldsa44-ed25519 <guest-public-key> computer-vm
   ```

   Use `ssh-mldsa44-ed25519` once both host and VM run OpenSSH 10.6+ (fall back
   to `ssh-ed25519` only on older OpenSSH builds). On macOS hosts, also override
   `/etc/ssh/crypto/apple.conf` in `/etc/ssh/sshd_config.d/` so `sshd` offers
   `mlkem768x25519-sha256` ahead of classical `ecdh-sha2-nistp256`.

   `permitopen` restricts `-L` destinations but **does not block `-R` remote
   forwards**. In the host's `sshd_config`, restrict this **dedicated account**
   with `Match User <dedicated-user>` followed by `AllowTcpForwarding local` and
   `AllowStreamLocalForwarding no`. Review the effective sshd configuration and
   verify the key can use only the intended `-L` tunnel: shell access and `-R`
   forwarding must fail. This is a manual administrative step, not an automatic
   change to your personal account's SSH configuration. Password login and other
   keys are separate access paths; disable them for the dedicated account if it
   is used solely for this tunnel.

2. On the VM, verify the host's SSH fingerprint out of band and create a tunnel
   with the restricted key:

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -o KexAlgorithms=mlkem768x25519-sha256 \
     -i ~/.ssh/computer-host \
     -L 127.0.0.1:8765:127.0.0.1:8765 host-user@host-address
   ```

3. Copy **only** the broker token to an owner-only file inside the VM (e.g.
   `~/.config/computer/token`, mode `0600`), via a trusted channel. Do not mount
   the host home directory into Tart. Run Pi in the VM with the checked-in
   [`pi/host-tools.ts`](pi/host-tools.ts) extension; set `COMPUTER_TOKEN_FILE`
   to that VM token file. The extension adds `computer_host_time` and
   `computer_read_text` tools. It reads the token in the VM and talks to
   `http://127.0.0.1:8765` over the tunnel.

For a manual test in the VM, with the tunnel up and a checkout of this repo (the
checkout contains **tracked files only**):

```sh
COMPUTER_TOKEN_FILE=~/.config/computer/token mise exec go -- go run ./cmd/computer call time
COMPUTER_TOKEN_FILE=~/.config/computer/token mise exec go -- go run ./cmd/computer call read-text welcome.txt
COMPUTER_TOKEN_FILE=~/.config/computer/token mise exec npm:@earendil-works/pi-coding-agent -- pi --extension ./pi/host-tools.ts
```

Run `mise install --yes` in the guest, then authenticate Pi as the guest user.
For persistent **interactive Pi** tool registration, run
`mise exec npm:@earendil-works/pi-coding-agent -- pi install ./pi/host-tools.ts`
from the guest checkout; subsequent Pi sessions need no `--extension` flag. This
does not install a messaging service or register tools with Pi Durable. The
planned Durable spike must adapt these tools to its API while preserving the
broker contract. Set `COMPUTER_TOKEN_FILE` to an absolute owner-only guest path
in the eventual service environment and verify model authentication there.

Do not install Push as the next step; follow [the plan](docs/next-steps.md).
Keep iMessage handles and runtime configuration private outside Git. Never paste
the token or private tool output into a public issue or log. The broker's
endpoint is not a general MCP server: the narrow Pi extension is the current
client, and an MCP adapter can be added when there is a concrete second client.

## Security boundaries and next steps

The prioritized bring-up, guest computer-use plan, and acceptance checks are in
[docs/next-steps.md](docs/next-steps.md).

The VM isolates Pi from host files **except for what the broker exposes**. The
host broker runs as your host user and must not gain broad macOS permissions
merely because Pi is isolated. The shared directory is a deliberate capability;
don't put secrets there unless you intend the assistant and its model provider
to see them. A compromised VM with the token can use every exposed tool, but
cannot request arbitrary host commands through this API. SSH protects the token
and content in transit. Keep VM networking and shared folders independently
constrained.

Later Apple integrations should be separate, explicitly reviewed tools: e.g.
Notes search/read through macOS Automation or scoped email-provider APIs. Some
methods (such as reading the Messages database) require Full Disk Access, which
is broad and should go to a minimal helper rather than an unrestricted agent.
Sending, editing, and deleting need explicit host-side confirmation and
reconciliation after ambiguous outcomes. Do not put private artifacts in this
repo's Git history.
