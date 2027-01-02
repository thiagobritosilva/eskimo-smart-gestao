import { getPool, withTransaction } from '../../db/pool.js';
import type { PoolClient } from 'pg';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents } from '../../lib/money.js';
import { cancelTitleInDb, createTitleInDb } from '../finance/finance.service.js';
import { createMovement, type Actor } from './stock.service.js';
import { isValidCnpj, isValidCpf } from '../../lib/document.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { addressLine, fillClientBlanks, normRg, upsertPosClient, type ClientDetails } from '../pos/clients.js';

/**
 * Carrinhos de picolé para aluguel.
 * - Cada carrinho é um local de estoque (CARR-NN): carregar/devolver picolés é transferência de estoque comum.
 * - Aluguel: um único em aberto por carrinho; histórico imutável (só a devolução é registrada depois).
 * - Valor do aluguel é opcional; quando informado (e autorizado), vira CONTA A RECEBER na categoria
 *   "Aluguel de carrinhos" (Outras receitas no DRE) — nunca entra como venda de mercadoria.
 */

const need = (actor: Actor, perm: string) => {
  if (!actor.permissions.includes(perm)) throw Errors.forbidden();
};
const norm = (v: string | null | undefined) => (v == null || v.trim() === '' ? null : v.trim());

const SELECT = `SELECT l.id, l.code, l.name, c.number, c.ownership, c.physical_location, c.status, c.notes, c.registered_at
                FROM locations l JOIN carts c ON c.location_id = l.id`;

export const BILLING_LABEL: Record<string, string> = {
  diaria: 'diária', semanal: 'semanal', quinzenal: 'quinzenal', mensal: 'mensal', avulso: 'avulso',
};

export interface CartUpdate {
  ownership?: 'eskimo' | 'proprio';
  physicalLocation?: string | null;
  status?: 'operando' | 'manutencao' | 'inativo';
  notes?: string | null;
}

export async function listCarts() {
  const { rows } = await getPool().query(
    `SELECT l.id, l.code, l.name, c.number, c.ownership, c.physical_location, c.status, c.notes,
            coalesce((SELECT sum(b.quantity) FROM stock_balances b WHERE b.location_id = l.id), 0)::text AS stock_qty,
            (SELECT to_jsonb(r) - 'idempotency_key' FROM (
               SELECT r.id, r.number, r.renter_name, r.renter_document, r.renter_rg, r.renter_phone, r.started_on::text, r.expected_return::text,
                      r.amount::text, r.billing_period, r.title_id, r.notes, r.created_by, r.freight_amount::text, r.delivered, r.sale_id,
                      (SELECT document_model FROM sales WHERE id = r.sale_id) AS sale_model, (SELECT document_number FROM sales WHERE id = r.sale_id) AS sale_number,
                      (SELECT net_amount::text FROM sales WHERE id = r.sale_id) AS sale_total, (SELECT other_amount::text FROM sales WHERE id = r.sale_id) AS sale_other
               FROM cart_rentals r WHERE r.cart_id = l.id AND r.returned_on IS NULL AND r.cancelled_at IS NULL
                 AND r.started_on <= (now() AT TIME ZONE 'America/Sao_Paulo')::date
               ORDER BY r.started_on LIMIT 1) r) AS open_rental,
            coalesce((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'renter_name', r.renter_name, 'renter_phone', r.renter_phone,
                                                         'started_on', r.started_on::text, 'expected_return', r.expected_return::text,
                                                         'amount', r.amount::text, 'created_by', r.created_by, 'number', r.number,
                                                         'billing_period', r.billing_period, 'title_id', r.title_id, 'notes', r.notes,
                                                         'freight_amount', r.freight_amount::text, 'delivered', r.delivered, 'sale_id', r.sale_id,
                                                         'sale_model', (SELECT document_model FROM sales WHERE id = r.sale_id),
                                                         'sale_number', (SELECT document_number FROM sales WHERE id = r.sale_id),
                                                         'sale_total', (SELECT net_amount::text FROM sales WHERE id = r.sale_id),
                                                         'sale_other', (SELECT other_amount::text FROM sales WHERE id = r.sale_id)) ORDER BY r.started_on)
                      FROM cart_rentals r WHERE r.cart_id = l.id AND r.returned_on IS NULL AND r.cancelled_at IS NULL
                        AND r.started_on > (now() AT TIME ZONE 'America/Sao_Paulo')::date), '[]') AS upcoming,
            (SELECT count(*)::int FROM cart_rentals r WHERE r.cart_id = l.id) AS rentals_count
     FROM locations l JOIN carts c ON c.location_id = l.id
     ORDER BY l.sort_order`,
  );
  return rows;
}

