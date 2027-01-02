import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, History, IceCreamCone, KeyRound, Pencil, Plus, Printer, ShoppingCart, Undo2, Wrench } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useAuth, useIsOwner } from '../lib/auth';
import { formatDate, formatMoney, formatQty, todayYMD, toDecimal } from '../lib/format';
import { invalidateFinance } from '../lib/finance';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { ClientPicker, formatDoc, type PosClient } from '../components/pos-client-picker';
import { CaixaSaleSummary, type PosRentalHandoff } from './PosPage';
import { RentalSplit, splitPayload, type SplitRow } from '../components/rental-split';
import { SaleForm, SaleView, type WholesalePrefill } from './WholesalePage';

interface OpenRental {
  id: string; number: number; renter_name: string; renter_document: string | null; renter_phone: string | null;
  started_on: string; expected_return: string | null; amount: string | null; billing_period: string | null; title_id: string | null; notes: string | null;
  freight_amount?: string | null; delivered?: boolean | null; sale_id?: string | null; sale_model?: 'NFE' | 'CAIXA' | null; sale_number?: string | null;
  sale_total?: string | null; sale_other?: string | null;
}
interface Cart {
  id: string; code: string; name: string; number: number; ownership: 'eskimo' | 'proprio'; physical_location: string | null;
  status: 'operando' | 'manutencao' | 'inativo'; notes: string | null; stock_qty: string; open_rental: OpenRental | null; rentals_count: number;
  upcoming: Upcoming[];
}
interface Upcoming {
  id: string; renter_name: string; renter_phone: string | null; started_on: string; expected_return: string | null; amount?: string | null;
  number?: number; billing_period?: string | null; title_id?: string | null; notes?: string | null; freight_amount?: string | null; delivered?: boolean | null;
  sale_id?: string | null; sale_model?: 'NFE' | 'CAIXA' | null; sale_number?: string | null;
}
type AnyRental = OpenRental | Upcoming;
type SaleEdit = NonNullable<Parameters<typeof SaleForm>[0]['edit']>;
/** dias ocupados de um aluguel (por dia): retirada → devolução prevista; sem previsão = até devolver */
const covers = (start: string, end: string | null, day: string) => start <= day && (!end || day <= end);
/** reserva do carrinho no dia (o aluguel de hoje vale até ser devolvido, mesmo atrasado) */
function rentalOn(c: Cart, day: string, today: string): { renter_name: string; started_on: string; expected_return: string | null } | null {
  const r = c.open_rental;
  if (r && (covers(r.started_on, r.expected_return, day) || day === today)) return r; // ainda com o locatário (mesmo atrasado)
  return c.upcoming.find((u) => covers(u.started_on, u.expected_return, day)) ?? null;
}
const addDaysYMD = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const WD = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
interface RentalRow {
  id: string; number: number; renter_name: string; renter_document: string | null; renter_rg?: string | null; renter_phone: string | null; started_on: string;
  expected_return: string | null; returned_on: string | null; amount: string | null; billing_period: string | null; notes: string | null;
  return_notes: string | null; title_number: string | null; title_status: string | null; created_by_name: string | null; returned_by_name: string | null;
  cancelled_at?: string | null; cancel_reason?: string | null; sale_id?: string | null; sale_number?: string | null;
  return_undos?: { returned_on: string; reason: string; at: string; by: string | null }[] | null;
}

const BILLING: Record<string, string> = { diaria: 'Diária', semanal: 'Semanal', quinzenal: 'Quinzenal', mensal: 'Mensal', avulso: 'Avulso' };
const useCarts = () => useQuery({ queryKey: ['carts'], queryFn: () => api.get<Cart[]>('/carts') });

function invalidate(qc: ReturnType<typeof useQueryClient>) {
  for (const k of ['carts', 'locations', 'cart-rentals']) void qc.invalidateQueries({ queryKey: [k] });
  invalidateFinance(qc);
}

function situation(c: Cart): { label: string; dot: string; badge: string } {
  if (c.status === 'inativo') return { label: 'Inativo', dot: 'bg-slate-400', badge: 'bg-slate-100 text-slate-600' };
  if (c.status === 'manutencao') return { label: 'Em manutenção', dot: 'bg-amber-500', badge: 'bg-amber-100 text-amber-800' };
  if (c.open_rental) return { label: 'Alugado', dot: 'bg-brand-600', badge: 'bg-brand-50 text-brand-700' };
  return { label: 'Disponível', dot: 'bg-emerald-500', badge: 'bg-emerald-100 text-emerald-800' };
}

