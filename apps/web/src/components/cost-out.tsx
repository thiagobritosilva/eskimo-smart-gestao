import { useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gift, IceCream, Plus, ShoppingBag, Trash2, User, XCircle } from 'lucide-react';
import clsx from 'clsx';
import { ProductPicker, useStockMode } from './stock';
import type { Product } from '../lib/types';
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
  openTerminals: { id: string; code: string; name: string; session_number: string; opened_by_name: string | null }[];
  owners: { id: string; name: string }[];
}
interface CostOut {
  id: string; number: string; kind: Kind; purpose: Purpose | null; beneficiary: string | null; total_cost: string; notes: string | null; created_at: string;
  created_by_name: string; location_code: string; location_name: string; sale_number: string | null; payment: string | null; terminal_code: string | null;
  cancelled: boolean; cancel_reason: string | null; fiscal_status: string | null; fiscal_error: string | null;
  items: { product: string; code: string; unit: string; quantity: string; unitCost: string; total: string }[];
}
export const KIND: Record<Kind, { label: string; hint: string; icon: typeof User }> = {
  retirada_socio: { label: 'Retirada dos sócios', hint: 'Consumo próprio/família. Sem pagamento: fora do resultado no DRE. Com pagamento: vira venda ao custo.', icon: User },
  brinde: { label: 'Brinde / degustação / doação', hint: 'Sem pagamento: despesa comercial no DRE. Com pagamento: vira venda ao custo.', icon: Gift },
  venda_custo: { label: 'Venda a preço de custo (opção antiga)', hint: '', icon: ShoppingBag }, // só para exibir registros antigos
};
const PURPOSE: Record<Purpose, string> = { brinde: 'Brinde', degustacao: 'Degustação para clientes', doacao: 'Doação' };
/**
 * Um só formulário: o motivo é escolhido dentro da janela.
 * Retirada dos sócios: com formas de pagamento (ou sem pagamento). Degustação, brinde e doação: sempre sem pagamento.
 */
type Motive = 'retirada_socio' | 'degustacao' | 'brinde' | 'doacao';
const MOTIVES: Record<Motive, { label: string; hint: string; icon: typeof User; kind: Kind; purpose?: Purpose }> = {
  retirada_socio: { label: 'Retirada dos sócios', hint: 'Consumo próprio/família. Pode ter pagamento (caixa ou conta, com NFC-e); sem pagamento fica fora do resultado no DRE.', icon: User, kind: 'retirada_socio' },
  degustacao: { label: 'Degustação para clientes', hint: 'Produto aberto para clientes provarem na loja. Sem pagamento; despesa comercial no DRE.', icon: IceCream, kind: 'brinde', purpose: 'degustacao' },
  brinde: { label: 'Brinde', hint: 'Sem pagamento; despesa comercial no DRE.', icon: Gift, kind: 'brinde', purpose: 'brinde' },
  doacao: { label: 'Doação', hint: 'Sem pagamento; despesa no DRE.', icon: Gift, kind: 'brinde', purpose: 'doacao' },
};

