import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Banknote, Bike, ClipboardList, CreditCard, LogOut, MessageSquareText, Minus, Plus, Printer, QrCode, Receipt, ScanBarcode, Search, Repeat, Settings2, ShoppingCart, Split, Tag, Trash2, UserRound, X } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useAuth, useIsOwner } from '../lib/auth';
import { formatDateTime, formatMoney, formatQty, toDecimal, todayYMD } from '../lib/format';
import { useLedgerLocations } from '../components/stock';
import { Alert, Field, Logo, Modal, Spinner } from '../components/ui';
import { CashReportView, printCashReport, type CashReport } from '../components/cash-report';
import { OrderForm } from './IfoodPage';
import { SaleNoteForm, type SaleNote } from '../components/sale-notes';
import { NewOrderForm, OrdersList, printOrder, type PosOrder } from '../components/pos-orders';
import { printNfce, type FiscalDoc } from '../components/nfce-danfe';
import { printHtml } from '../lib/print';
import { printCartRentalTerm } from '../components/cart-rental-term';
import { ClientPicker, clientNoteName } from '../components/pos-client-picker';
import type { MirrorSale } from '../components/sale-mirror';
import { SaleForm, SaleView, type WholesalePrefill } from './WholesalePage';

// ------------------------------------------------------------------ tipos
interface Terminal { id: string; code: string; name: string; is_active: boolean; cash_account_id?: string; location_codes: string[] | null; open_session: { id: string; number: string; opened_at: string; opened_by: string; opened_by_id: string } | null }
interface State { terminal: Terminal; session: { id: string; number: string; opened_at: string; opened_by: string; opened_by_name: string | null } | null; summary: { sales: number; total: string; cancelled: number; byMethod: { method_code: string; method_name: string; amount: string; count: number }[]; ifood?: { count: number; amount: string } } | null }
interface Product { id: string; internal_code: string; barcode: string | null; name: string; unit_code: string; sale_price: string | null; is_active: boolean; stock: string }
interface CartLine { product: Product; qty: number }
/** Desconto sócios: autorização com a senha do sócio; custos por produto (null = sem custo cadastrado) */
interface OwnerDiscount { authorizationId: string; ownerName: string; expiresAt: string; costs: Record<string, string | null>; mode: 'venda' | 'degustacao' }
interface Payment { methodCode: string; amount: string }
interface ReceiptData {
  id: string; number: string; terminal: string; sold_at: string; gross_amount: string; discount_amount: string; net_amount: string; status: string; owner_discount_name?: string | null;
  stock_status: string; stock_pending_reason: string | null; operator_name: string | null; cancel_reason: string | null;
  customer_name: string | null; customer_document: string | null;
  items: { line_no: number; external_code: string; description: string; unit: string | null; quantity: string; unit_price: string; discount_amount: string; net_amount: string }[];
  payments: { method_code: string; method_name: string; amount: string; change_amount: string }[];
  company: {
    name: string | null; tradeName: string | null; document: string | null; stateRegistration: string | null; municipalRegistration: string | null;
    address: string | null; phone: string | null; city: string | null; receiptMessage: string | null;
  };
  fiscal?: FiscalDoc | null;
  exchange?: { number: string; credit_amount: string; reason: string; original_number: string; returned: { name: string; quantity: string; amount: string }[] } | null;
  cartRental?: PosRental | null;
}
/** Aluguel de carrinho feito junto com a venda do caixa (fora da NFC-e) */
interface PosRental {
  rental_number: string; cart_code: string; cart_name: string | null; cart_number: number | null; started_on: string; expected_return: string | null; amount: string;
  renter_name: string; renter_document: string | null; renter_rg?: string | null; renter_phone: string | null; renter_address: string | null; cancelled: boolean;
  method_code: string | null; method_name: string | null; title_status: string | null;
  freight_amount?: string | null; delivered?: boolean | null;
  installments?: { id?: string; number: number; due_date: string; amount: string; settled: string; paid_method?: string | null }[] | null;
  /** quanto o cliente pagou do aluguel no caixa, junto com os produtos (cartão/Pix: repasse da operadora fica a receber) */
  paid_at_pos?: string | null; paid_at_pos_method_name?: string | null;
}
/** aluguel em montagem no caixa: o pagamento sai do mesmo pagamento da venda (total = produtos + aluguel + frete) */
export interface RentalDetails { tradeName?: string | null; legalName?: string | null; email?: string | null; cep?: string | null; street?: string | null; streetNumber?: string | null; complement?: string | null; district?: string | null; city?: string | null; uf?: string | null; ieIndicator?: string | null; ie?: string | null }
/** restante do aluguel a receber depois (ex.: no dia da entrega) */
export interface RentalLater { dueDate: string; amount: string; methodCode: string }
export interface RentalDraft { cartId: string; cartCode: string; startedOn: string; expectedReturn: string; amount: string; delivered: boolean; freight: string; phone: string; address: string; rg?: string; details?: RentalDetails | null; remaining?: RentalLater[] }
/** Aluguel começado na tela Carrinhos e levado ao caixa para bipar os produtos e faturar. */
export interface PosRentalHandoff { rental: RentalDraft; customer: { name: string; document: string } }
/** aluguel pago pelo CLIENTE: o que pagou no caixa + baixas das demais parcelas (a parcela paga no caixa é a 1ª) */
function rentalCustomerPaid(k: PosRental): { pos: number; others: { amount: number; method: string | null; due: string }[]; paid: number } {
  const pos = cents(k.paid_at_pos ?? '0');
  const others = (k.installments ?? []).filter((i) => (pos > 0 ? i.number > 1 : true) && cents(i.settled) > 0).map((i) => ({ amount: cents(i.settled), method: i.paid_method ?? null, due: i.due_date }));
  return { pos, others, paid: pos + others.reduce((t, o) => t + o.amount, 0) };
}
const rentalTotalCents = (r: RentalDraft | null) => (r ? cents(toDecimal(r.amount)) + (r.delivered ? cents(toDecimal(r.freight) || '0') : 0) : 0);
const laterCents = (r: RentalDraft | null) => (r?.remaining ?? []).reduce((t, x) => t + cents(toDecimal(x.amount) || '0'), 0);
/** o que se cobra HOJE pelo aluguel/frete (o restante fica a receber nas datas combinadas) */
const rentalCents = (r: RentalDraft | null) => rentalTotalCents(r) - laterCents(r);
const ymdBR = (d: string) => d.split('-').reverse().join('/');
const methodLabel = (c: string | null | undefined) => METHODS_LABEL[c ?? ''] ?? c ?? '';
const METHODS_LABEL: Record<string, string> = { dinheiro: 'Dinheiro', pix: 'Pix', debito: 'Débito', credito: 'Crédito', boleto: 'Boleto', transferencia: 'Transferência' };
/** formas previstas para o restante do aluguel (pago depois) */
const LATER_METHODS = Object.entries(METHODS_LABEL).map(([code, label]) => ({ code, label }));
/** Troca depois do pagamento: itens devolvidos de uma venda anterior viram crédito na nova venda */
interface Exchange { saleId: string; saleNumber: string; returns: { productId: string; name: string; quantity: string; amountCents: number }[]; reason: string; credit: number }
interface Returnable {
  sale: { id: string; number: string; terminal: string; sold_at: string; net_amount: string; status: string; customer_name: string | null };
  items: { productId: string; name: string; unit: string; sold: string; returned: string; returnable: string; unitPrice: string; net: string; returnedAmount: string }[];
  exchanges: { number: string; credit_amount: string; created_at: string; new_sale_number: string }[];
  blocked: string | null;
}

const METHODS: { code: string; label: string; icon: typeof Banknote; key: string }[] = [
  { code: 'dinheiro', label: 'Dinheiro', icon: Banknote, key: 'F5' },
  { code: 'pix', label: 'Pix', icon: QrCode, key: 'F6' },
  { code: 'debito', label: 'Débito', icon: CreditCard, key: 'F7' },
  { code: 'credito', label: 'Crédito', icon: CreditCard, key: 'F8' },
];
/** Tempo sem movimento até a tela de descanso do caixa */
const IDLE_MS = 60_000;
const cents = (v: string | number) => Math.round(Number(v) * 100);
const brl = (c: number) => formatMoney((c / 100).toFixed(2));
const TERMINAL_KEY = 'eskimo.pos.terminal';
const readTerminal = () => { try { return localStorage.getItem(TERMINAL_KEY); } catch { return null; } };
const saveTerminal = (id: string | null) => { try { if (id) localStorage.setItem(TERMINAL_KEY, id); else localStorage.removeItem(TERMINAL_KEY); } catch { /* sem armazenamento */ } };

// ------------------------------------------------------------------ recibo de venda (80 mm)
const fmtDoc = (d: string | null) => {
  if (!d) return '';
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return d;
};
const num = (v: string | number, dec = 2) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const AUTO_PRINT_KEY = 'eskimo.pos.autoprint';
export const readAutoPrint = () => { try { return localStorage.getItem(AUTO_PRINT_KEY) === '1'; } catch { return false; } };
export const saveAutoPrint = (v: boolean) => { try { localStorage.setItem(AUTO_PRINT_KEY, v ? '1' : '0'); } catch { /* sem armazenamento */ } };

/**
 * Recibo de venda no mesmo formato prático do cupom do caixa (impressora térmica 80 mm).
 * NÃO é documento fiscal: não traz chave de acesso, QR Code da SEFAZ, protocolo nem a palavra "DANFE".
 */
