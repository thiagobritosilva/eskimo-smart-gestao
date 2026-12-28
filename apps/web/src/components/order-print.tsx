import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { formatDate, formatQty } from '../lib/format';
import { formatDocument, type OrderDetail, type OrderLine } from '../lib/purchases';

interface Company { tradeName: string | null; legalName: string | null; document: string | null; address?: string | null; phone?: string | null; city?: string | null }

/** Quantidade como foi pedida: "2 CX" ou "540 UN". */
export function orderedQty(l: OrderLine): string {
  if (l.order_unit === 'CX' && l.order_qty) return `${formatQty(l.order_qty)} CX`;
  return formatQty(l.quantity, l.unit_code);
}
/** Equivalência em unidades para pedidos em caixa: "540 un (270 un/cx)". */
export function unitsHint(l: OrderLine): string | null {
  if (l.order_unit !== 'CX' || !l.units_per_box) return null;
  return `${formatQty(l.quantity)} un (${formatQty(l.units_per_box)} un/cx)`;
}

/** Documento do pedido para imprimir/enviar ao fornecedor. Só aparece na impressão. */
export function OrderPrint({ order: o }: { order: OrderDetail }) {
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<{ 'company.profile': Company }>('/settings'), staleTime: 300_000 });
  const c = settings.data?.['company.profile'];
  const boxes = o.lines.filter((l) => l.order_unit === 'CX').reduce((s, l) => s + Number(l.order_qty ?? 0), 0);
  const units = o.lines.filter((l) => l.order_unit === 'UN').reduce((s, l) => s + Number(l.quantity), 0);
  return (
    <div className="order-print hidden text-[11px] leading-snug text-black print:block">
      <div className="flex items-start justify-between border-b-2 border-black pb-2">
        <div>
          <div className="text-base font-bold">{c?.legalName ?? c?.tradeName ?? ''}</div>
          {c?.tradeName && c?.legalName && <div>{c.tradeName}</div>}
          {c?.document && <div>CNPJ {formatDocument(c.document)}</div>}
          {c?.address && <div>{c.address}</div>}
          {c?.phone && <div>Tel. {c.phone}</div>}
        </div>
        <div className="text-right">
          <div className="text-lg font-bold">PEDIDO DE COMPRA Nº {o.number}</div>
          <div>Emitido em {formatDate(o.order_date)}</div>
          {o.expected_date && <div>Entrega desejada: <b>{formatDate(o.expected_date)}</b></div>}
        </div>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-4 border-b border-black pb-2">
        <div>
          <div className="text-[10px] font-semibold uppercase">Fornecedor</div>
          <div className="font-semibold">{o.supplier_name}</div>
          {o.supplier_document && <div>CNPJ/CPF {formatDocument(o.supplier_document)}</div>}
          {(o.supplier_phone || o.supplier_email) && <div>{[o.supplier_phone, o.supplier_email].filter(Boolean).join(' · ')}</div>}
        </div>
        <div>
          <div className="text-[10px] font-semibold uppercase">Condições</div>
          <div>Pagamento: {o.payment_terms || o.supplier_payment_terms || 'a combinar'}</div>
          <div>Solicitado por: {o.created_by_name ?? '—'}</div>
        </div>
      </div>
      <table className="mt-3 w-full border-collapse">
        <thead>
          <tr className="border-b border-black text-left">
            <th className="py-1 pr-2">Item</th><th className="py-1 pr-2">Código</th><th className="py-1 pr-2">Produto</th>
            <th className="py-1 pr-2 text-right">Quantidade</th><th className="py-1 pr-2 text-right">Em unidades</th>
          </tr>
        </thead>
        <tbody>
          {o.lines.map((l) => (
            <tr key={l.id} className="border-b border-slate-300">
              <td className="py-1 pr-2">{l.line_no}</td>
              <td className="py-1 pr-2 font-mono">{l.internal_code}</td>
              <td className="py-1 pr-2">{l.product_name}</td>
              <td className="py-1 pr-2 text-right font-semibold">{orderedQty(l)}</td>
              <td className="py-1 pr-2 text-right">{unitsHint(l) ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex justify-between">
        <div>{o.lines.length} item(ns){boxes > 0 && ` · ${formatQty(String(boxes))} caixa(s)`}{units > 0 && ` · ${formatQty(String(units))} unidade(s) avulsa(s)`}</div>
      </div>
      {o.notes && <div className="mt-3"><b>Observações:</b> {o.notes}</div>}
      <p className="mt-3 text-[10px]">Quantidades em caixa (CX) consideram a média de unidades por caixa informada. Preços conforme tabela vigente do fornecedor; a conferência é feita pela nota fiscal.</p>
      <div className="mt-10 grid grid-cols-2 gap-10 text-center">
        <div className="border-t border-black pt-1">{c?.tradeName ?? c?.legalName ?? 'Comprador'}</div>
        <div className="border-t border-black pt-1">Fornecedor — de acordo</div>
      </div>
    </div>
  );
}
