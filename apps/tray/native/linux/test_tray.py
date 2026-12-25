import importlib.machinery
import importlib.util
from pathlib import Path
import tempfile
import time
import unittest

from gi.repository import Gio, GLib


loader = importlib.machinery.SourceFileLoader("ipab_tray", str(Path(__file__).with_name("ipab-tray")))
spec = importlib.util.spec_from_loader(loader.name, loader)
tray_module = importlib.util.module_from_spec(spec)
loader.exec_module(tray_module)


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


if __name__ == "__main__":
    unittest.main()
