"""iOS app project assets committed from the Capacitor ios/ project.

These tests pin the privacy manifest, app icon, neutral launch screen, and git
wiring so the project stays synced-ready without committing generated build
output or real signing/identity values.
"""

from __future__ import annotations

import json
import plistlib
import re
import struct
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from tests.python.helpers import ROOT

IOS = ROOT / "ios"
APP = IOS / "App"
APP_SRC = APP / "App"
PBXPROJ = APP / "App.xcodeproj" / "project.pbxproj"
PRIVACY = APP_SRC / "PrivacyInfo.xcprivacy"
INFO = APP_SRC / "Info.plist"
LAUNCH = APP_SRC / "Base.lproj" / "LaunchScreen.storyboard"
ICONSET = APP_SRC / "Assets.xcassets" / "AppIcon.appiconset"
ICON = ICONSET / "AppIcon-512@2x.png"


def read_plist(path: Path) -> dict:
    with path.open("rb") as fh:
        return plistlib.load(fh)


def pbx_section(text: str, name: str) -> str:
    match = re.search(
        rf"/\* Begin {name} section \*/\n(.*?)\n/\* End {name} section \*/",
        text,
        flags=re.S,
    )
    if match is None:
        raise AssertionError(f"missing pbxproj section {name}")
    return match.group(1)


def strip_pbx_comments_and_strings(text: str) -> str:
    out: list[str] = []
    i = 0
    while i < len(text):
        if text.startswith("//", i):
            end = text.find("\n", i)
            i = len(text) if end == -1 else end
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end == -1:
                raise AssertionError("unterminated pbxproj comment")
            i = end + 2
        elif text[i] == '"':
            i += 1
            while i < len(text) and text[i] != '"':
                if text[i] == "\\":
                    i += 1
                i += 1
            if i >= len(text):
                raise AssertionError("unterminated pbxproj string")
            i += 1
        else:
            out.append(text[i])
            i += 1
    return "".join(out)


def active_gitignore_lines(path: Path) -> list[str]:
    lines = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#"):
            lines.append(line)
    return lines


class PrivacyManifestTests(unittest.TestCase):
    def test_privacy_manifest_parses_with_required_declarations(self):
        info = read_plist(PRIVACY)
        self.assertIs(info.get("NSPrivacyTracking"), False)
        self.assertEqual(info.get("NSPrivacyTrackingDomains"), [])
        self.assertEqual(info.get("NSPrivacyCollectedDataTypes"), [])

        entries = info.get("NSPrivacyAccessedAPITypes")
        self.assertIsInstance(entries, list)
        reasons = {
            entry["NSPrivacyAccessedAPIType"]: entry["NSPrivacyAccessedAPITypeReasons"]
            for entry in entries
        }
        self.assertEqual(
            reasons,
            {
                "NSPrivacyAccessedAPICategoryUserDefaults": ["CA92.1"],
                "NSPrivacyAccessedAPICategoryFileTimestamp": ["C617.1"],
                "NSPrivacyAccessedAPICategoryDiskSpace": ["E174.1"],
            },
        )

    def test_privacy_manifest_is_in_app_resources_build_phase(self):
        text = PBXPROJ.read_text(encoding="utf-8")
        build_files = pbx_section(text, "PBXBuildFile")
        file_refs = pbx_section(text, "PBXFileReference")
        groups = pbx_section(text, "PBXGroup")
        resources = pbx_section(text, "PBXResourcesBuildPhase")

        match = re.search(
            r"([0-9A-F]{24}) /\* PrivacyInfo\.xcprivacy in Resources \*/ = "
            r"\{isa = PBXBuildFile; fileRef = ([0-9A-F]{24}) /\* PrivacyInfo\.xcprivacy \*/; \};",
            build_files,
        )
        self.assertIsNotNone(match, "PrivacyInfo.xcprivacy build file entry missing")
        build_id, ref_id = match.groups()

        self.assertIn(
            f"{ref_id} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; "
            f"lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy;",
            file_refs,
        )
        self.assertIn(
            f"{ref_id} /* PrivacyInfo.xcprivacy */,",
            groups,
            "PrivacyInfo.xcprivacy is not a child of the App group",
        )
        self.assertIn(
            f"{build_id} /* PrivacyInfo.xcprivacy in Resources */,",
            resources,
            "PrivacyInfo.xcprivacy is not in the Resources build phase",
        )
        self.assertTrue(PRIVACY.is_file())


