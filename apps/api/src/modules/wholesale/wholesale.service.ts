import { LOCATIONS_WITH_STOCK_SQL } from '../stock/freezer-first.js';
import { getPool, withTransaction } from '../../db/pool.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { isValidCnpj, isValidCpf } from '../../lib/document.js';
import { fromCents, toCents, todaySP } from '../../lib/money.js';
import { cancelTitleInDb, createTitleInDb, reverseTransactionInDb, settleInDb } from '../finance/finance.service.js';
import { cancelNfeInDb, emitNfeForSale } from '../fiscal/nfe.service.js';
import { documentForSale } from '../fiscal/nfce.service.js';
import { allocateSale } from '../pdv/pdv.service.js';
import { reverseMovement, type Actor } from '../stock/stock.service.js';

/**
 * Vendas a clientes (freezer em comodato, carrinho) feitas pelo escritório, fora do caixa, com NF-e modelo 55.
 * Baixa o estoque do local escolhido, gera a conta a receber (à vista já quitada; a prazo com vencimentos) e emite a NF-e.
 */
const need = (a: Actor) => { if (!a.permissions.includes('wholesale.manage')) throw Errors.forbidden(); };
const elevate = (a: Actor, ...p: string[]): Actor => ({ ...a, permissions: [...new Set([...a.permissions, ...p])] });
const NFCE: Record<string, string> = { dinheiro: '01', credito: '03', debito: '04', pix: '17', transferencia: '18', boleto: '15' };
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');

// ------------------------------------------------------------------ clientes (cadastro fiscal)
export interface ClientFiscalInput {
  name: string; legalName?: string | null; personType?: 'PJ' | 'PF' | null; document?: string | null; ie?: string | null; ieIndicator?: '1' | '2' | '9' | null;
  street?: string | null; streetNumber?: string | null; complement?: string | null; district?: string | null; city?: string | null; uf?: string | null;
  cep?: string | null; ibgeCode?: string | null; phone?: string | null; email?: string | null; contact?: string | null; notes?: string | null; isActive?: boolean;
}
const COLS: Record<keyof ClientFiscalInput, string> = {
  name: 'name', legalName: 'legal_name', personType: 'person_type', document: 'document', ie: 'ie', ieIndicator: 'ie_indicator', street: 'street',
  streetNumber: 'street_number', complement: 'complement', district: 'district', city: 'city', uf: 'uf', cep: 'cep', ibgeCode: 'ibge_code',
  phone: 'phone', email: 'email', contact: 'contact', notes: 'notes', isActive: 'is_active',
};
const CLIENT_SELECT = `SELECT id, name, legal_name, person_type, document, ie, ie_indicator, street, street_number, complement, district, city, uf, cep, ibge_code,
  phone, email, contact, notes, is_active, address,
  (document IS NOT NULL AND street IS NOT NULL AND street_number IS NOT NULL AND district IS NOT NULL AND city IS NOT NULL AND uf IS NOT NULL AND cep IS NOT NULL
   AND (ie_indicator IS DISTINCT FROM '1' OR ie IS NOT NULL)) AS fiscal_ok
  FROM ext_clients`;

function normalize(input: Partial<ClientFiscalInput>) {
  const v = { ...input };
  if (v.document !== undefined) {
    const d = digits(v.document);
    v.document = d || null;
    if (d) v.personType = d.length === 14 ? 'PJ' : 'PF';
  }
  if (v.cep !== undefined) v.cep = digits(v.cep) || null;
  if (v.uf !== undefined) v.uf = v.uf ? v.uf.toUpperCase() : null;
  // Distrito Federal: município único (Brasília, IBGE 5300108)
  if (v.uf === 'DF') { v.ibgeCode = v.ibgeCode || '5300108'; v.city = v.city || 'Brasília'; }
  if (v.personType === 'PF' && !v.ieIndicator) v.ieIndicator = '9';
  return v;
}

export async function listClients(q?: string) {
  const like = q?.trim() ? `%${q.trim().toLowerCase()}%` : null;
  const doc = q ? digits(q) : '';
  const { rows } = await getPool().query(
    `${CLIENT_SELECT} WHERE ($1::text IS NULL OR lower(name) LIKE $1 OR lower(coalesce(legal_name, '')) LIKE $1 OR ($2::text <> '' AND document LIKE '%' || $2 || '%'))
     ORDER BY is_active DESC, name LIMIT 500`, [like, doc],
  );
  return rows;
}