function RentForm({ cart, onDone, date, onOrder }: { cart: Cart; onDone: () => void; date?: string; onOrder: (p: WholesalePrefill) => void }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const canFinance = can('finance.manage');
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({
    renterName: '', renterDocument: '', renterRg: '', renterPhone: '', startedOn: date ?? todayYMD(), expectedReturn: '', amount: '', billingPeriod: 'diaria', notes: '',
    tradeName: '', ieIndicator: '', ie: '', email: '', cep: '', street: '', number: '', complement: '', district: '', city: 'Brasília', uf: 'DF',
  });
  const [kind, setKind] = useState<'PF' | 'PJ'>('PF');
  const navigate = useNavigate();
  const [delivered, setDelivered] = useState(false);
  const [freight, setFreight] = useState('');
  const [handoffErr, setHandoffErr] = useState<string | null>(null);
  const [clientId, setClientId] = useState<string | null>(null);
  const [receivable, setReceivable] = useState(canFinance);
  const [split, setSplit] = useState(false);
  const [rows, setRows] = useState<SplitRow[]>([]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const hasAmount = !!f.amount.trim();
  const rentTotalC = Math.round(Number(toDecimal(f.amount) || 0) * 100) + (delivered ? Math.round(Number(toDecimal(freight) || 0) * 100) : 0);
  const pj = kind === 'PJ';
  const pick = (c: PosClient) => {
    const isPj = c.person_type === 'PJ' || (c.document ?? '').length === 14;
    setKind(isPj ? 'PJ' : 'PF');
    setClientId(c.id);
    setF((o) => ({
      ...o,
      // PJ: o locatário (contrato/termo) é a razão social; o nome fantasia fica no cadastro
      renterName: c.legal_name || c.name, tradeName: isPj ? c.name : '', ieIndicator: c.ie_indicator ?? '', ie: c.ie ?? '',
      renterDocument: formatDoc(c.document), renterRg: isPj ? '' : c.rg ?? '', renterPhone: c.phone ?? '', email: c.email ?? '',
      cep: c.cep ?? '', street: c.street ?? '', number: c.street_number ?? '', complement: c.complement ?? '', district: c.district ?? '',
      city: c.city ?? (c.uf ? '' : 'Brasília'), uf: c.uf ?? 'DF',
    }));
  };
  const m = useMutation({
    mutationFn: () => {
      const willReceive = (hasAmount || (delivered && !!freight.trim())) && receivable;
      const sp = willReceive && split ? splitPayload(rows, rentTotalC) : null;
      if (typeof sp === 'string') throw new Error(sp);
      return api.post(`/carts/${cart.id}/rentals`, {
      installments: sp?.installments ?? null, paymentMethodCode: sp?.methodCode ?? null,
      idempotencyKey, renterName: f.renterName, renterDocument: f.renterDocument || null, renterRg: pj ? null : f.renterRg || null, renterPhone: f.renterPhone || null,
      clientId,
      // no cadastro de Clientes: "nome" = como é conhecido (fantasia, se PJ); "razão social / nome completo" = legal_name
      renterLegalName: f.renterName || null, renterTradeName: pj ? f.tradeName || null : null,
      renterIeIndicator: pj ? f.ieIndicator || null : null, renterIe: pj && f.ieIndicator === '1' ? f.ie || null : null,
      renterEmail: f.email || null, renterCep: f.cep || null, renterStreet: f.street || null, renterNumber: f.number || null,
      renterComplement: f.complement || null, renterDistrict: f.district || null, renterCity: f.city || null, renterUf: f.uf || null,
      startedOn: f.startedOn, expectedReturn: f.expectedReturn || null, amount: hasAmount ? toDecimal(f.amount) : null,
      billingPeriod: f.billingPeriod || null, createReceivable: (hasAmount || (delivered && !!freight.trim())) && receivable, notes: f.notes || null,
      delivered, freight: delivered && freight.trim() ? toDecimal(freight) : null,
    });
    },
    onSuccess: () => { invalidate(qc); qc.invalidateQueries({ queryKey: ['wholesale'] }); onDone(); },
  });
  // pedido em Vendas a clientes (NF-e): cadastra/atualiza o cliente e abre a venda já com o aluguel e o frete
  const toOrder = useMutation({
    mutationFn: () => {
      const doc = f.renterDocument.replace(/\D/g, '');
      if (f.renterName.trim().length < 2) throw new Error(pj ? 'Informe a razão social.' : 'Informe o nome completo do locatário.');
      if (doc.length !== (pj ? 14 : 11)) {
        throw new Error(pj ? 'Para lançar o pedido com NF-e, informe o CNPJ (14 dígitos).'
          : 'A NF-e exige o CPF do cliente (não aceita RG). Só com RG, use "Lançar no caixa" (a NFC-e sai sem CPF e o termo leva o RG) ou "Só registrar o aluguel".');
      }
      if (!f.amount.trim() || !(Number(toDecimal(f.amount)) >= 0)) throw new Error('Informe o valor do aluguel (0 = cortesia).');
      if (f.expectedReturn && f.expectedReturn < f.startedOn) throw new Error('A devolução prevista não pode ser anterior à retirada.');
      return api.post<{ clientId: string }>('/carts/clients/register', {
        renterName: f.renterName, renterDocument: f.renterDocument, renterPhone: f.renterPhone || null, clientId, cartCode: cart.code,
        renterLegalName: f.renterName || null, renterTradeName: pj ? f.tradeName || null : null,
        renterIeIndicator: pj ? f.ieIndicator || null : null, renterIe: pj && f.ieIndicator === '1' ? f.ie || null : null,
        renterEmail: f.email || null, renterCep: f.cep || null, renterStreet: f.street || null, renterNumber: f.number || null,
        renterComplement: f.complement || null, renterDistrict: f.district || null, renterCity: f.city || null, renterUf: f.uf || null,
      });
    },
    onSuccess: async ({ clientId: id }) => {
      await qc.invalidateQueries({ queryKey: ['wholesale'] });
      const wholesalePrefill: WholesalePrefill = {
        clientId: id, delivered, freight: delivered ? freight : '',
        rental: { cartId: cart.id, startedOn: f.startedOn, expectedReturn: f.expectedReturn || f.startedOn, amount: f.amount },
      };
      onOrder(wholesalePrefill); // mesma janela: produtos, pagamento e NF-e na hora
    },
  });
  const toPos = () => {
    setHandoffErr(null);
    const doc = f.renterDocument.replace(/\D/g, '');
    if (f.renterName.trim().length < 2) return setHandoffErr(pj ? 'Informe a razão social.' : 'Informe o nome completo do locatário.');
    if (pj ? doc.length !== 14 : doc ? doc.length !== 11 : f.renterRg.replace(/\D/g, '').length < 3) {
      return setHandoffErr(pj ? 'Para lançar no caixa (nota fiscal e termo), informe o CNPJ (14 dígitos).' : 'Para lançar no caixa (termo), informe o CPF (11 dígitos) ou o RG.');
    }
    if (!f.amount.trim() || !(Number(toDecimal(f.amount)) >= 0)) return setHandoffErr('Informe o valor do aluguel (0 = cortesia).');
    if (f.expectedReturn && f.expectedReturn < f.startedOn) return setHandoffErr('A devolução prevista não pode ser anterior à retirada.');
    if (delivered && freight.trim() && toDecimal(freight) === '') return setHandoffErr('Valor do frete inválido.');
    const address = [[f.street, f.number].filter((x) => x.trim()).join(', '), f.complement, f.district, [f.city, f.uf].filter((x) => x.trim()).join('/'),
      f.cep.replace(/\D/g, '').length === 8 ? `CEP ${f.cep.replace(/\D/g, '').replace(/(\d{5})(\d{3})/, '$1-$2')}` : ''].filter((x) => x.trim()).join(' — ');
    if (delivered && !address) return setHandoffErr('Com frete, informe o endereço de entrega do carrinho.');
    const posRental: PosRentalHandoff = {
      customer: { name: f.renterName.trim(), document: doc },
      rental: {
        cartId: cart.id, cartCode: cart.code, startedOn: f.startedOn, expectedReturn: f.expectedReturn || f.startedOn, amount: f.amount,
        delivered, freight: delivered ? freight : '', phone: f.renterPhone, address, rg: pj ? '' : f.renterRg,
        details: {
          tradeName: pj ? f.tradeName || null : null, legalName: f.renterName.trim(),
          ieIndicator: pj ? f.ieIndicator || null : null, ie: pj && f.ieIndicator === '1' ? f.ie || null : null, email: f.email || null, cep: f.cep || null, street: f.street || null,
          streetNumber: f.number || null, complement: f.complement || null, district: f.district || null, city: f.city || null, uf: f.uf || null,
        },
      },
    };
    onDone();
    navigate('/caixa', { state: { posRental } });
  };
  return (
    <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <ClientPicker endpoint="/carts/clients" onPick={pick} />
      <div className="flex gap-2" role="radiogroup" aria-label="Tipo de locatário">
        {(['PF', 'PJ'] as const).map((k) => (
          <button key={k} type="button" data-tipo={k} aria-pressed={kind === k}
            className={clsx('rounded-lg border px-3 py-1.5 text-sm', kind === k ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-300 text-slate-600')}
            onClick={() => { setKind(k); setClientId(null); }}>
            {k === 'PF' ? 'Pessoa física (CPF/RG)' : 'Empresa (CNPJ)'}
          </button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={pj ? 'Razão social *' : 'Nome completo *'}>
          <input className="input" aria-label={pj ? 'Razão social' : 'Nome completo'} required minLength={2} maxLength={120} value={f.renterName} onChange={set('renterName')} />
        </Field>
        {pj
          ? <Field label="Nome fantasia"><input className="input" aria-label="Nome fantasia" maxLength={120} value={f.tradeName} onChange={set('tradeName')} /></Field>
          : <div className="hidden sm:block" />}
        {pj && (
          <Field label="Inscrição estadual" hint="A NF-e exige a situação da IE. Contribuinte de ICMS informa o número (CF-DF).">
            <div className="flex gap-2">
              <select className="input w-40" aria-label="Situação da IE" value={f.ieIndicator} onChange={set('ieIndicator')}>
                <option value="">Situação…</option><option value="1">Contribuinte</option><option value="2">Isento</option><option value="9">Não contribuinte</option>
              </select>
              <input className="input flex-1" aria-label="Inscrição estadual" maxLength={20} value={f.ie} disabled={f.ieIndicator !== '1'} onChange={set('ie')} />
            </div>
          </Field>
        )}
        {pj && <div className="hidden sm:block" />}
        <Field label={pj ? 'CNPJ' : 'CPF'} hint="Com CPF/CNPJ o locatário é cadastrado (ou atualizado) em Clientes.">
          <input className="input" aria-label={pj ? 'CNPJ' : 'CPF'} inputMode="numeric" maxLength={18} value={f.renterDocument} onChange={set('renterDocument')} />
        </Field>
        {!pj && <Field label="RG" hint="Pessoa física pode usar o RG no lugar do CPF (aluguel e termo). Para NF-e, o CPF é obrigatório.">
          <input className="input" aria-label="RG" maxLength={30} value={f.renterRg} onChange={set('renterRg')} placeholder="Ex.: 1234567 SSP/DF" />
        </Field>}
        <Field label="Telefone"><input className="input" aria-label="Telefone" maxLength={30} value={f.renterPhone} onChange={set('renterPhone')} /></Field>
        <Field label="E-mail"><input className="input" aria-label="E-mail" type="email" maxLength={120} value={f.email} onChange={set('email')} /></Field>
        <Field label="CEP"><input className="input" aria-label="CEP" inputMode="numeric" maxLength={9} value={f.cep} onChange={set('cep')} /></Field>
        <Field label="Logradouro"><input className="input" aria-label="Logradouro" maxLength={120} value={f.street} onChange={set('street')} placeholder="Rua 8, Chácara 52" /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Número"><input className="input" aria-label="Número" maxLength={20} value={f.number} onChange={set('number')} placeholder="s/n" /></Field>
          <Field label="Complemento"><input className="input" aria-label="Complemento" maxLength={60} value={f.complement} onChange={set('complement')} /></Field>
        </div>
        <Field label="Bairro / região"><input className="input" aria-label="Bairro" maxLength={60} value={f.district} onChange={set('district')} /></Field>
        <div className="grid grid-cols-[1fr_4rem] gap-2">
          <Field label="Município"><input className="input" aria-label="Município" maxLength={60} value={f.city} onChange={set('city')} /></Field>
          <Field label="UF"><input className="input" aria-label="UF" maxLength={2} value={f.uf} onChange={set('uf')} /></Field>
        </div>
      </div>
      {clientId && <p className="text-xs text-emerald-700">Cliente do cadastro: o aluguel fica vinculado a ele. Campos vazios no cadastro são completados com o que for preenchido aqui; nada é sobrescrito.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Retirada *"><input className="input" type="date" required value={f.startedOn} onChange={(e) => {
          // a devolução acompanha a nova retirada (mesma quantidade de dias)
          const v = e.target.value;
          const span = f.expectedReturn && f.startedOn ? Math.round((Date.parse(f.expectedReturn) - Date.parse(f.startedOn)) / 86400000) : null;
          setF({ ...f, startedOn: v, expectedReturn: v && span !== null && span >= 0 ? addDaysYMD(v, span) : f.expectedReturn });
        }} /></Field>
        <Field label="Devolução prevista"><input className="input" type="date" min={f.startedOn} value={f.expectedReturn} onChange={set('expectedReturn')} /></Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Valor do aluguel (R$)" hint="0 = cortesia (brinde), sem conta a receber. Em branco = não informado."><input className="input" inputMode="decimal" value={f.amount} onChange={set('amount')} /></Field>
        <Field label="Cobrança">
          <select className="input" value={f.billingPeriod} onChange={set('billingPeriod')}>
            <option value="">Não informada</option>
            {Object.entries(BILLING).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-slate-700">Frete</div>
        <div className="flex gap-2" role="group" aria-label="Frete">
          <button type="button" data-frete="nao" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', !delivered ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-300 text-slate-600')} onClick={() => setDelivered(false)}>Sem frete (retira na loja)</button>
          <button type="button" data-frete="sim" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', delivered ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-300 text-slate-600')} onClick={() => setDelivered(true)}>Com frete (a loja entrega e busca)</button>
        </div>
        {delivered && <input className="input" aria-label="Valor do frete" inputMode="decimal" value={freight} onChange={(e) => setFreight(e.target.value)} placeholder="Valor do frete (R$) — 0,00 se for grátis" />}
      </div>
      {(hasAmount || (delivered && !!freight.trim())) && (
        canFinance ? (
          <label className="flex items-start gap-2 rounded-lg border border-slate-200 p-3 text-sm">
            <input type="checkbox" className="mt-0.5" checked={receivable} onChange={(e) => setReceivable(e.target.checked)} />
            <span>Lançar como <strong>conta a receber</strong> (categoria “Aluguel de carrinhos”, outras receitas no DRE), com vencimento na devolução prevista ou, sem ela, na retirada — ou em partes, abaixo.</span>
          </label>
        ) : (
          <Alert kind="info">O valor fica registrado no aluguel. Para lançá-lo como conta a receber, peça a quem tem acesso ao financeiro.</Alert>
        )
      )}
      {canFinance && receivable && rentTotalC > 0 && <RentalSplit totalCents={rentTotalC} today={todayYMD()} pickup={f.startedOn} split={split} onSplit={setSplit} rows={rows} onRows={setRows} />}
      <Field label="Observações" hint="Ex.: estado do carrinho, acessórios entregues."><textarea className="input" rows={2} maxLength={500} value={f.notes} onChange={set('notes')} /></Field>
      {(can('wholesale.manage') || can('pos.operate')) && (
        <div className="space-y-1 rounded-lg border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900">
          <div><b>Com produtos (pedido e nota):</b></div>
          {can('wholesale.manage') && <div>• <b>Adicionar produtos e faturar (NF-e)</b> — aqui mesmo: cadastra o cliente e, na sequência, você inclui os produtos e o pagamento (à vista ou boleto); o pedido é lançado com este aluguel{delivered ? ' e o frete' : ''} e a NF-e é emitida na hora.</div>}
          {can('pos.operate') && <div>• <b>Lançar no caixa</b> — o caixa abre com o aluguel{delivered ? ', o frete' : ''} e o cliente; bipe os picolés, receba tudo junto (NFC-e dos produtos; aluguel e frete fora da nota) e o termo sai ao finalizar.</div>}
        </div>
      )}
      <p className="text-xs text-slate-500">O carrinho não guarda estoque: os picolés vão <b>vendidos ao locatário</b> junto com o aluguel. Use <b>Só registrar o aluguel</b> apenas para locação sem produtos.</p>
      {handoffErr && <Alert>{handoffErr}</Alert>}
      {toOrder.error && <Alert>{errorMessage(toOrder.error)}</Alert>}
      <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 pt-3">
        <button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button>
        <button className={can('pos.operate') ? 'btn-secondary' : 'btn-primary'} disabled={m.isPending}>{m.isPending ? 'Salvando…' : 'Só registrar o aluguel'}</button>
        {can('pos.operate') && <button type="button" className={can('wholesale.manage') ? 'btn-secondary' : 'btn-primary'} onClick={toPos}><ShoppingCart className="h-4 w-4" /> Lançar no caixa</button>}
        {can('wholesale.manage') && <button type="button" className="btn-primary" disabled={toOrder.isPending} onClick={() => { setHandoffErr(null); toOrder.mutate(); }}><FileText className="h-4 w-4" /> {toOrder.isPending ? 'Cadastrando cliente…' : 'Adicionar produtos e faturar (NF-e)'}</button>}
      </div>
    </form>
  );
}

function ReturnForm({ cart, onDone }: { cart: Cart; onDone: () => void }) {
  const qc = useQueryClient();
  const r = cart.open_rental!;
  const [returnedOn, setReturnedOn] = useState(todayYMD());
  const [returnNotes, setNotes] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/cart-rentals/${r.id}/return`, { returnedOn, returnNotes: returnNotes || null }),
    onSuccess: () => { invalidate(qc); onDone(); },
  });
  return (
    <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="rounded-lg bg-slate-50 p-3 text-sm">
        <div><strong>{r.renter_name}</strong>{r.renter_phone && ` · ${r.renter_phone}`}</div>
        <div className="text-slate-600">Retirado em {formatDate(r.started_on)}{r.expected_return && ` · previsto para ${formatDate(r.expected_return)}`}{r.amount && ` · ${formatMoney(r.amount)}${r.billing_period ? ` (${BILLING[r.billing_period]?.toLowerCase()})` : ''}`}</div>
      </div>
      {Number(cart.stock_qty) > 0 && (
        <Alert kind="warning">Ficaram <strong>{formatQty(cart.stock_qty)}</strong> unidade(s) registradas neste carrinho. Carrinho não guarda estoque: <Link className="underline" to={`/carrinhos/${cart.id}`}>devolva ao estoque central</Link>.</Alert>
      )}
      <Field label="Data da devolução *"><input className="input" type="date" required min={r.started_on} value={returnedOn} onChange={(e) => setReturnedOn(e.target.value)} /></Field>
      <Field label="Observações da devolução" hint="Ex.: avarias, pendências."><textarea className="input" rows={2} maxLength={500} value={returnNotes} onChange={(e) => setNotes(e.target.value)} /></Field>
      {r.title_id && <p className="text-xs text-slate-500">O recebimento do aluguel é baixado em Financeiro → Contas a receber.</p>}
      <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
        <button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button>
        <button className="btn-primary" disabled={m.isPending}>Registrar devolução</button>
      </div>
    </form>
  );
}

function HistoryView({ cart }: { cart: Cart }) {
  const qc = useQueryClient();
  const isOwner = useIsOwner();
  const q = useQuery({ queryKey: ['cart-rentals', cart.id], queryFn: () => api.get<RentalRow[]>(`/carts/${cart.id}/rentals`) });
  // Proprietário: corrigir devolução registrada por engano (desfazer) ou cancelar o aluguel já devolvido — com motivo, nada é apagado
  const [fix, setFix] = useState<{ r: RentalRow; kind: 'undo' | 'cancel' } | null>(null);
  const [reason, setReason] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/cart-rentals/${fix!.r.id}/${fix!.kind === 'undo' ? 'undo-return' : 'cancel'}`, { reason: reason.trim() }),
    onSuccess: () => { setFix(null); setReason(''); invalidate(qc); invalidateFinance(qc); void qc.invalidateQueries({ queryKey: ['cart-rentals', cart.id] }); void qc.invalidateQueries({ queryKey: ['calendar'] }); },
  });
  if (q.isLoading) return <Spinner />;
  if (!q.data?.length) return <p className="text-sm text-slate-500">Nenhum aluguel registrado para este carrinho.</p>;
  return (
    <div className="max-h-[60vh] space-y-2 overflow-y-auto">
      {q.data.map((r) => (
        <div key={r.id} className="rounded-lg border border-slate-200 p-3 text-sm">
          <div className="flex justify-between gap-2"><strong>{r.renter_name}</strong><span className="text-xs text-slate-400">nº {r.number}</span></div>
          <div className="text-slate-600">
            {formatDate(r.started_on)} → {r.returned_on ? formatDate(r.returned_on) : <span className="font-medium text-brand-700">em aberto</span>}
            {r.amount && ` · ${formatMoney(r.amount)}${r.billing_period ? ` (${BILLING[r.billing_period]?.toLowerCase()})` : ''}`}
            {r.title_number && ` · conta a receber nº ${r.title_number} (${r.title_status})`}
          </div>
          {(r.renter_document || r.renter_rg || r.renter_phone) && <div className="text-xs text-slate-500">{[r.renter_document, r.renter_rg ? `RG ${r.renter_rg}` : null, r.renter_phone].filter(Boolean).join(' · ')}</div>}
          {r.notes && <div className="mt-1 text-xs text-slate-500">Retirada: {r.notes}</div>}
          {r.return_notes && <div className="text-xs text-slate-500">Devolução: {r.return_notes}</div>}
          <div className="mt-1 text-[11px] text-slate-400">Registrado por {r.created_by_name ?? '—'}{r.returned_by_name && ` · devolução por ${r.returned_by_name}`}</div>
          {r.cancelled_at && <div className="mt-1 text-xs font-medium text-red-700">Cancelado: {r.cancel_reason}</div>}
          {r.return_undos?.map((u, k) => <div key={k} className="text-[11px] text-amber-800">Devolução de {formatDate(u.returned_on)} desfeita por {u.by ?? '—'}: {u.reason}</div>)}
          {isOwner && r.returned_on && !r.cancelled_at && (
            fix?.r.id === r.id ? (
              <form className="mt-2 space-y-2 rounded border border-red-200 bg-red-50 p-2" data-rental-fix onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
                {m.error && <Alert>{errorMessage(m.error)}</Alert>}
                <Field label={fix.kind === 'undo' ? 'Motivo para desfazer a devolução *' : 'Motivo do cancelamento do aluguel *'}>
                  <input autoFocus className="input" required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} />
                </Field>
                <p className="text-xs text-red-800">{fix.kind === 'undo'
                  ? 'O aluguel volta a "em aberto" (carrinho alugado até a devolução prevista) e você registra a devolução certa depois. A devolução desfeita fica guardada no histórico.'
                  : 'O aluguel fica cancelado (a devolução fica guardada no histórico) e a conta a receber em aberto é cancelada. Recebimento já registrado: estorne no Financeiro antes.'}</p>
                <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setFix(null)}>Voltar</button><button className="btn-danger" disabled={m.isPending || reason.trim().length < 5}>{fix.kind === 'undo' ? 'Desfazer devolução' : 'Cancelar aluguel'}</button></div>
              </form>
            ) : (
              <div className="mt-2 flex flex-wrap gap-2">
                <button className="btn-ghost px-2 py-1 text-xs text-amber-800" onClick={() => { setFix({ r, kind: 'undo' }); setReason(''); }}>Desfazer devolução</button>
                {r.sale_id
                  ? <span className="text-xs text-slate-500">Faz parte da venda nº {r.sale_number}: para cancelar o aluguel, cancele a venda.</span>
                  : <button className="btn-ghost px-2 py-1 text-xs text-red-700" onClick={() => { setFix({ r, kind: 'cancel' }); setReason(''); }}>Cancelar aluguel</button>}
              </div>
            )
          )}
        </div>
      ))}
    </div>
  );
}