export function printReceipt(r: ReceiptData, copy = false, opts: { order?: boolean } = {}) {
  // com NFC-e autorizada (ou cancelada) imprime o DANFE NFC-e com QR Code; sem nota, o recibo simples.
  // order: PEDIDO (não fiscal) com produtos + aluguel INTEIRO do carrinho (e frete) e o total cobrado do cliente
  if (!opts.order && r.fiscal && (r.fiscal.status === 'autorizada' || r.fiscal.status === 'cancelada')) { void printNfce({ ...r, fiscal: r.fiscal }, copy); return; }
  const k = r.cartRental && !r.cartRental.cancelled ? r.cartRental : null;
  const kFreight = k && Number(k.freight_amount ?? 0) > 0 ? cents(k.freight_amount!) : 0;
  const kAll = k ? cents(k.amount) + kFreight : 0;
  const kInst = k?.installments ?? [];
  const kPaid = k ? rentalCustomerPaid(k) : null;
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const c = r.company;
  const qtyItems = r.items.reduce((s, i) => s + Number(i.quantity), 0);
  const items = r.items.map((i) => `
    <tr><td class="cod">${esc(i.external_code)}</td><td class="desc">${esc(i.description)}</td>
      <td class="r">${num(i.quantity, Number(i.quantity) % 1 ? 3 : 0)}</td><td>${esc(i.unit ?? 'UN')}</td>
      <td class="r">${num(i.unit_price)}</td><td class="r">${num(Number(i.net_amount) + Number(i.discount_amount))}</td></tr>`).join('');
  const pays = r.payments.map((p) => `<tr><td>${esc(p.method_name)}</td><td class="r">R$ ${num(Number(p.amount) + Number(p.change_amount))}</td></tr>`).join('');
  const change = r.payments.reduce((s, p) => s + Number(p.change_amount), 0);
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Recibo ${esc(r.number)}</title><style>
    @page { size: 80mm auto; margin: 2mm 3mm; }
    body { font: 11px/1.3 "Times New Roman", Times, serif; width: 72mm; margin: 0; color: #000; }
    .c { text-align: center; } .r { text-align: right; white-space: nowrap; } .b { font-weight: bold; }
    .t { font-size: 13px; font-weight: bold; text-align: center; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; } th { font-size: 10px; text-align: left; border-bottom: 1px solid #000; }
    td { vertical-align: top; padding: 1px 1px; } td.cod { width: 9mm; } td.desc { word-break: break-word; }
    .tot td { padding: 0 1px; } hr { border: 0; border-top: 1px dashed #000; margin: 4px 0; } .sm { font-size: 10px; }
    .nf { border: 1px solid #000; padding: 2px; margin: 4px 0; font-weight: bold; text-align: center; }
  </style></head><body>
    <div class="b">${esc(c.name ?? 'EMPRESA (cadastre em Configurações)')}</div>
    ${c.tradeName && c.tradeName !== c.name ? `<div>${esc(c.tradeName)}</div>` : ''}
    ${c.document ? `<div>CNPJ: ${esc(fmtDoc(c.document))}</div>` : ''}
    ${c.stateRegistration || c.municipalRegistration ? `<div>IE: ${esc(c.stateRegistration ?? '-')}${c.municipalRegistration ? ` - IM: ${esc(c.municipalRegistration)}` : ''}</div>` : ''}
    ${c.address ? `<div>${esc(c.address)}</div>` : ''}
    ${c.city || c.phone ? `<div>${esc([c.city, c.phone].filter(Boolean).join(' - '))}</div>` : ''}
    <div class="t">${opts.order ? 'PEDIDO — PRODUTOS + ALUGUEL DE CARRINHO' : 'RECIBO DE VENDA'}${copy ? ' — 2ª VIA' : ''}</div>
    <div class="nf">NÃO É DOCUMENTO FISCAL</div>
    <table><thead><tr><th>CÓD.</th><th>DESCRIÇÃO</th><th class="r">QT</th><th>UN</th><th class="r">VALOR</th><th class="r">TOTAL</th></tr></thead><tbody>${items}</tbody></table>
    <hr>
    <table class="tot">
      <tr><td>Qtd. total de itens</td><td class="r">${num(qtyItems, qtyItems % 1 ? 3 : 0)}</td></tr>
      <tr><td>Total de produtos</td><td class="r">R$ ${num(r.gross_amount)}</td></tr>
      <tr><td>Descontos${r.owner_discount_name ? ' (sócios — preço de custo)' : ''}</td><td class="r">R$ ${num(r.discount_amount)}</td></tr>
      <tr class="b"><td>${r.cartRental && !r.cartRental.cancelled ? 'TOTAL PRODUTOS' : 'TOTAL'}</td><td class="r">R$ ${num(r.net_amount)}</td></tr>
      ${opts.order && k ? `<tr><td>Aluguel carrinho ${esc(k.cart_code)} (${esc(ymdBR(k.started_on))}${k.expected_return && k.expected_return !== k.started_on ? ` a ${esc(ymdBR(k.expected_return))}` : ''})</td><td class="r">R$ ${num(k.amount)}</td></tr>
        ${kFreight ? `<tr><td>Frete (entrega do carrinho)</td><td class="r">R$ ${num(kFreight / 100)}</td></tr>` : ''}
        <tr class="b"><td>TOTAL DO PEDIDO</td><td class="r">R$ ${num((cents(r.net_amount) + kAll) / 100)}</td></tr>
        ${kInst.length > 1 || (kPaid && kAll - kPaid.paid > 0) ? `<tr><td colspan="2" class="sm">Aluguel${kFreight ? ' + frete' : ''}: ${kInst.map((i) => `R$ ${num(i.amount)} em ${esc(ymdBR(i.due_date))}${(kPaid!.pos > 0 && i.number === 1) || cents(i.settled) >= cents(i.amount) ? ' (pago)' : ' (a pagar)'}`).join('; ')}</td></tr>` : ''}`
      : r.cartRental && !r.cartRental.cancelled ? `<tr><td>Aluguel carrinho ${esc(r.cartRental.cart_code)}${Number(r.cartRental.freight_amount ?? 0) > 0 ? ' + frete' : ''} (hoje)</td><td class="r">R$ ${num(rentalToday(r.cartRental) / 100)}</td></tr><tr class="b"><td>TOTAL COBRADO</td><td class="r">R$ ${num((cents(r.net_amount) + rentalToday(r.cartRental)) / 100)}</td></tr>` : ''}
      <tr class="b"><td>FORMA DE PAGAMENTO</td><td class="r">VALOR PAGO</td></tr>
      ${pays}
      ${opts.order && kPaid ? `${kPaid.pos > 0 ? `<tr><td>${esc(k!.paid_at_pos_method_name ?? 'Aluguel')} (aluguel${kFreight ? ' + frete' : ''})</td><td class="r">R$ ${num(kPaid.pos / 100)}</td></tr>` : ''}
        ${kPaid.others.map((o) => `<tr><td>${esc(o.method ?? 'Aluguel')} (aluguel, ${esc(ymdBR(o.due))})</td><td class="r">R$ ${num(o.amount / 100)}</td></tr>`).join('')}
        ${kAll - kPaid.paid > 0 ? `<tr><td>A pagar (aluguel)</td><td class="r">R$ ${num((kAll - kPaid.paid) / 100)}</td></tr>` : ''}
        <tr class="b"><td>TOTAL PAGO</td><td class="r">R$ ${num((r.payments.reduce((t, p) => t + cents(p.amount), 0) + kPaid.paid) / 100)}</td></tr>` : ''}
      ${change > 0 ? `<tr><td>Troco</td><td class="r">R$ ${num(change)}</td></tr>` : ''}
    </table>
    ${r.exchange ? `<hr><div class="b">TROCA nº ${esc(r.exchange.number)} — da venda nº ${esc(r.exchange.original_number)}</div>
      <table>${r.exchange.returned.map((i) => `<tr><td>Devolvido: ${esc(i.name)} (${num(i.quantity, Number(i.quantity) % 1 ? 3 : 0)})</td><td class="r">R$ ${num(i.amount)}</td></tr>`).join('')}
      <tr class="b"><td>Crédito de troca usado</td><td class="r">R$ ${num(r.exchange.credit_amount)}</td></tr></table>
      <div class="sm">Motivo: ${esc(r.exchange.reason)}</div>` : ''}
    <hr>
    <div class="c">Venda nº ${esc(r.number)} · Caixa ${esc(r.terminal)} · ${esc(formatDateTime(r.sold_at))} · Via consumidor</div>
    ${r.operator_name ? `<div class="c sm">Operador: ${esc(r.operator_name)}</div>` : ''}
    <div class="c b">CLIENTE</div>
    <div class="c">${r.customer_name || r.customer_document ? esc([r.customer_name, r.customer_document ? `CPF/CNPJ ${fmtDoc(r.customer_document)}` : null].filter(Boolean).join(' · ')) : 'Consumidor não identificado'}</div>
    ${r.status === 'cancelada' ? '<div class="nf">VENDA CANCELADA</div>' : ''}
    <hr><div class="c sm">${esc(c.receiptMessage || 'Obrigado pela preferência!')}</div>
    <div class="c sm">${opts.order ? `Produtos: ${r.fiscal?.status === 'autorizada' ? `NFC-e nº ${esc(String(r.fiscal.number ?? ''))}` : 'nota fiscal da venda'}. Aluguel do carrinho: locação de bem móvel, cobrada à parte da nota (termo de locação).` : 'Este recibo comprova a compra e não substitui a nota fiscal.'}</div>
    <script>window.onload = () => { window.print(); setTimeout(() => window.close(), 500); };</script>
  </body></html>`;
  printHtml(html);
}

// ------------------------------------------------------------------ configuração dos caixas
// ------------------------------------------------------------------ tela de descanso (caixa parado)
const YELLOW = '#FFD100';
const Popsicle = ({ x, y, r, s = 1, color, d }: { x: string; y: string; r: number; s?: number; color: string; d: number }) => (
  <svg className="idle-float absolute" style={{ left: x, top: y, width: 46 * s, height: 110 * s, animationDelay: `${d}s`, ['--r' as string]: `${r}deg` }} viewBox="0 0 46 110" aria-hidden>
    <rect x="18" y="62" width="10" height="44" rx="5" fill="#F3D9A4" />
    <rect x="2" y="2" width="42" height="72" rx="21" fill={color} stroke="#fff" strokeWidth="3" />
    <path d="M10 22 Q23 30 36 22" stroke="#fff" strokeOpacity=".55" strokeWidth="4" fill="none" strokeLinecap="round" />
  </svg>
);
const Cone = ({ x, y, r, s = 1, scoops, d }: { x: string; y: string; r: number; s?: number; scoops: string[]; d: number }) => (
  <svg className="idle-float absolute" style={{ left: x, top: y, width: 70 * s, height: 120 * s, animationDelay: `${d}s`, ['--r' as string]: `${r}deg` }} viewBox="0 0 70 120" aria-hidden>
    <path d="M12 52 L35 116 L58 52 Z" fill="#E9A23B" stroke="#fff" strokeWidth="3" strokeLinejoin="round" />
    <path d="M20 60 L50 84 M50 60 L24 92 M30 56 L46 104" stroke="#B9731F" strokeWidth="2" />
    {scoops.map((c, i) => <circle key={i} cx={scoops.length > 1 ? (i ? 45 : 25) : 35} cy={scoops.length > 1 && i === 2 ? 18 : 40 - (i === 2 ? 22 : 0)} r="19" fill={c} stroke="#fff" strokeWidth="3" />)}
  </svg>
);

/** Tela de descanso: aparece com o caixa vazio e parado. Arte própria (formas simples) nas cores da marca. */
function IdleScreen({ terminalName, onWake }: { terminalName: string; onWake: () => void }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const onKey = () => onWake(); // sem preventDefault: a tecla (ou o bipe do leitor) segue para o campo do código
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onWake]);
  return (
    <div role="button" tabIndex={-1} aria-label="Tela de descanso — toque para começar" onPointerDown={(e) => { e.preventDefault(); onWake(); }}
      className="fixed inset-0 z-[100] cursor-pointer select-none overflow-hidden" style={{ background: 'radial-gradient(circle at 50% 45%, #F0262E 0%, #D2101A 55%, #A80B13 100%)' }}>
      <style>{`
        @keyframes idle-float { 0%,100% { transform: translateY(0) rotate(var(--r)); } 50% { transform: translateY(-18px) rotate(calc(var(--r) + 6deg)); } }
        @keyframes idle-pop { 0%,100% { transform: rotate(-4deg) scale(1); } 50% { transform: rotate(-4deg) scale(1.04); } }
        .idle-float { animation: idle-float 6s ease-in-out infinite; transform: rotate(var(--r)); }
        .idle-pop { animation: idle-pop 3.5s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .idle-float, .idle-pop { animation: none; } }
      `}</style>
      {/* ondas amarelas */}
      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 1200 700" preserveAspectRatio="none" aria-hidden>
        <path d="M-50 120 C 150 40, 260 260, 420 150 S 640 20, 760 110" stroke={YELLOW} strokeWidth="46" fill="none" strokeLinecap="round" />
        <path d="M1250 560 C 1080 640, 980 420, 840 520 S 600 690, 470 600" stroke={YELLOW} strokeWidth="46" fill="none" strokeLinecap="round" />
        <path d="M980 -40 C 1040 80, 1160 60, 1240 160" stroke={YELLOW} strokeWidth="34" fill="none" strokeLinecap="round" />
        <path d="M-40 520 C 60 470, 120 620, 230 700" stroke={YELLOW} strokeWidth="34" fill="none" strokeLinecap="round" />
      </svg>
      <Popsicle x="6%" y="10%" r={-20} color="#fff" d={0} />
      <Popsicle x="84%" y="62%" r={18} color="#F7A9C4" d={1.2} s={1.1} />
      <Popsicle x="72%" y="8%" r={30} color="#FFB347" d={2.1} s={0.9} />
      <Popsicle x="16%" y="78%" r={-12} color="#8B5A3C" d={0.6} s={0.95} />
      <Cone x="88%" y="18%" r={14} scoops={['#FFE7A0', '#F48FB1', '#fff']} d={0.9} />
      <Cone x="4%" y="28%" r={-14} scoops={['#7B4A2E', '#FFF3D6']} d={1.7} s={1.1} />
      <Cone x="58%" y="76%" r={8} scoops={['#B5E3A1']} d={2.6} s={0.85} />
      <div className="relative flex h-full flex-col items-center justify-center px-6 text-center">
        <img src="/logo-eskimo.png" alt="" className="mb-6 h-24 w-24 rounded-3xl shadow-xl ring-4 ring-white sm:h-28 sm:w-28" />
        <div className="text-4xl font-extrabold tracking-wide text-white drop-shadow-[0_3px_0_rgba(0,0,0,.25)] sm:text-6xl">Seja Bem-Vindo!</div>
        <div className="idle-pop mt-5 font-black uppercase italic leading-none" style={{
          fontSize: 'clamp(2.6rem, 8vw, 6.5rem)', color: '#fff',
          textShadow: `3px 3px 0 ${YELLOW}, 6px 6px 0 ${YELLOW}, 9px 9px 0 #E8A000, 0 0 0 #000`,
          WebkitTextStroke: '2px #B30F17',
        }}>
          É verão <span style={{ color: YELLOW, WebkitTextStroke: '2px #B30F17', textShadow: '3px 3px 0 #fff, 6px 6px 0 #fff, 9px 9px 0 #E8A000' }}>o ano todo</span>
        </div>
        <div className="mt-10 rounded-full bg-white/15 px-6 py-2.5 text-lg font-semibold text-white backdrop-blur-sm">Toque na tela ou passe o produto para começar</div>
        <div className="absolute bottom-5 left-0 right-0 text-sm font-medium text-white/80">{terminalName} · {now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</div>
      </div>
    </div>
  );
}

function TerminalSetup({ onDone, count }: { onDone: () => void; count: number }) {
  const qc = useQueryClient();
  const locations = useLedgerLocations();
  const [advanced, setAdvanced] = useState(false);
  const [locationIds, setLocationIds] = useState<string[]>([]);
  const m = useMutation({
    mutationFn: () => api.post('/pos/terminals', { locationIds: advanced && locationIds.length ? locationIds : null }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['pos'] }); onDone(); },
  });
  const toggle = (id: string) => setLocationIds((x) => (x.includes(id) ? x.filter((i) => i !== id) : [...x, id]));
  return (
    <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <Alert kind="info">Código e nome são gerados automaticamente (próximo: <strong>Caixa {count + 1}</strong>). As vendas baixam do <strong>estoque geral</strong>. O dinheiro da gaveta (fundo de troco) é informado por quem abrir o caixa, a cada turno.</Alert>
      <button type="button" className="text-xs text-slate-500 underline" onClick={() => setAdvanced(!advanced)}>{advanced ? 'Usar o estoque geral' : 'Opção avançada: baixar de outro local (freezer/carrinho)'}</button>
      {advanced && (
        <Field label="De onde sai o estoque das vendas (em ordem)" hint="Clique na ordem de prioridade. Sem seleção = estoque geral.">
          <div className="flex max-h-48 flex-wrap gap-1.5 overflow-auto rounded-lg border border-slate-200 p-2">
            {locations.data?.map((l) => {
              const pos = locationIds.indexOf(l.id);
              return (
                <button type="button" key={l.id} onClick={() => toggle(l.id)} className={clsx('rounded-md border px-2 py-1 text-xs', pos >= 0 ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600')}>
                  {pos >= 0 && <strong>{pos + 1}º </strong>}{l.kind === 'central' ? 'Estoque geral' : l.code}
                </button>
              );
            })}
          </div>
        </Field>
      )}
      <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
        <button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button>
        <button className="btn-primary" disabled={m.isPending}>Cadastrar caixa</button>
      </div>
    </form>
  );
}

/** Confirmação com motivo obrigatório (vai para a auditoria). */
function ReasonAction({ title, text, confirm, run, onDone, onClose }: { title: string; text: string; confirm: string; run: (reason: string) => Promise<unknown>; onDone: () => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => run(reason.trim()), onSuccess: () => { onDone(); onClose(); } });
  return (
    <Modal open title={title} onClose={onClose}>
      <form className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
        <p className="text-sm text-slate-600">{text}</p>
        {m.error && <Alert>{errorMessage(m.error)}</Alert>}
        <Field label="Motivo *" hint="Fica registrado na auditoria."><input autoFocus className="input" required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Voltar</button><button className="btn-primary bg-red-600 hover:bg-red-700" disabled={m.isPending}>{confirm}</button></div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ escolha do caixa
function TerminalPicker({ onPick }: { onPick: (id: string) => void }) {
  const { can, user } = useAuth();
  const owner = useIsOwner();
  const qc = useQueryClient();
  const [removing, setRemoving] = useState<Terminal | null>(null);
  const list = useQuery({ queryKey: ['pos', 'terminals'], queryFn: () => api.get<Terminal[]>('/pos/terminals') });
  const [setup, setSetup] = useState(false);
  // operador (funcionário/estoquista) cadastra um caixa novo com o padrão e já entra nele para abrir
  const quick = useMutation({
    mutationFn: () => api.post<{ id: string; name: string }>('/pos/terminals', {}),
    onSuccess: (t) => { void qc.invalidateQueries({ queryKey: ['pos'] }); onPick(t.id); },
  });
  return (
    <div className="mx-auto max-w-2xl p-6">
      <div className="mb-6 flex items-center justify-between"><Logo /><Link to="/" className="btn-ghost"><ArrowLeft className="h-4 w-4" /> Voltar ao sistema</Link></div>
      <h1 className="mb-1 text-2xl font-bold text-ink-900">Frente de caixa</h1>
      <p className="mb-5 text-sm text-slate-500">Operador: <strong className="text-ink-900">{user?.name}</strong> · escolha qual caixa é este computador (fica salvo neste navegador).</p>
      {list.isLoading && <Spinner />}
      <div className="grid gap-3 sm:grid-cols-2">
        {list.data?.filter((t) => t.is_active).map((t) => (
          <div key={t.id} className="card relative p-4 transition hover:border-brand-300 hover:shadow-md">
            <button onClick={() => onPick(t.id)} className="block w-full text-left">
              <div className="flex items-center gap-2 text-lg font-bold text-ink-900"><ScanBarcode className="h-5 w-5 text-brand-600" /> {t.name}</div>
              <div className="text-xs text-slate-500">{t.code} · estoque: {t.location_codes?.join(' → ') ?? '—'}</div>
              <div className={clsx('mt-2 text-sm font-medium', t.open_session ? 'text-emerald-700' : 'text-slate-500')}>{t.open_session ? `Aberto por ${t.open_session.opened_by}` : 'Fechado'}</div>
            </button>
            {owner && <button className="absolute right-3 top-3 rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Excluir caixa" aria-label={`Excluir ${t.name}`} onClick={() => setRemoving(t)}><Trash2 className="h-4 w-4" /></button>}
          </div>
        ))}
      </div>
      {list.data && !list.data.length && <Alert kind="info">Nenhum caixa cadastrado ainda. Cadastre o caixa deste computador abaixo.</Alert>}
      {quick.error && <div className="mt-4"><Alert>{errorMessage(quick.error)}</Alert></div>}
      {can('pos.manage')
        ? <button className="btn-secondary mt-5" onClick={() => setSetup(true)}><Settings2 className="h-4 w-4" /> Cadastrar caixa</button>
        : can('pos.operate') && (
          <div className="mt-5">
            <button className="btn-secondary" disabled={quick.isPending} onClick={() => { if (window.confirm('Cadastrar um novo caixa para este computador? O código e o nome são criados automaticamente.')) quick.mutate(); }}>
              <Plus className="h-4 w-4" /> Cadastrar novo caixa
            </button>
            <p className="mt-1 text-xs text-slate-500">Use só se este computador ainda não tiver caixa na lista acima.</p>
          </div>
        )}
      {removing && (
        <ReasonAction title={`Excluir ${removing.name}`} confirm="Excluir caixa" onClose={() => setRemoving(null)}
          text={removing.open_session
            ? `Este caixa está aberto por ${removing.open_session.opened_by}. Feche ou cancele a abertura antes de excluir.`
            : 'O caixa sai da lista e não pode mais ser usado. Vendas e fechamentos antigos continuam nos relatórios; se ainda houver dinheiro registrado na gaveta, ele volta para a conta da loja.'}
          run={(reason) => api.post(`/pos/terminals/${removing.id}/delete`, { reason })}
          onDone={() => void qc.invalidateQueries({ queryKey: ['pos'] })} />
      )}
      <Modal open={setup} size="lg" title="Cadastrar caixa" onClose={() => setSetup(false)}>{setup && <TerminalSetup count={list.data?.length ?? 0} onDone={() => setSetup(false)} />}</Modal>
    </div>
  );
}

// ------------------------------------------------------------------ pagamento
function PaymentDialog({ total, onConfirm, onCancel, busy, error }: { total: number; onConfirm: (p: Payment[]) => void; onCancel: () => void; busy: boolean; error: string | null }) {
  const [payments, setPayments] = useState<Payment[]>([]);
  const [method, setMethod] = useState('dinheiro');
  const paid = payments.reduce((s, p) => s + cents(p.amount), 0);
  const remaining = Math.max(total - paid, 0);
  const [amount, setAmount] = useState(() => (total / 100).toFixed(2).replace('.', ','));
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { setAmount((remaining / 100).toFixed(2).replace('.', ',')); ref.current?.select(); }, [remaining, method]);
  const nonCash = payments.filter((p) => p.methodCode !== 'dinheiro').reduce((s, p) => s + cents(p.amount), 0);
  const change = Math.max(paid - total, 0);
  const addValue = (v: number) => {
    if (v <= 0) return;
    if (method !== 'dinheiro' && nonCash + v > total) return;
    setPayments((ps) => [...ps, { methodCode: method, amount: (v / 100).toFixed(2) }]);
  };
  const add = () => addValue(cents(toDecimal(amount) || '0'));
  // dinheiro: troco previsto enquanto o operador digita o valor que o cliente entregou
  const typed = cents(toDecimal(amount) || '0');
  const previewChange = method === 'dinheiro' ? Math.max(paid + typed - total, 0) : 0;
  // notas que cobrem o que falta (para o clique rápido)
  const bills = [200, 500, 1000, 2000, 5000, 10000, 20000].filter((b) => b > remaining).slice(0, 4);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const m = METHODS.find((x) => x.key === e.key);
      if (m) { e.preventDefault(); setMethod(m.code); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const done = paid >= total && (payments.length > 0 || total === 0);
  // dividir em 2 formas: forma 1 com o valor digitado; a forma 2 fica com o restante
  const [split, setSplit] = useState<null | { m1: string; v1: string; m2: string; received: string }>(null);
  const splitV1 = split ? cents(toDecimal(split.v1) || '0') : 0;
  const splitV2 = Math.max(remaining - splitV1, 0);
  const splitReceived = split?.m2 === 'dinheiro' && split.received ? cents(toDecimal(split.received) || '0') : splitV2;
  const splitError = !split ? null
    : splitV1 <= 0 || splitV1 >= remaining ? `O valor da 1ª forma deve ser maior que zero e menor que ${brl(remaining)}.`
    : split.m1 === split.m2 ? 'Escolha duas formas diferentes.'
    : split.m1 === 'dinheiro' && split.m2 === 'dinheiro' ? 'Escolha duas formas diferentes.'
    : splitReceived < splitV2 ? `O valor recebido em dinheiro não cobre ${brl(splitV2)}.` : null;
  const confirmSplit = () => {
    if (!split || splitError) return;
    setPayments((ps) => [...ps, { methodCode: split.m1, amount: (splitV1 / 100).toFixed(2) }, { methodCode: split.m2, amount: (splitReceived / 100).toFixed(2) }]);
    setSplit(null);
  };
  const methodPicker = (value: string, onPick: (code: string) => void, label: string) => (
    <div className="grid grid-cols-4 gap-1" role="group" aria-label={label}>
      {METHODS.map((m) => (
        <button key={m.code} type="button" onClick={() => onPick(m.code)} className={clsx('flex flex-col items-center gap-0.5 rounded-md border-2 p-2 text-xs font-semibold', value === m.code ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600')}>
          <m.icon className="h-4 w-4" />{m.label}
        </button>
      ))}
    </div>
  );
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-slate-500">Total</div><div className="text-2xl font-bold">{brl(total)}</div></div>
        <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-slate-500">Falta</div><div className={clsx('text-2xl font-bold', remaining > 0 ? 'text-brand-700' : 'text-emerald-700')}>{brl(remaining)}</div></div>
        <div className={clsx('rounded-lg p-3', change > 0 ? 'bg-emerald-600 text-white' : 'bg-slate-50')}><div className={clsx('text-xs', change > 0 ? 'text-emerald-50' : 'text-slate-500')}>Troco</div><div className={clsx('text-2xl font-bold', change > 0 ? '' : 'text-emerald-700')}>{brl(change)}</div></div>
      </div>
      {total === 0 && <Alert kind="success">O crédito da troca cobre toda a nova venda: não há nada a receber. Confira e finalize.</Alert>}
      {!done && !split && payments.length === 0 && (
        <button type="button" className="btn-secondary w-full border-dashed" onClick={() => setSplit({ m1: method === 'dinheiro' ? 'pix' : method, v1: '', m2: 'dinheiro', received: '' })}>
          <Split className="h-4 w-4" /> Cliente vai pagar em 2 formas (dividir o pagamento)
        </button>
      )}
      {!done && split && (
        <form className="space-y-3 rounded-lg border-2 border-brand-200 bg-brand-50/40 p-3" onSubmit={(e) => { e.preventDefault(); confirmSplit(); }}>
          <div className="flex items-center justify-between"><div className="font-semibold text-ink-900">Pagamento em 2 formas — total {brl(remaining)}</div><button type="button" className="text-xs text-slate-500 underline" onClick={() => setSplit(null)}>Voltar para 1 forma</button></div>
          <div className="space-y-1">
            <div className="text-sm font-medium">1ª forma</div>
            {methodPicker(split.m1, (c) => setSplit({ ...split, m1: c, m2: split.m2 === c ? (c === 'dinheiro' ? 'pix' : 'dinheiro') : split.m2 }), '1ª forma de pagamento')}
            <input autoFocus className="input text-right text-xl font-bold" inputMode="decimal" placeholder="Valor da 1ª forma" aria-label="Valor da 1ª forma" value={split.v1} onChange={(e) => setSplit({ ...split, v1: e.target.value })} />
          </div>
          <div className="space-y-1">
            <div className="text-sm font-medium">2ª forma — restante: <b className="text-brand-700">{brl(splitV2)}</b></div>
            {methodPicker(split.m2, (c) => setSplit({ ...split, m2: c, m1: split.m1 === c ? (c === 'dinheiro' ? 'pix' : 'dinheiro') : split.m1 }), '2ª forma de pagamento')}
            {split.m2 === 'dinheiro' && (
              <input className="input text-right" inputMode="decimal" placeholder={`Valor recebido em dinheiro (opcional, para troco)`} aria-label="Valor recebido em dinheiro" value={split.received} onChange={(e) => setSplit({ ...split, received: e.target.value })} />
            )}
            {split.m2 === 'dinheiro' && splitReceived > splitV2 && <div className="rounded-lg bg-emerald-600 px-4 py-1.5 text-center font-bold text-white">Troco a devolver: {brl(splitReceived - splitV2)}</div>}
          </div>
          {split.v1 && splitError && <p className="text-sm text-red-700">{splitError}</p>}
          <p className="text-xs text-slate-500">Cartão e Pix: passe cada valor na maquininha separadamente e confirme o valor aprovado.</p>
          <button className="btn-primary w-full" disabled={!!splitError}>Confirmar as 2 formas</button>
        </form>
      )}
      {!done && !split && (
        <>
          <div className="grid grid-cols-4 gap-2">
            {METHODS.map((m) => (
              <button key={m.code} type="button" onClick={() => setMethod(m.code)} className={clsx('flex flex-col items-center gap-1 rounded-lg border-2 p-3 text-sm font-semibold', method === m.code ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600')}>
                <m.icon className="h-5 w-5" />{m.label}<span className="text-[10px] font-normal text-slate-400">{m.key}</span>
              </button>
            ))}
          </div>
          {method === 'dinheiro' && (
            <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3">
              <div className="text-sm font-medium text-emerald-900">Valor recebido do cliente <span className="font-normal text-emerald-700">(opcional — informe se o cliente deu a mais)</span></div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-secondary py-1.5" onClick={() => addValue(remaining)}>Valor exato {brl(remaining)}</button>
                {bills.map((b) => <button key={b} type="button" className="btn-secondary py-1.5" onClick={() => addValue(b)}>{brl(b)}</button>)}
              </div>
            </div>
          )}
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); add(); }}>
            <input ref={ref} autoFocus className="input text-right text-2xl font-bold" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={method === 'dinheiro' ? 'Valor recebido em dinheiro' : 'Valor'} />
            <button className="btn-primary px-6">Adicionar (Enter)</button>
          </form>
          {method === 'dinheiro' && previewChange > 0 && (
            <div className="rounded-lg bg-emerald-600 px-4 py-2 text-center text-lg font-bold text-white">Troco a devolver: {brl(previewChange)}</div>
          )}
          {method !== 'dinheiro' && <p className="text-xs text-slate-500">Cartão e Pix: passe na maquininha e confirme o valor aprovado. Não pode passar do que falta.</p>}
        </>
      )}
      {payments.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
          {payments.map((p, i) => (
            <li key={i} className="flex items-center justify-between px-3 py-2 text-sm">
              <span>{METHODS.find((m) => m.code === p.methodCode)?.label}{p.methodCode === 'dinheiro' && <span className="text-xs text-slate-500"> (recebido)</span>}</span>
              <span className="flex items-center gap-2 font-semibold">{formatMoney(p.amount)}<button className="text-slate-400 hover:text-red-600" onClick={() => setPayments((ps) => ps.filter((_, k) => k !== i))} aria-label="Remover"><X className="h-4 w-4" /></button></span>
            </li>
          ))}
        </ul>
      )}
      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
        <button className="btn-secondary" onClick={onCancel}>Voltar (Esc)</button>
        <button className="btn-primary px-8 text-base" disabled={!done || busy} onClick={() => onConfirm(payments)} autoFocus={done}>{busy ? 'Finalizando…' : 'Finalizar venda'}</button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ caixa
function Register({ terminalId, onChangeTerminal, onPick }: { terminalId: string; onChangeTerminal: () => void; onPick: (id: string) => void }) {
  const qc = useQueryClient();
  const { user, can } = useAuth();
  const owner = useIsOwner();
  const [, setOwnerTick] = useState(0);
  const state = useQuery({ queryKey: ['pos', 'state', terminalId], queryFn: () => api.get<State>(`/pos/terminals/${terminalId}/state`), refetchInterval: 30_000 });
  const [cart, setCart] = useState<CartLine[]>([]);
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState<{ kind: 'error' | 'warning'; text: string } | null>(null);
  const [discount, setDiscount] = useState<{ value: string; reason: string } | null>(null);
  const [ownerDisc, setOwnerDisc] = useState<OwnerDiscount | null>(null);
  const [dialog, setDialog] = useState<null | 'pay' | 'cpf' | 'search' | 'discount' | 'ownerDiscount' | 'close' | 'sales' | 'receipt' | 'customer' | 'price' | 'cancelOpening' | 'ifood' | 'ifoodCart' | 'newOrder' | 'orders' | 'exchange' | 'rental' | 'rentSale' | 'rentSaleDone'>(null);
  const [rental, setRental] = useState<RentalDraft | null>(null);
  // aluguel de carrinho pelo caixa = venda a cliente com NF-e (produtos + carrinho na mesma nota), igual a Vendas a clientes
  const [rentPrefill, setRentPrefill] = useState<WholesalePrefill | null>(null);
  const [rentSaleId, setRentSaleId] = useState<string | null>(null);
  const [rentalBack, setRentalBack] = useState(false); // ajustar o aluguel a partir da tela de pagamento: volta para ela
  const [exch, setExch] = useState<Exchange | null>(null);
  const [exchSaleId, setExchSaleId] = useState<string | null>(null);
  // pedido aprovado carregado no caixa: itens e preços travados (do pedido)
  const [order, setOrder] = useState<{ id: string; number: string; deferred?: boolean } | null>(null);
  const [customer, setCustomer] = useState<{ name: string; document: string } | null>(null);
  // vindo de Carrinhos › Alugar › "Lançar no caixa": já entra com o aluguel, o frete e o cliente
  const routerLoc = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const h = (routerLoc.state as { posRental?: PosRentalHandoff } | null)?.posRental;
    if (h) {
      // vindo de Carrinhos › Lançar no caixa: abre a venda com NF-e já com o carrinho, as datas, o valor e o frete
      setRentPrefill({ delivered: h.rental.delivered, freight: h.rental.delivered ? h.rental.freight : '', clientDocument: h.customer.document || null,
        rental: { cartId: h.rental.cartId, startedOn: h.rental.startedOn, expectedReturn: h.rental.expectedReturn, amount: h.rental.amount } });
      setDialog('rentSale');
      navigate('/caixa', { replace: true, state: null });
    }
  }, [routerLoc.state, navigate]);
  // resultado do fechamento: fica na tela mesmo depois que a atualização automática perceber o caixa fechado
  const [closed, setClosed] = useState<{ result: CloseResult; other?: boolean } | null>(null);
  const [autoPrint, setAutoPrint] = useState(readAutoPrint);
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [saleKey, setSaleKey] = useState(() => crypto.randomUUID());
  const inputRef = useRef<HTMLInputElement>(null);
  // devolve o cursor ao leitor de código só quando NÃO há janela aberta (conferido na hora de focar: um clique que abre
  // uma janela não pode deixar o leitor "roubar" o cursor dos campos dela)
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const focus = useCallback(() => {
    setTimeout(() => {
      if (dialogRef.current || document.querySelector('[role=dialog]')) return;
      // digitando a quantidade de um item: não tira o cursor do campo
      if ((document.activeElement as HTMLElement | null)?.dataset?.qty) return;
      // sem rolar a tela: com muitos itens, devolver o cursor ao leitor não pode levar a lista para o topo
      inputRef.current?.focus({ preventScroll: true });
    }, 0);
  }, []);
  useEffect(focus, [focus, cart, dialog]);
  // tela de descanso: caixa vazio, sem janela aberta e sem mexer por IDLE_MS. Qualquer toque, tecla ou bipe acorda.
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (idle || cart.length || dialog) return;
    let t = setTimeout(() => setIdle(true), IDLE_MS);
    const reset = () => { clearTimeout(t); t = setTimeout(() => setIdle(true), IDLE_MS); };
    const evs = ['keydown', 'mousedown', 'mousemove', 'touchstart', 'wheel'] as const;
    evs.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    return () => { clearTimeout(t); evs.forEach((e) => window.removeEventListener(e, reset)); };
  }, [idle, cart.length, dialog]);
  const wake = useCallback(() => {
    // foco no campo do código já no 1º toque de tecla: o navegador digita esse caractere (e os seguintes do leitor) nele
    inputRef.current?.focus({ preventScroll: true });
    setIdle(false);
  }, []);
  // item novo bipado: rola só a lista de itens até ele (a tela não se mexe)
  const listRef = useRef<HTMLDivElement>(null);
  const lastLen = useRef(0);
  useEffect(() => {
    const el = listRef.current;
    if (el && cart.length > lastLen.current) el.scrollTo({ top: el.scrollHeight });
    lastLen.current = cart.length;
  }, [cart.length]);

  const gross = cart.reduce((s, l) => s + Math.round(l.qty * cents(l.product.sale_price ?? 0)), 0);
  // desconto sócios: cada item ao preço de custo (custo maior que o preço: fica o preço)
  const unitPrice = (l: CartLine) => {
    const price = cents(l.product.sale_price ?? 0);
    const c = ownerDisc?.costs[l.product.id];
    return ownerDisc && c != null ? Math.min(cents(c), price) : price;
  };
  const missingCost = ownerDisc ? cart.filter((l) => ownerDisc.costs[l.product.id] === null) : [];
  const ownerDiscCents = ownerDisc ? cart.reduce((s, l) => s + Math.round(l.qty * cents(l.product.sale_price ?? 0)) - Math.round(l.qty * unitPrice(l)), 0) : 0;
  const disc = ownerDisc ? ownerDiscCents : discount ? cents(toDecimal(discount.value) || '0') : 0;
  const total = Math.max(gross - disc, 0);
  const credit = exch?.credit ?? 0;
  const due = Math.max(total - credit, 0);
  const itemsCount = cart.reduce((s, l) => s + l.qty, 0);

  const addProduct = (p: Product, qty: number) => {
    if (order) return setMsg({ kind: 'error', text: `Pedido nº ${order.number} carregado: os itens são os do pedido aprovado. Para mudar, cancele o pedido e faça outro (ou limpe a venda).` });
    if (!p.is_active) return setMsg({ kind: 'error', text: `"${p.name}" está inativo.` });
    if (!p.sale_price || Number(p.sale_price) <= 0) return setMsg({ kind: 'error', text: `"${p.name}" está sem preço de venda. Cadastre o preço em Produtos.` });
    setMsg(Number(p.stock) < qty ? { kind: 'warning', text: `Atenção: o sistema mostra ${formatQty(p.stock)} de "${p.name}" em estoque. A venda passa normalmente e o estoque fica negativo até a entrada da nota.` } : null);
    if (ownerDisc && !(p.id in ownerDisc.costs)) {
      void api.post<Record<string, string | null>>(`/pos/terminals/${terminalId}/owner-discount/${ownerDisc.authorizationId}/costs`, { productIds: [p.id] })
        .then((c) => setOwnerDisc((o) => (o ? { ...o, costs: { ...o.costs, ...c } } : o)))
        .catch((err) => { setOwnerDisc(null); setMsg({ kind: 'warning', text: `${errorMessage(err)} O desconto sócios foi retirado.` }); });
    }
    setCart((c) => {
      const i = c.findIndex((l) => l.product.id === p.id);
      if (i >= 0) return c.map((l, k) => (k === i ? { ...l, qty: l.qty + qty } : l));
      return [...c, { product: p, qty }];
    });
  };
  const scan = async (e: FormEvent) => {
    e.preventDefault();
    let raw = code.trim();
    if (!raw) return;
    let qty = 1;
    const m = raw.match(/^(\d{1,3})\s*[*xX]\s*(.+)$/); // "3*7891234567890" = 3 unidades
    if (m) { qty = Number(m[1]); raw = m[2]!.trim(); }
    setCode('');
    try {
      addProduct(await api.get<Product>(`/pos/products/lookup?code=${encodeURIComponent(raw)}`), qty);
    } catch (err) {
      setMsg({ kind: 'error', text: errorMessage(err) });
    }
  };

  const sale = useMutation({
    mutationFn: (payments: Payment[]) => api.post<ReceiptData & { duplicate: boolean }>('/pos/sales', {
      terminalId, idempotencyKey: saleKey, items: cart.map((l) => ({ productId: l.product.id, quantity: String(l.qty) })),
      discount: !ownerDisc && disc ? (disc / 100).toFixed(2) : null, discountReason: ownerDisc ? null : discount?.reason || null, payments,
      ownerAuthorizationId: ownerDisc?.authorizationId ?? null,
      customerName: customer?.name.trim() || null, customerDocument: customer?.document.replace(/\D/g, '') || null,
      orderId: order?.id ?? null, fiscalDeferred: order?.deferred ? true : null,
      cartRental: rental ? { cartId: rental.cartId, startedOn: rental.startedOn, expectedReturn: rental.expectedReturn || null, amount: toDecimal(rental.amount),
        delivered: rental.delivered, freight: rental.delivered && cents(toDecimal(rental.freight) || '0') > 0 ? toDecimal(rental.freight) : null,
        renterPhone: rental.phone.trim() || null, renterAddress: rental.address.trim() || null, renterRg: rental.rg?.trim() || null, clientDetails: rental.details ?? null,
        remaining: rental.remaining?.length ? rental.remaining.map((x) => ({ dueDate: x.dueDate, amount: toDecimal(x.amount), methodCode: x.methodCode })) : null } : null,
      exchange: exch ? { originalSaleId: exch.saleId, returns: exch.returns.map((r) => ({ productId: r.productId, quantity: r.quantity })), reason: exch.reason } : null,
    }),
    onSuccess: (r) => {
      if (order?.deferred) {
        // pedido pago: comprovante do pedido para o cliente; a nota sai na entrega (Pedidos › Emitir nota)
        const num = order.number;
        void api.get<PosOrder>(`/pos/orders/${order.id}`).then(printOrder).catch(() => null);
        if (r.cartRental) setTimeout(() => printPosRentalTerm(r), 1500);
        setRental(null);
        setMsg({ kind: 'warning', text: `Pedido nº ${num} PAGO: pagamento recebido. Nota fiscal pendente — emita na entrega da mercadoria em Pedidos › Emitir nota.` });
        setOrder(null); setCart([]); setDiscount(null); setOwnerDisc(null); setCustomer(null); setSaleKey(crypto.randomUUID()); setDialog(null);
        void qc.invalidateQueries({ queryKey: ['pos'] });
        return;
      }
      setOrder(null); setExch(null); setRental(null);
      setReceipt(r); setDialog('receipt'); setCart([]); setDiscount(null); setOwnerDisc(null); setCustomer(null); setMsg(null); setSaleKey(crypto.randomUUID());
      // cliente identificado (CPF/CNPJ na nota): a nota fiscal (NFC-e) sai impressa na hora, mesmo sem a impressão automática ligada
      if (autoPrint || r.customer_document) printReceipt(r);
      // aluguel de carrinho: o termo de locação sai na hora para a assinatura do locatário
      if (r.cartRental) setTimeout(() => printPosRentalTerm(r), autoPrint || r.customer_document ? 1200 : 0);
      void qc.invalidateQueries({ queryKey: ['pos'] });
    },
  });

  // finalizar: antes do pagamento (e da NFC-e), pergunta se o cliente quer CPF na nota
  const tasting = useMutation({
    mutationFn: () => api.post<{ total_cost: string }>(`/pos/terminals/${terminalId}/owner-discount/${ownerDisc!.authorizationId}/tasting`, {
      items: cart.map((l) => ({ productId: l.product.id, quantity: String(l.qty) })),
    }),
    onSuccess: (r) => {
      setMsg({ kind: 'warning', text: `Degustação registrada: ${formatMoney(r.total_cost)} a preço de custo, autorizada por ${ownerDisc?.ownerName}. Sem pagamento e sem nota.` });
      setCart([]); setOwnerDisc(null); setDiscount(null); setCustomer(null);
      void qc.invalidateQueries({ queryKey: ['pos'] });
    },
    onError: (err) => setMsg({ kind: 'error', text: errorMessage(err) }),
  });
  const chargeOrder = (o: PosOrder, deferred = false) => {
    setOwnerDisc(null); setDiscount(null);
    setCart(o.items.map((i) => ({ product: { id: i.product_id, internal_code: i.internal_code, barcode: null, name: i.name, unit_code: i.unit_code, sale_price: i.unit_price, is_active: true, stock: i.quantity }, qty: Number(i.quantity) })));
    setCustomer(o.customer_name || o.customer_document ? { name: o.customer_name ?? '', document: o.customer_document ?? '' } : null);
    setOrder({ id: o.id, number: o.number, deferred }); setSaleKey(crypto.randomUUID());
    setMsg({ kind: 'warning', text: deferred ? `Pedido nº ${o.number}: receba o pagamento agora. A nota fiscal fica pendente para a entrega.` : `Pedido nº ${o.number} carregado (mercadoria já separada). Confira e finalize: pagamento e nota fiscal saem agora.` });
    if (deferred) { sale.reset(); setDialog('pay'); } else setDialog(null);
  };
  const startCheckout = () => {
    if (!cart.length || missingCost.length > 0) return;
    if (exch && credit > total) { setMsg({ kind: 'error', text: `O crédito da troca (${brl(credit)}) é maior que a nova venda (${brl(total)}). Inclua mais produtos ou diminua a devolução. Para devolver dinheiro, o Proprietário cancela a venda original.` }); return; }
    if (ownerDisc?.mode === 'degustacao') { if (!tasting.isPending && confirm(`Registrar a retirada para DEGUSTAÇÃO destes itens (a preço de custo, sem pagamento)?`)) tasting.mutate(); return; }
    sale.reset();
    setDialog(customer?.document ? 'pay' : 'cpf');
  };

  // atalhos
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { if (dialog === 'close') return; if (dialog && dialog !== 'receipt') { e.preventDefault(); setDialog(null); } else if (dialog === 'receipt') { setDialog(null); } return; }
      if (dialog) return;
      if (e.key === 'F2') { e.preventDefault(); setDialog('search'); }
      if (e.key === 'F3') { e.preventDefault(); setDialog('price'); }
      if (e.key === 'F10') { e.preventDefault(); setDialog('customer'); }
      if (e.key === 'F4' && cart.length) { e.preventDefault(); startCheckout(); }
      if (e.key === 'F9' && cart.length && !ownerDisc) { e.preventDefault(); setDialog('discount'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog, cart.length, sale, ownerDisc, customer, missingCost.length]);

  if (state.isLoading) return <div className="flex h-screen items-center justify-center"><Spinner className="h-8 w-8" /></div>;
  if (state.error) return <div className="p-6"><Alert>{errorMessage(state.error)}</Alert><button className="btn-secondary mt-3" onClick={onChangeTerminal}>Trocar de caixa</button></div>;
  const st = state.data!;

  if (closed) return <ClosedScreen result={closed.result} terminalName={st.terminal.name} other={closed.other} onOk={() => { setClosed(null); setDialog(null); void state.refetch(); }} />;
  if (!st.session) return <OpenRegister state={st} onChangeTerminal={onChangeTerminal} onPick={onPick} />;
  const ownerHere = !!user && st.session.opened_by !== user.id && owner && sessionStorage.getItem(`esg:owner-sells:${st.session.id}`) === '1';
  if (user && st.session.opened_by !== user.id && !ownerHere) {
    return <BusyRegister state={st} onChangeTerminal={onChangeTerminal} onPick={onPick} onClosed={(r) => setClosed({ result: r, other: true })}
      onOwnerSell={() => { sessionStorage.setItem(`esg:owner-sells:${st.session!.id}`, '1'); setOwnerTick((n) => n + 1); }} />;
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-100 lg:h-screen">
      {idle && <IdleScreen terminalName={st.terminal.name} onWake={wake} />}
      <header className="flex items-center gap-3 bg-brand-600 px-4 py-2 text-white">
        <Logo compact dark />
        <div className="font-semibold">{st.terminal.name}</div>
        <div className="flex items-center gap-1 rounded-md bg-white/15 px-2 py-0.5 text-sm"><UserRound className="h-4 w-4" /> Operador: <strong>{user?.name}</strong></div>
        {ownerHere && (
          <div className="flex items-center gap-2 rounded-md bg-amber-300 px-2 py-0.5 text-sm font-semibold text-amber-950" title="Venda lançada pelo proprietário no caixa aberto por outro operador">
            No caixa de {st.session.opened_by_name ?? 'outro operador'} (proprietário)
            <button type="button" className="rounded bg-amber-950/10 px-1.5 text-xs underline" onClick={() => { sessionStorage.removeItem(`esg:owner-sells:${st.session!.id}`); setOwnerTick((n) => n + 1); }}>sair</button>
          </div>
        )}
        <div className="text-xs text-red-100">Sessão nº {st.session.number} · aberta {formatDateTime(st.session.opened_at)}</div>
        <div className="ml-auto flex items-center gap-1 text-sm">
          <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => setDialog('price')}><Tag className="mr-1 inline h-4 w-4" /> Consultar preço (F3)</button>
          {can('ifood.operate') && <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => setDialog('ifood')}><Bike className="mr-1 inline h-4 w-4" /> Pedido iFood</button>}
          <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => setDialog('orders')}><ClipboardList className="mr-1 inline h-4 w-4" /> Pedidos</button>
          <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => setDialog('sales')}><Receipt className="mr-1 inline h-4 w-4" /> Vendas</button>
          <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => { setExchSaleId(null); setDialog('exchange'); }}><Repeat className="mr-1 inline h-4 w-4" /> Troca de produto</button>
          {owner && !st.summary?.sales && !st.summary?.cancelled && <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => setDialog('cancelOpening')}><X className="mr-1 inline h-4 w-4" /> Cancelar abertura</button>}
          <button className="rounded-md px-3 py-1.5 hover:bg-white/10" onClick={() => setDialog('close')}><LogOut className="mr-1 inline h-4 w-4" /> Fechar caixa</button>
          <Link to="/" className="rounded-md px-3 py-1.5 hover:bg-white/10"><ArrowLeft className="mr-1 inline h-4 w-4" /> Sistema</Link>
        </div>
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 p-3 lg:grid-cols-[1fr_380px]">
        {/* tela estreita (uma coluna): a lista de itens tem altura própria e o painel do total fica abaixo, sem sobrepor */}
        <section className="flex h-[60vh] min-h-[320px] flex-col rounded-xl bg-white shadow-sm lg:h-auto lg:min-h-0">
          <form onSubmit={scan} className="flex gap-2 border-b border-slate-200 p-3">
            <div className="relative flex-1">
              <ScanBarcode className="absolute left-3 top-1/2 h-6 w-6 -translate-y-1/2 text-brand-600" />
              <input ref={inputRef} autoFocus className="input h-14 pl-12 text-xl" placeholder="Passe o leitor ou digite o código (ex.: 3*código para 3 unidades)" value={code} onChange={(e) => setCode(e.target.value)} onBlur={focus} />
            </div>
            <button type="button" className="btn-secondary h-14" onClick={() => setDialog('search')}><Search className="h-5 w-5" /> Buscar (F2)</button>
          </form>
          {msg && <div className="px-3 pt-3"><Alert kind={msg.kind}>{msg.text}</Alert></div>}
          <div ref={listRef} className="min-h-0 flex-1 overflow-auto">
            <table className="min-w-full text-sm">
              <thead className="sticky top-0 bg-slate-50 text-xs uppercase text-slate-500"><tr>
                <th className="px-3 py-2 text-left">#</th><th className="px-3 py-2 text-left">Produto</th><th className="px-3 py-2 text-center">Qtd.</th>
                <th className="px-3 py-2 text-right">Unitário</th><th className="px-3 py-2 text-right">Total</th><th />
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {cart.map((l, i) => (
                  <tr key={l.product.id} className={clsx(i === cart.length - 1 && 'bg-accent-50')}>
                    <td className="px-3 py-2 text-slate-400">{i + 1}</td>
                    <td className="px-3 py-2"><div className="font-medium text-ink-900">{l.product.name}</div><div className="text-xs text-slate-400">{l.product.barcode ?? l.product.internal_code}</div></td>
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-center gap-1">
                        <button type="button" onMouseDown={(e) => e.preventDefault()} className="rounded border p-2 disabled:opacity-30" disabled={!!order} onClick={() => setCart((c) => c.map((x) => (x.product.id === l.product.id ? { ...x, qty: Math.max(1, x.qty - 1) } : x)))} aria-label="Menos"><Minus className="h-3.5 w-3.5" /></button>
                        <QtyInput value={l.qty} disabled={!!order} name={l.product.name}
                          onCommit={(q) => { setCart((c) => c.map((x) => (x.product.id === l.product.id ? { ...x, qty: q } : x))); focus(); }} onCancel={focus} />
                        <button type="button" onMouseDown={(e) => e.preventDefault()} className="rounded border p-2 disabled:opacity-30" disabled={!!order} onClick={() => setCart((c) => c.map((x) => (x.product.id === l.product.id ? { ...x, qty: x.qty + 1 } : x)))} aria-label="Mais"><Plus className="h-3.5 w-3.5" /></button>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {ownerDisc && unitPrice(l) < cents(l.product.sale_price!) ? <><div className="text-xs text-slate-400 line-through">{formatMoney(l.product.sale_price!)}</div><div className="font-medium text-brand-700">{brl(unitPrice(l))}</div></> : formatMoney(l.product.sale_price!)}
                      {ownerDisc && ownerDisc.costs[l.product.id] === null && <div className="text-xs text-red-700">sem custo</div>}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold tabular-nums">{brl(Math.round(l.qty * unitPrice(l)))}</td>
                    <td className="px-3 py-2 text-right"><button type="button" onMouseDown={(e) => e.preventDefault()} className="p-1 text-slate-400 hover:text-red-600 disabled:opacity-30" disabled={!!order} onClick={() => setCart((c) => c.filter((x) => x.product.id !== l.product.id))} aria-label="Remover"><Trash2 className="h-4 w-4" /></button></td>
                  </tr>
                ))}
                {!cart.length && <tr><td colSpan={6} className="py-16 text-center text-slate-400"><ScanBarcode className="mx-auto mb-2 h-10 w-10" />Passe o primeiro produto no leitor</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
        <aside className="flex flex-col gap-3">
          <div className="rounded-xl bg-white p-4 shadow-sm">
            <div className="flex justify-between text-sm text-slate-500"><span>{formatQty(String(itemsCount))} item(ns)</span><span>Subtotal {brl(gross)}</span></div>
            {disc > 0 && <div className="flex justify-between text-sm text-brand-700"><span>{ownerDisc ? `${ownerDisc.mode === 'degustacao' ? 'Degustação' : 'Desconto sócios'} — custo (${ownerDisc.ownerName})` : `Desconto (${discount?.reason})`}</span><span>−{brl(disc)}</span></div>}
            {ownerDisc && (
              <div className="mt-2 rounded-lg border border-brand-200 bg-brand-50 p-2 text-xs text-brand-800">
                {ownerDisc.mode === 'degustacao'
                  ? <>Retirada para <b>degustação</b> a preço de custo, autorizada por <b>{ownerDisc.ownerName}</b> — sem pagamento e sem nota.</>
                  : <>Itens a preço de custo, autorizado por <b>{ownerDisc.ownerName}</b> (vale para esta venda).</>}
                {missingCost.length > 0 && <div className="mt-1 text-red-700">Sem custo cadastrado: {missingCost.map((l) => l.product.name).join(', ')} — remova o item para finalizar.</div>}
                <button className="ml-1 underline" onClick={() => setOwnerDisc(null)}>Remover desconto</button>
              </div>
            )}
            {order && <div className="mt-2 rounded-lg border border-emerald-300 bg-emerald-50 p-2 text-xs text-emerald-900"><b>Pedido nº {order.number}</b> {order.deferred ? '— pedido pago: receba agora; nota fiscal na entrega.' : 'aprovado — itens e preços do pedido (mercadoria já separada).'}</div>}
            {exch && (
              <div className="mt-2 rounded-lg border border-violet-300 bg-violet-50 p-2 text-xs text-violet-900">
                <div className="flex justify-between font-semibold"><span><Repeat className="mr-1 inline h-3.5 w-3.5" />Troca da venda nº {exch.saleNumber}</span><span>−{brl(credit)}</span></div>
                <div>Devolvido: {exch.returns.map((r) => `${formatQty(r.quantity)} ${r.name}`).join(', ')}. Passe os produtos novos que o cliente vai levar.</div>
                {credit > total && <div className="mt-1 font-semibold text-red-700">O crédito ainda é maior que a nova venda ({brl(total)}).</div>}
                <button className="mt-1 underline" onClick={() => { if (confirm('Desfazer a troca? (Nada foi gravado ainda.)')) setExch(null); }}>Desfazer troca</button>
              </div>
            )}
            {exch && <div className="mt-2 flex justify-between text-sm text-slate-500"><span>Total da nova venda</span><span>{brl(total)}</span></div>}
            <div className="mt-2 text-xs uppercase text-slate-500">{exch ? 'A pagar (diferença)' : rental ? (rental.remaining?.length ? 'A pagar hoje (produtos + parte do aluguel)' : 'Total a pagar (produtos + aluguel' + (rental.delivered ? ' + frete)' : ')')) : 'Total'}</div>
            <div className="text-5xl font-extrabold tabular-nums text-ink-900" data-total>{brl(exch ? due : total + rentalCents(rental))}</div>
            {rental && (
              <div className="mt-2 rounded-lg border border-sky-300 bg-sky-50 p-2 text-xs text-sky-900" data-rental>
                <div className="flex justify-between"><span>Produtos (nota fiscal)</span><span>{brl(total)}</span></div>
                <div className="flex justify-between font-semibold"><span>Aluguel do carrinho {rental.cartCode}</span><span>{brl(cents(toDecimal(rental.amount)))}</span></div>
                <div className="flex justify-between"><span>{rental.delivered ? 'Frete (a loja entrega e busca o carrinho)' : 'Sem frete (retirada na loja)'}</span><span>{rental.delivered ? brl(cents(toDecimal(rental.freight) || '0')) : '—'}</span></div>
                {!!rental.remaining?.length && (
                  <div className="mt-1 border-t border-sky-200 pt-1" data-rental-split>
                    <div className="flex justify-between font-semibold"><span>Paga hoje (aluguel/frete)</span><span>{brl(rentalCents(rental))}</span></div>
                    {rental.remaining.map((x, i) => <div key={i} className="flex justify-between"><span>Restante em {ymdBR(x.dueDate)} ({methodLabel(x.methodCode)})</span><span>{brl(cents(toDecimal(x.amount)))}</span></div>)}
                  </div>
                )}
                <div className="mt-1">{rental.startedOn.split('-').reverse().join('/')}{rental.expectedReturn && rental.expectedReturn !== rental.startedOn ? ` a ${rental.expectedReturn.split('-').reverse().join('/')}` : ''} · aluguel e frete fora da nota fiscal · termo sai ao finalizar</div>
                <button className="mt-1 underline" onClick={() => setDialog('rental')}>Alterar</button> · <button className="underline" onClick={() => setRental(null)}>Tirar o aluguel</button>
              </div>
            )}
          </div>
          <button className="btn-primary h-16 text-xl" disabled={(!cart.length) || missingCost.length > 0} onClick={startCheckout}>{ownerDisc?.mode === 'degustacao' ? (tasting.isPending ? 'Registrando…' : 'Registrar degustação (F4)') : 'Finalizar (F4)'}</button>
          <button className={clsx('btn-secondary justify-start', customer && 'border-brand-300 text-brand-700')} onClick={() => setDialog('customer')}>
            <UserRound className="h-4 w-4" /> {customer ? [customer.name, customer.document].filter(Boolean).join(' · ') : 'Cliente: consumidor não identificado (F10)'}
          </button>
          <div className="grid grid-cols-2 gap-2">
            <button className="btn-secondary" disabled={!cart.length || !!ownerDisc} onClick={() => setDialog('discount')}>Desconto (F9)</button>
            <button className="btn-secondary" disabled={!cart.length} onClick={() => { if (confirm(order ? `Tirar o pedido nº ${order.number} do caixa? (O pedido continua separado; cancele em Pedidos se o cliente desistiu.)` : 'Cancelar esta venda (limpar os itens)?')) { setCart([]); setDiscount(null); setOwnerDisc(null); setMsg(null); setOrder(null); setCustomer(null); setExch(null); setRental(null); } }}>Limpar venda</button>
            <button className={clsx('btn-secondary col-span-2', ownerDisc && 'border-brand-400 text-brand-700')} disabled={!!order || !!exch} onClick={() => setDialog('ownerDiscount')}><Tag className="h-4 w-4" /> {ownerDisc ? `${ownerDisc.mode === 'degustacao' ? 'Degustação' : 'Desconto sócios'} ativo (${ownerDisc.ownerName})` : 'Desconto sócios (preço de custo)'}</button>
            <button className="btn-secondary col-span-2" disabled={!cart.length || !!ownerDisc || !!order || !!discount || !!exch} onClick={() => setDialog('newOrder')} title="Recebe o pagamento agora, separa a mercadoria e a nota fiscal sai na entrega"><ClipboardList className="h-4 w-4" /> Gerar pedido pago</button>
            <button className="btn-secondary col-span-2" disabled={!!ownerDisc || !!order || !!exch} onClick={() => { setRentPrefill({ delivered: false, freight: '', rental: null, items: cart.map((l) => ({ productId: l.product.id, quantity: String(l.qty) })), clientDocument: customer?.document || null, accountId: state.data?.terminal.cash_account_id ?? null }); setDialog('rentSale'); }} title="Venda com NF-e: cliente completo (com CEP), produtos e aluguel do carrinho na mesma nota"><ShoppingCart className="h-4 w-4" /> Alugar carrinho (venda com NF-e)</button>
            {can('ifood.operate') && <button className="btn-secondary col-span-2" disabled={!cart.length || !!ownerDisc || !!order || !!exch || !!rental} onClick={() => setDialog('ifoodCart')}><Bike className="h-4 w-4" /> Finalizar como pedido iFood</button>}
          </div>
          {st.summary && (
            <div className="rounded-xl bg-white p-4 text-sm shadow-sm">
              <div className="mb-1 font-semibold text-ink-900">Nesta sessão</div>
              <div className="flex justify-between"><span>{st.summary.sales} venda(s)</span><span className="font-semibold">{formatMoney(st.summary.total)}</span></div>
              {[['dinheiro', 'Dinheiro'], ['pix', 'Pix'], ['debito', 'Débito'], ['credito', 'Crédito']].map(([code, label]) => (
                <div key={code} className="flex justify-between text-slate-500"><span>{label}</span><span>{formatMoney(st.summary!.byMethod.find((m) => m.method_code === code)?.amount ?? '0')}</span></div>
              ))}
              {st.summary.byMethod.filter((m) => !['dinheiro', 'pix', 'debito', 'credito'].includes(m.method_code)).map((m) => <div key={m.method_code} className="flex justify-between text-slate-500"><span>{m.method_name}</span><span>{formatMoney(m.amount)}</span></div>)}
              <div className="mt-1 flex justify-between border-t border-slate-100 pt-1 text-slate-600"><span>iFood ({st.summary.ifood?.count ?? 0} pedido(s))</span><span>{formatMoney(st.summary.ifood?.amount ?? '0')}</span></div>
            </div>
          )}
          <label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" checked={autoPrint} onChange={(e) => { setAutoPrint(e.target.checked); saveAutoPrint(e.target.checked); }} /> Imprimir o recibo automaticamente ao finalizar</label>
          <div className="mt-auto text-center text-[11px] text-slate-400">F2 buscar · F3 preço · F4 finalizar · F9 desconto · F10 cliente · Esc voltar · Recibo sem valor fiscal</div>
        </aside>
      </div>

      <Modal open={dialog === 'cpf'} title="CPF na nota?" onClose={() => setDialog(null)}>
        {dialog === 'cpf' && <CpfPrompt onDone={(document, name) => { if (document) setCustomer({ name: name ?? customer?.name ?? '', document }); setDialog('pay'); }} />}
      </Modal>
      <Modal open={dialog === 'pay'} size="lg" title="Pagamento" onClose={() => setDialog(null)}>
        {dialog === 'pay' && rental && !exch && (
          <div className="mb-3 rounded-lg border border-sky-300 bg-sky-50 p-2 text-sm text-sky-900" data-pay-rental>
            <div>Inclui o <b>aluguel do carrinho {rental.cartCode}</b>{rental.delivered ? ' + frete' : ''}: {brl(rentalTotalCents(rental))}
              {rental.remaining?.length ? <> — hoje {brl(rentalCents(rental))}; restante {rental.remaining.map((x) => `${brl(cents(toDecimal(x.amount)))} em ${ymdBR(x.dueDate)} (${methodLabel(x.methodCode)})`).join(', ')}</> : <> — tudo hoje</>}.</div>
            <button type="button" className="mt-1 font-semibold underline" onClick={() => { setRentalBack(true); setDialog('rental'); }}>Ajustar pagamento do aluguel (50% agora e 50% na retirada, 2x no boleto…)</button>
          </div>
        )}
        {dialog === 'pay' && <PaymentDialog total={exch ? due : total + rentalCents(rental)} busy={sale.isPending} error={sale.error ? errorMessage(sale.error) : null} onCancel={() => setDialog(null)} onConfirm={(p) => sale.mutate(p)} />}
      </Modal>
      <Modal open={dialog === 'rentSale'} size="xl" title="Alugar carrinho — venda com NF-e (produtos + aluguel)" dismissible={false} onClose={() => setDialog(null)}>
        {dialog === 'rentSale' && rentPrefill && <SaleForm prefill={rentPrefill} onDone={(id) => { setRentSaleId(id); setCart([]); setCustomer(null); setDiscount(null); setRentPrefill(null); setDialog('rentSaleDone'); setMsg({ kind: 'warning', text: 'Aluguel lançado como venda a cliente com NF-e (produtos + carrinho). Imprima o termo de locação e a nota na tela da venda.' }); void qc.invalidateQueries({ queryKey: ['pos'] }); }} />}
      </Modal>
      <Modal open={dialog === 'rentSaleDone'} size="xl" title="Venda com aluguel de carrinho" onClose={() => setDialog(null)}>
        {dialog === 'rentSaleDone' && rentSaleId && <SaleView id={rentSaleId} onOpen={(id) => setRentSaleId(id)} />}
      </Modal>
      <Modal open={dialog === 'rental'} size="lg" title="Alugar carrinho com esta venda" onClose={() => setDialog(null)}>
        {dialog === 'rental' && <RentalForm initial={rental} customer={customer} onDone={(d, c) => { if (d && c) { setRental(d); setCustomer(c); } if (rentalBack) { sale.reset(); setDialog('pay'); } else setDialog(null); setRentalBack(false); }} />}
      </Modal>
      <Modal open={dialog === 'search'} size="lg" title="Buscar produto" onClose={() => setDialog(null)}>
        {dialog === 'search' && <ProductSearch onPick={(p) => { addProduct(p, 1); setDialog(null); }} />}
      </Modal>
      <Modal open={dialog === 'price'} size="lg" title="Consultar preço" onClose={() => setDialog(null)}>
        {dialog === 'price' && <PriceCheck onPick={(p) => { addProduct(p, 1); setDialog(null); }} />}
      </Modal>
      <Modal open={dialog === 'customer'} title="Cliente (opcional)" onClose={() => setDialog(null)}>
        {dialog === 'customer' && <CustomerForm initial={customer} onSave={(c) => { setCustomer(c); setDialog(null); }} />}
      </Modal>
      <Modal open={dialog === 'discount'} title="Desconto" onClose={() => setDialog(null)}>
        {dialog === 'discount' && <DiscountForm gross={gross} owner={owner} initial={discount} onSave={(d) => { setDiscount(d); setDialog(null); }} />}
      </Modal>
      <Modal open={dialog === 'ownerDiscount'} title="Desconto sócios — preço de custo" dismissible={false} onClose={() => setDialog(null)}>
        {dialog === 'ownerDiscount' && <OwnerDiscountForm terminalId={terminalId} productIds={cart.map((l) => l.product.id)} onDone={(d) => { if (d) { setOwnerDisc(d); setDiscount(null); } setDialog(null); }} />}
      </Modal>
      <Modal open={dialog === 'receipt'} title="Venda finalizada" onClose={() => setDialog(null)}>
        {dialog === 'receipt' && receipt && <ReceiptView r={receipt} onClose={() => setDialog(null)} />}
      </Modal>
      <Modal open={dialog === 'sales'} size="lg" title="Vendas desta sessão" onClose={() => setDialog(null)}>
        {dialog === 'sales' && <SessionSales terminalId={terminalId} owner={owner} onExchange={(id) => { setExchSaleId(id); setDialog('exchange'); }} />}
      </Modal>
      <Modal open={dialog === 'exchange'} size="lg" title="Troca de produto (venda já paga)" onClose={() => setDialog(null)}>
        {dialog === 'exchange' && <ExchangeForm saleId={exchSaleId} busy={!!order || !!ownerDisc} onDone={(x) => {
          setDialog(null);
          if (!x) return;
          setExch(x);
          setMsg({ kind: 'warning', text: `Troca da venda nº ${x.saleNumber}: crédito de ${brl(x.credit)}. Passe os produtos novos e finalize — o cliente paga só a diferença.` });
        }} />}
      </Modal>
      <Modal open={dialog === 'newOrder'} size="lg" title="Gerar pedido pago" dismissible={false} onClose={() => setDialog(null)}>
        {dialog === 'newOrder' && <NewOrderForm terminalId={terminalId} initialCustomer={customer} items={cart.map((l) => ({ productId: l.product.id, quantity: String(l.qty) }))}
          onDone={(o, paid) => { setDialog(null); if (o && paid) { chargeOrder(o, true); return; } if (o) { setCart([]); setCustomer(null); setMsg({ kind: 'warning', text: `Pedido nº ${o.number} gerado: mercadoria separada (${formatMoney(o.total_amount)}). Quando o cliente aprovar, abra Pedidos › Passar no caixa.` }); void qc.invalidateQueries({ queryKey: ['pos'] }); } }} />}
      </Modal>
      <Modal open={dialog === 'orders'} size="xl" title="Pedidos (pré-venda)" onClose={() => setDialog(null)}>
        {dialog === 'orders' && <OrdersList onCharge={(o) => { if (cart.length && !order && !confirm('Há itens no caixa. Substituir pelos itens do pedido?')) return; chargeOrder(o, true); }} />}
      </Modal>
      <Modal open={dialog === 'ifoodCart'} size="lg" title="Finalizar como pedido iFood" dismissible={false} onClose={() => setDialog(null)}>
        {dialog === 'ifoodCart' && <IfoodFromCart cart={cart} onDone={(code) => { setDialog(null); if (code) { setCart([]); setDiscount(null); setCustomer(null); setMsg({ kind: 'warning', text: `Pedido iFood ${code} lançado: estoque baixado. O dinheiro vem no repasse do iFood (não entra na gaveta).` }); void state.refetch(); } }} />}
      </Modal>
      <Modal open={dialog === 'ifood'} size="xl" title="Lançar pedido do iFood" onClose={() => setDialog(null)}>
        {dialog === 'ifood' && <IfoodOrderInPos onDone={() => { setDialog(null); void state.refetch(); }} />}
      </Modal>
      {dialog === 'cancelOpening' && (
        <ReasonAction title="Cancelar abertura do caixa" confirm="Cancelar abertura" onClose={() => setDialog(null)}
          text="Use quando o caixa foi aberto por engano. Só é possível enquanto não houver nenhuma venda. O fundo de troco informado na abertura é estornado e a sessão fica registrada como cancelada."
          run={(reason) => api.post(`/pos/terminals/${terminalId}/cancel-opening`, { reason })}
          onDone={() => void state.refetch()} />
      )}
      <Modal open={dialog === 'close'} size="lg" dismissible={false} title={`Fechar ${st.terminal.name}`} onClose={() => setDialog(null)}>
        {dialog === 'close' && <CloseRegister terminalId={terminalId} hasCart={cart.length > 0} onClosed={(r) => { setDialog(null); setClosed({ result: r }); }} />}
      </Modal>
    </div>
  );
}

