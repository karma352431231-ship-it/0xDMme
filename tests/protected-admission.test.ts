import assert from 'node:assert/strict';
import { test } from 'node:test';
import { protectedHandlePolicy } from '../src/server/openmls-pilot/handle-identity.ts';
import { requireProtectedAdmission } from '../src/server/openmls-pilot/protected-admission.ts';

await test('protection closes every earlier format, whoever is talking', async () => {
  const admissions = new Map<string, () => Promise<void>>();
  const store = (name: string) => ({
    setProtectedAdmission: (admission: () => Promise<void>) => {
      admissions.set(name, admission);
    },
  });
  requireProtectedAdmission({
    messages: store('private'),
    groupMessages: store('group'),
  });
  admissions.set('handle', protectedHandlePolicy.publish);
  assert.equal(admissions.size, 3);
  for (const [name, admission] of admissions)
    await assert.rejects(admission(), {
      status: 409,
      message: `Protected ${name} messaging is required.`,
    });
});
