#!/usr/bin/env python3
"""Export a private local SQLite database or downloaded D1 SQL dump to CSV.

Unrated comparisons have an empty `similar` field; negative votes are `0`.
Raw browser and presentation identifiers never enter the public export.
Keep the pseudonym salt private to make repeat exports consistent.
"""
import argparse
import csv
from datetime import datetime, timezone
import hashlib
import hmac
import json
from pathlib import Path
import secrets
import sqlite3

APP = Path(__file__).resolve().parents[1]
FIELDS = ['participant_id', 'comparison_id', 'query_id', 'candidate_id', 'model_id', 'model_version',
          'corpus_version', 'cross_region', 'rank', 'model_score', 'similar', 'query_listened_ms',
          'candidate_listened_ms', 'comparison_recorded_at', 'rated_at', 'updated_at']


def export(connection, output, salt, rated_only=False):
    connection.row_factory = sqlite3.Row
    def pseudonym(value):
        return hmac.new(salt, value.encode(), hashlib.sha256).hexdigest()[:24]
    output.parent.mkdir(parents=True, exist_ok=True)
    rows_written = votes_written = 0
    with output.open('w', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=FIELDS)
        writer.writeheader()
        for presentation in connection.execute('''SELECT presentations.* FROM presentations
                JOIN participants ON participants.id = presentations.participant_id
                WHERE participants.consent_version = 'open-ratings-v1'
                ORDER BY presentations.created_at, presentations.id'''):
            votes = {vote['candidate_id']: dict(vote) for vote in connection.execute(
                'SELECT * FROM ratings WHERE presentation_id = ?', (presentation['id'],))}
            for rank, (candidate, score) in enumerate(json.loads(presentation['candidates_json']), 1):
                vote = votes.get(candidate)
                if rated_only and not vote:
                    continue
                writer.writerow({
                    'participant_id': pseudonym('participant:' + presentation['participant_id']),
                    'comparison_id': pseudonym('presentation:' + presentation['id']),
                    'query_id': presentation['query_id'], 'candidate_id': candidate,
                    'model_id': presentation['model_id'], 'model_version': presentation['model_version'],
                    'corpus_version': presentation['corpus_version'], 'cross_region': presentation['cross_region'],
                    'rank': rank, 'model_score': score, 'similar': vote['similar'] if vote else '',
                    'query_listened_ms': vote['query_listened_ms'] if vote else '',
                    'candidate_listened_ms': vote['candidate_listened_ms'] if vote else '',
                    'comparison_recorded_at': presentation['created_at'], 'rated_at': vote['created_at'] if vote else '',
                    'updated_at': vote['updated_at'] if vote else '',
                })
                rows_written += 1
                votes_written += bool(vote)
    return rows_written, votes_written


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--database', type=Path, default=APP / '.local/ratings.sqlite')
    source.add_argument('--sql-dump', type=Path, help='A private Cloudflare D1 SQL export')
    parser.add_argument('--output', type=Path, default=APP / 'exports/ratings.csv')
    parser.add_argument('--salt-file', type=Path, default=APP / '.local/export-salt')
    parser.add_argument('--rated-only', action='store_true')
    args = parser.parse_args()
    if not args.salt_file.exists():
        args.salt_file.parent.mkdir(parents=True, exist_ok=True)
        args.salt_file.write_bytes(secrets.token_bytes(32))
        args.salt_file.chmod(0o600)
    salt = args.salt_file.read_bytes()
    if args.sql_dump:
        connection = sqlite3.connect(':memory:')
        connection.executescript(args.sql_dump.read_text())
    else:
        connection = sqlite3.connect(f'file:{args.database.resolve()}?mode=ro', uri=True)
    try:
        rows, votes = export(connection, args.output, salt, args.rated_only)
    finally:
        connection.close()
    metadata = {'exported_at': datetime.now(timezone.utc).isoformat(), 'comparisons': rows,
                'ratings': votes, 'unrated': rows - votes, 'schema_version': 1,
                'missing_rating': 'Empty means unanswered; 0 means sounds dissimilar; 1 means sounds similar.',
                'identifiers': 'HMAC pseudonyms. The private browser and presentation IDs are not exported.',
                'audio': 'Audio is not included. Recording IDs reference NHS2 v5.'}
    args.output.with_suffix('.metadata.json').write_text(json.dumps(metadata, indent=2))
    print(f'Exported {votes} ratings across {rows} shown comparisons to {args.output}')


if __name__ == '__main__':
    main()
