import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Printer, ShoppingCart, X } from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { useIsOwner } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney, todayYMD } from '../lib/format';
import { printHtml } from '../lib/print';
import { Alert, Field, Spinner } from './ui';

/** Pedido (pré-venda) do caixa: mercadoria separada, sem pagamento e sem nota; vira venda quando o cliente aprovar. */
export interface PosOrder {
  id: string; number: string; status: 'aberto' | 'vendido' | 'cancelado'; customer_name: string | null; customer_document: string | null; customer_phone: string | null;
  notes: string | null; total_amount: string; created_at: string; expected_payment_date: string | null; sold_at: string | null; cancelled_at: string | null; cancel_reason: string | null;
  sale_id: string | null; sale_number: string | null; sale_status: string | null; fiscal_deferred?: boolean | null; fiscal_status?: string | null; terminal_code: string; terminal_name: string; created_by_name: string;
  items: { line_no: number; product_id: string; name: string; internal_code: string; unit_code: string; quantity: string; unit_price: string; total: string }[];
  company: { name: string | null; tradeName: string | null; document: string | null; address: string | null; city: string | null; phone: string | null };
}
interface OrderRow { id: string; number: string; status: string; customer_name: string | null; total_amount: string; created_at: string; expected_payment_date: string | null; terminal_code: string; created_by_name: string; sale_number: string | null; sale_id: string | null; sale_status: string | null; fiscal_deferred: boolean | null; fiscal_status: string | null; items_count: number }

const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const m2 = (v: string | number) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: string) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const docF = (d: string | null) => !d ? '' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

/** Impressão do pedido para o cliente aprovar (A4) — deixa claro que não é documento fiscal. */
export function printOrder(o: PosOrder) {
  const c = o.company;
  const rows = o.items.map((i) => `<tr><td>${esc(i.internal_code)}</td><td>${esc(i.name)}</td><td class="r">${qty(i.quantity)} ${esc(i.unit_code)}</td><td class="r">R$ ${m2(i.unit_price)}</td><td class="r">R$ ${m2(i.total)}</td></tr>`).join('');
  printHtml(`<!doctype html><html><head><meta charset="utf-8"><title>Pedido ${esc(o.number)}</title><style>
    @page { size: A4 portrait; margin: 12mm; } body { font-family: Arial, sans-serif; font-size: 12px; color: #000; }
    h1 { font-size: 20px; margin: 0; } .muted { color: #444; font-size: 11px; } table { width: 100%; border-collapse: collapse; margin-top: 10px; }
    th, td { border-bottom: 1px solid #999; padding: 5px 4px; text-align: left; } th { font-size: 10px; text-transform: uppercase; background: #f2f2f2; } .r { text-align: right; }
    .box { border: 1px solid #000; padding: 8px; margin-top: 10px; } .tot { font-size: 16px; font-weight: bold; text-align: right; margin-top: 8px; }
    .warn { border: 2px solid #000; padding: 6px; text-align: center; font-weight: bold; margin-top: 14px; } .sig { margin-top: 40px; display: flex; gap: 40px; } .sig div { flex: 1; border-top: 1px solid #000; text-align: center; padding-top: 4px; font-size: 11px; }
  </style></head><body>
    <div style="display:flex;justify-content:space-between;align-items:flex-start">
      <div><b style="font-size:15px">${esc(c.tradeName || c.name || '')}</b>${c.name && c.tradeName && c.name !== c.tradeName ? `<div class="muted">${esc(c.name)}</div>` : ''}
        <div class="muted">${c.document ? `CNPJ ${esc(docF(c.document.replace(/\D/g, '')))} · ` : ''}${esc(c.address)} ${esc(c.city)}${c.phone ? ` · ${esc(c.phone)}` : ''}</div></div>
      <div style="text-align:right"><h1>${o.status === 'vendido' ? 'PEDIDO PAGO' : 'PEDIDO'} Nº ${esc(o.number)}</h1>${o.status === 'vendido' && o.sale_number ? `<div class="muted">Venda nº ${esc(o.sale_number)}</div>` : ''}<div class="muted">${esc(formatDateTime(o.created_at))} · Caixa ${esc(o.terminal_code)} · ${esc(o.created_by_name)}</div></div>
    </div>
    <div class="box"><b>Cliente:</b> ${esc(o.customer_name) || '—'}${o.customer_document ? ` · ${esc(docF(o.customer_document))}` : ''}${o.customer_phone ? ` · ${esc(o.customer_phone)}` : ''}${o.expected_payment_date ? `<div style="margin-top:4px"><b>Previsão de pagamento:</b> ${esc(formatDate(o.expected_payment_date))}</div>` : ''}${o.notes ? `<div style="margin-top:4px"><b>Obs.:</b> ${esc(o.notes)}</div>` : ''}</div>
    <table><thead><tr><th>Código</th><th>Produto</th><th class="r">Qtd</th><th class="r">Preço unit.</th><th class="r">Total</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="tot">Total do pedido: R$ ${m2(o.total_amount)}</div>
    <div class="warn">${o.status === 'vendido'
      ? 'PAGAMENTO RECEBIDO — COMPROVANTE DE PEDIDO, NÃO É DOCUMENTO FISCAL. A nota fiscal é emitida e entregue junto com a mercadoria.'
      : 'PEDIDO PARA APROVAÇÃO DO CLIENTE — NÃO É DOCUMENTO FISCAL. A mercadoria fica separada e é entregue com a nota fiscal na finalização da venda.'}</div>
    <div class="sig"><div>${o.status === 'vendido' ? 'Recebido por (cliente)' : 'Aprovação do cliente (nome e data)'}</div><div>${esc(c.tradeName || c.name || 'Loja')}</div></div>
  </body></html>`);
}

