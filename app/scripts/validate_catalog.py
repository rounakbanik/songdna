#!/usr/bin/env python3
"""Verify shipped rankings against the actual full-corpus score matrices."""
import hashlib
import json
from pathlib import Path
import numpy as np

APP = Path(__file__).resolve().parents[1]
catalog = json.loads((APP / 'public/data/catalog.json').read_text())
assert catalog['ready'] and len(catalog['tracks']) == 1007
assert catalog['default_model'] == 'hybrid'
assert len(catalog['methods']) == 7
tracks = catalog['tracks']
ids = [track['id'] for track in tracks]
assert len(set(ids)) == 1007
assert set(track['region'] for track in tracks) == set(catalog['regions'])
for region, (lat, lon) in catalog['regions'].items():
    assert -90 <= lat <= 90 and -180 <= lon <= 180, region
for track in tracks:
    path = APP / 'public' / track['audio'].lstrip('/')
    assert path.exists() and path.stat().st_size < 25 * 1024 * 1024, track['id']
    assert hashlib.sha256(path.read_bytes()).hexdigest()[:12] in path.name
    assert len(track['waveform']) == 48 and 0 < track['duration'] <= 10

count = 0
with np.load(APP / '.cache/full_corpus_scores.npz') as data:
    assert list(data['track_ids']) == ids
    matrices = {method['id']: data[f"{method['id']}_scores"] for method in catalog['methods']}
    for i, track in enumerate(tracks):
        pack = json.loads((APP / 'public/data/recommendations' / f"{track['id']}.json").read_text())
        assert pack['query_id'] == track['id'] and pack['corpus_version'] == catalog['corpus_version']
        assert pack['model_versions'] == catalog['model_versions']
        assert set(pack['methods']) == {method['id'] for method in catalog['methods']}
        for method, groups in pack['methods'].items():
            scores = matrices[method][i]
            assert len(scores) == 1007 and np.isnan(scores[i])
            ordered = [j for j in np.argsort(-np.nan_to_num(scores, nan=-np.inf), kind='stable') if j != i]
            for key, recommendations in groups.items():
                eligible = [j for j in ordered if key == 'all' or tracks[j]['region'] != track['region']]
                assert [candidate for candidate, _ in recommendations] == [ids[j] for j in eligible[:3]], (track['id'], method, key)
                assert len({candidate for candidate, _ in recommendations}) == 3
                assert np.allclose([value for _, value in recommendations], [scores[j] for j in eligible[:3]], atol=1e-8)
                count += len(recommendations)
    expected = .2 * matrices['acoustic'] + .5 * matrices['mert'] + .3 * matrices['clap']
    assert np.allclose(expected, matrices['hybrid'], equal_nan=True)
assert next(track for track in tracks if track['id'] == 'NHS2-UF4Y')['duration'] < 7
print(f'Validated {len(tracks)} audio clips, 39 region anchors, and {count:,} recommendations across all seven methods and both filters.')
