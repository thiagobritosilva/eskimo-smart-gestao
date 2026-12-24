import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowLeftRight, ClipboardCheck, History, Minus, Pencil, Plus, Scale, Undo2 } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney, formatMoneyOrDash, formatQty, fromDecimal, toDecimal } from '../lib/format';
import type { Balance, InventoryCountSummary } from '../lib/types';
import { MovementForm, useActiveProducts, useLocations, useStockMode } from '../components/stock';
import { CorrectQuantity } from './StockHubPage';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { MovementsTable } from './StockPage';

function EditFreezer({ id, initial, onClose }: { id: string; initial: { physical_location: string | null; capacity_liters: string | null; status: string | null; notes: string | null }; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    physicalLocation: initial.physical_location ?? '',
    capacityLiters: fromDecimal(initial.capacity_liters),
    status: initial.status ?? 'operando',
    notes: initial.notes ?? '',
  });
  const m = useMutation({
    mutationFn: () => api.patch(`/freezers/${id}`, { ...f, capacityLiters: toDecimal(f.capacityLiters) || null, physicalLocation: f.physicalLocation || null, notes: f.notes || null }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['locations'] }); onClose(); },
  });
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <Field label="Localização física"><input className="input" maxLength={120} value={f.physicalLocation} onChange={(e) => setF({ ...f, physicalLocation: e.target.value })} placeholder="Ex.: salão, ao lado do caixa" /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Capacidade (litros)"><input className="input" inputMode="decimal" value={f.capacityLiters} onChange={(e) => setF({ ...f, capacityLiters: e.target.value })} /></Field>
        <Field label="Status">
          <select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
            <option value="operando">Operando</option><option value="manutencao">Em manutenção</option><option value="inativo">Inativo</option>
          </select>
        </Field>
      </div>
      <Field label="Observações"><textarea className="input" rows={3} maxLength={500} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button><button className="btn-primary" disabled={m.isPending}>Salvar</button></div>
    </form>
  );
}

function LocationMin({ b, onClose }: { b: Balance; onClose: () => void }) {
  const qc = useQueryClient();
  const [v, setV] = useState(fromDecimal(b.location_min_qty));
  const m = useMutation({
    mutationFn: () => api.put('/stock/location-min', { productId: b.product_id, locationId: b.location_id, minQty: v.trim() ? toDecimal(v) : null }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['balances'] }); void qc.invalidateQueries({ queryKey: ['locations'] }); onClose(); },
  });
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <p className="text-sm text-slate-600">Quantidade mínima de <strong>{b.product_name}</strong> neste local. Abaixo dela, o freezer aparece com alerta de estoque baixo. Deixe em branco para remover.</p>
      <Field label={`Mínimo (${b.unit_code})`}><input className="input" inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} /></Field>
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button><button className="btn-primary" disabled={m.isPending}>Salvar</button></div>
    </form>
  );
}

type Dialog = 'in' | 'out' | 'transfer' | 'edit' | { min: Balance } | { update: string | null } | { map: MapRow | null } | null;

interface FreezerTotal { product_id: string; internal_code: string; product_name: string; unit_code: string; quantity: string; cost_value?: string | null; sale_value: string | null; next_expiry: string | null; freezers: string | null }