function EditCart({ cart, onDone }: { cart?: Cart; onDone: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ ownership: cart?.ownership ?? 'eskimo', physicalLocation: cart?.physical_location ?? '', status: cart?.status ?? 'operando', notes: cart?.notes ?? '' });
  const m = useMutation({
    mutationFn: () => {
      const body = { ownership: f.ownership, physicalLocation: f.physicalLocation || null, notes: f.notes || null };
      return cart ? api.patch(`/carts/${cart.id}`, { ...body, status: f.status }) : api.post('/carts', body);
    },
    onSuccess: () => { invalidate(qc); onDone(); },
  });
  return (
    <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      {!cart && <p className="text-sm text-slate-600">Use quando a loja receber um novo carrinho. A numeração segue a sequência (CARR-09, CARR-10…).</p>}
      <Field label="Propriedade">
        <select className="input" value={f.ownership} onChange={(e) => setF({ ...f, ownership: e.target.value as 'eskimo' | 'proprio' })}>
          <option value="eskimo">Pertence à Eskimo (franquia)</option><option value="proprio">Próprio da loja</option>
        </select>
      </Field>
      {cart && (
        <Field label="Situação">
          <select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Cart['status'] })}>
            <option value="operando">Em operação</option><option value="manutencao">Em manutenção</option><option value="inativo">Inativo</option>
          </select>
        </Field>
      )}
      <Field label="Onde fica / identificação"><input className="input" maxLength={120} value={f.physicalLocation} onChange={(e) => setF({ ...f, physicalLocation: e.target.value })} /></Field>
      <Field label="Observações"><textarea className="input" rows={2} maxLength={500} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
        <button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button>
        <button className="btn-primary" disabled={m.isPending}>Salvar</button>
      </div>
    </form>
  );
}

