import { useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gift, Plus, ShoppingBag, Trash2, User, XCircle } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage, qs } from '../lib/api';
import { firstDayOfMonthYMD, formatDateTime, formatMoney, todayYMD, toDecimal } from '../lib/format';
import { Alert, Field, Modal, Spinner } from './ui';

/** Baixa de produtos a preço de custo — somente Proprietários. */
type Kind = 'retirada_socio' | 'brinde' | 'venda_custo';
type Purpose = 'brinde' | 'degustacao' | 'doacao';
interface Options {
  products: { id: string; internal_code: string; name: string; unit_code: string; avg_cost: string | null; sale_price: string | null }[];
  locations: { id: string; code: string; name: string; kind: string; stock: Record<string, string> }[];
  accounts: { id: string; name: string }[];
  methods: { code: string; name: string }[];
}
interface CostOut {
  id: string; number: string; kind: Kind; purpose: Purpose | null; beneficiary: string | null; total_cost: string; notes: string | null; created_at: string;
  created_by_name: string; location_code: string; location_name: string; sale_number: string | null; payment: string | null;
  cancelled: boolean; cancel_reason: string | null; fiscal_status: string | null; fiscal_error: string | null;
  items: { product: string; code: string; unit: string; quantity: string; unitCost: string; total: string }[];
}
export const KIND: Record<Kind, { label: string; hint: string; icon: typeof User }> = {
  retirada_socio: { label: 'Retirada dos sócios', hint: 'Consumo próprio/família. Sai ao custo; não é venda nem despesa (fica fora do resultado no DRE).', icon: User },
  brinde: { label: 'Brinde / degustação / doação', hint: 'Sai ao custo e entra como despesa comercial no DRE.', icon: Gift },
  venda_custo: { label: 'Venda a preço de custo', hint: 'Alguém paga o custo: recebimento no financeiro e NFC-e emitida.', icon: ShoppingBag },
};
const PURPOSE: Record<Purpose, string> = { brinde: 'Brinde', degustacao: 'Degustação', doacao: 'Doação' };

