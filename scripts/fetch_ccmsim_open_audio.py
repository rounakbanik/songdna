"""Fetch CCMSim's rated recordings from verified public source collections.

HTTP byte ranges retrieve the ZIP directory and selected members, rather than
the complete 22 GiB FMA archive or 3 GB MagnaTagATune archive. Each file is
checked against its ZIP CRC and size before it is saved. No accounts are used.
"""

from __future__ import annotations

import argparse
import bz2
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
from pathlib import Path
import re
import struct
import threading
import time
from urllib.parse import quote, urlparse
import zipfile
import zlib

import pandas as pd
import requests
import soundfile as sf


ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw" / "ccmsim"
SOURCES = {
    "fma": ["https://os.unil.cloud.switch.ch/fma/fma_medium.zip"],
    "magnatagatune": [
        f"https://mirg.city.ac.uk/datasets/magnatagatune/mp3.zip.{i:03d}"
        for i in range(1, 4)
    ],
    "carnatic": ["https://zenodo.org/api/records/4301737/files/saraga1.5_carnatic.zip/content"],
    "hindustani": ["https://zenodo.org/api/records/4301737/files/saraga1.5_hindustani.zip/content"],
}
SUPPORTED_COLLECTIONS = list(SOURCES) + ["arabandalusian"]
_thread = threading.local()


def session():
    if not hasattr(_thread, "session"):
        _thread.session = requests.Session()
        _thread.session.headers.update({
            "User-Agent": "SongDNA-academic-project",
            "Accept-Encoding": "identity",
        })
    return _thread.session


def fetch_range(url, start, end):
    """Fail if the server does not honor the exact bounded range."""
    expected = end - start + 1
    if not 0 < expected <= 64 * 1024 * 1024:
        raise ValueError(f"Unexpected range size: {expected}")
    for attempt in range(3):
        try:
            with session().get(
                url, headers={"Range": f"bytes={start}-{end}"},
                stream=True, timeout=(15, 45),
            ) as response:
                response.raise_for_status()
                match = re.fullmatch(
                    r"bytes (\d+)-(\d+)/(\d+)",
                    response.headers.get("Content-Range", ""),
                )
                if response.status_code != 206 or not match:
                    raise ValueError("Server did not return a byte-range response")
                first, last, total = map(int, match.groups())
                if first != start or last != end:
                    raise ValueError("Server returned the wrong byte range")
                chunks, size = [], 0
                for chunk in response.iter_content(256 * 1024):
                    size += len(chunk)
                    if size > expected:
                        raise ValueError("Response exceeded the requested range")
                    chunks.append(chunk)
                if size != expected:
                    raise ValueError("Truncated range response")
                return b"".join(chunks), total
        except (requests.RequestException, ValueError):
            if attempt == 2:
                raise
            time.sleep(attempt + 1)


class RemoteZip(io.RawIOBase):
    """Expose one ZIP, possibly split into numbered parts, as a seekable file."""

    def __init__(self, urls):
        self.parts = []
        self.position = self.size = 0
        for url in urls:
            _, size = fetch_range(url, 0, 0)
            self.parts.append((self.size, size, url))
            self.size += size

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        origin = [0, self.position, self.size][whence]
        position = origin + offset
        if position < 0:
            raise ValueError("Negative seek")
        self.position = position
        return position

    def range(self, offset, length):
        result = []
        for part_start, part_size, url in self.parts:
            start = max(offset, part_start)
            end = min(offset + length, part_start + part_size)
            while start < end:
                chunk_end = min(end, start + 16 * 1024 * 1024)
                data, _ = fetch_range(url, start - part_start, chunk_end - part_start - 1)
                result.append(data)
                start = chunk_end
        data = b"".join(result)
        if len(data) != length:
            raise ValueError("Range lies outside archive")
        return data

    def read(self, size=-1):
        length = max(0, self.size - self.position)
        if size >= 0:
            length = min(size, length)
        data = self.range(self.position, length)
        self.position += len(data)
        return data

    def member_bytes(self, info):
        header = self.range(info.header_offset, 30)
        if header[:4] != b"PK\x03\x04":
            raise ValueError("Invalid ZIP member header")
        name_size, extra_size = struct.unpack_from("<HH", header, 26)
        start = info.header_offset + 30 + name_size + extra_size
        compressed = self.range(start, info.compress_size)
        if info.compress_type == zipfile.ZIP_STORED:
            data = compressed
        elif info.compress_type == zipfile.ZIP_DEFLATED:
            data = zlib.decompress(compressed, -15)
        elif info.compress_type == zipfile.ZIP_BZIP2:
            data = bz2.decompress(compressed)
        else:
            raise ValueError(f"Unsupported ZIP compression: {info.compress_type}")
        if len(data) != info.file_size or zlib.crc32(data) != info.CRC:
            raise ValueError("ZIP member failed size or CRC check")
        return data


