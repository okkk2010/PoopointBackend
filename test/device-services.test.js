import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceService } from '../src/services/device-services.js';
import { runtimeErrorDetails, tagRuntimeError } from '../src/lib/runtime-error.js';

test('purchase processing advances with the configured service step', async () => {
  const transitionAt = new Date('2026-11-08T00:00:05.000Z');
  const service = {
    id: '00000000-0000-4000-8000-000000000001',
    link_id: '00000000-0000-4000-8000-000000000002',
    state: 'PURCHASE_PROCESSING',
    service_type: 'BAG_PURCHASE',
    version: 3,
    completed_service_count: 0,
    next_transition_at: transitionAt,
  };
  let operationCompleted = false;
  const client = {
    async query(statement, values = []) {
      if (statement.includes('SELECT clock_timestamp() AS now')) {
        return { rows: [{ now: new Date('2026-11-08T00:00:06.000Z') }] };
      }
      if (statement.includes('FROM device_service_operations') && statement.includes('ORDER BY sequence')) {
        return { rows: [{ id: '00000000-0000-4000-8000-000000000003', type: 'BAG_PURCHASE', status: 'IN_PROGRESS' }] };
      }
      if (statement.includes("UPDATE device_service_operations SET status = 'COMPLETED'")) {
        operationCompleted = true;
        return { rows: [] };
      }
      if (statement.includes('UPDATE device_service_sessions SET state')) {
        return { rows: [{
          ...service,
          state: values[1],
          service_type: values[2],
          version: service.version + 1,
          state_started_at: values[3],
          next_transition_at: values[4],
          completed_service_count: service.completed_service_count + values[5],
        }] };
      }
      throw new Error('Unexpected test query');
    },
  };

  const result = await advanceService(client, service, { serviceStepMs: 5000 });

  assert.equal(operationCompleted, true);
  assert.equal(result.state, 'PURCHASE_RESULT');
  assert.equal(result.completed_service_count, 1);
  assert.equal(result.next_transition_at.toISOString(), '2026-11-08T00:00:10.000Z');
});

test('runtime diagnostics keep safe database metadata and discard messages', () => {
  const secret = 'postgres://private:secret@database/poopoint';
  const error = Object.assign(new Error(secret), {
    code: '23514',
    constraint: 'device_service_operations_status_check',
    table: 'device_service_operations',
    detail: secret,
  });
  tagRuntimeError(error, 'DEVICE_SERVICE_COMPLETE_PURCHASE');

  const details = runtimeErrorDetails(error);

  assert.deepEqual(details, {
    code: '23514',
    operation: 'DEVICE_SERVICE_COMPLETE_PURCHASE',
    constraint: 'device_service_operations_status_check',
    table: 'device_service_operations',
  });
  assert.ok(!JSON.stringify(details).includes(secret));
});
