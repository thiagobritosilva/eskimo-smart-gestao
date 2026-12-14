import { withTransaction } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { createMovement, type Actor } from './stock.service.js';

/**
 * Correção manual de saldo ("contei X neste local"): compara com o saldo do sistema NO MOMENTO da gravação
 * (produto travado) e lança um "ajuste_inventario" só com a diferença. Nada é editado ou apagado: o saldo
 * anterior, a diferença, o motivo e quem corrigiu ficam na movimentação (imutável).
 */
export async function setQuantity(actor: Actor, input: {
  productId: string; locationId: string; countedQty: string; reason: string; idempotencyKey: string; expiryDate?: string | null;
}) {
  if (!actor.permissions.includes('stock.adjust')) throw Errors.forbidden('Somente Estoquista, Gerente ou Proprietário corrigem a quantidade.');
  const reason = input.reason.trim();
  if (reason.length < 5) throw Errors.badRequest('Explique o motivo da correção (mínimo 5 letras).');
  return withTransaction(async (db) => {
    const p = (await db.query<{ name: string; unit_code: string; tracks_expiry: boolean }>(
      'SELECT name, unit_code, tracks_expiry FROM products WHERE id = $1 FOR UPDATE', [input.productId],
    )).rows[0];
    if (!p) throw Errors.notFound('Produto não encontrado.');
    const loc = (await db.query<{ name: string }>('SELECT name FROM locations WHERE id = $1', [input.locationId])).rows[0];
    if (!loc) throw Errors.notFound('Local não encontrado.');
    const counted = Number(input.countedQty);
    if (!(counted >= 0)) throw Errors.badRequest('Quantidade contada inválida.');
    if (p.unit_code === 'UN' && !Number.isInteger(counted)) throw Errors.badRequest(`"${p.name}" é contado por unidade (número inteiro).`);
    const system = Number((await db.query<{ q: string }>(
      'SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [input.productId, input.locationId],
    )).rows[0]!.q);
    const diff = Math.round((counted - system) * 1000) / 1000;
    if (diff === 0) return { changed: false, system: String(system), counted: String(counted), difference: '0', movement: null };
    if (diff > 0 && p.tracks_expiry && !input.expiryDate) throw Errors.businessRule(`"${p.name}" controla validade: informe a validade da quantidade a mais.`);
    const abs = String(Math.abs(diff));
    const mv = await createMovement(db, actor, {
      type: 'ajuste_inventario',
      reason: `Correção de saldo — ${loc.name}: sistema ${system}, contado ${counted}. ${reason}`.slice(0, 500),
      referenceDoc: 'CORRECAO-SALDO',
      sourceType: 'manual',
      idempotencyKey: input.idempotencyKey,
      lines: [diff < 0
        ? { productId: input.productId, quantity: abs, fromLocationId: input.locationId }
        : { productId: input.productId, quantity: abs, toLocationId: input.locationId, expiryDate: input.expiryDate ?? null }],
    });
    return { changed: true, system: String(system), counted: String(counted), difference: String(diff), movement: mv };
  });
}