/** Gerar pedido a partir dos itens do caixa: dados do cliente (opcionais) e confirmação. */
export function NewOrderForm({ terminalId, items, initialCustomer, onDone }: {
  terminalId: string; items: { productId: string; quantity: string }[]; initialCustomer?: { name: string; document: string } | null; onDone: (o: PosOrder | null, paid?: boolean) => void;
}) {
  const [f, setF] = useState({ name: initialCustomer?.name ?? '', document: initialCustomer?.document ?? '', phone: '', notes: '', expected: todayYMD() });
  const [key] = useState(() => crypto.randomUUID());
  const [paid, setPaid] = useState(false);
  const m = useMutation({
    mutationFn: (_paid: boolean) => api.post<PosOrder>('/pos/orders', {
      terminalId, idempotencyKey: key, items, customerName: f.name.trim() || null, customerDocument: f.document.replace(/\D/g, '') || null,
      customerPhone: f.phone.trim() || null, notes: f.notes.trim() || null, expectedPaymentDate: f.expected || null,
    }),
    onSuccess: (o, isPaid) => { if (!isPaid) printOrder(o); onDone(o, isPaid); },
  });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(paid); }}>
      <p className="text-sm text-slate-600">O pedido <b>dá baixa no estoque na hora</b> (a mercadoria fica separada) e o valor entra no <b>Financeiro como previsão de entrada</b>. Não é venda: não recebe pagamento e não emite nota. Quando o cliente aprovar, abra <b>Pedidos</b> e passe no caixa — aí sai a venda com a nota.<br /><b>Cliente pagou agora?</b> Use "Cliente pagou — receber agora": o pagamento entra no caixa na hora e a nota fiscal fica <b>pendente para a entrega</b> (Pedidos › Emitir nota).</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Cliente"><input className="input" autoFocus maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Nome (opcional)" /></Field>
        <Field label="Telefone / WhatsApp"><input className="input" maxLength={30} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="CPF / CNPJ (opcional)"><input className="input" inputMode="numeric" value={f.document} onChange={(e) => setF({ ...f, document: e.target.value })} /></Field>
        <Field label="Observação"><input className="input" maxLength={500} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        <Field label="Previsão de pagamento" hint="Entra no Financeiro como previsão de entrada."><input type="date" className="input" min={todayYMD()} value={f.expected} onChange={(e) => setF({ ...f, expected: e.target.value })} /></Field>
      </div>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone(null)}>Voltar</button>
        <button className="btn-secondary" disabled={m.isPending} onClick={() => setPaid(false)}>{m.isPending && !paid ? 'Separando…' : 'Só separar (cliente vai aprovar)'}</button>
        <button className="btn-primary" disabled={m.isPending} onClick={() => setPaid(true)}>{m.isPending && paid ? 'Separando…' : 'Cliente pagou — receber agora'}</button>
      </div>
    </form>
  );
}

/** Lista de pedidos: imprimir, passar no caixa (vira venda) ou cancelar (volta ao estoque). */
export function OrdersList({ onCharge }: { onCharge: (o: PosOrder) => void }) {
  const qc = useQueryClient();
  const owner = useIsOwner(); // cancelar pedido: somente Proprietários
  const [status, setStatus] = useState<'aberto' | 'vendido' | 'cancelado' | 'todos'>('aberto');
  const list = useQuery({ queryKey: ['pos', 'orders', status], queryFn: () => api.get<OrderRow[]>(`/pos/orders?status=${status}`) });
  const [cancelling, setCancelling] = useState<OrderRow | null>(null);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const load = async (id: string) => api.get<PosOrder>(`/pos/orders/${id}`);
  const emit = useMutation({
    mutationFn: (saleId: string) => api.post<{ status: string; sefaz_message?: string | null; last_error?: string | null }>(`/pos/sales/${saleId}/emit-nfce`),
    onSuccess: (d) => { setErr(d.status === 'autorizada' ? null : `Nota não autorizada: ${d.sefaz_message ?? d.last_error ?? d.status}`); void qc.invalidateQueries({ queryKey: ['pos'] }); },
    onError: (e) => setErr(errorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: () => api.post(`/pos/orders/${cancelling!.id}/cancel`, { reason }),
    onSuccess: () => { setCancelling(null); setReason(''); void qc.invalidateQueries({ queryKey: ['pos'] }); },
  });
  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <p className="text-slate-600">{status === 'vendido' ? 'Pedidos pagos: emita a nota na entrega da mercadoria.' : 'Pedidos com mercadoria separada aguardando o cliente.'}</p>
        <select className="input w-auto py-1" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="aberto">Abertos</option><option value="vendido">Vendidos / pagos</option><option value="cancelado">Cancelados</option><option value="todos">Todos</option>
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
                    {o.status === 'aberto' && <button className="btn-primary px-2 py-1 text-xs" onClick={() => void load(o.id).then(onCharge).catch((e) => setErr(errorMessage(e)))}><ShoppingCart className="h-3.5 w-3.5" /> Passar no caixa</button>}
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
