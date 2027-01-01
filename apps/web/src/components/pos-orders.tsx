import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Printer, ShoppingCart, X } from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { useIsOwner } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney, todayYMD } from '../lib/format';
import { printHtml } from '../lib/print';
import { Alert, Field, Spinner } from './ui';
import { ClientPicker, clientNoteName } from './pos-client-picker';
import { printNfce } from './nfce-danfe';

/** Pedido (pré-venda) do caixa: mercadoria separada, sem pagamento e sem nota; vira venda quando o cliente aprovar. */
export interface PosOrder {
  id: string; number: string; status: 'aberto' | 'vendido' | 'cancelado'; customer_name: string | null; customer_document: string | null; customer_phone: string | null;
  notes: string | null; total_amount: string; created_at: string; expected_payment_date: string | null; sold_at: string | null; cancelled_at: string | null; cancel_reason: string | null;
  sale_id: string | null; sale_number: string | null; sale_status: string | null; fiscal_deferred?: boolean | null; fiscal_status?: string | null; terminal_code: string; terminal_name: string; created_by_name: string;
  items: { line_no: number; product_id: string; name: string; internal_code: string; unit_code: string; quantity: string; unit_price: string; total: string }[];
  company: { name: string | null; tradeName: string | null; document: string | null; address: string | null; city: string | null; phone: string | null };
  payments?: { method_name: string; amount: string; change_amount: string }[];
  /** aluguel de carrinho feito junto com o pedido pago (fora da nota fiscal) */
  cartRental?: { cart_code: string; started_on: string; expected_return: string | null; amount: string; freight_amount: string | null; delivered: boolean; cancelled: boolean; installments: { due_date: string; amount: string; settled: string }[] | null } | null;
}
interface OrderRow { id: string; number: string; status: string; customer_name: string | null; total_amount: string; created_at: string; expected_payment_date: string | null; terminal_code: string; created_by_name: string; sale_number: string | null; sale_id: string | null; sale_status: string | null; fiscal_deferred: boolean | null; fiscal_status: string | null; items_count: number }

const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const m2 = (v: string | number) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: string) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const docF = (d: string | null) => !d ? '' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

