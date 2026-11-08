import { randomInt } from 'node:crypto';
import { ApiError } from '../lib/http.js';
import { tagRuntimeError } from '../lib/runtime-error.js';
import { endLinks } from './links.js';

const ACTIONS = new Set(['SELECT_DISCHARGE', 'SELECT_BAG_PURCHASE', 'START_PAYMENT', 'CONTINUE', 'FINISH']);

const toIso = (value) => value ? new Date(value).toISOString() : null;
const nextAt = (startedAt, stepMs) => new Date(new Date(startedAt).getTime() + stepMs);

async function latestOperation(client, serviceId) {
  return (await client.query(`SELECT * FROM device_service_operations
    WHERE service_session_id = $1 ORDER BY sequence DESC LIMIT 1`, [serviceId])).rows[0] ?? null;
}

async function serviceResult(client, service) {
  const operation = await latestOperation(client, service.id);
  if (!operation || operation.status !== 'COMPLETED') return null;
  if (operation.type === 'DISCHARGE') {
    const balance = (await client.query(`SELECT u.point_balance FROM users u
      JOIN device_link_sessions l ON l.user_id = u.id WHERE l.id = $1`, [service.link_id])).rows[0]?.point_balance;
    return {
      type: 'DISCHARGE', weightGrams: operation.weight_grams,
      awardedPoints: operation.awarded_points, pointBalance: balance,
    };
  }
  return { type: 'BAG_PURCHASE', quantity: 1, amountWon: operation.payment_amount_won, paymentMode: operation.payment_mode };
}

export async function serviceDto(client, service, device) {
  if (!service) return null;
  return {
    id: service.id,
    linkId: service.link_id,
    state: service.state,
    serviceType: service.service_type,
    version: service.version,
    stateStartedAt: toIso(service.state_started_at),
    nextTransitionAt: toIso(service.next_transition_at),
    availableServices: device.supports_bag_purchase ? ['DISCHARGE', 'BAG_PURCHASE'] : ['DISCHARGE'],
    result: await serviceResult(client, service),
  };
}

async function updateState(client, service, { state, serviceType = service.service_type, startedAt, nextTransitionAt = null, completed = false }) {
  return (await client.query(`UPDATE device_service_sessions SET state = $2, service_type = $3,
      version = version + 1, state_started_at = $4, next_transition_at = $5,
      completed_service_count = completed_service_count + $6, updated_at = clock_timestamp()
    WHERE id = $1 RETURNING *`,
  [service.id, state, serviceType, startedAt, nextTransitionAt, completed ? 1 : 0])).rows[0];
}

async function completeDischarge(client, service, config, transitionAt) {
  const operation = await latestOperation(client, service.id);
  if (!operation || operation.type !== 'DISCHARGE') throw new ApiError(409, 'SERVICE_STATE_INVALID', '배출 작업 상태를 확인해 주세요.');
  if (operation.status !== 'COMPLETED') {
    const link = (await client.query('SELECT user_id FROM device_link_sessions WHERE id = $1', [service.link_id])).rows[0];
    const amount = randomInt(20, 51);
    const user = (await client.query(`UPDATE users SET point_balance = point_balance + $2, updated_at = clock_timestamp()
      WHERE id = $1 RETURNING point_balance`, [link.user_id, amount])).rows[0];
    const transaction = (await client.query(`INSERT INTO point_transactions
      (user_id, type, amount, balance_after, description, event_key)
      VALUES ($1, 'DISCHARGE_REWARD', $2, $3, '배출 보상 포인트', $4) RETURNING id`,
    [link.user_id, amount, user.point_balance, `device-service-discharge:${operation.id}`])).rows[0];
    await client.query(`UPDATE device_service_operations SET status = 'COMPLETED', weight_grams = $2,
      awarded_points = $3, point_transaction_id = $4, completed_at = $5 WHERE id = $1`,
    [operation.id, config.demoDischargeWeightGrams, amount, transaction.id, transitionAt]);
  }
  return updateState(client, service, {
    state: 'DISCHARGE_RESULT', startedAt: transitionAt,
    nextTransitionAt: nextAt(transitionAt, config.serviceStepMs), completed: true,
  });
}

async function completePurchase(client, service, config, transitionAt) {
  try {
    const operation = await latestOperation(client, service.id);
    if (!operation || operation.type !== 'BAG_PURCHASE') throw new ApiError(409, 'SERVICE_STATE_INVALID', '봉투 구매 상태를 확인해 주세요.');
    if (operation.status !== 'COMPLETED') {
      await client.query(`UPDATE device_service_operations SET status = 'COMPLETED', completed_at = $2
        WHERE id = $1`, [operation.id, transitionAt]);
    }
    return updateState(client, service, {
      state: 'PURCHASE_RESULT', startedAt: transitionAt,
      nextTransitionAt: nextAt(transitionAt, config.serviceStepMs), completed: true,
    });
  } catch (error) {
    throw tagRuntimeError(error, 'DEVICE_SERVICE_COMPLETE_PURCHASE');
  }
}

