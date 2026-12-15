import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { addDays, fromCents, toCents, todaySP } from '../../lib/money.js';
import type { Actor } from '../stock/stock.service.js';
import { currentDays } from './pdv-revenue.service.js';

/**
 * Entradas e saídas da OPERAÇÃO desde a data em que a empresa foi assumida (caixa 0, dívidas 0).
 *
 *  - Regime de caixa para entradas/saídas (o dinheiro que efetivamente entrou/saiu), em blocos (semana, quinzena, mês).
 *  - Fora do fluxo: transferências entre contas da empresa, sangria/suprimento (dinheiro mudando de lugar) e
 *    movimentos estornados (o original e o estorno se anulam).
 *  - SÓCIOS: aporte entra e retirada sai do fluxo (regra alterada pelo Proprietário em 15/12/2026); os valores também
 *    aparecem destacados. Continuam fora do DRE (aporte é capital, não receita) e das dívidas da operação.
 *  - Dívidas geradas pela operação: contas a pagar/receber com competência desde o início, em aberto no fim de
 *    cada bloco (considerando só pagamentos feitos até aquela data).
 *  - Posição da operação = caixa gerado (acumulado) + a receber − a pagar.
 *  - VENDAS (faturamento, competência): relatório diário do caixa importado (pdv_revenue_days) e, nos dias sem
 *    relatório, as NFC-e do PDV. Não soma nas entradas de caixa (seria contar a mesma venda duas vezes): aparece
 *    ao lado, com "vendas ainda não vistas no caixa/banco" (= vendido − recebido de vendas, acumulado: dinheiro não
 *    lançado, cartão/Pix a cair e taxas) e o resultado pelo faturamento (vendas + outras entradas − saídas).
 *  - Fechar o bloco grava uma fotografia imutável; se algo do período mudar depois, a diferença aparece.
 */

const TZ = 'America/Sao_Paulo';
const localDate = (col: string) => `(${col} AT TIME ZONE '${TZ}')::date`;
const SOCIOS = `('aporte_socios', 'distribuicao_lucros')`;
const NOT_REVERSED = (col: string) => `NOT EXISTS (SELECT 1 FROM financial_transactions rv WHERE rv.reverses_id = ${col})`;
const SETTING = 'finance.operation';

export type Granularity = 'semana' | 'quinzena' | 'mes';

export type SalesBasis = 'recebido' | 'relatorio';
interface OpConfig { startDate?: string; salesBasis?: SalesBasis }
async function getConfig(db: Queryable): Promise<OpConfig> {
  return (await db.query<{ value: OpConfig }>(`SELECT value FROM app_settings WHERE key = $1`, [SETTING])).rows[0]?.value ?? {};
}
async function saveConfig(db: Queryable, actor: Actor, next: OpConfig) {
  const before = await getConfig(db);
  await db.query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [SETTING, JSON.stringify({ ...before, ...next }), actor.userId]);
  await writeAudit(db, actor.audit, { action: 'settings.updated', entity: 'setting', entityId: SETTING, before, after: { ...before, ...next } });
}
export async function getStart(db: Queryable = getPool()): Promise<string | null> {
  return (await getConfig(db)).startDate ?? null;
}

/**
 * Base das entradas de VENDAS na análise:
 *  - 'recebido' (padrão): o dinheiro de vendas que efetivamente entrou (lançado no caixa/banco);
 *  - 'relatorio': o valor vendido pelo relatório do caixa conta como entrada (útil sem extrato do banco). Nesse modo os
 *    recebimentos de vendas lançados no financeiro e as vendas a receber NÃO somam de novo (seria a mesma venda duas vezes).
 * Não cria lançamento: é só a forma de ler a análise.
 */
export async function setSalesBasis(actor: Actor, salesBasis: SalesBasis) {
  requireOwnerActor(actor, 'Somente o Proprietário escolhe a base das entradas de vendas.');
  return withTransaction(async (db) => { await saveConfig(db, actor, { salesBasis }); return { salesBasis }; });
}

export async function setStart(actor: Actor, startDate: string) {
  requireOwnerActor(actor, 'Somente o Proprietário define a data de início da operação.');
  if (startDate > todaySP()) throw Errors.badRequest('A data de início não pode estar no futuro.');
  return withTransaction(async (db) => { await saveConfig(db, actor, { startDate }); return { startDate }; });
}