type Dialog = { kind: 'rent' | 'return' | 'history' | 'edit'; cart: Cart } | { kind: 'change'; cart: Cart; rental: AnyRental } | { kind: 'order'; cart: Cart; prefill: WholesalePrefill } | { kind: 'sale'; cart: Cart; saleId: string } | { kind: 'posSale'; cart: Cart; saleId: string } | { kind: 'new' } | null;

/** Cancelar reserva futura (com motivo). */
/** Alterar aluguel: a reserva atual é cancelada com o motivo e outra é lançada com os novos dados (ligada à original). */
function ChangeRental({ rental, cart, carts, onDone, onSale }: { rental: AnyRental; cart: Cart; carts: Cart[]; onDone: () => void; onSale: (saleId: string) => void }) {
  const qc = useQueryClient();
  const { can, user } = useAuth();
  const fin = can('finance.manage');
  const dec = (v?: string | null) => (v && Number(v) ? Number(v).toFixed(2).replace('.', ',') : '');
  const [f, setF] = useState({
    cartId: cart.id, startedOn: rental.started_on, expectedReturn: rental.expected_return ?? '', amount: dec(rental.amount),
    billingPeriod: rental.billing_period ?? '', phone: rental.renter_phone ?? '', notes: rental.notes ?? '', reason: '',
  });
  const [delivered, setDelivered] = useState(!!rental.delivered);
  const [freight, setFreight] = useState(dec(rental.freight_amount));
  const [receivable, setReceivable] = useState(!!rental.title_id && fin);
  const [split, setSplit] = useState(false);
  const [rows, setRows] = useState<SplitRow[]>([]);
  const rentTotalC = Math.round(Number(toDecimal(f.amount) || 0) * 100) + (delivered ? Math.round(Number(toDecimal(freight) || 0) * 100) : 0);
  const [key] = useState(() => crypto.randomUUID());
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const order = useQuery({ queryKey: ['wholesale-sale', rental.sale_id], enabled: rental.sale_model === 'NFE', queryFn: () => api.get<SaleEdit>(`/wholesale/sales/${rental.sale_id}`) });
  const m = useMutation({
    mutationFn: () => {
      const sp = receivable && split && rentTotalC > 0 ? splitPayload(rows, rentTotalC) : null;
      if (typeof sp === 'string') throw new Error(sp);
      return api.post(`/cart-rentals/${rental.id}/replace`, {
      installments: sp?.installments ?? null, paymentMethodCode: sp?.methodCode ?? null,
      cartId: f.cartId, startedOn: f.startedOn, expectedReturn: f.expectedReturn || null, amount: f.amount ? toDecimal(f.amount) : null,
      billingPeriod: f.billingPeriod || null, delivered, freight: delivered && freight ? toDecimal(freight) : null, renterPhone: f.phone || null,
      notes: f.notes || null, createReceivable: receivable, reason: f.reason.trim(), idempotencyKey: key,
    });
    },
    onSuccess: () => { invalidate(qc); void qc.invalidateQueries({ queryKey: ['calendar'] }); onDone(); },
  });
  if (rental.sale_model === 'CAIXA') {
    return <Alert kind="info">Este aluguel foi lançado junto com a <b>venda do caixa nº {rental.sale_number}</b>. Para alterar, cancele a venda no caixa (o aluguel é cancelado junto) e lance de novo.</Alert>;
  }
  if (rental.sale_model === 'NFE') {
    if (user?.roleCode !== 'PROPRIETARIO') return <Alert kind="info">Este aluguel faz parte do <b>pedido nº {rental.sale_number}</b> (Vendas a clientes). Só o Proprietário altera o pedido.</Alert>;
    if (order.isLoading) return <Spinner />;
    if (order.error) return <Alert>{errorMessage(order.error)}</Alert>;
    return (
      <div className="space-y-3">
        <Alert kind="info">Este aluguel faz parte do <b>pedido nº {rental.sale_number}</b>: altere aqui carrinho, datas, valores e produtos. O pedido original é cancelado (com a NF-e, se emitida) e um novo é lançado com os dados corrigidos.</Alert>
        {order.data && <SaleForm edit={order.data} onDone={onSale} />}
      </div>
    );
  }
  const options = carts.filter((c) => c.status === 'operando' || c.id === cart.id);
  return (
    <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      <p>Aluguel de <b>{rental.renter_name}</b>. Ao salvar, esta reserva é <b>cancelada</b> com o motivo e uma nova é lançada com os dados abaixo, ligada à original{rental.title_id ? '; a conta a receber é refeita' : ''}.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Carrinho"><select className="input" value={f.cartId} onChange={set('cartId')}>{options.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}</select></Field>
        <Field label="Retirada *"><input className="input" type="date" required value={f.startedOn} onChange={(e) => {
          const v = e.target.value; // a devolução acompanha a nova retirada (mesma quantidade de dias)
          const span = f.expectedReturn && f.startedOn ? Math.round((Date.parse(f.expectedReturn) - Date.parse(f.startedOn)) / 86400000) : null;
          setF({ ...f, startedOn: v, expectedReturn: v && span !== null && span >= 0 ? addDaysYMD(v, span) : f.expectedReturn });
        }} /></Field>
        <Field label="Devolução prevista"><input className="input" type="date" min={f.startedOn} value={f.expectedReturn} onChange={set('expectedReturn')} /></Field>
        <Field label="Valor do aluguel (R$)"><input className="input" inputMode="decimal" aria-label="Valor do aluguel" value={f.amount} onChange={set('amount')} /></Field>
        <Field label="Cobrança"><select className="input" value={f.billingPeriod} onChange={set('billingPeriod')}><option value="">—</option>{Object.entries(BILLING).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Telefone"><input className="input" value={f.phone} onChange={set('phone')} /></Field>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <span className="text-slate-600">Frete:</span>
        <button type="button" data-frete-alt="nao" className={clsx('rounded-lg border px-3 py-1.5', !delivered ? 'border-brand-600 bg-brand-50 font-semibold text-brand-700' : 'border-slate-200')} onClick={() => setDelivered(false)}>Cliente retira</button>
        <button type="button" data-frete-alt="sim" className={clsx('rounded-lg border px-3 py-1.5', delivered ? 'border-brand-600 bg-brand-50 font-semibold text-brand-700' : 'border-slate-200')} onClick={() => setDelivered(true)}>A loja entrega</button>
        {delivered && <input className="input w-32" inputMode="decimal" aria-label="Valor do frete (alteração)" placeholder="0,00" value={freight} onChange={(e) => setFreight(e.target.value)} />}
      </div>
      <Field label="Observações"><input className="input" maxLength={500} value={f.notes} onChange={set('notes')} /></Field>
      {fin && <label className="flex items-center gap-2"><input type="checkbox" checked={receivable} onChange={(e) => setReceivable(e.target.checked)} /> Lançar o valor como conta a receber</label>}
      {fin && receivable && rentTotalC > 0 && <RentalSplit totalCents={rentTotalC} today={todayYMD()} pickup={f.startedOn} split={split} onSplit={setSplit} rows={rows} onRows={setRows} />}
      {!fin && rental.title_id && <Alert kind="warning">Este aluguel tem conta a receber: a alteração precisa de alguém do financeiro (ou do Proprietário).</Alert>}
      <Field label="Motivo da alteração *"><input className="input" required minLength={5} maxLength={240} value={f.reason} onChange={set('reason')} placeholder="Ex.: cliente pediu para mudar a data" /></Field>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onDone}>Voltar</button><button className="btn-primary" disabled={m.isPending || f.reason.trim().length < 5}>{m.isPending ? 'Salvando…' : 'Salvar alteração'}</button></div>
    </form>
  );
}

