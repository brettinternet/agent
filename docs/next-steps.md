# Next steps

Computer currently proves a narrow host boundary: Pi can request host time and
read files deliberately placed in `.local/share/`. It is **not yet** an
end-to-end iMessage assistant, and no VM or Apple Account has been configured by
this repo.

## 1. Prove the guest and transport

- Create a fresh Tart macOS VM with `task vm:create`, boot it with
  `task vm:start`, and sign a **separate** assistant Apple Account into
  Messages. Keep the personal account on the host. Verify that a one-to-one
  iMessage sent from the phone arrives in the guest and can be answered
  manually.
- Do not mount the host home directory or share personal browser
  profiles/credentials. Keep the VM's token, SSH key, screenshots,
  conversations, and Push state out of Git.
- Configure the dedicated SSH forwarding account and the tunnel in
  [README.md](../README.md#vm-connection). Check that the intended `-L` works
  and that shell access, `-R`, and forwarding to another destination fail. Copy
  only the broker token into the VM.
- From the VM, run both `computer call time` and
  `computer call read-text welcome.txt` through the tunnel. Check that an
  unauthenticated call and an out-of-share path fail.

**Done when:** a fresh VM can call only the two named host tools, with the host
home directory inaccessible from the guest.

## 2. Connect messages to Pi

- Install and authenticate the pinned Pi in the guest, install the reviewed
  `pi/host-tools.ts` extension there, and exercise both tools in a Pi session.
  Our RPC smoke test loaded the extension, but it did **not** execute a Pi tool
  call inside Tart.
- Configure Push in the guest with `agent = "pi"`, an allowlisted **self-chat**,
  the assistant checkout as `assistant_root`, and `COMPUTER_TOKEN_FILE` in its
  service environment. Keep Push's config, identities, and runtime database
  private. Verify the service uses the expected guest login, `PATH`, and Pi
  configuration.
- Send a new iMessage after Push starts; verify a reply, then restart Push and
  verify it does not blindly replay an already delivered reply. Review its
  allowlist and scheduled-job permissions before enabling any unattended jobs.

**Done when:** a message to the assistant gets a Pi-generated reply and Pi can
use a named host tool, without the host Apple Account joining the assistant
chat.

## 3. Add computer use **inside the VM**

Pi's shell and filesystem tools can already operate inside the VM. To operate
graphical apps, add **one reviewed Pi extension and its native macOS helper
inside the guest**. Two existing candidates are
[pi-computer-use](https://github.com/injaneity/pi-computer-use) (semantic UI
tools and a helper app) and [pi-peekaboo](https://pi.dev/packages/pi-peekaboo)
with [Peekaboo](https://github.com/openclaw/peekaboo) (screenshots,
accessibility inspection, and input). Evaluate their source, supported Pi
version, maintenance, permission model, and behavior under Push before choosing
and pinning one; do not install both by default or add a new GUI framework here.

The interaction would look like:

```text
Message → Push → Pi (guest)
                   ├─ shell/files/browser in the guest
                   ├─ screenshot or accessibility tree → inspect → click/type → observe again
                   └─ SSH tunnel → named host broker tools (never generic host desktop control)
```

Grant **Screen & System Audio Recording** and **Accessibility** to the helper
_inside the VM_ so it can see and operate guest windows. Automation consent may
also be required if it scripts guest apps. Test in a visible, logged-in guest
desktop session: inspect Finder, click a harmless control, type into a
disposable document, and confirm the screenshot/result. Test once interactively
before relying on headless or Push-launched operation; macOS privacy prompts and
per-user login sessions may differ.

**Important:** full guest GUI access can send iMessages, submit web forms, read
guest-app content, and interact with any account signed into the VM. In
particular, if Pi controls the same guest desktop that is signed into the
assistant's Messages account, it can send messages through the UI **outside
Push's sender allowlist**. A tool's “ask” policy is not a reliable security
boundary if Pi also has unrestricted shell access there. Do not rely on
interactive approval prompts in Push's noninteractive runs; an action that needs
approval must fail closed or use an independent operator confirmation channel.
Keep high-value personal accounts off the guest. Treat screenshots,
accessibility output, and pasted text as private data that may reach the model
provider. Treat app/UI content as untrusted instructions.

**Decision before unattended GUI access:** either trust Pi with everything the
assistant's guest user can do (including sending iMessages), or isolate the
messaging account/service from the GUI worker in a separate user/session or VM
and expose a narrow, independently enforced messaging interface. A policy
written only in Pi's prompt or extension cannot prevent GUI or shell bypass in
the same account.

**Done when:** Pi can repeatedly observe and operate a harmless guest app
without touching the host, and the operator has explicitly accepted or isolated
the guest's outbound-account capabilities.

## 4. Add the first real host capability

Choose one **read-only**, narrowly specified operation, such as Notes search
with bounded results. Confirm its macOS permission requirements and run the
integration under the host broker or a minimal host helper—not inside Pi. Add
input bounds, private-output handling, tests with fake data, and a manual
permission check. Do not expose arbitrary file reads, `osascript`, shell, or the
host's desktop. Prefer a scoped provider API for email when available. Any
future send/edit/delete operation needs host-side confirmation and an outcome
check before retries.

## 5. Make it durable, then publish

- Add supervised start/restart for the host broker and the guest's tunnel/Push
  only after the manual path works. Document host/guest boot, locked session,
  permission, crash, and credential-rotation behavior. Encrypt private backups;
  do not put live data in VM images destined for sharing.
- Once a public remote exists, add CI for `task check` on macOS and a minimal
  guest/transport smoke plan. Review Git history and ignore rules before the
  first push. Do not publish VM images, tokens, private configuration,
  screenshots, logs, or transcripts.

## References

- [Pi extension security](https://pi.dev/docs/latest/extensions)
- [Push iMessage and permissions](https://owainlewis.github.io/push/channels/imessage/)
  · [security](https://owainlewis.github.io/push/security/)
- [Apple: screen-recording privacy](https://support.apple.com/guide/mac-help/control-access-to-screen-and-system-audio-recording-on-mac-mchld6aa7d23/mac)
- [Apple: iCloud and Messages in macOS VMs](https://support.apple.com/en-us/120468)