/** Estoque central = total dos freezers: cada produto somado em todos os freezers, com onde está. */
function FreezerTotalsTable({ canCost }: { canCost: boolean }) {
  const q = useQuery({ queryKey: ['freezer-totals'], queryFn: () => api.get<FreezerTotal[]>('/stock/freezer-totals') });
  if (q.isLoading) return <Spinner />;
  if (!q.data?.length) return <div className="card px-6 py-12 text-center text-sm text-slate-500">Nenhum produto nos freezers.</div>;
  return (
    <div className="card overflow-x-auto">
      <table className="min-w-full divide-y divide-slate-200">
        <thead className="bg-slate-50"><tr>
          <th className="th">Produto</th><th className="th text-right">Total nos freezers</th><th className="th">Onde está</th><th className="th">Próx. validade</th>
          {canCost && <th className="th text-right">Valor (custo)</th>}<th className="th text-right">Valor (venda)</th>
        </tr></thead>
        <tbody className="divide-y divide-slate-100">
          {q.data.map((b) => (
            <tr key={b.product_id}>
              <td className="td"><div className="font-medium">{b.product_name}</div><div className="font-mono text-xs text-slate-500">{b.internal_code}</div></td>
              <td className="td text-right font-semibold tabular-nums">{formatQty(b.quantity, b.unit_code)}</td>
              <td className="td text-xs text-slate-600">{b.freezers}</td>
              <td className="td whitespace-nowrap">{b.next_expiry ? formatDate(b.next_expiry) : '—'}</td>
              {canCost && <td className="td text-right tabular-nums">{formatMoneyOrDash(b.cost_value ?? null)}</td>}
              <td className="td text-right tabular-nums">{formatMoneyOrDash(b.sale_value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Atualizar a quantidade de um produto NESTE freezer ("contei X aqui"); oferece zerar o estoque central do produto. */
function UpdateHere({ locationId, productId, onDone }: { locationId: string; productId: string | null; onDone: (msg: string) => void }) {
  const products = useActiveProducts();
  const [pid, setPid] = useState(productId ?? '');
  if (products.isLoading) return <Spinner />;
  const product = products.data?.find((p) => p.id === pid);
  return (
    <div className="space-y-4">
      {!productId && (
        <Field label="Produto">
          <select className="input" value={pid} onChange={(e) => setPid(e.target.value)} autoFocus>
            <option value="">Selecione…</option>
            {products.data?.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.internal_code}</option>)}
          </select>
        </Field>
      )}
      {product ? <CorrectQuantity key={product.id} product={product} fixedLocationId={locationId} onDone={onDone} /> : productId ? <Alert>Produto inativo ou não encontrado.</Alert> : null}
    </div>
  );
}

interface MapRow { product_id: string; product_name: string; internal_code: string; unit_code: string; quantity: string; updated_at: string; updated_by_name: string | null }

/** Mapa do freezer (organização): o que está guardado nele. Atualizar não mexe no estoque (o estoque é o central). */
function FreezerMapEdit({ locationId, row, onDone }: { locationId: string; row: MapRow | null; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const products = useActiveProducts();
  const [pid, setPid] = useState(row?.product_id ?? '');
  const [q, setQ] = useState(row ? fromDecimal(row.quantity) : '');
  const m = useMutation({
    mutationFn: () => api.put(`/freezers/${locationId}/map`, { productId: pid, quantity: toDecimal(q) || '0' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['freezer-map'] });
      const name = row?.product_name ?? products.data?.find((p) => p.id === pid)?.name ?? 'Produto';
      onDone(`${name}: mapa do freezer atualizado (${q.trim() || '0'}). O estoque não foi alterado.`);
    },
  });
  return (
    <form className="space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      {row ? <div className="rounded-lg bg-slate-50 p-3"><b>{row.product_name}</b> <span className="text-slate-500">· {row.internal_code}</span><div className="text-slate-500">No mapa hoje: {formatQty(row.quantity, row.unit_code)}</div></div> : (
        <Field label="Produto">
          <select className="input" required value={pid} onChange={(e) => setPid(e.target.value)} autoFocus>
            <option value="">Selecione…</option>
            {products.data?.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.internal_code}</option>)}
          </select>
        </Field>
      )}
      <Field label="Quantidade guardada neste freezer" hint="0 tira o produto do mapa"><input autoFocus={!!row} className="input text-center text-2xl font-bold" inputMode="decimal" required value={q} onChange={(e) => setQ(e.target.value)} aria-label="Quantidade no freezer" /></Field>
      <p className="text-xs text-slate-500">O mapa serve para organizar e repor o freezer. Vendas, compras e correções de estoque são feitas no <b>estoque central</b>.</p>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => onDone('')}>Cancelar</button><button className="btn-primary" disabled={m.isPending || !pid}>Salvar no mapa</button></div>
    </form>
  );
}

