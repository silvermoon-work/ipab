import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest

from test_tray import Gio, GLib, install_fixture, tray_module as tray


VARIANT = GLib.Variant
PROPERTIES = "org.freedesktop.DBus.Properties"
DBUS = "org.freedesktop.DBus"
WATCHER_XML = f"""<node><interface name="{tray.WATCHER}">
 <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
 <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
 <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
</interface></node>"""

BRIDGE = """
import json
from pathlib import Path
import sys
import time

def send(seq, kind, **fields):
    print(json.dumps(dict(v=1, seq=seq, kind=kind, **fields)), flush=True)

if sys.argv[1] == "--record-diagnostic":
    Path("recorded-diagnostic").write_text(json.dumps(sys.argv[2:]))
    sys.exit(0)

def snapshot(seq, **fields):
    send(seq, "snapshot", revision=2, sampledAt=int(time.time()*1000), scopeLabel=sys.argv[2],
         scopeDirectory=sys.argv[2], host="online", kernel="healthy", running=2, allowed=["state"], **fields)

snapshot(1)
for line in sys.stdin:
    request = json.loads(line)
    if request["kind"] == "request":
        assert request["action"] == "state" and request["revision"] == 2
        send(2, "launch", id=request["id"], target="directory", value="/not-the-workbench")
    elif request["kind"] == "ack":
        assert request["launched"] is False
        send(3, "reply", id=request["id"], result="failed", code="DISPATCH_FAILED")
        snapshot(4, reason="MANAGED_UNAVAILABLE")
"""


class DesktopBusTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.runtime = self.root / "runtime"
        self.runtime.mkdir(mode=0o700)
        self.executable, _ = install_fixture(self.root)
        shutil.copyfile(tray.__file__, self.executable)
        (self.root / "dist" / "bridge.js").write_text(BRIDGE)
        self.child = None
        self.bus = Gio.DBusConnection.new_for_address_sync(
            os.environ["DBUS_SESSION_BUS_ADDRESS"],
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
        self.addCleanup(self.bus.close_sync, None)
        self.item = None
        self.host = True
        self.stall = False
        self.loop = GLib.MainLoop()
        self.worker = threading.Thread(target=self.loop.run, daemon=True)
        self.worker.start()
        self.addCleanup(self.stop_loop)
        self.addCleanup(self.stop)

    def stop_loop(self):
        GLib.idle_add(self.loop.quit)
        self.worker.join(2)

    def run_tray(self, **overrides):
        start = time.monotonic()
        env = dict(os.environ) | {"NO_AT_BRIDGE": "1", "XDG_CONFIG_HOME": str(self.root / "config"),
                                  "XDG_RUNTIME_DIR": str(self.runtime)} | overrides
        self.child = subprocess.Popen(
            ["/usr/bin/python3", self.executable, "--state-dir", str(self.root)],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        return start

    def stop(self):
        if self.child is not None:
            if self.child.poll() is None:
                self.child.kill()
            self.child.communicate(timeout=3)

    def call(self, service, path, interface, method, parameters=None):
        return self.bus.call_sync(service, path, interface, method, parameters, None,
                                  Gio.DBusCallFlags.NO_AUTO_START, 1000, None).unpack()

    def register_watcher(self):
        self.node = Gio.DBusNodeInfo.new_for_xml(WATCHER_XML)
        tray.register_bus_object(self.bus, tray.WATCHER_PATH, self.node.interfaces[0],
                                 self.register_item, self.get_property)
        self.assertEqual(self.call(DBUS, "/org/freedesktop/DBus", DBUS, "RequestName",
                                   VARIANT("(su)", (tray.WATCHER, 4))), (1,))

    def register_item(self, _bus, sender, _path, _interface, _method, parameters, reply):
        if not self.stall:
            self.item = sender
            reply.return_value(None)

    def get_property(self, _bus, _sender, _path, _interface, name):
        if name == "IsStatusNotifierHostRegistered":
            return VARIANT("b", self.host)
        return VARIANT("as", [self.item + tray.ITEM_PATH] if self.item else [])

    def assert_degraded(self, start, message):
        _, error = self.child.communicate(timeout=max(0.1, 5 - (time.monotonic() - start)))
        self.assertLessEqual(time.monotonic() - start, 5)
        self.assertEqual(self.child.returncode, 0)
        self.assertEqual(len(error.splitlines()), 1, error)
        self.assertIn(message, error)
        self.assertIn("ipab host status --json", error)

    def test_graphical_session_required(self):
        self.assert_degraded(self.run_tray(DISPLAY="", WAYLAND_DISPLAY=""), "No graphical session")
        self.assert_recorded("LINUX_NO_GRAPHICS", "--state-dir", str(self.root))

    def test_unsafe_artifact_cannot_record_degradation_or_start_client(self):
        self.root.joinpath("node-version.txt").chmod(0o666)
        self.assert_degraded(self.run_tray(DISPLAY="", WAYLAND_DISPLAY=""), "No graphical session")
        self.assertFalse((self.root / "recorded-diagnostic").exists())
        self.run_tray()
        _, error = self.child.communicate(timeout=3)
        self.assertEqual(self.child.returncode, 1)
        self.assertIn("unsafe tray installation", error)

    def test_existing_bus_required(self):
        self.assert_degraded(self.run_tray(DBUS_SESSION_BUS_ADDRESS=""), "No existing local Unix")
        self.assert_recorded("LINUX_NO_SESSION_BUS", "--state-dir", str(self.root))

    def test_invalid_bus_address_is_rejected_before_graphics_initialization(self):
        self.assert_degraded(self.run_tray(DBUS_SESSION_BUS_ADDRESS="autolaunch:", DISPLAY="invalid"),
                             "No existing local Unix")
        self.assert_recorded("LINUX_NO_SESSION_BUS", "--state-dir", str(self.root))

    def test_missing_python_graphics_dependency(self):
        start = time.monotonic()
        self.child = subprocess.Popen(
            ["/usr/bin/python3", "-S", self.executable],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assert_degraded(start, "PyGObject or GTK3 is unavailable")
        self.assert_recorded("LINUX_MISSING_DEPENDENCIES")

    def assert_recorded(self, *args):
        self.assertEqual(json.loads((self.root / "recorded-diagnostic").read_text()), list(args))

    def test_no_watcher(self):
        self.assert_degraded(self.run_tray(), "No usable StatusNotifier watcher or host")

    def test_no_registered_host(self):
        self.host = False
        self.register_watcher()
        self.assert_degraded(self.run_tray(), "No registered StatusNotifier host")

    def test_registration_timeout(self):
        self.stall = True
        self.register_watcher()
        self.assert_degraded(self.run_tray(), "register")
        self.assert_recorded("LINUX_NO_TRAY", "--state-dir", str(self.root))

    def wait_for(self, check):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if check():
                return
            time.sleep(0.02)
        self.fail("Desktop adapter did not converge")

    def test_registered_menu_updates_and_exits_after_host_loss(self):
        self.register_watcher()
        signals = []
        self.bus.signal_subscribe(None, None, None, None, None, Gio.DBusSignalFlags.NONE,
                                  lambda *event: signals.append(event[4]))
        self.run_tray()
        self.wait_for(lambda: self.item and "NewIcon" in signals and "ItemsPropertiesUpdated" in signals)

        def menu(method, parameters):
            return self.call(self.item, tray.MENU_PATH, tray.MENU, method, parameters)

        def label(item):
            return menu("GetProperty", VARIANT("(is)", (item, "label")))[0]

        def click(item):
            return menu("Event", VARIANT("(isvu)", (item, "clicked", VARIANT("s", ""), 0)))

        self.assertEqual(label(4), "Running services: 2")
        self.assertEqual(menu("GetProperty", VARIANT("(is)", (12, "toggle-state"))), (0,))
        click(12)
        self.assertEqual(menu("GetProperty", VARIANT("(is)", (12, "toggle-state"))), (1,))
        click(12)
        self.assertEqual(menu("GetProperty", VARIANT("(is)", (12, "toggle-state"))), (0,))
        click(10)
        self.wait_for(lambda: label(5) == "Check Host registration with ipab host service-status")
        self.assertEqual(label(tray.RESULT_ITEM), "Check the default browser or file manager")
        start = time.monotonic()
        self.host = False
        self.bus.emit_signal(None, tray.WATCHER_PATH, tray.WATCHER,
                             "StatusNotifierHostUnregistered", None)
        self.assert_degraded(start, "StatusNotifier host unregistered")
        self.assert_recorded("LINUX_TRAY_LOST", "--state-dir", str(self.root))


if __name__ == "__main__":
    unittest.main()