export function CostOutForm({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const opts = useQuery({ queryKey: ['cost-outs', 'options'], queryFn: () => api.get<Options>('/cost-outs/options') });
  const [key] = useState(() => crypto.randomUUID());
  const [kind, setKind] = useState<Kind>('retirada_socio');
  const [purpose, setPurpose] = useState<Purpose>('brinde');
  const [locationId, setLocationId] = useState('');
  const [lines, setLines] = useState([{ productId: '', quantity: '' }]);
  const [who, setWho] = useState('');
  const [doc, setDoc] = useState('');
  const [notes, setNotes] = useState('');
  const [methodCode, setMethodCode] = useState('pix');
  const [accountId, setAccountId] = useState('');
  const o = opts.data;
  const byId = useMemo(() => new Map((o?.products ?? []).map((p) => [p.id, p])), [o]);
  const loc = o?.locations.find((l) => l.id === (locationId || o.locations[0]?.id));
  const lineCents = (l: { productId: string; quantity: string }) => Math.round(Number(toDecimal(l.quantity) || 0) * Math.round(Number(byId.get(l.productId)?.avg_cost ?? 0) * 100));
  const total = lines.reduce((t, l) => t + lineCents(l), 0);
  const save = useMutation({
    mutationFn: () => api.post('/cost-outs', {
      idempotencyKey: key, kind, purpose: kind === 'brinde' ? purpose : null, locationId: loc!.id,
      items: lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, quantity: toDecimal(l.quantity) })),
      beneficiary: who.trim() || null, customerDocument: kind === 'venda_custo' && doc.trim() ? doc : null, notes: notes.trim() || null,
      payment: kind === 'venda_custo' ? { methodCode, accountId } : null,
    }),
    onSuccess: () => { void qc.invalidateQueries(); onDone(); },
  });
  if (opts.isLoading || !o) return <Spinner />;
  const noCost = lines.some((l) => l.productId && !Number(byId.get(l.productId)?.avg_cost));
  const canSave = loc && lines.some((l) => l.productId && Number(toDecimal(l.quantity)) > 0) && !noCost && !save.isPending
    && (kind !== 'venda_custo' ? (who.trim() || notes.trim()) : who.trim().length >= 2 && accountId);
  const submit = (e: FormEvent) => { e.preventDefault(); if (canSave) save.mutate(); };
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <div className="grid gap-2 sm:grid-cols-3">
        {(Object.keys(KIND) as Kind[]).map((k) => {
          const K = KIND[k]; const Icon = K.icon;
          return (
            <button type="button" key={k} onClick={() => setKind(k)} className={clsx('rounded-lg border p-3 text-left', kind === k ? 'border-brand-600 bg-brand-50' : 'border-slate-200 hover:bg-slate-50')}>
              <div className="flex items-center gap-2 font-medium"><Icon className="h-4 w-4" /> {K.label}</div>
              <div className="mt-1 text-xs text-slate-500">{K.hint}</div>
            </button>
          );
        })}
      </div>
      {kind === 'brinde' && (
        <div className="flex gap-2">{(Object.keys(PURPOSE) as Purpose[]).map((p) => (
          <button type="button" key={p} onClick={() => setPurpose(p)} className={clsx('rounded-lg border px-3 py-1.5', purpose === p ? 'border-brand-600 bg-brand-50 font-medium' : 'border-slate-200')}>{PURPOSE[p]}</button>
        ))}</div>
      )}
      <Field label="Sai do estoque de">
        <select className="input" value={loc?.id ?? ''} onChange={(e) => setLocationId(e.target.value)}>
          {o.locations.map((l) => <option key={l.id} value={l.id}>{l.code} — {l.name}</option>)}
        </select>
      </Field>
      <div className="space-y-2">
        {lines.map((l, i) => {
          const p = byId.get(l.productId);
          const avail = p && loc ? Number(loc.stock[p.id] ?? 0) : null;
          const set = (patch: Partial<typeof l>) => setLines(lines.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div key={i} className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 p-2">
              <Field label="Produto">
                <select className="input min-w-[14rem]" value={l.productId} onChange={(e) => set({ productId: e.target.value })}>
                  <option value="">Selecione…</option>
                  {o.products.map((x) => <option key={x.id} value={x.id}>{x.internal_code} — {x.name}</option>)}
                </select>
              </Field>
              <Field label={`Qtd${p ? ` (${p.unit_code})` : ''}`}><input className="input w-24" inputMode="decimal" value={l.quantity} onChange={(e) => set({ quantity: e.target.value })} /></Field>
              <div className="pb-2 text-right">
                {p && (Number(p.avg_cost) ? <div>custo {formatMoney(p.avg_cost!)} · <strong>{formatMoney(lineCents(l) / 100)}</strong></div> : <div className="text-red-700">sem custo no estoque</div>)}
                {avail !== null && <div className={clsx('text-xs', avail < Number(toDecimal(l.quantity) || 0) ? 'text-red-700' : 'text-slate-500')}>saldo em {loc!.code}: {avail}</div>}
              </div>
              {lines.length > 1 && <button type="button" className="btn-ghost mb-1 px-2" onClick={() => setLines(lines.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>}
            </div>
          );
        })}
        <button type="button" className="btn-ghost" onClick={() => setLines([...lines, { productId: '', quantity: '' }])}><Plus className="h-4 w-4" /> Adicionar produto</button>
      </div>
      {noCost && <Alert kind="warning">Produto sem custo no estoque: lance a entrada com custo (compra ou estoque inicial) antes. O sistema não inventa o valor.</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={kind === 'retirada_socio' ? 'Sócio que retirou' : kind === 'brinde' ? 'Para quem / evento / instituição' : 'Comprador (nome)'}>
          <input className="input" value={who} maxLength={120} onChange={(e) => setWho(e.target.value)} />
        </Field>
        {kind === 'venda_custo' && <Field label="CPF do comprador (opcional, sai na nota)"><input className="input" inputMode="numeric" value={doc} onChange={(e) => setDoc(e.target.value)} /></Field>}
      </div>
      {kind === 'venda_custo' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Forma de pagamento">
            <select className="input" value={methodCode} onChange={(e) => setMethodCode(e.target.value)}>{o.methods.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}</select>
          </Field>
          <Field label="Entra na conta">
            <select className="input" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Selecione…</option>{o.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </Field>
        </div>
      )}
      <Field label="Observação"><input className="input" value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} /></Field>
      {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
      <div className="flex items-center justify-between border-t border-slate-200 pt-3">
        <div className="text-base">Total ao custo: <strong>{formatMoney(total / 100)}</strong></div>
        <button className="btn-primary" disabled={!canSave}>{save.isPending ? 'Registrando…' : kind === 'venda_custo' ? 'Registrar venda e emitir NFC-e' : 'Registrar baixa'}</button>
      </div>
    </form>
  );
}

export function CostOutList() {
  const qc = useQueryClient();
  const [from, setFrom] = useState(firstDayOfMonthYMD());
  const [to, setTo] = useState(todayYMD());
  const [kind, setKind] = useState('');
  const [cancel, setCancel] = useState<CostOut | null>(null);
  const [reason, setReason] = useState('');
  const q = useQuery({ queryKey: ['cost-outs', from, to, kind], queryFn: () => api.get<{ rows: CostOut[]; totals: Record<Kind, string> }>(`/cost-outs${qs({ from, to, kind })}`) });
  const doCancel = useMutation({
    mutationFn: () => api.post(`/cost-outs/${cancel!.id}/cancel`, { reason: reason.trim() }),
    onSuccess: () => { setCancel(null); setReason(''); void qc.invalidateQueries(); },
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="De"><input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Até"><input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Field label="Tipo">
          <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Todos</option>{(Object.keys(KIND) as Kind[]).map((k) => <option key={k} value={k}>{KIND[k].label}</option>)}
          </select>
        </Field>
      </div>
      {q.data && (
        <div className="grid gap-2 sm:grid-cols-3">
          {(Object.keys(KIND) as Kind[]).map((k) => <div key={k} className="card p-3"><div className="text-xs text-slate-500">{KIND[k].label}</div><div className="text-lg font-semibold">{formatMoney(q.data.totals[k])}</div></div>)}
        </div>
      )}
      {q.isLoading ? <Spinner /> : !q.data?.rows.length ? <div className="card p-6 text-center text-sm text-slate-500">Nenhuma baixa a preço de custo no período.</div> : (
        <div className="card divide-y divide-slate-100">
          {q.data.rows.map((c) => (
            <div key={c.id} className={clsx('px-4 py-3 text-sm', c.cancelled && 'opacity-60')}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong className={clsx(c.cancelled && 'line-through')}>{KIND[c.kind].label}{c.purpose ? ` · ${PURPOSE[c.purpose]}` : ''}</strong>
                {c.beneficiary && <span>— {c.beneficiary}</span>}
                <span className="text-xs text-slate-500">{formatDateTime(c.created_at)} · {c.location_code} · por {c.created_by_name}</span>
                {c.kind === 'venda_custo' && <span className="text-xs text-slate-500">· venda nº {c.sale_number} · {c.payment}</span>}
                {c.fiscal_status && <span className={clsx('rounded-full px-2 py-0.5 text-xs', c.fiscal_status === 'autorizada' ? 'bg-emerald-100 text-emerald-800' : c.fiscal_status === 'cancelada' ? 'bg-slate-200' : 'bg-amber-100 text-amber-900')}>NFC-e {c.fiscal_status}</span>}
                {c.cancelled && <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">Cancelada: {c.cancel_reason}</span>}
                <span className="ml-auto font-semibold">{formatMoney(c.total_cost)}</span>
                {!c.cancelled && <button className="btn-ghost px-2 text-red-700" title="Cancelar" onClick={() => setCancel(c)}><XCircle className="h-4 w-4" /></button>}
              </div>
              <div className="mt-1 text-xs text-slate-500">{c.items.map((i) => `${Number(i.quantity)} ${i.unit} ${i.product} (${formatMoney(i.unitCost)})`).join(' · ')}{c.notes ? ` — ${c.notes}` : ''}</div>
              {c.fiscal_error && c.fiscal_status !== 'autorizada' && <div className="text-xs text-red-700">{c.fiscal_error}</div>}
            </div>
          ))}
        </div>
      )}
      <Modal open={!!cancel} title="Cancelar baixa a preço de custo" onClose={() => setCancel(null)}>
        {cancel && (
          <div className="space-y-3 text-sm">
            <p>O estoque volta ao local de origem{cancel.kind === 'venda_custo' ? ', o recebimento é estornado e a NFC-e é cancelada na SEFAZ (motivo com 15+ caracteres)' : ''}. O registro original é mantido.</p>
            <Field label="Motivo"><input className="input" value={reason} maxLength={255} onChange={(e) => setReason(e.target.value)} /></Field>
            {doCancel.isError && <Alert>{errorMessage(doCancel.error)}</Alert>}
            <div className="flex justify-end gap-2">
              <button className="btn-ghost" onClick={() => setCancel(null)}>Voltar</button>
              <button className="btn-danger" disabled={reason.trim().length < 5 || doCancel.isPending} onClick={() => doCancel.mutate()}>Confirmar cancelamento</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
