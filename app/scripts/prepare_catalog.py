#!/usr/bin/env python3
"""Build the full NHS2 app catalog without modifying any research artifacts.

Run with the research environment, from app/:
    ../.venv/bin/python scripts/prepare_catalog.py

Pinned recipes mirror notebooks 02–06. Existing, matching 200-track features
are read once and reused. All new computation and outputs stay inside app/.
Interrupted runs resume at the individual recording and representation level.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import shutil
import time

APP = Path(__file__).resolve().parents[1]
CACHE = APP / ".cache"
os.environ.setdefault("HF_MODULES_CACHE", str(CACHE / "hf_modules"))
os.environ.setdefault("HF_HOME", str(CACHE / "huggingface"))
os.environ.setdefault("NUMBA_CACHE_DIR", str(CACHE / "numba"))
os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import librosa
import numpy as np
import soundfile as sf
from sklearn.preprocessing import StandardScaler, normalize

RECIPES = {
    "preprocessing": {"seconds": 10, "mono": "channel_mean", "resample": "soxr_hq", "fix": False,
                      "short_sources": "zero_pad_to_ten_seconds"},
    "acoustic": {"sr": 24000, "n_fft": 2048, "hop": 512, "n_mels": 64, "n_mfcc": 13,
                 "fmin": 30, "chroma_tuning": 0, "lags": [12, 94], "blocks": [24, 24, 83],
                 "scaler": "corpus_standard_scaler", "normalization": "block_l2", "combine": "equal_mean"},
    "mert": {"id": "m-a-p/MERT-v1-95M", "revision": "12af15fef9d0ac838c3f475bfbbf26d2060dd4f5",
             "windows": [2, 5], "layer": "last_hidden_state", "pool": "time_mean_then_window_mean_l2"},
    "clap": {"id": "laion/larger_clap_general", "revision": "ada0c23a36c4e8582805bb38fec3905903f18b41",
             "windows": [1, 10], "pool": "projected_audio_embedding_l2", "padding": "repeatpad"},
    "normalization": "per_query_minmax_excluding_self_before_region_filter",
    "fusion": {"acoustic_mert": [0.5, 0.5, 0], "acoustic_clap": [0.5, 0, 0.5],
               "neural_mix": [0, 0.625, 0.375], "hybrid": [0.2, 0.5, 0.3]},
}
METHODS = [
    {"id": "hybrid", "label": "Hybrid"},
    {"id": "acoustic", "label": "Acoustic"},
    {"id": "mert", "label": "MERT"},
    {"id": "clap", "label": "CLAP"},
    {"id": "acoustic_mert", "label": "Acoustic + MERT"},
    {"id": "acoustic_clap", "label": "Acoustic + CLAP"},
    {"id": "neural_mix", "label": "MERT + CLAP"},
]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, separators=(",", ":"), allow_nan=False))
    temp.replace(path)


def audio_for(row, research_root):
    samples, sr = sf.read(research_root / row["audio_path"], dtype="float32", always_2d=True)
    mono = samples.mean(axis=1)[:10 * sr]
    if len(mono) < 10 * sr:
        mono = np.pad(mono, (0, 10 * sr - len(mono)))
    return {rate: librosa.resample(mono, orig_sr=sr, target_sr=rate, fix=False)
            for rate in [24000, 48000]}


def acoustic_vector(audio):
    power = np.abs(librosa.stft(audio, n_fft=2048, hop_length=512)) ** 2
    mel = librosa.feature.melspectrogram(S=power, sr=24000, n_mels=64, fmin=30, fmax=12000)
    log_mel = librosa.power_to_db(mel, ref=np.max)
    mfcc = librosa.feature.mfcc(S=log_mel, n_mfcc=13)[1:]
    chroma = librosa.feature.chroma_stft(S=power, sr=24000, n_fft=2048, hop_length=512, tuning=0)
    onset = librosa.onset.onset_strength(S=log_mel, sr=24000, n_fft=2048, hop_length=512)
    lags = np.arange(round(0.25 * 24000 / 512), round(2 * 24000 / 512) + 1)
    ac = librosa.autocorrelate(onset - onset.mean(), max_size=int(lags[-1]) + 1)
    # Degenerate/silent onset envelopes contribute a zero rhythm vector.
    rhythm = ac[lags] / ac[0] if abs(ac[0]) > 1e-12 else np.zeros(len(lags))
    return np.concatenate([mfcc.mean(1), mfcc.std(1), chroma.mean(1), chroma.std(1), rhythm]).astype(np.float64)


def existing_features(research_root, method):
    names = {"acoustic": ("acoustic_baseline_index.json", "acoustic_baseline.npz"),
             "mert": ("mert_index.json", "mert_embeddings.npz"),
             "clap": ("clap_index.json", "clap_embeddings.npz")}
    index_name, archive_name = names[method]
    pointer = research_root / "data/processed" / index_name
    if not pointer.exists():
        return {}
    directory = research_root / json.loads(pointer.read_text())["artifact_dir"]
    config = json.loads((directory / "config.json").read_text())
    if method != "acoustic" and config.get("model_revision") != RECIPES[method]["revision"]:
        return {}
    with (directory / "index.csv").open() as f:
        old_rows = {r["track_id"]: r for r in csv.DictReader(f)}
    with np.load(directory / archive_name, allow_pickle=False) as data:
        values = (np.hstack([data[f"{block}_raw"] for block in ["timbre", "pitch", "rhythm"]])
                  if method == "acoustic" else data[f"{method}_embeddings"])
        return {str(track_id): (old_rows[str(track_id)]["audio_sha256"], values[i].copy())
                for i, track_id in enumerate(data["track_ids"])}


def load_embedder(method, research_root, device_name):
    import torch
    from transformers import AutoConfig, AutoModel, Wav2Vec2FeatureExtractor, ClapFeatureExtractor, ClapModel
    torch.set_num_threads(4)
    if device_name == "auto":
        device_name = "mps" if torch.backends.mps.is_available() else "cpu"
    device = torch.device(device_name)
    recipe = RECIPES[method]
    model_folder = "models--" + recipe["id"].replace("/", "--")
    snapshot = research_root / "data/cache/huggingface" / model_folder / "snapshots" / recipe["revision"]
    if not snapshot.is_dir():
        raise FileNotFoundError(f"Missing pinned checkpoint {snapshot}. Run the research model download first.")
    print(f"Loading {method} on {device} from the existing pinned checkpoint", flush=True)
    if method == "mert":
        processor = Wav2Vec2FeatureExtractor.from_pretrained(str(snapshot), local_files_only=True)
        config = AutoConfig.from_pretrained(str(snapshot), trust_remote_code=True, local_files_only=True)
        model = AutoModel.from_config(config, trust_remote_code=True)
        model.load_state_dict(torch.load(snapshot / "pytorch_model.bin", map_location="cpu", weights_only=True))
    else:
        processor = ClapFeatureExtractor.from_pretrained(str(snapshot), local_files_only=True)
        model = ClapModel.from_pretrained(str(snapshot), local_files_only=True,
                                          torch_dtype=torch.float32, use_safetensors=False)
    model = model.to(device).eval().requires_grad_(False)

    def embed(audio):
        with torch.inference_mode():
            if method == "mert":
                vectors = []
                for window in audio.reshape(2, 5 * 24000):
                    inputs = processor(window, sampling_rate=24000, return_tensors="pt", padding=False)
                    result = model(**{k: v.to(device) for k, v in inputs.items()})
                    vectors.append(result.last_hidden_state.mean(dim=1)[0].cpu().numpy())
                vector = np.stack(vectors).mean(0)
            else:
                inputs = processor(audio, sampling_rate=48000, truncation="rand_trunc",
                                   padding="repeatpad", return_tensors="pt")
                vector = model.get_audio_features(**{k: v.to(device) for k, v in inputs.items()})[0].cpu().numpy()
        return (vector / max(np.linalg.norm(vector), 1e-12)).astype(np.float32)
    return embed


def prepare_assets(rows, research_root, versions):
    public = APP / "public"
    regions = json.loads((APP / "data/regions.json").read_text())["regions"]
    missing_regions = sorted({r["region"] for r in rows} - regions.keys())
    if missing_regions:
        raise ValueError(f"Missing map anchors: {missing_regions}")
    tracks = []
    for i, row in enumerate(rows):
        source = research_root / row["audio_path"]
        actual_sha = hashlib.sha256(source.read_bytes()).hexdigest()
        if actual_sha != row["audio_sha256"]:
            raise ValueError(f"Audio checksum changed: {row['track_id']}")
        filename = f"{row['track_id']}.{actual_sha[:12]}.mp3"
        destination = public / "audio" / filename
        destination.parent.mkdir(parents=True, exist_ok=True)
        if not destination.exists():
            shutil.copyfile(source, destination)
        samples, sr = sf.read(source, dtype="float32", always_2d=True)
        mono = samples[:10 * sr].mean(axis=1)
        peaks = np.array([np.sqrt(np.mean(chunk ** 2)) for chunk in np.array_split(mono, 48)])
        peaks = np.sqrt(peaks / max(peaks.max(), 1e-12))
        tracks.append({"id": row["track_id"], "region": row["region"], "context": row["type"],
                       "language": row["glottocode"], "audio": "/audio/" + filename,
                       "duration": round(min(len(mono) / sr, 10), 3),
                       "waveform": [round(float(p), 3) for p in peaks]})
    catalog = {"schema_version": 1, **versions, "ready": False, "default_model": "hybrid",
               "default_query": "NHS2-UWXD", "methods": METHODS, "regions": regions, "tracks": tracks,
               "source": "https://zenodo.org/records/15725182"}
    write_json(public / "data/catalog.json", catalog)
    print(f"Prepared {len(tracks)} original audio clips and all regional anchors", flush=True)
    return catalog


def prepare_features(rows, research_root, method, device):
    recipe_key = digest({"recipe": RECIPES[method], "preprocessing": RECIPES["preprocessing"]})[:12]
    directory = CACHE / "features" / f"{method}-{recipe_key}"
    directory.mkdir(parents=True, exist_ok=True)
    reusable = existing_features(research_root, method)
    embedder = None
    started = time.monotonic()
    result = []
    computed = reused = 0
    for i, row in enumerate(rows):
        path = directory / f"{row['track_id']}-{row['audio_sha256'][:12]}.npy"
        if path.exists():
            vector = np.load(path, allow_pickle=False)
            reused += 1
        elif row["track_id"] in reusable and reusable[row["track_id"]][0] == row["audio_sha256"]:
            vector = reusable[row["track_id"]][1]
            np.save(path, vector, allow_pickle=False)
            reused += 1
        else:
            rate = 48000 if method == "clap" else 24000
            audio = audio_for(row, research_root)[rate]
            if method == "acoustic":
                vector = acoustic_vector(audio)
            else:
                if embedder is None:
                    embedder = load_embedder(method, research_root, device)
                vector = embedder(audio)
            if not np.isfinite(vector).all():
                raise ValueError(f"Non-finite {method} vector for {row['track_id']}")
            np.save(path, vector, allow_pickle=False)
            computed += 1
        result.append(vector)
        if (i + 1) % 25 == 0 or i + 1 == len(rows):
            status = {"stage": method, "completed": i + 1, "total": len(rows), "computed": computed,
                      "reused": reused, "elapsed_seconds": round(time.monotonic() - started)}
            write_json(CACHE / "progress.json", status)
            print(json.dumps(status), flush=True)
    return np.vstack(result)


def export_recommendations(rows, features, catalog):
    blocks = [features["acoustic"][:, :24], features["acoustic"][:, 24:48], features["acoustic"][:, 48:]]
    acoustic = sum(normalize(StandardScaler().fit_transform(block)) @
                   normalize(StandardScaler().fit_transform(block)).T for block in blocks) / 3
    raw = {"acoustic": np.clip(acoustic, -1, 1)}
    for method in ["mert", "clap"]:
        units = normalize(features[method])
        raw[method] = np.clip(units @ units.T, -1, 1).astype(float)
    scores = {}
    mask = ~np.eye(len(rows), dtype=bool)
    for method, values in raw.items():
        candidate_values = np.where(mask, values, np.nan)
        lower = np.nanmin(candidate_values, axis=1)[:, None]
        span = np.nanmax(candidate_values, axis=1)[:, None] - lower
        scores[method] = np.divide(values - lower, span, out=np.zeros_like(values), where=span > 1e-12)
        np.fill_diagonal(scores[method], np.nan)
    for method, weights in RECIPES["fusion"].items():
        scores[method] = sum(weight * scores[name] for name, weight in zip(["acoustic", "mert", "clap"], weights))
    for i, row in enumerate(rows):
        pack = {"query_id": row["track_id"], "corpus_version": catalog["corpus_version"],
                "model_versions": catalog["model_versions"], "methods": {}}
        for method, matrix in scores.items():
            order = np.argsort(-np.where(mask[i], matrix[i], -np.inf), kind="stable")
            order = [j for j in order if j != i]
            regional = [j for j in order if rows[j]["region"] != row["region"]]
            pack["methods"][method] = {
                "all": [[rows[j]["track_id"], round(float(matrix[i, j]), 8)] for j in order[:3]],
                "cross_region": [[rows[j]["track_id"], round(float(matrix[i, j]), 8)] for j in regional[:3]],
            }
        write_json(APP / "public/data/recommendations" / f"{row['track_id']}.json", pack)
    np.savez_compressed(CACHE / "full_corpus_scores.npz", track_ids=[r["track_id"] for r in rows],
                        **{f"{name}_scores": values for name, values in scores.items()})
    write_json(CACHE / "provenance.json", {"recipes": RECIPES, "versions": catalog["model_versions"],
                                           "corpus_version": catalog["corpus_version"], "tracks": len(rows)})
    catalog["ready"] = True
    write_json(APP / "public/data/catalog.json", catalog)
    write_json(CACHE / "progress.json", {"stage": "complete", "completed": len(rows), "total": len(rows)})
    print(f"READY: {len(rows)} recordings × {len(scores)} methods × 2 region settings", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--research-root", type=Path, default=APP.parent)
    parser.add_argument("--device", choices=["auto", "cpu", "mps"], default="auto")
    parser.add_argument("--assets-only", action="store_true")
    args = parser.parse_args()
    root = args.research_root.resolve()
    with (root / "data/processed/all_tracks.csv").open() as f:
        rows = list(csv.DictReader(f))
    if len(rows) != 1007 or len({r["track_id"] for r in rows}) != 1007:
        raise ValueError("Expected the complete 1,007-recording NHS2 manifest")
    corpus_hash = digest([[r["track_id"], r["audio_sha256"]] for r in rows])[:16]
    versions = {"corpus_version": f"nhs2-v5-{corpus_hash}",
                "model_versions": {m["id"]: digest({"method": m["id"], "recipes": RECIPES})[:16] for m in METHODS}}
    catalog = prepare_assets(rows, root, versions)
    if args.assets_only:
        return
    features = {method: prepare_features(rows, root, method, args.device) for method in ["acoustic", "mert", "clap"]}
    export_recommendations(rows, features, catalog)


if __name__ == "__main__":
    main()