export function LocationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canCost = can('products.view_cost');
  const qc = useQueryClient();
  const locations = useLocations();
  const [tab, setTab] = useState<'estoque' | 'historico'>('estoque');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [msg, setMsg] = useState('');
  const balances = useQuery({ queryKey: ['balances', id], queryFn: () => api.get<Balance[]>(`/stock/balances${qs({ locationId: id })}`) });
  const mode = useStockMode();
  const centralMain = !!mode.data?.centralMain;
  const mapQ = useQuery({ queryKey: ['freezer-map', id], enabled: centralMain, queryFn: () => api.get<MapRow[]>(`/freezers/${id}/map`) });
  const counts = useQuery({ queryKey: ['inventory', 'open', id], queryFn: () => api.get<InventoryCountSummary[]>(`/inventory-counts${qs({ locationId: id, status: 'aberta' })}`) });
  const openCount = useMutation({
    mutationFn: () => api.post<{ id: string }>('/inventory-counts', { locationId: id }),
    onSuccess: (c) => { void qc.invalidateQueries({ queryKey: ['inventory'] }); navigate(`/inventario/${c.id}`); },
  });

  const [returnKey, setReturnKey] = useState(() => crypto.randomUUID());
  const returnStock = useMutation({
    mutationFn: () => api.post<{ items: number }>(`/carts/${id}/return-stock`, { idempotencyKey: returnKey }),
    onSuccess: () => {
      setReturnKey(crypto.randomUUID());
      setMsg('Estoque do carrinho devolvido ao estoque central (transferência registrada no histórico).');
      for (const k of ['locations', 'balances', 'carts', 'movements', 'product-stock', 'dashboard']) void qc.invalidateQueries({ queryKey: [k] });
    },
  });
  const loc = locations.data?.find((l) => l.id === id);
  if (locations.isLoading) return <Spinner />;
  if (!loc) return <Alert>Localização não encontrada.</Alert>;
  const close = () => setDialog(null);
  const open = counts.data?.[0];
  const isFreezer = loc.kind === 'freezer';
  const isCart = loc.kind === 'carrinho';
  const isCentral = loc.kind === 'central' && !centralMain; // "central = total dos freezers" (regra antiga)
  const mapMode = isFreezer && centralMain; // freezer só organização: mostra o mapa
  // o central é exibido como o total dos freezers (regra antiga); com o central como principal, mostra o próprio saldo
  const mapItems = mapQ.data ?? [];
  const shown = mapMode
    ? { ...loc, products_count: mapItems.length, total_qty: String(mapItems.reduce((t, r) => t + Number(r.quantity), 0)) }
    : isCentral && loc.freezers_total ? loc.freezers_total : loc;

  return (
    <>
      <Link to={isCart ? '/carrinhos' : '/freezers'} className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink-900"><ArrowLeft className="h-4 w-4" /> {isCart ? 'Carrinhos' : 'Freezers'}</Link>
      <PageHeader
        title={loc.name}
        subtitle={[
          isCart ? `Carrinho de picolé${loc.open_rental ? ` · alugado para ${loc.open_rental.renter_name}` : loc.next_rental ? ` · reservado para ${loc.next_rental.renter_name} (retirada em ${formatDate(loc.next_rental.started_on)})` : ' · disponível'}` : isFreezer ? (loc.ownership === 'eskimo' ? 'Propriedade da Eskimo (franquia)' : 'Propriedade da loja') + (mapMode ? ' · só organização (mapa)' : '') : centralMain ? 'Estoque principal da loja' : `Total de todos os freezers (${loc.freezers_total?.freezers_count ?? 0})`,
          loc.physical_location,
          loc.capacity_liters ? `${formatQty(loc.capacity_liters)} L` : null,
        ].filter(Boolean).join(' · ')}
        actions={mapMode ? (
          <>
            <button className="btn-primary" onClick={() => setDialog({ map: null })}><Plus className="h-4 w-4" /> Adicionar ao mapa</button>
            {can('freezers.manage') && <button className="btn-ghost" onClick={() => setDialog('edit')}><Pencil className="h-4 w-4" /> Editar</button>}
          </>
        ) :
          <>
            {isCart && Number(loc.total_qty) > 0 && can('stock.move') && <button className="btn-primary" disabled={returnStock.isPending} onClick={() => { if (confirm(`Devolver ao estoque central tudo o que está no ${loc.name} (${formatQty(loc.total_qty)} un.)?`)) returnStock.mutate(); }}><Undo2 className="h-4 w-4" /> {returnStock.isPending ? 'Devolvendo…' : 'Devolver tudo ao estoque central'}</button>}
            {!isCentral && !isCart && can('stock.adjust') && <button className="btn-primary" onClick={() => setDialog({ update: null })}><Scale className="h-4 w-4" /> Atualizar quantidade</button>}
            {!isCentral && !isCart && can('stock.move') && <button className={can('stock.adjust') ? 'btn-secondary' : 'btn-primary'} onClick={() => setDialog('in')}><Plus className="h-4 w-4" /> Adicionar</button>}
            {!isCentral && (can('stock.move') || can('stock.loss')) && <button className="btn-secondary" onClick={() => setDialog('out')}><Minus className="h-4 w-4" /> Retirar</button>}
            {!isCart && can('stock.move') && <button className="btn-secondary" onClick={() => setDialog('transfer')}><ArrowLeftRight className="h-4 w-4" /> Transferir</button>}
            {isCentral || isCart ? null : open ? (
              <Link className="btn-secondary" to={`/inventario/${open.id}`}><ClipboardCheck className="h-4 w-4" /> Contagem nº {open.number} aberta</Link>
            ) : can('stock.count') && (
              <button className="btn-secondary" disabled={openCount.isPending} onClick={() => openCount.mutate()}><ClipboardCheck className="h-4 w-4" /> Contagem física</button>
            )}
            {isFreezer && can('freezers.manage') && <button className="btn-ghost" onClick={() => setDialog('edit')}><Pencil className="h-4 w-4" /> Editar</button>}
          </>
        }
      />
      {msg && <div className="mb-4"><Alert kind="success">{msg}</Alert></div>}
      {returnStock.error && <div className="mb-4"><Alert>{errorMessage(returnStock.error)}</Alert></div>}
      {isCart && Number(loc.total_qty) > 0 && <div className="mb-4"><Alert kind="warning">Carrinho não guarda estoque: os produtos são vendidos ao locatário junto com o aluguel. Os <strong>{formatQty(loc.total_qty)}</strong> un. abaixo ficaram de carregamentos anteriores — use <b>Devolver tudo ao estoque central</b>.</Alert></div>}
      {isCart && Number(loc.total_qty) === 0 && <div className="mb-4"><Alert kind="info">Carrinho não guarda estoque: os produtos são vendidos ao locatário junto com o aluguel (Carrinhos › Alugar › Adicionar produtos e faturar).</Alert></div>}
      {openCount.error && <div className="mb-4"><Alert>{errorMessage(openCount.error)}</Alert></div>}
      {loc.status && loc.status !== 'operando' && <div className="mb-4"><Alert kind="warning">Equipamento {loc.status === 'manutencao' ? 'em manutenção' : 'inativo'}.{loc.notes ? ` ${loc.notes}` : ''}</Alert></div>}

      <div className="mb-6 grid gap-3 sm:grid-cols-4">
        <div className="card p-4"><div className="text-xs uppercase text-slate-500">Produtos</div><div className="mt-1 text-2xl font-bold">{shown.products_count}</div></div>
        <div className="card p-4"><div className="text-xs uppercase text-slate-500">Quantidade</div><div className="mt-1 text-2xl font-bold">{formatQty(shown.total_qty)}</div></div>
        {canCost && !mapMode && <div className="card p-4"><div className="text-xs uppercase text-slate-500">Valor pelo custo</div><div className="mt-1 text-2xl font-bold">{formatMoney(shown.cost_value ?? '0')}</div>{!isCentral && !!loc.items_without_cost && <div className="text-xs text-amber-700">{loc.items_without_cost} sem custo</div>}</div>}
        {canCost && !mapMode && <div className="card p-4"><div className="text-xs uppercase text-slate-500">Potencial de venda</div><div className="mt-1 text-2xl font-bold">{formatMoney(shown.sale_value)}</div>{!isCentral && loc.items_without_price > 0 && <div className="text-xs text-amber-700">{loc.items_without_price} sem preço</div>}</div>}
      </div>

      <div className="mb-4 flex gap-1 border-b border-slate-200">
        {(['estoque', 'historico'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={clsx('-mb-px flex items-center gap-1.5 border-b-2 px-4 py-2 text-sm font-medium', tab === t ? 'border-brand-600 text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-700')}>
            {t === 'estoque' ? (mapMode ? 'Mapa do freezer' : 'Inventário atual') : <><History className="h-4 w-4" /> Histórico</>}
          </button>
        ))}
      </div>

      {tab === 'estoque' && mapMode ? (
        mapQ.isLoading ? <Spinner /> : (
          <div className="space-y-3">
            <Alert kind="info">Os freezers são só para organização: este é o <b>mapa</b> do que está guardado aqui. Atualizar o mapa não mexe no estoque — o estoque oficial é o <b>estoque central</b>.</Alert>
            {!mapItems.length ? <div className="card px-6 py-12 text-center text-sm text-slate-500">Mapa vazio. Use “Adicionar ao mapa” para registrar o que está neste freezer.</div> : (
              <div className="card overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200">
                  <thead className="bg-slate-50"><tr><th className="th">Produto</th><th className="th text-right">No freezer</th><th className="th">Atualizado</th><th className="th" /></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {mapItems.map((r) => (
                      <tr key={r.product_id}>
                        <td className="td"><div className="font-medium">{r.product_name}</div><div className="font-mono text-xs text-slate-500">{r.internal_code}</div></td>
                        <td className="td text-right font-semibold tabular-nums">{formatQty(r.quantity, r.unit_code)}</td>
                        <td className="td whitespace-nowrap text-xs text-slate-500">{formatDateTime(r.updated_at)}{r.updated_by_name ? ` · ${r.updated_by_name}` : ''}</td>
                        <td className="td text-right"><button className="btn-ghost px-2 py-1 text-xs text-violet-700" onClick={() => setDialog({ map: r })}><Scale className="h-4 w-4" /> Atualizar</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )
      ) : tab === 'estoque' && isCentral ? (
        <div className="space-y-6">
          <FreezerTotalsTable canCost={canCost} />
          {!!balances.data?.length && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
              <p><b>Ainda registrado só no estoque central</b> (não atualizado pela contagem dos freezers — não entra no total acima):</p>
              <ul className="mt-2 space-y-0.5">{balances.data.map((b) => <li key={b.product_id}>{b.product_name} <span className="font-mono text-xs">{b.internal_code}</span>: <b>{formatQty(b.quantity, b.unit_code)}</b></li>)}</ul>
              {can('stock.adjust') && <Link to="/estoque" className="btn-secondary mt-3 inline-flex py-1 text-xs">Revisar e zerar em Estoque e produtos</Link>}
            </div>
          )}
        </div>
      ) : tab === 'estoque' ? (
        balances.isLoading ? <Spinner /> : !balances.data?.length ? (
          <div className="card px-6 py-12 text-center text-sm text-slate-500">Nenhum produto neste local.</div>
        ) : (
          <div className="card overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200">
              <thead className="bg-slate-50"><tr>
                <th className="th">Produto</th><th className="th text-right">Quantidade</th><th className="th text-right">Mínimo no local</th>
                <th className="th">Próx. validade</th>{canCost && <th className="th text-right">Valor (custo)</th>}{canCost && <th className="th text-right">Valor (venda)</th>}{can('stock.adjust') && <th className="th" />}
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {balances.data.map((b) => (
                  <tr key={b.product_id} className={clsx(b.below_location_min && 'bg-red-50/50')}>
                    <td className="td"><div className="font-medium">{b.product_name}</div><div className="font-mono text-xs text-slate-500">{b.internal_code}</div></td>
                    <td className="td text-right font-semibold tabular-nums">{formatQty(b.quantity, b.unit_code)}</td>
                    <td className="td text-right tabular-nums">
                      <button disabled={!can('freezers.manage')} className={clsx('rounded px-1.5 py-0.5 hover:bg-slate-100 disabled:hover:bg-transparent', b.below_location_min && 'font-semibold text-red-700')} onClick={() => setDialog({ min: b })}>
                        {b.location_min_qty ? formatQty(b.location_min_qty) : can('freezers.manage') ? <span className="text-slate-400">definir</span> : '—'}
                      </button>
                    </td>
                    <td className="td whitespace-nowrap">{b.next_expiry ? formatDate(b.next_expiry) : '—'}</td>
                    {canCost && <td className="td text-right tabular-nums">{formatMoneyOrDash(b.cost_value)}</td>}
                    {canCost && <td className="td text-right tabular-nums">{formatMoneyOrDash(b.sale_value)}</td>}
                    {can('stock.adjust') && <td className="td text-right"><button className="btn-ghost px-2 py-1 text-xs text-violet-700" onClick={() => setDialog({ update: b.product_id })}><Scale className="h-4 w-4" /> Atualizar</button></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (
        <MovementsTable locationId={id} />
      )}

      <Modal open={typeof dialog === 'object' && dialog !== null && 'update' in dialog} title={`Atualizar quantidade em ${loc.name}`} onClose={close} size="lg">
        {typeof dialog === 'object' && dialog !== null && 'update' in dialog && <UpdateHere locationId={loc.id} productId={dialog.update} onDone={(m) => { close(); setMsg(m); }} />}
      </Modal>
      <Modal open={typeof dialog === 'object' && dialog !== null && 'map' in dialog} title={`Mapa de ${loc.name}`} onClose={close}>
        {typeof dialog === 'object' && dialog !== null && 'map' in dialog && <FreezerMapEdit locationId={loc.id} row={dialog.map} onDone={(m) => { close(); if (m) setMsg(m); }} />}
      </Modal>
      <Modal open={dialog === 'in'} title={`Adicionar em ${loc.name}`} onClose={close} size="lg">
        {dialog === 'in' && <MovementForm defaultTo={id} allowedTypes={['entrada_compra', 'entrada_inicial', 'devolucao_cliente']} onDone={close} />}
      </Modal>
      <Modal open={dialog === 'out'} title={`Retirar de ${loc.name}`} onClose={close} size="lg">
        {dialog === 'out' && <MovementForm defaultFrom={id} allowedTypes={['saida_venda', 'perda', 'avaria', 'vencido', 'devolucao_fornecedor']} onDone={close} />}
      </Modal>
      <Modal open={dialog === 'transfer'} title={`Transferir a partir de ${loc.name}`} onClose={close} size="lg">
        {dialog === 'transfer' && <MovementForm defaultType="transferencia" defaultFrom={id} allowedTypes={['transferencia']} onDone={close} />}
      </Modal>
      <Modal open={dialog === 'edit'} title={`Editar ${loc.name}`} onClose={close}>
        {dialog === 'edit' && <EditFreezer id={loc.id} initial={loc} onClose={close} />}
      </Modal>
      <Modal open={typeof dialog === 'object' && dialog !== null && 'min' in dialog} title="Mínimo por localização" onClose={close}>
        {typeof dialog === 'object' && dialog !== null && 'min' in dialog && <LocationMin b={dialog.min} onClose={close} />}
      </Modal>
    </>
  );
}