def fetch_collection(name, selected, workers):
    remote = RemoteZip(SOURCES[name])
    with zipfile.ZipFile(remote) as archive:
        members = {info.filename: info for info in archive.infolist()}

    def fetch(row):
        relative = Path(row.audio_file_path)
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("Unsafe source path")
        matches = [key for key in members if key == relative.as_posix()
                   or key.endswith("/" + relative.as_posix())]
        if len(matches) != 1:
            raise ValueError(f"Expected one archive member for {relative}, got {len(matches)}")
        key = matches[0]
        info = members[key]
        destination = RAW / "audio" / name / relative
        if destination.exists():
            data = destination.read_bytes()
        else:
            data = remote.member_bytes(info)
        if len(data) != info.file_size or zlib.crc32(data) != info.CRC:
            raise ValueError(f"File integrity check failed: {relative}")
        metadata = sf.info(io.BytesIO(data))
        if metadata.duration + 0.05 < float(row.survey_end_second):
            raise ValueError(f"Audio does not cover the rated excerpt: {relative}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        if not destination.exists():
            temporary = destination.with_suffix(destination.suffix + ".part")
            temporary.write_bytes(data)
            temporary.replace(destination)
        return {
            "survey_audio_id": row.survey_audio_id, "dataset": name,
            "audio_file_path": row.audio_file_path,
            "source_path": destination.relative_to(ROOT).as_posix(),
            "survey_start_second": row.survey_start_second,
            "survey_end_second": row.survey_end_second,
            "source_archive_urls": json.dumps(SOURCES[name]),
            "archive_member": key, "zip_crc32": f"{info.CRC:08x}",
            "sha256": hashlib.sha256(data).hexdigest(),
            "bytes": len(data), "duration_seconds": metadata.duration,
            "sample_rate": metadata.samplerate, "channels": metadata.channels,
            "status": "downloaded_and_verified",
        }

    results = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for result in pool.map(fetch, selected.itertuples(index=False)):
            results.append(result)
            print(f"{name}: {len(results)}/{len(selected)} verified", flush=True)
    return results


def fetch_arabandalusian(selected, workers):
    """Use the corpus publisher's MBID-to-Internet-Archive mapping."""
    metadata_dir = RAW / "source_metadata"
    metadata_dir.mkdir(parents=True, exist_ok=True)
    url = "https://zenodo.org/api/records/1299215/files/arab-andalusian_metadata_v2.zip/content"
    metadata_path = metadata_dir / "arab-andalusian_metadata_v2.zip"
    if not metadata_path.exists():
        response = session().get(url, timeout=(15, 45))
        response.raise_for_status()
        metadata_path.write_bytes(response.content)
    with zipfile.ZipFile(metadata_path) as archive:
        entries = json.loads(archive.read(
            "arab-andalusian_metadata_v2/andalusian_description.json"
        ))
    by_mbid = {entry["mbid"]: entry for entry in entries}

    def fetch(row):
        mbid = Path(row.audio_file_path).stem
        entry = by_mbid[mbid]
        if not entry["archive_url"]:
            raise ValueError("No direct recording link; the public Zenodo audio archive is the fallback")
        identifier = urlparse(entry["archive_url"]).path.rstrip("/").split("/")[-1]
        record_path = metadata_dir / f"archive_{mbid}.json"
        if record_path.exists():
            record = json.loads(record_path.read_text())
        else:
            response = session().get(f"https://archive.org/metadata/{identifier}", timeout=(15, 45))
            response.raise_for_status()
            record = response.json()
            record_path.write_text(json.dumps(record, indent=2))
        originals = [item for item in record.get("files", [])
                     if item.get("source") == "original"
                     and item.get("name", "").lower().endswith(".mp3")]
        if len(originals) != 1:
            raise ValueError(f"Expected one original MP3 for {mbid}, got {len(originals)}")
        item = originals[0]
        source_url = f"https://archive.org/download/{quote(identifier)}/{quote(item['name'])}"
        destination = RAW / "audio" / "arabandalusian" / row.audio_file_path
        destination.parent.mkdir(parents=True, exist_ok=True)
        if not destination.exists():
            temporary = destination.with_suffix(".mp3.part")
            with session().get(source_url, stream=True, timeout=(15, 60)) as response:
                response.raise_for_status()
                count = 0
                with temporary.open("wb") as output:
                    for chunk in response.iter_content(1024 * 1024):
                        count += len(chunk)
                        if count > int(item["size"]):
                            raise ValueError("Audio exceeded its published size")
                        output.write(chunk)
            data = temporary.read_bytes()
            if len(data) != int(item["size"]) or hashlib.md5(data).hexdigest() != item["md5"]:
                raise ValueError("Audio failed published size or MD5 check")
            temporary.replace(destination)
        data = destination.read_bytes()
        if len(data) != int(item["size"]) or hashlib.md5(data).hexdigest() != item["md5"]:
            raise ValueError("Cached audio failed published size or MD5 check")
        metadata = sf.info(destination)
        if metadata.duration + 0.05 < float(row.survey_end_second):
            raise ValueError("Audio does not cover the rated excerpt")
        return {
            "survey_audio_id": row.survey_audio_id, "dataset": "arabandalusian",
            "audio_file_path": row.audio_file_path,
            "source_path": destination.relative_to(ROOT).as_posix(),
            "survey_start_second": row.survey_start_second,
            "survey_end_second": row.survey_end_second,
            "source_url": source_url, "source_metadata_url": entry["archive_url"],
            "published_md5": item["md5"], "sha256": hashlib.sha256(data).hexdigest(),
            "bytes": len(data), "duration_seconds": metadata.duration,
            "sample_rate": metadata.samplerate, "channels": metadata.channels,
            "status": "downloaded_and_verified",
        }

    results = []
    failures = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch, row): row for row in selected.itertuples(index=False)}
        from concurrent.futures import as_completed
        for future in as_completed(futures):
            row = futures[future]
            try:
                result = future.result()
                results.append(result)
                print(f"arabandalusian: {len(results)}/{len(selected)} verified", flush=True)
            except Exception as error:
                failures.append({"survey_audio_id": row.survey_audio_id,
                                 "error": str(error)})
                print(f"arabandalusian: {row.survey_audio_id} failed ({error})", flush=True)
    (metadata_dir / "arabandalusian_download_failures.json").write_text(json.dumps(failures, indent=2))
    return results