/** Comprovante do pedido em bobina térmica 80 mm (Elgin i8 e similares) — deixa claro que não é documento fiscal. */
export function printOrder(o: PosOrder) {
  const c = o.company;
  const paid = o.status === 'vendido';
  const qtyItems = o.items.reduce((t, i) => t + Number(i.quantity), 0);
  const items = o.items.map((i) => `<tr><td class="cod">${esc(i.internal_code)}</td><td class="desc">${esc(i.name)}</td><td class="r">${qty(i.quantity)}</td><td>${esc(i.unit_code)}</td><td class="r">${m2(i.unit_price)}</td><td class="r">${m2(i.total)}</td></tr>`).join('');
  const pays = (o.payments ?? []).map((p) => `<tr><td>${esc(p.method_name)}</td><td class="r">R$ ${m2(Number(p.amount) + Number(p.change_amount))}</td></tr>`).join('');
  const change = (o.payments ?? []).reduce((t, p) => t + Number(p.change_amount), 0);
  const k = o.cartRental && !o.cartRental.cancelled ? o.cartRental : null;
  const rentTotal = k ? Number(k.amount) + Number(k.freight_amount ?? 0) : 0;
  const br = (d: string) => d.split('-').reverse().join('/');
  const rentBlock = k ? `<hr><div class="b">ALUGUEL DE CARRINHO ${esc(k.cart_code)}</div>
    <div class="sm">${br(k.started_on)}${k.expected_return && k.expected_return !== k.started_on ? ` a ${br(k.expected_return)}` : ''}${k.delivered ? ' · entrega pela loja' : ' · retirada na loja'}</div>
    <table><tr><td>Aluguel</td><td class="r">R$ ${m2(k.amount)}</td></tr>${Number(k.freight_amount ?? 0) > 0 ? `<tr><td>Frete</td><td class="r">R$ ${m2(k.freight_amount!)}</td></tr>` : ''}
    ${(k.installments ?? []).map((i) => `<tr><td>${Number(i.settled) >= Number(i.amount) ? 'Pago em' : 'A pagar em'} ${br(i.due_date)}</td><td class="r">R$ ${m2(i.amount)}</td></tr>`).join('')}</table>
    <div class="sm">Locação de bem móvel: cobrada à parte, fora da nota fiscal dos produtos (termo de locação assinado).</div>` : '';
  printHtml(`<!doctype html><html><head><meta charset="utf-8"><title>Pedido ${esc(o.number)}</title><style>
    @page { size: 80mm auto; margin: 2mm 3mm; }
    body { font: 11px/1.3 "Times New Roman", Times, serif; width: 72mm; margin: 0; color: #000; }
    .c { text-align: center; } .r { text-align: right; white-space: nowrap; } .b { font-weight: bold; }
    .t { font-size: 14px; font-weight: bold; text-align: center; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; } th { font-size: 10px; text-align: left; border-bottom: 1px solid #000; }
    td { vertical-align: top; padding: 1px; } td.cod { width: 9mm; } td.desc { word-break: break-word; }
    hr { border: 0; border-top: 1px dashed #000; margin: 4px 0; } .sm { font-size: 10px; }
    .nf { border: 1px solid #000; padding: 2px; margin: 4px 0; font-weight: bold; text-align: center; }
    .sig { margin-top: 22px; border-top: 1px solid #000; text-align: center; font-size: 10px; padding-top: 2px; }
  </style></head><body>
    <div class="b">${esc(c.name ?? 'EMPRESA (cadastre em Configurações)')}</div>
    ${c.tradeName && c.tradeName !== c.name ? `<div>${esc(c.tradeName)}</div>` : ''}
    ${c.document ? `<div>CNPJ: ${esc(docF(c.document.replace(/\D/g, '')))}</div>` : ''}
    ${c.address ? `<div>${esc(c.address)}</div>` : ''}
    ${c.city || c.phone ? `<div>${esc([c.city, c.phone].filter(Boolean).join(' - '))}</div>` : ''}
    <div class="t">${paid ? 'PEDIDO PAGO' : 'PEDIDO'} Nº ${esc(o.number)}</div>
    <div class="c sm">${esc(formatDateTime(o.created_at))} · ${esc(o.terminal_name || o.terminal_code)} · ${esc(o.created_by_name)}${paid && o.sale_number ? ` · venda nº ${esc(o.sale_number)}` : ''}</div>
    <div class="nf">NÃO É DOCUMENTO FISCAL</div>
    ${o.customer_name || o.customer_document || o.customer_phone ? `<div><b>Cliente:</b> ${esc(o.customer_name) || '—'}${o.customer_document ? ` · ${esc(docF(o.customer_document))}` : ''}${o.customer_phone ? ` · ${esc(o.customer_phone)}` : ''}</div>` : ''}
    ${o.notes ? `<div><b>Obs.:</b> ${esc(o.notes)}</div>` : ''}
    <table><thead><tr><th>CÓD.</th><th>DESCRIÇÃO</th><th class="r">QT</th><th>UN</th><th class="r">VALOR</th><th class="r">TOTAL</th></tr></thead><tbody>${items}</tbody></table>
    <hr>
    <table>
      <tr><td>Qtd. total de itens</td><td class="r">${qty(String(qtyItems))}</td></tr>
      <tr class="b"><td>${k ? 'PRODUTOS' : 'TOTAL DO PEDIDO'}</td><td class="r">R$ ${m2(o.total_amount)}</td></tr>
      ${k ? `<tr><td>Aluguel do carrinho${Number(k.freight_amount ?? 0) > 0 ? ' + frete' : ''}</td><td class="r">R$ ${m2(rentTotal)}</td></tr><tr class="b"><td>TOTAL (PRODUTOS + ALUGUEL)</td><td class="r">R$ ${m2(Number(o.total_amount) + rentTotal)}</td></tr>` : ''}
      ${pays ? `<tr class="b"><td>FORMA DE PAGAMENTO</td><td class="r">VALOR PAGO</td></tr>${pays}${change > 0 ? `<tr><td>Troco</td><td class="r">R$ ${m2(change)}</td></tr>` : ''}` : ''}
    </table>
    ${rentBlock}
    <hr>
    <div class="c b">${paid ? 'PAGAMENTO RECEBIDO' : 'AGUARDANDO PAGAMENTO'}</div>
    <div class="c sm">${paid ? 'A nota fiscal é emitida e entregue junto com a mercadoria.' : 'Mercadoria separada. A nota fiscal sai na finalização da venda.'}</div>
    <div class="sig">${paid ? 'Recebido por (cliente)' : 'Aprovação do cliente'}</div>
  </body></html>`);
}