export async function saveClient(actor: Actor, id: string | null, raw: Partial<ClientFiscalInput>) {
  need(actor);
  const input = normalize(raw);
  if (input.document) {
    if (input.document.length === 11 ? !isValidCpf(input.document) : input.document.length === 14 ? !isValidCnpj(input.document) : true) {
      throw Errors.badRequest(input.document.length === 11 || input.document.length === 14
        ? `${input.document.length === 11 ? 'CPF' : 'CNPJ'} inválido (dígitos verificadores não conferem). Confira o número.`
        : `CPF tem 11 dígitos e CNPJ tem 14 — foram digitados ${input.document.length}.`);
    }
  }
  if (input.cep && input.cep.length !== 8) throw Errors.badRequest(`CEP tem 8 dígitos — foram digitados ${input.cep.length}.`);
  return withTransaction(async (db) => {
    if (input.name !== undefined || input.district !== undefined) {
      const name = (input.name ?? (await db.query<{ name: string }>('SELECT name FROM ext_clients WHERE id = $1', [id])).rows[0]?.name ?? '').trim();
      const district = input.district !== undefined ? input.district?.trim() || '' : (id ? (await db.query<{ d: string | null }>('SELECT district AS d FROM ext_clients WHERE id = $1', [id])).rows[0]?.d ?? '' : '');
      const same = (await db.query<{ name: string }>(
        `SELECT name FROM ext_clients WHERE lower(name) = lower($1) AND lower(coalesce(district, '')) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`, [name, district, id],
      )).rows[0];
      if (same) throw Errors.conflict(`Já existe um cliente "${same.name}"${district ? ` no bairro ${district}` : ''}. Use outro nome (ex.: acrescente a unidade ou o bairro).`);
    }
    if (input.document) {
      const dup = (await db.query<{ id: string; name: string }>('SELECT id, name FROM ext_clients WHERE document = $1 AND ($2::uuid IS NULL OR id <> $2)', [input.document, id])).rows[0];
      if (dup) throw Errors.conflict(`CNPJ/CPF já cadastrado para "${dup.name}".`);
    }
    const before = id ? (await db.query(`${CLIENT_SELECT} WHERE id = $1 FOR UPDATE`, [id])).rows[0] : null;
    if (id && !before) throw Errors.notFound('Cliente não encontrado.');
    const entries = (Object.entries(input) as [keyof ClientFiscalInput, unknown][]).filter(([k, v]) => v !== undefined && COLS[k]);
    let clientId = id;
    if (!id) {
      if (!input.name?.trim()) throw Errors.badRequest('Informe o nome do cliente.');
      const cols = entries.map(([k]) => COLS[k]);
      const vals = entries.map(([, v]) => (typeof v === 'string' ? v.trim() || null : v));
      const r = await db.query<{ id: string }>(`INSERT INTO ext_clients (${[...cols, 'created_by'].join(', ')}) VALUES (${[...vals, actor.userId].map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, [...vals, actor.userId]);
      clientId = r.rows[0]!.id;
    } else if (entries.length) {
      const vals = entries.map(([, v]) => (typeof v === 'string' ? v.trim() || null : v));
      await db.query(`UPDATE ext_clients SET ${entries.map(([k], i) => `${COLS[k]} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...vals]);
    }
    const after = (await db.query(`${CLIENT_SELECT} WHERE id = $1`, [clientId])).rows[0];
    await writeAudit(db, actor.audit, { action: id ? 'wholesale.client_updated' : 'wholesale.client_created', entity: 'ext_client', entityId: clientId!, before, after });
    return after;
  });
}

// ------------------------------------------------------------------ venda
export interface WholesaleInput {
  idempotencyKey: string;
  clientId: string;
  items: { productId: string; quantity: string; unitPrice?: string | null }[];
  discount?: string | null;
  stockLocationId?: string | null;
  delivered: boolean;
  payment: { mode: 'avista'; methodCode: string; accountId: string } | { mode: 'prazo'; methodCode: string; installments: { dueDate: string; amount: string }[]; downPayment?: { accountId: string; methodCode: string } | null };
  notes?: string | null;
  /** frete cobrado do cliente (integra a NF-e) */
  freight?: string | null;
  /** aluguel de carrinho junto com a venda (fora da NF-e; conta a receber própria) */
  cartRental?: { cartId: string; startedOn: string; expectedReturn?: string | null; amount: string; billingPeriod?: 'diaria' | 'semanal' | 'quinzenal' | 'mensal' | 'avulso' | null;
    /** true = cobrado na NF-e como outras despesas acessórias (cessão do carrinho para comercializar os produtos) */
    inNfe?: boolean | null } | null;
  /** false = só registra e gera o espelho; a NF-e é emitida depois ("Emitir NF-e"). Padrão: emite na hora. */
  emitNfe?: boolean | null;
  /** indPres da NF-e: 1 na loja, 3 telefone/WhatsApp, 9 outros não presencial. Padrão: retirada → 1, entrega → 3. */
  buyerPresence?: '1' | '3' | '9' | null;
}

type Tx = Parameters<Parameters<typeof withTransaction>[0]>[0];

export async function createWholesaleSale(actor: Actor, input: WholesaleInput) {
  need(actor);
  const result = await withTransaction((db) => createWholesaleSaleInDb(db, actor, input));
  if (!result.duplicate) await emitOrDefer(actor, result.saleId, input);
  return getWholesaleSale(result.saleId);
}

async function createWholesaleSaleInDb(db: Tx, actor: Actor, input: WholesaleInput, replacesSaleId: string | null = null): Promise<{ saleId: string; duplicate: boolean }> {
    const conn = (await db.query<{ id: string; is_enabled: boolean }>(`SELECT id, is_enabled FROM pdv_connectors WHERE provider = 'eskimo' AND mode = 'atacado'`)).rows[0];
    if (!conn) throw Errors.businessRule('Canal de vendas a clientes não encontrado.');
    if (!conn.is_enabled) await db.query('UPDATE pdv_connectors SET is_enabled = true WHERE id = $1', [conn.id]);
    const dup = (await db.query<{ id: string }>('SELECT id FROM sales WHERE connector_id = $1 AND external_id = $2', [conn.id, `atacado:${input.idempotencyKey}`])).rows[0];
    if (dup) return { saleId: dup.id, duplicate: true };
    const client = (await db.query<{ id: string; name: string; legal_name: string | null; document: string | null; is_active: boolean }>('SELECT id, name, legal_name, document, is_active FROM ext_clients WHERE id = $1', [input.clientId])).rows[0];
    if (!client || !client.is_active) throw Errors.businessRule('Cliente não encontrado ou inativo.');
    if (!input.items.length) throw Errors.badRequest('Inclua ao menos um item.');
    const ids = [...new Set(input.items.map((i) => i.productId))];
    const prods = new Map((await db.query<{ id: string; internal_code: string; barcode: string | null; name: string; unit_code: string; sale_price: string | null; is_active: boolean }>(
      'SELECT id, internal_code, barcode, name, unit_code, sale_price::text, is_active FROM products WHERE id = ANY($1::uuid[])', [ids],
    )).rows.map((p) => [p.id, p]));
    const lines = input.items.map((it, idx) => {
      const p = prods.get(it.productId);
      if (!p || !p.is_active) throw Errors.businessRule('Produto inexistente ou inativo.');
      const qty = Number(it.quantity);
      if (!(qty > 0)) throw Errors.badRequest(`Quantidade inválida para "${p.name}".`);
      if (p.unit_code === 'UN' && !Number.isInteger(qty)) throw Errors.badRequest(`"${p.name}" é vendido por unidade.`);
      const price = it.unitPrice ?? p.sale_price;
      if (price == null || Number(price) <= 0) throw Errors.businessRule(`"${p.name}" sem preço: informe o preço desta venda.`);
      const lineCents = Math.round(qty * toCents(price));
      return { no: idx + 1, p, qty: it.quantity, price, lineCents };
    });
    const gross = lines.reduce((t, l) => t + l.lineCents, 0);
    const discount = input.discount ? toCents(input.discount) : 0;
    if (discount < 0 || discount >= gross) throw Errors.badRequest('Desconto inválido.');
    const freight = input.freight ? toCents(input.freight) : 0;
    if (freight < 0) throw Errors.badRequest('Frete inválido.');
    // aluguel na NF-e (outras despesas acessórias) ou à parte (conta própria, fora da nota)
    const rentInNfe = !!input.cartRental?.inNfe;
    const other = rentInNfe ? toCents(input.cartRental!.amount) : 0;
    const net = gross - discount + freight + other; // total da NF-e: produtos − desconto + frete + outras despesas
    // local do estoque: escolhido ou estoque geral
    let loc = input.stockLocationId ?? null;
    if (!loc) loc = (await db.query<{ id: string }>(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0]?.id ?? null;
    if (!loc || !(await db.query('SELECT 1 FROM locations WHERE id = $1', [loc])).rowCount) throw Errors.badRequest('Local de estoque inválido.');
    // pagamento
    const methods = new Set((await db.query<{ code: string }>('SELECT code FROM payment_methods WHERE is_active')).rows.map((r) => r.code));
    if (!methods.has(input.payment.methodCode)) throw Errors.badRequest('Forma de pagamento inválida.');
    // a prazo: as parcelas (boletos) cobrem o total a receber = venda com frete + aluguel do carrinho (se houver).
    // Parte da venda = duplicatas da NF-e; parte do aluguel (fora da NF-e) sai dos últimos boletos.
    const rentC = input.cartRental && !rentInNfe ? toCents(input.cartRental.amount) : 0; // aluguel cobrado à parte
    let saleInst: { dueDate: string; amount: string }[] = [];
    let rentInst: { dueDate: string; amount: string }[] | null = null;
    if (input.payment.mode === 'prazo') {
      const inst = input.payment.installments;
      const sum = inst.reduce((t, i) => t + toCents(i.amount), 0);
      const brl = (c: number) => `R$ ${fromCents(c).replace('.', ',')}`;
      if (sum !== net + rentC && sum !== net) {
        throw Errors.badRequest(rentC
          ? `A soma das parcelas (${brl(sum)}) deve ser igual ao total a receber (${brl(net + rentC)} = venda com frete ${brl(net)} + aluguel ${brl(rentC)}).`
          : `A soma das parcelas (${brl(sum)}) deve ser igual ao total da venda com frete (${brl(net)}).`);
      }
      if (inst.some((i) => i.dueDate < todaySP())) throw Errors.badRequest('Venda a prazo: o vencimento não pode ser anterior a hoje.');
      if (input.payment.downPayment && (inst[0]!.dueDate !== todaySP() || inst.length < 2)) throw Errors.badRequest('Entrada: a 1ª parcela deve vencer hoje e haver ao menos mais uma parcela.');
      if (rentC && sum === net + rentC) {
        // boletos ficam como o usuário digitou; o aluguel sai inteiro dos últimos boletos (de trás para frente),
        // assim os primeiros boletos coincidem com as duplicatas da nota
        let left = rentC;
        const parts = inst.map((i) => ({ dueDate: i.dueDate, a: toCents(i.amount), sale: 0, rent: 0 }));
        for (let k = parts.length - 1; k >= 0; k--) { const x = parts[k]!; x.rent = Math.min(x.a, left); left -= x.rent; x.sale = x.a - x.rent; }
        saleInst = parts.filter((x) => x.sale > 0).map((x) => ({ dueDate: x.dueDate, amount: fromCents(x.sale) }));
        rentInst = parts.filter((x) => x.rent > 0).map((x) => ({ dueDate: x.dueDate, amount: fromCents(x.rent) }));
      } else saleInst = inst; // parcelas só da venda (o aluguel vence com a 1ª parcela)
    }

    const number = (await db.query<{ n: string }>(`SELECT nextval('wholesale_sale_number_seq')::text AS n`)).rows[0]!.n;
    const operator = (await db.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [actor.userId])).rows[0]?.name ?? null;
    const saleId = (await db.query<{ id: string }>(
      `INSERT INTO sales (connector_id, external_id, document_model, document_number, document_series, sold_at, gross_amount, discount_amount, other_amount,
                          net_amount, status, operator_name, stock_status, created_by, customer_name, customer_document, client_id, stock_location_id, delivered, freight_amount, payment_term, buyer_presence)
       VALUES ($1, $2, 'NFE', $3, 'VC', now(), $4, $5, $17, $6, 'concluida', $7, 'pendente', $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
      [conn.id, `atacado:${input.idempotencyKey}`, number, fromCents(gross), fromCents(discount), fromCents(net), operator, actor.userId,
        client.legal_name || client.name, client.document, client.id, loc, input.delivered, fromCents(freight), input.payment.mode, input.buyerPresence ?? (input.delivered ? '3' : '1'), fromCents(other)],
    )).rows[0]!.id;
    let left = discount;
    for (const [i, l] of lines.entries()) {
      const d = i === lines.length - 1 ? left : Math.floor((discount * l.lineCents) / Math.max(gross, 1));
      left -= d;
      await db.query(
        `INSERT INTO sale_items (sale_id, line_no, external_code, ean, description, unit, quantity, unit_price, gross_amount, discount_amount, net_amount, product_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [saleId, l.no, l.p.internal_code, l.p.barcode, l.p.name, l.p.unit_code, l.qty, l.price, fromCents(l.lineCents), fromCents(d), fromCents(l.lineCents - d), l.p.id],
      );
    }
    // conta a receber (receita de vendas, competência hoje)
    const cat = (await db.query<{ id: string }>(
      `SELECT id FROM financial_categories WHERE kind = 'receita' AND dre_group = 'receita_vendas' AND is_active ORDER BY (name = 'Vendas') DESC, created_at LIMIT 1`,
    )).rows[0];
    if (!cat) throw Errors.businessRule('Cadastre uma categoria de receita de vendas no Financeiro.');
    const base = {
      direction: 'receber' as const, description: `Venda a cliente nº ${number} — ${client.name}`, categoryId: cat.id, counterparty: client.legal_name || client.name,
      document: `Venda ${number}`, paymentMethodCode: input.payment.methodCode, competenceDate: todaySP(), totalAmount: fromCents(net),
      idempotencyKey: `atacado:${saleId}`, sourceType: 'pdv' as const, sourceId: saleId, notes: input.notes ?? null,
    };
    const t = input.payment.mode === 'avista'
      ? await createTitleInDb(db, elevate(actor, 'finance.manage'), { ...base, plan: { count: 1, firstDueDate: todaySP() }, settleNow: { accountId: input.payment.accountId } })
      : await createTitleInDb(db, elevate(actor, 'finance.manage'), { ...base, installments: saleInst });
    // entrada recebida agora: baixa a 1ª parcela da venda na conta escolhida (o restante fica a receber nas datas)
    if (input.payment.mode === 'prazo' && input.payment.downPayment) {
      const first = (await db.query<{ id: string; amount: string; due_date: string }>('SELECT id, amount::text, due_date::text FROM financial_installments WHERE title_id = $1 ORDER BY number LIMIT 1', [t.id])).rows[0]!;
      if (first.due_date === todaySP()) {
        await settleInDb(db, elevate(actor, 'finance.manage'), first.id, { accountId: input.payment.downPayment.accountId, principal: first.amount, idempotencyKey: `atacado:${saleId}:entrada`, paymentMethodCode: input.payment.downPayment.methodCode });
      }
    }
    await db.query(
      `INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount, change_amount, settled_title_id) VALUES ($1, $2, $3, $4, 0, $5)`,
      [saleId, NFCE[input.payment.methodCode] ?? '99', input.payment.methodCode, fromCents(net), t.id],
    );
    await db.query('UPDATE sales SET consolidated_at = now(), replaces_sale_id = $2 WHERE id = $1', [saleId, replacesSaleId]); // o recebível já foi criado aqui
    if (input.cartRental) await rentCartWithSale(db, actor, saleId, number, client, input, rentInst);
    const stock = await allocateSale(db, elevate(actor, 'stock.move'), saleId);
    await writeAudit(db, actor.audit, { action: 'wholesale.sale', entity: 'sale', entityId: saleId,
      metadata: { number, client: client.name, total: fromCents(net), discount: fromCents(discount), payment: input.payment, delivered: input.delivered, stock } });
    return { saleId, duplicate: false };
}

/** Aluguel de carrinho lançado com a venda: reserva (sem sobreposição) + conta a receber própria, com o mesmo pagamento. */
async function rentCartWithSale(db: Tx, actor: Actor, saleId: string, number: string, client: { id: string; name: string; legal_name: string | null; document: string | null }, input: WholesaleInput, rentInst: { dueDate: string; amount: string }[] | null) {
  const r = input.cartRental!;
  const amount = toCents(r.amount);
  if (!(amount >= 0)) throw Errors.badRequest('Informe o valor do aluguel do carrinho (0 = cortesia).');
  const until = r.expectedReturn || r.startedOn;
  if (until < r.startedOn) throw Errors.badRequest('A devolução do carrinho não pode ser antes da retirada.');
  const cart = (await db.query<{ code: string; status: string }>(
    `SELECT l.code, c.status FROM locations l JOIN carts c ON c.location_id = l.id WHERE l.id = $1 FOR UPDATE OF c`, [r.cartId],
  )).rows[0];
  if (!cart) throw Errors.notFound('Carrinho não encontrado.');
  if (cart.status !== 'operando') throw Errors.businessRule(`${cart.code} está em manutenção ou inativo.`);
  const clash = (await db.query<{ renter_name: string; started_on: string }>(
    `SELECT renter_name, started_on::text FROM cart_rentals WHERE cart_id = $1 AND cancelled_at IS NULL
       AND daterange(started_on, coalesce(returned_on, expected_return, 'infinity'::date), '[]') && daterange($2::date, $3::date, '[]') LIMIT 1`, [r.cartId, r.startedOn, until],
  )).rows[0];
  if (clash) throw Errors.businessRule(`${cart.code} já está reservado para ${clash.renter_name} nesses dias. Escolha outro carrinho ou outras datas.`);
  if (r.inNfe) {
    // cobrado na NF-e (outras despesas): o valor já está na conta a receber da venda; aqui só a reserva do carrinho
    await db.query(
      `INSERT INTO cart_rentals (cart_id, renter_name, renter_document, started_on, expected_return, amount, billing_period, title_id, notes, idempotency_key, created_by, sale_id, billed_in_sale)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10, $11, true)`,
      [r.cartId, client.name, client.document, r.startedOn, until, fromCents(amount), r.billingPeriod ?? 'diaria', `Venda a cliente nº ${number} (na NF-e como outras despesas)`, `venda:${saleId}`, actor.userId, saleId],
    );
    return;
  }
  if (amount === 0) {
    // cortesia (brinde): só a reserva do carrinho, sem conta a receber
    await db.query(
      `INSERT INTO cart_rentals (cart_id, renter_name, renter_document, started_on, expected_return, amount, billing_period, title_id, notes, idempotency_key, created_by, sale_id)
       VALUES ($1, $2, $3, $4, $5, 0, $6, NULL, $7, $8, $9, $10)`,
      [r.cartId, client.name, client.document, r.startedOn, until, r.billingPeriod ?? 'diaria', `Venda a cliente nº ${number} — aluguel de cortesia`, `venda:${saleId}`, actor.userId, saleId],
    );
    return;
  }
  const cat = (await db.query<{ id: string }>(`SELECT id FROM financial_categories WHERE kind = 'receita' AND lower(name) = 'aluguel de carrinhos'`)).rows[0];
  if (!cat) throw Errors.businessRule('Categoria "Aluguel de carrinhos" não encontrada no financeiro.');
  const fin = elevate(actor, 'finance.manage');
  const base = {
    direction: 'receber' as const, description: `Aluguel ${cart.code} — ${client.name} (venda nº ${number})`.slice(0, 200), categoryId: cat.id,
    counterparty: (client.legal_name || client.name).slice(0, 120), document: client.document, paymentMethodCode: input.payment.methodCode,
    competenceDate: r.startedOn, issueDate: todaySP(), totalAmount: fromCents(amount), idempotencyKey: `aluguel-venda:${saleId}`,
    sourceType: 'aluguel_carrinho' as const, sourceId: r.cartId, notes: `Locação de carrinho junto com a venda a cliente nº ${number} (fora da NF-e).`,
  };
  const t = input.payment.mode === 'avista'
    ? await createTitleInDb(db, fin, { ...base, plan: { count: 1, firstDueDate: todaySP() }, settleNow: { accountId: input.payment.accountId } })
    : rentInst ? await createTitleInDb(db, fin, { ...base, installments: rentInst })
    : await createTitleInDb(db, fin, { ...base, plan: { count: 1, firstDueDate: input.payment.installments[0]!.dueDate } });
  await db.query(
    `INSERT INTO cart_rentals (cart_id, renter_name, renter_document, started_on, expected_return, amount, billing_period, title_id, notes, idempotency_key, created_by, sale_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [r.cartId, client.name, client.document, r.startedOn, until, fromCents(amount), r.billingPeriod ?? 'diaria', t.id, `Venda a cliente nº ${number}`, `venda:${saleId}`, actor.userId, saleId],
  );
}

export async function getWholesaleSale(id: string) {
  const db = getPool();
  const s = (await db.query(
    `SELECT s.id, s.document_number AS number, s.sold_at, s.gross_amount::text, s.discount_amount::text, s.other_amount::text, s.net_amount::text, s.status, s.stock_status, s.payment_term, s.buyer_presence,
            s.stock_pending_reason, s.operator_name, s.cancel_reason, s.delivered, s.client_id, c.name AS client_name, c.legal_name, c.document AS client_document,
            c.ie AS client_ie, c.ie_indicator AS client_ie_indicator, c.street AS client_street, c.street_number AS client_number, c.complement AS client_complement,
            c.district AS client_district, c.city AS client_city, c.uf AS client_uf, c.cep AS client_cep, c.phone AS client_phone, c.email AS client_email,
            l.code AS location_code, l.name AS location_name, s.stock_location_id, s.replaces_sale_id, s.freight_amount::text,
            (SELECT jsonb_build_object('id', r.id, 'cart_id', r.cart_id, 'cart_code', cl.code, 'cart_name', cl.name, 'cart_number', (SELECT k.number FROM carts k WHERE k.location_id = r.cart_id), 'rental_number', r.number, 'started_on', r.started_on::text, 'expected_return', r.expected_return::text,
                                       'amount', r.amount::text, 'billing_period', r.billing_period, 'cancelled', r.cancelled_at IS NOT NULL, 'in_nfe', r.billed_in_sale,
                                       'installments', (SELECT json_agg(json_build_object('due_date', fi.due_date::text, 'amount', fi.amount::text) ORDER BY fi.number) FROM financial_installments fi WHERE fi.title_id = r.title_id))
             FROM cart_rentals r JOIN locations cl ON cl.id = r.cart_id WHERE r.sale_id = s.id ORDER BY r.created_at LIMIT 1) AS cart_rental,
            (SELECT o.document_number FROM sales o WHERE o.id = s.replaces_sale_id) AS replaces_number,
            (SELECT n.document_number FROM sales n WHERE n.replaces_sale_id = s.id) AS replaced_by_number,
            (SELECT n.id FROM sales n WHERE n.replaces_sale_id = s.id) AS replaced_by_id,
            (SELECT p.method_code FROM sale_payments p WHERE p.sale_id = s.id LIMIT 1) AS method_code,
            (SELECT tx.account_id FROM sale_payments p JOIN financial_installments i ON i.title_id = p.settled_title_id
               JOIN installment_settlements st ON st.installment_id = i.id JOIN financial_transactions tx ON tx.id = st.transaction_id
             WHERE p.sale_id = s.id ORDER BY tx.occurred_at LIMIT 1) AS account_id,
            (SELECT t.notes FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id WHERE p.sale_id = s.id LIMIT 1) AS notes
     FROM sales s LEFT JOIN ext_clients c ON c.id = s.client_id LEFT JOIN locations l ON l.id = s.stock_location_id
     WHERE s.id = $1 AND s.document_model = 'NFE'`, [id],
  )).rows[0];
  if (!s) throw Errors.notFound('Venda não encontrada.');
  // dados da empresa (emitente) para o espelho impresso
  const company = (await db.query<{ value: Record<string, string | null> }>(`SELECT value FROM app_settings WHERE key = 'company.profile'`)).rows[0]?.value ?? {};
  const items = (await db.query(
    `SELECT i.line_no, i.product_id, i.external_code, i.description, i.unit, i.quantity::text, i.unit_price::text, i.gross_amount::text, i.discount_amount::text, i.net_amount::text,
            p.ncm, p.cest, p.cfop, p.tax_code, p.tax_origin, coalesce(i.ean, p.barcode) AS ean
     FROM sale_items i LEFT JOIN products p ON p.id = i.product_id WHERE i.sale_id = $1 ORDER BY i.line_no`, [id],
  )).rows;
  const installments = (await db.query(
    `SELECT i.due_date::text, i.amount::text, i.settled::text, pm.name AS method_name, t.status AS title_status
     FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id JOIN financial_installments i ON i.title_id = t.id
     LEFT JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = $1 ORDER BY i.due_date`, [id],
  )).rows;
  return {
    ...s, items, installments, fiscal: await documentForSale(id),
    company: { name: company.legalName || company.tradeName || null, tradeName: company.tradeName ?? null, document: company.document ?? null,
      stateRegistration: company.stateRegistration ?? null, address: company.address ?? null, city: company.city ?? null, phone: company.phone ?? null },
    fiscalConfig: await (async () => { const { getFiscalConfig } = await import('../fiscal/fiscal.service.js'); const c = await getFiscalConfig(); return { series: c.series, regime: c.regime }; })(),
  };
}

/** Emite (ou tenta de novo) a NF-e de uma venda a cliente sem nota autorizada. Exige a emissão configurada. */
export async function emitNfeNow(actor: Actor, saleId: string) {
  const { getFiscalConfig } = await import('../fiscal/fiscal.service.js');
  const cfg = await getFiscalConfig();
  if (!cfg.enabled) throw Errors.businessRule('A emissão de nota fiscal ainda não está ligada. Configure em Configurações › Nota fiscal (certificado, token da Focus NFe e dados da empresa).');
  const s = await getWholesaleSale(saleId);
  if (s.status === 'cancelada') throw Errors.businessRule('Venda cancelada não emite nota.');
  if (s.fiscal?.status === 'autorizada') return s;
  await emitNfeForSale(saleId, { userId: actor.userId, force: true });
  await writeAudit(getPool(), actor.audit, { action: 'wholesale.nfe_emit_manual', entity: 'sale', entityId: saleId });
  return getWholesaleSale(saleId);
}

export async function listWholesaleSales(from: string | null, to: string | null, clientId: string | null) {
  const { rows } = await getPool().query(
    `SELECT s.id, s.document_number AS number, s.sold_at, s.net_amount::text, s.status, c.name AS client_name, c.document AS client_document,
            d.status AS fiscal_status, d.number AS nfe_number, d.sefaz_message, d.last_error,
            (SELECT pm.name FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = s.id LIMIT 1) AS payment,
            coalesce(s.payment_term = 'prazo', (SELECT bool_or(i.due_date > (s.sold_at AT TIME ZONE 'America/Sao_Paulo')::date) FROM sale_payments p JOIN financial_installments i ON i.title_id = p.settled_title_id WHERE p.sale_id = s.id)) AS a_prazo
     FROM sales s LEFT JOIN ext_clients c ON c.id = s.client_id LEFT JOIN fiscal_documents d ON d.sale_id = s.id
     WHERE s.document_model = 'NFE' AND ($1::date IS NULL OR (s.sold_at AT TIME ZONE 'America/Sao_Paulo')::date >= $1::date)
       AND ($2::date IS NULL OR (s.sold_at AT TIME ZONE 'America/Sao_Paulo')::date <= $2::date) AND ($3::uuid IS NULL OR s.client_id = $3)
     ORDER BY s.sold_at DESC LIMIT 500`, [from, to, clientId],
  );
  return rows;
}

/** Cancelamento (somente Proprietário, com motivo): devolve o estoque, estorna/cancela o recebível e cancela a NF-e. */
export async function cancelWholesaleSale(actor: Actor, saleId: string, reason: string) {
  requireOwnerActor(actor, 'Somente o Proprietário pode cancelar vendas.');
  await withTransaction((db) => cancelWholesaleSaleInDb(db, actor, saleId, reason));
  return getWholesaleSale(saleId);
}

async function cancelWholesaleSaleInDb(db: Tx, actor: Actor, saleId: string, reason: string, cancelFiscal = true) {
    const s = (await db.query<{ status: string; stock_status: string; stock_movement_id: string | null; document_number: string; net_amount: string }>(
      `SELECT status, stock_status, stock_movement_id, document_number, net_amount::text FROM sales WHERE id = $1 AND document_model = 'NFE' FOR UPDATE`, [saleId],
    )).rows[0];
    if (!s) throw Errors.notFound('Venda não encontrada.');
    if (s.status === 'cancelada') throw Errors.conflict('Venda já cancelada.');
    const why = `Cancelamento da venda a cliente nº ${s.document_number}: ${reason}`;
    const owner = elevate(actor, 'finance.manage', 'stock.adjust');
    for (const p of (await db.query<{ settled_title_id: string }>('SELECT settled_title_id FROM sale_payments WHERE sale_id = $1 AND settled_title_id IS NOT NULL', [saleId])).rows) {
      const tx = (await db.query<{ transaction_id: string }>(
        `SELECT st.transaction_id FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
         WHERE i.title_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = st.transaction_id)`, [p.settled_title_id],
      )).rows;
      for (const t of tx) await reverseTransactionInDb(db as never, owner, t.transaction_id, why);
      await cancelTitleInDb(db as never, owner, p.settled_title_id, why);
    }
    // aluguel de carrinho lançado com a venda: estorna/cancela a conta e cancela a reserva
    for (const r of (await db.query<{ id: string; title_id: string | null; returned_on: string | null }>(
      'SELECT id, title_id, returned_on::text FROM cart_rentals WHERE sale_id = $1 AND cancelled_at IS NULL FOR UPDATE', [saleId],
    )).rows) {
      if (r.title_id) {
        const tx = (await db.query<{ transaction_id: string }>(
          `SELECT st.transaction_id FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
           WHERE i.title_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_transactions x WHERE x.reverses_id = st.transaction_id)`, [r.title_id],
        )).rows;
        for (const t of tx) await reverseTransactionInDb(db as never, owner, t.transaction_id, why);
        const st = (await db.query<{ status: string }>('SELECT status FROM financial_titles WHERE id = $1', [r.title_id])).rows[0];
        if (st && st.status !== 'cancelado') await cancelTitleInDb(db as never, owner, r.title_id, why);
      }
      if (!r.returned_on) await db.query('UPDATE cart_rentals SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1', [r.id, actor.userId, why.slice(0, 300)]);
    }
    if (s.stock_status === 'alocada' && s.stock_movement_id) {
      const mv = await reverseMovement(db as never, owner, s.stock_movement_id, why);
      await db.query(`UPDATE sales SET stock_status = 'estornada', stock_reverse_movement_id = $2 WHERE id = $1`, [saleId, mv.id]);
    } else if (s.stock_status === 'pendente') {
      await db.query(`UPDATE sales SET stock_status = 'nao_aplicavel', stock_pending_reason = NULL WHERE id = $1`, [saleId]);
    }
    await db.query(`UPDATE sales SET status = 'cancelada', cancelled_at = now(), cancel_reason = $2, cancelled_by = $3 WHERE id = $1`, [saleId, reason, actor.userId]);
    // NF-e autorizada: cancela na SEFAZ por último (se a SEFAZ recusar, nada é desfeito)
    const fiscal = cancelFiscal ? await cancelNfeInDb(db, saleId, reason, actor.userId) : 'depois';
    const requestedBy = (actor as Actor & { authorizedFor?: { userId: string } }).authorizedFor?.userId ?? null;
    await writeAudit(db, actor.audit, { action: 'wholesale.sale_cancelled', entity: 'sale', entityId: saleId,
      metadata: { number: s.document_number, total: s.net_amount, reason, fiscal, ...(requestedBy ? { authorizedByOwner: actor.userId, requestedBy, viaPassword: true } : {}) } });
}

/**
 * Alterar venda (somente Proprietário): numa única operação cancela a venda original (motivo "alterada") e lança a venda
 * corrigida, ligada à original. Se qualquer etapa falhar (estoque, SEFAZ recusar o cancelamento da NF-e...), nada muda.
 */
export async function replaceWholesaleSale(actor: Actor, saleId: string, input: WholesaleInput, reason: string) {
  requireOwnerActor(actor, 'Somente o Proprietário pode alterar vendas.');
  need(actor);
  const result = await withTransaction(async (db) => {
    const old = (await db.query<{ document_number: string; status: string }>(`SELECT document_number, status FROM sales WHERE id = $1 AND document_model = 'NFE' FOR UPDATE`, [saleId])).rows[0];
    if (!old) throw Errors.notFound('Venda não encontrada.');
    if (old.status === 'cancelada') throw Errors.conflict('Venda cancelada não pode ser alterada.');
    const why = `Venda alterada: ${reason}`;
    await cancelWholesaleSaleInDb(db, actor, saleId, why, false);
    const r = await createWholesaleSaleInDb(db, actor, input, saleId);
    if (r.duplicate) throw Errors.conflict('Esta alteração já foi registrada.');
    // NF-e da venda original: cancelada na SEFAZ por último (irreversível); se a SEFAZ recusar, nada é gravado
    await cancelNfeInDb(db, saleId, why, actor.userId);
    await writeAudit(db, actor.audit, { action: 'wholesale.sale_replaced', entity: 'sale', entityId: r.saleId, metadata: { replaces: saleId, oldNumber: old.document_number, reason } });
    return r;
  });
  await emitOrDefer(actor, result.saleId, input);
  return getWholesaleSale(result.saleId);
}

/** Emite a NF-e na hora ou, se pedido, deixa para depois (só espelho) — fica pendente nos avisos do Proprietário. */
async function emitOrDefer(actor: Actor, saleId: string, input: WholesaleInput) {
  if (input.emitNfe === false) {
    await writeAudit(getPool(), actor.audit, { action: 'wholesale.nfe_deferred', entity: 'sale', entityId: saleId });
    return;
  }
  await emitNfeForSale(saleId, { userId: actor.userId }).catch(() => null);
}

/** Tudo o que a tela de venda precisa, sob a mesma permissão (produtos, locais com saldo, contas e formas de pagamento). */
export async function wholesaleOptions() {
  const db = getPool();
  const [products, locations, accounts, methods] = await Promise.all([
    db.query(`SELECT p.id, p.internal_code, p.barcode, p.brand, p.name, p.unit_code, p.sale_price::text, (p.ncm IS NOT NULL AND p.cfop IS NOT NULL AND p.tax_code IS NOT NULL) AS fiscal_ok
              FROM products p WHERE p.is_active ORDER BY p.name`),
    db.query(LOCATIONS_WITH_STOCK_SQL),
    db.query(`SELECT id, name, kind FROM financial_accounts WHERE is_active ORDER BY name`),
    db.query(`SELECT code, name FROM payment_methods WHERE is_active ORDER BY name`),
  ]);
  return { products: products.rows, locations: locations.rows, accounts: accounts.rows, methods: methods.rows };
}
