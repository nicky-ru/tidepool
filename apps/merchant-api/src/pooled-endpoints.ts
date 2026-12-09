import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Express } from 'express';
import {
  merchantEndpointMessage,
  type PooledAcceptance,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import type { Hex } from 'viem';

export interface EndpointStore {
  load(merchantId: Hex): Promise<SignedMerchantEndpoint | null>;
  save(
    merchantId: Hex,
    record: SignedMerchantEndpoint,
  ): Promise<{ status: 200; record: SignedMerchantEndpoint } | { status: 409 }>;
}

export class FileEndpointStore implements EndpointStore {
  private readonly lock: DatabaseSync;

  constructor(private readonly directory: string) {
    this.lock = new DatabaseSync(join(directory, 'endpoint-writer.sqlite'));
    this.lock.exec('PRAGMA busy_timeout = 2000');
  }

  private path(merchantId: Hex) {
    return join(this.directory, merchantId.toLowerCase() + '.json');
  }

  async load(merchantId: Hex): Promise<SignedMerchantEndpoint | null> {
    try {
      return JSON.parse(
        readFileSync(this.path(merchantId), 'utf8'),
      ) as SignedMerchantEndpoint;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async save(
    merchantId: Hex,
    record: SignedMerchantEndpoint,
  ): Promise<
    { status: 200; record: SignedMerchantEndpoint } | { status: 409 }
  > {
    const path = this.path(merchantId);
    // Serialize revisions across writers, then publish by atomic rename.
    this.lock.exec('BEGIN EXCLUSIVE');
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
        return same ? { status: 200, record: current } : { status: 409 };
      }
      const temporary = path + '.pending';
      writeFileSync(temporary, JSON.stringify(record) + '\n', {
        mode: 0o600,
        flush: true,
      });
      renameSync(temporary, path);
      return { status: 200, record };
    } finally {
      this.lock.exec('ROLLBACK');
    }
  }

  close() {
    this.lock.close();
  }
}

export function mountPooledEndpoints(
  app: Express,
  acceptance: PooledAcceptance,
  storeOrDirectory: string | EndpointStore,
) {
  const owned =
    typeof storeOrDirectory === 'string'
      ? new FileEndpointStore(storeOrDirectory)
      : null;
  const store: EndpointStore =
    typeof storeOrDirectory === 'string' ? owned! : storeOrDirectory;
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

    let result: Awaited<ReturnType<EndpointStore['save']>>;
    try {
      result = await store.save(merchantId, record);
    } catch {
      res.status(503).json({ error: 'endpoint_write_unavailable' });
      return;
    }
    if (result.status === 200) res.json(result.record);
    else res.status(409).json({ error: 'endpoint_revision_conflict' });
  });

  return () => owned?.close();
}
