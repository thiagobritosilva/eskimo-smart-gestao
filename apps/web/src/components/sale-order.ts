import { printHtml } from '../lib/print';
import type { MirrorSale } from './sale-mirror';

/**
 * Pedido de venda (A4, retrato) — SEM VALOR FISCAL: dados da empresa e do cliente, produtos, valores, forma de pagamento
 * e espaço para local, data e assinatura do cliente (declaração de recebimento e reconhecimento do valor).
 * Não substitui a NF-e: quando a nota existe, o pedido a indica (número, série e chave) para rastreabilidade.
 */

export const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
export const money = (v: string | number | null | undefined) => Number(v ?? 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const qty = (v: string) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const local = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3600000).toISOString();
export const dateBR = (iso: string) => local(iso).slice(0, 10).split('-').reverse().join('/');
const timeBR = (iso: string) => local(iso).slice(11, 16);
export const ymdBR = (ymd: string) => ymd.slice(0, 10).split('-').reverse().join('/');
export const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');
export const doc = (d: string | null | undefined) => {
  const x = digits(d);
  return x.length === 14 ? x.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : x.length === 11 ? x.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : (d ?? '');
};
export const cep = (c: string | null) => (c && c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : c ?? '');
export const row = (label: string, value: string) => (value ? `<div class="f"><span class="l">${label}</span> ${value}</div>` : '');