export async function advanceService(client, service, config) {
  if (!service) return null;
  const now = new Date((await client.query('SELECT clock_timestamp() AS now')).rows[0].now);
  let current = service;
  for (let transitions = 0; transitions < 8 && current.next_transition_at && new Date(current.next_transition_at) <= now; transitions++) {
    const transitionAt = new Date(current.next_transition_at);
    if (current.state === 'CONNECTED_INTRO') {
      current = await updateState(client, current, { state: 'SERVICE_SELECT', serviceType: null, startedAt: transitionAt });
    } else if (current.state === 'DISCHARGE_LOAD') {
      current = await updateState(client, current, {
        state: 'DISCHARGE_WEIGHING', startedAt: transitionAt,
        nextTransitionAt: nextAt(transitionAt, config.serviceStepMs),
      });
    } else if (current.state === 'DISCHARGE_WEIGHING') {
      current = await completeDischarge(client, current, config, transitionAt);
    } else if (current.state === 'DISCHARGE_RESULT' || current.state === 'PURCHASE_RESULT') {
      current = await updateState(client, current, { state: 'CONTINUE_PROMPT', startedAt: transitionAt });
    } else if (current.state === 'PURCHASE_PROCESSING') {
      current = await completePurchase(client, current, config, transitionAt);
    } else break;
  }
  return current;
}

export async function ensureService(client, link, config) {
  if (!link) return null;
  let service = (await client.query('SELECT * FROM device_service_sessions WHERE link_id = $1 FOR UPDATE', [link.id])).rows[0];
  if (!service) {
    service = (await client.query(`INSERT INTO device_service_sessions
      (link_id, next_transition_at) VALUES ($1, clock_timestamp() + ($2 * interval '1 millisecond'))
      ON CONFLICT (link_id) DO UPDATE SET link_id = EXCLUDED.link_id RETURNING *`,
    [link.id, config.serviceStepMs])).rows[0];
  }
  return advanceService(client, service, config);
}

export async function performServiceAction(client, { link, device, action, expectedVersion, config }) {
  if (!ACTIONS.has(action) || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new ApiError(400, 'INVALID_INPUT', '서비스 동작과 화면 버전을 확인해 주세요.');
  }
  let service = await ensureService(client, link, config);
  if (service.version !== expectedVersion) throw new ApiError(409, 'SERVICE_STATE_CHANGED', '서비스 화면이 변경되었어요.');
  const startedAt = new Date((await client.query('SELECT clock_timestamp() AS now')).rows[0].now);

  if (service.state === 'SERVICE_SELECT' && ['SELECT_DISCHARGE', 'SELECT_BAG_PURCHASE'].includes(action)) {
    const isPurchase = action === 'SELECT_BAG_PURCHASE';
    if (isPurchase && !device.supports_bag_purchase) throw new ApiError(409, 'BAG_PURCHASE_UNAVAILABLE', '이 기기에서는 봉투를 구매할 수 없어요.');
    const type = isPurchase ? 'BAG_PURCHASE' : 'DISCHARGE';
    const sequence = service.completed_service_count + 1;
    await client.query(`INSERT INTO device_service_operations
      (service_session_id, sequence, type, payment_amount_won, payment_mode)
      VALUES ($1, $2, $3, $4, $5)`,
    [service.id, sequence, type, isPurchase ? 1000 : null, isPurchase ? 'DEMO' : null]);
    service = await updateState(client, service, {
      state: isPurchase ? 'PURCHASE_READY' : 'DISCHARGE_LOAD', serviceType: type, startedAt,
      nextTransitionAt: isPurchase ? null : nextAt(startedAt, config.serviceStepMs),
    });
  } else if (service.state === 'PURCHASE_READY' && action === 'START_PAYMENT') {
    service = await updateState(client, service, {
      state: 'PURCHASE_PROCESSING', startedAt,
      nextTransitionAt: nextAt(startedAt, config.serviceStepMs),
    });
  } else if (service.state === 'CONTINUE_PROMPT' && action === 'CONTINUE') {
    service = await updateState(client, service, { state: 'SERVICE_SELECT', serviceType: null, startedAt });
  } else if (service.state === 'CONTINUE_PROMPT' && action === 'FINISH') {
    service = await updateState(client, service, { state: 'RELEASING', startedAt });
    await endLinks(client, [link]);
  } else {
    throw new ApiError(409, 'SERVICE_ACTION_NOT_ALLOWED', '현재 화면에서는 해당 동작을 실행할 수 없어요.');
  }
  return service;
}
