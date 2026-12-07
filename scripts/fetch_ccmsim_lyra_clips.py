"""Retrieve the exact rated Lyra intervals using the publisher's YouTube IDs.

Requires FFmpeg and yt-dlp. --tools-dir can point to a separate yt-dlp install.
Output WAV files contain the rated 20 seconds, so subsequent processing must
start at offset zero, not apply the survey offset again.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys

import pandas as pd
import requests
import soundfile as sf


ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw" / "ccmsim"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tools-dir", type=Path)
    parser.add_argument("--node", required=True)
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    tool_environment = os.environ.copy()
    if args.tools_dir:
        tool_environment["PYTHONPATH"] = str(args.tools_dir.resolve())
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        parser.error("FFmpeg must be installed")
    if not 1 <= args.workers <= 4:
        parser.error("Use 1 to 4 workers")
    metadata_dir = RAW / "source_metadata"
    metadata_dir.mkdir(parents=True, exist_ok=True)
    metadata_path = metadata_dir / "lyra_raw.tsv"
    if not metadata_path.exists():
        response = requests.get(
            "https://raw.githubusercontent.com/pxaris/lyra-dataset/main/data/raw.tsv",
            timeout=30,
        )
        response.raise_for_status()
        metadata_path.write_bytes(response.content)
    lyra = pd.read_csv(metadata_path, sep="\t").set_index("id")
    metadata_sha256 = hashlib.sha256(metadata_path.read_bytes()).hexdigest()
    mapping = pd.read_csv(RAW / "audio_annotations_mapping.csv")
    human = pd.read_csv(RAW / "human_similarity.csv")
    needed = set(human["audio_pair"].str.split("-").explode())
    selected = mapping[mapping["dataset"].eq("lyra") & mapping["survey_audio_id"].isin(needed)]
    if args.limit:
        selected = selected.head(args.limit)

    def fetch(row):
        piece = lyra.loc[Path(row.audio_file_path).stem]
        start = float(piece["start-ts"]) + float(row.survey_start_second)
        duration = float(row.survey_end_second - row.survey_start_second)
        if start + duration > float(piece["end-ts"]) + 0.05:
            raise ValueError("Rated interval exceeds the publisher's piece interval")
        video_id = piece["youtube-id"]
        url = f"https://www.youtube.com/watch?v={video_id}"
        output = RAW / "rated_clips" / "lyra" / f"{row.survey_audio_id}.wav"
        output.parent.mkdir(parents=True, exist_ok=True)
        if not output.exists():
            probe = subprocess.run([
                sys.executable, "-m", "yt_dlp", "--skip-download", "--no-warnings",
                "--socket-timeout", "15", "--retries", "1", "--extractor-retries", "1",
                "--js-runtimes", f"node:{args.node}", "--dump-single-json", url,
            ], env=tool_environment, capture_output=True, text=True, timeout=110)
            if probe.returncode:
                detail = re.sub(r"https?://\S+", "[source URL]", probe.stderr).strip()
                raise RuntimeError(f"YouTube metadata retrieval failed: {detail[-500:]}")
            info = json.loads(probe.stdout)
            formats = [item for item in info["formats"]
                       if item.get("vcodec") == "none" and item.get("ext") == "m4a"
                       and item.get("protocol") == "https"]
            formats.sort(key=lambda item: item.get("abr") or 0, reverse=True)
            hls_formats = [item for item in info["formats"]
                           if item.get("vcodec") == "none"
                           and item.get("protocol", "").startswith("m3u8")]
            hls_formats.sort(key=lambda item: item.get("tbr") or 0, reverse=True)
            formats = hls_formats + formats
            if not formats:
                raise ValueError("No accessible audio format in the metadata")
            temporary = output.with_suffix(".part.wav")
            headers = "".join(f"{key}: {value}\r\n" for key, value in info.get("http_headers", {}).items())
            for audio_format in formats:
                command = [
                    ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                    "-ss", str(start), "-headers", headers, "-i", audio_format["url"],
                    "-t", str(duration), "-vn", "-c:a", "pcm_f32le", str(temporary),
                ]
                try:
                    result = subprocess.run(command, capture_output=True, text=True, timeout=60)
                except subprocess.TimeoutExpired:
                    temporary.unlink(missing_ok=True)
                    result = subprocess.CompletedProcess([], 1, stderr="Media retrieval timed out")
                    continue
                if result.returncode == 0:
                    break
                temporary.unlink(missing_ok=True)
            else:
                detail = re.sub(r"https?://\S+", "[media URL]", result.stderr).strip()
                raise RuntimeError(f"FFmpeg retrieval failed: {detail[-700:]}")
            audio_info = sf.info(temporary)
            if abs(audio_info.duration - duration) > 0.05:
                temporary.unlink(missing_ok=True)
                raise ValueError("Retrieved excerpt has an unexpected duration")
            temporary.replace(output)
        audio_info = sf.info(output)
        if abs(audio_info.duration - duration) > 0.05:
            raise ValueError("Cached excerpt has an unexpected duration")
        return {
            "survey_audio_id": row.survey_audio_id, "dataset": "lyra",
            "audio_file_path": row.audio_file_path,
            "source_path": output.relative_to(ROOT).as_posix(),
            "source_is_rated_excerpt": True,
            "processing_start_second": 0,
            "survey_start_second": row.survey_start_second,
            "survey_end_second": row.survey_end_second,
            "youtube_id": video_id, "youtube_start_second": start,
            "publisher_piece_start_second": float(piece["start-ts"]),
            "publisher_metadata_sha256": metadata_sha256,
            "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
            "bytes": output.stat().st_size, "duration_seconds": audio_info.duration,
            "sample_rate": audio_info.samplerate, "channels": audio_info.channels,
            "status": "retrieved_and_duration_checked",
        }

    successes, failures = [], []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(fetch, row): row for row in selected.itertuples(index=False)}
        for future in as_completed(futures):
            row = futures[future]
            try:
                successes.append(future.result())
                print(f"lyra: {len(successes)}/{len(selected)} retrieved", flush=True)
            except Exception as error:
                detail = re.sub(r"https?://\S+", "[source URL]", str(error))
                failures.append({"survey_audio_id": row.survey_audio_id, "error": detail})
                print(f"lyra: {row.survey_audio_id} unavailable ({detail})", flush=True)
    output = ROOT / "data" / "processed" / "ccmsim_lyra_clip_manifest.csv"
    if successes:
        table = pd.DataFrame(successes)
        if output.exists():
            table = pd.concat([pd.read_csv(output), table], ignore_index=True).drop_duplicates(
                "survey_audio_id", keep="last"
            )
        table.sort_values("survey_audio_id").to_csv(output, index=False)
    (metadata_dir / "lyra_download_failures.json").write_text(json.dumps(failures, indent=2))
    print(f"Lyra: {len(successes)} retrieved, {len(failures)} failed", flush=True)


if __name__ == "__main__":
    main()