export function blocks(start: string, end: string, g: Granularity): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  let cur = start;
  while (cur <= end) {
    const d = new Date(`${cur}T12:00:00Z`);
    let to: string;
    if (g === 'semana') {
      const dow = (d.getUTCDay() + 6) % 7; // segunda = 0
      to = addDays(cur, 6 - dow);
    } else {
      const y = d.getUTCFullYear(); const m = d.getUTCMonth();
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const ym = `${y}-${String(m + 1).padStart(2, '0')}`;
      to = g === 'quinzena' && d.getUTCDate() <= 15 ? `${ym}-15` : `${ym}-${String(last).padStart(2, '0')}`;
    }
    out.push({ from: cur, to });
    cur = addDays(to, 1);
  }
  return out;
}

interface TxRow { d: string; direction: 'entrada' | 'saida'; amount: string; category: string | null; grp: string | null; method: string | null; kind: string }

const METHOD_LABEL: Record<string, string> = { dinheiro: 'Dinheiro', pix: 'Pix', credito: 'Cartão de crédito', debito: 'Cartão de débito', boleto: 'Boleto', transferencia: 'Transferência bancária', outros: 'Outras formas', troca: 'Crédito de troca', ifood: 'iFood' };

async function positionAt(db: Queryable, start: string, at: string, excludeSalesReceivable = false) {
  const { rows } = await db.query<{ direction: string; open: string }>(
    `SELECT ti.direction, coalesce(sum(i.amount - coalesce(p.paid, 0)), 0)::text AS open
     FROM financial_installments i
     JOIN financial_titles ti ON ti.id = i.title_id
     JOIN financial_categories c ON c.id = ti.category_id
     LEFT JOIN LATERAL (
       SELECT sum(s.principal) AS paid FROM installment_settlements s JOIN financial_transactions tx ON tx.id = s.transaction_id
       WHERE s.installment_id = i.id AND ${localDate('tx.occurred_at')} <= $2::date AND ${NOT_REVERSED('tx.id')}
     ) p ON true
     WHERE ti.status <> 'cancelado' AND ti.competence_date BETWEEN $1::date AND $2::date AND c.dre_group NOT IN ${SOCIOS}
       AND NOT ($3::boolean AND ti.direction = 'receber' AND c.dre_group = 'receita_vendas')
     GROUP BY 1`, [start, at, excludeSalesReceivable]);
  const v = (d: string) => toCents(rows.find((r) => r.direction === d)?.open ?? '0');
  return { receber: v('receber'), pagar: v('pagar') };
}

type Sum = { label: string; cents: number; count: number };
const addTo = (m: Map<string, Sum>, label: string, cents: number) => {
  const cur = m.get(label) ?? { label, cents: 0, count: 0 };
  cur.cents += cents; cur.count++; m.set(label, cur);
};
const list = (m: Map<string, Sum>) => [...m.values()].sort((a, b) => b.cents - a.cents).map((s) => ({ label: s.label, total: fromCents(s.cents), count: s.count }));

