// FakeDrive 자체의 동작(인증 검사·용량초과 적용 범위)을 직접 검증한다. Storage 레벨 테스트는 drive.test.ts에 있다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FakeDrive } from './fake_drive.ts';

test('FakeDrive returns 401 when the bearer token does not match the one it issued', async () => {
  const drive = new FakeDrive();
  const res = await drive.fetch('https://www.googleapis.com/drive/v3/files?q=x', {
    method: 'GET',
    headers: { Authorization: 'Bearer wrong-token' },
  });
  assert.equal(res.status, 401);
});

test('FakeDrive accepts the bearer token it issued', async () => {
  const drive = new FakeDrive();
  const res = await drive.fetch('https://www.googleapis.com/drive/v3/files?q=x', {
    method: 'GET',
    headers: { Authorization: `Bearer ${drive.accessToken}` },
  });
  assert.equal(res.status, 200);
});

test('quota blocks POST and PATCH but not GET or DELETE', async () => {
  const drive = new FakeDrive();
  drive.quota = true;
  const auth = { Authorization: `Bearer ${drive.accessToken}` };

  const get = await drive.fetch('https://www.googleapis.com/drive/v3/files?q=x', { method: 'GET', headers: auth });
  assert.equal(get.status, 200);

  const post = await drive.fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: auth,
    body: '{}',
  });
  assert.equal(post.status, 403);

  const patch = await drive.fetch('https://www.googleapis.com/upload/drive/v3/files/x?uploadType=media', {
    method: 'PATCH',
    headers: auth,
    body: 'x',
  });
  assert.equal(patch.status, 403);

  const del = await drive.fetch('https://www.googleapis.com/drive/v3/files/x', { method: 'DELETE', headers: auth });
  assert.equal(del.status, 204);
});

test('resumable PUT with a byte body hashes the exact bytes (binary SHP/DBF from the web import)', async () => {
  const drive = new FakeDrive();
  drive.seedFile('f1', 'a.dbf', 'root');
  const bytes = new Uint8Array([0x03, 0xff, 0x80, 0x00, 0xc3, 0x28]); // UTF-8로 읽으면 깨지는 바이트
  const res = await drive.fetch('https://www.googleapis.com/upload/drive/v3/files/f1?uploadType=resumable&upload_id=u&target=f1', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${drive.accessToken}` },
    body: bytes,
  });
  const meta = await res.json();
  assert.equal(meta.md5Checksum, createHash('md5').update(bytes).digest('hex'));
  assert.equal(meta.size, '6');
});
