import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from gi.repository import Gio, GLib


loader = importlib.machinery.SourceFileLoader("ipab_tray", str(Path(__file__).with_name("ipab-tray")))
spec = importlib.util.spec_from_loader(loader.name, loader)
tray_module = importlib.util.module_from_spec(spec)
loader.exec_module(tray_module)


def install_fixture(root):
    executable = root / "ipab-tray"
    executable.write_text("")
    node = root / "node"
    node.write_text(
        '#!/bin/sh\n'
        'test -z "${NODE_OPTIONS+x}" || exit 3\n'
        'if [ "$1" = --version ]; then printf "v24.1.2\\n"; exit; fi\n'
        'exec /usr/bin/python3 "$@"\n'
    )
    node.chmod(0o700)
    (root / "node-path.txt").write_text(str(node) + "\n")
    (root / "node-version.txt").write_text("v24.1.2\n")
    for relative in ["package.json", "dist/bridge.js", "node_modules/@ipab/host/package.json",
                     "node_modules/@ipab/host-client/package.json"]:
        file = root / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("{}")
    return executable, node


class Bus:
    def __init__(self):
        self.signals = []

    def emit_signal(self, destination, path, interface, name, parameters):
        self.signals.append((path, interface, name, parameters))


class Call:
    def return_value(self, value):
        self.result = value

    def return_dbus_error(self, name, message):
        self.result = (name, message)


