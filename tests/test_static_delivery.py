import gzip

from fastapi import FastAPI
from fastapi.testclient import TestClient

from coffee_helper.server import PrecompressedStaticFiles


def test_precompressed_static_file_negotiates_gzip_and_keeps_original_mime(tmp_path):
    source = b'export const stageReady = true;\n' * 100
    (tmp_path / 'stage.js').write_bytes(source)
    (tmp_path / 'stage.js.gz').write_bytes(gzip.compress(source))
    app = FastAPI()
    app.mount('/assets', PrecompressedStaticFiles(directory=tmp_path))

    with TestClient(app) as client:
        compressed = client.get('/assets/stage.js', headers={'Accept-Encoding': 'gzip'})
        assert compressed.status_code == 200
        assert compressed.content == source
        assert compressed.headers['Content-Encoding'] == 'gzip'
        assert compressed.headers['Content-Type'].startswith('text/javascript')
        assert 'accept-encoding' in compressed.headers['Vary'].lower()

        identity = client.get('/assets/stage.js', headers={'Accept-Encoding': 'gzip;q=0, identity'})
        assert identity.status_code == 200 and identity.content == source
        assert 'Content-Encoding' not in identity.headers
        assert 'accept-encoding' in identity.headers['Vary'].lower()

        missing_companion = client.get('/assets/stage.js', headers={'Accept-Encoding': 'br'})
        assert missing_companion.status_code == 200 and missing_companion.content == source
        assert 'Content-Encoding' not in missing_companion.headers


def test_fingerprinted_stage_assets_are_private_immutable(monkeypatch):
    from coffee_helper import server

    monkeypatch.setenv('COFFEE_OMNI_SKIP_WARMUP', '1')
    monkeypatch.setattr(server.auth, 'identify', lambda _token: {
        'username': 'static-test', 'csrf': 'static-test-csrf',
    })
    assets = server.STATIC / 'stage-webgpu' / 'assets'
    asset = next(path for path in assets.iterdir()
                 if path.is_file() and path.suffix == '.js' and not path.name.endswith('.js.br'))

    with TestClient(server.app, base_url='https://testserver') as client:
        response = client.get('/static/stage-webgpu/assets/' + asset.name,
                              headers={'Accept-Encoding': 'identity'})
        assert response.status_code == 200
        assert response.headers['Cache-Control'] == 'private, max-age=31536000, immutable'
        assert client.get('/static/app.js', headers={'Accept-Encoding': 'identity'}).headers[
            'Cache-Control'] == 'no-store'
