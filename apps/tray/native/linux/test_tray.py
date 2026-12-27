import importlib.machinery
import importlib.util
from copy import deepcopy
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
IDS = tray_module.IDS
FRAMES = json.loads(Path(__file__).with_name("ipab-tray").parents[1]
                    .joinpath("menu-replay.json").read_text(encoding="utf-8"))


def snapshot(index, scope, diagnostics=None, **overrides):
    frame = deepcopy(FRAMES[index])
    frame.update(sampledAt=int(time.time() * 1000), scopeLabel=str(scope))
    if "scopeDirectory" in frame:
        frame["scopeDirectory"] = str(scope)
    if "diagnosticDirectory" in frame:
        if diagnostics is None:
            del frame["diagnosticDirectory"]
        else:
            frame["diagnosticDirectory"] = str(diagnostics)
    return dict(frame, **overrides)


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
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.scope = self.root / "工作台 🚀 with spaces"
        self.scope.mkdir()
        self.logs = self.scope / "logs"
        self.logs.mkdir()
        self.diagnostics = self.root / "diagnostics"
        self.diagnostics.mkdir()
        self.tray = tray_module.Tray(Gio, GLib, None, "", [], 0)
        self.tray.bus = Bus()
        self.tray.child = Mock()
        self.tray.lock = -1   # Session locking is tested separately.
        self.tray.notice = Mock()
        environment = patch.dict(os.environ, XDG_CONFIG_HOME=str(self.root / "config"))
        environment.start()
        self.addCleanup(environment.stop)

    def sample(self, index, **overrides):
        frame = snapshot(index, self.scope, self.diagnostics, **overrides)
        self.tray.receive(frame)
        return frame

    def test_running_status_remains_valid_across_stable_poll_intervals(self):
        self.sample(2)
        title = self.tray.title
        start_mono, start_wall = time.monotonic(), time.time()
        self.tray.last_tick = (start_mono, start_wall)
        for elapsed in range(1, 31):
            with patch.object(time, "monotonic", return_value=start_mono + elapsed), \
                    patch.object(time, "time", return_value=start_wall + elapsed):
                self.tray.tick()
            self.assertEqual(self.tray.title, title)
        self.assertIn("Host: Running", title)

    def test_bridge_disconnect_replaces_the_confirmed_status_with_error(self):
        self.sample(2)
        self.tray.disconnected("Local client disconnected; reopen IPAB Tray")
        self.assertEqual(
            self.tray.title,
            "Host: Error · Local client disconnected; reopen IPAB Tray",
        )
        self.assertNotIn(IDS["stop"], self.tray.nodes)

    def receive(self, kind, **values):
        self.tray.receive(dict(v=2, seq=self.tray.received + 1, kind=kind, **values))

    def menu(self, method, fmt, args, sender=None):
        call = Call()
        self.tray.menu_call(None, sender, None, None, method, GLib.Variant(fmt, args), call)
        return call.result.unpack() if isinstance(call.result, GLib.Variant) else call.result

    def test_shared_snapshots_rebuild_the_menu_and_actions_keep_an_authority_window(self):
        for i, shared in enumerate(FRAMES):
            self.sample(i)
            _, (_, _, nodes) = self.menu("GetLayout", "(iias)", (0, -1, []))
            nodes = [(item, props, children) for item, props, children in nodes]
            self.assertEqual(len(nodes), len(shared["menu"]))
            self.assertEqual([props["label"] for _, props, _ in nodes[-3:]],
                             ["Diagnostics", "Start at Login", "Quit"])
            self.assertTrue(all(props.get("enabled", True) for _, props, _ in nodes[1:]))
            self.assertEqual(nodes[0][1]["label"], shared["menu"][0]["text"])
            children = nodes[-3][2]
            self.assertEqual([item for item, _, _ in children],
                             [IDS[node["id"]] for node in shared["menu"][-3]["children"]])
            self.assertTrue(all(props["enabled"] for _, props, _ in children))
        self.assertIn("LayoutUpdated", [signal[2] for signal in self.tray.bus.signals])
        self.assertIn("NewIcon", [signal[2] for signal in self.tray.bus.signals])
        self.tray.receive(snapshot(0, self.scope))
        self.assertNotIn(IDS["install"], self.tray.nodes)
        self.assertEqual(self.tray.valid_before, self.tray.sample_floor + 7000)

    def test_layout_depth_properties_and_root_only_poll(self):
        self.sample(0)
        diagnostics = IDS["diagnostics-menu"]
        rev, (_, _, roots) = self.menu("GetLayout", "(iias)", (0, 1, ["label"]))
        self.assertEqual(next(children for i, _, children in roots if i == diagnostics), [])
        self.assertEqual(self.menu("GetProperty", "(is)", (diagnostics, "children-display")), ("submenu",))
        _, (_, _, children) = self.menu("GetLayout", "(iias)", (diagnostics, 1, ["label"]))
        self.assertEqual([props["label"] for _, props, _ in children],
                         ["Workbench", "Copy Path", "State Directory", "Host Logs", "Tray Diagnostics"])
        self.tray.send = Mock()
        self.menu("AboutToShow", "(i)", (diagnostics,))
        self.tray.send.assert_not_called()
        self.menu("AboutToShow", "(i)", (0,))
        self.menu("AboutToShow", "(i)", (0,))
        self.tray.send.assert_called_once_with(kind="poll")
        self.sample(1)
        self.assertEqual(self.tray.send.call_count, 2)
        self.assertGreater(self.menu("GetLayout", "(iias)", (0, 0, []))[0], rev)

    def test_strict_invalid_frames_clear_the_last_control_tree(self):
        changes = [
            lambda frame: frame.update(v=1),
            lambda frame: frame.update(state="online"),
            lambda frame: frame.update(extra=True),
            lambda frame: frame.pop("scopeLabel"),
            lambda frame: frame["menu"].insert(2, frame["menu"][1]),
            lambda frame: frame["menu"][1].update(action="stop"),
            lambda frame: frame["menu"][-3]["children"].append(frame["menu"][-3]),
        ]
        for change in changes:
            with self.subTest(change=change):
                self.tray.client_disconnected = False
                seq = self.tray.received + 1
                self.sample(0, seq=seq)
                invalid = snapshot(0, self.scope, seq=seq + 1)
                change(invalid)
                self.tray.receive(invalid)
                self.assertTrue(self.tray.client_disconnected)
                self.assertNotIn(IDS["install"], self.tray.nodes)

    def test_exported_menu_rejects_an_unknown_event_id(self):
        parameters = GLib.Variant("(isvu)", (99, "clicked", GLib.Variant("s", ""), 0))
        call = Call()
        self.tray.menu_call(None, None, None, None, "Event", parameters, call)
        self.assertEqual(call.result[0], "org.freedesktop.DBus.Error.InvalidArgs")

    def test_full_pipe_does_not_stall_native_menu_and_expiry(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.tray.bridge_input = os.fdopen(writer, "wb")
        self.addCleanup(self.tray.close_bridge_input)
        os.set_blocking(writer, False)
        os.set_blocking(reader, False)
        sampled_at = int(time.time() * 1000) - 1000
        self.sample(0, seq=1, sampledAt=sampled_at)
        self.tray.activate(IDS["install"])
        control = json.loads(os.read(reader, 512))
        self.assertEqual(control["action"], "install")
        frame = self.sample(2, seq=2, sampledAt=sampled_at)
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
        self.assertEqual(self.tray.title, "Host: Error · Checking")
        self.tray.receive(dict(frame, seq=3))
        self.assertEqual(self.tray.title, "Host: Error · Checking")
        self.tray.tick()
        self.assertNotIn(IDS["openConsole"], self.tray.nodes)
        with self.assertRaises(BlockingIOError):
            os.write(writer, b"\0")
        with self.assertRaises(BlockingIOError):
            while os.read(reader, 4096):
                pass
        fresh = snapshot(2, self.scope, self.diagnostics, seq=4)
        fresh["menu"][0]["text"] = "Host: Running · 8 services"
        self.tray.receive(fresh)
        self.tray.receive(dict(frame, seq=5))
        self.assertEqual(self.tray.title, "Host: Running · 8 services")
        self.tray.activate(IDS["openConsole"])
        poll, sent = map(json.loads, os.read(reader, 512).splitlines())
        self.assertEqual(poll["kind"], "poll")
        self.assertEqual((sent["v"], sent["action"], sent["validBefore"]),
                         (2, "openConsole", fresh["sampledAt"] + 7000))
        self.tray.receive(dict(v=2, seq=6, kind="reply", id=sent["id"], result="done"))
        exited = Mock()
        self.tray.gtk = SimpleNamespace(main_quit=exited)
        with self.assertRaises(BlockingIOError):
            while True:
                os.write(writer, b"\0")
        start = time.monotonic()
        self.tray.activate(IDS["openConsole"])
        self.assertNotIn("desktop", self.tray.pending)
        self.assertEqual(self.tray.pending["control"][0], control["id"])
        self.tray.notice.assert_called_with("Local client busy; action not sent")
        self.tray.lock = None
        self.tray.activate(IDS["quit"])
        exited.assert_called_once()
        self.assertLessEqual(time.monotonic() - start, 1)
        print(f"Linux full pipe: native menu callbacks after {max(ms for _, ms in marks)*1000:.1f} ms; expiry, recovery and exit replayed")

    def test_wake_rejects_pending_desktop_launch_even_after_a_fresh_snapshot(self):
        self.sample(2)
        self.tray.send = Mock()
        self.tray.activate(IDS["state"])
        self.tray.last_tick = (time.monotonic() - 3, time.time() - 3)
        self.tray.tick()
        self.tray.send.assert_called_with(kind="refresh")
        self.sample(2, seq=self.tray.received + 1)
        with patch.object(self.tray.gio, "AppInfo") as app_info:
            self.receive("launch", id=1, target="directory", value=str(self.scope))
            app_info.launch_default_for_uri.assert_not_called()
        self.tray.send.assert_called_with(kind="ack", id=1, launched=False)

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
        frame = self.sample(2)
        dialog = Mock()
        self.tray.gtk = SimpleNamespace(
            MessageDialog=lambda **kwargs: dialog, MessageType=SimpleNamespace(WARNING=1),
            ButtonsType=SimpleNamespace(OK_CANCEL=1), ResponseType=SimpleNamespace(OK=0, CANCEL=1),
        )
        self.tray.send = Mock()
        dialog.run.return_value = 1
        self.tray.activate(IDS["stop"])
        self.tray.send.assert_not_called()
        dialog.set_default_response.assert_called_with(1)

        def change_selection():
            self.tray.receive(dict(frame, seq=4, revision=4))
            return 0

        dialog.run.side_effect = change_selection
        self.tray.activate(IDS["restart"])
        self.tray.send.assert_not_called()
        dialog.run.side_effect = None
        dialog.run.return_value = 0
        self.tray.activate(IDS["restart"])
        self.tray.send.assert_called_once_with(kind="request", id=1, revision=4,
                                               action="restart", confirmed=True)

    def test_stale_displayed_revision_cannot_dispatch_dbus_click(self):
        sender = ":1.19"
        self.sample(2)
        self.menu("GetLayout", "(iias)", (0, -1, []), sender)
        self.sample(2, seq=4, revision=4)
        self.tray.send = Mock()
        click = (IDS["openConsole"], "clicked", GLib.Variant("s", ""), 0)
        self.menu("Event", "(isvu)", click, sender)
        self.tray.send.assert_not_called()
        self.menu("GetLayout", "(iias)", (0, -1, []), sender)
        self.menu("Event", "(isvu)", click, sender)
        self.tray.send.assert_called_once_with(kind="request", id=1, revision=4,
                                               action="openConsole", confirmed=False)

    def test_login_rereads_external_changes_and_never_overwrites_a_conflict(self):
        self.sample(0)
        login = IDS["login"]

        def state():
            return self.tray.props(login)["toggle-state"].unpack()

        entry = self.tray.autostart
        self.assertEqual(state(), 0)
        entry.toggle()
        self.menu("AboutToShow", "(i)", (0,))
        self.assertEqual(state(), 1)
        self.tray.activate(login)
        self.assertEqual(state(), 0)
        self.assertFalse(entry.path.exists())
        conflict = b"unrelated launch configuration"
        entry.path.write_bytes(conflict)
        self.tray.activate(login)
        self.assertEqual(state(), -1)
        self.assertEqual(entry.path.read_bytes(), conflict)
        self.tray.notice.assert_called_once_with("Could not change login startup",
                                                 "Check the tray autostart entry and permissions")

    def test_full_action_replay_separates_desktop_from_control(self):
        self.tray.send = Mock()
        launch = Mock(return_value=True)
        self.tray.gio = SimpleNamespace(AppInfo=SimpleNamespace(launch_default_for_uri=launch))
        item = lambda name: self.tray.activate(IDS[name])

        def request(action):
            frame = self.tray.send.call_args.kwargs
            self.assertEqual(frame["action"], action)
            self.assertEqual(frame["revision"], self.tray.revision)
            return frame["id"]

        def desktop(name, action, target, value, expected_uri):
            item(name)
            id = request(action)
            self.receive("launch", id=id + 1000, target=target, value=value)
            self.receive("launch", id=id, target=target, value=value)
            self.tray.send.assert_called_with(kind="ack", id=id, launched=True)
            launch.assert_called_with(expected_uri, None)
            before = launch.call_count
            self.receive("launch", id=id, target=target, value=value)
            self.assertEqual(launch.call_count, before)
            self.receive("reply", id=id, result="done")

        self.sample(0)
        item("install")
        install = request("install")
        item("install")
        self.tray.notice.assert_called_with("Busy")
        self.sample(1, seq=2)
        item("workbench")
        self.tray.notice.assert_called_with("Workbench", str(self.scope))
        self.tray.copy = Mock()
        item("copy")
        self.tray.copy.assert_called_once_with(str(self.scope))
        desktop("state", "state", "directory", str(self.scope), self.scope.as_uri())
        self.assertEqual(self.tray.pending["control"][0], install)
        self.receive("reply", id=install, result="failed", code="INSTALL_FAILED")
        self.tray.notice.assert_called_with("Install failed", "View diagnostics")

        self.sample(2, seq=self.tray.received + 1)
        url = "http://127.0.0.1:8080/a/activity#v1." + "a" * 43
        desktop("openConsole", "openConsole", "browser", url, url)
        dialog = Mock()
        dialog.run.return_value = 0
        self.tray.gtk = SimpleNamespace(
            MessageDialog=lambda **kwargs: dialog, MessageType=SimpleNamespace(WARNING=1),
            ButtonsType=SimpleNamespace(OK_CANCEL=1), ResponseType=SimpleNamespace(OK=0, CANCEL=1),
        )
        for action in ("stop", "restart"):
            item(action)
            self.assertTrue(self.tray.send.call_args.kwargs["confirmed"])
            id = request(action)
            if action == "restart":
                self.receive("reply", id=id, result="failed", code="START_UNCONFIRMED")
                self.tray.notice.assert_called_with("Restart failed", "View diagnostics")
            else:
                self.receive("reply", id=id, result="done")
        self.sample(4, seq=self.tray.received + 1)
        item("start")
        self.receive("reply", id=request("start"), result="failed", code="START_UNCONFIRMED")
        self.tray.notice.assert_called_with("Start failed", "View diagnostics")
        self.sample(5, seq=self.tray.received + 1)
        for name in ("open-logs", "logs"):
            desktop(name, "logs", "directory", str(self.logs), self.logs.as_uri())
        self.sample(6, seq=self.tray.received + 1)
        self.assertNotIn(IDS["state"], self.tray.nodes)
        self.assertNotIn(IDS["logs"], self.tray.nodes)
        desktop("diagnostics", "diagnostics", "directory", str(self.diagnostics), self.diagnostics.as_uri())
        self.tray.receive(snapshot(6, self.scope, seq=self.tray.received + 1))
        self.tray.send.reset_mock()
        item("diagnostics")
        self.tray.notice.assert_called_with("DIAGNOSTICS_UNAVAILABLE",
                                            "Check tray storage permissions or reopen IPAB Tray")
        self.tray.lock = None
        self.tray.gtk.main_quit = Mock()
        item("quit")
        self.tray.gtk.main_quit.assert_called_once_with()
        self.tray.send.assert_not_called()

    def test_replaced_diagnostic_binding_and_mismatched_directory_are_rejected(self):
        self.sample(0)
        self.tray.send = Mock()
        launch = Mock()
        self.tray.gio = SimpleNamespace(AppInfo=SimpleNamespace(launch_default_for_uri=launch))
        self.tray.activate(IDS["diagnostics"])
        self.receive("launch", id=1, target="directory", value=str(self.diagnostics) + "/")
        self.tray.send.assert_called_with(kind="ack", id=1, launched=False)
        self.receive("reply", id=1, result="failed")
        self.tray.activate(IDS["diagnostics"])
        replacement = self.root / "replacement"
        replacement.mkdir()
        self.tray.receive(snapshot(1, self.scope, replacement, seq=self.tray.received + 1))
        self.receive("launch", id=2, target="directory", value=str(replacement))
        self.tray.send.assert_called_with(kind="ack", id=2, launched=False)
        launch.assert_not_called()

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