/** Pedido iFood com os produtos bipados: baixa o estoque como iFood (sem pagamento no caixa, sem NFC-e do caixa). */
function IfoodFromCart({ cart, onDone }: { cart: CartLine[]; onDone: (code: string | null) => void }) {
  const { can } = useAuth();
  const s = useQuery({ queryKey: ['ifood', 'summary'], queryFn: () => api.get<{ configured: boolean }>('/ifood/summary') });
  const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const [code, setCode] = useState('');
  const [when, setWhen] = useState(nowLocal);
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries(cart.map((l) => [l.product.id, String(l.product.sale_price ?? '').replace('.', ',')])));
  const [discount, setDiscount] = useState('');
  const [fees, setFees] = useState({ commission: '', paymentFee: '' });
  const [key] = useState(() => crypto.randomUUID());
  const needFees = !s.data?.configured && can('ifood.manage');
  const total = cart.reduce((t, l) => t + Math.round(l.qty * cents(toDecimal(prices[l.product.id] || '0'))), 0) - cents(toDecimal(discount) || '0');
  const m = useMutation({
    mutationFn: () => api.post('/ifood/orders', {
      orderCode: code, soldAt: new Date(when).toISOString(), idempotencyKey: key, storeDiscount: discount ? toDecimal(discount) : null,
      items: cart.map((l) => ({ productId: l.product.id, quantity: String(l.qty), unitPrice: toDecimal(prices[l.product.id] || '0') })),
      fees: needFees ? { commission: toDecimal(fees.commission || '0'), paymentFee: toDecimal(fees.paymentFee || '0') } : undefined,
    }),
    onSuccess: () => onDone(code.trim()),
  });
  if (s.isLoading) return <Spinner />;
  return (
    <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      <Alert kind="info">Os produtos bipados saem do estoque como <b>pedido iFood</b>. Não passa pagamento no caixa: o valor vem no repasse do iFood.</Alert>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nº do pedido no iFood *"><input autoFocus className="input" required value={code} onChange={(e) => setCode(e.target.value)} placeholder="Ex.: 1234" /></Field>
        <Field label="Data e hora do pedido"><input type="datetime-local" className="input" required max={nowLocal} value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
      </div>
      <table className="min-w-full">
        <thead><tr className="text-xs uppercase text-slate-500"><th className="py-1 text-left">Produto</th><th className="text-center">Qtd.</th><th className="text-right">Preço no iFood (R$)</th></tr></thead>
        <tbody className="divide-y divide-slate-100">{cart.map((l) => (
          <tr key={l.product.id}><td className="py-1">{l.product.name}</td><td className="text-center">{l.qty}</td>
            <td className="text-right"><input className="input ml-auto w-28 py-1 text-right" inputMode="decimal" required value={prices[l.product.id] ?? ''} onChange={(e) => setPrices({ ...prices, [l.product.id]: e.target.value })} /></td></tr>
        ))}</tbody>
      </table>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Promoção paga pela loja (R$)" hint="Cupom pago pelo iFood não entra aqui."><input className="input" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder="0,00" /></Field>
        <div className="rounded-xl bg-slate-50 p-3">Valor do pedido: <strong>{brl(Math.max(total, 0))}</strong></div>
      </div>
      {needFees && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Comissão do iFood (R$)"><input className="input" inputMode="decimal" value={fees.commission} onChange={(e) => setFees({ ...fees, commission: e.target.value })} /></Field>
          <Field label="Taxa de pagamento (R$)"><input className="input" inputMode="decimal" value={fees.paymentFee} onChange={(e) => setFees({ ...fees, paymentFee: e.target.value })} /></Field>
        </div>
      )}
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone(null)}>Voltar</button>
        <button className="btn-primary" disabled={!code.trim() || m.isPending}>{m.isPending ? 'Lançando…' : 'Lançar pedido iFood'}</button>
      </div>
    </form>
  );
}

