import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight, CheckCircle2, ChevronLeft, ChevronRight, FileUp, ListFilter, Scale, Tags, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage, qs } from '../lib/api';
import { useAuth, useIsOwner } from '../lib/auth';
import { formatDate, formatMoney, todayYMD } from '../lib/format';
import { invalidateFinance, useFinAccounts, useFinCategories } from '../lib/finance';
import { Alert, Field, Modal, Spinner } from './ui';

/**
 * Extrato do banco importado (Bradesco .XMLS ou OFX).
 * Mostra de onde veio cada entrada (maquininha, Pix de cliente, transferência entre contas da empresa…)
 * e para onde foi cada saída; o que ainda não está no financeiro fica "pendente" para lançar,
 * dar baixa numa conta existente, registrar como transferência ou apontar o movimento que já existe.
 */

interface Line {
  id: string; postedOn: string; eventOn: string; kind: string; counterparty: string | null; detail: string; doc: string | null;
  direction: 'entrada' | 'saida'; amount: string; balanceAfter: string | null;
  group: string; groupLabel: string; label: string; suggestedCategoryId: string | null; ruleId: string | null; partnerId: string | null;
  status: 'pendente' | 'no_financeiro'; linkHow: 'conferido' | 'lancado' | 'baixa' | 'transferencia' | null;
  transactionId: string | null; transactionNumber: string | null; transactionDescription: string | null;
}
interface Source { direction: 'entrada' | 'saida'; group: string; groupLabel: string; label: string; count: number; total: string }
interface Data {
  from: string; to: string; lines: Line[]; bySource: Source[];
  totals: { entradas: string; saidas: string; pendentes: number; linhas: number };
  weekday: { dow: number; count: number; total: string }[];
  balance: { on: string; bank: string; system: string | null } | null;
  groups: { code: string; label: string; direction: 'entrada' | 'saida' | 'ambos' }[];
}
interface Preview {
  account: string; bank: string; bankRef: string | null; periodFrom: string; periodTo: string; closingBalance: string | null;
  linesTotal: number; linesNew: number; linesExisting: number; entradas: string; saidas: string; entradasNovas: string; saidasNovas: string; blocker: string | null;
}
interface Rule { id: string; match: string; group_code: string; label: string | null; category_id: string | null; category_name: string | null }

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const DOW = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const HOW: Record<string, string> = { conferido: 'Conferido com movimento existente', lancado: 'Lançado pelo extrato', baixa: 'Baixa de conta', transferencia: 'Transferência entre contas' };
const cents = (v: string | number) => Math.round(Number(v) * 100);
function monthRange(ym: string) {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, '0')}`, label: `${MONTHS[m - 1]!.charAt(0).toUpperCase()}${MONTHS[m - 1]!.slice(1)} de ${y}` };
}
function shiftMonth(ym: string, delta: number) {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
export async function toBase64(f: File) {
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
const ACC_KEY = 'esg:extrato-conta';
const safeGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const safeSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } };

export function BankStatementTab() {
  const { can } = useAuth();
  const accounts = useFinAccounts();
  const banks = (accounts.data ?? []).filter((a) => a.kind !== 'caixa' && a.is_active);
  const [accountId, setAccountId] = useState<string>(() => safeGet(ACC_KEY) ?? '');
  useEffect(() => {
    if (banks.length && !banks.some((b) => b.id === accountId)) setAccountId(banks[0]!.id);
  }, [banks, accountId]);
  const [ym, setYm] = useState(() => todayYMD().slice(0, 7));
  const range = monthRange(ym);
  const [dir, setDir] = useState<'todas' | 'entrada' | 'saida'>('todas');
  const [group, setGroup] = useState('');
  const [label, setLabel] = useState('');
  const [status, setStatus] = useState<'todos' | 'pendente' | 'no_financeiro'>('todos');
  const [q, setQ] = useState('');
  const [importing, setImporting] = useState(false);
  const [rules, setRules] = useState(false);
  const [resolve, setResolve] = useState<Line | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());

  const data = useQuery({
    queryKey: ['fin', 'bank-lines', accountId, range.from, range.to], enabled: !!accountId,
    queryFn: () => api.get<Data>(`/finance/bank-statements/lines${qs({ accountId, from: range.from, to: range.to })}`),
  });
  const d = data.data;
  const lines = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (d?.lines ?? []).filter((l) => (dir === 'todas' || l.direction === dir) && (!group || l.group === group) && (!label || l.label === label)
      && (status === 'todos' || l.status === status)
      && (!t || `${l.label} ${l.detail} ${l.doc ?? ''} ${l.amount}`.toLowerCase().includes(t)));
  }, [d, dir, group, label, status, q]);
  const fIn = lines.filter((l) => l.direction === 'entrada').reduce((s, l) => s + cents(l.amount), 0) / 100;
  const fOut = lines.filter((l) => l.direction === 'saida').reduce((s, l) => s + cents(l.amount), 0) / 100;
  const filtered = !!(group || label || q || dir !== 'todas' || status !== 'todos');
  const clear = () => { setDir('todas'); setGroup(''); setLabel(''); setStatus('todos'); setQ(''); };
  const pick = (s: Source) => { setDir(s.direction); setGroup(s.group); setLabel(s.label); };

  if (accounts.isLoading) return <Spinner />;
  if (!banks.length) return <Alert kind="info">Cadastre a conta do banco em Financeiro › Configurações › Contas para importar o extrato.</Alert>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-auto" aria-label="Conta do banco" value={accountId} onChange={(e) => { setAccountId(e.target.value); safeSet(ACC_KEY, e.target.value); setSel(new Set()); }}>
          {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <div className="flex items-center gap-1">
          <button className="btn-ghost p-2" aria-label="Mês anterior" onClick={() => setYm(shiftMonth(ym, -1))}><ChevronLeft className="h-4 w-4" /></button>
          <div className="min-w-[150px] text-center font-semibold">{range.label}</div>
          <button className="btn-ghost p-2" aria-label="Próximo mês" onClick={() => setYm(shiftMonth(ym, 1))}><ChevronRight className="h-4 w-4" /></button>
        </div>
        <div className="ml-auto flex gap-2">
          {can('finance.reconcile') && <button className="btn-secondary" onClick={() => setRules(true)}><Tags className="h-4 w-4" /> Regras de origem</button>}
          {can('finance.reconcile') && <button className="btn-primary" onClick={() => setImporting(true)}><FileUp className="h-4 w-4" /> Importar extrato</button>}
        </div>
      </div>

      {data.isLoading && <Spinner />}
      {d && d.totals.linhas === 0 && (
        <Alert kind="info">Nenhum lançamento do banco neste mês. Use <b>Importar extrato</b> com o arquivo do Bradesco em Excel (.XMLS) ou OFX — pode enviar toda semana: o que já foi importado não se repete.</Alert>
      )}
      {d && d.totals.linhas > 0 && (
        <>
          {d.balance && <BalanceStrip b={d.balance} />}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="card border-emerald-200 p-4"><div className="text-xs uppercase text-emerald-700">Entrou no banco</div><div className="mt-1 text-2xl font-bold tabular-nums text-emerald-700">{formatMoney(d.totals.entradas)}</div></div>
            <div className="card border-red-200 p-4"><div className="text-xs uppercase text-red-700">Saiu do banco</div><div className="mt-1 text-2xl font-bold tabular-nums text-red-700">{formatMoney(d.totals.saidas)}</div></div>
            <button type="button" onClick={() => { clear(); setStatus('pendente'); }} className={clsx('card p-4 text-left', d.totals.pendentes ? 'border-amber-300 bg-amber-50' : 'border-emerald-200')}>
              <div className={clsx('text-xs uppercase', d.totals.pendentes ? 'text-amber-800' : 'text-emerald-700')}>Ainda fora do financeiro</div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{d.totals.pendentes}</div>
              <div className="text-xs text-slate-500">de {d.totals.linhas} lançamento(s) do banco</div>
            </button>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <SourceTable title="De onde veio o dinheiro" icon={<ArrowDownLeft className="h-4 w-4 text-emerald-600" />} rows={d.bySource.filter((s) => s.direction === 'entrada')} active={label} onPick={pick} />
            <SourceTable title="Para onde foi o dinheiro" icon={<ArrowUpRight className="h-4 w-4 text-red-600" />} rows={d.bySource.filter((s) => s.direction === 'saida')} active={label} onPick={pick} />
          </div>
          <Weekday rows={d.weekday} />

          <div className="card p-3">
            <div className="flex flex-wrap items-center gap-2">
              <ListFilter className="h-4 w-4 text-slate-500" />
              <select className="input w-auto" aria-label="Sentido" value={dir} onChange={(e) => { setDir(e.target.value as typeof dir); setGroup(''); setLabel(''); }}>
                <option value="todas">Entradas e saídas</option><option value="entrada">Só entradas</option><option value="saida">Só saídas</option>
              </select>
              <select className="input w-auto" aria-label="Grupo" value={group} onChange={(e) => { setGroup(e.target.value); setLabel(''); }}>
                <option value="">Todos os grupos</option>
                {d.groups.filter((g) => dir === 'todas' || g.direction === 'ambos' || g.direction === dir).map((g) => <option key={g.code} value={g.code}>{g.label}</option>)}
              </select>
              <select className="input w-auto max-w-[220px]" aria-label="Origem" value={label} onChange={(e) => setLabel(e.target.value)}>
                <option value="">Todas as origens</option>
                {[...new Set(d.bySource.filter((s) => (dir === 'todas' || s.direction === dir) && (!group || s.group === group)).map((s) => s.label))].sort().map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
              <select className="input w-auto" aria-label="Situação" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
                <option value="todos">Todas as situações</option><option value="pendente">Fora do financeiro</option><option value="no_financeiro">Já no financeiro</option>
              </select>
              <input className="input w-auto flex-1" placeholder="Buscar nome, documento ou valor" value={q} onChange={(e) => setQ(e.target.value)} />
              {filtered && <button className="btn-ghost text-sm" onClick={clear}>Limpar</button>}
            </div>
            <div className="mt-2 text-sm text-slate-600">
              {lines.length} lançamento(s){fIn > 0 && <> · entradas <b className="text-emerald-700">{formatMoney(fIn)}</b></>}{fOut > 0 && <> · saídas <b className="text-red-700">{formatMoney(fOut)}</b></>}
            </div>
          </div>

          {sel.size > 0 && <BulkBar ids={[...sel]} lines={d.lines} onDone={() => setSel(new Set())} />}
          <LinesTable lines={lines} sel={sel} setSel={setSel} onResolve={setResolve} canAct={can('finance.manage') || can('finance.reconcile')} />
        </>
      )}

      {importing && <ImportModal accountId={accountId} banks={banks.map((b) => ({ id: b.id, name: b.name }))} onClose={() => setImporting(false)}
        onDone={(acc, to) => { setAccountId(acc); safeSet(ACC_KEY, acc); setYm(to.slice(0, 7)); }} />}
      {rules && <RulesModal groups={d?.groups ?? []} onClose={() => setRules(false)} />}
      {resolve && <ResolveModal line={resolve} accountId={accountId} banks={banks.map((b) => ({ id: b.id, name: b.name }))} groups={d?.groups ?? []} onClose={() => setResolve(null)} />}
    </div>
  );
}

function BalanceStrip({ b }: { b: NonNullable<Data['balance']> }) {
  if (b.system == null) {
    return <Alert kind="info">Saldo no banco em {formatDate(b.on)}: <b>{formatMoney(b.bank)}</b>. Esta conta está sem saldo inicial no sistema, então não dá para comparar — informe o saldo inicial em Configurações › Contas.</Alert>;
  }
  const diff = (cents(b.bank) - cents(b.system)) / 100;
  return (
    <div className={clsx('flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm', diff === 0 ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : 'border-amber-300 bg-amber-50 text-amber-900')}>
      <Scale className="h-4 w-4 shrink-0" />
      <span>Saldo no banco em {formatDate(b.on)}: <b>{formatMoney(b.bank)}</b> · no sistema: <b>{formatMoney(b.system)}</b></span>
      <span>{diff === 0 ? '— confere.' : `— diferença de ${formatMoney(diff)}. Resolva os lançamentos pendentes (e confira o saldo inicial da conta).`}</span>
    </div>
  );
}

function SourceTable({ title, icon, rows, active, onPick }: { title: string; icon: React.ReactNode; rows: Source[]; active: string; onPick: (s: Source) => void }) {
  const groups = new Map<string, { label: string; total: number; items: Source[] }>();
  for (const r of rows) {
    const g = groups.get(r.group) ?? { label: r.groupLabel, total: 0, items: [] };
    g.total += cents(r.total); g.items.push(r); groups.set(r.group, g);
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].total - a[1].total);
  return (
    <div className="card p-4">
      <div className="mb-2 flex items-center gap-2 font-semibold">{icon}{title}</div>
      {!sorted.length && <div className="text-sm text-slate-500">Nada no período.</div>}
      <div className="space-y-3">
        {sorted.map(([code, g]) => (
          <div key={code}>
            <div className="flex justify-between border-b border-slate-100 pb-1 text-sm font-semibold"><span>{g.label}</span><span className="tabular-nums">{formatMoney(g.total / 100)}</span></div>
            {g.items.slice(0, 8).map((s) => (
              <button key={s.label} type="button" onClick={() => onPick(s)} className={clsx('flex w-full justify-between rounded px-2 py-0.5 text-left text-sm hover:bg-slate-50', active === s.label && 'bg-brand-50 font-medium')}>
                <span className="truncate">{s.label} <span className="text-xs text-slate-400">({s.count})</span></span><span className="tabular-nums text-slate-700">{formatMoney(s.total)}</span>
              </button>
            ))}
            {g.items.length > 8 && <div className="px-2 text-xs text-slate-400">+ {g.items.length - 8} outra(s) origem(ns) — use o filtro abaixo</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

function Weekday({ rows }: { rows: Data['weekday'] }) {
  const max = Math.max(...rows.map((r) => cents(r.total)), 1);
  const order = [1, 2, 3, 4, 5, 6, 0];
  if (!rows.some((r) => r.count)) return null;
  return (
    <div className="card p-4">
      <div className="font-semibold">Entradas por dia da semana</div>
      <div className="mb-2 text-xs text-slate-500">Pela data da operação (Pix de sábado lançado na segunda conta no sábado). Sem transferências entre contas da empresa e rendimentos. O extrato não traz horário.</div>
      <div className="space-y-1">
        {order.map((i) => { const r = rows[i]!; return (
          <div key={i} className="flex items-center gap-2 text-sm">
            <div className="w-20 text-slate-600">{DOW[i]}</div>
            <div className="h-3 flex-1 rounded bg-slate-100"><div className="h-3 rounded bg-brand-500" style={{ width: `${(cents(r.total) / max) * 100}%` }} /></div>
            <div className="w-28 text-right tabular-nums">{formatMoney(r.total)}</div>
            <div className="w-12 text-right text-xs text-slate-400">{r.count}</div>
          </div>
        ); })}
      </div>
    </div>
  );
}

function LinesTable({ lines, sel, setSel, onResolve, canAct }: { lines: Line[]; sel: Set<string>; setSel: (s: Set<string>) => void; onResolve: (l: Line) => void; canAct: boolean }) {
  const pend = lines.filter((l) => l.status === 'pendente');
  const toggle = (id: string) => { const n = new Set(sel); if (n.has(id)) n.delete(id); else n.add(id); setSel(n); };
  return (
    <div className="card overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
          <tr>
            <th className="w-8 px-3 py-2">{canAct && pend.length > 0 && <input type="checkbox" aria-label="Selecionar pendentes" checked={pend.every((l) => sel.has(l.id))} onChange={(e) => setSel(e.target.checked ? new Set(pend.map((l) => l.id)) : new Set())} />}</th>
            <th className="px-3 py-2">Data</th><th className="px-3 py-2">Lançamento</th><th className="px-3 py-2">Origem / destino</th>
            <th className="px-3 py-2 text-right">Valor</th><th className="px-3 py-2">Situação</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {lines.map((l) => (
            <tr key={l.id} className={clsx(l.status === 'pendente' && 'bg-amber-50/40')}>
              <td className="px-3 py-2">{canAct && l.status === 'pendente' && <input type="checkbox" aria-label={`Selecionar ${l.label}`} checked={sel.has(l.id)} onChange={() => toggle(l.id)} />}</td>
              <td className="whitespace-nowrap px-3 py-2 tabular-nums">{formatDate(l.postedOn)}{l.eventOn !== l.postedOn && <div className="text-xs text-slate-400">operação {formatDate(l.eventOn)}</div>}</td>
              <td className="px-3 py-2"><div className="font-medium">{l.label}</div><div className="text-xs text-slate-500">{l.detail}{l.doc ? ` · doc ${l.doc}` : ''}</div></td>
              <td className="px-3 py-2"><span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">{l.groupLabel}</span></td>
              <td className={clsx('whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums', l.direction === 'entrada' ? 'text-emerald-700' : 'text-red-700')}>{l.direction === 'entrada' ? '+' : '−'} {formatMoney(l.amount)}</td>
              <td className="px-3 py-2">
                {l.status === 'no_financeiro'
                  ? <button type="button" onClick={() => onResolve(l)} className="flex items-center gap-1 text-left text-xs text-emerald-700 hover:underline"><CheckCircle2 className="h-3.5 w-3.5 shrink-0" />{HOW[l.linkHow ?? 'conferido']}{l.transactionNumber ? ` · mov. nº ${l.transactionNumber}` : ''}</button>
                  : canAct ? <button className="btn-secondary px-3 py-1 text-xs" onClick={() => onResolve(l)}>Resolver</button> : <span className="text-xs text-amber-700">Pendente</span>}
              </td>
            </tr>
          ))}
          {!lines.length && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-500">Nenhum lançamento com esses filtros.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function BulkBar({ ids, lines, onDone }: { ids: string[]; lines: Line[]; onDone: () => void }) {
  const qc = useQueryClient();
  const cats = useFinCategories();
  const chosen = lines.filter((l) => ids.includes(l.id));
  const dirs = new Set(chosen.map((l) => l.direction));
  const kind = dirs.size === 1 ? ([...dirs][0] === 'entrada' ? 'receita' : 'despesa') : null;
  const own = chosen.some((l) => l.group === 'transferencia_propria' || (l.group === 'socio' && l.direction === 'entrada'));
  const [cat, setCat] = useState('');
  const m = useMutation({
    mutationFn: () => api.post<{ launched: number; failed: { lineId: string; error: string }[] }>('/finance/bank-statements/launch-many', { lineIds: ids, categoryId: cat }),
    onSuccess: (r) => { invalidateFinance(qc); if (!r.failed.length) onDone(); },
  });
  return (
    <div className="card flex flex-wrap items-center gap-2 border-brand-200 bg-brand-50 p-3 text-sm">
      <b>{ids.length} selecionado(s)</b>
      {!kind && <span className="text-amber-800">Selecione só entradas ou só saídas para lançar juntas.</span>}
      {own && <span className="text-amber-800">Há transferência entre contas da empresa ou aporte de sócio na seleção: resolva cada um em "Resolver".</span>}
      {kind && !own && (
        <>
          <select className="input w-auto" aria-label="Categoria do lote" value={cat} onChange={(e) => setCat(e.target.value)}>
            <option value="">Categoria de {kind}…</option>
            {(cats.data ?? []).filter((c) => c.kind === kind && c.is_active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <button className="btn-primary" disabled={!cat || m.isPending} onClick={() => m.mutate()}>Lançar {ids.length} no financeiro</button>
        </>
      )}
      <button className="btn-ghost ml-auto" onClick={onDone}>Cancelar seleção</button>
      {m.data && m.data.failed.length > 0 && <div className="w-full"><Alert kind="warning">{m.data.launched} lançado(s); {m.data.failed.length} com erro: {m.data.failed.map((f) => f.error).join(' · ')}</Alert></div>}
      {m.error && <div className="w-full"><Alert>{errorMessage(m.error)}</Alert></div>}
    </div>
  );
}

function ImportModal({ accountId, banks, onClose, onDone }: { accountId: string; banks: { id: string; name: string }[]; onClose: () => void; onDone: (accountId: string, to: string) => void }) {
  const qc = useQueryClient();
  const [acc, setAcc] = useState(accountId);
  const [file, setFile] = useState<File | null>(null);
  const preview = useMutation({ mutationFn: async (f: File) => api.post<Preview>('/finance/bank-statements/preview', { accountId: acc, fileName: f.name, base64: await toBase64(f) }) });
  const run = useMutation({
    mutationFn: async () => api.post<{ linesTotal: number; linesNew: number; autoMatched: number; periodTo: string }>('/finance/bank-statements/import', { accountId: acc, fileName: file!.name, base64: await toBase64(file!) }),
    onSuccess: (r) => { invalidateFinance(qc); onDone(acc, r.periodTo); },
  });
  const p = preview.data;
  const choose = (f: File | null) => { setFile(f); run.reset(); if (f) preview.mutate(f); else preview.reset(); };
  return (
    <Modal open title="Importar extrato do banco" onClose={onClose} size="lg" dismissible={false}
      footer={run.data ? <button className="btn-primary" onClick={onClose}>Concluir</button> : (
        <><button className="btn-secondary" onClick={onClose}>Cancelar</button>
          <button className="btn-primary" disabled={!p || !!p.blocker || run.isPending || p.linesNew === 0} onClick={() => run.mutate()}>{run.isPending ? 'Importando…' : `Importar ${p?.linesNew ?? ''} lançamento(s) novo(s)`}</button></>
      )}>
      <div className="space-y-3">
        <Field label="Conta do banco no sistema">
          <select className="input" value={acc} onChange={(e) => { setAcc(e.target.value); if (file) preview.mutate(file); }} disabled={!!run.data}>
            {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </Field>
        <Field label="Arquivo do extrato" hint="Bradesco: Extrato › Salvar como Excel (.XMLS). Também aceita OFX de qualquer banco. Pode enviar períodos que se sobrepõem: nada é duplicado.">
          <input type="file" aria-label="Arquivo do extrato" accept=".xmls,.xml,.xls,.ofx" className="input" disabled={!!run.data} onChange={(e) => choose(e.target.files?.[0] ?? null)} />
        </Field>
        {preview.isPending && <Spinner />}
        {preview.error && <Alert>{errorMessage(preview.error)}</Alert>}
        {p && (
          <div className="rounded-lg border border-slate-200 p-3 text-sm">
            <div><b>{p.bank}</b>{p.bankRef ? ` · ${p.bankRef}` : ''} · de {formatDate(p.periodFrom)} a {formatDate(p.periodTo)}</div>
            <div className="mt-1">{p.linesTotal} lançamento(s) no arquivo: <b>{p.linesNew} novo(s)</b>{p.linesExisting > 0 && `, ${p.linesExisting} já importado(s) antes (serão ignorados)`}.</div>
            <div className="mt-1">Entradas novas <b className="text-emerald-700">{formatMoney(p.entradasNovas)}</b> · saídas novas <b className="text-red-700">{formatMoney(p.saidasNovas)}</b>{p.closingBalance != null && <> · saldo final no banco <b>{formatMoney(p.closingBalance)}</b></>}</div>
            {p.blocker && <div className="mt-2"><Alert>{p.blocker}</Alert></div>}
          </div>
        )}
        {run.error && <Alert>{errorMessage(run.error)}</Alert>}
        {run.data && (
          <Alert kind="success">
            {run.data.linesNew} lançamento(s) importado(s). {run.data.autoMatched > 0 ? `${run.data.autoMatched} já estavam no financeiro e foram só conferidos (não duplicam). ` : ''}
            Os demais aparecem como <b>Ainda fora do financeiro</b>: use "Resolver" em cada um ou selecione vários e lance em lote.
          </Alert>
        )}
      </div>
    </Modal>
  );
}

function ResolveModal({ line, accountId, banks, groups, onClose }: { line: Line; accountId: string; banks: { id: string; name: string }[]; groups: Data['groups']; onClose: () => void }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const cats = useFinCategories();
  const entrada = line.direction === 'entrada';
  const own = line.group === 'transferencia_propria';
  const sales = ['maquininha', 'pix_cliente', 'ifood'].includes(line.group);
  const [mode, setMode] = useState<'lancar' | 'baixa' | 'transf' | 'existe'>(own ? 'transf' : sales ? 'baixa' : 'lancar');
  const [cat, setCat] = useState(line.suggestedCategoryId ?? '');
  const [desc, setDesc] = useState(line.group === 'socio' ? `${entrada ? 'Aporte' : 'Retirada'} — ${line.label}` : line.label);
  const isOwner = useIsOwner();
  const [aporte, setAporte] = useState(!!line.partnerId && entrada);
  const [inst, setInst] = useState('');
  const [adj, setAdj] = useState('');
  const [other, setOther] = useState('');
  const [tx, setTx] = useState('');
  const [reason, setReason] = useState('');
  const cand = useQuery({
    queryKey: ['fin', 'bank-cands', line.id], enabled: line.status === 'pendente',
    queryFn: () => api.get<{ installments: { id: string; title_number: string; description: string; counterparty: string | null; number: number; due_date: string; open_amount: string }[]; transactions: { id: string; number: string; occurred_on: string; description: string }[] }>(`/finance/bank-statements/lines/${line.id}/candidates`),
  });
  const done = () => { invalidateFinance(qc); onClose(); };
  const m = useMutation({
    mutationFn: () => {
      const base = `/finance/bank-statements/lines/${line.id}`;
      if (mode === 'lancar') return api.post(`${base}/launch`, { categoryId: cat, description: desc, partnerId: aporte && isOwner && line.partnerId ? line.partnerId : null });
      if (mode === 'baixa') return api.post(`${base}/settle`, { installmentId: inst, ...(entrada ? { fee: adj || null } : { interest: adj || null }) });
      if (mode === 'transf') return api.post(`${base}/transfer`, { otherAccountId: other });
      return api.post(`${base}/match`, { transactionId: tx });
    },
    onSuccess: done,
  });
  const unlink = useMutation({ mutationFn: () => api.post(`/finance/bank-statements/lines/${line.id}/unlink`, { reason }), onSuccess: done });
  const chosenInst = cand.data?.installments.find((i) => i.id === inst);
  useEffect(() => {
    if (!chosenInst) return;
    const gap = (cents(chosenInst.open_amount) - cents(line.amount)) / 100;
    setAdj(entrada && gap > 0 ? gap.toFixed(2) : !entrada && gap < 0 ? (-gap).toFixed(2) : '');
  }, [inst]); // eslint-disable-line react-hooks/exhaustive-deps
  const ready = mode === 'lancar' ? !!cat : mode === 'baixa' ? !!inst : mode === 'transf' ? !!other : !!tx;

  return (
    <Modal open title={`${entrada ? 'Entrada' : 'Saída'} de ${formatMoney(line.amount)} em ${formatDate(line.postedOn)}`} onClose={onClose} size="lg" dismissible={false}
      footer={line.status === 'pendente' ? <><button className="btn-secondary" onClick={onClose}>Fechar</button><button className="btn-primary" disabled={!ready || m.isPending} onClick={() => m.mutate()}>{m.isPending ? 'Gravando…' : 'Confirmar'}</button></> : <button className="btn-secondary" onClick={onClose}>Fechar</button>}>
      <div className="space-y-3 text-sm">
        <div className="rounded-lg bg-slate-50 p-3"><div className="font-medium">{line.label} <span className="text-xs text-slate-500">· {line.groupLabel}</span></div><div className="text-xs text-slate-500">{line.detail}{line.doc ? ` · doc ${line.doc}` : ''}{line.eventOn !== line.postedOn ? ` · operação em ${formatDate(line.eventOn)}` : ''}</div></div>

        {line.status === 'no_financeiro' ? (
          <div className="space-y-2">
            <Alert kind="success">{HOW[line.linkHow ?? 'conferido']}: movimento nº {line.transactionNumber} — {line.transactionDescription}</Alert>
            {line.linkHow === 'conferido' && can('finance.reconcile') ? (
              <div className="flex gap-2"><input className="input flex-1" placeholder="Motivo para desfazer a conferência" value={reason} onChange={(e) => setReason(e.target.value)} />
                <button className="btn-secondary" disabled={reason.trim().length < 3 || unlink.isPending} onClick={() => unlink.mutate()}>Desfazer conferência</button></div>
            ) : <div className="text-xs text-slate-500">Para desfazer, estorne o movimento nº {line.transactionNumber} na aba Extrato (fica registrado com o motivo); a linha volta a ficar pendente.</div>}
            {unlink.error && <Alert>{errorMessage(unlink.error)}</Alert>}
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-1">
              {([['lancar', entrada ? 'Lançar como receita' : 'Lançar como despesa'], ['baixa', entrada ? 'Baixar conta a receber' : 'Pagar conta já cadastrada'], ['transf', 'Transferência entre contas da empresa'], ['existe', 'Já está no financeiro']] as const)
                .filter(([k]) => !(own && k === 'lancar'))
                .map(([k, t]) => <button key={k} type="button" onClick={() => setMode(k)} className={clsx('rounded-full border px-3 py-1 text-xs', mode === k ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600')}>{t}</button>)}
            </div>
            {mode === 'lancar' && (
              <div className="space-y-2">
                {line.group === 'socio' && (entrada
                  ? <Alert kind="info">Pix do sócio para a empresa é <b>aporte</b> (entrada de capital): não é venda nem receita e fica fora do resultado (DRE). Categoria sugerida: "Aporte de sócios".</Alert>
                  : <Alert kind="info">Pagamento ao sócio: <b>Retirada de sócios</b> (distribuição de lucros, fora do resultado) ou <b>Pró-labore</b> (despesa de pessoal, com INSS e IRRF). Se for reembolso de despesa paga pelo sócio, use a categoria da despesa.</Alert>)}
                {line.group === 'socio' && entrada && line.partnerId && isOwner && (
                  <label className="flex items-center gap-2"><input type="checkbox" checked={aporte} onChange={(e) => setAporte(e.target.checked)} /> Registrar também como investimento de <b>{line.label}</b> na aba Sócios</label>
                )}
                {sales && <Alert kind="warning">Se as vendas do PDV deste dia já foram lançadas em Contas a receber (Consolidar no PDV), use <b>Baixar conta a receber</b> — lançar como receita contaria a venda duas vezes.</Alert>}
                <Field label="Categoria"><select className="input" aria-label="Categoria" value={cat} onChange={(e) => setCat(e.target.value)}>
                  <option value="">Escolha…</option>
                  {(cats.data ?? []).filter((c) => c.kind === (entrada ? 'receita' : 'despesa') && c.is_active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select></Field>
                <Field label="Descrição"><input className="input" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={200} /></Field>
                <div className="text-xs text-slate-500">Cria a conta {entrada ? 'a receber' : 'a pagar'} já {entrada ? 'recebida' : 'paga'} em {formatDate(line.postedOn)}, nesta conta do banco.</div>
              </div>
            )}
            {mode === 'baixa' && (
              <div className="space-y-2">
                {cand.isLoading && <Spinner />}
                {cand.data && !cand.data.installments.length && <Alert kind="info">Nenhuma conta {entrada ? 'a receber' : 'a pagar'} em aberto.</Alert>}
                <div className="max-h-56 space-y-1 overflow-y-auto">
                  {cand.data?.installments.map((i) => (
                    <label key={i.id} className={clsx('flex cursor-pointer items-center gap-2 rounded border px-2 py-1', inst === i.id ? 'border-brand-500 bg-brand-50' : 'border-slate-200')}>
                      <input type="radio" name="inst" checked={inst === i.id} onChange={() => setInst(i.id)} />
                      <span className="flex-1">{i.description}{i.counterparty ? ` · ${i.counterparty}` : ''} <span className="text-xs text-slate-500">(nº {i.title_number}/{i.number}, vence {formatDate(i.due_date)})</span></span>
                      <span className="tabular-nums">{formatMoney(i.open_amount)}</span>
                    </label>
                  ))}
                </div>
                {inst && <Field label={entrada ? 'Taxa descontada pela operadora (R$)' : 'Juros/multa pagos (R$)'} hint={entrada ? 'Valor da conta = valor recebido + taxa.' : 'Valor da conta = valor pago − juros.'}>
                  <input className="input" inputMode="decimal" value={adj} onChange={(e) => setAdj(e.target.value.replace(',', '.'))} />
                </Field>}
              </div>
            )}
            {mode === 'transf' && (
              <Field label={entrada ? 'Veio de qual conta da empresa?' : 'Foi para qual conta da empresa?'} hint="Transferência entre contas próprias não é receita nem despesa.">
                <select className="input" aria-label="Outra conta" value={other} onChange={(e) => setOther(e.target.value)}>
                  <option value="">Escolha…</option>
                  {banks.filter((b) => b.id !== accountId).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </Field>
            )}
            {mode === 'existe' && (
              <div className="space-y-1">
                {cand.data && !cand.data.transactions.length && <Alert kind="info">Nenhum movimento desta conta com o mesmo valor e data próxima (até 3 dias antes).</Alert>}
                {cand.data?.transactions.map((t) => (
                  <label key={t.id} className={clsx('flex cursor-pointer items-center gap-2 rounded border px-2 py-1', tx === t.id ? 'border-brand-500 bg-brand-50' : 'border-slate-200')}>
                    <input type="radio" name="tx" checked={tx === t.id} onChange={() => setTx(t.id)} />
                    <span className="flex-1">nº {t.number} · {formatDate(t.occurred_on)} · {t.description}</span>
                  </label>
                ))}
              </div>
            )}
            {m.error && <Alert>{errorMessage(m.error)}</Alert>}
            {line.counterparty && can('finance.reconcile') && <QuickRule name={line.counterparty} groups={groups} direction={line.direction} />}
          </>
        )}
      </div>
    </Modal>
  );
}

function QuickRule({ name, groups, direction }: { name: string; groups: Data['groups']; direction: 'entrada' | 'saida' }) {
  const qc = useQueryClient();
  const cats = useFinCategories();
  const [open, setOpen] = useState(false);
  const [g, setG] = useState('');
  const [label, setLabel] = useState('');
  const [cat, setCat] = useState('');
  const m = useMutation({ mutationFn: () => api.put('/finance/bank-statements/rules', { match: name, groupCode: g, label: label || null, categoryId: cat || null }), onSuccess: () => { invalidateFinance(qc); setOpen(false); } });
  if (!open) return <button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => setOpen(true)}>Sempre classificar "{name}" de outro jeito…</button>;
  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
      <div className="text-xs text-slate-600">Regra para "{name}" (vale para este e os próximos extratos):</div>
      <div className="flex flex-wrap gap-2">
        <select className="input w-auto" aria-label="Grupo da regra" value={g} onChange={(e) => setG(e.target.value)}>
          <option value="">Grupo…</option>
          {groups.filter((x) => x.direction === 'ambos' || x.direction === direction).map((x) => <option key={x.code} value={x.code}>{x.label}</option>)}
        </select>
        <input className="input w-auto flex-1" placeholder="Nome exibido (ex.: Aluguel da loja)" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
        <select className="input w-auto" aria-label="Categoria sugerida" value={cat} onChange={(e) => setCat(e.target.value)}>
          <option value="">Categoria sugerida (opcional)</option>
          {(cats.data ?? []).filter((c) => c.kind === (direction === 'entrada' ? 'receita' : 'despesa') && c.is_active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <button className="btn-secondary" disabled={!g || m.isPending} onClick={() => m.mutate()}>Salvar regra</button>
      </div>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
    </div>
  );
}

function RulesModal({ groups, onClose }: { groups: Data['groups']; onClose: () => void }) {
  const qc = useQueryClient();
  const cats = useFinCategories();
  const rules = useQuery({ queryKey: ['fin', 'bank-rules'], queryFn: () => api.get<Rule[]>('/finance/bank-statements/rules') });
  const [match, setMatch] = useState('');
  const [g, setG] = useState('');
  const [label, setLabel] = useState('');
  const [cat, setCat] = useState('');
  const save = useMutation({ mutationFn: () => api.put('/finance/bank-statements/rules', { match, groupCode: g, label: label || null, categoryId: cat || null }), onSuccess: () => { invalidateFinance(qc); setMatch(''); setLabel(''); setCat(''); } });
  const del = useMutation({ mutationFn: (id: string) => api.delete(`/finance/bank-statements/rules/${id}`), onSuccess: () => invalidateFinance(qc) });
  const gl = Object.fromEntries(groups.map((x) => [x.code, x.label]));
  return (
    <Modal open title="Regras de origem do extrato" onClose={onClose} size="lg">
      <div className="space-y-3 text-sm">
        <div className="text-slate-600">Diga ao sistema quem é quem: pelo início do nome que aparece no extrato (ex.: "IMOBILIARIA X" = Aluguel; "EMPRESA Y" = maquininha). Vale para todos os extratos, inclusive os já importados.</div>
        <div className="flex flex-wrap gap-2">
          <input className="input w-auto flex-1" placeholder="Nome como aparece no extrato" value={match} onChange={(e) => setMatch(e.target.value)} maxLength={80} />
          <select className="input w-auto" aria-label="Grupo" value={g} onChange={(e) => setG(e.target.value)}>
            <option value="">Grupo…</option>{groups.map((x) => <option key={x.code} value={x.code}>{x.label}</option>)}
          </select>
          <input className="input w-auto" placeholder="Nome exibido" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
          <select className="input w-auto" aria-label="Categoria sugerida" value={cat} onChange={(e) => setCat(e.target.value)}>
            <option value="">Categoria (opcional)</option>{(cats.data ?? []).filter((c) => c.is_active).map((c) => <option key={c.id} value={c.id}>{c.kind === 'receita' ? '↓' : '↑'} {c.name}</option>)}
          </select>
          <button className="btn-primary" disabled={match.trim().length < 3 || !g || save.isPending} onClick={() => save.mutate()}>Salvar</button>
        </div>
        {save.error && <Alert>{errorMessage(save.error)}</Alert>}
        {rules.isLoading ? <Spinner /> : (
          <table className="w-full">
            <thead className="text-left text-xs uppercase text-slate-500"><tr><th className="py-1">Nome no extrato</th><th>Grupo</th><th>Exibido como</th><th>Categoria</th><th /></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {(rules.data ?? []).map((r) => (
                <tr key={r.id}><td className="py-1 font-mono text-xs">{r.match}</td><td>{gl[r.group_code] ?? r.group_code}</td><td>{r.label ?? '—'}</td><td>{r.category_name ?? '—'}</td>
                  <td className="text-right"><button className="btn-ghost p-1 text-red-700" aria-label={`Excluir regra ${r.match}`} onClick={() => del.mutate(r.id)}><Trash2 className="h-4 w-4" /></button></td></tr>
              ))}
              {!rules.data?.length && <tr><td colSpan={5} className="py-3 text-center text-slate-500">Nenhuma regra ainda. Maquininhas conhecidas (Cielo, Stone, Rede, Getnet…), tarifas e rendimentos já são reconhecidos sozinhos.</td></tr>}
            </tbody>
          </table>
        )}
      </div>
    </Modal>
  );
}
