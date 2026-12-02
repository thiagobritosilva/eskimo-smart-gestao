import { printHtml } from '../lib/print';

/** Espelho da nota / pedido de venda (A4) para entregar ao cliente — sem valor fiscal; com a NF-e autorizada mostra número e chave. */
export interface MirrorSale {
  number: string; sold_at: string; gross_amount: string; discount_amount: string; net_amount: string; status: string; delivered: boolean | null; operator_name: string | null;
  client_name: string; legal_name: string | null; client_document: string | null; client_ie: string | null; client_ie_indicator: string | null;
  client_street: string | null; client_number: string | null; client_complement: string | null; client_district: string | null; client_city: string | null;
  client_uf: string | null; client_cep: string | null; client_phone: string | null; client_email: string | null; notes: string | null;
  items: { line_no: number; external_code: string; description: string; unit: string; quantity: string; unit_price: string; gross_amount?: string; discount_amount?: string; net_amount: string }[];
  installments: { due_date: string; amount: string; method_name: string | null }[];
  fiscal: { status: string; number: string | null; series: string | null; access_key: string | null; environment: string } | null;
  company: { name: string | null; tradeName: string | null; document: string | null; stateRegistration: string | null; address: string | null; city: string | null; phone: string | null };
}

const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const money = (v: string | number) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: string) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const date = (ymd: string) => ymd.slice(0, 10).split('-').reverse().join('/');
const dt = (iso: string) => new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(iso));
const doc = (d: string | null) => !d ? '' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
const cep = (c: string | null) => (c && c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : c ?? '');
const IE: Record<string, string> = { '1': '', '2': 'ISENTO', '9': 'NÃO CONTRIBUINTE' };

