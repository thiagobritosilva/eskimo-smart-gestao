import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, ChevronDown, ClipboardList, ChevronRight, FileCheck2, FileCode2, FileText, FileUp, Minus, MoreHorizontal, Pencil, Plus, Scale, Tag, Tags, FileSpreadsheet } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage, qs } from '../lib/api';
import { useAuth, useIsOwner } from '../lib/auth';
import { formatMoneyOrDash, formatQty, toDecimal } from '../lib/format';
import type { Category, Product } from '../lib/types';
import { invalidateStock, locationLabel, MovementForm, useLedgerLocations, useLocations, useStockMode } from '../components/stock';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { PdvInventoryImport } from '../components/pdv-inventory-import';
import { CostOutForm, CostOutList } from '../components/cost-out';
import { CategoriesManager, FiscalBulk, ImportProducts, ProductForm } from './ProductsPage';
import { ExpiringTable, MovementsTable } from './StockPage';
import { InventoryListPage } from './InventoryPages';
import { StockReorderTab } from '../components/stock-reorder';

const IN_TYPES = ['entrada_compra', 'devolucao_cliente', 'entrada_inicial'];
const OUT_TYPES = ['perda', 'avaria', 'vencido', 'devolucao_fornecedor', 'saida_venda'];
const REASONS = ['Contagem: o sistema antigo estava errado', 'Contagem física do dia', 'Perda/quebra sem registro', 'Entrada sem nota fiscal', 'Erro de lançamento anterior'];

interface Balance { location_id: string; location_name: string; location_code: string; quantity: string; next_expiry: string | null }

type Dialog =
  | { kind: 'new' } | { kind: 'edit'; product: Product } | { kind: 'in'; product?: Product } | { kind: 'out'; product?: Product }
  | { kind: 'transfer' } | { kind: 'correct'; product: Product } | { kind: 'categories' } | { kind: 'fiscal' } | { kind: 'importProducts' }
  | { kind: 'importInventory' } | { kind: 'costOut' } | { kind: 'centralZero' } | null;

type Tab = 'produtos' | 'reposicao' | 'historico' | 'contagens' | 'validades' | 'custo';

/** Locais com saldo do produto (abre ao clicar na linha) */
function useBalances(productId: string | null) {
  return useQuery({ queryKey: ['balances', productId], enabled: !!productId, queryFn: () => api.get<Balance[]>(`/stock/balances${qs({ productId: productId! })}`) });
}

