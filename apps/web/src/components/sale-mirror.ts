import { printHtml } from '../lib/print';

/**
 * Espelho da nota no leiaute do DANFE (NF-e modelo 55, retrato A4): canhoto, emitente, DANFE, chave de acesso,
 * natureza da operação/protocolo, destinatário, fatura/duplicatas, cálculo do imposto, transportador, produtos e dados
 * adicionais. Sem NF-e autorizada: marca d'água "SEM VALOR FISCAL" (o documento fiscal é a NF-e/DANFE oficial).
 */
export interface MirrorSale {
  number: string; sold_at: string; gross_amount: string; discount_amount: string; net_amount: string; status: string; delivered: boolean | null; operator_name: string | null;
  client_name: string; legal_name: string | null; client_document: string | null; client_ie: string | null; client_ie_indicator: string | null;
  client_street: string | null; client_number: string | null; client_complement: string | null; client_district: string | null; client_city: string | null;
  client_uf: string | null; client_cep: string | null; client_phone: string | null; client_email: string | null; notes: string | null;
  freight_amount?: string | null;
  cart_rental?: { cart_code: string; started_on: string; expected_return: string | null; amount: string; cancelled: boolean; installments?: { due_date: string; amount: string }[] | null } | null;
  items: {
    line_no: number; external_code: string; description: string; unit: string; quantity: string; unit_price: string; gross_amount?: string; discount_amount?: string; net_amount: string;
    ncm?: string | null; cest?: string | null; cfop?: string | null; tax_code?: string | null; tax_origin?: number | null;
  }[];
  installments: { due_date: string; amount: string; method_name: string | null }[];
  fiscal: { status: string; number: string | null; series: string | null; access_key: string | null; environment: string; protocol?: string | null; authorized_at?: string | null } | null;
  company: { name: string | null; tradeName: string | null; document: string | null; stateRegistration: string | null; address: string | null; city: string | null; phone: string | null };
  fiscalConfig?: { series: number | null; regime: string | null } | null;
}

const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const money = (v: string | number | null | undefined) => Number(v ?? 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty4 = (v: string) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const unit4 = (v: string) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const local = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3600000).toISOString();
const dateBR = (iso: string) => local(iso).slice(0, 10).split('-').reverse().join('/');
const timeBR = (iso: string) => local(iso).slice(11, 19);
const ymdBR = (ymd: string) => ymd.slice(0, 10).split('-').reverse().join('/');
const doc = (d: string | null) => !d ? '' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
const cep = (c: string | null) => (c && c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : c ?? '');
const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

