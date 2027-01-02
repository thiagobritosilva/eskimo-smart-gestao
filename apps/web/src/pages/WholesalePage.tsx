import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardList, FileSignature, FileText, Pencil, Plus, Printer, RefreshCw, Trash2, Upload, XCircle } from 'lucide-react';
import clsx from 'clsx';
import { ProductPicker, useStockMode } from '../components/stock';
import type { Product } from '../lib/types';
import { api, errorMessage, qs } from '../lib/api';
import { useIsOwner } from '../lib/auth';
import { firstDayOfMonthYMD, formatDate, formatDateTime, formatMoney, formatQty, todayYMD, toDecimal } from '../lib/format';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { printSaleMirror, type MirrorSale } from '../components/sale-mirror';
import { printSaleOrder } from '../components/sale-order';
import { printCartRentalTerm } from '../components/cart-rental-term';
import { openDanfe } from '../components/danfe';

interface Client {
  id: string; name: string; legal_name: string | null; person_type: 'PJ' | 'PF' | null; document: string | null; ie: string | null; ie_indicator: '1' | '2' | '9' | null;
  street: string | null; street_number: string | null; complement: string | null; district: string | null; city: string | null; uf: string | null; cep: string | null;
  ibge_code: string | null; phone: string | null; email: string | null; contact: string | null; notes: string | null; is_active: boolean; fiscal_ok: boolean; address: string | null;
}
interface Options {
  products: { id: string; internal_code: string; name: string; unit_code: string; sale_price: string | null; fiscal_ok: boolean }[];
  locations: { id: string; code: string; name: string; kind: string; stock: Record<string, string> }[];
  accounts: { id: string; name: string; kind: string }[];
  methods: { code: string; name: string }[];
}
interface SaleRow {
  id: string; number: string; sold_at: string; net_amount: string; status: string; client_name: string | null; client_document: string | null;
  fiscal_status: string | null; nfe_number: string | null; sefaz_message: string | null; last_error: string | null; payment: string | null; a_prazo: boolean | null;
}
interface Fiscal { id: string; status: string; number: string | null; series: string | null; access_key: string | null; sefaz_message: string | null; last_error: string | null; environment: string }
interface SaleDetail {
  id: string; number: string; sold_at: string; gross_amount: string; discount_amount: string; other_amount?: string; net_amount: string; status: string; stock_status: string; stock_pending_reason: string | null;
  operator_name: string | null; cancel_reason: string | null; delivered: boolean | null; client_name: string; legal_name: string | null; client_document: string | null;
  location_code: string | null; location_name: string | null;
  client_ie: string | null; client_ie_indicator: string | null; client_street: string | null; client_number: string | null; client_complement: string | null;
  client_district: string | null; client_city: string | null; client_uf: string | null; client_cep: string | null; client_phone: string | null; client_email: string | null; notes: string | null;
  company: MirrorSale['company'];
  client_id: string; stock_location_id: string | null; method_code: string | null; account_id: string | null; freight_amount: string; payment_term: 'avista' | 'prazo' | null; buyer_presence: '1' | '3' | '9' | null;
  cart_rental: { id: string; cart_id: string; cart_code: string; cart_name?: string | null; cart_number?: number | null; rental_number?: string | null; started_on: string; expected_return: string | null; amount: string; billing_period: string | null; cancelled: boolean; in_nfe?: boolean; installments?: { due_date: string; amount: string }[] | null } | null;
  replaces_sale_id: string | null; replaces_number: string | null; replaced_by_id: string | null; replaced_by_number: string | null;
  items: { line_no: number; product_id: string | null; external_code: string; description: string; unit: string; quantity: string; unit_price: string; net_amount: string }[];
  installments: { due_date: string; amount: string; settled: string; method_name: string | null; title_status: string }[];
  fiscal: Fiscal | null;
}

const FISCAL: Record<string, { label: string; cls: string }> = {
  pendente: { label: 'NF-e pendente', cls: 'bg-amber-100 text-amber-900' },
  autorizada: { label: 'NF-e autorizada', cls: 'bg-emerald-100 text-emerald-800' },
  rejeitada: { label: 'NF-e rejeitada', cls: 'bg-red-100 text-red-700' },
  cancelada: { label: 'NF-e cancelada', cls: 'bg-slate-200 text-slate-600' },
};
const fmtDoc = (d: string | null) => !d ? '' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
/** pesquisa sem acento/maiúsculas; números (CNPJ/CPF) com ou sem pontuação */
const norm = (v: string) => v.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
function matches(q: string, fields: (string | null | undefined)[]) {
  const t = norm(q.trim());
  if (!t) return true;
  const d = q.replace(/\D/g, '');
  return fields.some((f) => !!f && (norm(f).includes(t) || (d.length >= 3 && f.replace(/\D/g, '').includes(d))));
}

/** Seletor de cliente com pesquisa (nome, razão social, CNPJ/CPF, bairro). Enter escolhe o primeiro. */
function ClientPicker({ clients, value, onChange }: { clients: Client[]; value: string; onChange: (id: string) => void }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const selected = clients.find((c) => c.id === value);
  const results = clients.filter((c) => matches(q, [c.name, c.legal_name, c.document, c.district, c.city])).slice(0, 40);
  return (
    <div className="relative">
      <input
        className="input"
        placeholder="Pesquisar cliente por nome, razão social ou CNPJ/CPF"
        value={open ? q : selected ? `${selected.name}${selected.document ? ` — ${fmtDoc(selected.document)}` : ''}` : q}
        onFocus={() => { setOpen(true); setQ(''); }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (results[0]) { onChange(results[0].id); setOpen(false); (e.target as HTMLInputElement).blur(); } } }}
      />
      {open && (
        <ul className="absolute z-50 mt-1 max-h-72 w-full overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
          {results.map((c) => (
            <li key={c.id}>
              <button type="button" className={clsx('w-full px-3 py-2 text-left text-sm hover:bg-brand-50', c.id === value && 'bg-brand-50')}
                onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(c.id); setOpen(false); }}>
                <div className="font-medium">{c.name}{!c.fiscal_ok && <span className="ml-2 text-xs font-normal text-amber-700">faltam dados fiscais</span>}</div>
                <div className="text-xs text-slate-500">{[c.legal_name && c.legal_name !== c.name ? c.legal_name : null, fmtDoc(c.document), c.district].filter(Boolean).join(' · ')}</div>
              </button>
            </li>
          ))}
          {!results.length && <li className="px-3 py-2 text-sm text-slate-500">Nenhum cliente encontrado. Use "+ Cliente" para cadastrar.</li>}
          {results.length === 40 && <li className="px-3 py-1 text-xs text-slate-400">Mostrando os 40 primeiros — refine a pesquisa.</li>}
        </ul>
      )}
    </div>
  );
}