/** Gerar pedido a partir dos itens do caixa: dados do cliente (opcionais) e confirmação. */
export function NewOrderForm({ terminalId, items, initialCustomer, onDone }: {
  terminalId: string; items: { productId: string; quantity: string }[]; initialCustomer?: { name: string; document: string } | null; onDone: (o: PosOrder | null, paid?: boolean) => void;
}) {
  const [f, setF] = useState({ name: initialCustomer?.name ?? '', document: initialCustomer?.document ?? '', phone: '', notes: '', expected: todayYMD() });
  const [key] = useState(() => crypto.randomUUID());
  const paid = true; // o caixa só gera pedido PAGO (recebe na hora; nota na entrega)
  const m = useMutation({
    mutationFn: (_paid: boolean) => api.post<PosOrder>('/pos/orders', {
      terminalId, idempotencyKey: key, items, customerName: f.name.trim() || null, customerDocument: f.document.replace(/\D/g, '') || null,
      customerPhone: f.phone.trim() || null, notes: f.notes.trim() || null, expectedPaymentDate: f.expected || null,
    }),
    onSuccess: (o, isPaid) => { if (!isPaid) printOrder(o); onDone(o, isPaid); },
  });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(paid); }}>
      <p className="text-sm text-slate-600">O pedido <b>dá baixa no estoque na hora</b> (mercadoria separada) e o <b>pagamento é recebido agora</b>, entrando no caixa do dia. O cliente leva o comprovante do pedido. A <b>nota fiscal sai na entrega</b>: Pedidos › Emitir nota — a mercadoria não sai sem ela.</p>
      <ClientPicker autoFocus onPick={(c) => setF((v) => ({ ...v, name: clientNoteName(c), document: c.document ?? '', phone: c.phone ?? v.phone }))} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Cliente"><input className="input" maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Nome (opcional)" /></Field>
        <Field label="Telefone / WhatsApp"><input className="input" maxLength={30} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="CPF / CNPJ (opcional)"><input className="input" inputMode="numeric" value={f.document} onChange={(e) => setF({ ...f, document: e.target.value })} /></Field>
        <Field label="Observação"><input className="input" maxLength={500} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      </div>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone(null)}>Voltar</button>
        <button className="btn-primary" disabled={m.isPending}>{m.isPending ? 'Separando…' : 'Gerar pedido e receber o pagamento'}</button>
      </div>
    </form>
  );
}

