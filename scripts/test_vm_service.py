import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import time
import sys
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("vm_service", Path(__file__).with_name("vm-service.py"))
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)


class VMServiceTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.home = Path(self.directory.name)
        self.service = vm.Service(self.home)
        self.value = vm.definition(self.home, "/opt/tart/tart")
        self.service.manual.parent.mkdir(parents=True)
        self.service.manual.write_bytes(plistlib.dumps(self.value))

    def loaded_output(self, value=None, pid=123):
        value = value or self.value
        args = value["ProgramArguments"]
        result = "\tprogram = " + args[0] + "\n\targuments = {\n"
        result += "".join("\t\t" + arg + "\n" for arg in args) + "\t}\n\tenvironment = {\n"
        result += "".join(f"\t\t{key} => {item}\n" for key, item in value["EnvironmentVariables"].items())
        result += "\t}\n"
        if pid:
            result += f"\tpid = {pid}\n"
        return result

    def test_safe_defaults_and_options(self):
        args = self.value["ProgramArguments"]
        self.assertEqual(args, ["/opt/tart/tart", "run", "--no-audio", "--no-usb-accessories",
                                "--no-graphics", "--no-clipboard", "computer"])
        self.assertEqual(self.value["KeepAlive"], {"SuccessfulExit": False})
        self.assertEqual(self.value["ThrottleInterval"], 30)
        self.assertEqual(self.value["StandardOutPath"], "/dev/null")
        self.assertEqual(self.value["StandardErrorPath"], "/dev/null")
        custom = vm.definition(self.home, "/opt/with spaces/tart", "test-vm", True, True)
        self.assertEqual(custom["ProgramArguments"], ["/opt/with spaces/tart", "run",
                                                      "--no-audio", "--no-usb-accessories", "test-vm"])
        self.assertEqual(custom["EnvironmentVariables"]["TART_HOME"], str(self.home / ".tart"))
        for name in ("--flag", "../vm", "registry/vm", "", "a\n", "a" * 129):
            with self.subTest(name=name), self.assertRaises(ValueError):
                vm.definition(self.home, "/opt/tart", name)
        with self.assertRaises(ValueError):
            vm.definition(self.home, "tart")

    def test_host_and_session_guards(self):
        with patch.object(vm.os, "geteuid", return_value=0), patch.object(vm, "run") as run:
            with self.assertRaises(RuntimeError):
                vm.host_only()
            run.assert_not_called()
        with patch.object(vm.os, "geteuid", return_value=501), \
             patch.object(vm.os, "uname") as uname, patch.object(vm, "run") as run:
            uname.return_value.sysname = "Linux"
            with self.assertRaises(RuntimeError):
                vm.host_only()
            run.assert_not_called()
            uname.return_value.sysname = "Darwin"
            run.return_value.stdout = "VirtualMac2,1\n"
            with self.assertRaises(RuntimeError):
                vm.host_only()
            run.return_value.stdout = "Mac16,1\n"
            vm.host_only()
            self.assertEqual(run.call_args.args[0][:2], ["/bin/launchctl", "print"])

    def test_symlinks_and_unmanaged_plists_are_preserved(self):
        (self.home / "link").symlink_to(self.home)
        with self.assertRaises(RuntimeError):
            vm.safe_path(self.home, "link/file")
        with self.assertRaises(ValueError):
            vm.safe_path(self.home, "../file")
        self.service.manual.write_bytes(plistlib.dumps({"Label": "unmanaged"}))
        with self.assertRaises(RuntimeError):
            self.service.action("disable")
        self.assertEqual(plistlib.loads(self.service.manual.read_bytes()), {"Label": "unmanaged"})
        self.service.login.parent.mkdir(parents=True)
        self.service.login.symlink_to(self.service.manual)
        with self.assertRaises(RuntimeError):
            vm.Service(self.home)

    def test_configure_is_idempotent_and_loaded_changes_refused(self):
        with patch.object(self.service, "loaded", return_value="loaded"), \
             patch.object(self.service, "vm_state") as state:
            self.service.configure("/opt/tart/tart", "computer", False, False)
            state.assert_not_called()
            with self.assertRaises(RuntimeError):
                self.service.configure("/opt/tart/tart", "computer", True, False)
        with patch.object(self.service, "loaded", return_value=None), \
             patch.object(self.service, "vm_state", return_value="running"):
            # Configuring does not start, adopt, or stop an existing VM.
            self.service.configure("/opt/tart/tart", "computer", True, True)
        self.assertEqual(self.service.manual.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("--no-clipboard", self.service.installed()[1]["ProgramArguments"])

    def test_enable_disable_do_not_touch_running_process(self):
        with patch.object(vm, "run") as run, patch.object(self.service, "loaded") as loaded:
            for action in ("enable", "enable"):
                self.service.action(action)
                self.assertTrue(self.service.login.exists())
                self.assertFalse(self.service.manual.exists())
            for action in ("disable", "disable"):
                self.service.action(action)
                self.assertTrue(self.service.manual.exists())
                self.assertFalse(self.service.login.exists())
            run.assert_not_called()
            loaded.assert_not_called()

    def test_conflicting_plists_fail_closed(self):
        self.service.login.parent.mkdir(parents=True)
        self.service.login.write_bytes(self.service.manual.read_bytes())
        with self.assertRaises(RuntimeError):
            self.service.action("enable")

    def test_start_refuses_unmanaged_running_vm_and_missing_vm(self):
        with patch.object(self.service, "loaded", return_value=None), \
             patch.object(self.service, "vm_state", return_value="running"), \
             patch.object(vm, "run") as run:
            with self.assertRaises(RuntimeError):
                self.service.action("start")
            run.assert_not_called()
        with patch.object(self.service, "loaded", return_value=None), \
             patch.object(vm, "run") as run:
            run.return_value.stdout = "[]"
            with self.assertRaises(RuntimeError):
                self.service.action("start")
            self.assertEqual(run.call_count, 1)

    def test_start_and_stop_are_scoped_to_service(self):
        with patch.object(self.service, "loaded", return_value=None), \
             patch.object(self.service, "vm_state", return_value="stopped"), \
             patch.object(vm, "run") as run:
            self.service.action("start")
            run.assert_called_once_with(["/bin/launchctl", "bootstrap", self.service.domain,
                                         str(self.service.manual)])
            run.reset_mock()
            self.service.action("stop")
            run.assert_not_called()
        with patch.object(self.service, "loaded", return_value=self.loaded_output()), \
             patch.object(vm, "run") as run:
            self.service.action("start")
            run.assert_called_once_with(["/bin/launchctl", "kickstart", self.service.target])
            run.reset_mock()
            self.service.action("stop")
            run.assert_called_once_with(["/bin/launchctl", "bootout", self.service.target])
            self.assertTrue(self.service.manual.exists())

    def test_loaded_job_must_match_disk_before_start_or_stop(self):
        for old, new in (("/opt/tart/tart", "/other/tart"),
                         ("\t\tcomputer\n", "\t\tother-vm\n"),
                         ("TART_HOME => ", "OTHER_HOME => ")):
            loaded = self.loaded_output().replace(old, new)
            with patch.object(self.service, "loaded", return_value=loaded), \
                 patch.object(vm, "run") as run:
                for action in ("start", "stop"):
                    with self.subTest(action=action, changed=old), self.assertRaises(RuntimeError):
                        self.service.action(action)
                run.assert_not_called()

    def test_dormant_job_refuses_foreground_running_vm(self):
        with patch.object(self.service, "loaded", return_value=self.loaded_output(pid=None)), \
             patch.object(self.service, "vm_state", return_value="running"), \
             patch.object(vm, "run") as run:
            with self.assertRaises(RuntimeError):
                self.service.action("start")
            run.assert_not_called()

    def test_vm_state_uses_explicit_storage_and_local_source(self):
        with patch.object(vm, "run") as run:
            run.return_value.stdout = json.dumps([
                {"Source": "oci", "Name": "computer", "State": "running"},
                {"Source": "local", "Name": "computer", "State": "stopped"},
            ])
            self.assertEqual(self.service.vm_state(self.value), "stopped")
            self.assertEqual(run.call_args.kwargs["env"]["TART_HOME"], str(self.home / ".tart"))

    def test_launchctl_failures_are_not_treated_as_absent(self):
        with patch.object(vm.subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 113, stdout="")
            self.assertIsNone(self.service.loaded())
            run.return_value.returncode = 1
            with self.assertRaises(RuntimeError):
                self.service.loaded()

    def test_status_filters_raw_launchctl_output(self):
        output = io.StringIO()
        with patch.object(self.service, "loaded", return_value=(
                "private path\n\tstate = running\n\tpid = 123\n\tlast exit code = 1\n")), \
             patch.object(self.service, "vm_state", return_value="running"), redirect_stdout(output):
            self.service.action("status")
        self.assertNotIn("private path", output.getvalue())
        self.assertIn("pid = 123", output.getvalue())
        self.assertIn("Login startup: disabled", output.getvalue())


@unittest.skipUnless(os.environ.get("VM_SERVICE_LAUNCHD_TEST") == "1",
                     "Opt-in macOS launchd test with a synthetic process, never a VM")
class LaunchdIntegrationTests(unittest.TestCase):
    def test_real_launchd_lifecycle(self):
        def wait_for(predicate):
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                if predicate():
                    return
                time.sleep(0.2)
            self.fail("Synthetic launchd lifecycle timed out")

        with tempfile.TemporaryDirectory(prefix="computer-vm-service-test-") as directory, \
             patch.object(vm, "LABEL", f"local.computer.tart-vm.test.{os.getpid()}"):
            home = Path(directory)
            fake = home / "fake-tart"
            fake.write_text(f"#!{sys.executable}\n" + '''import json, os, pathlib, sys, time
home = pathlib.Path(os.environ["HOME"])
if sys.argv[1] == "list":
    print(json.dumps([{"Name": "computer", "Source": "local", "State": "stopped"}]))
else:
    (home / "pid").write_text(str(os.getpid()))
    while not (home / "exit").exists():
        time.sleep(0.1)
''')
            fake.chmod(0o700)
            service = vm.Service(home)
            service.configure(fake, "computer", False, False)
            self.assertFalse(service.login.exists())
            try:
                service.action("start")
                wait_for(lambda: (home / "pid").exists())
                first_pid = (home / "pid").read_text()
                service.action("start")
                self.assertEqual((home / "pid").read_text(), first_pid)
                service.action("enable")
                service.action("disable")
                self.assertEqual((home / "pid").read_text(), first_pid)
                vm.run(["/bin/launchctl", "kill", "SIGKILL", service.target])
                wait_for(lambda: (home / "pid").read_text() not in ("", first_pid))
                (home / "exit").touch()
                wait_for(lambda: "last exit code = 0" in (service.loaded() or ""))
                self.assertNotRegex(service.loaded(), r"\n\s*pid = [0-9]+")
                previous_pid = (home / "pid").read_text()
                (home / "exit").rename(home / "exited")
                service.action("start")
                wait_for(lambda: (home / "pid").read_text() not in ("", previous_pid))
            finally:
                service.action("stop")
            self.assertIsNone(service.loaded())


if __name__ == "__main__":
    unittest.main()