function CancelReservation({ u, onDone }: { u: Upcoming; onDone: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => api.post(`/cart-rentals/${u.id}/cancel`, { reason }), onSuccess: () => { invalidate(qc); void qc.invalidateQueries({ queryKey: ['calendar'] }); onDone(); } });
  return (
    <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      <p>Reserva de <b>{u.renter_name}</b> — {formatDate(u.started_on)}{u.expected_return && u.expected_return !== u.started_on ? ` a ${formatDate(u.expected_return)}` : ''}. Os dias voltam a ficar livres; a reserva fica no histórico como cancelada.</p>
      <Field label="Motivo *"><input className="input" autoFocus required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onDone}>Voltar</button><button className="btn-danger" disabled={m.isPending}>Cancelar reserva</button></div>
    </form>
  );
}

/** Disponibilidade dos próximos 14 dias (clique no dia para ver os carrinhos naquele dia). */
function AvailabilityStrip({ day, onPick }: { day: string; onPick: (d: string) => void }) {
  const today = todayYMD();
  const to = addDaysYMD(today, 13);
  const q = useQuery({ queryKey: ['carts', 'availability', today], queryFn: () => api.get<{ day: string; total: number; free: number }[]>(`/carts/availability/days?from=${today}&to=${to}`) });
  return (
    <div className="mb-4 flex gap-1.5 overflow-x-auto pb-1">
      {(q.data ?? []).map((d) => (
        <button key={d.day} onClick={() => onPick(d.day)} className={clsx('min-w-[64px] rounded-lg border px-2 py-1.5 text-center text-xs', d.day === day ? 'border-brand-600 bg-brand-50' : 'border-slate-200 bg-white hover:border-brand-300')}>
          <div className="text-slate-500">{WD[new Date(`${d.day}T12:00:00Z`).getUTCDay()]} {d.day.slice(8, 10)}/{d.day.slice(5, 7)}</div>
          <div className={clsx('text-base font-bold', d.free === 0 ? 'text-red-700' : d.free < d.total ? 'text-amber-700' : 'text-emerald-700')}>{d.free}/{d.total}</div>
          <div className="text-[10px] text-slate-400">livres</div>
        </button>
      ))}
    </div>
  );
}

