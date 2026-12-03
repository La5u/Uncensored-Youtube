import argparse
import importlib.util
import json
import math
import os
import sys
import tempfile
import types
import unittest

np = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TRAIN_DIR = os.path.join(ROOT, "tmp", "acoustic-train-20261112")
HEAD_20261110_DIR = os.path.join(ROOT, "tmp", "acoustic-head-20261110")


def ensure_torch_stub():
    if "torch" in sys.modules:
        return
    try:
        import torch  # noqa: F401
        return
    except ModuleNotFoundError:
        pass
    torch_mod = types.ModuleType("torch")
    nn_mod = types.ModuleType("torch.nn")
    nn_mod.Module = type("Module", (), {})
    nn_f_mod = types.ModuleType("torch.nn.functional")
    torch_mod.nn = nn_mod
    sys.modules["torch"] = torch_mod
    sys.modules["torch.nn"] = nn_mod
    sys.modules["torch.nn.functional"] = nn_f_mod
    if "onnx" not in sys.modules:
        sys.modules["onnx"] = types.ModuleType("onnx")


def load_module(name, path, extra_sys_path=None):
    ensure_torch_stub()
    if extra_sys_path and extra_sys_path not in sys.path:
        sys.path.insert(0, extra_sys_path)
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(os.path.isdir(TRAIN_DIR), "tmp/acoustic-train-20261112 not present")
class AcousticTrainAuditTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global np
        import numpy as _np
        np = _np

    def test_run_js_eval_explicit_acoustic_head_none(self):
        with open(os.path.join(TRAIN_DIR, "run-js-eval.sh")) as f:
            script = f.read()
        self.assertIn("--acousticHead none", script)
        self.assertNotIn('dense-base tools/dense-paired-audio-fixtures.json 5 ""', script)
        self.assertNotIn('frozen-base tmp/heldout/heldout-manifest-labeled.json 10 ""', script)

    def test_compare_js_verifies_acoustic_head_config(self):
        mod = load_module("compare_js_test", os.path.join(TRAIN_DIR, "compare_js.py"), TRAIN_DIR)
        base_ok = {"complete": True, "mode": "whisper-only", "acousticHead": ""}
        head_ok = {"complete": True, "mode": "whisper-only", "acousticHead": "src/models/acoustic-head-cnn.bin"}
        mod.verify_pair("dense", base_ok, head_ok)
        with self.assertRaises(ValueError):
            mod.verify_pair("dense", head_ok, head_ok)
        with self.assertRaises(ValueError):
            mod.verify_pair("dense", base_ok, base_ok)
        with self.assertRaises(ValueError):
            mod.verify_pair("dense", base_ok, {**head_ok, "acousticHead": "none"})
        with self.assertRaises(ValueError):
            mod.verify_pair("dense", {**base_ok, "complete": False}, head_ok)
        with self.assertRaises(ValueError):
            mod.verify_pair("dense", base_ok, {**head_ok, "mode": "rules+whisper"})

    def test_train_and_evaluate_exact_nll_match(self):
        train_mod = load_module("train_test", os.path.join(TRAIN_DIR, "train.py"), TRAIN_DIR)
        eval_mod = load_module("eval_test", os.path.join(TRAIN_DIR, "evaluate.py"), TRAIN_DIR)
        meta = {
            "words": ["fuck", "fucking", "shit", "bitch"],
            "slots": [
                {"label": 0, "ok": [0, 1], "whisper": 0, "set": "frozen", "creator": "c1",
                 "prunedMax": -6.0, "logp": [-1.0, -2.0, None, None], "withNext": [-2.0, -3.0, None, None]},
                {"label": 2, "ok": [2], "whisper": 2, "set": "frozen", "creator": "c2",
                 "prunedMax": None, "logp": [-5.0, -5.0, -0.5, -5.0], "withNext": [-6.0, -6.0, -1.0, -6.0]},
                {"label": 3, "ok": [3], "whisper": -1, "set": "frozen", "creator": "c3",
                 "prunedMax": -8.0, "logp": [None, None, None, -5.0], "withNext": [None, None, None, -6.0]},
            ]
        }
        D = eval_mod.Data(meta)
        lp = np.log(np.array([
            [0.4, 0.3, 0.2, 0.1],
            [0.05, 0.05, 0.85, 0.05],
            [0.25, 0.25, 0.25, 0.25],
        ], dtype=np.float32))
        self.assertAlmostEqual(train_mod.oof_nll(lp, meta["slots"]), eval_mod.exact_nll(D, lp), places=12)

    def test_outside_top3_precision_conditions_on_predictions(self):
        eval_mod = load_module("eval_test2", os.path.join(TRAIN_DIR, "evaluate.py"), TRAIN_DIR)
        meta = {
            "words": ["fucking", "shit", "fuck", "bitch", "cunt"],
            "slots": [
                # True = fuck (top3), predicted = bitch (outside_top3) -> false positive for outside_top3!
                {"label": 2, "ok": [2], "whisper": 3, "set": "frozen", "creator": "c1",
                 "prunedMax": -6.0, "logp": [-1, -2, -3, -0.5, -4], "withNext": [-2, -3, -4, -1.0, -5]},
                # True = bitch (outside_top3), predicted = bitch (outside_top3) -> true positive
                {"label": 3, "ok": [3], "whisper": 3, "set": "frozen", "creator": "c2",
                 "prunedMax": -6.0, "logp": [-4, -4, -4, -0.5, -4], "withNext": [-5, -5, -5, -1.0, -5]},
            ]
        }
        D = eval_mod.Data(meta)
        outs = {k: np.array([3, 3]) for k in ("tiny", "head", "head-on-uncertain", "fusion")}
        pw = eval_mod.per_word(D, outs, minimum=1)
        # Recall on true outside_top3 = 1/1 = 100.0%, precision on predicted outside_top3 = 1/2 = 50.0%
        self.assertEqual(pw["tiny"]["outside_top3"], [1, 100.0, 50.0])

        # Verify tmp/acoustic-head-20261110/evaluate.py also conditions outside_top3 precision on predictions.
        if os.path.isfile(os.path.join(HEAD_20261110_DIR, "evaluate.py")):
            with open(os.path.join(HEAD_20261110_DIR, "evaluate.py")) as f:
                src = f.read()
            self.assertIn("rest_pred = ~np.isin(pred, top3) & (pred >= 0)", src)
            self.assertIn("precision=float(cor[rest_pred].mean()) if rest_pred.any() else None", src)

    def test_export_head_epoch_and_nan_validation(self):
        exp_mod = load_module("export_head_test", os.path.join(TRAIN_DIR, "export_head.py"), TRAIN_DIR)
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "results"))
            orig_here = exp_mod.HERE
            try:
                exp_mod.HERE = d
                res_file = os.path.join(d, "results", "demo.json")
                with open(res_file, "w") as f:
                    json.dump({"run": "demo", "epoch": 4, "frozen": {"info": {"th_unc": 0.9}}}, f)
                self.assertEqual(exp_mod.load_result_info("demo", 4)["th_unc"], 0.9)
                with self.assertRaises(ValueError):
                    exp_mod.load_result_info("demo", 8)
                with open(res_file, "w") as f:
                    json.dump({"run": "demo", "epoch": 4, "frozen": {"info": {"th_unc": float("inf")}}}, f)
                with self.assertRaises(ValueError):
                    exp_mod.load_result_info("demo", 4)
            finally:
                exp_mod.HERE = orig_here

    def test_fusion_header_rejects_nonfinite(self):
        with open(os.path.join(TRAIN_DIR, "fusion_header.py")) as f:
            src = f.read()
        self.assertIn("allow_nan=False", src)
        ns = {"np": np, "math": math, "UNSCORED": [3.0, -40.0]}
        start = src.index("def build_fusion_entry")
        end = src.index("\n\ndef main")
        exec(src[start:end], ns)
        build_fusion_entry = ns["build_fusion_entry"]
        entry = build_fusion_entry([1.0, 0.5, 0.5], 0.85, ["fuck", "shit"])
        self.assertEqual(entry["threshold"], 0.85)
        with self.assertRaises(ValueError):
            build_fusion_entry([1.0, 0.5, 0.5], float("inf"), ["fuck"])
        with self.assertRaises(ValueError):
            build_fusion_entry([1.0, float("nan"), 0.5], 0.85, ["fuck"])

    def test_ft_heldout_and_resume_validation(self):
        # Stub decoder module to avoid importing onnx/torch internals during pure-metadata unit tests.
        dec_stub = types.ModuleType("decoder")
        dec_stub.Decoder = object
        dec_stub.score_slot = None
        dec_stub.decide = None
        prev_dec = sys.modules.get("decoder")
        sys.modules["decoder"] = dec_stub
        try:
            ft_mod = load_module("ft_test", os.path.join(TRAIN_DIR, "ft.py"), TRAIN_DIR)
        finally:
            if prev_dec is None:
                sys.modules.pop("decoder", None)
            else:
                sys.modules["decoder"] = prev_dec
        with tempfile.TemporaryDirectory() as d:
            slots = [
                {"creator": f"c{i}", "scored": True, "label": "fuck"} for i in range(5)
            ]
            with open(os.path.join(d, "dev-v1.json"), "w") as f:
                json.dump({"video": "v1", "windows": [], "slots": slots}, f)
            W = ["fuck", "shit"]
            lora = {"heldout_fold": 0, "heldout_creators": ["c0"], "train_creators": ["c1", "c2", "c3", "c4"]}
            args_ok = argparse.Namespace(feats=d, tag="train", only_fold=0, lora="x.pt")
            keep, tr = ft_mod.resolve_scoring_creators(args_ok, W, lora)
            self.assertEqual(keep, {"c0"})
            self.assertEqual(tr, {"c1", "c2", "c3", "c4"})

            with self.assertRaises(ValueError):
                ft_mod.resolve_scoring_creators(argparse.Namespace(feats=d, tag="train", only_fold=1, lora="x.pt"), W, lora)
            with self.assertRaises(ValueError):
                ft_mod.resolve_scoring_creators(argparse.Namespace(feats=d, tag="train", only_fold=None, lora="x.pt"), W, lora)
            with self.assertRaises(ValueError):
                ft_mod.resolve_scoring_creators(args_ok, W, {"layers": [2], "rank": 8, "params": {}})

            # --only-fold must filter --tag dev too
            keep_dev, _ = ft_mod.resolve_scoring_creators(argparse.Namespace(feats=d, tag="dev", only_fold=0, lora=""), W, None)
            self.assertTrue(keep_dev and len(keep_dev) < 5)

            # Resume .part.npz metadata validation
            part = os.path.join(d, "out.npz.part.npz")
            meta = {"tag": "dev", "feats": d, "onnx": "m.onnx", "lora": "", "lora_sha256": "",
                    "only_fold": 0, "keep": ["c0"], "words": W}
            row_keys = ("video", "token", "logp", "withNext", "prunedMax", "other", "word")
            np.savez(part, **{k: np.array([], dtype=object) for k in row_keys})
            with self.assertRaises(ValueError):
                ft_mod.load_resume_part(part, meta, row_keys)
            np.savez(part, **{k: np.array([], dtype=object) for k in row_keys},
                     meta=np.array(json.dumps(meta, sort_keys=True)), done_videos=np.array(["v1"], dtype=object))
            rows, done = ft_mod.load_resume_part(part, meta, row_keys)
            self.assertEqual(done, {"v1"})
            with self.assertRaises(ValueError):
                ft_mod.load_resume_part(part, {**meta, "tag": "train"}, row_keys)


if __name__ == "__main__":
    unittest.main()
