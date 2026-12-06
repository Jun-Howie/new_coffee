"""Download fixed model revisions from model-sources.json."""
import argparse
import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--component', choices=['all', 'knowline', 'qwen', 'tts'], required=True)
    args = parser.parse_args()
    from huggingface_hub import hf_hub_download, snapshot_download
    for item in json.loads((ROOT / 'model-sources.json').read_text())['models']:
        if item['provider'] != 'huggingface' or (args.component != 'all' and item['component'] != args.component):
            continue
        destination = ROOT / item['local_dir']; destination.mkdir(parents=True, exist_ok=True)
        print('Downloading', item['repo'], 'at', item['revision'], flush=True)
        if 'files' in item:
            for remote, local in item['files'].items():
                downloaded = Path(hf_hub_download(item['repo'], remote, revision=item['revision']))
                target = destination / local; target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(downloaded, target)
        else:
            snapshot_download(item['repo'], revision=item['revision'], local_dir=destination,
                              allow_patterns=item.get('allow_patterns'))


if __name__ == '__main__':
    main()