def fetch_saraga(name, selected, workers):
    """Match exact recording MBIDs to the openly released Saraga subset."""
    metadata_dir = RAW / "source_metadata"
    metadata_dir.mkdir(parents=True, exist_ok=True)
    path = metadata_dir / f"saraga_{name}_file_paths.csv"
    url = f"https://raw.githubusercontent.com/MTG/saraga/master/dataset/{name}/file_paths.csv"
    if not path.exists():
        response = session().get(url, timeout=(15, 45))
        response.raise_for_status()
        path.write_bytes(response.content)
    paths = pd.read_csv(path)
    assert paths["mbid"].is_unique
    selected = selected.copy()
    original_paths = selected.set_index("survey_audio_id")["audio_file_path"].to_dict()
    selected["mbid"] = selected["audio_file_path"].map(lambda value: Path(value).stem)
    matched = selected.merge(paths[["mbid", "filepath"]], on="mbid", validate="one_to_one")
    # The archived release has a few renamed folders. The official versioned
    # index resolves these; verify each selected file's MBID before using it.
    index_records = {"carnatic": "13993042", "hindustani": "14007799"}
    index_url = f"https://zenodo.org/records/{index_records[name]}/files/saraga_{name}_index_1.5.json?download=1"
    index_path = metadata_dir / f"saraga_{name}_index_1.5.json"
    if not index_path.exists():
        response = session().get(index_url, timeout=(15, 45))
        response.raise_for_status()
        index_path.write_bytes(response.content)
    tracks = json.loads(index_path.read_text())["tracks"]
    remote = RemoteZip(SOURCES[name])
    with zipfile.ZipFile(remote) as archive:
        archive_members = {item.filename: item for item in archive.infolist()}
    audio_paths = []
    for _, row in matched.iterrows():
        title = Path(row["filepath"]).name.casefold()
        candidates = [track for track in tracks.values()
                      if Path(track["metadata"][0]).parent.name.casefold() == title]
        verified = []
        for track in candidates:
            metadata_name, expected_md5 = track["metadata"]
            metadata_bytes = remote.member_bytes(archive_members[metadata_name])
            if hashlib.md5(metadata_bytes).hexdigest() != expected_md5:
                raise ValueError("Saraga metadata failed its published MD5 check")
            if json.loads(metadata_bytes)["mbid"] == row["mbid"]:
                verified.append(track)
        if len(verified) != 1:
            raise ValueError(f"No unique archive recording matching MBID {row['mbid']}")
        track = verified[0]
        audio_paths.append(track["audio-mix" if name == "carnatic" else "audio"][0])
    matched["audio_file_path"] = audio_paths
    print(f"{name}: {len(matched)}/{len(selected)} benchmark IDs found in open Saraga", flush=True)
    results = fetch_collection(name, matched, workers)
    for result in results:
        result["audio_file_path"] = original_paths[result["survey_audio_id"]]
        result["source_metadata_url"] = url
        result["source_metadata_sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collections", nargs="+", choices=SUPPORTED_COLLECTIONS,
                        default=SUPPORTED_COLLECTIONS)
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()
    if not 1 <= args.workers <= 8:
        parser.error("Use 1 to 8 workers")
    human = pd.read_csv(RAW / "human_similarity.csv")
    mapping = pd.read_csv(RAW / "audio_annotations_mapping.csv")
    needed = set(human["audio_pair"].str.split("-").explode())
    selected = mapping[mapping["survey_audio_id"].isin(needed)]
    rows = []
    for name in args.collections:
        block = selected[selected["dataset"].eq(name)]
        if name == "arabandalusian":
            rows.extend(fetch_arabandalusian(block, args.workers))
        elif name in ("carnatic", "hindustani"):
            rows.extend(fetch_saraga(name, block, args.workers))
        else:
            rows.extend(fetch_collection(name, block, args.workers))
    output = ROOT / "data" / "processed" / "ccmsim_open_audio_manifest.csv"
    result = pd.DataFrame(rows)
    if output.exists():
        result = pd.concat([pd.read_csv(output), result], ignore_index=True).drop_duplicates(
            "survey_audio_id", keep="last"
        )
    result.sort_values("survey_audio_id").to_csv(output, index=False)
    print(f"Saved manifest with {len(result)} verified recordings: {output}")


if __name__ == "__main__":
    main()
