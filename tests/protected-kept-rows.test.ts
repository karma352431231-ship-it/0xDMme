import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  keptView,
  knownRowIds,
  ProtectedCopyBehind,
} from '../src/client/openmls-pilot/kept-rows.ts';

const view = (id: string, sequence: number, received = false) => ({
  id,
  sequence,
  received,
  text: `SYNTHETIC ${id}`,
});

await test('a row answered without its copy stands in for the view kept with the same id and place', () => {
  const kept = new Map([['a', view('a', 7)]]);
  const checkpoint = { pending: null, receivedThrough: '9' };
  assert.deepEqual(
    keptView(
      { id: 'a', sequence: '7', known: true, recipient_received: true },
      kept,
      checkpoint,
    ),
    { ...view('a', 7), received: true },
    'Only the delivery mark moves',
  );
  for (const entry of [
    { id: 'b', sequence: '7', known: true },
    { id: 'a', sequence: '8', known: true },
    { id: 'a', sequence: 7, known: true },
  ])
    assert.throws(
      () => keptView(entry, kept, checkpoint),
      (error: unknown) =>
        error instanceof Error && !(error instanceof ProtectedCopyBehind),
    );
});

await test('a kept row past the thread checkpoint sends the read back to whole copies', () => {
  const kept = new Map([['a', view('a', 12)]]);
  const entry = { id: 'a', sequence: '12', known: true };
  assert.throws(
    () => keptView(entry, kept, { pending: null, receivedThrough: '11' }),
    ProtectedCopyBehind,
  );
  // A pending publication stops the checkpoint from advancing anyway.
  assert.equal(
    keptView(entry, kept, { pending: {}, receivedThrough: '11' }).id,
    'a',
  );
});

await test('the rows offered as known are unique and bounded to one page with its changes', () => {
  const rows = Array.from({ length: 120 }, (_, index) =>
    view(String(index % 100), index),
  );
  const ids = knownRowIds(rows);
  assert.equal(ids.length, 96);
  assert.equal(new Set(ids).size, 96);
});