const cents = (v: string) => Math.round(Number(toDecimal(v) || 0) * 100);
const brl = (c: number) => (c / 100).toFixed(2);
const addDays = (n: number) => { const d = new Date(`${todayYMD()}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
type Tab = 'vendas' | 'clientes';

/** Pedido começado em Carrinhos › Alugar: cliente já cadastrado, carrinho, datas, aluguel e frete. */
export interface WholesalePrefill {
  clientId?: string | null; delivered: boolean; freight: string; rental: { cartId: string; startedOn: string; expectedReturn: string; amount: string } | null;
  /** vindo do caixa: produtos já bipados, CPF/CNPJ do cliente (seleciona o cadastro) e a conta do caixa para a entrada/à vista */
  items?: { productId: string; quantity: string }[]; clientDocument?: string | null; accountId?: string | null;
}

export function WholesalePage() {
  const [params, setParams] = useSearchParams();
  const routerLoc = useLocation();
  const navigate = useNavigate();
  const [prefill, setPrefill] = useState<WholesalePrefill | null>(null);
  useEffect(() => {
    const p = (routerLoc.state as { wholesalePrefill?: WholesalePrefill } | null)?.wholesalePrefill;
    if (p) { setPrefill(p); navigate(routerLoc.pathname + routerLoc.search, { replace: true, state: null }); }
  }, [routerLoc.state, routerLoc.pathname, routerLoc.search, navigate]);
  const tab = (params.get('aba') as Tab) || 'vendas';
  const [newSale, setNewSale] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [editSale, setEditSale] = useState<SaleDetail | null>(null);
  return (
    <>
      <PageHeader title="Vendas a clientes" subtitle="Venda para clientes de freezer e carrinho, feita pelo escritório (fora do caixa): baixa o estoque, gera a conta a receber e emite a NF-e."
        actions={<button className="btn-primary" onClick={() => setNewSale(true)}><Plus className="h-4 w-4" /> Nova venda</button>} />
      <div className="mb-5 flex gap-1 overflow-x-auto border-b border-slate-200">
        {([['vendas', 'Vendas'], ['clientes', 'Clientes']] as [Tab, string][]).map(([k, l]) => (
          <button key={k} onClick={() => setParams({ aba: k })} className={clsx('-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium', tab === k ? 'border-brand-600 text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-700')}>{l}</button>
        ))}
      </div>
      {tab === 'vendas' ? <Sales onOpen={setDetail} /> : <Clients />}
      <Modal open={newSale} size="xl" title="Nova venda a cliente" dismissible={false} onClose={() => setNewSale(false)}>
        {newSale && <SaleForm onDone={(id) => { setNewSale(false); setDetail(id); }} />}
      </Modal>
      <Modal open={!!prefill} size="xl" title="Pedido com aluguel de carrinho" dismissible={false} onClose={() => setPrefill(null)}>
        {prefill && <SaleForm prefill={prefill} onDone={(id) => { setPrefill(null); setDetail(id); }} />}
      </Modal>
      <Modal open={!!detail} size="lg" title="Venda a cliente" onClose={() => setDetail(null)}>
        {detail && <SaleView id={detail} onOpen={setDetail} onEdit={(sd) => { setDetail(null); setEditSale(sd); }} />}
      </Modal>
      <Modal open={!!editSale} size="xl" title={`Alterar venda nº ${editSale?.number ?? ''}`} dismissible={false} onClose={() => setEditSale(null)}>
        {editSale && <SaleForm edit={editSale} onDone={(id) => { setEditSale(null); setDetail(id); }} />}
      </Modal>
    </>
  );
}

function FiscalBadge({ status }: { status: string | null }) {
  if (!status) return <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800">Só espelho · NF-e não emitida</span>;
  const f = FISCAL[status] ?? { label: status, cls: 'bg-slate-100' };
  return <span className={clsx('rounded-full px-2 py-0.5 text-xs font-medium', f.cls)}>{f.label}</span>;
}

// ------------------------------------------------------------------ lista de vendas
function Sales({ onOpen }: { onOpen: (id: string) => void }) {
  const [from, setFrom] = useState(firstDayOfMonthYMD());
  const [to, setTo] = useState(todayYMD());
  const [search, setSearch] = useState('');
  const q = useQuery({ queryKey: ['wholesale', 'sales', from, to], queryFn: () => api.get<SaleRow[]>(`/wholesale/sales${qs({ from, to })}`) });
  const rows = (q.data ?? []).filter((s) => matches(search, [s.client_name, s.client_document, s.number]));
  const active = rows.filter((s) => s.status !== 'cancelada');
  const total = active.reduce((t, s) => t + Number(s.net_amount), 0);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="De"><input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Até"><input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Field label="Cliente (nome, CNPJ/CPF ou nº da venda)"><input className="input w-72" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Pesquisar…" /></Field>
        <div className="ml-auto text-sm text-slate-600">{active.length} venda(s) · <strong>{formatMoney(total)}</strong></div>
      </div>
      {q.isLoading ? <Spinner /> : !rows.length ? <div className="card p-6 text-center text-sm text-slate-500">{q.data?.length ? 'Nenhuma venda encontrada para essa pesquisa.' : 'Nenhuma venda a cliente no período.'}</div> : (
        <div className="card divide-y divide-slate-100">
          {rows.map((s) => (
            <button key={s.id} onClick={() => onOpen(s.id)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left text-sm hover:bg-slate-50">
              <span className="w-16 font-mono text-slate-500">nº {s.number}</span>
              <span className="min-w-[10rem] flex-1"><strong className={clsx(s.status === 'cancelada' && 'line-through')}>{s.client_name}</strong>
                <span className="block text-xs text-slate-500">{formatDateTime(s.sold_at)} · {s.payment}{s.a_prazo ? ' · a prazo' : ' · à vista'}</span></span>
              {s.status === 'cancelada' && <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">Venda cancelada</span>}
              <FiscalBadge status={s.fiscal_status} />
              <span className="w-24 text-right font-semibold">{formatMoney(s.net_amount)}</span>
              {s.fiscal_status === 'rejeitada' && <span className="w-full text-xs text-red-700">{s.last_error || s.sefaz_message}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ detalhe
export function SaleView({ id, onEdit, onOpen }: { id: string; onEdit?: (s: SaleDetail) => void; onOpen: (id: string) => void }) {
  const qc = useQueryClient();
  const isOwner = useIsOwner();
  const q = useQuery({ queryKey: ['wholesale', 'sale', id], queryFn: () => api.get<SaleDetail>(`/wholesale/sales/${id}`) });
  const [cancel, setCancel] = useState(false);
  const [reason, setReason] = useState('');
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['wholesale'] }); };
  const retry = useMutation({ mutationFn: () => api.post(`/fiscal/documents/${q.data!.fiscal!.id}/retry`), onSettled: refresh });
  const emit = useMutation({ mutationFn: () => api.post(`/wholesale/sales/${id}/emit-nfe`), onSettled: refresh });
  // não-Proprietário: cancela com a senha do Proprietário digitada aqui (não troca o usuário logado)
  const owners = useQuery({ queryKey: ['pos', 'owners'], queryFn: () => api.get<{ id: string; name: string }[]>('/pos/owners'), enabled: !isOwner && cancel });
  const [ownerId, setOwnerId] = useState('');
  const [ownerPwd, setOwnerPwd] = useState('');
  const doCancel = useMutation({ mutationFn: () => api.post(`/wholesale/sales/${id}/cancel`, isOwner ? { reason: reason.trim() } : { reason: reason.trim(), ownerId, ownerPassword: ownerPwd }),
    onSuccess: () => { setCancel(false); setOwnerPwd(''); refresh(); }, onError: () => setOwnerPwd('') });
  if (q.isLoading || !q.data) return <Spinner />;
  const s = q.data;
  const f = s.fiscal;
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-lg font-semibold">Venda nº {s.number} — {s.legal_name || s.client_name}</div>
          <div className="text-slate-500">{fmtDoc(s.client_document)} · {formatDateTime(s.sold_at)} · por {s.operator_name}</div>
          <div className="text-slate-500">Saiu de: {s.location_code} — {s.location_name} · {s.delivered ? 'entregue pela loja' : 'retirado pelo cliente'}</div>
        </div>
        <div className="text-right">
          {s.status === 'cancelada' && <div className="mb-1 rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">Venda cancelada: {s.cancel_reason}</div>}
          <FiscalBadge status={f?.status ?? null} />
        </div>
      </div>
      {s.replaces_sale_id && <div className="text-xs text-slate-500">Esta venda substitui a venda nº <button className="underline" onClick={() => onOpen(s.replaces_sale_id!)}>{s.replaces_number}</button> (alterada).</div>}
      {s.replaced_by_id && <Alert kind="info">Venda alterada: substituída pela venda nº <button className="font-semibold underline" onClick={() => onOpen(s.replaced_by_id!)}>{s.replaced_by_number}</button>.</Alert>}
      {s.stock_status === 'pendente' && <Alert kind="warning">Estoque não baixado: {s.stock_pending_reason}</Alert>}
      <table className="w-full text-left">
        <thead className="text-xs uppercase text-slate-500"><tr><th className="py-1">Produto</th><th className="text-right">Qtd</th><th className="text-right">Preço</th><th className="text-right">Total</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {s.items.map((i) => <tr key={i.line_no}><td className="py-1">{i.description}</td><td className="text-right">{Number(i.quantity)} {i.unit}</td><td className="text-right">{formatMoney(i.unit_price)}</td><td className="text-right">{formatMoney(i.net_amount)}</td></tr>)}
        </tbody>
        <tfoot>
          {Number(s.discount_amount) > 0 && <tr><td colSpan={3} className="text-right text-slate-500">Desconto</td><td className="text-right">−{formatMoney(s.discount_amount)}</td></tr>}
          {Number(s.freight_amount) > 0 && <tr><td colSpan={3} className="text-right text-slate-500">Frete</td><td className="text-right">+{formatMoney(s.freight_amount)}</td></tr>}
          {Number(s.other_amount ?? 0) > 0 && <tr><td colSpan={3} className="text-right text-slate-500">{`Outras despesas — carrinho ${s.cart_rental?.cart_code ?? ''} (${s.cart_rental ? formatDate(s.cart_rental.started_on) : ''})`}</td><td className="text-right">+{formatMoney(s.other_amount!)}</td></tr>}
          <tr className="font-semibold"><td colSpan={3} className="pt-1 text-right">Total</td><td className="pt-1 text-right">{formatMoney(s.net_amount)}</td></tr>
          {s.cart_rental && !s.cart_rental.in_nfe && <tr><td colSpan={3} className="text-right text-slate-500">Aluguel do carrinho {s.cart_rental.cart_code} ({formatDate(s.cart_rental.started_on)}{s.cart_rental.expected_return && s.cart_rental.expected_return !== s.cart_rental.started_on ? ` a ${formatDate(s.cart_rental.expected_return)}` : ''}){s.cart_rental.cancelled ? ' — cancelado' : ' — fora da NF-e'}</td><td className={`text-right ${s.cart_rental.cancelled ? 'line-through text-slate-400' : ''}`}>{formatMoney(s.cart_rental.amount)}</td></tr>}
        </tfoot>
      </table>
      <div>
        <div className="mb-1 text-xs font-semibold uppercase text-slate-500">Recebimento ({s.installments[0]?.method_name})</div>
        {(() => {
          // boletos ao cliente: parte da venda + parte do aluguel com o mesmo vencimento
          const rent = s.cart_rental && !s.cart_rental.cancelled ? s.cart_rental.installments ?? [] : [];
          const dates = [...new Set([...s.installments.map((i) => i.due_date), ...rent.map((r) => r.due_date)])].sort();
          return dates.map((d, n) => {
            const i = s.installments.find((x) => x.due_date === d);
            const rp = rent.find((x) => x.due_date === d);
            const total = Number(i?.amount ?? 0) + Number(rp?.amount ?? 0);
            return (
              <div key={d} className="flex justify-between border-b border-slate-100 py-1">
                <span>{dates.length > 1 ? `Parcela ${n + 1} · ` : ''}vence {formatDate(d)}</span>
                <span className="text-right">
                  <b>{formatMoney(total.toFixed(2))}</b>
                  {rp && <span className="text-xs text-slate-500"> (venda {formatMoney(i?.amount ?? '0')} + aluguel {formatMoney(rp.amount)})</span>}
                  {i && <>{' · '}{i.title_status === 'cancelado' ? 'cancelado' : Number(i.settled) >= Number(i.amount) ? 'recebido' : 'em aberto'}</>}
                </span>
              </div>
            );
          });
        })()}
      </div>
      <div className="flex flex-wrap gap-2">
        <button className="btn-secondary" onClick={() => printSaleMirror(s as unknown as MirrorSale)}><Printer className="h-4 w-4" /> Imprimir espelho da nota (cliente)</button>
        <button className="btn-secondary" onClick={() => printSaleOrder(s as unknown as MirrorSale)}><ClipboardList className="h-4 w-4" /> Imprimir pedido (sem valor fiscal)</button>
        {s.cart_rental && !s.cart_rental.cancelled && <button className="btn-secondary" onClick={() => printCartRentalTerm(s as unknown as MirrorSale)}><FileSignature className="h-4 w-4" /> Termo de locação do carrinho</button>}
        {isOwner && s.status !== 'cancelada' && !f && <button className="btn-secondary" disabled={emit.isPending} onClick={() => emit.mutate()}><FileText className="h-4 w-4" /> {emit.isPending ? 'Emitindo…' : 'Emitir NF-e'}</button>}
      </div>
      {emit.isError && <Alert>{errorMessage(emit.error)}</Alert>}
      {f && (
        <div className="rounded-lg border border-slate-200 p-3">
          <div className="font-medium">NF-e {f.number ? `nº ${f.number} série ${f.series}` : ''} {f.environment === 'homologacao' && <span className="text-xs text-amber-700">(homologação — sem valor fiscal)</span>}</div>
          {f.access_key && <div className="break-all font-mono text-xs text-slate-500">{f.access_key}</div>}
          {(f.status === 'rejeitada' || f.status === 'pendente') && (f.last_error || f.sefaz_message) && <div className="mt-1 text-xs text-red-700">{f.last_error || f.sefaz_message}</div>}
          <div className="mt-2 flex flex-wrap gap-2">
            {(f.status === 'autorizada' || f.status === 'cancelada') && <button className="btn-secondary" onClick={() => void openDanfe(f.id, f.status === 'cancelada')}><Printer className="h-4 w-4" /> DANFE (imprimir / PDF)</button>}
            {(f.status === 'autorizada' || f.status === 'cancelada') && <a className="btn-ghost" href={`/api/fiscal/documents/${f.id}/danfe`} target="_blank" rel="noreferrer"><FileText className="h-4 w-4" /> DANFE modelo Focus</a>}
            {isOwner && (f.status === 'autorizada' || f.status === 'cancelada') && <a className="btn-secondary" href={`/api/fiscal/documents/${f.id}/xml`} download><FileText className="h-4 w-4" /> XML</a>}
            {isOwner && (f.status === 'rejeitada' || f.status === 'pendente') && s.status !== 'cancelada' && (
              <button className="btn-secondary" disabled={retry.isPending} onClick={() => retry.mutate()}><RefreshCw className="h-4 w-4" /> Reenviar nota</button>
            )}
          </div>
          {retry.isError && <div className="mt-2"><Alert>{errorMessage(retry.error)}</Alert></div>}
        </div>
      )}
      {s.status !== 'cancelada' && (
        !cancel ? (
          <div className="flex flex-wrap gap-2">
            {isOwner && onEdit && <button className="btn-secondary" onClick={() => onEdit(s)}><Pencil className="h-4 w-4" /> Alterar venda</button>}
            <button className="btn-ghost text-red-700" onClick={() => setCancel(true)}><XCircle className="h-4 w-4" /> Cancelar venda</button>
          </div>
        ) : (
          <div className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3">
            <p className="text-xs text-red-800">O cancelamento devolve o estoque, estorna o recebimento e cancela a NF-e na SEFAZ (prazo legal: em regra até 24 horas da autorização). Depois disso, use nota de devolução.</p>
            <Field label="Motivo (mínimo 15 caracteres, vai para a SEFAZ)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={255} /></Field>
            {!isOwner && (
              <div className="grid gap-2 sm:grid-cols-2" data-owner-auth>
                <Field label="Proprietário que autoriza *"><select className="input" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}><option value="">Selecione…</option>{owners.data?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>
                <Field label="Senha do Proprietário *"><input type="password" className="input" autoComplete="off" value={ownerPwd} onChange={(e) => setOwnerPwd(e.target.value)} /></Field>
              </div>
            )}
            {doCancel.isError && <Alert>{errorMessage(doCancel.error)}</Alert>}
            <div className="flex gap-2">
              <button className="btn-danger" disabled={reason.trim().length < 15 || doCancel.isPending || (!isOwner && (!ownerId || !ownerPwd))} onClick={() => doCancel.mutate()}>Confirmar cancelamento</button>
              <button className="btn-ghost" onClick={() => setCancel(false)}>Voltar</button>
            </div>
          </div>
        )
      )}
    </div>
  );
}

// ------------------------------------------------------------------ nova venda
interface Line { productId: string; quantity: string; unitPrice: string }
export function SaleForm({ onDone, edit, prefill }: { onDone: (id: string) => void; edit?: SaleDetail; prefill?: WholesalePrefill }) {
  const centralMain = !!useStockMode().data?.centralMain;
  // alteração: começa com os dados da venda original
  const fromDec = (v: string) => (Number(v) ? String(Number(v)).replace('.', ',') : '');
  const editPrazo = !!edit && (edit.payment_term ? edit.payment_term === 'prazo' : edit.installments.length > 1 || (edit.installments[0] && edit.installments[0].due_date > edit.sold_at.slice(0, 10)));
  const qc = useQueryClient();
  const opts = useQuery({ queryKey: ['wholesale', 'options'], queryFn: () => api.get<Options>('/wholesale/options') });
  const clients = useQuery({ queryKey: ['wholesale', 'clients'], queryFn: () => api.get<Client[]>('/wholesale/clients') });
  const [key] = useState(() => crypto.randomUUID());
  const [clientId, setClientId] = useState(edit?.client_id ?? prefill?.clientId ?? '');
  // do caixa: seleciona o cliente pelo CPF/CNPJ informado, se já estiver cadastrado
  useEffect(() => {
    const doc = (prefill?.clientDocument ?? '').replace(/\D/g, '');
    if (clientId || !doc || !clients.data) return;
    const c = clients.data.find((x) => (x.document ?? '') === doc);
    if (c) setClientId(c.id);
  }, [clients.data, prefill?.clientDocument, clientId]);
  const [newClient, setNewClient] = useState(false);
  const [lines, setLines] = useState<Line[]>(edit ? edit.items.filter((i) => i.product_id).map((i) => ({ productId: i.product_id!, quantity: fromDec(i.quantity), unitPrice: fromDec(i.unit_price) }))
    : prefill?.items?.length ? prefill.items.map((i) => ({ productId: i.productId, quantity: fromDec(i.quantity), unitPrice: '' })) : [{ productId: '', quantity: '', unitPrice: '' }]);
  const [discount, setDiscount] = useState(edit ? fromDec(edit.discount_amount) : '');
  const [locationId, setLocationId] = useState(edit?.stock_location_id ?? '');
  const [delivered, setDelivered] = useState(edit?.delivered ?? prefill?.delivered ?? true);
  // como o cliente fez o pedido (indicador de presença da NF-e)
  const [presence, setPresence] = useState<'1' | '3' | '9'>(edit?.buyer_presence ?? ((edit?.delivered ?? prefill?.delivered ?? true) ? '3' : '1'));
  const [mode, setMode] = useState<'avista' | 'prazo'>(editPrazo ? 'prazo' : 'avista');
  const [methodCode, setMethodCode] = useState(edit?.method_code ?? 'pix');
  const [accountId, setAccountId] = useState(edit?.account_id ?? prefill?.accountId ?? '');
  // entrada: a 1ª parcela (hoje) é recebida agora — ex.: 50% no Pix hoje e 50% na retirada do carrinho
  const [entry, setEntry] = useState(false);
  const [entryMethod, setEntryMethod] = useState('pix');
  const [entryAccount, setEntryAccount] = useState(prefill?.accountId ?? '');
  const [parts, setParts] = useState<{ dueDate: string; amount: string }[]>(() => {
    if (!editPrazo) return [{ dueDate: addDays(30), amount: '' }];
    // parcela = parte da venda + parte do aluguel com o mesmo vencimento (boleto único ao cliente)
    const byDate = new Map<string, number>();
    const add = (d: string, a: string) => byDate.set(d, (byDate.get(d) ?? 0) + Math.round(Number(a) * 100));
    edit!.installments.forEach((i) => add(i.due_date, i.amount));
    if (edit!.cart_rental && !edit!.cart_rental.cancelled) (edit!.cart_rental.installments ?? []).forEach((i) => add(i.due_date, i.amount));
    return [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, c]) => ({ dueDate: d, amount: fromDec((c / 100).toFixed(2)) }));
  });
  const [notes, setNotes] = useState(edit?.notes ?? '');
  const [emitNow, setEmitNow] = useState(true); // false = só registra e gera o espelho (emitir a NF-e depois)
  const [freight, setFreight] = useState(edit ? fromDec(edit.freight_amount ?? '0') : prefill?.freight ?? '');
  // aluguel de carrinho junto com a venda (fora da NF-e)
  const er = edit?.cart_rental && !edit.cart_rental.cancelled ? edit.cart_rental : null;
  const [rentOn, setRentOn] = useState(!!er || !!prefill?.rental || (!!prefill && !edit));
  const pr = prefill?.rental;
  const [rent, setRent] = useState(pr
    ? { cartId: pr.cartId, startedOn: pr.startedOn, expectedReturn: pr.expectedReturn && pr.expectedReturn !== pr.startedOn ? pr.expectedReturn : '', amount: pr.amount, inNfe: true }
    : { cartId: er?.cart_id ?? '', startedOn: er?.started_on ?? todayYMD(), expectedReturn: er && er.expected_return !== er.started_on ? er.expected_return ?? '' : '', amount: er ? fromDec(er.amount) : '', inNfe: er ? !!er.in_nfe : true });
  const rentUntil = rent.expectedReturn && rent.expectedReturn >= rent.startedOn ? rent.expectedReturn : rent.startedOn;
  const freeCarts = useQuery({
    queryKey: ['carts', 'availability', rent.startedOn, rentUntil], enabled: rentOn && !!rent.startedOn,
    queryFn: () => api.get<{ id: string; code: string; name: string; conflict: { renter_name: string } | null }[]>(`/carts/availability?from=${rent.startedOn}&to=${rentUntil}`),
  });
  const [reason, setReason] = useState('');
  const o = opts.data;
  // Pix/cartão nunca entram numa gaveta (conta do tipo caixa): ali só dinheiro — senão o fechamento do caixa acusa "falta"
  const accFor = (method: string) => (o?.accounts ?? []).filter((a) => method === 'dinheiro' || a.kind !== 'caixa');
  const okAcc = (method: string, id: string) => (accFor(method).some((a) => a.id === id) ? id : '');
  const prodById = useMemo(() => new Map((o?.products ?? []).map((p) => [p.id, p])), [o]);
  const loc = o?.locations.find((l) => l.id === (locationId || o?.locations[0]?.id));
  const client = clients.data?.find((c) => c.id === clientId);
  const lineCents = (l: Line) => Math.round(Number(toDecimal(l.quantity) || 0) * cents(l.unitPrice || (prodById.get(l.productId)?.sale_price ?? '0').replace('.', ',')));
  const gross = lines.reduce((t, l) => t + lineCents(l), 0);
  const rentAll = rentOn ? cents(rent.amount) : 0;
  const otherC = rent.inNfe ? rentAll : 0; // aluguel na NF-e como outras despesas acessórias
  const net = Math.max(gross - cents(discount), 0) + cents(freight) + otherC; // total da NF-e (frete + outras despesas)
  const rentCents = rent.inNfe ? 0 : rentAll; // aluguel cobrado à parte (fora da NF-e)
  const partsSum = parts.reduce((t, p) => t + cents(p.amount), 0);
  const toReceive = net + rentCents; // os boletos cobrem a venda (com frete) + o aluguel do carrinho
  const split = (n: number, total = toReceive) => {
    const each = Math.floor(total / n);
    setParts((cur) => Array.from({ length: n }, (_, i) => ({ dueDate: cur[i]?.dueDate || addDays(30 * (i + 1)), amount: brl(i === n - 1 ? total - each * (n - 1) : each).replace('.', ',') })));
  };
  // total mudou (produto, desconto, frete ou aluguel): refaz as parcelas mantendo quantidade e vencimentos
  const firstTotal = useRef(true);
  useEffect(() => {
    if (firstTotal.current) { firstTotal.current = false; return; }
    if (mode === 'prazo') split(parts.length || 1, toReceive);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toReceive]);
  const save = useMutation({
    mutationFn: () => {
      const sale = {
        idempotencyKey: key, clientId, delivered, notes: notes.trim() || null,
        stockLocationId: loc?.id ?? null, discount: discount.trim() ? toDecimal(discount) : null,
        items: lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, quantity: toDecimal(l.quantity), unitPrice: l.unitPrice.trim() ? toDecimal(l.unitPrice) : null })),
        payment: mode === 'avista' ? { mode, methodCode, accountId: okAcc(methodCode, accountId) } : { mode, methodCode, installments: parts.map((p) => ({ dueDate: p.dueDate, amount: toDecimal(p.amount) })), downPayment: entry ? { accountId: okAcc(entryMethod, entryAccount), methodCode: entryMethod } : null },
        freight: freight.trim() ? toDecimal(freight) : null,
        emitNfe: emitNow,
        buyerPresence: presence,
        cartRental: rentOn ? { cartId: rent.cartId, startedOn: rent.startedOn, expectedReturn: rent.expectedReturn || null, amount: toDecimal(rent.amount), billingPeriod: 'diaria', inNfe: rent.inNfe } : null,
      };
      return edit ? api.post<SaleDetail>(`/wholesale/sales/${edit.id}/replace`, { reason: reason.trim(), sale }) : api.post<SaleDetail>('/wholesale/sales', sale);
    },
    onSuccess: (s) => { void qc.invalidateQueries({ queryKey: ['wholesale'] }); onDone(s.id); },
  });
  if (opts.isLoading || clients.isLoading || !o) return <Spinner />;
  const entryOk = !entry || (!!entryAccount && parts.length >= 2 && parts[0]?.dueDate === todayYMD());
  const prazoOk = mode === 'avista' || (partsSum === toReceive && parts.every((p) => !!p.dueDate && p.dueDate >= todayYMD()) && entryOk);
  const rentOk = !rentOn || (!!rent.cartId && rent.amount.trim() !== '' && rentAll >= 0); // 0 = cortesia
  const canSave = clientId && lines.some((l) => l.productId && Number(toDecimal(l.quantity)) > 0) && net > 0 && (mode === 'prazo' || okAcc(methodCode, accountId)) && (!entry || okAcc(entryMethod, entryAccount)) && prazoOk && rentOk && !save.isPending && (!edit || reason.trim().length >= 5);
  const submit = (e: FormEvent) => { e.preventDefault(); if (canSave) save.mutate(); };
  return (
    <>
    <form onSubmit={submit} className="space-y-5 text-sm">
      <section className="space-y-2">
        <div className="flex items-end gap-2">
          <Field label="Cliente">
            <div className="min-w-[18rem] sm:min-w-[26rem]"><ClientPicker clients={(clients.data ?? []).filter((c) => c.is_active)} value={clientId} onChange={setClientId} /></div>
          </Field>
          <button type="button" className="btn-secondary" onClick={() => setNewClient(true)}><Plus className="h-4 w-4" /> Cliente</button>
        </div>
        {client && !client.fiscal_ok && <Alert kind="warning">Cadastro de "{client.name}" incompleto para NF-e (CNPJ/CPF, endereço completo e IE, se contribuinte). A venda é registrada, mas a nota só sai depois de completar o cadastro na aba Clientes.</Alert>}
      </section>

      <section>
        <div className="mb-1 text-xs font-semibold uppercase text-slate-500">Produtos</div>
        <div className="space-y-2">
          {lines.map((l, i) => {
            const p = prodById.get(l.productId);
            // na alteração, o que a venda original tirou deste local volta ao estoque antes da nova baixa
            const back = edit && p && loc && edit.stock_location_id === loc.id && edit.status !== 'cancelada' ? edit.items.filter((i) => i.product_id === p.id).reduce((t, i) => t + Number(i.quantity), 0) : 0;
            const avail = p && loc ? Number(loc.stock[p.id] ?? 0) + back : null;
            const set = (patch: Partial<Line>) => setLines(lines.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div key={i} className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 p-2">
                <Field label="Produto">
<div className="min-w-[16rem] sm:min-w-[22rem]"><ProductPicker products={o.products as unknown as Product[]} value={l.productId} onChange={(id) => set({ productId: id, unitPrice: '' })} placeholder="Pesquisar produto (nome, código ou código de barras)" /></div>
                </Field>
                <Field label={`Qtd${p ? ` (${p.unit_code})` : ''}`}><input className="input w-24" inputMode="decimal" value={l.quantity} onChange={(e) => set({ quantity: e.target.value })} /></Field>
                <Field label="Preço unit."><input className="input w-28" inputMode="decimal" placeholder={p?.sale_price ? p.sale_price.replace('.', ',') : ''} value={l.unitPrice} onChange={(e) => set({ unitPrice: e.target.value })} /></Field>
                <div className="pb-2 text-right">
                  <div className="font-medium">{formatMoney(lineCents(l) / 100)}</div>
                  {avail !== null && <div className={clsx('text-xs', avail < Number(toDecimal(l.quantity) || 0) ? 'text-red-700' : 'text-slate-500')}>saldo em {loc!.code}: {avail}</div>}
                  {p && !p.fiscal_ok && <div className="text-xs text-amber-700">sem dados fiscais</div>}
                </div>
                {lines.length > 1 && <button type="button" className="btn-ghost mb-1 px-2" title="Remover" onClick={() => setLines(lines.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>}
              </div>
            );
          })}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" className="btn-ghost" onClick={() => setLines([...lines, { productId: '', quantity: '', unitPrice: '' }])}><Plus className="h-4 w-4" /> Adicionar produto</button>
            <div className="rounded-lg bg-slate-50 px-3 py-1.5 text-sm" data-total-produtos>
              Total dos produtos: <b>{formatQty(String(lines.reduce((t, l) => t + (l.productId ? Number(toDecimal(l.quantity)) || 0 : 0), 0)))}</b> un.
              {' '}· <b>{lines.filter((l) => l.productId).length}</b> {lines.filter((l) => l.productId).length === 1 ? 'item' : 'itens'} · <b>{formatMoney(gross / 100)}</b>
            </div>
          </div>
        </div>
        <p className="mt-1 text-xs text-slate-500">Preço em branco = preço de venda do cadastro. Para cliente de revenda, informe o preço combinado.</p>
      </section>

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Sai do estoque de">
          <select className="input" value={loc?.id ?? ''} onChange={(e) => setLocationId(e.target.value)}>
            {o.locations.filter((l) => !centralMain || l.kind !== 'freezer').map((l) => <option key={l.id} value={l.id}>{l.kind === 'central' ? (centralMain ? 'Estoque central' : 'Todos os freezers (estoque central)') : `${l.code} — ${l.name}`}</option>)}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Desconto (R$)"><input className="input" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} /></Field>
          <Field label="Frete (R$)" hint="Entra na NF-e"><input className="input" inputMode="decimal" value={freight} onChange={(e) => setFreight(e.target.value)} placeholder="0,00" /></Field>
        </div>
        <Field label="Entrega">
          <select className="input" value={delivered ? '1' : '0'} onChange={(e) => setDelivered(e.target.value === '1')}>
            <option value="1">A loja entrega (motorista)</option>
            <option value="0">Cliente retira na loja</option>
          </select>
        </Field>
        <Field label="Pedido feito" hint="Vai na NF-e (presença do comprador).">
          <select className="input" value={presence} onChange={(e) => setPresence(e.target.value as '1' | '3' | '9')}>
            <option value="1">Na loja (presencial)</option>
            <option value="3">Por telefone / WhatsApp</option>
            <option value="9">Outro meio, sem ir à loja</option>
          </select>
        </Field>
      </section>

      <section className="space-y-2 rounded-lg border border-slate-200 p-3">
        <label className="flex items-center gap-2 font-medium"><input type="checkbox" checked={rentOn} onChange={(e) => setRentOn(e.target.checked)} /> Alugar carrinho junto com esta venda</label>
        {rentOn && (
          <>
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Retirada"><input type="date" className="input" value={rent.startedOn} onChange={(e) => setRent({ ...rent, startedOn: e.target.value, cartId: '' })} /></Field>
              <Field label="Devolução" hint="Em branco = 1 dia"><input type="date" className="input" min={rent.startedOn} value={rent.expectedReturn} onChange={(e) => setRent({ ...rent, expectedReturn: e.target.value, cartId: '' })} /></Field>
              <Field label="Carrinho">
                <select className="input" value={rent.cartId} onChange={(e) => setRent({ ...rent, cartId: e.target.value })}>
                  <option value="">{freeCarts.isLoading ? 'Carregando…' : 'Selecione…'}</option>
                  {(freeCarts.data ?? []).filter((c) => !c.conflict || c.id === er?.cart_id).map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
                </select>
              </Field>
              <Field label="Valor do aluguel (R$)"><input className="input" inputMode="decimal" value={rent.amount} onChange={(e) => setRent({ ...rent, amount: e.target.value })} /></Field>
            </div>
            <div className="space-y-1 rounded-md bg-slate-50 p-2 text-sm">
              <label className="flex items-start gap-2"><input type="radio" className="mt-1" checked={rent.inNfe} onChange={() => setRent({ ...rent, inNfe: true })} />
                <span><b>Na NF-e, como outras despesas acessórias</b> — o carrinho é cedido para o cliente vender os produtos desta venda. Entra no total da nota (e nos impostos do Simples); duplicatas iguais aos boletos.</span></label>
              <label className="flex items-start gap-2"><input type="radio" className="mt-1" checked={!rent.inNfe} onChange={() => setRent({ ...rent, inNfe: false })} />
                <span><b>Fora da NF-e (locação à parte)</b> — aluguel independente da venda (ex.: evento). Conta a receber própria em "Aluguel de carrinhos".</span></label>
            </div>
            <p className="text-xs text-slate-500">Nos dois casos o carrinho fica reservado nos dias escolhidos (aparece na Agenda). Na dúvida sobre qual usar, confirme com o contador.</p>
          </>
        )}
      </section>

      <section className="space-y-2">
        <div className="text-xs font-semibold uppercase text-slate-500">Pagamento</div>
        <div className="flex flex-wrap gap-2">
          <button type="button" data-fifty className="rounded-lg border border-sky-300 bg-sky-50 px-3 py-2 text-sky-800"
            onClick={() => { const h = Math.floor(toReceive / 2); setMode('prazo'); setMethodCode('pix'); setEntry(true); setEntryMethod('pix');
              setParts([{ dueDate: todayYMD(), amount: brl(toReceive - h).replace('.', ',') }, { dueDate: rentOn && rent.startedOn > todayYMD() ? rent.startedOn : addDays(1), amount: brl(h).replace('.', ',') }]); }}>
            50% agora / 50% na retirada</button>
          {(['avista', 'prazo'] as const).map((m) => (
            <button type="button" key={m} onClick={() => { setMode(m); if (m === 'prazo') { setMethodCode('boleto'); split(1); } else setMethodCode('pix'); }}
              className={clsx('rounded-lg border px-3 py-2', mode === m ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-200')}>{m === 'avista' ? 'À vista (na entrega)' : 'A prazo'}</button>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Forma">
            <select className="input" value={methodCode} onChange={(e) => setMethodCode(e.target.value)}>
              {o.methods.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
            </select>
          </Field>
          {mode === 'avista' ? (
            <Field label="Entra na conta">
              <select className="input" value={okAcc(methodCode, accountId)} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">Selecione…</option>
                {accFor(methodCode).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              {methodCode !== 'dinheiro' && <span className="text-xs text-slate-500">Pix/cartão não entram na gaveta do caixa: escolha a conta bancária.</span>}
            </Field>
          ) : (
            <Field label="Parcelas">
              <div className="flex flex-wrap gap-1">{[1, 2, 3, 4].map((n) => <button type="button" key={n} className={clsx('rounded border px-3 py-2', parts.length === n ? 'border-brand-600 bg-brand-50' : 'border-slate-200')} onClick={() => split(n)}>{n}x</button>)}</div>
            </Field>
          )}
        </div>
        {mode === 'prazo' && (
          <div className="space-y-1">
            {parts.map((p, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="w-16 text-slate-500">{i + 1}ª</span>
                <input type="date" className="input w-44" value={p.dueDate} min={todayYMD()} onChange={(e) => setParts(parts.map((x, j) => (j === i ? { ...x, dueDate: e.target.value } : x)))} />
                <input className="input w-32" inputMode="decimal" value={p.amount} onChange={(e) => setParts(parts.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
              </div>
            ))}
            <label className="flex items-center gap-2 pt-1"><input type="checkbox" checked={entry} onChange={(e) => setEntry(e.target.checked)} /> A 1ª parcela é <b>entrada paga agora</b></label>
            {entry && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg bg-emerald-50 p-2 text-xs text-emerald-900">
                Entrada recebida em
                <select className="input w-auto py-1" aria-label="Forma da entrada" value={entryMethod} onChange={(e) => setEntryMethod(e.target.value)}>{o.methods.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}</select>
                na conta
                <select className="input w-auto py-1" aria-label="Conta da entrada" value={okAcc(entryMethod, entryAccount)} onChange={(e) => setEntryAccount(e.target.value)}><option value="">Selecione…</option>{accFor(entryMethod).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
                {parts[0]?.dueDate !== todayYMD() && <span className="text-red-700">A 1ª parcela precisa vencer hoje.</span>}
                {parts.length < 2 && <span className="text-red-700">Com entrada, use ao menos 2 parcelas.</span>}
              </div>
            )}
            {parts.some((p) => !p.dueDate || p.dueDate < todayYMD()) && <div className="text-xs text-red-700">Informe o vencimento de cada parcela (pode ser hoje, não pode ser data passada).</div>}
            {partsSum !== toReceive && <div className="text-xs text-red-700">As parcelas somam {formatMoney(partsSum / 100)}; o total a receber é {formatMoney(toReceive / 100)}{rentCents > 0 ? ` (venda ${formatMoney(net / 100)} + aluguel ${formatMoney(rentCents / 100)})` : ''}.</div>}
            {rentCents > 0 && <div className="text-xs text-slate-500">Os boletos ficam com os valores que você digitar (venda + aluguel). O aluguel sai inteiro do último boleto; o restante de cada boleto é a duplicata da NF-e (a nota não pode ter duplicatas acima do seu valor).</div>}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <div className="text-xs font-semibold uppercase text-slate-500">Nota fiscal</div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={clsx('rounded-lg border px-3 py-2 text-sm', emitNow ? 'border-brand-600 bg-brand-50 font-semibold text-brand-700' : 'border-slate-200')} onClick={() => setEmitNow(true)}>Emitir NF-e agora</button>
          <button type="button" className={clsx('rounded-lg border px-3 py-2 text-sm', !emitNow ? 'border-brand-600 bg-brand-50 font-semibold text-brand-700' : 'border-slate-200')} onClick={() => setEmitNow(false)}>Só o espelho (emitir a NF-e depois)</button>
        </div>
        {!emitNow && <p className="text-xs text-amber-800">A venda é registrada e o espelho fica disponível para o cliente. A NF-e é emitida depois, na venda, em "Emitir NF-e". A mercadoria só pode sair da loja com a NF-e autorizada — até lá a venda aparece em Notificações como pendente.</p>}
      </section>

      <Field label="Observação (interna)"><input className="input" value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} /></Field>
      {edit && (
        <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3">
          <p className="text-xs text-amber-900">Ao salvar, a venda nº {edit.number} é <b>cancelada</b> (estoque devolvido, recebimento estornado{edit.fiscal?.status === 'autorizada' ? ', NF-e cancelada na SEFAZ — em regra até 24h da autorização' : ''}) e é lançada uma <b>nova venda</b> com estes dados, ligada à original. Se algo falhar, nada muda.</p>
          <Field label="Motivo da alteração *"><input className="input" required minLength={5} maxLength={240} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: cliente pediu mais 2 caixas" /></Field>
        </div>
      )}
      {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
      <div className="flex items-center justify-between border-t border-slate-200 pt-3">
        <div className="text-sm">
          <div className="text-base">Total da venda (NF-e): <strong>{formatMoney(net / 100)}</strong>{cents(freight) > 0 && <span className="text-xs text-slate-500"> · inclui frete {formatMoney(cents(freight) / 100)}</span>}{otherC > 0 && <span className="text-xs text-slate-500"> · inclui carrinho (outras despesas) {formatMoney(otherC / 100)}</span>}</div>
          {rentCents > 0 && <div className="text-slate-600">Aluguel do carrinho (à parte): <strong>{formatMoney(rentCents / 100)}</strong> · Total a receber: <strong>{formatMoney((net + rentCents) / 100)}</strong></div>}
        </div>
        <button className="btn-primary" disabled={!canSave}>{save.isPending ? (edit ? 'Alterando…' : emitNow ? 'Registrando e emitindo NF-e…' : 'Registrando…') : edit ? 'Salvar alteração' : emitNow ? 'Registrar venda e emitir NF-e' : 'Registrar venda (só espelho)'}</button>
      </div>
    </form>
    {/* fora do <form> da venda: formulário dentro de formulário fazia o navegador enviar o errado (e recarregar a página) */}
    <Modal open={newClient} size="lg" title="Novo cliente" dismissible={false} onClose={() => setNewClient(false)}>
      {newClient && <ClientForm onDone={(c) => { setNewClient(false); if (c) { setClientId(c.id); void clients.refetch(); } }} />}
    </Modal>
    </>
  );
}

// ------------------------------------------------------------------ clientes
function Clients() {
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<Client | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  const list = useQuery({ queryKey: ['wholesale', 'clients', q], queryFn: () => api.get<Client[]>(`/wholesale/clients${qs({ q })}`) });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Buscar (nome, razão social ou CNPJ/CPF)"><input className="input w-72" value={q} onChange={(e) => setQ(e.target.value)} /></Field>
        <button className="btn-secondary ml-auto" onClick={() => setImporting(true)}><Upload className="h-4 w-4" /> Importar XML do sistema anterior</button>
        <button className="btn-secondary" onClick={() => setEdit('new')}><Plus className="h-4 w-4" /> Novo cliente</button>
      </div>
      <Modal open={importing} size="xl" title="Importar clientes do sistema anterior (XML)" dismissible={false} onClose={() => setImporting(false)}>
        {importing && <ImportClients onDone={() => setImporting(false)} />}
      </Modal>
      <p className="text-xs text-slate-500">São os mesmos pontos de venda das Vendas externas — aqui ficam os dados fiscais exigidos na NF-e.</p>
      {list.isLoading ? <Spinner /> : (
        <div className="card divide-y divide-slate-100">
          {(list.data ?? []).map((c) => (
            <div key={c.id} className={clsx('flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm', !c.is_active && 'opacity-50')}>
              <div className="min-w-[12rem] flex-1">
                <strong>{c.name}</strong>{c.legal_name && c.legal_name !== c.name && <span className="text-slate-500"> · {c.legal_name}</span>}
                <div className="text-xs text-slate-500">{fmtDoc(c.document) || 'sem CNPJ/CPF'}{c.street ? ` · ${c.street}, ${c.street_number ?? 's/n'} — ${c.district ?? ''}` : c.address ? ` · ${c.address}` : ''}</div>
              </div>
              {c.fiscal_ok ? <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800">Pronto para NF-e</span> : <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">Faltam dados fiscais</span>}
              <button className="btn-ghost px-2" onClick={() => setEdit(c)}><Pencil className="h-4 w-4" /> Editar</button>
            </div>
          ))}
          {!list.data?.length && <div className="p-6 text-center text-slate-500">Nenhum cliente.</div>}
        </div>
      )}
      <Modal open={!!edit} size="lg" title={edit === 'new' ? 'Novo cliente' : 'Editar cliente'} dismissible={false} onClose={() => setEdit(null)}>
        {edit && <ClientForm client={edit === 'new' ? undefined : edit} onDone={() => setEdit(null)} />}
      </Modal>
    </div>
  );
}

interface LegacyRow {
  line: number; code: string | null; name: string; legalName: string | null; document: string | null; docNote: string | null; phone: string | null;
  street: string | null; district: string | null; city: string | null; uf: string | null; lastSale: string | null; action: 'criar' | 'ja_importado' | 'ja_cadastrado'; note: string | null; finalName: string;
}
/** Importa os clientes do XML exportado pelo sistema anterior: prévia, desmarcar o que não quiser e confirmar. */
function ImportClients({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [xml, setXml] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const preview = useMutation({
    mutationFn: (x: string) => api.post<{ rows: LegacyRow[]; summary: { total: number; criar: number; jaCadastrados: number; semDocumento: number; comAvisos: number } }>('/wholesale/clients/import/preview', { xml: x }),
    // sugestão: desmarcar registros genéricos do sistema anterior (consumidor final, lançamentos)
    onSuccess: (d) => setSkip(new Set(d.rows.filter((r) => r.action === 'criar' && /^(ao )?consumidor|lan[cç]amento|receita federal/i.test(r.name)).map((r) => r.line))),
  });
  const run = useMutation({
    mutationFn: () => api.post<{ created: number }>('/wholesale/clients/import', { xml, skip: [...skip] }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['wholesale'] }); void qc.invalidateQueries({ queryKey: ['external'] }); },
  });
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    const text = await f.text();
    setFileName(f.name); setXml(text); preview.mutate(text);
  };
  const rows = preview.data?.rows ?? [];
  const toCreate = rows.filter((r) => r.action === 'criar' && !skip.has(r.line));
  if (run.data) return (
    <div className="space-y-3 text-sm">
      <Alert kind="success">{run.data.created} cliente(s) importado(s). Complete número, CEP e inscrição estadual de quem for receber NF-e (aparecem como "Faltam dados fiscais").</Alert>
      <div className="flex justify-end"><button className="btn-primary" onClick={onDone}>Concluir</button></div>
    </div>
  );
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600">Envie o arquivo XML de clientes exportado do sistema anterior. Nada é gravado antes de você conferir a prévia. Enviar o mesmo arquivo de novo não duplica (o sistema guarda o código antigo e o CNPJ/CPF).</p>
      <input type="file" accept=".xml,text/xml,application/xml" onChange={(e) => void onFile(e.target.files?.[0])} />
      {fileName && <div className="text-xs text-slate-500">{fileName}</div>}
      {preview.isPending && <Spinner />}
      {preview.error && <Alert>{errorMessage(preview.error)}</Alert>}
      {preview.data && (
        <>
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="rounded-full bg-slate-100 px-2 py-1">{preview.data.summary.total} no arquivo</span>
            <span className="rounded-full bg-emerald-100 px-2 py-1 text-emerald-800">{toCreate.length} serão importados</span>
            {preview.data.summary.jaCadastrados > 0 && <span className="rounded-full bg-slate-200 px-2 py-1">{preview.data.summary.jaCadastrados} já cadastrados</span>}
            {preview.data.summary.comAvisos > 0 && <span className="rounded-full bg-amber-100 px-2 py-1 text-amber-900">{preview.data.summary.comAvisos} com aviso</span>}
          </div>
          <div className="max-h-[50vh] overflow-auto rounded-lg border border-slate-200">
            <table className="min-w-full text-xs">
              <thead className="sticky top-0 bg-slate-50"><tr><th className="px-2 py-1" /><th className="px-2 py-1 text-left">Cliente</th><th className="px-2 py-1 text-left">CNPJ/CPF</th><th className="px-2 py-1 text-left">Endereço</th><th className="px-2 py-1 text-left">Telefone</th><th className="px-2 py-1 text-left">Situação</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={r.line} className={clsx(r.action !== 'criar' && 'text-slate-400', skip.has(r.line) && 'opacity-50')}>
                    <td className="px-2 py-1">{r.action === 'criar' && <input type="checkbox" checked={!skip.has(r.line)} onChange={(e) => { const n = new Set(skip); if (e.target.checked) n.delete(r.line); else n.add(r.line); setSkip(n); }} />}</td>
                    <td className="px-2 py-1"><div className="font-medium">{r.finalName}</div>{r.legalName && r.legalName !== r.name && <div className="text-slate-500">{r.legalName}</div>}{r.code && <div className="text-slate-400">cód. {r.code}</div>}</td>
                    <td className="px-2 py-1">{fmtDoc(r.document) || '—'}</td>
                    <td className="px-2 py-1">{[r.street, r.district, r.city && `${r.city}${r.uf ? `/${r.uf}` : ''}`].filter(Boolean).join(' · ')}</td>
                    <td className="px-2 py-1">{r.phone ?? ''}</td>
                    <td className="px-2 py-1">{r.action === 'criar' ? (r.docNote ? <span className="text-amber-800">{r.docNote}</span> : r.finalName !== r.name ? <span className="text-amber-800">Nome repetido: importado como acima</span> : <span className="text-emerald-700">novo</span>) : r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-500">O arquivo não traz número, CEP nem inscrição estadual: depois de importar, complete esses dados de quem for receber NF-e. Em Brasília o município e o código IBGE são preenchidos sozinhos.</p>
          {run.error && <Alert>{errorMessage(run.error)}</Alert>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={onDone}>Cancelar</button>
            <button className="btn-primary" disabled={!toCreate.length || run.isPending} onClick={() => run.mutate()}>{run.isPending ? 'Importando…' : `Importar ${toCreate.length} cliente(s)`}</button>
          </div>
        </>
      )}
    </div>
  );
}

function ClientForm({ client, onDone }: { client?: Client; onDone: (c?: Client) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: client?.name ?? '', legalName: client?.legal_name ?? '', document: fmtDoc(client?.document ?? null), ie: client?.ie ?? '', ieIndicator: client?.ie_indicator ?? '',
    street: client?.street ?? '', streetNumber: client?.street_number ?? '', complement: client?.complement ?? '', district: client?.district ?? '',
    city: client?.city ?? 'Brasília', uf: client?.uf ?? 'DF', cep: client?.cep ?? '', ibgeCode: client?.ibge_code ?? '', phone: client?.phone ?? '', email: client?.email ?? '',
    contact: client?.contact ?? '', isActive: client?.is_active ?? true,
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const docDigits = f.document.replace(/\D/g, '');
  const pj = docDigits.length === 14;
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, ieIndicator: (f.ieIndicator || null) as string | null, email: f.email.trim() || null, ibgeCode: f.ibgeCode.trim() || null, uf: f.uf.trim() || null };
      return client ? api.put<Client>(`/wholesale/clients/${client.id}`, body) : api.post<Client>('/wholesale/clients', body);
    },
    onSuccess: (c) => { void qc.invalidateQueries({ queryKey: ['wholesale'] }); void qc.invalidateQueries({ queryKey: ['external'] }); onDone(c); },
  });
  return (
    <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nome (como é conhecido)"><input className="input" required minLength={2} value={f.name} onChange={set('name')} /></Field>
        <Field label="CNPJ ou CPF"><input className="input" inputMode="numeric" value={f.document} onChange={set('document')} /></Field>
        <Field label={pj ? 'Razão social' : 'Nome completo'}><input className="input" value={f.legalName} onChange={set('legalName')} /></Field>
        {pj ? (
          <Field label="Inscrição estadual" hint="Contribuinte de ICMS informa a IE (CF-DF).">
            <div className="flex gap-2">
              <select className="input w-40" value={f.ieIndicator} onChange={set('ieIndicator')}>
                <option value="">Situação…</option><option value="1">Contribuinte</option><option value="2">Isento</option><option value="9">Não contribuinte</option>
              </select>
              <input className="input flex-1" value={f.ie} disabled={f.ieIndicator !== '1'} onChange={set('ie')} />
            </div>
          </Field>
        ) : <div />}
        <Field label="Logradouro"><input className="input" value={f.street} onChange={set('street')} placeholder="Rua 8, Chácara 52" /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Número"><input className="input" value={f.streetNumber} onChange={set('streetNumber')} placeholder="s/n" /></Field>
          <Field label="Complemento"><input className="input" value={f.complement} onChange={set('complement')} /></Field>
        </div>
        <Field label="Bairro / região"><input className="input" value={f.district} onChange={set('district')} /></Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="CEP"><input className="input" inputMode="numeric" value={f.cep} onChange={set('cep')} /></Field>
          <Field label="Município"><input className="input" value={f.city} onChange={set('city')} /></Field>
          <Field label="UF"><input className="input" maxLength={2} value={f.uf} onChange={set('uf')} /></Field>
        </div>
        {f.uf.toUpperCase() !== 'DF' && <Field label="Código IBGE do município" hint="7 dígitos (no DF é preenchido sozinho)."><input className="input" value={f.ibgeCode} onChange={set('ibgeCode')} /></Field>}
        <Field label="Telefone"><input className="input" value={f.phone} onChange={set('phone')} /></Field>
        <Field label="E-mail (recebe a NF-e)"><input className="input" type="email" value={f.email} onChange={set('email')} /></Field>
        <Field label="Contato"><input className="input" value={f.contact} onChange={set('contact')} /></Field>
      </div>
      {client && <label className="flex items-center gap-2"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Cliente ativo</label>}
      {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={() => onDone()}>Cancelar</button>
        <button className="btn-primary" disabled={save.isPending}>Salvar</button>
      </div>
    </form>
  );
}
