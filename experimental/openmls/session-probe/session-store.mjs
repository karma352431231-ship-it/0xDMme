/* global indexedDB, setTimeout, clearTimeout */

const namespace = globalThis.syntheticOpenMlsRunNamespace;
const STORE = 'sessions';
const SLOT = 'direct';

function withCheckpoint(databaseName, mode, operation) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(databaseName, 1);
    let database;
    let transaction;
    let result;
    let settled = false;
    const timeout = setTimeout(
      () => fail(new Error('Session store timeout')),
      8000,
    );

    function finish() {
      settled = true;
      clearTimeout(timeout);
      database?.close();
    }

    function fail(error) {
      if (settled) return;
      if (transaction) {
        try {
          transaction.abort();
        } catch {
          // The transaction may already have ended.
        }
      }
      finish();
      reject(error);
    }

    opening.onupgradeneeded = () => {
      if (settled) opening.transaction.abort();
      else opening.result.createObjectStore(STORE);
    };
    opening.onerror = () => fail(opening.error);
    opening.onblocked = () => fail(new Error('Session store blocked'));
    opening.onsuccess = () => {
      database = opening.result;
      if (settled) {
        database.close();
        return;
      }
      try {
        transaction = database.transaction(STORE, mode, {
          durability: 'strict',
        });
        transaction.onabort = () =>
          fail(transaction.error ?? new Error('Session transaction aborted'));
        transaction.oncomplete = () => {
          if (settled) return;
          finish();
          resolve(result);
        };
        const store = transaction.objectStore(STORE);
        const reading = store.get(SLOT);
        reading.onsuccess = () => {
          try {
            result = operation(reading.result, store);
          } catch (error) {
            fail(error);
          }
        };
      } catch (error) {
        fail(error);
      }
    };
  });
}

export function createCheckpointStore(databaseName) {
  const scopedName =
    typeof namespace === 'string' && /^[a-f0-9]{32}$/u.test(namespace)
      ? `${databaseName}-${namespace}`
      : databaseName;
  return {
    readCheckpoint() {
      return withCheckpoint(scopedName, 'readonly', (checkpoint) => checkpoint);
    },
    commitCheckpoint(expectedRevision, next) {
      return withCheckpoint(scopedName, 'readwrite', (current, store) => {
        if (
          (current?.revision ?? 0) !== expectedRevision ||
          next.revision !== expectedRevision + 1
        ) {
          throw new Error('Stale session checkpoint');
        }
        store.put(next, SLOT);
      });
    },
  };
}

export const { readCheckpoint, commitCheckpoint } = createCheckpointStore(
  '0xdmme-synthetic-openmls-session',
);