class TrayTest(unittest.TestCase):
    def setUp(self):
        self.tray = tray_module.Tray(Gio, GLib, None, "", [], 0)
        self.tray.bus = Bus()
        self.tray.child = Mock()

    def test_snapshot_changes_the_live_dbus_menu_without_counting_unknown_as_zero(self):
        frame = dict(v=1, seq=1, kind="snapshot", revision=1, sampledAt=time.time() * 1000,
                     host="online", kernel="healthy", running=0, scopeLabel="/state",
                     allowed=["openConsole", "state"])
        self.tray.receive(frame)
        self.assertIn("ItemsPropertiesUpdated", [signal[2] for signal in self.tray.bus.signals])
        self.assertIn("NewIcon", [signal[2] for signal in self.tray.bus.signals])
        self.assertEqual(self.tray.props(4)["label"].unpack(), "Running services: 0")
        self.assertTrue(self.tray.props(6)["enabled"].unpack())
        self.tray.receive(dict(frame, seq=2, running=None))
        self.tray.receive(dict(frame, seq=1, running=100))
        self.assertEqual(self.tray.props(4)["label"].unpack(), "Running services: Unknown")
        self.tray.valid_until = time.monotonic() - 0.1
        self.tray.tick()
        self.assertFalse(self.tray.props(6)["enabled"].unpack())
        self.assertEqual(self.tray.props(2)["label"].unpack(), "Host: Fault")

    def test_exported_menu_rejects_an_unknown_event_id(self):
        parameters = GLib.Variant("(isvu)", (99, "clicked", GLib.Variant("s", ""), 0))
        call = Call()
        self.tray.menu_call(None, None, None, None, "Event", parameters, call)
        self.assertEqual(call.result[0], "org.freedesktop.DBus.Error.InvalidArgs")

    def test_full_pipe_does_not_stall_native_menu_and_expiry(self):
        frame = dict(v=1, seq=1, kind="snapshot", revision=1, sampledAt=time.time() * 1000,
                     host="online", kernel="healthy", running=4, scopeLabel="/state", allowed=[])
        self.tray.receive(frame)
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.tray.bridge_input = os.fdopen(writer, "wb")
        self.addCleanup(self.tray.close_bridge_input)
        os.set_blocking(writer, False)
        with self.assertRaises(BlockingIOError):
            while True:
                os.write(writer, b"\0")
        loop = GLib.MainLoop()
        marks = []
        self.tray.last_tick = (time.monotonic() - 3, time.time() - 3)
        start = time.monotonic()

        def tick():
            self.tray.tick()  # The wake refresh attempts a real write to the full pipe.
            return False

        def menu():
            for _ in range(2):
                call = Call()
                self.tray.menu_call(None, None, None, None, "AboutToShow", GLib.Variant("(i)", (0,)), call)
                marks.append((call.result.unpack(), time.monotonic() - start))
            loop.quit()
            return False

        GLib.idle_add(tick)
        GLib.idle_add(menu)
        loop.run()
        self.assertEqual([result for result, _ in marks], [(False,), (False,)])
        self.assertLessEqual(max(elapsed for _, elapsed in marks), 1)
        self.tray.valid_until = time.monotonic() - 0.01
        self.tray.tick()
        self.assertEqual(self.tray.labels[2], "Host: Fault")
        self.assertEqual(self.tray.labels[4], "Running services: Unknown")
        with self.assertRaises(BlockingIOError):
            os.write(writer, b"\0")
        os.read(reader, 4096)
        self.tray.receive(dict(frame, seq=2, sampledAt=time.time() * 1000, running=8))
        self.tray.receive(dict(frame, seq=3, running=99))
        self.assertEqual(self.tray.labels[4], "Running services: 8")
        exited = Mock()
        self.tray.gtk = SimpleNamespace(main_quit=exited)
        with self.assertRaises(BlockingIOError):
            while True:
                os.write(writer, b"\0")
        start = time.monotonic()
        self.tray.activate(tray_module.EXIT_ITEM)
        exited.assert_called_once()
        self.assertLessEqual(time.monotonic() - start, 1)
        print(f"Linux full pipe: native menu callbacks after {max(ms for _, ms in marks)*1000:.1f} ms; expiry, recovery and exit replayed")

    def test_uses_new_bus_registration_without_invoking_the_deprecated_binding(self):
        legacy = Mock(side_effect=DeprecationWarning("Gio.DBusConnection.register_object is deprecated"))
        current = Mock(return_value=1)
        bus = SimpleNamespace(register_object=legacy, register_object_with_closures2=current)
        interface = Gio.DBusNodeInfo.new_for_xml(tray_module.ITEM_XML).interfaces[0]
        prop = self.tray.item_property
        self.assertEqual(tray_module.register_bus_object(bus, tray_module.ITEM_PATH, interface, None, prop), 1)
        current.assert_called_once_with(tray_module.ITEM_PATH, interface, None, prop, None)
        legacy.assert_not_called()

    def test_managed_confirmation_does_not_rebind_after_the_selection_changes(self):
        frame = dict(v=1, seq=1, kind="snapshot", revision=1, sampledAt=time.time() * 1000,
                     host="online", kernel="healthy", running=0, scopeLabel="/state",
                     allowed=["stop", "restart"])
        self.tray.receive(frame)
        dialog = Mock()
        self.tray.gtk = SimpleNamespace(
            MessageDialog=lambda **kwargs: dialog, MessageType=SimpleNamespace(WARNING=1),
            ButtonsType=SimpleNamespace(OK_CANCEL=1), ResponseType=SimpleNamespace(OK=0, CANCEL=1),
        )
        self.tray.send = Mock()
        dialog.run.return_value = 1
        self.tray.activate(8)
        self.tray.send.assert_not_called()
        dialog.set_default_response.assert_called_with(1)

        def change_selection():
            self.tray.receive(dict(frame, seq=2, revision=2))
            return 0

        dialog.run.side_effect = change_selection
        self.tray.activate(9)
        self.tray.send.assert_not_called()
        dialog.run.side_effect = None
        dialog.run.return_value = 0
        self.tray.activate(9)
        self.tray.send.assert_called_once_with(kind="request", id=1, revision=2,
                                               action="restart", confirmed=True)

    def test_reply_and_following_snapshot_preserve_the_action_result_independently(self):
        frame = dict(v=1, seq=1, kind="snapshot", revision=1, sampledAt=time.time() * 1000,
                     host="online", kernel="healthy", running=0, scopeLabel="/state",
                     allowed=["start"])
        self.tray.receive(frame)
        self.tray.send = Mock()
        self.tray.activate(7)
        reply = dict(v=1, seq=2, kind="reply", id=1, result="failed", code="MANAGED_CONFLICT")
        self.tray.receive(reply)
        self.tray.receive(dict(frame, seq=3, reason="MANAGED_UNAVAILABLE"))
        self.tray.receive(dict(reply, seq=4))
        self.tray.receive(dict(frame, seq=5, reason="MANAGED_UNAVAILABLE"))
        self.assertEqual(self.tray.labels[5], "Check Host registration with ipab host service-status")
        self.assertEqual(self.tray.labels[tray_module.RESULT_ITEM],
                         "Managed Host changed; review its status and retry")
        self.assertIsNone(self.tray.pending)
        self.tray.send.assert_called_once()

    def test_diagnostics_never_use_state_path_and_require_exact_real_snapshot_path(self):
        frame = dict(v=1, seq=1, kind="snapshot", revision=1, sampledAt=time.time() * 1000,
                     host="off", kernel="unknown", running=None, scopeLabel="/state",
                     allowed=["diagnostics"])
        item = tray_module.DIAGNOSTICS_ITEM
        self.tray.receive(frame)
        self.assertFalse(self.tray.props(item)["enabled"].unpack())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            diagnostics = root / "logs"
            diagnostics.mkdir()
            link = root / "link"
            link.symlink_to(diagnostics)
            self.tray.receive(dict(frame, seq=2, diagnosticDirectory=str(diagnostics)))
            self.tray.send = Mock()
            self.tray.gio = SimpleNamespace(AppInfo=Mock())
            self.tray.activate(item)
            self.tray.receive(dict(v=1, seq=3, kind="launch", id=1, target="directory",
                                   value=str(diagnostics) + "/"))
            self.tray.send.assert_called_with(kind="ack", id=1, launched=False)
            self.tray.gio.AppInfo.launch_default_for_uri.assert_not_called()
            self.assertFalse(tray_module.valid_target("diagnostics", "directory", str(link),
                                                      "/state", str(link)))
            self.tray.receive(dict(v=1, seq=4, kind="reply", id=1, result="failed"))
            self.tray.activate(item)
            self.tray.receive(dict(v=1, seq=5, kind="launch", id=2, target="directory",
                                   value=str(diagnostics)))
            self.tray.gio.AppInfo.launch_default_for_uri.assert_called_once_with(diagnostics.as_uri(), None)
            self.tray.receive(dict(frame, seq=6, diagnosticDirectory="relative"))
            self.assertTrue(self.tray.client_disconnected)

    def test_browser_and_directory_handoffs_are_narrow(self):
        url = "http://127.0.0.1:8080/a/activity#v1." + "a" * 43
        validate = tray_module.valid_target
        self.assertTrue(validate("openConsole", "browser", url, "/state"))
        for invalid in [url.replace("127.0.0.1", "localhost"), url.replace("8080", "99999"),
                        url + "\n", url.replace("activity", ".."), url.replace("#", "?#")]:
            self.assertFalse(validate("openConsole", "browser", invalid, "/state"))
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as other:
            self.assertTrue(validate("state", "directory", first, first))
            self.assertFalse(validate("state", "directory", other, first))

    def test_autostart_round_trips_literal_arguments_and_only_removes_its_own_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            executable = root / 'tray $`%"\\ launcher'
            scope = root / '工作台 $(discard) `%f"\\'
            result = root / "arguments"
            executable.write_text(
                "#!/usr/bin/python3\nimport json, sys\nfrom pathlib import Path\n"
                f"Path({str(result)!r}).write_text(json.dumps(sys.argv[1:]))\n",
                encoding="utf-8",
            )
            executable.chmod(0o700)
            entry = tray_module.Autostart(GLib, executable, scope, root)
            self.assertFalse(entry.enabled())
            self.assertTrue(entry.toggle())
            self.assertIn(b"Terminal=false\n", entry.path.read_bytes())
            info = Gio.DesktopAppInfo.new_from_filename(str(entry.path))
            self.assertIsNotNone(info)
            self.assertTrue(info.launch([], None))
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                try:
                    args = json.loads(result.read_text())
                    break
                except (FileNotFoundError, json.JSONDecodeError):
                    time.sleep(0.01)
            else:
                self.fail("Desktop entry did not launch the executable")
            self.assertEqual(args, ["--state-dir", str(scope)])
            self.assertFalse(entry.toggle())
            self.assertFalse(entry.path.exists())
            conflict = b"[Desktop Entry]\nType=Application\nName=Existing\nExec=/usr/bin/true\n"
            entry.path.write_bytes(conflict)
            with self.assertRaises(PermissionError):
                entry.toggle()
            self.assertEqual(entry.path.read_bytes(), conflict)

    def test_autostart_rejects_symlinked_entry_or_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            other = root / "other"
            other.mkdir()
            entry = tray_module.Autostart(GLib, root / "tray", root / "state", root)
            entry.path.parent.symlink_to(other, target_is_directory=True)
            with self.assertRaises(PermissionError):
                entry.toggle()
            self.assertEqual(list(other.iterdir()), [])
            entry.path.parent.unlink()
            entry.path.parent.mkdir()
            target = other / "entry"
            target.write_bytes(entry.expected)
            entry.path.symlink_to(target)
            with self.assertRaises(OSError):
                entry.toggle()
            self.assertEqual(target.read_bytes(), entry.expected)

    def test_graphical_session_lock_cannot_cross_scope_or_follow_a_symlink(self):
        with tempfile.TemporaryDirectory() as runtime:
            first = tray_module.lock_session(runtime, "session", "/state")
            entry, = Path(runtime).iterdir()
            try:
                with self.assertRaises(BlockingIOError):
                    tray_module.lock_session(runtime, "session", "/state")
                os.close(tray_module.lock_session(runtime, "session", "/other"))
                os.close(tray_module.lock_session(runtime, "other", "/state"))
            finally:
                os.close(first)
            os.close(tray_module.lock_session(runtime, "session", "/state"))
            entry.unlink()
            entry.symlink_to("/dev/null")
            with self.assertRaises(OSError):
                tray_module.lock_session(runtime, "session", "/state")


class PreflightTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.executable, self.node = install_fixture(self.root)

    def preflight(self, seconds=3):
        return tray_module.preflight(self.executable, time.monotonic() + seconds)

    def test_pins_exact_version_and_strips_node_environment(self):
        with patch.dict(os.environ, {"NODE_OPTIONS": "--require /must-not-be-loaded"}):
            command, env, root = self.preflight()
        self.assertEqual(command, [self.node, self.root / "dist" / "bridge.js"])
        self.assertEqual(root, self.root)
        self.assertNotIn("NODE_OPTIONS", env)
        (self.root / "node-version.txt").write_text("v24.1.3\n")
        with self.assertRaisesRegex(RuntimeError, "version does not match"):
            self.preflight()

    def test_rejects_out_of_budget_or_excess_output_version_probe(self):
        self.node.write_text("#!/bin/sh\nwhile :; do printf X; done\n")
        with self.assertRaisesRegex(RuntimeError, "version does not match"):
            self.preflight()
        self.node.write_text("#!/bin/sh\nsleep 20\n")
        start = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "probe timed out"):
            self.preflight(0.2)
        self.assertLess(time.monotonic() - start, 1)

    def test_rejects_untrusted_artifact_before_running_node(self):
        for relative in ("", "dist", "dist/bridge.js", "node-path.txt", "node-version.txt",
                         "node_modules/@ipab/host-client/package.json"):
            with self.subTest(relative=relative):
                path = self.root / relative
                mode = path.stat().st_mode
                path.chmod(mode | 0o020)
                try:
                    with patch.object(tray_module, "verify_node_version") as probe:
                        with self.assertRaisesRegex(RuntimeError, "unsafe tray installation"):
                            self.preflight()
                        probe.assert_not_called()
                finally:
                    path.chmod(mode)
        path = self.root / "dist" / "bridge.js"
        path.unlink()
        path.symlink_to(self.root / "package.json")
        with self.assertRaisesRegex(RuntimeError, "unsafe tray installation"):
            self.preflight()

    def test_rejects_symlink_non_executable_and_writable_node_paths(self):
        node_path = self.root / "node-path.txt"
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        outside = Path(directory.name)
        self.node = self.node.rename(outside / self.node.name)
        node_path.write_text(str(self.node) + "\n")
        for mode in (0o600, 0o702):
            self.node.chmod(mode)
            with self.assertRaisesRegex(RuntimeError, "unsafe configured Node executable"):
                self.preflight()
        self.node.chmod(0o700)
        outside.chmod(0o722)
        with self.assertRaisesRegex(RuntimeError, "unsafe configured Node executable"):
            self.preflight()
        outside.chmod(0o700)
        alias = outside / "alias"
        alias.symlink_to(self.node)
        node_path.write_text(str(alias) + "\n")
        with self.assertRaisesRegex(RuntimeError, "unsafe configured Node executable"):
            self.preflight()
        node_path.write_text("node\n")
        with self.assertRaisesRegex(RuntimeError, "Invalid tray Node configuration"):
            self.preflight()


if __name__ == "__main__":
    unittest.main()