/** Lista de pedidos: imprimir, passar no caixa (vira venda) ou cancelar (volta ao estoque). */
export function OrdersList({ onCharge }: { onCharge: (o: PosOrder) => void }) {
  const qc = useQueryClient();
  const owner = useIsOwner(); // cancelar pedido: somente Proprietários
  const [status, setStatus] = useState<'aberto' | 'vendido' | 'cancelado' | 'todos'>('vendido');
  const list = useQuery({ queryKey: ['pos', 'orders', status], queryFn: () => api.get<OrderRow[]>(`/pos/orders?status=${status}`) });
  const [cancelling, setCancelling] = useState<OrderRow | null>(null);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const load = async (id: string) => api.get<PosOrder>(`/pos/orders/${id}`);
  const emit = useMutation({
    mutationFn: (saleId: string) => api.post<{ status: string; sefaz_message?: string | null; last_error?: string | null }>(`/pos/sales/${saleId}/emit-nfce`),
    onSuccess: (d, saleId) => {
      setErr(d.status === 'autorizada' ? null : `Nota não autorizada: ${d.sefaz_message ?? d.last_error ?? d.status}`);
      // nota da entrega autorizada: a NFC-e (com o CPF/CNPJ do cliente) sai impressa na hora
      if (d.status === 'autorizada') void api.get<Parameters<typeof printNfce>[0]>(`/pos/sales/${saleId}`).then((r) => (r.fiscal ? printNfce(r) : null)).catch(() => null);
      void qc.invalidateQueries({ queryKey: ['pos'] });
    },
    onError: (e) => setErr(errorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: () => api.post(`/pos/orders/${cancelling!.id}/cancel`, { reason }),
    onSuccess: () => { setCancelling(null); setReason(''); void qc.invalidateQueries({ queryKey: ['pos'] }); },
  });
  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <p className="text-slate-600">{status === 'vendido' ? 'Pedidos pagos: emita a nota na entrega da mercadoria.' : status === 'aberto' ? 'Pedidos com mercadoria separada cujo pagamento não foi concluído: receba o pagamento.' : 'Pedidos.'}</p>
        <select className="input w-auto py-1" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="vendido">Pagos</option><option value="aberto">Aguardando pagamento</option><option value="cancelado">Cancelados</option><option value="todos">Todos</option>
        </select>
      </div>
      {err && <Alert>{err}</Alert>}
      {cancelling && (
        <form className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3" onSubmit={(e) => { e.preventDefault(); cancel.mutate(); }}>
          <div>Cancelar o pedido nº <b>{cancelling.number}</b>? A mercadoria separada volta ao estoque.</div>
          <Field label="Motivo *"><input className="input" autoFocus required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: cliente não aprovou" /></Field>
          {cancel.error && <Alert>{errorMessage(cancel.error)}</Alert>}
          <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setCancelling(null)}>Voltar</button><button className="btn-danger" disabled={cancel.isPending}>Cancelar pedido</button></div>
        </form>
      )}
      {list.isLoading ? <Spinner /> : (
        <div className="max-h-[55vh] overflow-auto rounded-lg border border-slate-200">
          <table className="min-w-full">
            <thead className="sticky top-0 bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-3 py-2 text-left">Nº</th><th className="px-3 py-2 text-left">Cliente</th><th className="px-3 py-2 text-left">Data</th><th className="px-3 py-2 text-right">Total</th><th /></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {list.data?.map((o) => (
                <tr key={o.id}>
                  <td className="px-3 py-2 font-semibold">{o.number}</td>
                  <td className="px-3 py-2">{o.customer_name ?? '—'}<div className="text-xs text-slate-500">{o.items_count} item(ns) · {o.created_by_name}{o.status === 'vendido' ? ` · venda nº ${o.sale_number}` : o.status === 'cancelado' ? ' · cancelado' : ''}</div>
                    {o.status === 'vendido' && o.sale_status !== 'cancelada' && (o.fiscal_status === 'autorizada'
                      ? <span className="rounded bg-emerald-100 px-1.5 text-xs text-emerald-800">nota emitida</span>
                      : o.fiscal_deferred ? <span className="rounded bg-amber-100 px-1.5 text-xs font-semibold text-amber-900">pago · nota pendente{o.fiscal_status === 'rejeitada' ? ' (rejeitada)' : ''}</span> : null)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{formatDateTime(o.created_at)}{o.expected_payment_date && <div className="text-xs text-slate-500">previsão {formatDate(o.expected_payment_date)}</div>}</td>
                  <td className="px-3 py-2 text-right font-semibold">{formatMoney(o.total_amount)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void load(o.id).then(printOrder).catch((e) => setErr(errorMessage(e)))}><Printer className="h-3.5 w-3.5" /> Imprimir</button>
                    {o.status === 'vendido' && o.sale_id && o.sale_status !== 'cancelada' && o.fiscal_deferred && o.fiscal_status !== 'autorizada' && <button className="btn-primary px-2 py-1 text-xs" disabled={emit.isPending} onClick={() => emit.mutate(o.sale_id!)}>{emit.isPending ? 'Emitindo…' : 'Emitir nota (entrega)'}</button>}
                    {o.status === 'aberto' && <button className="btn-primary px-2 py-1 text-xs" onClick={() => void load(o.id).then(onCharge).catch((e) => setErr(errorMessage(e)))}><ShoppingCart className="h-3.5 w-3.5" /> Receber pagamento</button>}
                    {o.status === 'aberto' && owner && <button className="btn-ghost px-2 py-1 text-xs text-red-700" onClick={() => { setCancelling(o); setReason(''); }}><X className="h-3.5 w-3.5" /> Cancelar</button>}
                  </td>
                </tr>
              ))}
              {list.data && !list.data.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-slate-500">Nenhum pedido.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