export async function analysis(g: Granularity, until?: string) {
  const db = getPool();
  const cfg = await getConfig(db);
  const start = cfg.startDate ?? null;
  const basis: SalesBasis = cfg.salesBasis ?? 'recebido';
  const byReport = basis === 'relatorio';
  // `until`: calcula como se hoje fosse essa data (usado na conferência com o saldo real)
  const today = until && until < todaySP() ? until : todaySP();
  if (!start) return { configured: false as const, today };

  const txs = (await db.query<TxRow>(
    `SELECT ${localDate('t.occurred_at')}::text AS d, t.direction, t.amount::text, t.kind, t.payment_method_code AS method,
            coalesce(c1.name, c2.name) AS category, coalesce(c1.dre_group, c2.dre_group) AS grp
     FROM financial_transactions t
     LEFT JOIN installment_settlements s ON s.transaction_id = t.id
     LEFT JOIN financial_installments i ON i.id = s.installment_id
     LEFT JOIN financial_titles ti ON ti.id = i.title_id
     LEFT JOIN financial_categories c1 ON c1.id = ti.category_id
     LEFT JOIN financial_categories c2 ON c2.id = t.category_id
     WHERE t.kind NOT IN ('transferencia', 'sangria', 'suprimento', 'estorno') AND ${NOT_REVERSED('t.id')}
       AND ${localDate('t.occurred_at')} BETWEEN $1::date AND $2::date`, [start, today])).rows;

  const newTitles = (await db.query<{ d: string; direction: string; total: string; category: string }>(
    `SELECT ti.competence_date::text AS d, ti.direction, ti.total_amount::text AS total, c.name AS category
     FROM financial_titles ti JOIN financial_categories c ON c.id = ti.category_id
     WHERE ti.status <> 'cancelado' AND ti.competence_date BETWEEN $1::date AND $2::date AND c.dre_group NOT IN ${SOCIOS}`, [start, today])).rows;

  const bankPending = (await db.query<{ d: string; n: number }>(
    `SELECT l.posted_on::text AS d, count(*)::int AS n FROM bank_statement_lines l
     WHERE l.posted_on BETWEEN $1::date AND $2::date
       AND NOT EXISTS (SELECT 1 FROM bank_line_links k WHERE k.line_id = l.id AND ${NOT_REVERSED('k.transaction_id')})
     GROUP BY 1`, [start, today])).rows;

  const closures = (await db.query<{ id: string; granularity: string; period_from: string; period_to: string; snapshot: Snapshot; notes: string | null; closed_by: string; closed_at: string }>(
    `SELECT DISTINCT ON (c.period_from, c.period_to) c.id, c.granularity, c.period_from::text, c.period_to::text, c.snapshot, c.notes, u.name AS closed_by, c.closed_at
     FROM finance_block_closures c JOIN users u ON u.id = c.closed_by
     ORDER BY c.period_from, c.period_to, c.closed_at DESC`)).rows;

  // vendas por dia: relatório do caixa (vale o mais recente); sem relatório no dia, as NFC-e do PDV
  const fat = new Map<string, { cents: number; count: number; src: 'relatorio' | 'nfce' }>();
  for (const r of await currentDays(db, start, today)) {
    const cur = fat.get(r.sale_date) ?? { cents: 0, count: 0, src: 'relatorio' as const };
    cur.cents += toCents(r.amount); cur.count += r.sales_count; fat.set(r.sale_date, cur);
  }
  for (const r of (await db.query<{ d: string; n: number; v: string }>(
    `SELECT ${localDate('s.sold_at')}::text AS d, count(*)::int AS n, sum(s.net_amount)::text AS v FROM sales s
     WHERE s.status = 'concluida' AND ${localDate('s.sold_at')} BETWEEN $1::date AND $2::date GROUP BY 1`, [start, today])).rows) {
    if (!fat.has(r.d)) fat.set(r.d, { cents: toCents(r.v), count: r.n, src: 'nfce' });
  }

  // fora do período: o que existe antes da data de início (deveria ser zero — empresa assumida sem dívidas)
  const before = (await db.query<{ tx: number; titles: number }>(
    `SELECT (SELECT count(*)::int FROM financial_transactions t WHERE ${localDate('t.occurred_at')} < $1::date AND t.kind NOT IN ('transferencia', 'sangria', 'suprimento')) AS tx,
            (SELECT count(*)::int FROM financial_titles ti WHERE ti.status <> 'cancelado' AND ti.competence_date < $1::date) AS titles`, [start])).rows[0]!;

  let cash = 0; let fatAcum = 0; let vendasRecebidasAcum = 0; let resFatAcum = 0;
  const out: BlockOut[] = [];
  for (const b of blocks(start, today, g)) {
    const inB = txs.filter((t) => t.d >= b.from && t.d <= b.to);
    const inCat = new Map<string, Sum>(); const inMethod = new Map<string, Sum>(); const outCat = new Map<string, Sum>();
    let entradas = 0; let saidas = 0; let aportes = 0; let retiradas = 0; let entradasVendas = 0;
    for (const t of inB) {
      const c = toCents(t.amount);
      // regra do negócio (desde 15/12/2026): aporte de sócio ENTRA no fluxo da empresa e retirada SAI (dinheiro que
      // efetivamente entrou/saiu do caixa). Continuam fora do resultado (DRE): aporte é capital, não receita.
      if (t.grp === 'aporte_socios') aportes += c;
      if (t.grp === 'distribuicao_lucros') retiradas += c;
      if (t.direction === 'entrada') {
        if (t.grp === 'receita_vendas') { entradasVendas += c; if (byReport) continue; }
        entradas += c;
        addTo(inCat, t.category ?? (t.kind === 'ajuste_caixa' ? 'Ajuste de caixa' : 'Sem categoria'), c);
        addTo(inMethod, t.method ? (METHOD_LABEL[t.method] ?? t.method) : 'Não informada', c);
      } else {
        saidas += c;
        addTo(outCat, t.category ?? (t.kind === 'ajuste_caixa' ? 'Ajuste de caixa' : 'Sem categoria'), c);
      }
    }
    const end = b.to < today ? b.to : today;
    let faturamento = 0; let vendasQtd = 0; let diasRelatorio = 0; let diasNfce = 0; let diasSemVenda = 0;
    for (let d = b.from; d <= end; d = addDays(d, 1)) {
      const f = fat.get(d);
      if (!f) { diasSemVenda++; continue; }
      faturamento += f.cents; vendasQtd += f.count;
      if (f.src === 'relatorio') diasRelatorio++; else diasNfce++;
    }
    if (byReport && faturamento > 0) {
      entradas += faturamento;
      addTo(inCat, 'Vendas (relatório do caixa)', faturamento);
      addTo(inMethod, 'Vendas do caixa (forma não informada no relatório)', faturamento);
    }
    cash += entradas - saidas;
    const pos = await positionAt(db, start, end, byReport);
    const nt = newTitles.filter((t) => t.d >= b.from && t.d <= b.to);
    const novasPagar = nt.filter((t) => t.direction === 'pagar').reduce((s, t) => s + toCents(t.total), 0);
    const novasReceber = nt.filter((t) => t.direction === 'receber').reduce((s, t) => s + toCents(t.total), 0);
    fatAcum += faturamento; vendasRecebidasAcum += entradasVendas;
    const resFat = byReport ? entradas - saidas : faturamento + entradas - entradasVendas - saidas;
    resFatAcum += resFat;
    const snapshot: Snapshot = {
      faturamento: fromCents(faturamento),
      entradas: fromCents(entradas), saidas: fromCents(saidas), resultado: fromCents(entradas - saidas), caixaAcumulado: fromCents(cash),
      aReceber: fromCents(pos.receber), aPagar: fromCents(pos.pagar), posicao: fromCents(cash + pos.receber - pos.pagar),
      novasDividas: fromCents(novasPagar), aportes: fromCents(aportes), retiradas: fromCents(retiradas),
    };
    const closure = closures.find((c) => c.period_from === b.from && c.period_to === b.to) ?? null;
    const diffs = closure ? (Object.keys(snapshot) as (keyof Snapshot)[]).filter((k) => closure.snapshot[k] !== undefined && closure.snapshot[k] !== snapshot[k])
      .map((k) => ({ field: k, closed: closure.snapshot[k]!, now: snapshot[k] })) : [];
    out.push({
      from: b.from, to: b.to, ongoing: b.to >= today, ...snapshot,
      novasAReceber: fromCents(novasReceber),
      vendas: {
        qtd: vendasQtd, ticketMedio: vendasQtd ? fromCents(Math.round(faturamento / vendasQtd)) : null,
        diasRelatorio, diasNfce, diasSemVenda, recebidoDeVendas: fromCents(entradasVendas),
        resultadoPeloFaturamento: fromCents(resFat), resultadoPeloFaturamentoAcumulado: fromCents(resFatAcum),
        naoVistasNoCaixaAcumulado: fromCents(fatAcum - vendasRecebidasAcum),
      },
      entradasPorCategoria: list(inCat), entradasPorForma: list(inMethod), saidasPorCategoria: list(outCat),
      bancoPendentes: bankPending.filter((x) => x.d >= b.from && x.d <= b.to).reduce((s, x) => s + x.n, 0),
      closure: closure ? { id: closure.id, closedBy: closure.closed_by, closedAt: closure.closed_at, notes: closure.notes, snapshot: closure.snapshot, diffs } : null,
    });
  }
  const last = out[out.length - 1];
  const tot = (k: 'faturamento' | 'entradas' | 'saidas' | 'aportes' | 'retiradas' | 'novasDividas') => fromCents(out.reduce((s, b) => s + toCents(b[k]), 0));
  return {
    configured: true as const, today, start, granularity: g, salesBasis: basis,
    totals: {
      faturamento: tot('faturamento'), vendasQtd: out.reduce((s, b) => s + b.vendas.qtd, 0),
      resultadoPeloFaturamento: fromCents(resFatAcum), vendasNaoVistasNoCaixa: fromCents(fatAcum - vendasRecebidasAcum),
      entradas: tot('entradas'), saidas: tot('saidas'), resultado: last?.caixaAcumulado ?? '0.00',
      aReceber: last?.aReceber ?? '0.00', aPagar: last?.aPagar ?? '0.00', posicao: last?.posicao ?? '0.00',
      aportes: tot('aportes'), retiradas: tot('retiradas'), novasDividas: tot('novasDividas'),
    },
    blocks: out.reverse(),
    beforeStart: before,
  };
}