/** Carrinhos para o formulário de aluguel (todos os perfis): situação e aluguel em aberto — sem estoque nem valores. */
export async function rentableCarts() {
  const { rows } = await getPool().query(
    `SELECT l.id, l.code, l.name, c.status, c.physical_location,
            (SELECT jsonb_agg(jsonb_build_object('id', r.id, 'renter_name', r.renter_name, 'renter_phone', r.renter_phone, 'started_on', r.started_on::text, 'expected_return', r.expected_return::text) ORDER BY r.started_on)
             FROM cart_rentals r WHERE r.cart_id = l.id AND r.returned_on IS NULL AND r.cancelled_at IS NULL) AS rentals
     FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status <> 'inativo' ORDER BY l.sort_order`,
  );
  return rows;
}

/** Aluguéis no período, para a agenda: retirada, devolução prevista (ou atrasada) e devolução feita. */
export async function rentalsForCalendar(from: string, to: string) {
  const { rows } = await getPool().query(
    `SELECT r.id, l.code AS cart_code, r.renter_name, r.renter_phone, r.started_on::text, r.expected_return::text, r.returned_on::text,
            r.amount::text, r.created_by, r.notes, (SELECT v.document_number FROM sales v WHERE v.id = r.sale_id) AS sale_number
     FROM cart_rentals r JOIN locations l ON l.id = r.cart_id
     WHERE r.cancelled_at IS NULL AND r.started_on <= $2::date
       AND (r.started_on >= $1::date OR coalesce(r.returned_on, r.expected_return, $2::date) >= $1::date OR r.returned_on IS NULL)
     ORDER BY r.started_on`, [from, to],
  );
  return rows as { id: string; cart_code: string; renter_name: string; renter_phone: string | null; started_on: string; expected_return: string | null; returned_on: string | null; amount: string | null; created_by: string; notes: string | null; sale_number: string | null }[];
}

export async function listRentals(cartId: string) {
  const { rows } = await getPool().query(
    `SELECT r.id, r.number, r.renter_name, r.renter_document, r.renter_phone, r.started_on::text, r.expected_return::text,
            r.returned_on::text, r.amount::text, r.billing_period, r.notes, r.return_notes, r.title_id, t.number AS title_number,
            t.status AS title_status, r.created_by, u1.name AS created_by_name, u2.name AS returned_by_name, r.created_at,
            r.cancelled_at, r.cancel_reason, r.sale_id, (SELECT document_number FROM sales WHERE id = r.sale_id) AS sale_number,
            (SELECT json_agg(json_build_object('returned_on', x.returned_on::text, 'reason', x.reason, 'at', x.undone_at, 'by', uu.name) ORDER BY x.undone_at)
               FROM cart_rental_return_undos x LEFT JOIN users uu ON uu.id = x.undone_by WHERE x.rental_id = r.id) AS return_undos
     FROM cart_rentals r
     LEFT JOIN financial_titles t ON t.id = r.title_id
     LEFT JOIN users u1 ON u1.id = r.created_by
     LEFT JOIN users u2 ON u2.id = r.returned_by
     WHERE r.cart_id = $1 ORDER BY r.started_on DESC, r.number DESC`,
    [cartId],
  );
  return rows;
}

export async function updateCart(actor: Actor, id: string, input: CartUpdate) {
  need(actor, 'freezers.manage');
  return withTransaction(async (db) => {
    const before = (await db.query(`${SELECT} WHERE l.id = $1 FOR UPDATE OF c`, [id])).rows[0];
    if (!before) throw Errors.notFound('Carrinho não encontrado.');
    if (input.status && input.status !== 'operando') {
      const open = await db.query('SELECT 1 FROM cart_rentals WHERE cart_id = $1 AND returned_on IS NULL', [id]);
      if (open.rowCount) throw Errors.businessRule('O carrinho está alugado. Registre a devolução antes de mudar a situação.');
    }
    if (input.status === 'inativo') {
      const { rows } = await db.query<{ q: string }>('SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE location_id = $1', [id]);
      if (Number(rows[0]!.q) > 0) throw Errors.businessRule('O carrinho ainda contém produtos. Transfira o estoque antes de inativá-lo.');
    }
    const map: Record<keyof CartUpdate, string> = { ownership: 'ownership', physicalLocation: 'physical_location', status: 'status', notes: 'notes' };
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [k, v] of Object.entries(input) as [keyof CartUpdate, unknown][]) {
      if (v === undefined) continue;
      values.push(typeof v === 'string' ? norm(v) : v);
      sets.push(`${map[k]} = $${values.length}`);
    }
    if (sets.length) await db.query(`UPDATE carts SET ${sets.join(', ')} WHERE location_id = $1`, values);
    const after = (await db.query(`${SELECT} WHERE l.id = $1`, [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'cart.updated', entity: 'cart', entityId: id, before, after });
    return after;
  });
}