class AppProjectTests(unittest.TestCase):
    def test_info_plist_uses_launch_screen_and_placeholder_identity(self):
        info = read_plist(INFO)
        self.assertEqual(info.get("UILaunchStoryboardName"), "LaunchScreen")
        self.assertEqual(info.get("CFBundleDisplayName"), "Serialstead")
        self.assertEqual(info.get("CFBundleIdentifier"), "$(PRODUCT_BUNDLE_IDENTIFIER)")

        pbx = PBXPROJ.read_text(encoding="utf-8")
        self.assertEqual(pbx.count("PRODUCT_BUNDLE_IDENTIFIER = com.example.serialstead;"), 2)
        teams = re.findall(r"DEVELOPMENT_TEAM\s*=\s*([^;]*);", pbx)
        for team in teams:
            self.assertEqual(team.strip().strip('"'), "")

    def test_pbxproj_references_app_sources_and_is_structurally_balanced(self):
        text = PBXPROJ.read_text(encoding="utf-8")
        sources = pbx_section(text, "PBXSourcesBuildPhase")
        file_refs = pbx_section(text, "PBXFileReference")

        app_delegate_ref = re.search(
            r"([0-9A-F]{24}) /\* AppDelegate\.swift \*/ = "
            r"\{isa = PBXFileReference; lastKnownFileType = sourcecode\.swift; "
            r"path = AppDelegate\.swift;",
            file_refs,
        )
        self.assertIsNotNone(app_delegate_ref)
        build_files = pbx_section(text, "PBXBuildFile")
        app_delegate_build = re.search(
            rf"([0-9A-F]{{24}}) /\* AppDelegate\.swift in Sources \*/ = "
            rf"\{{isa = PBXBuildFile; fileRef = {app_delegate_ref.group(1)} /\* AppDelegate\.swift \*/; \}};",
            build_files,
        )
        self.assertIsNotNone(app_delegate_build)
        self.assertIn(
            f"{app_delegate_build.group(1)} /* AppDelegate.swift in Sources */",
            sources,
        )
        self.assertIn("path = Info.plist;", file_refs)
        self.assertTrue((APP_SRC / "AppDelegate.swift").is_file())
        self.assertTrue(INFO.is_file())

        stripped = strip_pbx_comments_and_strings(text)
        pairs = {"{": "}", "(": ")"}
        closing = set(pairs.values())
        stack: list[str] = []
        for ch in stripped:
            if ch in pairs:
                stack.append(pairs[ch])
            elif ch in closing:
                if not stack or stack.pop() != ch:
                    self.fail(f"unbalanced pbxproj delimiter {ch!r}")
        self.assertEqual(stack, [], "unclosed delimiter in project.pbxproj")


class AppIconTests(unittest.TestCase):
    def test_app_icon_is_opaque_1024_rgb_png(self):
        data = ICON.read_bytes()
        self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(data[12:16], b"IHDR")
        width, height, bit_depth, color_type, compression, filter_method, interlace = (
            struct.unpack(">IIBBBBB", data[16:29])
        )
        self.assertEqual((width, height), (1024, 1024))
        self.assertEqual(bit_depth, 8)
        # Color type 2 is RGB with no alpha; type 6 (RGBA) is rejected by the App Store.
        self.assertEqual(color_type, 2)
        self.assertEqual(compression, 0)
        self.assertEqual(filter_method, 0)
        self.assertIn(interlace, (0, 1))

    def test_app_icon_catalog_points_at_single_1024_universal_icon(self):
        contents = json.loads((ICONSET / "Contents.json").read_text(encoding="utf-8"))
        images = contents["images"]
        self.assertEqual(len(images), 1)
        entry = images[0]
        self.assertEqual(entry["filename"], ICON.name)
        self.assertEqual(entry["idiom"], "universal")
        self.assertEqual(entry["platform"], "ios")
        self.assertEqual(entry["size"], "1024x1024")
        self.assertTrue(ICON.is_file())


class LaunchScreenTests(unittest.TestCase):
    def test_launch_screen_is_valid_xml_with_brand_label_and_no_splash_image(self):
        text = LAUNCH.read_text(encoding="utf-8")
        root = ET.fromstring(text)

        self.assertIn("Serialstead", text)
        labels = [el for el in root.iter("label") if el.get("text") == "Serialstead"]
        self.assertEqual(len(labels), 1)

        self.assertEqual(list(root.iter("imageView")), [])
        self.assertNotIn("Splash", text)
        self.assertIn("systemBackgroundColor", text)

        constraints = [
            (el.get("firstAttribute"), el.get("secondAttribute"))
            for el in root.iter("constraint")
        ]
        self.assertIn(("centerX", "centerX"), constraints)
        self.assertIn(("centerY", "centerY"), constraints)


class GitignoreWiringTests(unittest.TestCase):
    def test_root_gitignore_keeps_ios_sources_out_of_ignore_rules(self):
        active = active_gitignore_lines(ROOT / ".gitignore")
        normalized = {line.strip("/") for line in active}
        self.assertNotIn("ios", normalized)
        self.assertFalse(
            any(line.startswith("ios/") or line.startswith("/ios") for line in active),
            "root .gitignore should not ignore ios/ project sources",
        )
        self.assertIn("Pods", normalized)
        self.assertIn("DerivedData", normalized)

    def test_ios_gitignore_ignores_generated_config_and_public_assets(self):
        active = set(active_gitignore_lines(IOS / ".gitignore"))
        for generated in (
            "App/App/public",
            "App/App/capacitor.config.json",
            "App/App/config.xml",
            "App/Pods",
            "capacitor-cordova-ios-plugins",
        ):
            self.assertIn(generated, active)


if __name__ == "__main__":
    unittest.main()