export function CostOutForm({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const opts = useQuery({ queryKey: ['cost-outs', 'options'], queryFn: () => api.get<Options>('/cost-outs/options') });
  const centralMain = !!useStockMode().data?.centralMain;
  const [key] = useState(() => crypto.randomUUID());
  const [motive, setMotive] = useState<Motive>('retirada_socio');
  const kind = MOTIVES[motive].kind;
  const purpose = MOTIVES[motive].purpose ?? null;
  const tile = motive;
  const [locationId, setLocationId] = useState('');
  const [lines, setLines] = useState([{ productId: '', quantity: '' }]);
  const [who, setWho] = useState('');
  const [doc, setDoc] = useState('');
  const [notes, setNotes] = useState('');
  const [methodCode, setMethodCode] = useState('pix');
  const [accountId, setAccountId] = useState('');
  const [dest, setDest] = useState<'nenhum' | 'caixa' | 'conta'>('nenhum');
  const [terminalId, setTerminalId] = useState('');
  const [pays, setPays] = useState<{ methodCode: string; amount: string }[]>([]);
  const o = opts.data;
  const byId = useMemo(() => new Map((o?.products ?? []).map((p) => [p.id, p])), [o]);
  const loc = o?.locations.find((l) => l.id === (locationId || o.locations[0]?.id));
  const lineCents = (l: { productId: string; quantity: string }) => Math.round(Number(toDecimal(l.quantity) || 0) * Math.round(Number(byId.get(l.productId)?.avg_cost ?? 0) * 100));
  const total = lines.reduce((t, l) => t + lineCents(l), 0);
  const terminal = o?.openTerminals.find((t) => t.id === (terminalId || o.openTerminals[0]?.id));
  // venda sempre tem pagamento; retirada/brinde: opcional
  const destination = kind === 'retirada_socio' ? dest : 'nenhum'; // degustação/brinde/doação: sem pagamento
  const paying = destination !== 'nenhum';
  const useCaixa = destination === 'caixa' && !!terminal;
  const paid = pays.reduce((t, p) => t + Math.round(Number(toDecimal(p.amount) || 0) * 100), 0);
  const paidCash = pays.filter((p) => p.methodCode === 'dinheiro').reduce((t, p) => t + Math.round(Number(toDecimal(p.amount) || 0) * 100), 0);
  const change = Math.max(paid - total, 0);
  const payOk = paid >= total && paid - paidCash <= total;
  const addPay = (code: string) => setPays([...pays, { methodCode: code, amount: (Math.max(total - paid, 0) / 100).toFixed(2).replace('.', ',') }]);
  const save = useMutation({
    mutationFn: () => api.post('/cost-outs', {
      idempotencyKey: key, kind, purpose, locationId: loc!.id,
      items: lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, quantity: toDecimal(l.quantity) })),
      beneficiary: who.trim() || (tile === 'degustacao' && !paying ? 'Clientes da loja' : null), customerDocument: paying && doc.trim() ? doc : null, notes: notes.trim() || null,
      payment: !paying ? null : useCaixa
        ? { destination: 'caixa', terminalId: terminal!.id, payments: pays.filter((p) => Number(toDecimal(p.amount)) > 0).map((p) => ({ methodCode: p.methodCode, amount: toDecimal(p.amount) })) }
        : { destination: 'conta', methodCode, accountId },
    }),
    onSuccess: () => { void qc.invalidateQueries(); onDone(); },
  });
  if (opts.isLoading || !o) return <Spinner />;
  const noCost = lines.some((l) => l.productId && !Number(byId.get(l.productId)?.avg_cost));
  const canSave = loc && lines.some((l) => l.productId && Number(toDecimal(l.quantity)) > 0) && !noCost && !save.isPending
    && (kind !== 'retirada_socio' || !!who)
    && (!paying ? (tile === 'degustacao' || who.trim() || notes.trim()) : who.trim().length >= 2 && (useCaixa ? payOk : destination === 'conta' && !!accountId));
  const submit = (e: FormEvent) => { e.preventDefault(); if (canSave) save.mutate(); };
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <Field label="Motivo da retirada">
        <select className="input" value={motive} onChange={(e) => { setMotive(e.target.value as Motive); setWho(''); }}>
          {(Object.keys(MOTIVES) as Motive[]).map((m) => <option key={m} value={m}>{MOTIVES[m].label}</option>)}
        </select>
      </Field>
      <p className="-mt-2 text-xs text-slate-500">{MOTIVES[motive].hint}</p>
      <Field label="Sai do estoque de">
        <select className="input" value={loc?.id ?? ''} onChange={(e) => setLocationId(e.target.value)}>
          {o.locations.filter((l) => !centralMain || l.kind !== 'freezer').map((l) => <option key={l.id} value={l.id}>{l.kind === 'central' ? (centralMain ? 'Estoque central' : 'Todos os freezers (estoque central)') : `${l.code} — ${l.name}`}</option>)}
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
<div className="min-w-[16rem] sm:min-w-[22rem]"><ProductPicker products={o.products as unknown as Product[]} value={l.productId} onChange={(id) => set({ productId: id })} placeholder="Pesquisar produto (nome, código ou código de barras)" /></div>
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
        <Field label={kind === 'retirada_socio' ? 'Sócio que retirou' : tile === 'degustacao' ? 'Ocasião (opcional — ex.: lançamento do sabor)' : tile === 'doacao' ? 'Instituição / para quem' : 'Para quem / evento'}>
          {kind === 'retirada_socio'
            ? <select className="input" value={who} onChange={(e) => setWho(e.target.value)}>
                <option value="">Selecione o sócio…</option>
                {o.owners.map((ow) => <option key={ow.id} value={ow.name}>{ow.name}</option>)}
              </select>
            : <input className="input" value={who} maxLength={120} onChange={(e) => setWho(e.target.value)} />}
        </Field>
        {paying && <Field label="CPF de quem paga (opcional, sai na nota)"><input className="input" inputMode="numeric" value={doc} onChange={(e) => setDoc(e.target.value)} /></Field>}
      </div>
      {kind === 'retirada_socio' && (
        <div className="space-y-3 rounded-lg border border-slate-200 p-3">
          <div className="text-xs font-semibold uppercase text-slate-500">Pagamento</div>
          <div className="flex flex-wrap gap-2">
            {([['nenhum', 'Sem pagamento'], ['caixa', 'Entrar no caixa aberto'], ['conta', 'Direto numa conta']] as ['nenhum' | 'caixa' | 'conta', string][]).map(([k, l]) => (
              <button type="button" key={k} onClick={() => setDest(k)} className={clsx('rounded-lg border px-3 py-1.5', destination === k ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-200')}>{l}</button>
            ))}
          </div>
          {!paying && <p className="text-xs text-slate-500">Só sai do estoque ao custo, sem entrada de dinheiro e sem nota.</p>}
          {destination === 'caixa' && !o.openTerminals.length && <Alert kind="warning">Nenhum caixa aberto agora. Abra um caixa ou use "Direto numa conta".</Alert>}
          {useCaixa && (
            <>
              <Field label="Caixa">
                <select className="input" value={terminal!.id} onChange={(e) => setTerminalId(e.target.value)}>
                  {o.openTerminals.map((t) => <option key={t.id} value={t.id}>{t.code} — {t.name} (aberto por {t.opened_by_name ?? '—'})</option>)}
                </select>
              </Field>
              <div>
                <div className="mb-1 text-xs text-slate-500">Formas de pagamento (pode dividir):</div>
                <div className="flex flex-wrap gap-2">
                  {[['credito', 'Crédito'], ['debito', 'Débito'], ['pix', 'Pix'], ['dinheiro', 'Dinheiro']].filter(([c]) => o.methods.some((m) => m.code === c)).map(([c, l]) => (
                    <button type="button" key={c} className="btn-secondary" disabled={paid >= total && c !== 'dinheiro'} onClick={() => addPay(c)}><Plus className="h-4 w-4" /> {l}</button>
                  ))}
                </div>
                <div className="mt-2 space-y-1">
                  {pays.map((p, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <span className="w-24">{o.methods.find((m) => m.code === p.methodCode)?.name}</span>
                      <input className="input w-32" inputMode="decimal" value={p.amount} onChange={(e) => setPays(pays.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
                      <button type="button" className="btn-ghost px-2" onClick={() => setPays(pays.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>
                    </div>
                  ))}
                </div>
                <div className="mt-1 text-xs">
                  {paid < total ? <span className="text-red-700">Falta receber {formatMoney((total - paid) / 100)}</span>
                    : paid - paidCash > total ? <span className="text-red-700">Cartão/Pix maior que o total</span>
                    : change > 0 ? <span className="font-medium text-emerald-700">Troco: {formatMoney(change / 100)}</span> : <span className="text-emerald-700">Pagamento completo</span>}
                </div>
                <p className="mt-1 text-xs text-slate-500">Dinheiro entra na gaveta do caixa; cartão e Pix vão para Contas a receber na consolidação do dia (com o prazo e a taxa de cada forma), como nas vendas do caixa.</p>
              </div>
            </>
          )}
          {destination === 'conta' && (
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
        </div>
      )}
      <Field label="Observação"><input className="input" value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} /></Field>
      {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
      <div className="flex items-center justify-between border-t border-slate-200 pt-3">
        <div className="text-base">Total ao custo: <strong>{formatMoney(total / 100)}</strong></div>
        <button className="btn-primary" disabled={!canSave}>{save.isPending ? 'Registrando…' : paying ? 'Registrar e emitir NFC-e' : 'Registrar baixa'}</button>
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
            <option value="">Todos</option>{(Object.keys(KIND) as Kind[]).filter((k) => k !== 'venda_custo').map((k) => <option key={k} value={k}>{KIND[k].label}</option>)}
          </select>
        </Field>
      </div>
      {q.data && (
        <div className="grid gap-2 sm:grid-cols-3">
          {(Object.keys(KIND) as Kind[]).filter((k) => k !== 'venda_custo' || Number(q.data.totals[k]) > 0).map((k) => <div key={k} className="card p-3"><div className="text-xs text-slate-500">{KIND[k].label}</div><div className="text-lg font-semibold">{formatMoney(q.data.totals[k])}</div></div>)}
        </div>
      )}
      {q.isLoading ? <Spinner /> : !q.data?.rows.length ? <div className="card p-6 text-center text-sm text-slate-500">Nenhuma baixa a preço de custo no período.</div> : (
        <div className="card divide-y divide-slate-100">
          {q.data.rows.map((c) => (
            <div key={c.id} className={clsx('px-4 py-3 text-sm', c.cancelled && 'opacity-60')}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong className={clsx(c.cancelled && 'line-through')}>{c.purpose === 'degustacao' ? 'Degustação para clientes' : `${KIND[c.kind].label}${c.purpose ? ` · ${PURPOSE[c.purpose]}` : ''}`}</strong>
                {c.beneficiary && <span>— {c.beneficiary}</span>}
                <span className="text-xs text-slate-500">{formatDateTime(c.created_at)} · {c.location_code} · por {c.created_by_name}</span>
                {c.sale_number && <span className="text-xs text-slate-500">· pago · venda nº {c.sale_number} · {c.payment}{c.terminal_code ? ` · caixa ${c.terminal_code}` : ''}</span>}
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
            <p>O estoque volta ao local de origem{cancel.sale_number ? ', o recebimento é estornado (dinheiro sai da gaveta do caixa) e a NFC-e é cancelada na SEFAZ (motivo com 15+ caracteres)' : ''}. O registro original é mantido.</p>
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
