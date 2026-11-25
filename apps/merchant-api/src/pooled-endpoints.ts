import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Express } from 'express';
import {
  merchantEndpointMessage,
  type PooledAcceptance,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';

export function mountPooledEndpoints(
  app: Express,
  acceptance: PooledAcceptance,
  directory: string,
) {
  const lock = new DatabaseSync(join(directory, 'endpoint-writer.sqlite'));
  lock.exec('PRAGMA busy_timeout = 2000');
  const route = '/merchants/:merchantId/endpoint';
  const scope = (id: string) =>
    /^0x[0-9a-f]{64}$/.test(id.toLowerCase())
      ? (id.toLowerCase() as `0x${string}`)
      : undefined;

  app.get(route, async (req, res) => {
    const merchantId = scope(req.params.merchantId);
    if (!merchantId) {
      res.status(404).json({ error: 'merchant_not_found' });
      return;
    }
    try {
      res.json(await acceptance.load(merchantId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') res.json(null);
      else res.status(503).json({ error: 'endpoint_unavailable' });
    }
  });

  app.put(route, async (req, res) => {
    const merchantId = scope(req.params.merchantId);
    if (!merchantId) {
      res.status(404).json({ error: 'merchant_not_found' });
      return;
    }
    const record = req.body as SignedMerchantEndpoint | null | undefined;
    if (
      !record?.document ||
      typeof record.signature !== 'string' ||
      !/^0x[0-9a-fA-F]{130}$/.test(record.signature)
    ) {
      res.status(400).json({ error: 'invalid_endpoint_document' });
      return;
    }
    try {
      await acceptance.configuration(merchantId, record);
    } catch {
      res.status(400).json({ error: 'endpoint_authorization_failed' });
      return;
    }

    const path = join(directory, merchantId + '.json');
    let saved: SignedMerchantEndpoint | null;
    try {
      // Serialize revisions across writers, then publish by atomic rename.
      lock.exec('BEGIN EXCLUSIVE');
      try {
        let current: SignedMerchantEndpoint | undefined;
        try {
          current = JSON.parse(
            readFileSync(path, 'utf8'),
          ) as SignedMerchantEndpoint;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const revision = BigInt(record.document.revision);
        const previous = BigInt(current?.document.revision ?? 0);
        if (current && revision <= previous) {
          const same =
            revision === previous &&
            merchantEndpointMessage(record.document) ===
              merchantEndpointMessage(current.document);
          saved = same ? current : null;
        } else {
          const temporary = path + '.pending';
          writeFileSync(temporary, JSON.stringify(record) + '\n', {
            mode: 0o600,
            flush: true,
          });
          renameSync(temporary, path);
          saved = record;
        }
      } finally {
        lock.exec('ROLLBACK');
      }
    } catch {
      res.status(503).json({ error: 'endpoint_write_unavailable' });
      return;
    }
    if (saved) res.json(saved);
    else res.status(409).json({ error: 'endpoint_revision_conflict' });
  });

  return () => lock.close();
}
