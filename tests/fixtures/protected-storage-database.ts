import type pg from 'pg';

/** Synthetic protected rows for storage, cleanup and migration tests. The
 * assembled suite separately verifies real encryption and signatures. */
export const protectedHash = 'a'.repeat(64);
type ProtectedUser = { session: { accountId: string; deviceId: string } };

export async function enroll(client: pg.Client, users: ProtectedUser[]) {
  for (const { session } of users) {
    const row = [session.accountId, session.deviceId];
    await client.query(
      "INSERT INTO hash_talk.protected_accounts(account_id,capsule) VALUES($1,'{}')",
      [session.accountId],
    );
    await client.query(
      "INSERT INTO hash_talk.protected_devices(account_id,device_id,signing_key) VALUES($1,$2,'synthetic')",
      row,
    );
    await client.query(
      `INSERT INTO hash_talk.protected_archive_access(account_id,device_id,record)
       VALUES($1::uuid,$2::uuid,jsonb_build_object('body',jsonb_build_object('archiveKey',$2::uuid::text)))`,
      row,
    );
  }
}

export async function protectedMessage(
  client: pg.Client,
  pair: { sender: ProtectedUser; recipient: ProtectedUser },
) {
  const id = crypto.randomUUID();
  const { sender, recipient } = pair;
  await client.query(
    `INSERT INTO hash_talk.protected_deliveries(id,sender,recipient,hash,copy,charge,sender_charge,recipient_charge)
     VALUES($1,$2,$3,$4,'{"manifest":{"version":1}}',8192,2048,2048)`,
    [id, sender.session.accountId, recipient.session.accountId, protectedHash],
  );
  for (const { session } of [sender, recipient])
    await client.query(
      "INSERT INTO hash_talk.protected_grants(message_id,account_id,device_id,envelope) VALUES($1,$2,$3,'synthetic envelope')",
      [id, session.accountId, session.deviceId],
    );
  return { kind: 'message' as const, id, hash: protectedHash };
}

export async function seedStages(client: pg.Client, group: string) {
  const stage = async (id: string, sequence: number, state: string) => {
    await client.query(
      `INSERT INTO hash_talk.protected_group_stages(id,group_id,sequence,epoch,ready,bytes,charge,proof,expires_at)
       VALUES($1,$2,$3,1,$4,100,1024,'{}',now()+$5::interval)`,
      [
        id,
        group,
        sequence,
        state === 'ready',
        state === 'open' ? '20 minutes' : '-1 minute',
      ],
    );
    for (const block of ['shared', id]) {
      await client.query(
        'INSERT INTO hash_talk.protected_group_tree_blocks(group_id,hash,bytes) VALUES($1,$2,64) ON CONFLICT DO NOTHING',
        [group, block],
      );
      await client.query(
        'INSERT INTO hash_talk.protected_group_tree_stage_blocks(stage,group_id,hash) VALUES($1,$2,$3)',
        [id, group, block],
      );
    }
  };
  const names = ['ready', 'expired', 'open'].map(
    (state) => [`${state}-${group}`, state] as const,
  );
  for (const [index, [id, state]] of names.entries())
    await stage(id, index + 1, state);
}

export async function seedHistory(client: pg.Client, group: string) {
  const archives = {
    ready: crypto.randomUUID(),
    expired: crypto.randomUUID(),
  };
  for (const [state, id] of Object.entries(archives))
    await client.query(
      `INSERT INTO hash_talk.protected_group_archive_epochs(id,group_id,cut,epoch,ready,proof,charge,expires_at)
       VALUES($1,$2,'cut',1,$3,'{}',1024,now()-interval '1 minute')`,
      [id, group, state === 'ready'],
    );
  const copy = (ready: boolean, minutes: number) =>
    client.query(
      `INSERT INTO hash_talk.protected_group_history_copies(id,group_id,archive_id,epoch,sender,sequence,ready,proof,charge,expires_at)
       VALUES($1,$2,$3,1,$1,CASE WHEN $4 THEN nextval('hash_talk.protected_group_history_copy_sequence') END,$4,'{}',1024,now()+make_interval(mins=>$5))`,
      [crypto.randomUUID(), group, archives.ready, ready, minutes],
    );
  await copy(true, -1);
  await copy(false, -1);
  await copy(false, 25);
}
