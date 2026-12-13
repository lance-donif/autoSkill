// Durable host delivery receipts; an uncertain delivery is investigated before it is retried.
import { randomUUID } from 'node:crypto';
import * as database from '../database.mjs';

function view(row) {
  return {
    ...row,
    payload: JSON.parse(row.payload),
    receipt: JSON.parse(row.receipt),
  };
}

function getRow(conn, deliveryId) {
  const row = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(deliveryId);
  if (!row) throw new Error('宿主投递不存在');
  return view({ ...row });
}

export function pendingDeliveries(host = 'dsh', { offset = 0, limit = 50 } = {}) {
  if (offset < 0 || limit < 1) {
    throw new Error('分页起点不能为负数，每页数量需要大于零');
  }
  return database.withConnection((conn) => {
    const stamp = database.now();
    const expired = "state = 'dispatching' AND lease_until <= ?";
    if (conn.prepare(`SELECT 1 FROM host_outbox WHERE ${expired} LIMIT 1`).get(stamp)) {
      database.transaction(conn, () => {
        conn.prepare(
          "UPDATE host_outbox SET state = 'unknown', reason = '投递租约已过期，需要查询宿主收据', updated_at = ? "
          + `WHERE ${expired}`,
        ).run(stamp, stamp);
      });
    }
    conn.exec('BEGIN');
    try {
      const total = conn.prepare("SELECT COUNT(*) AS n FROM host_outbox WHERE host = ? AND state != 'delivered'").get(host).n;
      const rows = offset < total
        ? conn.prepare("SELECT h.* FROM (SELECT id FROM host_outbox WHERE host = ? AND state != 'delivered' ORDER BY created_at, id LIMIT ? OFFSET ?) k JOIN host_outbox h ON h.id = k.id ORDER BY h.created_at, h.id").all(host, limit, offset)
        : [];
      const items = rows.map((r) => view({ ...r }));
      conn.exec('COMMIT');
      const more = offset + items.length < total;
      return { items, total, has_more: more, next_offset: more ? offset + items.length : null };
    } catch (err) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw err;
    }
  });
}

export function claimDelivery(deliveryId, owner, { leaseSeconds = 120 } = {}) {
  if (!owner || leaseSeconds <= 0) {
    throw new Error('投递需要宿主标识和正数租约时长');
  }
  const stamp = database.now();
  const deadline = new Date(Date.now() + leaseSeconds * 1000).toISOString().replace(/Z$/, '+00:00');
  return database.withConnection((conn) => database.transaction(conn, () => {
    const row = getRow(conn, deliveryId);
    if (row.state === 'delivered') return row;
    if (row.state === 'dispatching' && row.lease_until <= stamp) {
      conn.prepare("UPDATE host_outbox SET state = 'unknown', updated_at = ?, reason = ? WHERE id = ?")
        .run(stamp, '投递租约已过期，需要查询宿主收据', deliveryId);
      return getRow(conn, deliveryId);
    }
    if (row.state !== 'pending') {
      return row.owner === owner ? row : { ...row, token: '' };
    }
    const token = randomUUID().replaceAll('-', '');
    conn.prepare(
      "UPDATE host_outbox SET state = 'dispatching', owner = ?, token = ?, lease_until = ?, "
      + 'attempts = attempts + 1, updated_at = ? WHERE id = ?',
    ).run(owner, token, deadline, stamp, deliveryId);
    return getRow(conn, deliveryId);
  }));
}

export function ackDelivery(deliveryId, token, receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || !Object.keys(receipt).length) {
    throw new Error('需要宿主的实际投递收据');
  }
  return database.withConnection((conn) => database.transaction(conn, () => {
    const row = getRow(conn, deliveryId);
    if (row.state === 'delivered') {
      if (JSON.stringify(row.receipt) !== JSON.stringify(receipt)) {
        throw new Error('投递已经确认，收据与已有记录不同');
      }
      return row;
    }
    if (!token || token !== row.token || (row.state !== 'dispatching' && row.state !== 'unknown')) {
      throw new Error('投递租约不匹配');
    }
    conn.prepare("UPDATE host_outbox SET state = 'delivered', receipt = ?, reason = '', lease_until = NULL, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(receipt), database.now(), deliveryId);
    conn.prepare("UPDATE schedule_occurrences SET status = 'host_delivered' WHERE id = ?").run(row.occurrence_id);
    return getRow(conn, deliveryId);
  }));
}

export function releaseDelivery(deliveryId, token, reason) {
  if (!String(reason || '').trim()) {
    throw new Error('需要记录调用宿主之前失败的原因');
  }
  return database.withConnection((conn) => database.transaction(conn, () => {
    const row = getRow(conn, deliveryId);
    if (!token || row.state !== 'dispatching' || row.token !== token) {
      throw new Error('只有当前投递者能释放尚未派发的任务');
    }
    conn.prepare("UPDATE host_outbox SET state = 'pending', owner = '', token = '', lease_until = NULL, reason = ?, updated_at = ? WHERE id = ?")
      .run(reason, database.now(), deliveryId);
    return getRow(conn, deliveryId);
  }));
}

export function resolveDelivery(deliveryId, { receipt = null, retry = false, reason = '' } = {}) {
  if (receipt && retry) {
    throw new Error('已有投递收据时不能同时重发');
  }
  return database.withConnection((conn) => database.transaction(conn, () => {
    const row = getRow(conn, deliveryId);
    if (row.state !== 'unknown') {
      throw new Error('只有结果未知的投递需要恢复调查');
    }
    if (!String(reason || '').trim() || (!receipt && !retry)) {
      throw new Error('需要恢复调查依据，以及已投递收据或明确重发决定');
    }
    const state = receipt ? 'delivered' : 'pending';
    conn.prepare(
      'UPDATE host_outbox SET state = ?, receipt = ?, reason = ?, owner = \'\', token = \'\', lease_until = NULL, updated_at = ? WHERE id = ?',
    ).run(state, JSON.stringify(receipt || {}), reason, database.now(), deliveryId);
    conn.prepare('UPDATE schedule_occurrences SET status = ? WHERE id = ?')
      .run(receipt ? 'host_delivered' : 'awaiting_host', row.occurrence_id);
    return getRow(conn, deliveryId);
  }));
}

export const pending_deliveries = pendingDeliveries;
export const claim_delivery = claimDelivery;
export const ack_delivery = ackDelivery;
export const release_delivery = releaseDelivery;
export const resolve_delivery = resolveDelivery;