/** "Contei X aqui": o sistema calcula a diferença e lança só ela, com motivo. */
export function CorrectQuantity({ product, onDone, fixedLocationId }: { product: Product; onDone: (msg: string) => void; fixedLocationId?: string }) {
  const qc = useQueryClient();
  const balances = useBalances(product.id);
  const locations = useLedgerLocations();
  const [locationId, setLocationId] = useState(fixedLocationId ?? '');
  const [counted, setCounted] = useState('');
  const [reason, setReason] = useState('');
  const [expiry, setExpiry] = useState('');
  const [key] = useState(() => crypto.randomUUID());
  const [zeroCentral, setZeroCentral] = useState(true);
  // já marca o local: onde há saldo; sem saldo em lugar nenhum, o primeiro local ativo (normalmente o estoque central)
  useEffect(() => {
    if (locationId || !balances.data || !locations.data) return;
    const first = balances.data.find((b) => locations.data!.some((l) => l.id === b.location_id))?.location_id ?? locations.data.find((l) => l.status !== 'inativo')?.id;
    if (first) setLocationId(first);
  }, [balances.data, locations.data, locationId]);
  const system = Number(balances.data?.find((b) => b.location_id === locationId)?.quantity ?? 0);
  const c = counted.trim() === '' ? null : Number(toDecimal(counted));
  const diff = c == null || Number.isNaN(c) ? null : Math.round((c - system) * 1000) / 1000;
  // contou num freezer/carrinho e o produto ainda tem saldo no central: o estoque passa a ser o do freezer → zera o central
  const loc = locations.data?.find((l) => l.id === locationId);
  const centralLoc = locations.data?.find((l) => l.kind === 'central');
  const centralQty = Number(balances.data?.find((b) => b.location_id === centralLoc?.id)?.quantity ?? 0);
  const offerZero = !!loc && loc.kind !== 'central' && centralQty > 0 && !locations.centralMain;
  const willZero = offerZero && zeroCentral;
  const m = useMutation({
    mutationFn: () => api.post<{ changed: boolean; difference: string; centralZeroed: string }>('/stock/set-quantity', {
      productId: product.id, locationId, countedQty: toDecimal(counted), reason: reason.trim(), idempotencyKey: key, expiryDate: expiry || null,
      zeroCentral: willZero,
    }),
    onSuccess: (r) => {
      invalidateStock(qc); void qc.invalidateQueries({ queryKey: ['products'] }); void qc.invalidateQueries({ queryKey: ['balances'] }); void qc.invalidateQueries({ queryKey: ['central-pending'] }); void qc.invalidateQueries({ queryKey: ['locations'] });
      const parts = [Number(r.difference) !== 0 ? `quantidade corrigida (${Number(r.difference) > 0 ? '+' : ''}${formatQty(r.difference, product.unit_code)})` : 'quantidade conferida (sem diferença)'];
      if (Number(r.centralZeroed) > 0) parts.push(`estoque central zerado (−${formatQty(r.centralZeroed, product.unit_code)})`);
      onDone(r.changed ? `${product.name}: ${parts.join('; ')}.` : `${product.name}: a quantidade contada já era a do sistema; nada foi lançado.`);
    },
  });
  if (balances.isLoading || locations.isLoading) return <Spinner />;
  const others = (locations.data ?? []).filter((l) => l.status !== 'inativo' && !balances.data?.some((b) => b.location_id === l.id));
  const where = (balances.data ?? []).filter((b) => locations.data?.some((l) => l.id === b.location_id)); // freezers fora quando o central é o principal
  return (
    <form className="space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      <div className="rounded-lg bg-slate-50 p-3"><b>{product.name}</b> <span className="text-slate-500">· {product.internal_code}</span><div className="text-slate-500">Total no sistema: {formatQty(product.stock_qty, product.unit_code)}</div></div>
      <Field label="Onde você contou?">
        <select className="input" required disabled={!!fixedLocationId} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          <option value="">Selecione…</option>
          {where.map((b) => <option key={b.location_id} value={b.location_id}>{b.location_name} — sistema: {formatQty(b.quantity, product.unit_code)}</option>)}
          {others.length > 0 && <optgroup label="Locais sem saldo deste produto">{others.map((l) => <option key={l.id} value={l.id}>{locationLabel(l)} — sistema: 0</option>)}</optgroup>}
        </select>
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-slate-200 p-3 text-center"><div className="text-xs text-slate-500">No sistema</div><div className="text-2xl font-bold tabular-nums">{formatQty(String(system))}</div></div>
        <Field label={`Quantidade contada (${product.unit_code})`}><input autoFocus className="input text-center text-2xl font-bold" inputMode="decimal" required value={counted} onChange={(e) => setCounted(e.target.value)} aria-label="Quantidade contada" /></Field>
        <div className={clsx('rounded-lg p-3 text-center', diff == null || diff === 0 ? 'bg-slate-50' : diff > 0 ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800')}>
          <div className="text-xs">Diferença que será lançada</div>
          <div className="text-2xl font-bold tabular-nums">{diff == null ? '—' : diff === 0 ? '0' : `${diff > 0 ? '+' : ''}${formatQty(String(diff))}`}</div>
        </div>
      </div>
      {diff != null && diff > 0 && product.tracks_expiry && <Field label="Validade da quantidade a mais *"><input className="input" type="date" required value={expiry} onChange={(e) => setExpiry(e.target.value)} /></Field>}
      <Field label="Motivo *">
        <input className="input" required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: contagem física — sistema antigo estava errado" />
      </Field>
      <div className="flex flex-wrap gap-1.5">{REASONS.map((r) => <button key={r} type="button" className={clsx('rounded-full border px-2.5 py-1 text-xs', reason === r ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50')} onClick={() => setReason(r)}>{r}</button>)}</div>
      {offerZero && (
        <label className={clsx('flex items-start gap-2 rounded-lg border p-3', zeroCentral ? 'border-amber-300 bg-amber-50' : 'border-slate-200')}>
          <input type="checkbox" className="mt-0.5" checked={zeroCentral} onChange={(e) => setZeroCentral(e.target.checked)} aria-label="Zerar o estoque central deste produto" />
          <span>
            <b>Zerar o estoque central deste produto</b> (hoje: {formatQty(String(centralQty), product.unit_code)}).
            <span className="block text-xs text-slate-600">O estoque deste produto passa a ser o que você contou no freezer. Desmarque se ainda há mercadoria guardada no estoque central.</span>
          </span>
        </label>
      )}
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <p className="text-xs text-slate-500">Nada é apagado: o sistema lança um <b>ajuste</b> só com a diferença, guardando a quantidade anterior, a contada, o motivo e quem corrigiu. Para desfazer, estorne o ajuste no Histórico.</p>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone('')}>Cancelar</button>
        <button className="btn-primary" disabled={m.isPending || !locationId || diff == null || reason.trim().length < 5}>{diff === 0 ? (willZero ? 'Confirmar e zerar o central' : 'Confirmar (sem diferença)') : willZero ? 'Gravar e zerar o central' : 'Gravar correção'}</button>
      </div>
    </form>
  );
}

interface CentralPending {
  centralName: string;
  items: { id: string; name: string; internal_code: string; unit_code: string; central_qty: string; reserved_qty: string; other_qty: string; last_freezer_adjust: string | null }[];
  centralOnly?: { id: string; name: string; internal_code: string; unit_code: string; central_qty: string }[];
  terminalsOnlyCentral: { id: string; code: string; name: string }[];
}
function useCentralPending(enabled: boolean) {
  return useQuery({ queryKey: ['central-pending'], enabled, queryFn: () => api.get<CentralPending>('/stock/central-pending') });
}

/** Aviso: produtos que ainda têm saldo no estoque central (não foram atualizados pela contagem dos freezers). */
function CentralPendingBanner({ onOpen }: { onOpen: () => void }) {
  const q = useCentralPending(true);
  const n = q.data?.items.length ?? 0;
  if (!n) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <span><b>{n} produto{n > 1 ? 's' : ''}</b> ainda {n > 1 ? 'têm' : 'tem'} saldo no {q.data!.centralName.toLowerCase()} (não {n > 1 ? 'foram atualizados' : 'foi atualizado'} pela contagem dos freezers). Quer zerar?</span>
      <button className="btn-secondary py-1 text-xs" onClick={onOpen}>Revisar e zerar</button>
    </div>
  );
}

/** Proprietário: o estoque central volta a ser o principal — transfere todo o saldo dos freezers para o central (uma vez). */
function UnifyCentralBanner({ onDone }: { onDone: (msg: string) => void }) {
  const isOwner = useIsOwner();
  const qc = useQueryClient();
  const mode = useStockMode();
  const [open, setOpen] = useState(false);
  const [key] = useState(() => crypto.randomUUID());
  const m = useMutation({
    mutationFn: () => api.post<{ alreadyUnified: boolean; movement: { number: string } | null; products: number; terminals: number }>('/stock/unify-central', { idempotencyKey: key }),
    onSuccess: (r) => {
      invalidateStock(qc);
      for (const k of ['stock-mode', 'products', 'balances', 'locations', 'central-pending', 'freezer-totals', 'freezer-map']) void qc.invalidateQueries({ queryKey: [k] });
      setOpen(false);
      onDone(r.alreadyUnified ? 'O estoque já estava unificado no central.' : `Estoque unificado: ${r.products} produto(s) transferido(s) dos freezers para o estoque central${r.movement ? ` (movimentação nº ${r.movement.number})` : ''}. O mapa de cada freezer guardou o que estava nele.${r.terminals ? ` ${r.terminals} caixa(s) passaram a dar baixa no central.` : ''}`);
    },
  });
  if (!isOwner || !mode.data || mode.data.centralMain) return null;
  const f = mode.data.freezers;
  return (
    <div className="mb-3 rounded-lg border border-brand-300 bg-brand-50 px-3 py-2 text-sm text-ink-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span><b>Estoque central como estoque principal.</b> Transfere todo o saldo dos freezers ({f.length} freezer{f.length === 1 ? '' : 's'}, {formatQty(mode.data.freezerQty)} unidade(s)) para o estoque central. Os freezers ficam só para organização (mapa).</span>
        <button className="btn-primary py-1 text-xs" onClick={() => setOpen(true)}>Unificar no estoque central</button>
      </div>
      <Modal open={open} title="Unificar o estoque no central" onClose={() => setOpen(false)} size="lg">
        <div className="space-y-3 text-sm">
          <p>Será lançada <b>uma transferência</b> de todo o saldo livre dos freezers para o <b>estoque central</b>, registrada no Histórico (pode ser estornada). Nada é apagado.</p>
          {f.length > 0 ? (
            <table className="min-w-full text-xs"><thead className="bg-slate-50"><tr><th className="px-2 py-1 text-left">Freezer</th><th className="px-2 py-1 text-right">Produtos</th><th className="px-2 py-1 text-right">Quantidade</th></tr></thead>
              <tbody className="divide-y divide-slate-100">{f.map((x) => <tr key={x.id}><td className="px-2 py-1">{x.code} · {x.name}</td><td className="px-2 py-1 text-right">{x.products}</td><td className="px-2 py-1 text-right tabular-nums">{formatQty(x.qty)}</td></tr>)}</tbody></table>
          ) : <p className="text-slate-500">Nenhum freezer tem saldo hoje; só a regra muda.</p>}
          <ul className="list-disc space-y-1 pl-5 text-slate-600">
            <li>Depois disso, vendas (caixa, iFood, vendas a clientes), compras, NF-e de entrada, contagens e correções mexem só no <b>estoque central</b>.</li>
            <li>Cada freezer ganha um <b>mapa</b> com o que está guardado nele (já preenchido com o saldo de hoje), para arrumar e repor. O mapa não mexe no estoque.</li>
            <li>Os caixas que davam baixa nos freezers passam a dar baixa no estoque central.</li>
          </ul>
          {m.error && <Alert>{errorMessage(m.error)}</Alert>}
          <div className="flex justify-end gap-2"><button className="btn-secondary" onClick={() => setOpen(false)}>Cancelar</button><button className="btn-primary" disabled={m.isPending} onClick={() => m.mutate()}>{m.isPending ? 'Unificando…' : 'Confirmar e unificar'}</button></div>
        </div>
      </Modal>
    </div>
  );
}

function CentralZeroForm({ onDone }: { onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const q = useCentralPending(true);
  const [sel, setSel] = useState<Set<string> | null>(null);
  const [reason, setReason] = useState('Contagem dos freezers: produto não estava em nenhum freezer');
  const [confirming, setConfirming] = useState(false);
  const [key] = useState(() => crypto.randomUUID());
  useEffect(() => { if (q.data && sel == null) setSel(new Set(q.data.items.map((i) => i.id))); }, [q.data, sel]);
  const m = useMutation({
    mutationFn: () => api.post<{ zeroed: number }>('/stock/central-zero', { productIds: [...(sel ?? [])], reason: reason.trim(), idempotencyKey: key }),
    onSuccess: (r) => {
      invalidateStock(qc); void qc.invalidateQueries({ queryKey: ['products'] }); void qc.invalidateQueries({ queryKey: ['balances'] }); void qc.invalidateQueries({ queryKey: ['central-pending'] });
      onDone(`Estoque central zerado em ${r.zeroed} produto${r.zeroed === 1 ? '' : 's'}.`);
    },
  });
  const only = useMutation({
    mutationFn: (v: { productId: string; centralOnly: boolean }) => api.post('/stock/central-only', v),
    onSuccess: (_r, v) => {
      if (v.centralOnly && sel) { const n = new Set(sel); n.delete(v.productId); setSel(n); }
      void qc.invalidateQueries({ queryKey: ['central-pending'] }); void qc.invalidateQueries({ queryKey: ['products'] });
    },
  });
  if (q.isLoading || !sel) return <Spinner />;
  const items = q.data?.items ?? [];
  const keep = q.data?.centralOnly ?? [];
  const keepList = keep.length > 0 && (
    <details className="rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-600">
      <summary className="cursor-pointer"><b>{keep.length}</b> produto{keep.length > 1 ? 's ficam' : ' fica'} só no estoque central (ex.: bebidas) — fora deste aviso</summary>
      <ul className="mt-2 divide-y divide-slate-100">
        {keep.map((k) => (
          <li key={k.id} className="flex items-center justify-between gap-2 py-1">
            <span>{k.name} <span className="font-mono text-slate-400">{k.internal_code}</span> · {formatQty(k.central_qty, k.unit_code)} no central</span>
            <button className="text-brand-700 underline disabled:opacity-50" disabled={only.isPending} onClick={() => only.mutate({ productId: k.id, centralOnly: false })}>Desmarcar</button>
          </li>
        ))}
      </ul>
    </details>
  );
  if (!items.length) return <div className="space-y-3"><p className="text-sm text-slate-500">Nenhum produto com saldo no estoque central para revisar.</p>{keepList}</div>;
  const toggle = (id: string) => { const n = new Set(sel); if (n.has(id)) n.delete(id); else n.add(id); setSel(n); };
  const all = sel.size === items.length;
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600">Estes produtos ainda têm saldo no <b>{q.data!.centralName}</b>. Marque os que <b>não</b> existem mais lá — o saldo deles no central vai a zero. Os desmarcados ficam como estão.</p>
      <p className="text-xs text-slate-500">Produto que <b>não vai para freezer</b> (ex.: bebidas)? Use <b>Fica só no central</b>: ele sai deste aviso e nunca é zerado por aqui — o saldo do central é o estoque dele.</p>
      <div className="max-h-80 overflow-y-auto rounded-lg border border-slate-200">
        <table className="min-w-full divide-y divide-slate-100">
          <thead className="sticky top-0 bg-slate-50"><tr>
            <th className="th w-8"><input type="checkbox" checked={all} onChange={() => setSel(all ? new Set() : new Set(items.map((i) => i.id)))} aria-label="Marcar todos" /></th>
            <th className="th">Produto</th><th className="th text-right">No central</th><th className="th text-right">Nos freezers</th><th className="th">Última contagem em freezer</th><th className="th" />
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {items.map((i) => (
              <tr key={i.id} className="cursor-pointer hover:bg-slate-50" onClick={() => toggle(i.id)}>
                <td className="td"><input type="checkbox" checked={sel.has(i.id)} onChange={() => toggle(i.id)} onClick={(e) => e.stopPropagation()} aria-label={`Zerar ${i.name}`} /></td>
                <td className="td"><div className="font-medium">{i.name}</div><div className="font-mono text-xs text-slate-500">{i.internal_code}</div></td>
                <td className="td text-right tabular-nums">{formatQty(i.central_qty, i.unit_code)}{Number(i.reserved_qty) > 0 && <div className="text-xs text-slate-500">{formatQty(i.reserved_qty)} reservado (fica)</div>}</td>
                <td className="td text-right tabular-nums">{formatQty(i.other_qty, i.unit_code)}</td>
                <td className="td text-xs text-slate-500">{i.last_freezer_adjust ? new Date(i.last_freezer_adjust).toLocaleDateString('pt-BR') : 'nunca'}</td>
                <td className="td text-right"><button className="btn-secondary whitespace-nowrap py-1 text-xs" disabled={only.isPending} title="Não vai para freezer (ex.: bebidas): sai deste aviso e não é zerado"
                  onClick={(e) => { e.stopPropagation(); only.mutate({ productId: i.id, centralOnly: true }); }}>Fica só no central</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {only.error && <Alert>{errorMessage(only.error)}</Alert>}
      {keepList}
      <Field label="Motivo *"><input className="input" required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      {confirming ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3">
          <p className="font-medium text-red-900">Zerar o estoque central de {sel.size} produto{sel.size === 1 ? '' : 's'}?</p>
          <p className="text-xs text-red-800">Fica registrado como ajuste, com o motivo e seu nome. Dá para desfazer estornando o ajuste no Histórico.</p>
          <div className="mt-2 flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setConfirming(false)}>Não</button>
            <button className="btn-primary" disabled={m.isPending} onClick={() => m.mutate()}>Sim, zerar</button>
          </div>
        </div>
      ) : (
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={() => onDone('')}>Agora não</button>
          <button className="btn-primary" disabled={!sel.size || reason.trim().length < 5} onClick={() => setConfirming(true)}>Zerar {sel.size} no central…</button>
        </div>
      )}
    </div>
  );
}

function ProductRows({ p, canCost, can, open, onToggle, setDialog }: {
  p: Product; canCost: boolean; can: (perm: string) => boolean; open: boolean; onToggle: () => void; setDialog: (d: Dialog) => void;
}) {
  const balances = useBalances(open ? p.id : null);
  const low = p.min_stock !== null && Number(p.stock_qty) < Number(p.min_stock);
  const cols = 4 + (canCost ? 2 : 0);
  return (
    <>
      <tr className={clsx('cursor-pointer hover:bg-slate-50', !p.is_active && 'opacity-60', open && 'bg-slate-50')} onClick={onToggle}>
        <td className="td">
          <div className="flex items-start gap-1.5">
            {open ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />}
            <div>
              <div className="font-medium text-ink-900">{p.name}</div>
              <div className="text-xs text-slate-500"><span className="font-mono">{p.internal_code}</span>{p.barcode && ` · ${p.barcode}`}{p.category_name && ` · ${p.category_name}`}{!p.is_active && ' · inativo'}</div>
            </div>
          </div>
        </td>
        <td className={clsx('td whitespace-nowrap text-right font-semibold tabular-nums', Number(p.stock_qty) < 0 && 'text-red-700')}>
          {formatQty(p.stock_qty, p.unit_code)}
          {Number(p.stock_qty) < 0 && <div><span className="badge bg-red-100 text-red-700" title="Vendido no caixa antes da entrada da nota: dê entrada da NF-e para regularizar">negativo · falta entrada da nota</span></div>}
          {low && Number(p.stock_qty) >= 0 && <div><span className="badge bg-red-100 text-red-700">abaixo do mínimo</span></div>}
        </td>
        <td className="td text-right tabular-nums">{formatMoneyOrDash(p.sale_price)}</td>
        {canCost && <td className="td text-right tabular-nums">{formatMoneyOrDash(p.avg_cost)}</td>}
        {canCost && <td className={clsx('td text-right tabular-nums', p.margin_percent && Number(p.margin_percent) < 0 && 'text-red-600')}>{p.margin_percent ? `${Number(p.margin_percent).toFixed(1).replace('.', ',')}%` : '—'}</td>}
        <td className="td whitespace-nowrap text-right" onClick={(e) => e.stopPropagation()}>
          <div className="inline-flex gap-1">
            {can('stock.move') && <button className="btn-ghost px-2 py-1 text-xs text-emerald-700" title="Entrada" onClick={() => setDialog({ kind: 'in', product: p })}><Plus className="h-4 w-4" /> Entrada</button>}
            {(can('stock.loss') || can('stock.move')) && <button className="btn-ghost px-2 py-1 text-xs text-red-700" title="Saída" onClick={() => setDialog({ kind: 'out', product: p })}><Minus className="h-4 w-4" /> Saída</button>}
            {can('stock.adjust') && <button className="btn-ghost px-2 py-1 text-xs text-violet-700" title="Corrigir quantidade (contagem)" onClick={() => setDialog({ kind: 'correct', product: p })}><Scale className="h-4 w-4" /> Corrigir</button>}
            {can('products.manage') && <button className="btn-ghost px-2 py-1 text-xs" title="Editar produto (preço, nome, código…)" onClick={() => setDialog({ kind: 'edit', product: p })}><Pencil className="h-4 w-4" /> Editar</button>}
          </div>
        </td>
      </tr>
      {open && (
        <tr className="bg-slate-50">
          <td className="px-4 pb-3 pt-0" colSpan={cols + 1}>
            {balances.isLoading ? <Spinner /> : !balances.data?.length ? <div className="pl-6 text-xs text-slate-500">Sem saldo em nenhum local.</div> : (
              <div className="flex flex-wrap gap-2 pl-6">
                {balances.data.map((b) => (
                  <span key={b.location_id} className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs">
                    <b>{b.location_name}</b>: {formatQty(b.quantity, p.unit_code)}{b.next_expiry && <span className="text-slate-500"> · vence {b.next_expiry.split('-').reverse().join('/')}</span>}
                  </span>
                ))}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function ProductsTab({ setDialog, initialSearch }: { setDialog: (d: Dialog) => void; initialSearch: string }) {
  const { can } = useAuth();
  const canCost = can('products.view_cost');
  const [search, setSearch] = useState(initialSearch);
  const [categoryId, setCategoryId] = useState('');
  const [status, setStatus] = useState(initialSearch ? 'todos' : 'ativos');
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { if (initialSearch) { setSearch(initialSearch); setStatus('todos'); } }, [initialSearch]);
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api.get<Category[]>('/categories') });
  const products = useQuery({
    queryKey: ['products', status, categoryId, search],
    queryFn: () => api.get<Product[]>(`/products${qs({ status, categoryId, search })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      {can('stock.adjust') && <CentralPendingBanner onOpen={() => setDialog({ kind: 'centralZero' })} />}
      <div className="mb-3 grid gap-2 sm:grid-cols-[1fr_200px_150px_auto]">
        <input className="input" placeholder="Buscar por nome, código ou código de barras" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="input" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
          <option value="">Todas as categorias</option>
          {cats.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="ativos">Ativos</option><option value="inativos">Inativos</option><option value="todos">Todos</option>
        </select>
        <a className="btn-secondary whitespace-nowrap text-emerald-700" href={`/api/products/inventory-sheet.xlsx${qs({ status, categoryId, search })}`} download
          title="Baixa a planilha (Excel) para a contagem física, com todos os itens do filtro atual: estoque do sistema, preço, custo e margem + coluna para a contagem e a diferença calculada">
          <FileSpreadsheet className="h-4 w-4" /> Planilha de inventário
        </a>
      </div>
      {products.isLoading ? <Spinner /> : !products.data?.length ? (
        <div className="card px-6 py-10 text-center text-sm text-slate-500">Nenhum produto encontrado.</div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200">
            <thead className="bg-slate-50"><tr>
              <th className="th">Produto <span className="font-normal normal-case text-slate-400">(clique para ver por local)</span></th><th className="th text-right">Estoque</th><th className="th text-right">Preço</th>
              {canCost && <th className="th text-right">Custo médio</th>}{canCost && <th className="th text-right">Margem</th>}<th className="th" />
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {products.data.map((p) => <ProductRows key={p.id} p={p} canCost={canCost} can={can} open={open === p.id} onToggle={() => setOpen(open === p.id ? null : p.id)} setDialog={setDialog} />)}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function StockHubPage() {
  const { can } = useAuth();
  const isOwner = useIsOwner();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('aba') as Tab | null) ?? 'produtos';
  const setTab = (t: Tab) => setParams((p) => { p.set('aba', t); p.delete('id'); p.delete('busca'); return p; }, { replace: true });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [more, setMore] = useState(false);
  const [msg, setMsg] = useState('');
  const close = () => setDialog(null);
  useLocations();
  // link da pesquisa geral/notificações: ?busca=código&id=produto abre o produto
  const openId = params.get('id');
  const busca = params.get('busca') ?? '';
  const target = useQuery({ queryKey: ['products', 'one', openId], enabled: !!openId, queryFn: () => api.get<Product>(`/products/${openId}`) });
  useEffect(() => {
    if (!target.data) return;
    if (can('products.manage')) setDialog({ kind: 'edit', product: target.data });
    setParams((p) => { p.delete('id'); return p; }, { replace: true });
  }, [target.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const menu: [string, typeof Tags, () => void, boolean][] = [
    ['Transferir entre locais', ArrowLeftRight, () => setDialog({ kind: 'transfer' }), can('stock.move')],
    ['Categorias', Tags, () => setDialog({ kind: 'categories' }), can('products.manage')],
    ['Dados fiscais em lote', FileCheck2, () => setDialog({ kind: 'fiscal' }), can('products.manage')],
    ['Importar planilha de produtos', FileUp, () => setDialog({ kind: 'importProducts' }), can('products.manage')],
    ['Importar inventário (PDF/planilha)', FileText, () => setDialog({ kind: 'importInventory' }), can('products.manage') && can('stock.adjust')],
    ['Baixa a preço de custo (sócios)', Tag, () => setDialog({ kind: 'costOut' }), isOwner],
  ];
  const tabs: [Tab, string][] = [['produtos', 'Produtos e saldos'], ['reposicao', 'Reposição / inventário'], ['historico', 'Histórico'], ['contagens', 'Contagens'], ['validades', 'Validades'], ...(isOwner ? [['custo', 'Baixas a custo'] as [Tab, string]] : [])];
  return (
    <>
      <PageHeader
        title="Estoque e produtos"
        subtitle="Tudo num lugar: saldo, entrada, saída, correção de quantidade e cadastro. Nada é apagado: cada lançamento fica no histórico com motivo e responsável."
        actions={
          <>
            <button className="btn-secondary text-orange-700" onClick={() => setTab('reposicao')}><ClipboardList className="h-4 w-4" /> Relatório de reposição</button>
            {can('stock.move') && <button className="btn-secondary text-emerald-700" onClick={() => setDialog({ kind: 'in' })}><Plus className="h-4 w-4" /> Entrada</button>}
            {(can('stock.loss') || can('stock.move')) && <button className="btn-secondary text-red-700" onClick={() => setDialog({ kind: 'out' })}><Minus className="h-4 w-4" /> Saída</button>}
            {can('purchases.manage') && <Link to="/compras?importar=nfe" className="btn-secondary"><FileCode2 className="h-4 w-4" /> Chegou NF-e (XML ou PDF)</Link>}
            {can('products.manage') && <button className="btn-primary" onClick={() => setDialog({ kind: 'new' })}><Plus className="h-4 w-4" /> Novo produto</button>}
            {menu.some((m) => m[3]) && (
              <div className="relative">
                <button className="btn-secondary" onClick={() => setMore((v) => !v)} aria-expanded={more}><MoreHorizontal className="h-4 w-4" /> Mais</button>
                {more && (
                  <div className="absolute right-0 z-20 mt-1 w-64 rounded-lg border border-slate-200 bg-white py-1 shadow-lg" onMouseLeave={() => setMore(false)}>
                    {menu.filter((m) => m[3]).map(([label, Icon, run]) => (
                      <button key={label} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-50" onClick={() => { setMore(false); run(); }}><Icon className="h-4 w-4 text-slate-500" /> {label}</button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        }
      />
      {msg && <div className="mb-3"><Alert kind="success">{msg}</Alert></div>}
      <UnifyCentralBanner onDone={setMsg} />
      <div className="mb-4 flex gap-1 overflow-x-auto border-b border-slate-200">
        {tabs.map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)} className={clsx('-mb-px whitespace-nowrap border-b-2 px-4 py-2 text-sm font-medium', tab === k ? 'border-brand-600 text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-700')}>{label}</button>
        ))}
      </div>
      {tab === 'produtos' && <ProductsTab setDialog={(d) => { setMsg(''); setDialog(d); }} initialSearch={busca} />}
      {tab === 'reposicao' && <StockReorderTab />}
      {tab === 'historico' && <MovementsTable />}
      {tab === 'contagens' && <InventoryListPage embedded />}
      {tab === 'validades' && <ExpiringTable />}
      {tab === 'custo' && isOwner && <CostOutList />}

      <Modal open={dialog?.kind === 'new' || dialog?.kind === 'edit'} title={dialog?.kind === 'edit' ? 'Editar produto' : 'Novo produto'} onClose={close} size="lg">
        {(dialog?.kind === 'new' || dialog?.kind === 'edit') && <ProductForm key={dialog.kind === 'edit' ? dialog.product.id : 'new'} product={dialog.kind === 'edit' ? dialog.product : undefined} onClose={close} />}
      </Modal>
      <Modal open={dialog?.kind === 'in'} title={dialog?.kind === 'in' && dialog.product ? `Entrada — ${dialog.product.name}` : 'Entrada de estoque'} onClose={close} size="lg">
        {dialog?.kind === 'in' && (
          <>
            <p className="mb-3 text-sm text-slate-500">Compra (com ou sem nota), devolução de cliente ou estoque inicial. Mercadoria com NF-e: prefira <b>Chegou NF-e (XML ou PDF)</b>. Achou produto a mais na contagem? Use <b>Corrigir</b> na linha do produto.</p>
            <MovementForm key={dialog.product?.id ?? 'x'} allowedTypes={IN_TYPES} defaultProductId={dialog.product?.id} onDone={() => { close(); setMsg('Entrada registrada.'); }} />
          </>
        )}
      </Modal>
      <Modal open={dialog?.kind === 'out'} title={dialog?.kind === 'out' && dialog.product ? `Saída — ${dialog.product.name}` : 'Saída de estoque'} onClose={close} size="lg">
        {dialog?.kind === 'out' && (
          <>
            <p className="mb-3 text-sm text-slate-500">Perda, produto danificado, vencido, devolução ao fornecedor ou venda fora do caixa. Explique o motivo: fica no histórico.</p>
            <MovementForm key={dialog.product?.id ?? 'x'} allowedTypes={OUT_TYPES} defaultProductId={dialog.product?.id} onDone={() => { close(); setMsg('Saída registrada.'); }} />
          </>
        )}
      </Modal>
      <Modal open={dialog?.kind === 'transfer'} title="Transferir entre locais" onClose={close} size="lg">
        {dialog?.kind === 'transfer' && <MovementForm allowedTypes={['transferencia']} onDone={() => { close(); setMsg('Transferência registrada.'); }} />}
      </Modal>
      <Modal open={dialog?.kind === 'correct'} title="Corrigir quantidade (contagem)" onClose={close} size="lg">
        {dialog?.kind === 'correct' && <CorrectQuantity product={dialog.product} onDone={(m) => { close(); if (m) setMsg(m); }} />}
      </Modal>
      <Modal open={dialog?.kind === 'centralZero'} title="Produtos ainda no estoque central" onClose={close} size="lg">
        {dialog?.kind === 'centralZero' && <CentralZeroForm onDone={(m) => { close(); if (m) setMsg(m); }} />}
      </Modal>
      <Modal open={dialog?.kind === 'categories'} title="Categorias" onClose={close}>{dialog?.kind === 'categories' && <CategoriesManager />}</Modal>
      <Modal open={dialog?.kind === 'fiscal'} title="Dados fiscais em lote" onClose={close} size="xl">{dialog?.kind === 'fiscal' && <FiscalBulk onClose={close} />}</Modal>
      <Modal open={dialog?.kind === 'importProducts'} title="Importar produtos" onClose={close} size="lg">{dialog?.kind === 'importProducts' && <ImportProducts onClose={close} />}</Modal>
      <Modal open={dialog?.kind === 'importInventory'} size="xl" title="Importar inventário (PDF ou planilha)" onClose={close}>{dialog?.kind === 'importInventory' && <PdvInventoryImport onDone={close} />}</Modal>
      <Modal open={dialog?.kind === 'costOut'} size="xl" title="Baixa a preço de custo" dismissible={false} onClose={close}>{dialog?.kind === 'costOut' && <CostOutForm onDone={() => { close(); setTab('custo'); }} />}</Modal>
    </>
  );
}