// ----- código de barras CODE-128C (chave de acesso: 44 dígitos)
const C128 = ['212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313', '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111', '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412', '211214', '211232'];
function barcode128C(num: string, height = 34): string {
  if (!/^\d+$/.test(num) || num.length % 2) return '';
  const codes = [105];
  for (let i = 0; i < num.length; i += 2) codes.push(Number(num.slice(i, i + 2)));
  codes.push(codes.reduce((s, c, i) => s + c * (i === 0 ? 1 : i), 0) % 103);
  const pattern = codes.map((c) => C128[c]).join('') + '2331112';
  let x = 0; let bars = '';
  for (let i = 0; i < pattern.length; i++) {
    const w = Number(pattern[i]);
    if (i % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="${height}"/>`;
    x += w;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${x} ${height}" preserveAspectRatio="none" style="width:100%;height:${height}px">${bars}</svg>`;
}

const cell = (label: string, value: string, extra = '') => `<td ${extra}><div class="l">${label}</div><div class="v">${value || '&nbsp;'}</div></td>`;

export function printSaleMirror(s: MirrorSale) {
  const c = s.company;
  const f = s.fiscal;
  const nfe = f && (f.status === 'autorizada' || f.status === 'cancelada') ? f : null;
  const key = digits(nfe?.access_key);
  const number = nfe?.number ? nfe.number.padStart(9, '0').replace(/(\d{3})(\d{3})(\d{3})/, '$1.$2.$3') : '—';
  const series = nfe?.series ?? (s.fiscalConfig?.series ? String(s.fiscalConfig.series) : '—');
  const destDoc = digits(s.client_document);
  const ieDest = s.client_ie || (s.client_ie_indicator === '2' ? 'ISENTO' : '');
  const addr = [s.client_street, s.client_number || 'SN', s.client_complement].filter(Boolean).join(', ');
  const csosnLabel = s.fiscalConfig?.regime === 'simples' ? 'CSOSN' : 'CST';
  const totalItems = s.items.reduce((t, i) => t + Number(i.gross_amount ?? i.net_amount), 0);
  const items = s.items.map((i) => {
    const cst = `${i.tax_origin ?? 0}${(i.tax_code ?? '').padStart(i.tax_code && i.tax_code.length === 3 ? 3 : 2, '0')}`;
    return `<tr>
      <td>${esc(i.external_code)}</td><td class="desc">${esc(i.description)}</td><td class="c">${esc(i.ncm)}</td><td class="c">${i.tax_code ? esc(cst) : ''}</td>
      <td class="c">${esc(i.cfop)}</td><td class="c">${esc(i.unit)}</td><td class="r">${qty4(i.quantity)}</td><td class="r">${unit4(i.unit_price)}</td>
      <td class="r">${money(i.gross_amount ?? i.net_amount)}</td><td class="r">${money(i.discount_amount)}</td>
      <td class="r">0,00</td><td class="r">0,00</td><td class="r">0,00</td><td class="r">0,00</td><td class="r">0,00</td></tr>`;
  }).join('');
  const rentInst = s.cart_rental && !s.cart_rental.cancelled ? s.cart_rental.installments ?? [] : [];
  const dups = s.installments.map((p, k) => {
    const r = rentInst.find((x) => x.due_date === p.due_date);
    const boleto = r ? ` <span style="font-size:7px">(boleto R$ ${money(Number(p.amount) + Number(r.amount))} c/ locação R$ ${money(r.amount)})</span>` : '';
    return `<div class="dup"><span>${String(k + 1).padStart(3, '0')}</span><span>${ymdBR(p.due_date)}</span><span>R$ ${money(p.amount)}${boleto}</span></div>`;
  }).join('');
  const infCpl = [
    s.notes, s.delivered ? 'Entrega pela loja (frete por conta do emitente).' : 'Retirada pelo cliente.',
    s.operator_name ? `Vendedor: ${s.operator_name}.` : null, `Venda interna nº ${s.number}.`,
    Number(s.freight_amount ?? 0) > 0 ? `Frete: R$ ${money(s.freight_amount)}.` : null,
    s.cart_rental && !s.cart_rental.cancelled ? `Locação de carrinho ${s.cart_rental.cart_code} de ${ymdBR(s.cart_rental.started_on)}${s.cart_rental.expected_return && s.cart_rental.expected_return !== s.cart_rental.started_on ? ` a ${ymdBR(s.cart_rental.expected_return)}` : ''}: R$ ${money(s.cart_rental.amount)} - locação de bem móvel, não integra esta nota (cobrada à parte).` : null,
    ...(() => {
      const rent = s.cart_rental && !s.cart_rental.cancelled ? s.cart_rental.installments ?? [] : [];
      const method = s.installments[0]?.method_name;
      if (!rent.length) return [s.installments.length ? `Pagamento: ${s.installments.map((p) => `${ymdBR(p.due_date)} R$ ${money(p.amount)}${p.method_name ? ` (${p.method_name})` : ''}`).join('; ')}.` : null];
      // boleto ao cliente = parte da venda (duplicata desta nota) + parte da locação, por vencimento
      const by = new Map<string, number>();
      for (const p of [...s.installments, ...rent]) by.set(p.due_date, (by.get(p.due_date) ?? 0) + Math.round(Number(p.amount) * 100));
      const total = [...by.values()].reduce((t, c) => t + c, 0);
      return [
        `Cobrança ao cliente${method ? ` (${method})` : ''}: ${[...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, c]) => `${ymdBR(d)} R$ ${money(c / 100)}`).join('; ')} - total R$ ${money(total / 100)} = esta nota R$ ${money(s.net_amount)} (já com o frete) + locação R$ ${money(s.cart_rental!.amount)}.`,
        `Duplicatas desta nota (parte da venda): ${s.installments.map((p) => `${ymdBR(p.due_date)} R$ ${money(p.amount)}`).join('; ')}.`,
      ];
    })(),
  ].filter(Boolean).join(' ');
  const watermark = !nfe || f?.status === 'cancelada' || f?.environment === 'homologacao'
    ? `<div class="wm">${f?.status === 'cancelada' ? 'NF-e CANCELADA' : f?.environment === 'homologacao' && nfe ? 'SEM VALOR FISCAL — HOMOLOGAÇÃO' : 'SEM VALOR FISCAL — ESPELHO'}</div>` : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>DANFE espelho venda ${esc(s.number)}</title><style>
    @page { size: A4 portrait; margin: 6mm; }
    * { box-sizing: border-box; }
    body { font: 8px/1.2 Arial, Helvetica, sans-serif; color: #000; margin: 0; position: relative; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    td, th { border: 1px solid #000; padding: 1px 3px; vertical-align: top; font-size: 8px; overflow: hidden; }
    .l { font-size: 6px; text-transform: uppercase; line-height: 1.1; }
    .v { font-size: 9px; min-height: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sec { font-size: 7px; font-weight: bold; text-transform: uppercase; margin: 3px 0 1px; }
    .c { text-align: center; } .r { text-align: right; white-space: nowrap; }
    .danfe { text-align: center; } .danfe b { font-size: 14px; display: block; } .danfe .num { font-size: 10px; font-weight: bold; }
    .es { display: inline-block; border: 1px solid #000; padding: 0 4px; font-size: 12px; font-weight: bold; margin: 2px 0; }
    .key { font-size: 9px; font-weight: bold; letter-spacing: .3px; text-align: center; }
    .emit b { font-size: 11px; } .items th { font-size: 6px; text-transform: uppercase; background: #fff; }
    .items td { font-size: 7.5px; } .items td.desc { white-space: normal; }
    .dup { display: inline-flex; gap: 6px; border: 1px solid #000; padding: 1px 4px; margin: 1px 2px 1px 0; }
    .wm { position: fixed; top: 42%; left: 0; right: 0; text-align: center; font-size: 46px; font-weight: bold; color: rgba(0,0,0,.12); transform: rotate(-28deg); pointer-events: none; }
    .stub td { height: 26px; }
  </style></head><body>
    ${watermark}
    <table class="stub"><tr>
      <td style="width:78%"><div class="l">Recebemos de ${esc(c.name ?? '')} os produtos constantes da nota fiscal indicada ao lado — emissão ${dateBR(s.sold_at)} — destinatário ${esc(s.legal_name || s.client_name)} — valor total R$ ${money(s.net_amount)}</div></td>
      <td rowspan="2" class="danfe" style="width:22%"><b>NF-e</b><div class="num">Nº ${number}</div><div class="num">Série ${esc(series)}</div></td>
    </tr><tr><td><table><tr>${cell('Data de recebimento', '', 'style="width:30%;border:0;border-right:1px solid #000"')}${cell('Identificação e assinatura do recebedor', '', 'style="border:0"')}</tr></table></td></tr></table>
    <div style="border-top:1px dashed #000;margin:3px 0"></div>
    <table><tr>
      <td style="width:42%" class="emit" rowspan="3"><div class="l">Identificação do emitente</div>
        <b>${esc(c.name ?? 'EMPRESA (cadastre em Configurações › Empresa)')}</b>${c.tradeName && c.tradeName !== c.name ? `<div>${esc(c.tradeName)}</div>` : ''}
        <div>${esc(c.address)}</div><div>${esc(c.city)}</div>${c.phone ? `<div>Fone: ${esc(c.phone)}</div>` : ''}</td>
      <td style="width:18%" class="danfe" rowspan="3"><b>DANFE</b><div>Documento Auxiliar da Nota Fiscal Eletrônica</div>
        <div style="margin-top:3px">0 - ENTRADA<br>1 - SAÍDA <span class="es">1</span></div><div class="num">Nº ${number}</div><div class="num">SÉRIE ${esc(series)}</div><div>FOLHA 1/1</div></td>
      <td style="width:40%">${key ? barcode128C(key) : '<div class="c" style="padding:8px 0;font-weight:bold">ESPELHO — SEM CHAVE DE ACESSO</div>'}</td>
    </tr><tr><td><div class="l">Chave de acesso</div><div class="key">${key ? esc(key.replace(/(\d{4})/g, '$1 ').trim()) : '—'}</div></td></tr>
    <tr><td class="c" style="font-size:7.5px">${key ? 'Consulta de autenticidade no portal nacional da NF-e www.nfe.fazenda.gov.br/portal ou no site da Sefaz Autorizadora' : 'Documento sem valor fiscal: a NF-e ainda não foi emitida/autorizada.'}</td></tr></table>
    <table><tr>${cell('Natureza da operação', 'VENDA DE MERCADORIA', 'style="width:60%"')}${cell('Protocolo de autorização de uso', nfe?.protocol ? `${esc(nfe.protocol)}${nfe.authorized_at ? ` - ${dateBR(nfe.authorized_at)} ${timeBR(nfe.authorized_at)}` : ''}` : '—')}</tr></table>
    <table><tr>${cell('Inscrição estadual', esc(c.stateRegistration))}${cell('Inscrição estadual do subst. trib.', '')}${cell('CNPJ', esc(doc(digits(c.document))))}</tr></table>

    <div class="sec">Destinatário / remetente</div>
    <table><tr>${cell('Nome / razão social', esc(s.legal_name || s.client_name), 'style="width:58%"')}${cell('CNPJ / CPF', esc(doc(destDoc)), 'style="width:24%"')}${cell('Data da emissão', dateBR(s.sold_at))}</tr></table>
    <table><tr>${cell('Endereço', esc(addr), 'style="width:46%"')}${cell('Bairro / distrito', esc(s.client_district), 'style="width:24%"')}${cell('CEP', esc(cep(s.client_cep)), 'style="width:12%"')}${cell('Data da saída/entrada', dateBR(s.sold_at))}</tr></table>
    <table><tr>${cell('Município', esc(s.client_city), 'style="width:36%"')}${cell('Fone / fax', esc(s.client_phone), 'style="width:18%"')}${cell('UF', esc(s.client_uf), 'style="width:6%"')}${cell('Inscrição estadual', esc(ieDest), 'style="width:22%"')}${cell('Hora da saída/entrada', timeBR(s.sold_at))}</tr></table>

    ${dups ? `<div class="sec">Fatura / duplicatas</div><div>${dups}</div>` : ''}

    <div class="sec">Cálculo do imposto</div>
    <table><tr>${cell('Base de cálc. do ICMS', '0,00')}${cell('Valor do ICMS', '0,00')}${cell('Base de cálc. ICMS S.T.', '0,00')}${cell('Valor do ICMS subst.', '0,00')}${cell('V. imp. importação', '0,00')}${cell('Valor total dos produtos', money(totalItems))}</tr>
    <tr>${cell('Valor do frete', money(s.freight_amount ?? 0))}${cell('Valor do seguro', '0,00')}${cell('Desconto', money(s.discount_amount))}${cell('Outras despesas', '0,00')}${cell('Valor total do IPI', '0,00')}${cell('Valor total da nota', `<b>${money(s.net_amount)}</b>`)}</tr></table>

    <div class="sec">Transportador / volumes transportados</div>
    <table><tr>${cell('Nome / razão social', s.delivered ? esc(c.name ?? '') : '', 'style="width:40%"')}${cell('Frete por conta', s.delivered ? '0 - Emitente' : '9 - Sem frete', 'style="width:16%"')}${cell('Código ANTT', '')}${cell('Placa do veículo', '')}${cell('UF', '')}${cell('CNPJ / CPF', s.delivered ? esc(doc(digits(c.document))) : '')}</tr></table>

    <div class="sec">Dados do produto / serviço</div>
    <table class="items"><thead><tr>
      <th style="width:7%">Código produto</th><th style="width:25%">Descrição do produto / serviço</th><th style="width:7%">NCM/SH</th><th style="width:5%">${csosnLabel}</th><th style="width:5%">CFOP</th>
      <th style="width:4%">Un</th><th style="width:7%">Quant</th><th style="width:7%">Valor unit</th><th style="width:7%">Valor total</th><th style="width:6%">Valor desc</th>
      <th style="width:5%">B.cálc ICMS</th><th style="width:4%">Valor ICMS</th><th style="width:4%">Valor IPI</th><th style="width:3.5%">Alíq. ICMS</th><th style="width:3.5%">Alíq. IPI</th>
    </tr></thead><tbody>${items}</tbody></table>

    <div class="sec">Dados adicionais</div>
    <table><tr><td style="width:65%;height:70px"><div class="l">Informações complementares</div><div style="font-size:8px">${esc(infCpl)}${s.status === 'cancelada' ? '<br><b>VENDA CANCELADA</b>' : ''}</div></td>
      <td><div class="l">Reservado ao fisco</div></td></tr></table>
    ${!nfe ? '<div class="c" style="margin-top:3px;font-weight:bold">ESPELHO GERADO PELO SISTEMA DE GESTÃO — NÃO É DOCUMENTO FISCAL. A mercadoria deve circular com a NF-e/DANFE autorizada.</div>' : ''}
  </body></html>`;
  printHtml(html);
}