type Lst = { label: string; total: string; count: number }[];
interface BlockOut extends Snapshot {
  from: string; to: string; ongoing: boolean; novasAReceber: string;
  vendas: { qtd: number; ticketMedio: string | null; diasRelatorio: number; diasNfce: number; diasSemVenda: number; recebidoDeVendas: string;
    resultadoPeloFaturamento: string; resultadoPeloFaturamentoAcumulado: string; naoVistasNoCaixaAcumulado: string };
  entradasPorCategoria: Lst; entradasPorForma: Lst; saidasPorCategoria: Lst; bancoPendentes: number;
  closure: { id: string; closedBy: string; closedAt: string; notes: string | null; snapshot: Snapshot; diffs: { field: string; closed: string; now: string }[] } | null;
}

interface Snapshot {
  faturamento: string; entradas: string; saidas: string; resultado: string; caixaAcumulado: string; aReceber: string; aPagar: string;
  posicao: string; novasDividas: string; aportes: string; retiradas: string;
}

export async function closeBlock(actor: Actor, input: { granularity: Granularity; from: string; to: string; notes?: string | null }) {
  requireOwnerActor(actor, 'Somente o Proprietário fecha blocos.');
  if (input.to >= todaySP()) throw Errors.businessRule('Só é possível fechar um bloco depois que ele termina.');
  const a = await analysis(input.granularity);
  if (!a.configured) throw Errors.businessRule('Defina primeiro a data de início da operação.');
  const b = a.blocks.find((x) => x.from === input.from && x.to === input.to);
  if (!b) throw Errors.badRequest('Bloco não encontrado para este período.');
  if (b.closure && !b.closure.diffs.length) throw Errors.conflict('Este bloco já está fechado e nada mudou desde o fechamento.');
  if (b.closure && !(input.notes?.trim().length && input.notes.trim().length >= 3)) throw Errors.badRequest('Para fechar de novo, informe o motivo (o que mudou).');
  const snapshot: Snapshot = {
    faturamento: b.faturamento, entradas: b.entradas, saidas: b.saidas, resultado: b.resultado, caixaAcumulado: b.caixaAcumulado, aReceber: b.aReceber,
    aPagar: b.aPagar, posicao: b.posicao, novasDividas: b.novasDividas, aportes: b.aportes, retiradas: b.retiradas,
  };
  return withTransaction(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO finance_block_closures (granularity, period_from, period_to, snapshot, notes, closed_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [input.granularity, b.from, b.to, JSON.stringify({ ...snapshot, bancoPendentes: b.bancoPendentes, baseVendas: a.salesBasis }), input.notes?.trim() || null, actor.userId]);
    await writeAudit(db, actor.audit, { action: 'finance.block_closed', entity: 'finance_block_closure', entityId: rows[0]!.id, after: { from: b.from, to: b.to, ...snapshot }, metadata: { previous: b.closure?.id ?? null, notes: input.notes ?? null } });
    return { id: rows[0]!.id, ...snapshot };
  });
}
