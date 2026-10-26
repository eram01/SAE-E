// Streaming reader for datasets written by script/generator.mjs.
import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

export const datasetNames = ['users', 'groups', 'memberships', 'documents', 'acl'];

// Only a successful generator run writes the manifest, so it marks completeness.
export async function readManifest(root) {
  try {
    return JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`No manifest.json in ${root}; the dataset is incomplete or missing`);
    throw error;
  }
}

export async function* readDataset(root, name) {
  const directory = join(root, name);
  const parts = (await readdir(directory)).filter(file => /^part-\d+\.jsonl$/.test(file)).sort();
  for (const part of parts) {
    const lines = createInterface({ input: createReadStream(join(directory, part), 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) if (line) yield JSON.parse(line);
  }
}

// Groups records into arrays for bulk inserts.
export async function* batches(records, size) {
  let batch = [];
  for await (const record of records) {
    batch.push(record);
    if (batch.length === size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}