export function CartsPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const manage = can('freezers.manage');
  const rent = can('carts.rent');
  const q = useCarts();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [day, setDay] = useState(todayYMD());
  const [cancelU, setCancelU] = useState<Upcoming | null>(null);
  if (q.isLoading || !q.data) return <Spinner />;
  const carts = q.data;
  const today = todayYMD();
  // situação no dia escolhido (aluguel por dia)
  const rented = carts.filter((c) => c.status === 'operando' && rentalOn(c, day, today));
  const available = carts.filter((c) => c.status === 'operando' && !rentalOn(c, day, today));
  const off = carts.filter((c) => c.status !== 'operando');
  const late = carts.filter((c) => c.open_rental?.expected_return && c.open_rental.expected_return < today);
  const close = () => setDialog(null);
  const titles = { rent: 'Alugar', return: 'Devolução', history: 'Histórico de aluguéis', edit: 'Editar', order: 'Aluguel com produtos — pedido e NF-e', sale: 'Pedido faturado', posSale: 'Venda com aluguel — pedido e nota', change: 'Alterar aluguel' } as const;

  return (
    <>
      <PageHeader
        title="Carrinhos de picolé"
        subtitle="Aluguel dos carrinhos: quem está com cada um, desde quando e o histórico completo. O estoque de picolés de cada carrinho é controlado como o de um freezer."
        actions={manage && <button className="btn-secondary whitespace-nowrap" onClick={() => setDialog({ kind: 'new' })}><Plus className="h-4 w-4" /> Novo carrinho</button>}
      />
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="card p-4"><div className="text-xs uppercase text-slate-500">Carrinhos</div><div className="mt-1 text-2xl font-bold">{carts.length}</div></div>
        <div className="card p-4"><div className="text-xs uppercase text-emerald-700">Disponíveis {day === today ? 'hoje' : `em ${formatDate(day)}`}</div><div className="mt-1 text-2xl font-bold">{available.length}</div></div>
        <div className="card p-4"><div className="text-xs uppercase text-brand-700">Alugados {day === today ? 'hoje' : `em ${formatDate(day)}`}</div><div className="mt-1 text-2xl font-bold">{rented.length}</div></div>
        <div className="card p-4"><div className="text-xs uppercase text-amber-700">Manutenção / inativos</div><div className="mt-1 text-2xl font-bold">{off.length}</div></div>
      </div>
      {rent && <AvailabilityStrip day={day} onPick={setDay} />}
      {late.length > 0 && (
        <div className="mb-4"><Alert kind="warning"><strong>Devolução atrasada:</strong> {late.map((c) => `${c.code} (${c.open_rental!.renter_name}, previsto ${formatDate(c.open_rental!.expected_return!)})`).join('; ')}.</Alert></div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {carts.map((c) => {
          const onDay = rentalOn(c, day, today);
          const s = c.status === 'operando' && day !== today ? (onDay ? { label: `Reservado ${formatDate(day).slice(0, 5)}`, dot: 'bg-brand-600', badge: 'bg-brand-50 text-brand-700' } : { label: `Livre ${formatDate(day).slice(0, 5)}`, dot: 'bg-emerald-500', badge: 'bg-emerald-100 text-emerald-800' }) : situation(c);
          const r = c.open_rental;
          return (
            <div key={c.id} className={clsx('card flex flex-col p-4', c.status === 'inativo' && 'opacity-60')}>
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <IceCreamCone className="h-5 w-5 text-brand-600" />
                  <span className="font-mono text-base font-bold text-ink-900">{c.code}</span>
                </div>
                <span className={clsx('badge', s.badge)}><span className={clsx('mr-1.5 h-2 w-2 rounded-full', s.dot)} />{s.label}</span>
              </div>
              <div className="mt-1 text-xs text-slate-500">{c.ownership === 'eskimo' ? 'Eskimo (franquia)' : 'Próprio da loja'}{c.physical_location && ` · ${c.physical_location}`}</div>
              <div className="mt-3 flex-1 text-sm">
                {r ? (
                  <>
                    <div className="font-medium text-ink-900">{r.renter_name}</div>
                    <div className="text-xs text-slate-500">desde {formatDate(r.started_on)}{r.expected_return && ` · devolve ${formatDate(r.expected_return)}`}</div>
                    {r.amount && <div className="text-xs text-slate-500">{r.sale_id ? 'Aluguel ' : ''}{formatMoney(r.amount)}{Number(r.freight_amount ?? 0) > 0 && r.delivered ? ` + frete ${formatMoney(r.freight_amount!)}` : ''}{!r.sale_id && r.billing_period && ` · ${BILLING[r.billing_period]?.toLowerCase()}`}</div>}
                    {r.sale_id && r.sale_total != null && (() => {
                      // venda ligada: no caixa a venda (NFC-e) é só dos produtos; na venda a cliente (NF-e) o carrinho pode estar dentro da nota
                      const rentC = Math.round(Number(r.amount ?? 0) * 100) + (r.delivered ? Math.round(Number(r.freight_amount ?? 0) * 100) : 0);
                      const saleC = Math.round(Number(r.sale_total) * 100);
                      const inNote = r.sale_model === 'NFE' && Number(r.sale_other ?? 0) > 0;
                      const prodC = inNote ? saleC - Math.round(Number(r.sale_other) * 100) : saleC;
                      const totalC = inNote ? saleC : saleC + rentC;
                      return (
                        <div className="mt-1 rounded-md bg-sky-50 p-1.5 text-xs text-sky-900" data-cart-sale>
                          <div>{r.sale_model === 'NFE' ? 'Venda a cliente' : 'Venda do caixa'} nº {r.sale_number}: produtos {formatMoney(prodC / 100)} + aluguel {formatMoney(rentC / 100)}</div>
                          <div className="font-semibold">Total do pedido: {formatMoney(totalC / 100)}</div>
                        </div>
                      );
                    })()}
                  </>
                ) : c.status === 'manutencao' ? (
                  <div className="flex items-center gap-1 text-amber-700"><Wrench className="h-4 w-4" /> {c.notes ?? 'Em manutenção'}</div>
                ) : (
                  <div className="text-slate-400">Livre hoje</div>
                )}
                {day !== today && onDay && onDay !== r && <div className="mt-1 text-xs text-brand-700">Em {formatDate(day)}: {onDay.renter_name}</div>}
                {c.upcoming.length > 0 && (
                  <div className="mt-2 rounded-md bg-slate-50 p-1.5 text-xs">
                    <div className="mb-0.5 font-medium text-slate-600">Próximas reservas</div>
                    {c.upcoming.slice(0, 4).map((u) => (
                      <div key={u.id} className="flex items-center justify-between gap-1">
                        <span>{formatDate(u.started_on).slice(0, 5)}{u.expected_return && u.expected_return !== u.started_on ? `–${formatDate(u.expected_return).slice(0, 5)}` : ''} · {u.renter_name}</span>
                        {rent && <span className="flex shrink-0 items-center gap-1">
                          <button className="text-slate-400 hover:text-brand-700" title="Alterar aluguel" aria-label={`Alterar reserva de ${u.renter_name}`} onClick={() => setDialog({ kind: 'change', cart: c, rental: u })}><Pencil className="h-3 w-3" /></button>
                          <button className="text-slate-400 hover:text-red-600" title="Cancelar reserva" onClick={() => setCancelU(u)}>×</button>
                        </span>}
                      </div>
                    ))}
                    {c.upcoming.length > 4 && <div className="text-slate-400">+{c.upcoming.length - 4}</div>}
                  </div>
                )}
                {Number(c.stock_qty) > 0 && <div className="mt-2 rounded-md bg-amber-50 p-1.5 text-xs text-amber-800">Ficaram <strong>{formatQty(c.stock_qty)}</strong> un. neste carrinho (carrinho não guarda estoque): <Link className="underline" to={`/carrinhos/${c.id}`}>devolver ao estoque central</Link>.</div>}
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3">
                {rent && c.status === 'operando' && !onDay && <button className="btn-primary px-2.5 py-1.5 text-xs" onClick={() => setDialog({ kind: 'rent', cart: c })}><KeyRound className="h-3.5 w-3.5" /> Alugar{day !== today ? ` ${formatDate(day).slice(0, 5)}` : ''}</button>}
                {rent && r && <button className="btn-primary px-2.5 py-1.5 text-xs" onClick={() => setDialog({ kind: 'return', cart: c })}><Undo2 className="h-3.5 w-3.5" /> Devolução</button>}
                {rent && r && <button className="btn-secondary px-2.5 py-1.5 text-xs" onClick={() => setDialog({ kind: 'change', cart: c, rental: r })}><Pencil className="h-3.5 w-3.5" /> Alterar aluguel</button>}
                {r?.sale_id && <button className="btn-secondary px-2.5 py-1.5 text-xs" title="Pedido com produtos + aluguel e a nota fiscal" onClick={() => setDialog(r.sale_model === 'NFE' ? { kind: 'sale', cart: c, saleId: r.sale_id! } : { kind: 'posSale', cart: c, saleId: r.sale_id! })}><Printer className="h-3.5 w-3.5" /> Venda / imprimir</button>}
                <button className="btn-ghost px-2.5 py-1.5 text-xs" onClick={() => setDialog({ kind: 'history', cart: c })}><History className="h-3.5 w-3.5" /> {c.rentals_count}</button>
                {manage && <button className="btn-ghost px-2.5 py-1.5 text-xs" title="Editar" onClick={() => setDialog({ kind: 'edit', cart: c })}><Pencil className="h-3.5 w-3.5" /></button>}
              </div>
            </div>
          );
        })}
      </div>
      <Modal
        open={!!dialog}
        title={dialog?.kind === 'new' ? 'Novo carrinho' : dialog ? `${titles[dialog.kind]} · ${dialog.cart.code}` : ''}
        onClose={close}
        size={dialog?.kind === 'order' || dialog?.kind === 'sale' || dialog?.kind === 'posSale' || (dialog?.kind === 'change' && dialog.rental.sale_model === 'NFE') ? 'xl' : dialog?.kind === 'change' ? 'lg' : undefined}
        dismissible={dialog?.kind !== 'order' && dialog?.kind !== 'change'}
      >
        {dialog?.kind === 'rent' && <RentForm cart={dialog.cart} date={day} onDone={close} onOrder={(prefill) => setDialog({ kind: 'order', cart: dialog.cart, prefill })} />}
        {dialog?.kind === 'order' && <SaleForm prefill={dialog.prefill} onDone={(saleId) => { invalidate(qc); setDialog({ kind: 'sale', cart: dialog.cart, saleId }); }} />}
        {dialog?.kind === 'change' && <ChangeRental rental={dialog.rental} cart={dialog.cart} carts={carts} onDone={close} onSale={(saleId) => { invalidate(qc); setDialog({ kind: 'sale', cart: dialog.cart, saleId }); }} />}
        {dialog?.kind === 'sale' && <SaleView id={dialog.saleId} onOpen={(saleId) => setDialog({ kind: 'sale', cart: dialog.cart, saleId })} onEdit={() => navigate('/vendas-clientes')} />}
        {dialog?.kind === 'posSale' && <CaixaSaleSummary id={dialog.saleId} />}
        {dialog?.kind === 'return' && <ReturnForm cart={dialog.cart} onDone={close} />}
        {dialog?.kind === 'history' && <HistoryView cart={dialog.cart} />}
        {dialog?.kind === 'edit' && <EditCart cart={dialog.cart} onDone={close} />}
        {dialog?.kind === 'new' && <EditCart onDone={close} />}
      </Modal>
      <Modal open={!!cancelU} title="Cancelar reserva" onClose={() => setCancelU(null)}>
        {cancelU && <CancelReservation u={cancelU} onDone={() => setCancelU(null)} />}
      </Modal>
    </>
  );
}
