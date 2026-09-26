# Computer

A small, local host-tools broker for a Pi assistant running in a macOS VM. The
host keeps its personal Apple Account; the VM can use a separate assistant
account. This proof of concept exposes **host time** and **read-only text from
an explicitly shared directory**. It does not read Messages, Mail, or Notes, and
it never sends messages or changes host data.

## Host setup

Requires macOS, [mise](https://mise.jdx.dev/), Git, and Go installed by mise.
From a checkout:

```sh
task init   # installs pinned tools, creates ignored .local/ state and token, installs hooks
task start  # starts the host broker on 127.0.0.1:8765
```

If `task` is not yet installed, use `mise exec task@3.52.0 -- task init` (mise
will install the pinned task version) or install the pinned tool with
`mise install --yes` first. `task init` is repeatable and never replaces the
existing token or shared files. It creates `.local/share/welcome.txt` as a
non-personal example; only files under `.local/share/` are readable through the
broker. `task check` runs the full project checks; the installed Lefthook
pre-commit hook runs targeted checks. There is no remote origin or automatic
upload.

The broker listens **only on loopback** and requires a random bearer token from
`.local/token` on every endpoint. It rejects path traversal and symlinks leaving
the shared directory, limits responses to 64 KiB, and never writes host content.
The token and shared content are ignored by Git. Keep the token private; anyone
holding it and able to reach the broker can invoke the exposed tools. Changing a
Git ignore rule is not an access control mechanism.

## VM connection

Tart's normal NAT allows the guest to reach a host network listener, but this
project intentionally does **not** expose a plaintext listener on the host's
network. Use an SSH local-forward from the VM to the host instead:

```text
VM's 127.0.0.1:8765 → SSH → host's 127.0.0.1:8765 → computer broker
```

1. On the host, enable **Remote Login** for an appropriate host account, create
   a dedicated SSH key for the VM, and authorize **only local forwarding to
   `127.0.0.1:8765`**. A key granted an unrestricted host shell defeats the VM
   isolation. Do not copy the host's login credentials or private SSH keys into
   the VM. Set up a restricted key in the host account's
   `~/.ssh/authorized_keys` with an entry shaped like:

   ```text
   restrict,port-forwarding,permitopen="127.0.0.1:8765",command="/usr/bin/false" ssh-ed25519 <guest-public-key> computer-vm
   ```

   This is a sketch, not an automated SSH configuration: review your macOS SSH
   server's effective settings and verify the key cannot get a shell or forward
   to other destinations. Password login and other keys are separate host access
   paths.

2. On the VM, verify the host's SSH fingerprint out of band and create a tunnel
   with the restricted key:

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -i ~/.ssh/computer-host \
     -L 127.0.0.1:8765:127.0.0.1:8765 host-user@host-address
   ```

3. Copy **only** the broker token to an owner-only file inside the VM (e.g.
   `~/.config/computer/token`, mode `0600`), via a trusted channel. Do not mount
   the host home directory into Tart. Run Pi in the VM with the checked-in
   [`pi/host-tools.ts`](pi/host-tools.ts) extension; set `COMPUTER_TOKEN_FILE`
   to that VM token file. The extension adds `computer_host_time` and
   `computer_read_text` tools. It reads the token in the VM and talks to
   `http://127.0.0.1:8765` over the tunnel.

For a quick manual test in the VM, with the tunnel up:

```sh
curl -fsS -H "Authorization: Bearer $(cat ~/.config/computer/token)" \
  http://127.0.0.1:8765/v1/time
```

Never paste this command's token or private response into a public issue or log.
Run Pi with `pi --extension ./pi/host-tools.ts` from this checkout in the VM, or
install that reviewed extension in your Pi configuration. The broker's endpoint
is not a general MCP server: the narrow Pi extension is the initial client, and
an MCP adapter can be added when there is a concrete second client.

## Security boundaries and next steps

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
