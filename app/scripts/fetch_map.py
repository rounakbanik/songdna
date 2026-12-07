#!/usr/bin/env python3
"""Vendor public-domain Natural Earth land geometry; no map service or API key."""
import json
from pathlib import Path
import urllib.request

SOURCE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_land.geojson'
request = urllib.request.Request(SOURCE, headers={'User-Agent': 'SongDNA research app development'})
with urllib.request.urlopen(request, timeout=30) as response:
    data = json.load(response)
polygons = []
for feature in data['features']:
    geometry = feature['geometry']
    groups = geometry['coordinates'] if geometry['type'] == 'MultiPolygon' else [geometry['coordinates']]
    for polygon in groups:
        if max(point[1] for point in polygon[0]) < -60:
            continue
        polygons.append([[[round(lon, 3), round(lat, 3)] for lon, lat, *_ in ring] for ring in polygon])
output = Path(__file__).resolve().parents[1] / 'public/data/land.json'
output.parent.mkdir(parents=True, exist_ok=True)
output.write_text(json.dumps({'source': SOURCE, 'license': 'Public domain — Natural Earth', 'polygons': polygons}, separators=(',', ':')))
print(f'Saved {len(polygons)} land polygons to {output}')
