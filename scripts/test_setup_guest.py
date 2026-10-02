import importlib.util
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("setup_guest", Path(__file__).with_name("setup-guest.py"))
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class GuestSetupTests(unittest.TestCase):
    def test_config_rejects_unsafe_and_colliding_repositories(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            config = {"dotfiles": "owner/dotfiles", "repositories": [], "ai_tools": ["pi"]}
            path.write_text(json.dumps(config))
            self.assertEqual(setup.configuration(path), config)
            for repos in (["../escape"], ["owner/../../escape"], ["--flag/repo"],
                          ["owner/repo", "other/Repo"], ["owner/repo.git"], [None], "owner/repo"):
                path.write_text(json.dumps(dict(config, repositories=repos)))
                with self.assertRaises(ValueError):
                    setup.configuration(path)
            path.write_text(json.dumps(dict(config, ai_tools=["shell"])))
            with self.assertRaises(ValueError):
                setup.configuration(path)

    def test_refuses_host_and_root(self):
        with patch.object(setup.os, "geteuid", return_value=0), patch.object(setup, "run") as run:
            with self.assertRaises(RuntimeError):
                setup.guest_only()
            run.assert_not_called()
        with patch.object(setup.os, "geteuid", return_value=501), \
             patch.object(setup.os, "uname") as uname, patch.object(setup, "run") as run:
            uname.return_value.sysname = "Darwin"
            run.return_value.stdout = "Mac16,1\n"
            with self.assertRaises(RuntimeError):
                setup.guest_only()
            run.return_value.stdout = "VirtualMac2,1\n"
            setup.guest_only()

    def test_refuses_destination_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            (home / "dev").symlink_to(home)
            with self.assertRaises(RuntimeError):
                setup.safe_path(home, "dev/me/repo")
            with self.assertRaises(ValueError):
                setup.safe_path(home, "../escape")

    def test_launch_agent_is_repeatable_and_preserves_unmanaged_file(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(setup, "run") as run, \
             patch.object(setup.subprocess, "run") as probe:
            home = Path(directory)
            executable = Path("/opt/homebrew/bin/tart-guest-agent")
            probe.return_value.returncode = 1
            setup.install_agent(home, executable)
            path = home / "Library/LaunchAgents" / (setup.LABEL + ".plist")
            original = path.read_bytes()
            definition = plistlib.loads(original)
            self.assertEqual(definition["ProgramArguments"], [str(executable), "--run-agent"])
            self.assertNotIn("UserName", definition)
            self.assertNotIn("StandardOutPath", definition)
            run.assert_called_once()
            probe.return_value.returncode = 0
            setup.install_agent(home, executable)
            self.assertEqual(path.read_bytes(), original)
            run.assert_called_once()
            path.write_bytes(plistlib.dumps({"Label": "unmanaged"}))
            with self.assertRaises(RuntimeError):
                setup.install_agent(home, executable)
            self.assertEqual(plistlib.loads(path.read_bytes()), {"Label": "unmanaged"})

    def test_clone_preserves_existing_checkout_and_rejects_wrong_origin(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(setup, "run") as run:
            path = Path(directory) / "repo"
            setup.clone("owner/repo", path)
            run.assert_called_once_with(["gh", "repo", "clone", "owner/repo", str(path)])
            path.mkdir()
            run.reset_mock()
            run.return_value = subprocess.CompletedProcess([], 0, stdout="https://github.com/owner/repo.git\n")
            setup.clone("owner/repo", path)
            self.assertEqual(run.call_count, 1)
            run.return_value.stdout = "https://github.com/other/repo.git\n"
            with self.assertRaises(RuntimeError):
                setup.clone("owner/repo", path)


if __name__ == "__main__":
    unittest.main()