function IfoodOrderInPos({ onDone }: { onDone: () => void }) {
  const s = useQuery({ queryKey: ['ifood', 'summary'], queryFn: () => api.get<{ configured: boolean }>('/ifood/summary') });
  if (s.isLoading) return <Spinner />;
  return (
    <div className="space-y-3">
      <Alert kind="info">O pedido baixa o estoque e entra no relatório deste caixa, separado das vendas. O dinheiro do iFood não entra na gaveta: vem no repasse.</Alert>
      <OrderForm configured={!!s.data?.configured} onDone={onDone} />
    </div>
  );
}

/**
 * Todos os caixas abertos agora (a loja pode ter vários). Proprietário/gerência acompanham o turno de cada um
 * (vendas ao vivo, no Financeiro); quem tem um caixa aberto em outro terminal volta para ele com um toque.
 */
function OpenRegistersList({ currentId, onPick }: { currentId: string; onPick: (id: string) => void }) {
  const { can, user } = useAuth();
  const owner = useIsOwner();
  const list = useQuery({ queryKey: ['pos', 'terminals'], queryFn: () => api.get<Terminal[]>('/pos/terminals'), refetchInterval: 30_000 });
  const open = (list.data ?? []).filter((t) => t.is_active && t.open_session);
  if (!open.length) return null;
  const canWatch = owner || can('finance.view');
  return (
    <div className="rounded-lg border border-slate-200">
      <div className="border-b border-slate-100 px-3 py-2 text-sm font-semibold text-ink-900">Caixas abertos agora ({open.length})</div>
      <ul className="divide-y divide-slate-100 text-sm">
        {open.map((t) => {
          const mine = t.open_session!.opened_by_id === user?.id;
          return (
            <li key={t.id} className={clsx('flex flex-wrap items-center justify-between gap-2 px-3 py-2', t.id === currentId && 'bg-amber-50')}>
              <div>
                <div className="font-medium text-ink-900">{t.name}{t.id === currentId && <span className="ml-1 text-xs text-slate-500">(este computador)</span>}</div>
                <div className="text-xs text-slate-500">{mine ? 'Aberto por você' : `Aberto por ${t.open_session!.opened_by}`} · desde {formatDateTime(t.open_session!.opened_at)}</div>
              </div>
              <div className="flex gap-2">
                {mine && t.id !== currentId && <button className="btn-primary py-1 text-xs" onClick={() => onPick(t.id)}>Ir para o meu caixa</button>}
                {owner && !mine && t.id !== currentId && (
                  <button className="btn-primary py-1 text-xs" title={`Vender no caixa de ${t.open_session!.opened_by} (proprietário)`}
                    onClick={() => { sessionStorage.setItem(`esg:owner-sells:${t.open_session!.id}`, '1'); onPick(t.id); }}>Lançar venda aqui</button>
                )}
                {canWatch && <Link className="btn-secondary py-1 text-xs" to={`/financeiro?aba=caixa&acompanhar=${t.open_session!.id}`}>Acompanhar</Link>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function BusyRegister({ state, onChangeTerminal, onClosed, onPick, onOwnerSell }: { state: State; onChangeTerminal: () => void; onClosed: (r: CloseResult) => void; onPick: (id: string) => void; onOwnerSell: () => void }) {
  const { can, logout } = useAuth();
  const owner = useIsOwner();
  const [closing, setClosing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const qc = useQueryClient();
  const s = state.session!;
  const who = s.opened_by_name ?? 'outro operador';
  return (
    <div className="mx-auto max-w-md p-6">
      <div className="mb-6 flex items-center justify-between"><Logo /><Link to="/" className="btn-ghost"><ArrowLeft className="h-4 w-4" /> Sistema</Link></div>
      <div className="card space-y-3 p-6">
        <h1 className="text-xl font-bold text-ink-900">{state.terminal.name}</h1>
        <Alert kind="warning">Este caixa está aberto por <strong>{who}</strong> desde {formatDateTime(s.opened_at)}. Cada operador trabalha no próprio caixa: <strong>{who}</strong> precisa entrar, fechar e conferir o caixa antes de você abrir o seu.</Alert>
        {owner && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <button className="btn-primary mb-2 w-full" onClick={onOwnerSell}><ShoppingCart className="h-4 w-4" /> Lançar venda neste caixa (proprietário)</button>
            A venda entra no turno de <strong>{who}</strong>, com você como vendedor (fica na auditoria). Dinheiro recebido vai para a gaveta deste caixa e é conferido no fechamento de {who}.
          </div>
        )}
        <button className="btn-primary w-full" onClick={() => void logout()}><LogOut className="h-4 w-4" /> Sair e entrar como {who}</button>
        {can('pos.manage') && <button className="btn-secondary w-full" onClick={() => setClosing(true)}>Fechar o caixa de {who} (gerência)</button>}
        {owner && !state.summary?.sales && !state.summary?.cancelled && <button className="btn-ghost w-full text-red-600" onClick={() => setCancelling(true)}>Cancelar abertura feita por engano</button>}
        <button className="btn-ghost w-full text-xs" onClick={onChangeTerminal}>Este computador é outro caixa</button>
        <OpenRegistersList currentId={state.terminal.id} onPick={onPick} />
      </div>
      {cancelling && (
        <ReasonAction title={`Cancelar abertura de ${who}`} confirm="Cancelar abertura" onClose={() => setCancelling(false)}
          text="O caixa foi aberto por engano e não tem vendas. O fundo de troco da abertura é estornado e a sessão fica registrada como cancelada."
          run={(reason) => api.post(`/pos/terminals/${state.terminal.id}/cancel-opening`, { reason })}
          onDone={() => void qc.invalidateQueries({ queryKey: ['pos'] })} />
      )}
      <Modal open={closing} size="lg" dismissible={false} title={`Fechar caixa aberto por ${who}`} onClose={() => setClosing(false)}>
        {closing && <CloseRegister terminalId={state.terminal.id} hasCart={false} otherName={who} onClosed={(r) => { setClosing(false); onClosed(r); }} />}
      </Modal>
    </div>
  );
}

function OpenRegister({ state, onChangeTerminal, onPick }: { state: State; onChangeTerminal: () => void; onPick: (id: string) => void }) {
  const qc = useQueryClient();
  const { user, logout } = useAuth();
  const [counted, setCounted] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/pos/terminals/${state.terminal.id}/open`, { counted: toDecimal(counted) || '0' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['pos'] }),
  });
  return (
    <div className="mx-auto max-w-md p-6">
      <div className="mb-6 flex items-center justify-between"><Logo /><Link to="/" className="btn-ghost"><ArrowLeft className="h-4 w-4" /> Sistema</Link></div>
      <div className="card p-6">
        <h1 className="text-xl font-bold text-ink-900">{state.terminal.name}</h1>
        <p className="mb-2 text-sm text-slate-500">Caixa fechado. Conte o dinheiro que está na gaveta (fundo de troco) e informe para abrir o <strong>seu</strong> caixa. No fechamento, o esperado será esse valor + as vendas em dinheiro.</p>
        <div className="mb-4 flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-sm">
          <span><UserRound className="mr-1 inline h-4 w-4" /> Operador: <strong>{user?.name}</strong></span>
          <button type="button" className="text-xs text-brand-700 underline" onClick={() => void logout()}>Não é você? Sair</button>
        </div>
        {m.error && <div className="mb-3"><Alert>{errorMessage(m.error)}</Alert></div>}
        <form onSubmit={(e) => { e.preventDefault(); m.mutate(); }} className="space-y-3">
          <Field label="Dinheiro na gaveta / fundo de troco (R$) *"><input autoFocus className="input text-xl" inputMode="decimal" required value={counted} onChange={(e) => setCounted(e.target.value)} /></Field>
          <button className="btn-primary w-full" disabled={m.isPending}>Abrir caixa</button>
        </form>
        <button className="btn-ghost mt-3 w-full text-xs" onClick={onChangeTerminal}>Este computador é outro caixa</button>
        <div className="mt-3"><OpenRegistersList currentId={state.terminal.id} onPick={onPick} /></div>
      </div>
    </div>
  );
}

function ProductSearch({ onPick }: { onPick: (p: Product) => void }) {
  const [q, setQ] = useState('');
  const r = useQuery({ queryKey: ['pos', 'search', q], queryFn: () => api.get<Product[]>(`/pos/products/search?q=${encodeURIComponent(q)}`), enabled: q.trim().length >= 2 });
  return (
    <div className="space-y-3">
      <input autoFocus className="input" placeholder="Nome ou código do produto — toque no item para lançar na venda" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); const first = r.data?.find((x) => x.sale_price && Number(x.sale_price) > 0); if (first) onPick(first); } }} />
      <ul className="max-h-[50vh] divide-y divide-slate-100 overflow-auto rounded-lg border border-slate-200">
        {r.data?.map((p) => (
          <li key={p.id}>
            <button className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50" onClick={() => onPick(p)}>
              <span><span className="font-medium">{p.name}</span><span className="block text-xs text-slate-400">{p.internal_code}{p.barcode ? ` · ${p.barcode}` : ''} · estoque {formatQty(p.stock)}</span></span>
              <span className="font-semibold">{p.sale_price ? formatMoney(p.sale_price) : <span className="text-xs text-red-600">sem preço — cadastre em Produtos</span>}</span>
            </button>
          </li>
        ))}
        {r.data && !r.data.length && <li className="px-3 py-6 text-center text-sm text-slate-500">Nada encontrado.</li>}
      </ul>
    </div>
  );
}

function PriceCheck({ onPick }: { onPick: (p: Product) => void }) {
  const [code, setCode] = useState('');
  const [q, setQ] = useState('');
  const lookup = useQuery({ queryKey: ['pos', 'price', q], queryFn: async () => {
    try { return [await api.get<Product>(`/pos/products/lookup?code=${encodeURIComponent(q)}`)]; } catch { return api.get<Product[]>(`/pos/products/search?q=${encodeURIComponent(q)}`); }
  }, enabled: q.trim().length >= 2 });
  return (
    <div className="space-y-3">
      <form onSubmit={(e) => { e.preventDefault(); setQ(code.trim()); }}>
        <input autoFocus className="input text-lg" placeholder="Passe o leitor ou digite código, GTIN ou descrição" value={code} onChange={(e) => setCode(e.target.value)} />
      </form>
      <p className="text-xs text-slate-500">Consulte o preço; para lançar na venda, toque em "Adicionar à venda".</p>
      <ul className="max-h-[50vh] divide-y divide-slate-100 overflow-auto rounded-lg border border-slate-200">
        {lookup.data?.map((p) => (
          <li key={p.id} className="flex items-center justify-between px-3 py-3">
            <span><span className="font-medium">{p.name}</span><span className="block text-xs text-slate-400">{p.internal_code}{p.barcode ? ` · ${p.barcode}` : ''} · estoque {formatQty(p.stock)}</span></span>
            <span className="flex items-center gap-3"><span className="text-2xl font-bold">{p.sale_price ? formatMoney(p.sale_price) : <span className="text-sm text-red-600">sem preço</span>}</span>
              {p.sale_price && Number(p.sale_price) > 0 && <button className="btn-primary px-3 py-1.5 text-sm" onClick={() => onPick(p)}>Adicionar à venda</button>}</span>
          </li>
        ))}
        {lookup.data && !lookup.data.length && <li className="px-3 py-6 text-center text-sm text-slate-500">Nada encontrado.</li>}
        {!q && <li className="px-3 py-6 text-center text-sm text-slate-400">Insira o código do produto para consultar.</li>}
      </ul>
    </div>
  );
}

function CustomerForm({ initial, onSave }: { initial: { name: string; document: string } | null; onSave: (c: { name: string; document: string } | null) => void }) {
  const [name, setName] = useState(initial?.name ?? '');
  const [document, setDocument] = useState(initial?.document ?? '');
  const digits = document.replace(/\D/g, '');
  const invalid = digits.length > 0 && digits.length !== 11 && digits.length !== 14;
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSave(name.trim() || digits ? { name: name.trim(), document: digits } : null); }}>
      <ClientPicker autoFocus onPick={(c) => { setName(clientNoteName(c)); setDocument(c.document ?? ''); }} />
      <p className="text-sm text-slate-600">Cliente novo: preencha nome e CPF/CNPJ — ele é cadastrado em Clientes ao finalizar e sai na nota fiscal. É dado pessoal: registre o mínimo necessário.</p>
      <Field label="Nome / razão social"><input className="input" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="CPF ou CNPJ"><input className="input" inputMode="numeric" value={document} onChange={(e) => setDocument(e.target.value)} /></Field>
      {invalid && <Alert kind="warning">CPF tem 11 dígitos e CNPJ tem 14.</Alert>}
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => onSave(null)}>Consumidor não identificado</button><button className="btn-primary" disabled={invalid || (!!name.trim() && name.trim().length < 2)}>Salvar</button></div>
    </form>
  );
}

/** Pergunta do CPF/CNPJ na nota antes de gerar a NFC-e (Enter sem digitar = sem CPF). */
function CpfPrompt({ onDone }: { onDone: (document: string | null, name?: string) => void }) {
  const [doc, setDoc] = useState('');
  const digits = doc.replace(/\D/g, '');
  const valid = digits.length === 11 || digits.length === 14;
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!digits) onDone(null); else if (valid) onDone(digits); }}>
      <p className="text-sm text-slate-600">O cliente quer o CPF (ou CNPJ) na nota fiscal?</p>
      <ClientPicker onPick={(c) => { if (c.document) onDone(c.document, clientNoteName(c)); }} />
      <Field label="CPF ou CNPJ"><input autoFocus className="input h-12 text-lg" inputMode="numeric" placeholder="Só números" value={doc} onChange={(e) => setDoc(e.target.value)} /></Field>
      {digits && !valid && <p className="text-xs text-red-700">CPF tem 11 dígitos e CNPJ tem 14.</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone(null)}>Sem CPF</button>
        <button className="btn-primary" disabled={!!digits && !valid}>{digits ? 'Incluir na nota' : 'Continuar sem CPF (Enter)'}</button>
      </div>
    </form>
  );
}

/** O sócio escolhe o nome e digita a própria senha (não fica salva em lugar nenhum). */
function OwnerDiscountForm({ terminalId, productIds, onDone }: { terminalId: string; productIds: string[]; onDone: (d: OwnerDiscount | null) => void }) {
  const owners = useQuery({ queryKey: ['pos', 'owners'], queryFn: () => api.get<{ id: string; name: string }[]>('/pos/owners') });
  const [ownerId, setOwnerId] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'venda' | 'degustacao'>('venda');
  const m = useMutation({
    mutationFn: () => api.post<Omit<OwnerDiscount, 'mode'>>(`/pos/terminals/${terminalId}/owner-discount`, { ownerId: ownerId || owners.data?.[0]?.id, password, productIds }),
    onSuccess: (d) => { setPassword(''); onDone({ ...d, mode }); },
    onError: () => setPassword(''),
  });
  if (owners.isLoading) return <Spinner />;
  return (
    <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); if (password) m.mutate(); }} autoComplete="off">
      <p className="text-slate-600">Os itens bipados saem a <b>preço de custo</b>. Só um sócio pode autorizar, digitando a própria senha do sistema. A autorização vale para <b>uma vez</b>, neste caixa, por 15 minutos, e fica registrada.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {([['venda', 'Venda a preço de custo', 'Cobra o custo: pagamento no caixa e NFC-e.'], ['degustacao', 'Retirada para degustação', 'Sai ao custo, sem pagamento e sem nota.']] as const).map(([k, l, h]) => (
          <button type="button" key={k} onClick={() => setMode(k)} className={clsx('rounded-lg border p-3 text-left', mode === k ? 'border-brand-600 bg-brand-50' : 'border-slate-200')}>
            <div className="font-medium">{l}</div><div className="text-xs text-slate-500">{h}</div>
          </button>
        ))}
      </div>
      <Field label="Sócio que autoriza">
        <select className="input" value={ownerId || owners.data?.[0]?.id || ''} onChange={(e) => setOwnerId(e.target.value)}>
          {(owners.data ?? []).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      </Field>
      <Field label="Senha do sócio"><input type="password" className="input" autoFocus autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone(null)}>Cancelar</button>
        <button className="btn-primary" disabled={!password || m.isPending}>Autorizar</button>
      </div>
    </form>
  );
}

function DiscountForm({ gross, owner, initial, onSave }: { gross: number; owner: boolean; initial: { value: string; reason: string } | null; onSave: (d: { value: string; reason: string } | null) => void }) {
  const [value, setValue] = useState(initial?.value ?? '');
  const [reason, setReason] = useState(initial?.reason ?? '');
  const v = cents(toDecimal(value) || '0');
  const pct = gross ? (v / gross) * 100 : 0;
  const tooHigh = !owner && pct > 10;
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSave(v > 0 ? { value, reason } : null); }}>
      <Field label="Desconto (R$)" hint={`${pct.toFixed(1).replace('.', ',')}% do subtotal ${brl(gross)}`}><input autoFocus className="input" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
      <Field label="Motivo *"><input className="input" required={v > 0} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      {tooHigh && <Alert kind="warning">Desconto acima de 10% só pode ser dado pelo Proprietário.</Alert>}
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => onSave(null)}>Sem desconto</button><button className="btn-primary" disabled={tooHigh || v > gross}>Aplicar</button></div>
    </form>
  );
}

/** Termo de locação do carrinho a partir da venda do caixa (mesmo modelo de Vendas a clientes, com sombrite e base). */
/** Venda do caixa ligada a um aluguel de carrinho (aberta pela tela Carrinhos): total com o aluguel e impressões. */
export function CaixaSaleSummary({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['pos', 'sale', id], queryFn: () => api.get<ReceiptData>(`/pos/sales/${id}`) });
  const { can } = useAuth();
  const qc = useQueryClient();
  // aluguel que ficou "a pagar" mas o cliente já pagou: baixa na conta a receber do carrinho (com forma e conta, auditado)
  const canSettle = can('finance.manage');
  const accounts = useQuery({ queryKey: ['finance', 'accounts', 'settle'], enabled: canSettle, queryFn: () => api.get<{ id: string; name: string; is_active?: boolean }[]>('/finance/accounts') });
  const [payOpen, setPayOpen] = useState(false);
  const [payMethod, setPayMethod] = useState('debito');
  const [payAccount, setPayAccount] = useState('');
  const [payKey] = useState(() => crypto.randomUUID());
  const settle = useMutation({
    mutationFn: async () => {
      const kk = q.data?.cartRental; const posPaid = cents(kk?.paid_at_pos ?? '0') > 0;
      const open = (kk?.installments ?? []).filter((i) => i.id && !(posPaid && i.number === 1) && cents(i.settled) < cents(i.amount));
      for (const [n, i] of open.entries()) {
        await api.post(`/finance/installments/${i.id}/settle`, { accountId: payAccount, principal: ((cents(i.amount) - cents(i.settled)) / 100).toFixed(2), paymentMethodCode: payMethod, idempotencyKey: `${payKey}:${n}` });
      }
    },
    onSuccess: () => { setPayOpen(false); void qc.invalidateQueries({ queryKey: ['pos', 'sale', id] }); void qc.invalidateQueries({ queryKey: ['finance'] }); },
  });
  if (q.isError) return <Alert>{errorMessage(q.error)}</Alert>;
  if (!q.data) return <Spinner />;
  const r = q.data;
  const k = r.cartRental && !r.cartRental.cancelled ? r.cartRental : null;
  const kAll = k ? cents(k.amount) + (Number(k.freight_amount ?? 0) > 0 ? cents(k.freight_amount!) : 0) : 0;
  const kPaid = k ? rentalCustomerPaid(k) : null;
  const kDue = k && kPaid ? Math.max(kAll - kPaid.paid, 0) : 0;
  const prodPaid = r.payments.reduce((t, p) => t + cents(p.amount), 0);
  return (
    <div className="space-y-3 text-sm" data-caixa-sale>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><div className="font-semibold text-ink-900">Venda do caixa nº {r.number} — {r.customer_name || 'Consumidor'}</div>
          <div className="text-xs text-slate-500">{formatDateTime(r.sold_at)} · {r.terminal}{r.operator_name ? ` · ${r.operator_name}` : ''}</div></div>
        <span className={clsx('badge', r.status === 'cancelada' ? 'bg-red-100 text-red-800' : r.fiscal?.status === 'autorizada' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900')}>
          {r.status === 'cancelada' ? 'Cancelada' : r.fiscal?.status === 'autorizada' ? `NFC-e nº ${r.fiscal.number ?? ''} autorizada` : `NFC-e: ${r.fiscal?.status ?? 'não emitida'}`}</span>
      </div>
      <table className="min-w-full text-sm">
        <thead className="text-xs uppercase text-slate-500"><tr><th className="text-left">Produto</th><th className="text-right">Qtd</th><th className="text-right">Total</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {r.items.map((i, n) => <tr key={n}><td className="py-1">{i.description}</td><td className="text-right">{formatQty(i.quantity)} {i.unit ?? 'UN'}</td><td className="text-right">{formatMoney(i.net_amount)}</td></tr>)}
          <tr className="font-medium"><td className="py-1">Produtos (NFC-e)</td><td /><td className="text-right">{formatMoney(r.net_amount)}</td></tr>
          {k && <tr><td className="py-1">Aluguel do carrinho {k.cart_code}{Number(k.freight_amount ?? 0) > 0 ? ' + frete' : ''} (termo, fora da nota)</td><td /><td className="text-right">{formatMoney(kAll / 100)}</td></tr>}
          <tr className="text-base font-bold"><td className="py-1" data-caixa-total>Total do pedido</td><td /><td className="text-right">{formatMoney((cents(r.net_amount) + kAll) / 100)}</td></tr>
        </tbody>
      </table>
      {k && kPaid && (
        <div className="text-xs text-slate-600" data-caixa-paid>
          Pago pelo cliente: <b>{formatMoney((prodPaid + kPaid.paid) / 100)}</b> ({r.payments.map((p) => `${p.method_name} ${formatMoney(p.amount)}`).join(' + ')}{kPaid.pos > 0 ? ` + ${k.paid_at_pos_method_name ?? 'aluguel'} ${formatMoney(kPaid.pos / 100)} (aluguel)` : ''}{kPaid.others.map((o) => ` + ${o.method ?? 'aluguel'} ${formatMoney(o.amount / 100)} (aluguel, ${ymdBR(o.due)})`).join('')})
          {kDue > 0 ? <> · <span className="font-semibold text-amber-800">aluguel a pagar: {formatMoney(kDue / 100)}</span></> : ' · aluguel quitado pelo cliente'}
          {kPaid.pos > 0 && k.paid_at_pos_method_name && !/dinheiro/i.test(k.paid_at_pos_method_name) && <div className="text-slate-500">Em cartão/Pix o repasse da operadora fica em Contas a receber até cair na conta (igual às vendas do caixa).</div>}
        </div>
      )}
      {k && r.status !== 'cancelada' && kDue > 0 && (
        canSettle ? (
          !payOpen ? <button className="btn-secondary" data-settle-open onClick={() => setPayOpen(true)}><Banknote className="h-4 w-4" /> Registrar recebimento do aluguel</button> : (
            <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3" data-settle>
              <div className="text-xs text-emerald-900">O cliente pagou o restante do aluguel? Dá baixa em {formatMoney(kDue / 100)} na conta a receber do carrinho (fica no Financeiro e na auditoria).</div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Forma de pagamento"><select className="input" value={payMethod} onChange={(e) => setPayMethod(e.target.value)}>{Object.entries(METHODS_LABEL).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></Field>
                <Field label="Entrou na conta"><select className="input" value={payAccount} onChange={(e) => setPayAccount(e.target.value)}><option value="">Selecione…</option>{(accounts.data ?? []).filter((a) => a.is_active !== false).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
              </div>
              {settle.isError && <Alert>{errorMessage(settle.error)}</Alert>}
              <div className="flex gap-2"><button className="btn-primary" disabled={!payAccount || settle.isPending} onClick={() => settle.mutate()}>{settle.isPending ? 'Registrando…' : 'Confirmar recebimento'}</button><button className="btn-ghost" onClick={() => setPayOpen(false)}>Voltar</button></div>
            </div>
          )
        ) : <div className="text-xs text-amber-800">Aluguel ainda a receber. Se o cliente já pagou, peça ao financeiro (ou ao Proprietário) para dar baixa.</div>
      )}
      <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-3">
        <button className="btn-primary" onClick={() => printReceipt(r, false, { order: true })}><Printer className="h-4 w-4" /> Imprimir pedido (produtos + aluguel)</button>
        {r.fiscal && (r.fiscal.status === 'autorizada' || r.fiscal.status === 'cancelada') && <button className="btn-secondary" onClick={() => void printNfce({ ...r, fiscal: r.fiscal! }, true)}><Receipt className="h-4 w-4" /> Imprimir NFC-e (produtos)</button>}
        {k && <button className="btn-secondary" onClick={() => printPosRentalTerm(r)}><Printer className="h-4 w-4" /> Termo de locação</button>}
      </div>
      <p className="text-xs text-slate-500">A NFC-e (cupom do consumidor) traz só os produtos: o aluguel do carrinho é locação de bem móvel e não entra nesse cupom. Para ter produtos e carrinho na <b>mesma nota</b>, use no caixa <b>Alugar carrinho (venda com NF-e)</b>, que emite NF-e modelo 55.</p>
    </div>
  );
}

export function printPosRentalTerm(r: ReceiptData) {
  const k = r.cartRental;
  if (!k) return;
  const s: MirrorSale = {
    number: `${r.terminal} nº ${r.number}`, sold_at: r.sold_at, gross_amount: r.gross_amount, discount_amount: r.discount_amount, net_amount: r.net_amount, status: r.status,
    delivered: k.delivered ?? null, operator_name: r.operator_name, client_name: k.renter_name, legal_name: null, client_document: k.renter_document, client_ie: null, client_ie_indicator: null,
    client_street: null, client_number: null, client_complement: null, client_district: null, client_city: null, client_uf: null, client_cep: null,
    client_phone: k.renter_phone, client_email: null, notes: null,
    cart_rental: { cart_code: k.cart_code, cart_name: k.cart_name, cart_number: k.cart_number, rental_number: k.rental_number, started_on: k.started_on, expected_return: k.expected_return, amount: k.amount, cancelled: k.cancelled, freight: k.freight_amount ?? null },
    items: r.items.map((i) => ({ ...i, unit: i.unit ?? 'UN' })), installments: [], fiscal: null,
    company: { name: r.company.name, tradeName: r.company.tradeName, document: r.company.document, stateRegistration: r.company.stateRegistration, address: r.company.address, city: r.company.city, phone: r.company.phone },
  };
  const method = k.paid_at_pos_method_name ?? k.method_name ?? k.method_code ?? '';
  const kp = rentalCustomerPaid(k);
  const kAll = cents(k.amount) + (Number(k.freight_amount ?? 0) > 0 ? cents(k.freight_amount!) : 0);
  const prodPaid = r.payments.reduce((t, p) => t + cents(p.amount), 0);
  const paidDetail = [...r.payments.map((p) => `${p.method_name} R$ ${(cents(p.amount) / 100).toFixed(2).replace('.', ',')}`),
    ...(kp.pos > 0 ? [`${k.paid_at_pos_method_name ?? 'aluguel'} R$ ${(kp.pos / 100).toFixed(2).replace('.', ',')} (locação)`] : []),
    ...kp.others.map((o) => `${o.method ?? 'locação'} R$ ${(o.amount / 100).toFixed(2).replace('.', ',')} (locação, ${ymdBR(o.due)})`)].join(' + ');
  printCartRentalTerm(s, {
    docLabel: 'venda do caixa', address: k.renter_address, rg: k.renter_rg ?? null,
    paid: r.status === 'cancelada' ? null : { cents: prodPaid + kp.paid, detail: paidDetail },
    payText: rentalSplitText(k) ?? (kAll === 0 ? 'Cortesia: cessão do carrinho sem cobrança de aluguel.' : (k.title_status === 'quitado' || kp.paid >= kAll)
      ? `Pagamento à vista${Number(k.freight_amount ?? 0) > 0 ? ' (locação + frete)' : ''}, em ${method.toLowerCase()}, recebido no ato, no caixa da loja (cobrado à parte da nota fiscal dos produtos).`
      : `Pagamento à vista${Number(k.freight_amount ?? 0) > 0 ? ' (locação + frete)' : ''}, em ${method.toLowerCase()}, no caixa da loja, a confirmar no recebimento (cobrado à parte da nota fiscal dos produtos).`),
  });
}

/** Aluguel/frete cobrado HOJE junto com a venda (o restante, com data futura, fica a receber). */
function rentalToday(k: PosRental): number {
  if (k.cancelled) return 0;
  const inst = k.installments ?? [];
  if (!inst.length) return cents(k.amount) + cents(k.freight_amount ?? '0');
  return inst.filter((i) => i.due_date <= todayYMD()).reduce((t, i) => t + cents(i.amount), 0);
}

/** Pagamento em partes (parte no ato, restante nas datas combinadas): texto para o termo e o comprovante. */
function rentalSplitText(k: PosRental): string | null {
  const inst = k.installments ?? [];
  const sold = inst.length > 1 || (inst.length === 1 && inst[0]!.due_date > todayYMD());
  if (!sold) return null;
  const total = inst.reduce((t, i) => t + cents(i.amount), 0);
  const parts = inst.map((i) => `${brl(cents(i.amount))} em ${ymdBR(i.due_date)}${cents(i.settled) >= cents(i.amount) ? ' (pago no ato)' : ''}`);
  return `Pagamento de ${brl(total)}${Number(k.freight_amount ?? 0) > 0 ? ' (locação + frete)' : ''} em partes: ${parts.join('; ')}. O valor não pago no ato será quitado pelo locatário na data combinada${k.method_name ? `, em ${k.method_name.toLowerCase()}` : ''}. Cobrado à parte da nota fiscal dos produtos.`;
}

/** Aluguel de carrinho junto com a venda do caixa: locatário identificado, carrinho livre nas datas, valor e forma de pagamento. */
function RentalForm({ initial, customer, onDone }: { initial: RentalDraft | null; customer: { name: string; document: string } | null; onDone: (d: RentalDraft | null, c?: { name: string; document: string }) => void }) {
  const [name, setName] = useState(customer?.name ?? '');
  const [document, setDocument] = useState(customer?.document ?? '');
  const [rg, setRg] = useState(initial?.rg ?? '');
  const [phone, setPhone] = useState(initial?.phone ?? '');
  const [address, setAddress] = useState(initial?.address ?? '');
  const [from, setFrom] = useState(initial?.startedOn ?? todayYMD());
  const [to, setTo] = useState(initial?.expectedReturn ?? initial?.startedOn ?? todayYMD());
  const [cartId, setCartId] = useState(initial?.cartId ?? '');
  const [amount, setAmount] = useState(initial?.amount ?? '');
  const [delivered, setDelivered] = useState(initial?.delivered ?? false);
  const [freight, setFreight] = useState(initial?.freight ?? '');
  const [split, setSplit] = useState(!!initial?.remaining?.length);
  const [later, setLater] = useState<RentalLater[]>(initial?.remaining ?? []);
  const [err, setErr] = useState<string | null>(null);
  const totalC = cents(toDecimal(amount) || '0') + (delivered ? cents(toDecimal(freight) || '0') : 0);
  const laterC = later.reduce((t, x) => t + cents(toDecimal(x.amount) || '0'), 0);
  // metade para depois (centavo ímpar fica na parte de hoje)
  const half = () => setLater([{ dueDate: from, amount: (Math.floor(totalC / 2) / 100).toFixed(2).replace('.', ','), methodCode: later[0]?.methodCode ?? 'pix' }]);
  const valid = from && to && from <= to;
  const carts = useQuery({
    queryKey: ['pos-carts', from, to], enabled: !!valid,
    queryFn: () => api.get<{ id: string; code: string; name: string; conflict: { renter_name: string; started_on: string; until: string | null } | null }[]>(`/pos/carts/availability?from=${from}&to=${to}`),
  });
  const free = (carts.data ?? []).filter((c) => !c.conflict);
  const busy = (carts.data ?? []).filter((c) => c.conflict);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const doc = document.replace(/\D/g, '');
    if (name.trim().length < 2) return setErr('Informe o nome do locatário.');
    if (doc && doc.length !== 11 && doc.length !== 14) return setErr('CPF tem 11 dígitos e CNPJ tem 14.');
    if (!doc && (rg.replace(/\D/g, '').length < 3)) return setErr('Informe o CPF/CNPJ ou, se for pessoa física, o RG do locatário: o termo exige a identificação.');
    if (!valid) return setErr('A devolução não pode ser antes da retirada.');
    const cart = free.find((c) => c.id === cartId);
    if (!cart) return setErr('Escolha um carrinho livre nessas datas.');
    if (!amount.trim() || !(cents(toDecimal(amount)) >= 0)) return setErr('Informe o valor do aluguel (0 = cortesia).');
    if (delivered && toDecimal(freight) === '' && freight.trim()) return setErr('Valor do frete inválido.');
    if (delivered && !address.trim()) return setErr('Com frete, informe o endereço de entrega do carrinho.');
    const rem = split ? later.filter((x) => x.amount.trim()) : [];
    if (rem.some((x) => !(cents(toDecimal(x.amount)) > 0))) return setErr('Valor do restante inválido.');
    if (rem.some((x) => !x.dueDate || x.dueDate < todayYMD())) return setErr('A data do restante não pode ser no passado.');
    if (split && !rem.length) return setErr('Informe o valor e a data do restante, ou escolha "Tudo hoje".');
    if (laterC > totalC) return setErr('O restante não pode passar do aluguel com o frete.');
    onDone({ remaining: rem.length ? rem : undefined,  cartId, cartCode: cart.code, startedOn: from, expectedReturn: to, amount, delivered, freight: delivered ? freight : '', phone, address, rg: doc.length === 14 ? '' : rg.trim(), details: doc === (customer?.document ?? '').replace(/\D/g, '') ? initial?.details ?? null : null }, { name: name.trim(), document: doc });
  };
  return (
    <form className="space-y-3" onSubmit={submit}>
      <ClientPicker autoFocus onPick={(c) => { setName(clientNoteName(c)); setDocument(c.document ?? ''); if (c.rg) setRg(c.rg); if (c.phone) setPhone(c.phone); if (c.address) setAddress(c.address); }} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Locatário (nome completo)"><input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></Field>
        <Field label="CPF / CNPJ"><input className="input" value={document} onChange={(e) => setDocument(e.target.value)} inputMode="numeric" maxLength={18} /></Field>
        <Field label="RG (pessoa física sem CPF)" hint="Vale para o termo; a nota fiscal sai sem CPF."><input className="input" aria-label="RG" value={rg} onChange={(e) => setRg(e.target.value)} maxLength={30} placeholder="Ex.: 1234567 SSP/DF" /></Field>
        <Field label="Telefone"><input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} /></Field>
        <Field label="Endereço (sai no termo)"><input className="input" value={address} onChange={(e) => setAddress(e.target.value)} maxLength={300} placeholder="Rua, número, bairro, cidade/UF" /></Field>
        <Field label="Retirada do carrinho"><input type="date" className="input" value={from} onChange={(e) => { setFrom(e.target.value); if (to < e.target.value) setTo(e.target.value); }} /></Field>
        <Field label="Devolução prevista"><input type="date" className="input" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      <div>
        <div className="mb-1 text-sm font-medium text-slate-700">Carrinho livre nessas datas</div>
        {carts.isLoading ? <Spinner /> : !free.length ? <Alert kind="warning">Nenhum carrinho livre nesse período.</Alert> : (
          <div className="flex flex-wrap gap-2">
            {free.map((c) => (
              <button key={c.id} type="button" data-cart={c.code} className={clsx('rounded-lg border px-3 py-2 text-sm', cartId === c.id ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200 hover:bg-slate-50')} onClick={() => setCartId(c.id)}>
                {c.code}{c.name && c.name !== c.code ? ` — ${c.name}` : ''}
              </button>
            ))}
          </div>
        )}
        {busy.length > 0 && <div className="mt-1 text-xs text-slate-500">Ocupados: {busy.map((c) => `${c.code} (${c.conflict!.renter_name})`).join(', ')}</div>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Valor do aluguel (R$)"><input className="input" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0,00" /></Field>
        <div className="space-y-1">
          <div className="text-sm font-medium text-slate-700">Frete</div>
          <div className="flex gap-2" role="group" aria-label="Frete">
            <button type="button" data-frete="nao" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', !delivered ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200')} onClick={() => setDelivered(false)}>Sem frete (retira na loja)</button>
            <button type="button" data-frete="sim" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', delivered ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200')} onClick={() => setDelivered(true)}>Com frete (a loja entrega)</button>
          </div>
          {delivered && <input className="input" aria-label="Valor do frete" value={freight} onChange={(e) => setFreight(e.target.value)} inputMode="decimal" placeholder="Valor do frete (R$) — 0,00 se for grátis" />}
        </div>
      </div>
      {totalC > 0 && (
        <div className="space-y-2 rounded-lg border border-slate-200 p-3" data-rental-pay>
          <div className="text-sm font-medium text-slate-700">Pagamento do aluguel{delivered ? ' + frete' : ''} ({brl(totalC)})</div>
          <div className="flex gap-2" role="group" aria-label="Pagamento do aluguel">
            <button type="button" data-split="nao" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', !split ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200')} onClick={() => setSplit(false)}>Tudo hoje, junto com a venda</button>
            <button type="button" data-split="sim" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', split ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200')} onClick={() => { setSplit(true); if (!later.length) half(); }}>Parte hoje, restante depois</button>
          </div>
          {split && (
            <>
              <div className="flex flex-wrap gap-2 text-xs">
                <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" onClick={half}>50% hoje / 50% na entrega</button>
                <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" onClick={() => setLater([{ dueDate: from, amount: (totalC / 100).toFixed(2).replace('.', ','), methodCode: later[0]?.methodCode ?? 'pix' }])}>Tudo na entrega</button>
                <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" onClick={() => { const h = Math.floor(totalC / 2); const d2 = new Date(`${from}T12:00:00`); d2.setMonth(d2.getMonth() + 1); setLater([{ dueDate: from, amount: (h / 100).toFixed(2).replace('.', ','), methodCode: 'boleto' }, { dueDate: d2.toISOString().slice(0, 10), amount: ((totalC - h) / 100).toFixed(2).replace('.', ','), methodCode: 'boleto' }]); }}>2x no boleto (nada hoje)</button>
                <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" disabled={later.length >= 6} onClick={() => setLater((l) => [...l, { dueDate: to, amount: '', methodCode: 'pix' }])}>+ outra data</button>
              </div>
              {later.map((x, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_1fr_auto] items-center gap-2">
                  <input type="date" className="input" aria-label={`Data do restante ${i + 1}`} value={x.dueDate} min={todayYMD()} onChange={(e) => setLater((l) => l.map((y, j) => (j === i ? { ...y, dueDate: e.target.value } : y)))} />
                  <input className="input" aria-label={`Valor do restante ${i + 1}`} inputMode="decimal" placeholder="R$" value={x.amount} onChange={(e) => setLater((l) => l.map((y, j) => (j === i ? { ...y, amount: e.target.value } : y)))} />
                  <select className="input" aria-label={`Forma do restante ${i + 1}`} value={x.methodCode} onChange={(e) => setLater((l) => l.map((y, j) => (j === i ? { ...y, methodCode: e.target.value } : y)))}>
                    {LATER_METHODS.map((m) => <option key={m.code} value={m.code}>{m.label}</option>)}
                  </select>
                  <button type="button" className="text-xs text-red-700" onClick={() => setLater((l) => l.filter((_, j) => j !== i))}>remover</button>
                </div>
              ))}
              <div className="text-xs text-slate-600">
                Hoje, junto com a venda: <b>{brl(Math.max(0, totalC - laterC))}</b> · Depois: <b>{brl(laterC)}</b>{laterC > totalC && <span className="text-red-700"> (passa do total)</span>}.
                O restante vira parcela em Contas a receber com a data combinada e é baixado quando o cliente pagar.
              </div>
            </>
          )}
        </div>
      )}
      <div className="rounded-lg bg-slate-50 p-2 text-xs text-slate-600">
        O cliente paga <b>{split ? 'a parte de hoje' : 'tudo junto'}</b> no pagamento da venda: produtos + aluguel{delivered ? ' + frete' : ''}. Aluguel e frete <b>não entram na nota fiscal</b> dos produtos
        (locação não é venda de mercadoria) e viram uma conta própria em Contas a receber (Aluguel de carrinhos). O locatário é <b>cadastrado em Clientes</b> automaticamente
        pelo CPF/CNPJ, e o <b>termo de locação é impresso</b> ao finalizar a venda.
      </div>
      {err && <Alert>{err}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={() => onDone(null)}>Voltar</button>
        <button className="btn-primary">Confirmar aluguel</button>
      </div>
    </form>
  );
}

function ReceiptView({ r, onClose }: { r: ReceiptData; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const change = r.payments.reduce((s, p) => s + cents(p.change_amount), 0);
  return (
    <div className="space-y-3 text-center">
      <div className="text-sm text-slate-500">Venda nº {r.number}</div>
      {r.cartRental && !r.cartRental.cancelled ? (
        <div data-receipt-total>
          <div className="text-xs uppercase text-slate-500">Total cobrado do cliente</div>
          <div className="text-4xl font-extrabold">{brl(cents(r.net_amount) + rentalToday(r.cartRental))}</div>
          <div className="text-sm text-slate-600">Produtos {formatMoney(r.net_amount)} (nota fiscal) + aluguel{Number(r.cartRental.freight_amount ?? 0) > 0 ? '/frete' : ''} {brl(rentalToday(r.cartRental))} (termo de locação, fora da nota)</div>
        </div>
      ) : <div className="text-4xl font-extrabold">{formatMoney(r.net_amount)}</div>}
      {change > 0 && <div className="rounded-lg bg-emerald-50 p-3 text-2xl font-bold text-emerald-700">Troco: {brl(change)}</div>}
      {r.exchange && <div className="rounded-lg bg-violet-50 p-2 text-sm text-violet-900">Troca nº {r.exchange.number} da venda nº {r.exchange.original_number}: crédito de {formatMoney(r.exchange.credit_amount)} usado. Produto devolvido voltou ao estoque.</div>}
      {r.cartRental && <div className="rounded-lg bg-sky-50 p-2 text-sm text-sky-900">Carrinho <b>{r.cartRental.cart_code}</b> alugado para {r.cartRental.renter_name}: aluguel {formatMoney(r.cartRental.amount)}{Number(r.cartRental.freight_amount ?? 0) > 0 ? ` + frete ${formatMoney(r.cartRental.freight_amount!)}` : r.cartRental.delivered ? ' (frete grátis)' : ' (sem frete)'}{rentalSplitText(r.cartRental) ? <>. {rentalSplitText(r.cartRental)!.replace(/\.$/, '')}</> : <> em {(r.cartRental.method_name ?? r.cartRental.method_code ?? '').toLowerCase()}{r.cartRental.title_status === 'quitado' ? ', recebido' : ', a receber'}. Total pago pelo cliente: <b>{formatMoney(((cents(r.net_amount) + cents(r.cartRental.amount) + cents(r.cartRental.freight_amount ?? '0')) / 100).toFixed(2))}</b></>}. Colha a assinatura no termo (reimprima pelo botão abaixo, se preciso).</div>}
      {r.stock_status === 'pendente' && <Alert kind="warning">Estoque não baixado automaticamente: {r.stock_pending_reason} (aparece nas Notificações).</Alert>}
      {r.fiscal?.status === 'autorizada' && <Alert kind="success">NFC-e nº {r.fiscal.number} autorizada{r.fiscal.environment === 'homologacao' ? ' (homologação — sem valor fiscal)' : ''}.</Alert>}
      {r.fiscal?.status === 'pendente' && <Alert kind="warning">NFC-e pendente: sem comunicação com a SEFAZ agora. O sistema reenvia sozinho; a venda já está registrada.</Alert>}
      {r.fiscal?.status === 'rejeitada' && <Alert>NFC-e rejeitada: {r.fiscal.sefaz_message ?? r.fiscal.last_error}. Avise o responsável (aparece nas Notificações).</Alert>}
      <div className="flex justify-center gap-2 pt-2">
        <button className="btn-secondary" onClick={() => printReceipt(r)}><Printer className="h-4 w-4" /> {r.fiscal?.status === 'autorizada' ? 'Imprimir NFC-e' : 'Imprimir recibo'}</button>
        {r.cartRental && <button className="btn-secondary" onClick={() => printPosRentalTerm(r)}><Printer className="h-4 w-4" /> Termo de locação</button>}
        <button className="btn-primary" autoFocus onClick={onClose}>Nova venda (Enter)</button>
      </div>
    </div>
  );
}

/** Troca: escolhe a venda (pela lista ou pelo número do recibo), o que o cliente devolve e o motivo. Nada é gravado aqui: grava junto com a nova venda. */
function ExchangeForm({ saleId, busy, onDone }: { saleId: string | null; busy: boolean; onDone: (x: Exchange | null) => void }) {
  const [number, setNumber] = useState('');
  const [query, setQuery] = useState<{ id?: string; number?: string } | null>(saleId ? { id: saleId } : null);
  const data = useQuery({
    queryKey: ['pos', 'returnable', query],
    enabled: !!query,
    retry: false,
    queryFn: () => api.get<Returnable>(query!.id ? `/pos/sales/${query!.id}/returnable` : `/pos/sales-lookup?number=${encodeURIComponent(query!.number!)}`),
  });
  const [qty, setQty] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const r = data.data;
  const lines = (r?.items ?? []).map((i) => {
    const q = Number(toDecimal(qty[i.productId] ?? '') || '0');
    const left = Number(i.returnable);
    const netLeft = cents(i.net) - cents(i.returnedAmount);
    const amountCents = q > 0 ? (Math.abs(q - left) < 1e-9 ? netLeft : Math.round((cents(i.net) * q) / Number(i.sold))) : 0;
    const error = q < 0 || q > left + 1e-9 ? `máx. ${formatQty(i.returnable)}` : i.unit === 'UN' && !Number.isInteger(q) ? 'só inteiro' : null;
    return { ...i, q, amountCents, error };
  });
  const chosen = lines.filter((l) => l.q > 0);
  const credit = chosen.reduce((s, l) => s + l.amountCents, 0);
  const invalid = lines.some((l) => l.error) || !chosen.length || reason.trim().length < 3;
  if (busy) return <Alert>Tire o pedido / o desconto sócios do caixa antes de fazer uma troca.</Alert>;
  return (
    <div className="space-y-3">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (number.trim()) { setQty({}); setQuery({ number: number.trim() }); } }}>
        <input autoFocus={!saleId} className="input" inputMode="numeric" placeholder="Nº da venda (no recibo)" aria-label="Número da venda" value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ''))} />
        <button className="btn-secondary">Buscar venda</button>
      </form>
      {data.isLoading && <Spinner />}
      {data.error && <Alert>{errorMessage(data.error)}</Alert>}
      {r && (
        <>
          <div className="rounded-lg bg-slate-50 p-3 text-sm">
            <b>Venda nº {r.sale.number}</b> · {formatDateTime(r.sale.sold_at)} · total {formatMoney(r.sale.net_amount)}{r.sale.customer_name ? ` · ${r.sale.customer_name}` : ''}
            {r.exchanges.map((x) => <div key={x.number} className="text-xs text-violet-800">Já teve a troca nº {x.number} ({formatMoney(x.credit_amount)}) — venda nova nº {x.new_sale_number}</div>)}
          </div>
          {r.blocked ? <Alert>{r.blocked}</Alert> : (
            <>
              <div className="text-sm font-medium">Quais produtos o cliente está devolvendo?</div>
              <table className="min-w-full text-sm">
                <thead className="text-xs uppercase text-slate-500"><tr><th className="py-1 text-left">Produto</th><th className="text-right">Comprou</th><th className="text-right">Pago (un.)</th><th className="w-28 text-right">Devolve</th><th className="text-right">Crédito</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {lines.map((l) => (
                    <tr key={l.productId} className={clsx(Number(l.returnable) <= 0 && 'text-slate-400')}>
                      <td className="py-1.5">{l.name}{Number(l.returned) > 0 && <div className="text-xs text-violet-700">já devolvido: {formatQty(l.returned)}</div>}</td>
                      <td className="text-right tabular-nums">{formatQty(l.sold)}</td>
                      <td className="text-right tabular-nums">{formatMoney(l.unitPrice)}</td>
                      <td className="text-right">
                        <input className={clsx('input w-24 py-1 text-right', l.error && 'border-red-400')} inputMode="decimal" disabled={Number(l.returnable) <= 0} aria-label={`Devolver ${l.name}`} placeholder="0"
                          value={qty[l.productId] ?? ''} onChange={(e) => setQty({ ...qty, [l.productId]: e.target.value })} />
                        {l.error && <div className="text-xs text-red-700">{l.error}</div>}
                      </td>
                      <td className="text-right font-semibold tabular-nums">{l.amountCents ? brl(l.amountCents) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Field label="Motivo da troca *"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: cliente preferiu outro sabor" /></Field>
              <div className="flex items-center justify-between rounded-lg bg-violet-50 p-3 text-violet-900"><span>Crédito para o cliente usar na troca</span><span className="text-2xl font-bold">{brl(credit)}</span></div>
              <p className="text-xs text-slate-500">O valor é o que o cliente pagou pelo item (com o desconto da venda). O produto devolvido volta ao estoque e a venda original continua registrada. Se o produto novo custar mais, o cliente paga a diferença; se custar menos, o crédito precisa ser usado inteiro (devolução em dinheiro: só cancelando a venda, pelo Proprietário).</p>
              <div className="flex justify-end gap-2">
                <button className="btn-secondary" onClick={() => onDone(null)}>Voltar</button>
                <button className="btn-primary" disabled={invalid} onClick={() => onDone({ saleId: r.sale.id, saleNumber: r.sale.number, reason: reason.trim(), credit,
                  returns: chosen.map((l) => ({ productId: l.productId, name: l.name, quantity: String(l.q), amountCents: l.amountCents })) })}>Continuar: passar o produto novo</button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

function SessionSales({ terminalId, owner, onExchange }: { terminalId: string; owner: boolean; onExchange?: (saleId: string) => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['pos', 'sales', terminalId], queryFn: () => api.get<{ id: string; number: string; sold_at: string; net_amount: string; status: string; payments: string | null; operator_name: string | null; notes?: SaleNote[]; order_number?: string | null; fiscal_deferred?: boolean; fiscal_status?: string | null; cart_code?: string | null }[]>(`/pos/terminals/${terminalId}/sales`) });
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [noteFor, setNoteFor] = useState<{ id: string; number: string } | null>(null);
  const [reason, setReason] = useState('');
  // operador: o Proprietário digita a própria senha aqui mesmo (fica na auditoria com o nome dele e o motivo)
  const owners = useQuery({ queryKey: ['pos', 'owners'], queryFn: () => api.get<{ id: string; name: string }[]>('/pos/owners'), enabled: !owner });
  const [ownerId, setOwnerId] = useState('');
  const [ownerPwd, setOwnerPwd] = useState('');
  const [refunds, setRefunds] = useState<{ method: string; amount: string; titleNumber: string }[]>([]);
  const cancel = useMutation({
    mutationFn: () => api.post<{ refunds?: { method: string; amount: string; titleNumber: string }[] }>(`/pos/sales/${cancelId}/cancel`, owner ? { reason } : { reason, ownerId, ownerPassword: ownerPwd }),
    onSuccess: (r) => { setRefunds(r.refunds ?? []); setCancelId(null); setReason(''); setOwnerPwd(''); void qc.invalidateQueries({ queryKey: ['pos'] }); },
    onError: () => setOwnerPwd(''),
  });
  const reprint = async (id: string) => printReceipt(await api.get<ReceiptData>(`/pos/sales/${id}`), true);
  return (
    <div className="space-y-3">
      {cancel.error && <Alert>{errorMessage(cancel.error)}</Alert>}
      {refunds.length > 0 && <Alert kind="info">Venda cancelada. Ela já estava consolidada em Contas a receber: lançada a devolução ao cliente em Contas a pagar ({refunds.map((f) => `nº ${f.titleNumber} — ${f.method} ${formatMoney(f.amount)}`).join('; ')}). Estorne na maquininha/Pix.</Alert>}
      {cancelId && (
        <form className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3" onSubmit={(e) => { e.preventDefault(); cancel.mutate(); }}>
          <Field label="Motivo do cancelamento *"><input autoFocus className="input" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          {!owner && (
            <div className="grid gap-2 sm:grid-cols-2" data-owner-auth>
              <Field label="Proprietário que autoriza *">
                <select className="input" required value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
                  <option value="">Selecione…</option>
                  {owners.data?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </Field>
              <Field label="Senha do Proprietário *"><input type="password" className="input" required autoComplete="off" value={ownerPwd} onChange={(e) => setOwnerPwd(e.target.value)} /></Field>
            </div>
          )}
          <p className="text-xs text-red-800">O estoque volta e o dinheiro é estornado do caixa. Nada é apagado: a venda fica registrada como cancelada{!owner && ', em nome do Proprietário que autorizou (a senha não troca o usuário logado)'}.</p>
          <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => { setCancelId(null); setOwnerPwd(''); }}>Voltar</button><button className="btn-danger" disabled={cancel.isPending || (!owner && (!ownerId || !ownerPwd))}>Cancelar venda</button></div>
        </form>
      )}
      {noteFor && <SaleNoteForm saleId={noteFor.id} saleNumber={noteFor.number} onDone={() => setNoteFor(null)} />}
      <div className="max-h-[55vh] overflow-auto rounded-lg border border-slate-200">
        <table className="min-w-full text-sm">
          <thead className="sticky top-0 bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-3 py-2 text-left">Nº</th><th className="px-3 py-2 text-left">Hora</th><th className="px-3 py-2 text-left">Pagamento</th><th className="px-3 py-2 text-right">Total</th><th /></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {list.data?.map((s) => (
              <tr key={s.id} className={clsx(s.status === 'cancelada' && 'text-slate-400 line-through')}>
                <td className="px-3 py-2">{s.number}</td><td className="px-3 py-2">{formatDateTime(s.sold_at)}</td>
                <td className="px-3 py-2">{s.payments}
                  {s.order_number && <div className="text-xs no-underline"><span className="rounded bg-slate-100 px-1.5 text-slate-700">Pedido nº {s.order_number}</span>{s.fiscal_deferred && s.fiscal_status !== 'autorizada' && s.status !== 'cancelada' && <span className="ml-1 rounded bg-amber-100 px-1.5 font-semibold text-amber-900">nota pendente</span>}</div>}
                  {s.notes?.map((n) => <div key={n.id} className={clsx('mt-1 rounded px-2 py-0.5 text-xs no-underline', n.resolvedAt ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900')}>💬 {n.note}{n.resolvedAt ? ` — resolvido: ${n.resolution}` : ' — aguardando financeiro'}</div>)}
                </td>
                <td className="px-3 py-2 text-right font-semibold">{formatMoney(s.net_amount)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right no-underline">
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setNoteFor({ id: s.id, number: s.number })}>Comentar</button>
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void reprint(s.id)}>2ª via</button>
                  {s.cart_code && <button className="btn-ghost px-2 py-1 text-xs text-sky-700" onClick={() => void api.get<ReceiptData>(`/pos/sales/${s.id}`).then(printPosRentalTerm)}>Termo {s.cart_code}</button>}
                  {onExchange && s.status === 'concluida' && !s.order_number && <button className="btn-ghost px-2 py-1 text-xs text-violet-700" onClick={() => onExchange(s.id)}>Trocar produto</button>}
                  {s.status === 'concluida' && <button className="btn-ghost px-2 py-1 text-xs text-red-700" onClick={() => setCancelId(s.id)} title={owner ? undefined : 'Pede a senha do Proprietário'}>Cancelar</button>}
                </td>
              </tr>
            ))}
            {list.data && !list.data.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-slate-500">Nenhuma venda nesta sessão.</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">Registrou a forma de pagamento errada (ex.: débito no lugar de crédito)? Use <strong>Comentar</strong>: o financeiro vê e corrige. Cliente quer trocar um produto já pago? Use <strong>Trocar produto</strong>. {!owner && 'Cancelar venda: com a senha do Proprietário.'}</p>
    </div>
  );
}

const DENOMS = ['200', '100', '50', '20', '10', '5', '2', '1', '0.50', '0.25', '0.10', '0.05'];
export interface CloseResult { expected: string; counted: string; difference: string; sessionNumber: string; sessionId: string; kept: string; cashFund: string; handover: { amount: string } | null; external?: { total: string } | null }
/** Enter vai para o próximo campo do formulário; no último, executa `last` (avançar de passo). Nunca fecha o caixa. */
const enterToNext = (last: () => void) => (e: ReactKeyboardEvent<HTMLInputElement>) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const inputs = [...(e.currentTarget.form?.querySelectorAll('input') ?? [])];
  const i = inputs.indexOf(e.currentTarget);
  if (i >= 0 && i < inputs.length - 1) inputs[i + 1]!.focus(); else last();
};
interface ClosingCheck { sessionId: string; sessionNumber: string; methods: { code: string; name: string; count: number; amount: string }[]; total: string; cancelled: { count: number; amount: string }; openingCounted?: string }

/**
 * Fechamento em 3 passos: (1) conferir as vendas do turno — totais por forma preenchidos pelo sistema, o caixa não altera,
 * só comenta a forma ou a venda que não confere; (2) dinheiro na gaveta (contagem às cegas); (3) finalizar.
 * Enter só avança de passo; o caixa só fecha no botão "Confirmar e fechar o caixa".
 */
function CloseRegister({ terminalId, hasCart, onClosed, otherName }: { terminalId: string; hasCart: boolean; onClosed: (r: CloseResult) => void; otherName?: string }) {
  const owner = useIsOwner();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const check = useQuery({ queryKey: ['pos', 'closing-check', terminalId], queryFn: () => api.get<ClosingCheck>(`/pos/terminals/${terminalId}/closing-check`) });
  const [mNotes, setMNotes] = useState<Record<string, string>>({});
  const [openNote, setOpenNote] = useState<string | null>(null);
  const [byNote, setByNote] = useState(false);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [counted, setCounted] = useState('');
  const [notes, setNotes] = useState('');
  const noteTotal = DENOMS.reduce((t, d) => t + Math.round(Number(d) * 100) * (parseInt(qty[d] || '0', 10) || 0), 0);
  const total = byNote ? noteTotal : cents(toDecimal(counted) || '0');
  const countedFilled = byNote ? Object.values(qty).some((v) => v !== '') : counted.trim() !== '';
  const opening = cents(check.data?.openingCounted ?? '0');
  // engano comum: contar só o dinheiro das vendas e esquecer o troco da abertura
  const next2 = () => {
    if (!countedFilled) return;
    if (opening > 0 && total < opening && !confirm(`O valor contado (${formatMoney((total / 100).toFixed(2))}) é menor que o troco da abertura (${formatMoney((opening / 100).toFixed(2))}).\n\nVocê contou TODO o dinheiro da gaveta, inclusive o troco da abertura?\n\nOK = sim, o valor está certo · Cancelar = contar de novo`)) return;
    setStep(3);
  };
  const filledNotes = Object.entries(mNotes).filter(([, v]) => v.trim().length >= 3);
  const shortNote = Object.values(mNotes).some((v) => v.trim().length > 0 && v.trim().length < 3);
  const m = useMutation({
    mutationFn: () => api.post<CloseResult>(`/pos/terminals/${terminalId}/close`, {
      counted: (total / 100).toFixed(2), notes: notes.trim() || null,
      denominations: byNote ? DENOMS.filter((d) => parseInt(qty[d] || '0', 10) > 0).map((d) => ({ value: d, qty: parseInt(qty[d]!, 10) })) : null,
      external: null,
      methodNotes: filledNotes.map(([methodCode, note]) => ({ methodCode, note: note.trim() })),
    }),
    onSuccess: onClosed,
  });
  const money = (c: number) => formatMoney((c / 100).toFixed(2));
  const Steps = () => (
    <div className="mb-4 flex items-center gap-2 text-xs">
      {(['Conferir vendas', 'Dinheiro na gaveta', 'Finalizar'] as const).map((l, i) => (
        <div key={l} className="flex flex-1 items-center gap-1.5">
          <span className={clsx('flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-bold', step === i + 1 ? 'bg-brand-600 text-white' : step > i + 1 ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-500')}>{step > i + 1 ? '✓' : i + 1}</span>
          <span className={clsx('truncate', step === i + 1 ? 'font-semibold text-ink-900' : 'text-slate-500')}>{l}</span>
        </div>
      ))}
    </div>
  );

  if (step === 1) return (
    <div>
      <Steps />
      <h3 className="text-base font-semibold text-ink-900">Confira as vendas do turno</h3>
      <p className="mb-3 text-sm text-slate-500">Os valores vêm do sistema e <b>não podem ser alterados</b>. Se algo não confere com a maquininha ou o Pix, deixe um comentário na forma de pagamento ou na venda — os proprietários corrigem.</p>
      {check.isLoading && <Spinner />}
      {check.error && <Alert>{errorMessage(check.error)}</Alert>}
      {check.data && (
        <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 text-sm">
          {check.data.methods.map((x) => (
            <div key={x.code} className="px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-slate-700">{x.name} <span className="text-xs text-slate-400">({x.count} {x.code === 'ifood' ? 'pedido(s)' : 'venda(s)'})</span></span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums font-semibold">{formatMoney(x.amount)}</span>
                  <button type="button" className={clsx('btn-ghost px-2 py-1 text-xs', mNotes[x.code]?.trim() && 'text-amber-700')} onClick={() => setOpenNote(openNote === x.code ? null : x.code)}>
                    <MessageSquareText className="h-3.5 w-3.5" /> {mNotes[x.code]?.trim() ? 'Comentado' : 'Comentar'}
                  </button>
                </span>
              </div>
              {(openNote === x.code || !!mNotes[x.code]) && (
                <input autoFocus={openNote === x.code} className="input mt-1 py-1.5 text-sm" maxLength={500} value={mNotes[x.code] ?? ''} onChange={(e) => setMNotes({ ...mNotes, [x.code]: e.target.value })}
                  placeholder={`Ex.: na maquininha deu ${x.code === 'credito' ? 'R$ 20,00 a mais no crédito' : 'outro valor'}; venda nº … foi em outra forma`} />
              )}
            </div>
          ))}
          <div className="flex items-center justify-between bg-slate-50 px-3 py-2 font-semibold"><span>Total do turno</span><span className="tabular-nums">{formatMoney(check.data.total)}</span></div>
          {check.data.cancelled.count > 0 && <div className="px-3 py-1.5 text-xs text-slate-500">{check.data.cancelled.count} venda(s) cancelada(s): {formatMoney(check.data.cancelled.amount)} (fora do total)</div>}
        </div>
      )}
      {shortNote && <div className="mt-2 text-xs text-red-700">Escreva o comentário com pelo menos 3 letras (ou apague).</div>}
      <div className="mt-3 rounded-lg border border-slate-200 p-2">
        <div className="mb-1 text-xs font-semibold uppercase text-slate-500">Vendas do turno — comente uma venda específica</div>
        <SessionSales terminalId={terminalId} owner={owner} />
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn-primary" disabled={!check.data || shortNote} onClick={() => setStep(2)}>Conferido — próximo</button>
      </div>
    </div>
  );

  if (step === 2) return (
    <form onSubmit={(e) => { e.preventDefault(); next2(); }}>
      <Steps />
      <h3 className="text-base font-semibold text-ink-900">Quanto dinheiro tem na gaveta?</h3>
      <p className="mb-1 text-sm text-slate-500">Conte <b>todo</b> o dinheiro da gaveta: o <b>troco da abertura</b> + o dinheiro recebido nas vendas.</p>
      {opening > 0 && <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">Este caixa foi aberto com <b>{money(opening)}</b> de troco. Esse valor <b>entra na contagem</b>.</div>}
      {!byNote ? (
        <input autoFocus className="input h-14 text-center text-2xl font-bold" inputMode="decimal" placeholder="R$ 0,00" value={counted} onChange={(e) => setCounted(e.target.value)} />
      ) : (
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
          {DENOMS.map((d, i) => (
            <label key={d} className="rounded-lg border border-slate-200 p-1.5 text-xs">
              <span className="text-slate-500">{formatMoney(d)}</span>
              <input autoFocus={i === 0} className="input mt-0.5 py-1 text-right" inputMode="numeric" value={qty[d] ?? ''} onChange={(e) => setQty({ ...qty, [d]: e.target.value.replace(/\D/g, '') })} placeholder="qtd" onKeyDown={enterToNext(() => next2())} />
            </label>
          ))}
        </div>
      )}
      {byNote && <div className="mt-2 flex justify-between rounded-lg bg-slate-50 px-3 py-2 font-bold"><span>Total contado</span><span className="tabular-nums">{money(noteTotal)}</span></div>}
      <button type="button" className="mt-2 text-sm text-brand-700 underline" onClick={() => setByNote(!byNote)}>{byNote ? 'Prefiro informar só o total' : 'Prefiro contar nota por nota'}</button>
      <div className="mt-4 flex justify-between gap-2">
        <button type="button" className="btn-secondary" onClick={() => setStep(1)}>Voltar</button>
        <button className="btn-primary" disabled={!countedFilled}>Próximo</button>
      </div>
    </form>
  );

  return (
    <div>
      <Steps />
      <h3 className="mb-3 text-base font-semibold text-ink-900">Confira antes de fechar</h3>
      {hasCart && <div className="mb-3"><Alert kind="warning">Há uma venda em andamento na tela. Finalize ou limpe antes de fechar.</Alert></div>}
      <div className="space-y-3 text-sm">
        <div className="rounded-xl border border-slate-200 p-3">
          <div className="mb-1 flex items-center justify-between"><span className="font-semibold">Vendas conferidas</span><button className="text-xs text-brand-700 underline" onClick={() => setStep(1)}>rever</button></div>
          <div className="flex justify-between"><span>Total do turno (sistema)</span><span className="tabular-nums">{formatMoney(check.data?.total ?? '0')}</span></div>
          {filledNotes.length ? filledNotes.map(([code, n]) => <div key={code} className="mt-1 rounded bg-amber-50 px-2 py-1 text-xs text-amber-900">💬 {check.data?.methods.find((x) => x.code === code)?.name ?? code}: {n}</div>)
            : <div className="text-xs text-slate-500">Sem comentários nas formas de pagamento.</div>}
        </div>
        <div className="rounded-xl border-2 border-brand-600 p-3">
          <div className="flex items-center justify-between"><span className="font-semibold">Dinheiro contado na gaveta</span><button className="text-xs text-brand-700 underline" onClick={() => setStep(2)}>alterar</button></div>
          <div className="text-2xl font-bold tabular-nums">{money(total)}</div>
        </div>
        <Field label={otherName ? `Motivo (caixa de ${otherName}) *` : 'Observação (opcional)'}>
          <input className="input" maxLength={300} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={otherName ? 'Ex.: operador esqueceu de fechar' : ''} />
        </Field>
      </div>
      {m.error && <div className="mt-3"><Alert>{errorMessage(m.error)}</Alert></div>}
      <div className="mt-4 flex justify-between gap-2">
        <button type="button" className="btn-secondary" onClick={() => setStep(2)}>Voltar</button>
        <button type="button" className="btn-primary" disabled={m.isPending || hasCart || (!!otherName && notes.trim().length < 3)} onClick={() => m.mutate()}>
          {m.isPending ? 'Fechando…' : 'Confirmar e fechar o caixa'}
        </button>
      </div>
    </div>
  );
}

/** Resultado do fechamento: fica na tela até o operador tocar em OK/Sair (não some com a atualização automática). */
function ClosedScreen({ result, terminalName, onOk, other }: { result: CloseResult; terminalName: string; onOk: () => void; other?: boolean }) {
  const { logout } = useAuth();
  const [details, setDetails] = useState(false);
  const report = useQuery({ queryKey: ['cash-report', result.sessionId], queryFn: () => api.get<CashReport>(`/pos/sessions/${result.sessionId}/report`) });
  const diff = Number(result.difference);
  return (
    <div className="min-h-screen bg-slate-100 p-4">
      <div className="mx-auto max-w-lg space-y-3">
        <div className="flex items-center justify-between"><Logo /><span className="text-sm text-slate-500">{terminalName} · sessão nº {result.sessionNumber}</span></div>
        <div className={clsx('rounded-2xl p-5 text-center text-white', diff === 0 ? 'bg-emerald-600' : diff > 0 ? 'bg-amber-500' : 'bg-red-600')}>
          <div className="text-sm opacity-90">Caixa fechado</div>
          <div className="text-3xl font-bold">{diff === 0 ? 'CAIXA OK' : diff > 0 ? `SOBRA DE ${formatMoney(result.difference)}` : `FALTA DE ${formatMoney(String(-diff))}`}</div>
          <div className="mt-1 text-sm opacity-90">esperado {formatMoney(result.expected)} · contado {formatMoney(result.counted)}</div>
        </div>
        <div className="grid grid-cols-2 gap-3 text-center">
          <div className="card p-4"><div className="text-xs text-slate-500">Deixar na gaveta (troco)</div><div className="text-2xl font-bold">{formatMoney(result.kept)}</div></div>
          <div className="card border-2 border-brand-600 p-4"><div className="text-xs text-slate-500">Colocar no envelope</div><div className="text-2xl font-bold text-brand-700">{formatMoney(result.handover?.amount ?? '0')}</div></div>
        </div>
        <button className="btn-primary w-full py-3" disabled={!report.data} onClick={() => report.data && printCashReport(report.data)}><Printer className="h-5 w-5" /> Imprimir comprovante</button>
        <p className="text-center text-xs text-slate-500">Assine o comprovante, junte com o dinheiro do envelope e entregue ao financeiro.</p>
        <div className="card p-2">
          <button className="btn-ghost w-full justify-start px-2 py-1 text-sm" onClick={() => setDetails(!details)}>{details ? '▾' : '▸'} Ver relatório completo do turno</button>
          {details && <div className="p-2"><CashReportView sessionId={result.sessionId} /></div>}
        </div>
        {other
          ? <button className="btn-secondary w-full" onClick={onOk}>OK</button>
          : <div className="grid grid-cols-2 gap-2">
              <button className="btn-secondary" onClick={onOk}>Abrir novo caixa</button>
              <button className="btn-primary" onClick={() => void logout()}><LogOut className="h-4 w-4" /> Sair</button>
            </div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ página
export function PosPage() {
  const [terminalId, setTerminalId] = useState<string | null>(() => readTerminal());
  const terminals = useQuery({ queryKey: ['pos', 'terminals'], queryFn: () => api.get<Terminal[]>('/pos/terminals') });
  const valid = useMemo(() => terminals.data?.some((t) => t.id === terminalId && t.is_active) ?? true, [terminals.data, terminalId]);
  const pick = (id: string | null) => { saveTerminal(id); setTerminalId(id); };
  if (!terminalId || !valid) return <TerminalPicker onPick={pick} />;
  return <Register terminalId={terminalId} onChangeTerminal={() => pick(null)} onPick={(id) => pick(id)} />;
}

/** quantidade do item digitável (além do − e +): Enter ou sair do campo confirma; Esc desfaz. Inteiro de 1 a 9999. */
function QtyInput({ value, disabled, name, onCommit, onCancel }: { value: number; disabled?: boolean; name: string; onCommit: (q: number) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const commit = () => {
    if (draft === null) return;
    if (cancelled.current) { cancelled.current = false; setDraft(null); onCancel(); return; }
    const q = parseInt(draft, 10);
    setDraft(null);
    if (Number.isFinite(q) && q >= 1 && q <= 9999 && q !== value) onCommit(q); else onCancel();
  };
  return (
    <input data-qty="1" aria-label={`Quantidade de ${name}`} inputMode="numeric" disabled={disabled}
      className="w-14 rounded border border-slate-300 px-1 py-1.5 text-center text-base font-semibold tabular-nums focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 disabled:border-transparent disabled:bg-transparent"
      value={draft ?? String(value)}
      onFocus={(e) => { setDraft(String(value)); e.currentTarget.select(); }}
      onChange={(e) => setDraft(e.target.value.replace(/\D/g, '').slice(0, 4))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelled.current = true; e.currentTarget.blur(); }
      }} />
  );
}

