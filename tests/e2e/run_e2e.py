#!/usr/bin/env python3
"""Standalone CLI runner for PinterestSaver opaque-box E2E tests.

Uses pure Python 3.12 stdlib ``unittest`` + ``playwright 1.65.2`` + ``Pillow 13.0.0``
with zero ``pytest`` dependency and zero ``src/`` imports.
"""

from __future__ import annotations

import argparse
import importlib
import sys
import unittest
from pathlib import Path
from typing import List, Tuple

E2E_DIR = Path(__file__).resolve().parent
REPO_ROOT = E2E_DIR.parents[1]
if str(E2E_DIR) not in sys.path:
    sys.path.insert(0, str(E2E_DIR))

from harness import SharedBrowser, require_userscript, set_userscript_path  # noqa: E402

DEFAULT_USERSCRIPT = REPO_ROOT / "dist" / "pinterest-saver.user.js"

TIER_MODULES = {
    "self": ["test_self_check"],
    "1": ["test_tier1_features"],
    "2": ["test_tier2_boundaries"],
    "3": ["test_tier3_combinations"],
    "4": ["test_tier4_scenarios"],
    "5": ["test_tier5_adversarial"],
    "all": [
        "test_tier1_features",
        "test_tier2_boundaries",
        "test_tier3_combinations",
        "test_tier4_scenarios",
    ],
}


def _collect_suite(module_names: List[str]) -> unittest.TestSuite:
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for mod_name in module_names:
        mod = importlib.import_module(mod_name)
        suite.addTests(loader.loadTestsFromModule(mod))
    return suite


def _iter_tests(suite: unittest.TestSuite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_tests(item)
        else:
            yield item


def _list_tests(module_names: List[str]) -> int:
    suite = _collect_suite(module_names)
    rows: List[Tuple[str, str, str, str]] = []
    for test in _iter_tests(suite):
        method_name = getattr(test, "_testMethodName", "")
        method = getattr(test, method_name, None)
        meta = getattr(method, "_e2e_meta", None) if method else None
        if meta:
            tid = str(meta["test_id"])
            tier = str(meta["tier"])
            feats = ",".join(meta["features"]) if meta["features"] else "-"
        else:
            tid = "-"
            tier = "-"
            feats = "-"
        rows.append((tid, tier, feats, f"{test.__class__.__name__}.{method_name}"))

    counts_by_tier = {}
    for _, tier, _, _ in rows:
        counts_by_tier[tier] = counts_by_tier.get(tier, 0) + 1

    print(f"{'ID':<8} {'TIER':<6} {'FEATURES':<24} METHOD")
    print("-" * 88)
    for tid, tier, feats, mname in rows:
        print(f"{tid:<8} {tier:<6} {feats:<24} {mname}")
    print("-" * 88)
    summary = ", ".join(f"{k}={v}" for k, v in counts_by_tier.items())
    print(f"Total: {len(rows)} ({summary})")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run PinterestSaver opaque-box Playwright E2E suite."
    )
    parser.add_argument(
        "--tier",
        choices=("1", "2", "3", "4", "5", "all"),
        default=None,
        help="Tier to run (default: all = Tiers 1-4 (87); --tier 5 runs Tier 5 adversarial).",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run pre-M5 self-check suite only (does not require dist/).",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List all tests (ID, tier, F-* tags, method) without launching Chromium.",
    )
    parser.add_argument(
        "--userscript",
        type=Path,
        default=DEFAULT_USERSCRIPT,
        help="Path to built userscript artifact (default: dist/pinterest-saver.user.js).",
    )
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        help="Stop on first failure or error.",
    )
    parser.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Verbose unittest output (verbosity=2).",
    )
    return parser


def main(argv: List[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.self_test and args.tier is not None:
        print("ERROR: --self-test cannot be combined with --tier.", file=sys.stderr)
        return 2
    eff_tier = args.tier if args.tier is not None else "all"

    if args.list:
        list_mods = (
            TIER_MODULES["self"]
            if args.self_test
            else (
                TIER_MODULES["self"] + TIER_MODULES["all"]
                if eff_tier == "all"
                else TIER_MODULES[eff_tier]
            )
        )
        return _list_tests(list_mods)

    if args.self_test:
        module_names = TIER_MODULES["self"]
    else:
        module_names = TIER_MODULES[eff_tier]
        userscript_path = args.userscript.resolve()
        try:
            require_userscript(userscript_path)
        except (FileNotFoundError, ValueError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 2
        set_userscript_path(userscript_path)

    suite = _collect_suite(module_names)
    runner = unittest.TextTestRunner(
        verbosity=2 if args.verbose else 1,
        failfast=args.fail_fast,
    )
    try:
        result = runner.run(suite)
    finally:
        SharedBrowser.close()

    if result.testsRun == 0:
        print("ERROR: Zero tests collected/executed.", file=sys.stderr)
        return 1
    if result.skipped:
        print(
            f"ERROR: Unexpected skipped test(s): {len(result.skipped)}",
            file=sys.stderr,
        )
        return 1
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
