import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
const cat: Record<string, string> = {};
const call = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, payload, headers: { cookie: owner.cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  for (const r of (await getPool().query('SELECT id, name FROM financial_categories')).rows) cat[r.name] = r.id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Contas do mês', () => {
  it('lista do mês traz pago/aberto com data e conta do pagamento; estorno volta a "em aberto"', async () => {
    const accName = `Banco Ficticio ${randomUUID().slice(0, 4)}`;
    const acc = await call('POST', '/api/finance/accounts', { kind: 'banco', name: accName, openingBalance: '1000.00', openingDate: '2026-01-01' });
    expect(acc.statusCode, acc.body).toBe(201);
    const mk = async (description: string, due: string) => {
      const t = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), direction: 'pagar', description, categoryId: cat['Energia'] ?? cat['Aluguel'], competenceDate: '2026-03-01', totalAmount: '120.00', plan: { count: 1, firstDueDate: due } });
      expect(t.statusCode, t.body).toBe(201);
      return (await call('GET', `/api/finance/titles/${t.json().id}`)).json().installments[0].id as string;
    };
    const luz = await mk('Conta de luz março (teste)', '2026-03-10');
    await mk('Internet março (teste)', '2026-03-20');
    const s = await call('POST', `/api/finance/installments/${luz}/settle`, { accountId: acc.json().id, occurredAt: '2026-03-09T10:00:00-03:00', principal: '120.00', idempotencyKey: randomUUID() });
    expect(s.statusCode, s.body).toBe(201);

    const list = async () => (await call('GET', '/api/finance/installments?direction=pagar&status=todas&dueFrom=2026-03-01&dueTo=2026-03-31')).json().items as { id: string; description: string; open_amount: string; paid_at: string | null; paid_account: string | null }[];
    let items = await list();
    const l = items.find((x) => x.id === luz)!;
    expect(l.open_amount).toBe('0.00');
    expect(new Date(l.paid_at!).toISOString()).toBe('2026-03-09T13:00:00.000Z');
    expect(l.paid_account).toBe(accName);
    const net = items.find((x) => x.description === 'Internet março (teste)')!;
    expect(net.open_amount).toBe('120.00');
    expect(net.paid_at).toBeNull();

    // estorno do pagamento: volta a ficar em aberto e sem data de pagamento
    const rev = await call('POST', `/api/finance/transactions/${s.json().id}/reverse`, { reason: 'paguei na conta errada' });
    expect(rev.statusCode, rev.body).toBe(201);
    items = await list();
    const l2 = items.find((x) => x.id === luz)!;
    expect(l2.open_amount).toBe('120.00');
    expect(l2.paid_at).toBeNull();
  });
});