export async function createCart(actor: Actor, input: CartUpdate) {
  need(actor, 'freezers.manage');
  return withTransaction(async (db) => {
    await db.query('LOCK TABLE carts IN SHARE ROW EXCLUSIVE MODE');
    const number = (await db.query<{ next: number }>('SELECT coalesce(max(number), 0) + 1 AS next FROM carts')).rows[0]!.next;
    const nn = String(number).padStart(2, '0');
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO locations (code, kind, name, sort_order) VALUES ($1, 'carrinho', $2, $3) RETURNING id`,
      [`CARR-${nn}`, `Carrinho ${nn}`, 300 + number],
    );
    const id = rows[0]!.id;
    await db.query(
      `INSERT INTO carts (location_id, number, ownership, physical_location, notes) VALUES ($1, $2, $3, $4, $5)`,
      [id, number, input.ownership ?? 'eskimo', norm(input.physicalLocation), norm(input.notes)],
    );
    const after = (await db.query(`${SELECT} WHERE l.id = $1`, [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'cart.created', entity: 'cart', entityId: id, after });
    return after;
  });
}

export interface RentalInput {
  renterName: string;
  renterDocument?: string | null;
  renterPhone?: string | null;
  /** pessoa física: RG no lugar do (ou junto com o) CPF — vale para o aluguel e o termo, não para a NF-e */
  renterRg?: string | null;
  /** cliente escolhido na busca (cadastro de Clientes) */
  clientId?: string | null;
  /** demais campos do cadastro do locatário — viram/complementam o cadastro em Clientes */
  renterLegalName?: string | null;
  /** PJ: nome fantasia (vira o nome do cliente no cadastro; a razão social fica em legal_name) */
  renterTradeName?: string | null;
  renterIeIndicator?: string | null;
  renterIe?: string | null;
  /** a loja entrega e busca o carrinho; frete cobrado junto com o aluguel (fora da nota) */
  delivered?: boolean | null;
  freight?: string | null;
  renterEmail?: string | null;
  renterCep?: string | null;
  renterStreet?: string | null;
  renterNumber?: string | null;
  renterComplement?: string | null;
  renterDistrict?: string | null;
  renterCity?: string | null;
  renterUf?: string | null;
  startedOn: string;
  expectedReturn?: string | null;
  amount?: string | null;
  billingPeriod?: 'diaria' | 'semanal' | 'quinzenal' | 'mensal' | 'avulso' | null;
  /** Lança o valor como conta a receber (exige permissão do financeiro). */
  createReceivable?: boolean;
  /** conta a receber em partes (ex.: 50% na reserva e 50% na retirada; boleto em 2x) — soma = aluguel + frete */
  installments?: { dueDate: string; amount: string }[] | null;
  paymentMethodCode?: string | null;
  notes?: string | null;
  idempotencyKey: string;
}

/** Validação do CPF/CNPJ do locatário (vazio = sem documento). Devolve só os dígitos. */
function renterDoc(raw: string | null | undefined): string {
  const doc = (raw ?? '').replace(/\D/g, '');
  if (raw?.trim()) {
    if (doc.length !== 11 && doc.length !== 14) throw Errors.badRequest(`CPF tem 11 dígitos e CNPJ tem 14 — foram digitados ${doc.length}.`);
    if (doc.length === 11 ? !isValidCpf(doc) : !isValidCnpj(doc)) throw Errors.badRequest(`${doc.length === 11 ? 'CPF' : 'CNPJ'} inválido (dígitos verificadores não conferem). Confira o número.`);
  }
  return doc;
}
function renterDetails(input: RenterClientInput): ClientDetails {
  return {
    legalName: input.renterLegalName, email: input.renterEmail, cep: input.renterCep, street: input.renterStreet, streetNumber: input.renterNumber,
    complement: input.renterComplement, district: input.renterDistrict, city: input.renterCity, uf: input.renterUf,
    ieIndicator: input.renterIeIndicator, ie: input.renterIe,
  };
}
type RenterClientInput = Pick<RentalInput, 'renterName' | 'renterDocument' | 'renterPhone' | 'clientId' | 'renterLegalName' | 'renterTradeName' | 'renterEmail'
  | 'renterCep' | 'renterStreet' | 'renterNumber' | 'renterComplement' | 'renterDistrict' | 'renterCity' | 'renterUf' | 'renterIeIndicator' | 'renterIe'>;

/** Liga o locatário ao cadastro de Clientes: escolhido na busca → vínculo (completa só campos vazios); novo com CPF/CNPJ → cadastra. */
async function linkRenterClient(db: PoolClient, actor: Actor, input: RenterClientInput, doc: string, details: ClientDetails, origin: string): Promise<string | null> {
  let clientId: string | null = null;
    if (input.clientId) {
      const c = (await db.query<{ id: string; document: string | null }>('SELECT id, document FROM ext_clients WHERE id = $1 AND is_active', [input.clientId])).rows[0];
      if (!c) throw Errors.businessRule('Cliente não encontrado ou inativo no cadastro.');
      if (doc && c.document && c.document !== doc) throw Errors.businessRule('O CPF/CNPJ informado é diferente do cadastro do cliente escolhido. Confira ou busque o cliente de novo.');
      clientId = c.id;
      await fillClientBlanks(db, actor, c.id, norm(input.renterPhone), details, origin);
      if (doc && !c.document && !(await db.query('SELECT 1 FROM ext_clients WHERE document = $1', [doc])).rowCount) {
        await db.query(`UPDATE ext_clients SET document = $2, person_type = $3, ie_indicator = coalesce(ie_indicator, $4) WHERE id = $1`,
          [c.id, doc, doc.length === 14 ? 'PJ' : 'PF', doc.length === 14 ? null : '9']);
        await writeAudit(db, actor.audit, { action: 'wholesale.client_updated', entity: 'ext_client', entityId: c.id, after: { document: doc }, metadata: { origem: origin } });
      }
    } else if (doc) {
      clientId = await upsertPosClient(db, actor, norm(input.renterTradeName) ?? input.renterName, doc, input.renterPhone, null, origin, details);
    }

  return clientId;
}

/**
 * Cadastro do locatário em Clientes antes de lançar o pedido em Vendas a clientes (NF-e): exige CPF/CNPJ válido.
 * Mesma regra do aluguel: cliente escolhido é vinculado e só tem campos vazios completados; novo é cadastrado.
 */
export async function registerRenterClient(actor: Actor, input: RenterClientInput & { cartCode?: string | null }) {
  need(actor, 'carts.rent');
  const doc = renterDoc(input.renterDocument);
  if (!doc) throw Errors.badRequest('Para lançar o pedido com NF-e, informe o CPF ou o CNPJ do locatário.');
  return withTransaction(async (db) => {
    const clientId = await linkRenterClient(db, actor, input, doc, renterDetails(input), `pedido com aluguel${input.cartCode ? ` do ${input.cartCode}` : ''} (tela Carrinhos)`);
    if (!clientId) throw Errors.businessRule('Não foi possível cadastrar o cliente: confira o nome e o CPF/CNPJ.');
    return { clientId };
  });
}

export async function startRental(actor: Actor, cartId: string, input: RentalInput) {
  need(actor, 'carts.rent');
  if (input.createReceivable) {
    need(actor, 'finance.manage');
    if (input.amount == null || input.amount === '') throw Errors.badRequest('Informe o valor do aluguel (0 = cortesia) para lançar a conta a receber.');
  }
  // aluguel por dia: sem data de devolução, vale só o dia da retirada
  input = { ...input, expectedReturn: input.expectedReturn || input.startedOn };
  if (input.expectedReturn! < input.startedOn) {
    throw Errors.badRequest('A devolução prevista não pode ser anterior à retirada.');
  }
  return withTransaction(async (db) => {
    const dup = await db.query<{ id: string }>('SELECT id FROM cart_rentals WHERE idempotency_key = $1', [input.idempotencyKey]);
    if (dup.rowCount) return { id: dup.rows[0]!.id, duplicate: true };
    return startRentalInDb(db, actor, cartId, input);
  });
}

async function startRentalInDb(db: PoolClient, actor: Actor, cartId: string, input: RentalInput, extra?: { address?: string | null; replacesId?: string }) {
  {
    const doc = renterDoc(input.renterDocument);
    const rg = doc.length === 14 ? null : normRg(input.renterRg);
    const details = renterDetails(input);
    const address = extra && 'address' in extra ? extra.address ?? null : addressLine(details);
    const cart = (await db.query<{ code: string; status: string }>(`${SELECT} WHERE l.id = $1 FOR UPDATE OF c`, [cartId])).rows[0];
    if (!cart) throw Errors.notFound('Carrinho não encontrado.');
    if (cart.status !== 'operando') throw Errors.businessRule('Carrinho em manutenção ou inativo não pode ser alugado.');
    const clash = (await db.query<{ renter_name: string; started_on: string; until: string | null }>(
      `SELECT renter_name, started_on::text, coalesce(returned_on, expected_return)::text AS until FROM cart_rentals
       WHERE cart_id = $1 AND cancelled_at IS NULL
         AND daterange(started_on, coalesce(returned_on, expected_return, 'infinity'::date), '[]') && daterange($2::date, $3::date, '[]')
       ORDER BY started_on LIMIT 1`, [cartId, input.startedOn, input.expectedReturn],
    )).rows[0];
    if (clash) {
      const br = (d: string) => d.split('-').reverse().join('/');
      const period = clash.until === clash.started_on ? `em ${br(clash.started_on)}` : `de ${br(clash.started_on)}${clash.until ? ` a ${br(clash.until)}` : ' (sem data de devolução)'}`;
      throw Errors.businessRule(`${cart.code} já está reservado para ${clash.renter_name} ${period}. Escolha outro carrinho ou outras datas.`);
    }

    // locatário no cadastro de Clientes: escolhido na busca → vínculo (completa só campos vazios); novo com CPF/CNPJ → cadastra
    const origin = `aluguel do ${cart.code} em ${input.startedOn.split('-').reverse().join('/')}`;
    const clientId = await linkRenterClient(db, actor, input, doc, details, origin);
    if (clientId && rg) await db.query('UPDATE ext_clients SET rg = $2 WHERE id = $1 AND rg IS NULL', [clientId, rg]);

    const amount = input.amount != null && input.amount !== '' ? fromCents(toCents(input.amount)) : null;
    const freight = input.delivered && input.freight ? fromCents(toCents(input.freight, 'frete')) : null;
    let titleId: string | null = null;
    // cortesia (aluguel 0 e sem frete): não há o que receber — fica só a reserva
    if (input.createReceivable && toCents(amount ?? '0') + toCents(freight ?? '0') > 0) {
      const cat = (await db.query<{ id: string }>(
        `SELECT id FROM financial_categories WHERE kind = 'receita' AND lower(name) = 'aluguel de carrinhos'`,
      )).rows[0];
      if (!cat) throw Errors.businessRule('Categoria "Aluguel de carrinhos" não encontrada no financeiro.');
      const period = input.billingPeriod ? ` (${BILLING_LABEL[input.billingPeriod]})` : '';
      const t = await createTitleInDb(db, actor, {
        direction: 'receber',
        description: `Aluguel ${cart.code}${freight ? ' + frete' : ''} — ${input.renterName.trim()}${period}`.slice(0, 200),
        categoryId: cat.id,
        counterparty: input.renterName.trim().slice(0, 120),
        document: norm(input.renterDocument),
        competenceDate: input.startedOn,
        issueDate: input.startedOn,
        totalAmount: fromCents(toCents(amount ?? '0') + toCents(freight ?? '0')),
        ...(input.installments?.length ? { installments: input.installments } : { plan: { count: 1, firstDueDate: input.expectedReturn ?? input.startedOn } }),
        paymentMethodCode: input.paymentMethodCode ?? null,
        idempotencyKey: `aluguel-carrinho:${input.idempotencyKey}`,
        sourceType: 'aluguel_carrinho',
        sourceId: cartId,
        notes: input.notes ?? null,
      });
      titleId = t.id;
    }
    const { rows } = await db.query<{ id: string; number: string }>(
      `INSERT INTO cart_rentals (cart_id, renter_name, renter_document, renter_phone, started_on, expected_return, amount,
                                 billing_period, title_id, notes, idempotency_key, created_by, renter_address, client_id,
                                 freight_amount, delivered, replaces_id, renter_rg)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id, number::text`,
      [cartId, input.renterName.trim(), doc || null, norm(input.renterPhone), input.startedOn,
        input.expectedReturn || null, amount, input.billingPeriod ?? null, titleId, norm(input.notes), input.idempotencyKey, actor.userId,
        address ? address.slice(0, 300) : null, clientId, freight ?? '0', !!input.delivered, extra?.replacesId ?? null, rg],
    );
    await writeAudit(db, actor.audit, {
      action: 'cart.rented', entity: 'cart', entityId: cartId,
      after: { rentalId: rows[0]!.id, ...input, amount, freight, titleId },
    });
    return { id: rows[0]!.id, number: rows[0]!.number, titleId, clientId, duplicate: false };
  }
}

export async function returnRental(actor: Actor, rentalId: string, input: { returnedOn: string; returnNotes?: string | null }) {
  need(actor, 'carts.rent');
  return withTransaction(async (db) => {
    const r = (await db.query<{ cart_id: string; started_on: string; returned_on: string | null; cancelled_at: string | null }>(
      'SELECT cart_id, started_on::text, returned_on::text, cancelled_at FROM cart_rentals WHERE id = $1 FOR UPDATE', [rentalId],
    )).rows[0];
    if (!r) throw Errors.notFound('Aluguel não encontrado.');
    if (r.cancelled_at) throw Errors.businessRule('Esta reserva foi cancelada.');
    if (r.returned_on) throw Errors.businessRule('A devolução deste aluguel já foi registrada.');
    if (input.returnedOn < r.started_on) throw Errors.badRequest('A devolução não pode ser anterior à retirada.');
    await db.query(
      `UPDATE cart_rentals SET returned_on = $2, return_notes = $3, returned_by = $4, returned_at = now() WHERE id = $1`,
      [rentalId, input.returnedOn, norm(input.returnNotes), actor.userId],
    );
    const stock = (await db.query<{ q: string }>(
      'SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE location_id = $1', [r.cart_id],
    )).rows[0]!.q;
    await writeAudit(db, actor.audit, { action: 'cart.returned', entity: 'cart', entityId: r.cart_id, after: { rentalId, ...input } });
    return { id: rentalId, cartId: r.cart_id, stockRemaining: stock };
  });
}

/**
 * Cancela uma reserva (com motivo). Com conta a receber lançada: só o financeiro, e a conta é cancelada junto.
 * Aluguel já DEVOLVIDO: só o Proprietário — a devolução é desfeita (e guardada) e o aluguel é cancelado, na mesma transação.
 */
export async function cancelRental(actor: Actor, rentalId: string, reason: string) {
  need(actor, 'carts.rent');
  return withTransaction(async (db) => {
    const r = (await db.query<{ returned_on: string | null; cancelled_at: string | null }>(
      'SELECT returned_on::text, cancelled_at FROM cart_rentals WHERE id = $1 FOR UPDATE', [rentalId],
    )).rows[0];
    if (r?.returned_on && !r.cancelled_at) {
      requireOwnerActor(actor, 'Aluguel já devolvido: somente o Proprietário pode cancelar.');
      // guarda a devolução; o cancelamento limpa a devolução no mesmo comando (cancelado não ocupa o carrinho)
      await undoReturnInDb(db, actor, rentalId, `Cancelamento do aluguel devolvido: ${reason}`, { recordOnly: true });
      return cancelRentalInDb(db, actor, rentalId, reason, 'cart.rental_cancelled', true);
    }
    return cancelRentalInDb(db, actor, rentalId, reason, 'cart.rental_cancelled');
  });
}

/**
 * Desfazer devolução registrada por engano (só o Proprietário). O aluguel volta a "em aberto" (carrinho alugado até a
 * devolução prevista); a devolução desfeita fica guardada em cart_rental_return_undos, com motivo e auditoria.
 */
export async function undoReturn(actor: Actor, rentalId: string, reason: string) {
  need(actor, 'carts.rent');
  requireOwnerActor(actor, 'Somente o Proprietário pode desfazer a devolução de um carrinho.');
  return withTransaction(async (db) => undoReturnInDb(db, actor, rentalId, reason, {}));
}

async function undoReturnInDb(db: PoolClient, actor: Actor, rentalId: string, reason: string, opts: { recordOnly?: boolean }) {
  reason = reason.trim();
  if (reason.length < 5) throw Errors.badRequest('Informe o motivo (mínimo 5 caracteres).');
  const r = (await db.query<{ cart_id: string; number: string; started_on: string; expected_return: string | null; returned_on: string | null; return_notes: string | null; returned_by: string | null; returned_at: string | null; cancelled_at: string | null }>(
    `SELECT cart_id, number::text, started_on::text, expected_return::text, returned_on::text, return_notes, returned_by, returned_at, cancelled_at
     FROM cart_rentals WHERE id = $1 FOR UPDATE`, [rentalId],
  )).rows[0];
  if (!r) throw Errors.notFound('Aluguel não encontrado.');
  if (r.cancelled_at) throw Errors.conflict('Esta reserva foi cancelada.');
  if (!r.returned_on) throw Errors.businessRule('Este aluguel não tem devolução registrada.');
  if (!opts.recordOnly) {
    // sem devolução, o carrinho fica ocupado até a devolução prevista (ou em aberto): não pode colidir com outro aluguel
    const other = (await db.query<{ number: string; renter_name: string; started_on: string }>(
      `SELECT number::text, renter_name, started_on::text FROM cart_rentals
       WHERE cart_id = $1 AND id <> $2 AND cancelled_at IS NULL
         AND daterange(started_on, coalesce(returned_on, expected_return, 'infinity'::date), '[]')
             && daterange($3::date, coalesce(greatest($4::date, $5::date), 'infinity'::date), '[]')
       ORDER BY started_on LIMIT 1`, [r.cart_id, rentalId, r.started_on, r.expected_return, r.returned_on],
    )).rows[0];
    if (other) throw Errors.businessRule(`O carrinho já foi alugado de novo (locação nº ${other.number}, ${other.renter_name}, a partir de ${other.started_on.split('-').reverse().join('/')}). Cancele ou altere aquela locação antes de desfazer esta devolução.`);
  }
  await db.query(
    `INSERT INTO cart_rental_return_undos (rental_id, returned_on, return_notes, returned_by, returned_at, reason, undone_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [rentalId, r.returned_on, r.return_notes, r.returned_by, r.returned_at, reason, actor.userId],
  );
  if (!opts.recordOnly) await db.query('UPDATE cart_rentals SET returned_on = NULL, return_notes = NULL, returned_by = NULL, returned_at = NULL WHERE id = $1', [rentalId]);
  await writeAudit(db, actor.audit, { action: 'cart.return_undone', entity: 'cart', entityId: r.cart_id,
    before: { rentalId, returnedOn: r.returned_on, returnNotes: r.return_notes }, metadata: { rentalId, number: r.number, reason } });
  return { id: rentalId, undone: true };
}

async function cancelRentalInDb(db: PoolClient, actor: Actor, rentalId: string, reason: string, action: string, returnUndone = false) {
  {
    const r = (await db.query<{ cart_id: string; returned_on: string | null; cancelled_at: string | null; title_id: string | null; renter_name: string }>(
      'SELECT cart_id, returned_on::text, cancelled_at, title_id, renter_name FROM cart_rentals WHERE id = $1 FOR UPDATE', [rentalId],
    )).rows[0];
    if (!r) throw Errors.notFound('Aluguel não encontrado.');
    if (r.cancelled_at) throw Errors.conflict('Reserva já cancelada.');
    if (r.returned_on && !returnUndone) throw Errors.businessRule('Aluguel já devolvido não pode ser cancelado nem alterado (o Proprietário pode cancelar ou desfazer a devolução).');
    const sale = (await db.query<{ n: string | null }>('SELECT (SELECT document_number FROM sales WHERE id = r.sale_id) AS n FROM cart_rentals r WHERE r.id = $1', [rentalId])).rows[0]?.n;
    if (sale) throw Errors.businessRule(`Este aluguel faz parte da venda a cliente nº ${sale}: altere ou cancele pela venda (Vendas a clientes ou caixa).`);
    if (r.title_id) {
      need(actor, 'finance.manage');
      const t = (await db.query<{ status: string }>('SELECT status FROM financial_titles WHERE id = $1', [r.title_id])).rows[0];
      if (t && t.status !== 'cancelado') await cancelTitleInDb(db as never, actor, r.title_id, `${action === 'cart.rental_cancelled' ? 'Reserva de carrinho cancelada' : 'Aluguel de carrinho alterado'}: ${reason}`);
    }
    await db.query(
      `UPDATE cart_rentals SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3${returnUndone ? ', returned_on = NULL, return_notes = NULL, returned_by = NULL, returned_at = NULL' : ''} WHERE id = $1`,
      [rentalId, actor.userId, reason.trim()],
    );
    await writeAudit(db, actor.audit, { action, entity: 'cart', entityId: r.cart_id, metadata: { rentalId, renter: r.renter_name, reason } });
    return { cancelled: true };
  }
}

export interface RentalChange {
  cartId: string; startedOn: string; expectedReturn?: string | null; amount?: string | null;
  billingPeriod?: RentalInput['billingPeriod']; delivered?: boolean | null; freight?: string | null;
  renterPhone?: string | null; notes?: string | null; createReceivable?: boolean; reason: string; idempotencyKey: string;
  installments?: RentalInput['installments']; paymentMethodCode?: string | null;
}

/**
 * Alterar aluguel (o cliente mudou datas, carrinho, valor, frete…). O aluguel é imutável: a reserva atual é cancelada com
 * o motivo "Alterado: …" e uma nova é lançada com os novos dados e o mesmo locatário, ligada à original (replaces_id).
 * Com conta a receber: a antiga é cancelada e outra é lançada (exige o financeiro; recebimento já registrado bloqueia).
 * Aluguel lançado junto com uma venda (caixa ou Vendas a clientes) é alterado pela venda.
 */
export async function replaceRental(actor: Actor, rentalId: string, input: RentalChange) {
  need(actor, 'carts.rent');
  const reason = input.reason.trim();
  if (reason.length < 5) throw Errors.badRequest('Informe o motivo da alteração (mínimo 5 caracteres).');
  if (input.createReceivable) {
    need(actor, 'finance.manage');
    if (input.amount == null || input.amount === '') throw Errors.badRequest('Informe o valor do aluguel (0 = cortesia) para lançar a conta a receber.');
  }
  if ((input.expectedReturn || input.startedOn) < input.startedOn) throw Errors.badRequest('A devolução prevista não pode ser anterior à retirada.');
  input = { ...input, expectedReturn: input.expectedReturn || input.startedOn };
  return withTransaction(async (db) => {
    const dup = (await db.query<{ id: string; number: string }>('SELECT id, number::text FROM cart_rentals WHERE idempotency_key = $1', [input.idempotencyKey])).rows[0];
    if (dup) return { id: dup.id, number: dup.number, duplicate: true };
    const old = (await db.query<{ renter_name: string; renter_document: string | null; renter_rg: string | null; renter_phone: string | null; renter_address: string | null; client_id: string | null; number: string; notes: string | null }>(
      'SELECT renter_name, renter_document, renter_rg, renter_phone, renter_address, client_id, number::text, notes FROM cart_rentals WHERE id = $1', [rentalId],
    )).rows[0];
    if (!old) throw Errors.notFound('Aluguel não encontrado.');
    await cancelRentalInDb(db, actor, rentalId, `Alterado: ${reason}`, 'cart.rental_replaced');
    const r = await startRentalInDb(db, actor, input.cartId, {
      renterName: old.renter_name, renterDocument: old.renter_document, renterRg: old.renter_rg, renterPhone: input.renterPhone ?? old.renter_phone, clientId: old.client_id,
      startedOn: input.startedOn, expectedReturn: input.expectedReturn, amount: input.amount, billingPeriod: input.billingPeriod,
      delivered: input.delivered, freight: input.freight, createReceivable: input.createReceivable, notes: input.notes ?? old.notes,
      installments: input.installments, paymentMethodCode: input.paymentMethodCode,
      idempotencyKey: input.idempotencyKey,
    }, { address: old.renter_address, replacesId: rentalId });
    await writeAudit(db, actor.audit, { action: 'cart.rental_replaced', entity: 'cart', entityId: input.cartId, metadata: { replaces: rentalId, oldNumber: old.number, newRental: r.id, reason } });
    return { ...r, replaces: rentalId };
  });
}

/** Disponibilidade por dia no período: total de carrinhos operando e quantos estão reservados em cada dia. */
export async function availabilityByDay(from: string, to: string) {
  const { rows } = await getPool().query<{ day: string; total: number; rented: number }>(
    `SELECT d::date::text AS day,
            (SELECT count(*)::int FROM carts c WHERE c.status = 'operando') AS total,
            (SELECT count(DISTINCT r.cart_id)::int FROM cart_rentals r JOIN carts c ON c.location_id = r.cart_id
             WHERE c.status = 'operando' AND r.cancelled_at IS NULL
               AND d::date BETWEEN r.started_on AND coalesce(r.returned_on, r.expected_return, 'infinity'::date)) AS rented
     FROM generate_series($1::date, $2::date, interval '1 day') d ORDER BY 1`, [from, to],
  );
  return rows.map((r) => ({ ...r, free: r.total - r.rented }));
}

/** Carrinhos livres em TODOS os dias do período pedido (para o formulário de aluguel). */
export async function availableCarts(from: string, to: string) {
  const { rows } = await getPool().query(
    `SELECT l.id, l.code, l.name, c.status, c.physical_location,
            (SELECT jsonb_build_object('renter_name', r.renter_name, 'started_on', r.started_on::text, 'until', coalesce(r.returned_on, r.expected_return)::text)
             FROM cart_rentals r WHERE r.cart_id = l.id AND r.cancelled_at IS NULL
               AND daterange(r.started_on, coalesce(r.returned_on, r.expected_return, 'infinity'::date), '[]') && daterange($1::date, $2::date, '[]')
             ORDER BY r.started_on LIMIT 1) AS conflict
     FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status = 'operando' ORDER BY l.sort_order`, [from, to],
  );
  return rows;
}

/** Valor do aluguel é informação financeira: só quem tem financeiro vê (ou quem lançou aquele aluguel). */
export function maskRentalValues<T>(rows: T, actor: { userId: string; permissions: string[] }): T {
  if (actor.permissions.includes('finance.view')) return rows;
  const strip = (r: Record<string, unknown> | null) => {
    if (!r || r.created_by === actor.userId) return r;
    const { amount: _a, title_id: _t, title_number: _n, title_status: _s, sale_total: _st, sale_other: _so, ...rest } = r;
    return rest;
  };
  return (rows as unknown as Record<string, unknown>[]).map((r) => ('open_rental' in r
    ? { ...r, open_rental: strip(r.open_rental as Record<string, unknown> | null), ...(Array.isArray(r.upcoming) ? { upcoming: (r.upcoming as Record<string, unknown>[]).map(strip) } : {}) }
    : strip(r))) as unknown as T;
}

/**
 * Carrinho não guarda estoque. O que ficou nele (carregamentos antigos) volta todo ao estoque central numa
 * transferência auditada (histórico preservado; idempotente pela chave da tela).
 */
export async function returnCartStock(actor: Actor, cartId: string, idempotencyKey: string) {
  need(actor, 'stock.move');
  return withTransaction(async (db) => {
    const cart = (await db.query<{ code: string }>(`SELECT l.code FROM locations l JOIN carts c ON c.location_id = l.id WHERE l.id = $1`, [cartId])).rows[0];
    if (!cart) throw Errors.notFound('Carrinho não encontrado.');
    const central = (await db.query<{ id: string }>(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0];
    if (!central) throw Errors.businessRule('Estoque central não encontrado.');
    const bal = (await db.query<{ product_id: string; lot_id: string | null; quantity: string }>(
      `SELECT product_id, lot_id, quantity::text FROM stock_balances WHERE location_id = $1 AND quantity > 0 ORDER BY product_id`, [cartId],
    )).rows;
    const dup = (await db.query<{ id: string }>('SELECT id FROM stock_movements WHERE idempotency_key = $1', [`carrinho-zerar:${idempotencyKey}`])).rows[0];
    if (dup) return { movementId: dup.id, items: 0, duplicate: true };
    if (!bal.length) throw Errors.businessRule(`${cart.code} já está sem estoque.`);
    const mv = await createMovement(db, actor, {
      type: 'transferencia', idempotencyKey: `carrinho-zerar:${idempotencyKey}`,
      reason: `Carrinho não guarda estoque: devolução do que estava no ${cart.code} ao estoque central`,
      lines: bal.map((b) => ({ productId: b.product_id, lotId: b.lot_id, quantity: b.quantity, fromLocationId: cartId, toLocationId: central.id })),
    }, { skipPermission: true });
    await writeAudit(db, actor.audit, { action: 'cart.stock_returned', entity: 'cart', entityId: cartId,
      metadata: { movement: mv.number ?? mv.id, items: bal.length, quantity: bal.reduce((t, b) => t + Number(b.quantity), 0) } });
    return { movementId: mv.id, items: bal.length, duplicate: false };
  });
}