export function printSaleOrder(s: MirrorSale) {
  const c = s.company;
  const f = s.fiscal;
  const nfe = f && f.status === 'autorizada' && f.number ? f : null;
  const addr = [s.client_street, s.client_number || (s.client_street ? 'S/N' : ''), s.client_complement].filter(Boolean).join(', ');
  const cityUf = [s.client_city, s.client_uf].filter(Boolean).join(' / ');
  const ie = s.client_ie || (s.client_ie_indicator === '2' ? 'ISENTO' : '');
  const products = s.items.reduce((t, i) => t + Number(i.gross_amount ?? i.net_amount), 0);
  const items = s.items.map((i, k) => `<tr>
    <td class="c">${k + 1}</td><td>${esc(i.external_code)}</td><td>${esc(i.description)}</td><td class="c">${esc(i.unit)}</td>
    <td class="r">${qty(i.quantity)}</td><td class="r">${money(i.unit_price)}</td><td class="r">${Number(i.discount_amount ?? 0) > 0 ? money(i.discount_amount) : '—'}</td>
    <td class="r"><b>${money(i.net_amount)}</b></td></tr>`).join('');
  const rent = s.cart_rental && !s.cart_rental.cancelled ? s.cart_rental : null;
  const byDue = new Map<string, number>();
  for (const p of [...s.installments, ...(rent?.installments ?? [])]) byDue.set(p.due_date, (byDue.get(p.due_date) ?? 0) + Math.round(Number(p.amount) * 100));
  const dues = [...byDue.entries()].sort(([a], [b]) => a.localeCompare(b));
  const method = s.installments[0]?.method_name ?? '';
  const totalDue = dues.reduce((t, [, v]) => t + v, 0) / 100;
  const extraLines = [
    Number(s.discount_amount) > 0 ? `<tr><td>Descontos</td><td class="r">− ${money(s.discount_amount)}</td></tr>` : '',
    Number(s.freight_amount ?? 0) > 0 ? `<tr><td>Frete</td><td class="r">${money(s.freight_amount)}</td></tr>` : '',
    Number(s.other_amount ?? 0) > 0 ? `<tr><td>Outras despesas</td><td class="r">${money(s.other_amount)}</td></tr>` : '',
  ].join('');
  const cancelled = s.status === 'cancelada';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Pedido de venda ${esc(s.number)}</title><style>
    @page { size: A4 portrait; margin: 12mm; }
    * { box-sizing: border-box; }
    body { font: 11px/1.35 Arial, Helvetica, sans-serif; color: #111; margin: 0; position: relative; }
    h1 { font-size: 18px; margin: 0; } h2 { font-size: 11px; text-transform: uppercase; letter-spacing: .4px; margin: 14px 0 4px; border-bottom: 1.5px solid #111; padding-bottom: 2px; }
    .top { display: flex; justify-content: space-between; gap: 16px; border-bottom: 2px solid #111; padding-bottom: 8px; }
    .emp b { font-size: 14px; } .emp div { font-size: 10.5px; }
    .num { text-align: right; } .num .tag { display: inline-block; border: 1.5px solid #111; padding: 2px 8px; font-weight: bold; font-size: 10px; margin-top: 4px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 18px; }
    .f .l { font-size: 9px; text-transform: uppercase; color: #555; }
    table { width: 100%; border-collapse: collapse; }
    .items th { font-size: 9px; text-transform: uppercase; text-align: left; border-bottom: 1.5px solid #111; padding: 4px 3px; }
    .items th.r { text-align: right; } .items th.c { text-align: center; }
    .items td { border-bottom: 1px solid #ccc; padding: 4px 3px; vertical-align: top; }
    .c { text-align: center; } .r { text-align: right; white-space: nowrap; }
    .tot { width: 46%; margin-left: auto; margin-top: 6px; } .tot td { padding: 3px; } .tot .big td { font-size: 14px; font-weight: bold; border-top: 1.5px solid #111; }
    .pay td { padding: 3px; border-bottom: 1px solid #ddd; }
    .sign { margin-top: 22px; border: 1.5px solid #111; padding: 10px 12px; page-break-inside: avoid; }
    .decl { font-size: 10.5px; margin-bottom: 26px; }
    .lines { display: grid; grid-template-columns: 1.3fr 1fr; gap: 26px 28px; }
    .line { border-top: 1px solid #111; padding-top: 3px; font-size: 9.5px; color: #333; }
    .note { margin-top: 12px; font-size: 9.5px; text-align: center; color: #333; border: 1px dashed #777; padding: 5px; }
    .wm { position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 60px; font-weight: bold; color: rgba(200,0,0,.15); transform: rotate(-25deg); }
  </style></head><body>
    ${cancelled ? '<div class="wm">VENDA CANCELADA</div>' : ''}
    <div class="top">
      <div class="emp"><b>${esc(c.tradeName || c.name || 'EMPRESA')}</b>${c.tradeName && c.name && c.tradeName !== c.name ? `<div>${esc(c.name)}</div>` : ''}
        <div>${c.document ? `CNPJ ${esc(doc(c.document))}` : ''}${c.stateRegistration ? ` · IE ${esc(c.stateRegistration)}` : ''}</div>
        <div>${esc(c.address)}${c.city ? ` — ${esc(c.city)}` : ''}</div>${c.phone ? `<div>Fone: ${esc(c.phone)}</div>` : ''}</div>
      <div class="num"><h1>PEDIDO DE VENDA Nº ${esc(s.number)}</h1>
        <div>Emitido em ${dateBR(s.sold_at)} às ${timeBR(s.sold_at)}</div>${s.operator_name ? `<div>Vendedor: ${esc(s.operator_name)}</div>` : ''}
        <div class="tag">DOCUMENTO SEM VALOR FISCAL</div></div>
    </div>

    <h2>Cliente</h2>
    <div class="grid">
      ${row('Nome / razão social', `<b>${esc(s.legal_name || s.client_name)}</b>`)}
      ${row('CNPJ / CPF', esc(doc(s.client_document)))}
      ${s.legal_name && s.legal_name !== s.client_name ? row('Nome fantasia', esc(s.client_name)) : ''}
      ${row('Inscrição estadual', esc(ie))}
      ${row('Endereço', esc(addr))}
      ${row('Bairro', esc(s.client_district))}
      ${row('Cidade / UF', esc(cityUf))}
      ${row('CEP', esc(cep(s.client_cep)))}
      ${row('Telefone', esc(s.client_phone))}
      ${row('E-mail', esc(s.client_email))}
    </div>

    <h2>Produtos</h2>
    <table class="items"><thead><tr><th class="c" style="width:4%">#</th><th style="width:11%">Código</th><th>Descrição</th><th class="c" style="width:6%">Un.</th>
      <th class="r" style="width:9%">Qtd.</th><th class="r" style="width:11%">Preço unit. (R$)</th><th class="r" style="width:9%">Desc. (R$)</th><th class="r" style="width:12%">Total (R$)</th></tr></thead>
      <tbody>${items}</tbody></table>
    <table class="tot">
      <tr><td>Produtos (${s.items.length} ${s.items.length === 1 ? 'item' : 'itens'})</td><td class="r">${money(products)}</td></tr>
      ${extraLines}
      <tr class="big"><td>TOTAL DO PEDIDO</td><td class="r">R$ ${money(s.net_amount)}</td></tr>
    </table>
    ${rent ? `<div style="margin-top:4px;font-size:10px">Locação do carrinho ${esc(rent.cart_code)} (${ymdBR(rent.started_on)}${rent.expected_return && rent.expected_return !== rent.started_on ? ` a ${ymdBR(rent.expected_return)}` : ''}): R$ ${money(rent.amount)}${rent.in_nfe ? ' (incluída em outras despesas)' : ' — cobrada à parte'}.</div>` : ''}

    <h2>Pagamento e entrega</h2>
    <div class="grid">
      ${row('Forma de pagamento', esc(method) || '—')}
      ${row('Entrega', s.delivered ? 'Entregue pela loja' : 'Retirada pelo cliente')}
    </div>
    ${dues.length ? `<table class="pay" style="margin-top:4px"><tr><td><b>Vencimento</b></td><td class="r"><b>Valor (R$)</b></td></tr>
      ${dues.map(([d, v], k) => `<tr><td>${dues.length > 1 ? `Parcela ${k + 1} — ` : ''}${ymdBR(d)}</td><td class="r">${money(v / 100)}</td></tr>`).join('')}
      ${dues.length > 1 ? `<tr><td><b>Total a pagar</b></td><td class="r"><b>${money(totalDue)}</b></td></tr>` : ''}</table>` : ''}
    ${s.notes ? `<h2>Observações</h2><div>${esc(s.notes)}</div>` : ''}

    <div class="sign">
      <div class="decl">Declaro que conferi este pedido e recebi as mercadorias acima descritas em perfeito estado, e reconheço o valor total de
        <b>R$ ${money(s.net_amount)}</b>${dues.length ? ', a ser pago nas condições e vencimentos indicados' : ''}.</div>
      <div class="lines">
        <div class="line">Local</div><div class="line">Data: ______ / ______ / __________</div>
        <div class="line">Assinatura do cliente</div><div class="line">Nome legível e CPF/RG de quem assina</div>
      </div>
    </div>

    <div class="note">Este pedido não é documento fiscal e não substitui a nota fiscal.${nfe ? ` Referente à NF-e nº ${esc(nfe.number)} série ${esc(nfe.series)}${nfe.access_key ? ` — chave ${esc(digits(nfe.access_key).replace(/(\d{4})/g, '$1 ').trim())}` : ''}${nfe.environment === 'homologacao' ? ' (ambiente de homologação)' : ''}.` : ' A mercadoria deve circular acompanhada da NF-e/DANFE autorizada.'}</div>
  </body></html>`;
  printHtml(html);
}
