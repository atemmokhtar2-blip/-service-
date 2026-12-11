import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

test('a failed copy does not block creating the same template again', async () => {
  const pg = new PGlite();
  await pg.exec(await readFile(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
  await pg.query('INSERT INTO factory_users(telegram_user_id) VALUES (1)');
  const insert = (id, status) => pg.query(
    `INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code)
     VALUES ($1,1,'download',$2,$3,$4)`, [id, status, randomUUID(), `XV-${id.slice(0, 8)}`],
  );
  await insert(randomUUID(), 'failed');
  await insert(randomUUID(), 'active');
  await assert.rejects(() => insert(randomUUID(), 'provisioning'), /duplicate key|unique/i);
  await pg.close();
});