export function printSaleMirror(s: MirrorSale) {
  const c = s.company;
  const nfe = s.fiscal?.status === 'autorizada' ? s.fiscal : null;
  const addr = [s.client_street, s.client_number ? `nº ${s.client_number}` : null, s.client_complement].filter(Boolean).join(', ');
  const items = s.items.map((i) => `<tr><td>${esc(i.external_code)}</td><td>${esc(i.description)}</td><td class="c">${esc(i.unit)}</td><td class="r">${qty(i.quantity)}</td><td class="r">${money(i.unit_price)}</td><td class="r">${Number(i.discount_amount ?? 0) > 0 ? money(i.discount_amount!) : ''}</td><td class="r">${money(i.net_amount)}</td></tr>`).join('');
  const parcels = s.installments.map((p, k) => `<tr><td>${s.installments.length > 1 ? `${k + 1}/${s.installments.length}` : 'Única'}</td><td>${date(p.due_date)}</td><td class="r">R$ ${money(p.amount)}</td><td>${esc(p.method_name)}</td></tr>`).join('');
  const qtyTotal = s.items.reduce((t, i) => t + Number(i.quantity), 0);
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Espelho venda ${esc(s.number)}</title><style>
    @page { size: A4; margin: 10mm; }
    body { font: 11px/1.35 Arial, Helvetica, sans-serif; color: #000; margin: 0; }
    .box { border: 1px solid #000; padding: 4px 6px; margin-bottom: 4px; } .lbl { font-size: 8px; text-transform: uppercase; color: #333; }
    .row { display: flex; gap: 4px; } .row > .box { flex: 1; } h1 { font-size: 15px; margin: 0; } .big { font-size: 13px; font-weight: bold; }
    table { width: 100%; border-collapse: collapse; } th, td { border: 1px solid #000; padding: 2px 4px; vertical-align: top; font-size: 11px; } th { font-size: 8px; text-transform: uppercase; background: #eee; }
    .r { text-align: right; white-space: nowrap; } .c { text-align: center; } .warn { border: 2px solid #000; text-align: center; font-weight: bold; padding: 4px; margin-bottom: 4px; letter-spacing: .5px; }
    .sig { margin-top: 28px; display: flex; gap: 30px; } .sig div { flex: 1; border-top: 1px solid #000; text-align: center; padding-top: 3px; font-size: 10px; }
  </style></head><body>
    <div class="warn">${nfe ? `ESPELHO DA NF-e Nº ${esc(nfe.number)} SÉRIE ${esc(nfe.series)}${nfe.environment === 'homologacao' ? ' (HOMOLOGAÇÃO — SEM VALOR FISCAL)' : ''} — O DOCUMENTO FISCAL É O DANFE/XML` : 'ESPELHO DE NOTA / PEDIDO DE VENDA — DOCUMENTO SEM VALOR FISCAL'}</div>
    <div class="row">
      <div class="box" style="flex:2"><div class="lbl">Emitente</div><h1>${esc(c.name ?? 'EMPRESA (cadastre em Configurações › Empresa)')}</h1>
        ${c.tradeName && c.tradeName !== c.name ? `<div>${esc(c.tradeName)}</div>` : ''}
        <div>${esc(c.address)}${c.city ? ` — ${esc(c.city)}` : ''}</div>
        <div>CNPJ: ${esc(doc(c.document))}${c.stateRegistration ? ` · IE: ${esc(c.stateRegistration)}` : ''}${c.phone ? ` · Tel.: ${esc(c.phone)}` : ''}</div></div>
      <div class="box"><div class="lbl">Venda nº</div><div class="big">${esc(s.number)}</div><div class="lbl" style="margin-top:3px">Data</div><div>${dt(s.sold_at)}</div>
        ${nfe?.access_key ? `<div class="lbl" style="margin-top:3px">Chave de acesso</div><div style="font-size:9px;word-break:break-all">${esc(nfe.access_key.replace(/(\d{4})/g, '$1 ').trim())}</div>` : ''}</div>
    </div>
    <div class="box"><div class="lbl">Destinatário</div>
      <div class="big">${esc(s.legal_name || s.client_name)}</div>${s.legal_name && s.legal_name !== s.client_name ? `<div>${esc(s.client_name)}</div>` : ''}
      <div>CNPJ/CPF: ${esc(doc(s.client_document)) || '—'} · IE: ${esc(s.client_ie || IE[s.client_ie_indicator ?? ''] || '—')}</div>
      <div>${esc(addr) || '—'}${s.client_district ? ` · ${esc(s.client_district)}` : ''}${s.client_city ? ` · ${esc(s.client_city)}${s.client_uf ? `/${esc(s.client_uf)}` : ''}` : ''}${s.client_cep ? ` · CEP ${esc(cep(s.client_cep))}` : ''}</div>
      ${s.client_phone || s.client_email ? `<div>${esc([s.client_phone, s.client_email].filter(Boolean).join(' · '))}</div>` : ''}</div>
    <table><thead><tr><th>Código</th><th>Descrição do produto</th><th>Un.</th><th>Qtd.</th><th>Valor unit.</th><th>Desconto</th><th>Valor total</th></tr></thead><tbody>${items}</tbody></table>
    <div class="row" style="margin-top:4px">
      <div class="box"><div class="lbl">Qtd. de itens</div><div>${qty(String(qtyTotal))}</div></div>
      <div class="box"><div class="lbl">Valor dos produtos</div><div>R$ ${money(s.gross_amount)}</div></div>
      <div class="box"><div class="lbl">Desconto</div><div>R$ ${money(s.discount_amount)}</div></div>
      <div class="box"><div class="lbl">Valor total</div><div class="big">R$ ${money(s.net_amount)}</div></div>
    </div>
    ${parcels ? `<div class="lbl" style="margin-top:4px">Fatura / duplicatas</div><table><thead><tr><th>Parcela</th><th>Vencimento</th><th>Valor</th><th>Forma</th></tr></thead><tbody>${parcels}</tbody></table>` : ''}
    <div class="box" style="margin-top:4px"><div class="lbl">Informações complementares</div>
      <div>${s.delivered ? 'Entrega pela loja.' : 'Retirada pelo cliente.'}${s.operator_name ? ` Vendedor: ${esc(s.operator_name)}.` : ''}${s.notes ? ` ${esc(s.notes)}` : ''}</div>
      ${s.status === 'cancelada' ? '<div class="big">VENDA CANCELADA</div>' : ''}</div>
    <div class="sig"><div>Recebi os produtos acima — assinatura e data</div><div>Nome legível / documento</div></div>
  </body></html>`;
  printHtml(html);
}
